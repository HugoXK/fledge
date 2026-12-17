// #1395: turn a `CODEOWNERS` match into a review packet and persist the
// routing decision with its fallback. The packet is a record: once written, a
// replay reads the row instead of re-parsing the file, so a later edit to
// `CODEOWNERS` cannot rewrite the answer an opened pull request was reviewed
// under. The execution identity of the review job does not change in this
// slice; the merge gate (#1396) is what makes the recorded owner load-bearing.

import type { Config } from '../config.js'
import type { RepoRow, Store } from '../db.js'
import {
  deleteReviewRouting,
  getReviewRoutingByJob,
  insertReviewRouting,
  markReviewRoutingUnavailable,
  reviewRoutingLoad,
  type ReviewRoutingRow,
  type FallbackReason,
} from '../db/reviewRouting.js'
import { CODEOWNERS_PATHS, MAX_DECISION_SLOTS, compileCodeowners, decisionSlots, matchCodeowners } from '../lib/codeowners.js'
import { log } from '../lib/log.js'
import { randomToken, redact } from '../lib/secrets.js'
import { nowIso } from '../lib/time.js'
import type { GithubApp } from '../repos/app.js'
import { sourceForToken, type SourceProvider } from '../repos/source.js'
import { repoGithubToken } from '../repos/token.js'
import { parsePrUrl } from './prUrl.js'
import type { EnqueueResult } from './service.js'

export { FALLBACK_REASONS, type FallbackReason } from '../db/reviewRouting.js'

/** A reviewer is skipped only when their open reviews reach this many. */
export const REVIEW_LOAD_LIMIT = 2

export interface ReviewPacket {
  requiredOwners: string[]
  rulePath: string | null
  ruleLine: number | null
  reviewer: string | null
  fallbackReason: FallbackReason | null
  loadAtDecision: number | null
}

export interface ReviewPacketInput {
  changedPaths: readonly string[]
  /** The `CODEOWNERS` candidates, keyed by their documented path. */
  files: Readonly<Record<string, string>>
  /** The fallback assignee: the repository's maintainer login. */
  maintainer: string
  /** Open reviews per reviewer login, lower-cased. */
  load: Readonly<Record<string, number>>
  limit?: number
}

const LOGIN = /^@[A-Za-z0-9_.-]+$/
const TEAM = /^@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function loginOf(token: string): string {
  return token.startsWith('@') ? token.slice(1) : token
}

/**
 * A rule's roster is the consequence of the match, not a second list to
 * maintain: only the individual logins of the rules that matched may be
 * assigned, a `@org/team` entry is opaque and never load-checked, and an
 * address has no GitHub identity to route to. Exactly one fallback token may be
 * set, and it always names a reviewer.
 */
export function buildReviewPacket(input: ReviewPacketInput): ReviewPacket {
  const limit = input.limit ?? REVIEW_LOAD_LIMIT
  const owners: string[] = []
  let rulePath: string | null = null
  let ruleLine: number | null = null
  let sawTeam = false
  // #1395 Security ②: the file is parsed once per decision, not once per path.
  const parsed = compileCodeowners(input.files)
  const maintainer = loginOf(input.maintainer)
  // The caps bound the parse, not the decision: refuse to run the matrix when
  // the accepted file and the accepted path list add up to more slots than one
  // decision may spend. The fallback is audited by `queueRoutedReview` under
  // its own token, never as a failed read.
  if (parsed !== null && decisionSlots(parsed, input.changedPaths) > MAX_DECISION_SLOTS) {
    return { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: maintainer, fallbackReason: 'routing-budget', loadAtDecision: null }
  }
  for (const path of input.changedPaths) {
    const match = parsed === null ? { kind: 'missing' as const } : matchCodeowners(parsed, path)
    if (match.kind !== 'matched') continue
    if (rulePath === null) {
      rulePath = match.file
      ruleLine = match.line
    }
    for (const token of match.owners) {
      if (LOGIN.test(token)) {
        const login = loginOf(token)
        if (!owners.includes(login)) owners.push(login)
      } else if (TEAM.test(token)) sawTeam = true
    }
  }
  if (rulePath === null) {
    // #1523: the two absences call for different actions — add a file, or fix the
    // rules — and only this function knows which one happened.
    return {
      requiredOwners: [],
      rulePath: null,
      ruleLine: null,
      reviewer: maintainer,
      fallbackReason: parsed === null ? 'no-codeowners-file' : 'no-rule-matched-paths',
      loadAtDecision: null,
    }
  }
  if (owners.length === 0) {
    return {
      requiredOwners: [],
      rulePath,
      ruleLine,
      reviewer: maintainer,
      fallbackReason: sawTeam ? 'team-entry-unexpanded' : 'owner-unavailable',
      loadAtDecision: null,
    }
  }
  let skippedLoad: number | null = null
  for (const owner of owners) {
    const load = input.load[owner.toLowerCase()] ?? 0
    if (load < limit) return { requiredOwners: owners, rulePath, ruleLine, reviewer: owner, fallbackReason: null, loadAtDecision: load }
    skippedLoad ??= load
  }
  return { requiredOwners: owners, rulePath, ruleLine, reviewer: maintainer, fallbackReason: 'owner-overloaded', loadAtDecision: skippedLoad }
}

/**
 * The changed file names a reader saw, and whether that list is the whole
 * change. `complete` is false when the GitHub client stopped at its page cap
 * (`listPullRequestFiles`), so the names are a prefix: a decision taken from a
 * prefix would silently miss the owner of every file past the cap.
 */
export interface ChangedPaths {
  paths: string[]
  complete: boolean
}

/**
 * The one place `listPullRequestFiles` becomes `ChangedPaths`. The cap flag is
 * carried, never assumed: a listing that stopped at the page walk is a prefix
 * of the change, so reading it as whole would route every path past the cap as
 * if no rule named it.
 */
export function changedPathsFromListing(listed: { files: { filename: string }[]; complete: boolean }): ChangedPaths {
  return { paths: listed.files.map((file) => file.filename), complete: listed.complete }
}

/** What the decision needs from GitHub; injectable so the wiring is testable. */
export interface RoutingReader {
  codeowners(repo: RepoRow, ref: string): Promise<Readonly<Record<string, string>>>
  changedPaths(repo: RepoRow, prUrl: string): Promise<ChangedPaths>
  /** The pull-request head the decision is taken at; stored on the row. */
  headSha(repo: RepoRow, prUrl: string): Promise<string>
}

export interface QueueRoutedReviewInput {
  store: Store
  /** Needed only for the GitHub-backed reader; an injected reader replaces both. */
  config?: Config
  githubApp?: GithubApp
  /** The finished iterate job whose pull request just opened. */
  jobId: string
  enqueue: (repo: RepoRow, options: { workItemId?: string; jobId?: string }) => Promise<EnqueueResult>
  reader?: RoutingReader
}

/**
 * #1937: what happened to the review a routed decision tried to queue.
 * `queued` means a review job exists (or, on the unchanged read-failure path,
 * the attempt was made); `parked` means the repository is still busy and the
 * request waits for the next tick; `retryable` is a refused or thrown enqueue
 * whose parked request must survive; `terminal` is a no-op that can never
 * become a review.
 */
export type QueueRoutedReviewResult =
  | { status: 'queued'; reviewJobId?: string }
  | { status: 'parked' }
  | { status: 'terminal' }
  | { status: 'retryable'; reviewJobId: string; code?: string }

function githubReader(input: QueueRoutedReviewInput): RoutingReader {
  const config = input.config
  const githubApp = input.githubApp
  if (config === undefined || githubApp === undefined) throw new Error('review routing needs config and githubApp without an injected reader')
  let client: Promise<SourceProvider> | undefined
  const clientFor = (repo: RepoRow): Promise<SourceProvider> => {
    client ??= repoGithubToken(repo, config, githubApp, input.store).then((token) => sourceForToken(token, config.github.apiBase))
    return client
  }
  return {
    async codeowners(repo, ref) {
      const github = await clientFor(repo)
      const owner = repo.upstream_owner || repo.owner
      const name = repo.upstream_name || repo.name
      const files: Record<string, string> = {}
      for (const path of CODEOWNERS_PATHS) {
        const text = await github.getRepoFile(owner, name, path, ref)
        if (text !== null) {
          files[path] = text
          break
        }
      }
      return files
    },
    async changedPaths(repo, prUrl) {
      const parsed = parsePrUrl(repo, prUrl, config.github.apiBase)
      if (!parsed.ok) throw new Error(parsed.reason)
      const github = await clientFor(repo)
      const listed = await github.listPullRequestFiles(parsed.ref.owner, parsed.ref.name, parsed.ref.number)
      return changedPathsFromListing(listed)
    },
    async headSha(repo, prUrl) {
      const parsed = parsePrUrl(repo, prUrl, config.github.apiBase)
      if (!parsed.ok) throw new Error(parsed.reason)
      const github = await clientFor(repo)
      const pr = await github.getPullRequest(parsed.ref.owner, parsed.ref.name, parsed.ref.number)
      return pr.headSha
    },
  }
}

/**
 * Record the routing decision for a just-opened pull request and queue its
 * review. The row is written first, keyed by the review job id this call
 * generates, so the bridge reviewer is never used without a record; if the
 * enqueue is refused the row is removed again. A read failure does not invent
 * an owner: the review is queued with no decision and the failure is audited.
 */
/** The settings row a routing waits under while another job holds the repository. */
export function pendingRoutedReviewKey(repoId: string, jobId: string): string {
  return `pending_review_routing:${repoId}:${jobId}`.slice(0, 300)
}

export async function queueRoutedReview(input: QueueRoutedReviewInput): Promise<QueueRoutedReviewResult> {
  const job = input.store.getJob(input.jobId)
  if (job === undefined || job.kind !== 'iterate' || job.pr_url === null) return { status: 'terminal' }
  const repo = input.store.getRepo(job.repo_id)
  if (repo === undefined || repo.reviewer_enabled !== 1 || repo.can_review !== 1) return { status: 'terminal' }
  const holder = input.store.activeJobForRepo(repo.id)
  if (holder !== undefined) {
    // #1864: this branch used to return with no row and no audit. The merge gate
    // reads an absent routing row as "no decision" (`OWNERSHIP_APPROVAL_MISSING`,
    // detail `routing row absent`), so the pull request could never merge and
    // nothing named the job that held the repository. Park the request under its
    // iterate job, audit the holder, and let `releasePendingRoutedReviews` replay
    // it from the existing tick once the repository is free.
    const detail = `${job.id}: ${job.pr_url} skipped while ${holder.id} holds ${repo.id}`
    input.store.audit(job.user_id, 'review.routing_skipped', detail.slice(0, 600))
    input.store.setSetting(pendingRoutedReviewKey(repo.id, job.id), job.pr_url)
    log.warn('review routing skipped for an active job', { repo: repo.id, pr: job.pr_url, blockedBy: holder.id })
    return { status: 'parked' }
  }
  const workItem = job.work_item_id === null ? {} : { workItemId: job.work_item_id }
  const reviewJobId = `job_${randomToken(10)}`
  let packet: ReviewPacket
  let changedPathCount = 0
  let headSha: string | null = null
  const reader = input.reader ?? githubReader(input)
  try {
    // The head is read first and on its own: when `CODEOWNERS` or the file walk
    // fails, the unavailable row can still name the tip the attempt was made at.
    headSha = await reader.headSha(repo, job.pr_url)
    const [files, changed] = await Promise.all([
      reader.codeowners(repo, job.base_branch ?? repo.default_branch),
      reader.changedPaths(repo, job.pr_url),
    ])
    if (!changed.complete) {
      // A capped listing is a prefix of the change, so a decision from it would
      // leave every file past the cap unmatched and silently record the packet
      // as complete. `pullRequestDiffTotals` already refuses the same input;
      // this read is unavailable for the same reason.
      throw new Error('changed file list incomplete: the pull request reports more files than the page walk returns')
    }
    changedPathCount = changed.paths.length
    packet = buildReviewPacket({
      changedPaths: changed.paths,
      files,
      maintainer: repo.upstream_owner || repo.owner,
      load: reviewRoutingLoad(input.store),
    })
  } catch (error) {
    const message = redact(String(error instanceof Error ? error.message : error)).slice(0, 300)
    log.warn('review routing read failed; queueing review with an unavailable decision', { repo: repo.id, error: message })
    input.store.audit(job.user_id, 'review.routing_unavailable', `${job.id}: ${message}`)
    // #1396: an absent row used to read as "nothing was required", so a read
    // failure was a silent pass. The row is written with `routing-unavailable`:
    // the merge gate refuses on it, and the state is distinguishable from a
    // repository that never routed reviews at all.
    try {
      insertReviewRouting(input.store, {
        repoId: repo.id, jobId: reviewJobId, prUrl: job.pr_url, requiredOwners: [],
        rulePath: null, ruleLine: null, reviewer: null, fallbackReason: 'routing-unavailable',
        loadAtDecision: null, decidedHeadSha: headSha, decidedAt: nowIso(),
      })
    } catch (storeError) {
      const shown = redact(String(storeError instanceof Error ? storeError.message : storeError)).slice(0, 300)
      log.error('unavailable routing decision was not stored', { repo: repo.id, error: shown })
      input.store.audit(job.user_id, 'review.routing_failed', `${job.id}: ${shown}`)
    }
    try {
      const result = await input.enqueue(repo, { ...workItem, jobId: reviewJobId })
      if (result.ok) {
        input.store.audit(job.user_id, 'review.auto_queued', `${job.id} -> ${result.job?.id ?? ''}`)
        return { status: 'queued', reviewJobId }
      }
      markReviewRoutingUnavailable(input.store, reviewJobId)
      input.store.audit(job.user_id, 'review.queue_failed', `${job.id}: ${result.error ?? result.code ?? ''}`)
      log.warn('review routing unavailable row kept after a refused enqueue', { repo: repo.id, code: result.code ?? 'unknown' })
      return { status: 'retryable', reviewJobId, code: result.code }
    } catch (error) {
      const message = redact(String(error instanceof Error ? error.message : error)).slice(0, 300)
      markReviewRoutingUnavailable(input.store, reviewJobId)
      input.store.audit(job.user_id, 'review.queue_failed', `${job.id}: ${message}`)
      log.warn('review routing unavailable row kept after the enqueue threw', { repo: repo.id, error: message })
      return { status: 'retryable', reviewJobId }
    }
  }
  if (packet.fallbackReason === 'routing-budget') {
    // #1395 Security ②: an over-budget decision is refused with its own token,
    // so an operator can tell it apart from a failed read (`routing_unavailable`).
    log.warn('review routing decision exceeds the matching budget; maintainer fallback', { repo: repo.id, paths: changedPathCount })
    input.store.audit(job.user_id, 'review.routing_budget', `${job.id}: ${String(changedPathCount)} changed paths over the matching budget; maintainer fallback`)
  }
  try {
    insertReviewRouting(input.store, {
      repoId: repo.id,
      jobId: reviewJobId,
      prUrl: job.pr_url,
      decidedHeadSha: headSha,
      decidedAt: nowIso(),
      ...packet,
    })
  } catch (error) {
    const message = redact(String(error instanceof Error ? error.message : error)).slice(0, 300)
    log.error('review routing decision was not stored; review not queued', { repo: repo.id, error: message })
    input.store.audit(job.user_id, 'review.routing_failed', `${job.id}: ${message}`)
    return { status: 'terminal' }
  }
  let result: EnqueueResult
  try {
    result = await input.enqueue(repo, { ...workItem, jobId: reviewJobId })
  } catch (error) {
    // #1395 Security ④: a throw is a refusal. The stored decision must not
    // outlive the review job that never existed, or the next decision counts a
    // reviewer as loaded by a job nobody can see.
    const message = redact(String(error instanceof Error ? error.message : error)).slice(0, 300)
    markReviewRoutingUnavailable(input.store, reviewJobId)
    input.store.audit(job.user_id, 'review.queue_failed', `${job.id}: ${message}`)
    log.warn('review routing row marked unavailable after the enqueue threw', { repo: repo.id, error: message })
    return { status: 'retryable', reviewJobId }
  }
  if (result.ok) {
    input.store.audit(job.user_id, 'review.auto_queued', `${job.id} -> ${result.job?.id ?? ''}`)
    return { status: 'queued', reviewJobId }
  }
  markReviewRoutingUnavailable(input.store, reviewJobId)
  log.warn('review routing row marked unavailable after a refused enqueue', { repo: repo.id, code: result.code ?? 'unknown' })
  return { status: 'retryable', reviewJobId, code: result.code }
}

export interface ReleasePendingRoutedReviewsInput {
  store: Store
  /** Needed only for the GitHub-backed reader; an injected reader replaces both. */
  config?: Config
  githubApp?: GithubApp
  enqueue: QueueRoutedReviewInput['enqueue']
  reader?: RoutingReader
}

/**
 * #1864: replay the routings a busy repository parked, once its active job is
 * gone. The pass keeps a row while the repository is still busy and drops one
 * whose repository or iterate job no longer exists (there is nothing left to
 * route). #1937: a row is removed only when the review was queued or can never
 * be (terminal); a retryable refusal keeps the request for the next tick and
 * removes the unavailable routing row written for the review job that never
 * existed, so the merge gate cannot read that dead row as the newest decision.
 * A throw keeps the request too.
 */
export async function releasePendingRoutedReviews(input: ReleasePendingRoutedReviewsInput): Promise<void> {
  for (const row of input.store.listSettings('pending_review_routing:')) {
    const rest = row.key.slice('pending_review_routing:'.length)
    const separator = rest.indexOf(':')
    const repoId = separator === -1 ? '' : rest.slice(0, separator)
    const jobId = separator === -1 ? '' : rest.slice(separator + 1)
    const repo = repoId === '' ? undefined : input.store.getRepo(repoId)
    if (repo === undefined || jobId === '' || input.store.getJob(jobId) === undefined) {
      input.store.deleteSetting(row.key)
      continue
    }
    if (input.store.activeJobForRepo(repo.id) !== undefined) continue
    try {
      const result = await queueRoutedReview({ store: input.store, config: input.config, githubApp: input.githubApp, jobId, enqueue: input.enqueue, reader: input.reader })
      if (result.status === 'parked') continue
      if (result.status === 'retryable') {
        deleteReviewRouting(input.store, result.reviewJobId)
        continue
      }
      input.store.deleteSetting(row.key)
    } catch (error) {
      log.warn('parked review routing was not released', { repo: repo.id, error: String(error) })
    }
  }
}

/** The stored decision for a review job, for the job page (#1397). */
export function reviewRoutingForJob(store: Store, jobId: string): ReviewRoutingRow | undefined {
  return getReviewRoutingByJob(store, jobId)
}
