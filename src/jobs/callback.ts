// #1227: the callback seam, moved out of the Jobs service so a callback change
// is reviewed against one invariant set — authentication, the per-job lock,
// idempotency, the lease-epoch fence and PR/issue binding — rather than beside
// merge and verification. The class keeps every public method and delegates.
//
// Nothing here reaches the store except through its methods, and the parts of a
// terminal transition that belong to the class (finish, merge, follow-up
// release, budget) arrive as hooks, named after the methods they stand for.

import type { Config } from '../config.js'
import type { JobRow, RepoRow, Store } from '../db.js'
import { formatReviewOutcomeDetail } from '../db.js'
import type { Attribution } from '../lib/attribution.js'
import { parseAttribution } from '../lib/attribution.js'
import { isValidBranchName } from '../lib/branches.js'
import type { Evidence } from '../lib/evidence.js'
import { parseEvidence } from '../lib/evidence.js'
import type { FailureCode } from '../lib/failure.js'
import { normalizeReviewInstruction } from '../lib/followUpInstruction.js'
import { parseModelRun } from '../lib/modelRun.js'
import { parseRedTestRun } from '../lib/evidence.js'
import { redTestEvidence } from '../lib/redTest.js'
import { redact, randomId, safeEqual, sha256Hex } from '../lib/secrets.js'
import { checkStage, parseStageMode } from '../lib/stages.js'
import type { ResolvedPolicyStageMerge } from '../lib/policy.js'
import { verifyContextBundleEcho } from '../lib/contextBundle.js'
import { nowIso } from '../lib/time.js'
import { parseTriage } from '../lib/triage.js'
import { parseJobDecision, type JobDecision } from '../lib/uncertainty.js'
import { missingWorkTypeEvidence } from '../lib/workTypes.js'
import type { JobSpans } from './jobSpans.js'
import { parseIssueUrl, parsePrUrl } from './prUrl.js'
import type { CallbackPayload, ReviewFollowUp } from './service.js'
import { parseToolEvents } from './toolEvents.js'

export type CallbackAnswer = { ok: boolean; status?: number; error?: string; duplicate?: boolean }

/** What a terminal callback hands the class, unchanged from `Jobs.finish`. */
interface FinishResult {
  status: 'succeeded' | 'failed' | 'quota_exhausted'
  branch?: string
  prUrl?: string | null
  issueUrl?: string | null
  reviewScore?: number
  summary?: string
  error?: string
  errorCode?: FailureCode
}

export interface CallbackContext {
  store: Store
  config: Config
  jobSpans: JobSpans
  /** The per-job serialisation map `Jobs` owns; two processes still race, so the
   * terminal transition below is also guarded by its own compare-and-set. */
  locks: Map<string, Promise<void>>
  /** The class's guarded terminal transition; `false` means another delivery won. */
  finish: (jobId: string, result: FinishResult, revoke: () => void, attribution?: Attribution | null, evidence?: Evidence | null, fingerprint?: string | null, owner?: { worker: string; epoch: number } | null, reap?: boolean) => boolean
  verifyAndMaybeMerge: (jobId: string) => Promise<void>
  releasePendingFollowups: (repoId: string) => Promise<void>
  releasePendingMention: (repoId: string) => Promise<void>
  queueReviewFollowUps: (job: JobRow, followUps: ReviewFollowUp[]) => Promise<void>
  enforceJobBudget: (job: JobRow, repo: RepoRow | undefined) => Promise<void>
  /** #1642: the stage mode and merge method the policy documents resolve for this
   * repository. The class owns the read so the gate and `path_guard_json` cannot
   * disagree about which switch a job ran under. */
  resolvedStageMerge: (repo: RepoRow) => ResolvedPolicyStageMerge
  consumeCoordination: (jobId: string) => boolean
  pastHardTimeout: (job: JobRow) => boolean
}

function progressSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { summary?: unknown }
      if (typeof parsed.summary === 'string' && parsed.summary.trim() !== '') return redact(parsed.summary).slice(0, 4000)
    } catch {}
  }
  return redact(value).slice(0, 4000)
}

// #1040: the agent reports the base run, so the job classifies it here and
// stores the record beside the prose. A run taken on another tree is kept as
// `base-mismatch`, and a job that reports no run gets no record and no verdict.
function withRedTestRecord(evidence: Evidence | null, payload: unknown, jobBaseSha: string | null): Evidence | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return evidence
  const raw = payload as Record<string, unknown>
  const run = parseRedTestRun(raw.baseRun)
  if (run === null) return evidence
  const base: Evidence = evidence ?? {}
  return { ...base, redTest: redTestEvidence(run, parseRedTestRun(raw.repeat), jobBaseSha) }
}

// The canonical form of a terminal report. Two deliveries that describe the same
// result produce the same value, so a replay is a no-op while a contradicting
// report is a conflict (docs/decisions/0004, section 2).
function terminalFingerprint(input: {
  status: string
  branch?: string
  prUrl?: string | null
  issueUrl?: string | null
  reviewScore?: number
  evidence: Evidence | null
  attribution: Attribution | null
  followUps: ReviewFollowUp[]
}): string {
  return sha256Hex(JSON.stringify({
    status: input.status,
    branch: input.branch ?? null,
    prUrl: input.prUrl ?? null,
    issueUrl: input.issueUrl ?? null,
    reviewScore: input.reviewScore ?? null,
    evidence: input.evidence,
    attribution: input.attribution,
    followUps: input.followUps.map((entry) => ({ prUrl: entry.prUrl, branch: entry.branch, headSha: entry.headSha ?? null })),
  }))
}

export async function handleCallback(ctx: CallbackContext, jobId: string, secret: string, payload: CallbackPayload): Promise<CallbackAnswer> {
    const job = ctx.store.getJob(jobId)
    if (job === undefined) return { ok: false, status: 404, error: 'job not found' }
    if (!safeEqual(sha256Hex(secret), job.callback_hash)) return { ok: false, status: 401, error: 'bad callback secret' }
    // Serialised per job inside this process; the guarded terminal transition in
    // applyCallback covers a second process.
    return withJobLock(ctx.locks, jobId, () => applyCallback(ctx, jobId, payload))
  }

  // #381: the question is a wait, not a failure. The row keeps the question and
  // the reason, the lease is released so the reaper does not read the pause as a
  // stale running job, and the platform token is revoked like any other stop. The
  // inbox card comes from `listJobDecisionsForRepo`; the retry is `retryJob`.
function pauseForDecision(ctx: CallbackContext, job: JobRow, decision: JobDecision): void {
    const reason = redact(decision.why).slice(0, 1000)
    const token = job.platform_token_hash === null ? undefined : ctx.store.findApiToken(job.platform_token_hash)
    if (token !== undefined) ctx.store.revokeApiToken(token.id, token.user_id)
    ctx.store.updateJob(job.id, {
      status: 'paused',
      error: reason,
      decision_json: JSON.stringify(decision),
      lease_owner: null,
      lease_until: null,
    })
    ctx.store.updateRepo(job.repo_id, { last_status: 'paused', ...(job.kind === 'review' ? { last_review_status: 'paused' } : {}) })
    ctx.store.recordJobEvent({ jobId: job.id, repoId: job.repo_id, userId: job.user_id, kind: 'job.decision', step: job.kind, meta: decision.question })
  }

  // #381: the asking case of a callback, in one place. It answers nothing at all
  // when the payload carries no decision (`undefined`), so a normal finish or
  // heartbeat goes straight to the terminal path. The refusals are ordered so a
  // finished or timed-out job cannot be paused, and that ordering runs once per
  // callback rather than once per route.
function decisionAnswer(ctx: CallbackContext, job: JobRow, status: CallbackPayload['status'], raw: unknown): { ok: boolean; status?: number; error?: string } | undefined {
    if (raw === undefined) return undefined
    if (status === 'running') return { ok: false, status: 400, error: 'a running callback cannot carry a decision' }
    if (job.decision_json !== null) return { ok: false, status: 409, error: 'one decision per job' }
    if (job.status !== 'queued' && job.status !== 'running') return { ok: false, status: 409, error: 'job already finished' }
    if (ctx.pastHardTimeout(job)) return { ok: false, status: 409, error: 'job timed out' }
    const parsed = parseJobDecision(raw)
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.message }
    pauseForDecision(ctx, job, parsed.decision)
    return { ok: true }
  }

export async function applyCallback(ctx: CallbackContext, jobId: string, payload: CallbackPayload): Promise<CallbackAnswer> {
    const job = ctx.store.getJob(jobId)
    if (job === undefined) return { ok: false, status: 404, error: 'job not found' }
    const status = payload.status
    if (status !== 'succeeded' && status !== 'failed' && status !== 'running') return { ok: false, status: 400, error: 'invalid status' }
    // #381: a decision is the other way a run can end. The callback either
    // finishes, asks or reports progress; `decisionAnswer` owns the asking case
    // and returns undefined for the other two, so the terminal path below never
    // sees a decision and this branch only carries that answer back. Keeping the
    // ask in its own method is also what the guard wants: the presence of one
    // callback field must not look like the check in front of the merge path.
    const asked = decisionAnswer(ctx, job, status, payload.decision)
    if (asked !== undefined) return asked
    const repoRow = ctx.store.getRepo(job.repo_id)
    // A callback link is stored only when it belongs to this job's repository.
    // prOrigin() derives that origin from the row (recorded html_url first, else
    // the configured API base), so no host is written down here. An absent field
    // leaves the column alone; a present value that cannot be placed is null.
    const repoLink = (value: unknown, kind: 'pull' | 'issues'): string | null | undefined => {
      if (typeof value !== 'string') return undefined
      // The callback contract is https-only, and a value longer than the column
      // bound cannot be stored intact.
      if (repoRow === undefined || value.length > 500 || !value.startsWith('https://')) return null
      const parsed = kind === 'pull'
        ? parsePrUrl(repoRow, value, ctx.config.github.apiBase)
        : parseIssueUrl(repoRow, value, ctx.config.github.apiBase)
      return parsed.ok ? parsed.canonical : null
    }
    const branch = typeof payload.branch === 'string' ? payload.branch.slice(0, 300) : undefined
    const prUrl = repoLink(payload.prUrl, 'pull')
    const issueUrl = repoLink(payload.issueUrl, 'issues')
    const reviewScore = typeof payload.reviewScore === 'number' && Number.isFinite(payload.reviewScore) ? Math.max(0, Math.min(100, Math.round(payload.reviewScore))) : undefined
    const summary = progressSummary(payload.summary)
    const error = typeof payload.error === 'string' ? redact(payload.error).slice(0, 2000) : undefined
    const attribution = parseAttribution(payload.attribution)
    const evidence = withRedTestRecord(parseEvidence(payload.evidence), payload.evidence, job.base_sha)
    const checkpoint = typeof payload.checkpoint === 'string' ? redact(payload.checkpoint.trim()).slice(0, 4000) : undefined
    // #369: the echo is the runner's claim about what it read, so it is checked
    // against the bytes the row stored rather than against the hash the row
    // reports. A job with no sealed bundle records `missing`, and a callback that
    // names another job's bundle records `mismatch`; neither is ever `verified`.
    // #1124: it is computed here, beside the parsed payload, but written only on
    // an accepted transition (see recordContextVerdict below), because a refused
    // callback must leave the verdict the accepted one established.
    const contextEcho = typeof payload.contextBundleHash === 'string' ? payload.contextBundleHash.slice(0, 100) : null
    const contextVerdict = verifyContextBundleEcho(job.context_bundle_json, job.context_bundle_hash, contextEcho)
    // #1949: the branch must also stay off the repository's reserved branches.
    // A job whose base branch is not the repository default would otherwise
    // accept `branch: 'main'` and write the default branch onto the job; the
    // same repository dimension `followUp` already enforces.
    if (branch !== undefined) {
      const reserved = new Set<string>()
      if (job.base_branch !== null && job.base_branch !== '') reserved.add(job.base_branch)
      if (repoRow !== undefined) {
        if (repoRow.target_branch !== '') reserved.add(repoRow.target_branch)
        if (repoRow.upstream_default_branch !== '') reserved.add(repoRow.upstream_default_branch)
        if (repoRow.default_branch !== '') reserved.add(repoRow.default_branch)
      }
      if (!isValidBranchName(branch) || reserved.has(branch)) {
        return { ok: false, status: 400, error: 'invalid branch' }
      }
    }
    // #1602: a follow-up entry carries a branch that nothing checked, so a name
    // that can never start a fix was queued and refused only later, after the
    // review job had finished and the parked row was released. The entry is
    // refused here, where the bridge can still retry a corrected payload, and
    // the message names the follow-up field so it cannot be confused with the
    // top-level `invalid branch` refusal above.
    const followUps: ReviewFollowUp[] = []
    if (job.kind === 'review') {
      // #1628: the shape check used to be `Array.isArray` alone, so a present
      // field in the wrong shape (`{}`, a string, a single object) was read as
      // "no follow-ups", the callback answered 200 and the list was lost. Only a
      // review job schedules fixes, so only a review callback is held to this:
      // on any other kind the field means nothing and is not part of the
      // contract.
      if (payload.followUps !== undefined && !Array.isArray(payload.followUps)) {
        return { ok: false, status: 400, error: 'followUps must be an array' }
      }
      for (const [index, entry] of (payload.followUps ?? []).entries()) {
        // #1656: the loop used to accept ten entries and `break`, so an eleventh
        // request existed in the bridge's payload and nowhere in Fledge. The cap
        // is a refusal at the top of the iteration, after the per-entry checks of
        // the entries before it and before the fingerprint or any write, so a
        // corrected payload can be retried and the message names the first index
        // the caller has to drop.
        if (followUps.length === 10) {
          return { ok: false, status: 400, error: `too many follow-ups: followUps[${index}] and later (at most 10)` }
        }
        // #1628: every unusable entry is refused by name, like the branch rule
        // below, so the bridge can retry a corrected payload while the job is
        // still open. Dropping it took the only copy of the reviewer's request
        // with it: the job is terminal once this callback is accepted.
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          return { ok: false, status: 400, error: `followUps[${index}] must be an object` }
        }
        const value = entry as Record<string, unknown>
        const prUrl = repoLink(value.prUrl, 'pull')
        if (prUrl === null || prUrl === undefined) {
          return { ok: false, status: 400, error: `followUps[${index}].prUrl must be a pull request URL in this repository` }
        }
        const branch = typeof value.branch === 'string' ? value.branch.trim().slice(0, 300) : ''
        if (!isValidBranchName(branch)) {
          return { ok: false, status: 400, error: `invalid follow-up branch: followUps[${index}].branch` }
        }
        const baseBranch = typeof value.baseBranch === 'string' ? value.baseBranch.slice(0, 300) : undefined
        if (baseBranch !== undefined && !isValidBranchName(baseBranch)) {
          return { ok: false, status: 400, error: `invalid follow-up branch: followUps[${index}].baseBranch` }
        }
        followUps.push({
          prUrl,
          branch,
          ...(baseBranch === undefined ? {} : { baseBranch }),
          ...(typeof value.headSha === 'string' ? { headSha: value.headSha.slice(0, 100) } : {}),
          ...(typeof value.reason === 'string' ? { reason: value.reason.slice(0, 300) } : {}),
          // #794: the reviewer's own words are parsed, not dropped. The carrier
          // (#251) bounds the line at REVIEW_INSTRUCTION_MAX and collapses it to
          // one line, so the callback accepts the same normalised form the
          // webhook path writes; a field the parser omits is a silent loss for
          // every follow-up parked behind a review job. Redaction runs before
          // the slice, like every other callback string.
          ...(typeof value.instruction === 'string' ? { instruction: normalizeReviewInstruction(redact(value.instruction)) } : {}),
        })
      }
    }
    const fingerprint = terminalFingerprint({ status, branch, prUrl, issueUrl, reviewScore, evidence, attribution, followUps })
    // A finished job answers a replay with the same fingerprint as a no-op and
    // any other terminal report as a conflict; see docs/decisions/0004.
    if (job.status !== 'queued' && job.status !== 'running') {
      if (job.callback_fingerprint !== null && job.callback_fingerprint === fingerprint) return { ok: true, duplicate: true }
      return { ok: false, status: 409, error: 'job already finished' }
    }
    // A terminal report after the hard timeout cannot finalise the job; the reaper
    // owns that decision, so a late success does not rewrite a timed-out run.
    if (status !== 'running' && ctx.pastHardTimeout(job)) return { ok: false, status: 409, error: 'job timed out' }
    // A queued job has no dispatched worker yet, so a heartbeat may not promote it.
    if (status === 'running' && job.status !== 'running') return { ok: false, status: 409, error: 'job not dispatched' }
    // #1430: the tool calls the bridge ran. A payload that carries them with no
    // stage on record is refused, not re-attributed: the alternative is a span
    // hanging off a stage that never existed, and the refusal is a job event so
    // the gap is visible. Emission precedes `finish` below, which closes the root
    // and drops the stage record.
    const toolEvents = parseToolEvents(payload.toolEvents)
    if (!toolEvents.ok) return { ok: false, status: 400, error: `bad_tool_event: ${toolEvents.error}` }
    let duplicateCalls = 0
    if (toolEvents.events.length > 0) {
      if (ctx.jobSpans.currentStage(jobId) === undefined) {
        ctx.store.recordJobEvent({ jobId, repoId: job.repo_id, userId: job.user_id, kind: 'job.tool_event', step: job.kind, meta: 'refused:no_active_stage' })
        return { ok: false, status: 409, error: 'no_active_stage' }
      }
      // One span per call id per job: a bridge retries a delivery, so the same
      // id arriving in a later request is the same call. The repeat is answered
      // as a duplicate below instead of doubling the trace.
      for (const event of toolEvents.events) {
        if (ctx.jobSpans.toolEvent(job, event) === 'duplicate') duplicateCalls += 1
      }
    }
    // #1124: the verdict belongs to the callback that was accepted, so it is
    // written after the delivery has passed every guard above and claimed its
    // own transition below. A callback answered 4xx writes nothing, and the loser
    // of a concurrent finish does not overwrite the winner's verdict.
    const recordContextVerdict = (): void => {
      if (contextVerdict.state === 'mismatch') {
        ctx.store.audit(job.user_id, 'job.context_bundle_mismatch', `${jobId}: ${contextVerdict.detail}`.slice(0, 300))
      }
      ctx.store.updateJob(jobId, { context_bundle_state: contextVerdict.state })
    }
    const revoke = (): void => {
      const row = ctx.store.findApiToken(job.platform_token_hash ?? '')
      if (row !== undefined) ctx.store.revokeApiToken(row.id, row.user_id)
    }
    // #513: discovery is issue-only. The prompt says so, but the callback is the
    // boundary that actually protects the repository from a timer-produced PR.
    if (job.kind === 'discover' && (branch !== undefined || (prUrl !== undefined && prUrl !== null))) {
      const message = 'DISCOVERY_PR_FORBIDDEN: discovery may create one issue, not a branch or PR.'
      ctx.store.audit(job.user_id, 'job.discovery_pr_forbidden', `${jobId}: branch=${branch ?? '-'} pr=${prUrl ?? '-'}`)
      if (status === 'running') return { ok: false, status: 400, error: message }
      ctx.finish(jobId, { status: 'failed', error: message, issueUrl }, revoke, attribution, evidence, fingerprint)
      return { ok: false, status: 422, error: message }
    }
    // #390: triage is the work type that may not touch the repository. The prompt
    // says so; this is the boundary that enforces it.
    if (job.kind === 'triage' && (branch !== undefined || (prUrl !== undefined && prUrl !== null))) {
      const message = 'TRIAGE_PR_FORBIDDEN: triage may not create a branch, a pull request or a merge.'
      ctx.store.audit(job.user_id, 'job.triage_pr_forbidden', `${jobId}: branch=${branch ?? '-'} pr=${prUrl ?? '-'}`)
      if (status === 'running') return { ok: false, status: 400, error: message }
      ctx.finish(jobId, { status: 'failed', error: message, issueUrl }, revoke, attribution, evidence, fingerprint)
      return { ok: false, status: 422, error: message }
    }
    // #390: the triage report is the job's whole output, so a success without one
    // is not a success. It is checked before the generic evidence gate because a
    // prose summary is exactly what this replaces.
    const triage = job.kind === 'triage' ? parseTriage(payload.triage) : null
    if (job.kind === 'triage' && status === 'succeeded' && triage === null) {
      const message = 'TRIAGE_UNVERIFIED: the triage report is missing or malformed.'
      ctx.store.event('job_triage_unverified', { userId: job.user_id, repoId: job.repo_id, jobId })
      ctx.store.audit(job.user_id, 'job.triage_unverified', jobId)
      ctx.finish(jobId, { status: 'failed', error: message, errorCode: 'TRIAGE_UNVERIFIED' }, revoke, attribution, evidence, fingerprint)
      return { ok: false, status: 422, error: message }
    }
    // #390 review: the board is rendered as live links on the job page, so every
    // link in it has to name an issue of this repository. `parseTriage` can only
    // check the scheme; the repository's own parser is what knows the origin, and
    // a board that points a reader at any host is a phishing surface, not a report.
    const triageLinks = triage === null ? [] : [...triage.items.map((item) => item.url), ...(triage.next === null ? [] : [triage.next.url])]
    if (job.kind === 'triage' && status === 'succeeded' && triageLinks.some((url) => repoLink(url, 'issues') === null)) {
      const message = 'TRIAGE_UNVERIFIED: the triage board links an issue that is not in this repository.'
      ctx.store.event('job_triage_unverified', { userId: job.user_id, repoId: job.repo_id, jobId })
      ctx.store.audit(job.user_id, 'job.triage_unverified', `${jobId}: foreign link`)
      ctx.finish(jobId, { status: 'failed', error: message, errorCode: 'TRIAGE_UNVERIFIED' }, revoke, attribution, evidence, fingerprint)
      return { ok: false, status: 422, error: message }
    }
    // Only a callback that will be acted on may refresh the stall window.
    ctx.store.touchJobCallback(jobId)
    if (status === 'running') {
      recordContextVerdict()
      ctx.store.updateJob(jobId, {
        status: 'running',
        started_at: job.started_at ?? nowIso(),
        ...(branch === undefined ? {} : { branch }),
        ...(prUrl === undefined ? {} : { pr_url: prUrl }),
        ...(issueUrl === undefined ? {} : { issue_url: issueUrl }),
        ...(reviewScore === undefined ? {} : { review_score: reviewScore }),
        ...(summary === undefined ? {} : { summary }),
        ...(attribution === null ? {} : { attribution_json: JSON.stringify(attribution) }),
        ...(evidence === null ? {} : { evidence_json: JSON.stringify(evidence) }),
        ...(checkpoint === undefined ? {} : { checkpoint }),
      })
      ctx.store.recordJobEvent({
        jobId,
        repoId: job.repo_id,
        userId: job.user_id,
        kind: 'job.progress',
        step: job.kind,
        ...(summary === undefined ? {} : { meta: summary }),
      })
      // #639: a heartbeat that carries a checkpoint is the running job's next
      // checkpoint, so a notice left by a related task is taken here and the job
      // keeps its claim. A heartbeat without one is progress, not a checkpoint.
      if (checkpoint !== undefined) ctx.consumeCoordination(jobId)
      // #357: a checkpoint is the earliest place a recorded cost exists without
      // a second model call, so it is where a pause/cancel budget acts.
      await ctx.enforceJobBudget(job, repoRow)
      // A delivery whose every tool call was already recorded is a replay: it
      // adds no span, and the bridge learns that from the answer.
      return toolEvents.events.length > 0 && duplicateCalls === toolEvents.events.length ? { ok: true, duplicate: true } : { ok: true }
    }
    if (status === 'succeeded') {
      // #1642: the gate reads the resolved pair, not the repository column, so a
      // user default or repository document of `enforced` reaches `checkStage`
      // exactly as the record in `path_guard_json` reports it.
      const stageMode = repoRow === undefined ? 'off' : parseStageMode(ctx.resolvedStageMerge(repoRow).stageMode) ?? 'off'
      const stage = checkStage(stageMode, job.kind, evidence, attribution, reviewScore)
      if (!stage.ok) {
        const detail = stage.errors.join('；')
        const meta = `stage:${stageMode}:${stage.errors.join('|')}`.slice(0, 500)
        ctx.store.event('stage_evidence_missing', { userId: job.user_id, repoId: job.repo_id, jobId, meta })
        ctx.store.recordJobEvent({ jobId, repoId: job.repo_id, userId: job.user_id, kind: 'stage.missing', step: job.kind, meta })
        ctx.store.audit(job.user_id, stageMode === 'enforced' ? 'job.stage_missing' : 'job.stage_missing_shadow', `${jobId}: ${detail}`.slice(0, 600))
        if (stageMode === 'enforced') {
          const message = `STAGE_EVIDENCE_MISSING: ${detail}`
          ctx.store.notify(job.user_id, 'job', `${job.kind} 任务 ${jobId} 缺少阶段证据：${detail}`)
          ctx.finish(jobId, { status: 'failed', branch, prUrl, issueUrl, summary, error: message, errorCode: 'STAGE_EVIDENCE_MISSING' }, revoke, attribution, evidence, fingerprint)
          return { ok: false, status: 422, error: message }
        }
      }
      // #390: a typed work type fails closed when its own evidence is absent. The
      // iterate type keeps the stage gate above as its rule, so this second gate
      // only covers the work types that declare a different contract; it is not a
      // second opinion on the same rule.
      if (job.work_type !== 'iterate') {
        const missing = missingWorkTypeEvidence(job.work_type, evidence)
        if (missing.length > 0) {
          const detail = missing.map((key) => `evidence.${key}`).join(', ')
          const message = `WORK_TYPE_UNVERIFIED: ${job.work_type} 缺少证据：${detail}`
          ctx.store.event('work_type_evidence_missing', { userId: job.user_id, repoId: job.repo_id, jobId, meta: `${job.work_type}:${missing.join('|')}`.slice(0, 400) })
          ctx.store.audit(job.user_id, 'job.work_type_unverified', `${jobId}: ${job.work_type} ${detail}`.slice(0, 600))
          ctx.finish(jobId, { status: 'failed', branch, prUrl, issueUrl, summary, error: message, errorCode: 'WORK_TYPE_UNVERIFIED' }, revoke, attribution, evidence, fingerprint)
          return { ok: false, status: 422, error: message }
        }
      }
    }
    const claimed = ctx.finish(jobId, { status, branch, prUrl, issueUrl, reviewScore, summary, error }, revoke, attribution, evidence, fingerprint)
    if (!claimed) {
      // Another delivery won the transition while this one was in flight.
      const latest = ctx.store.getJob(jobId)
      if (latest !== undefined && latest.callback_fingerprint !== null && latest.callback_fingerprint === fingerprint) return { ok: true, duplicate: true }
      return { ok: false, status: 409, error: 'job already finished' }
    }
    recordContextVerdict()
    if (checkpoint !== undefined) {
      ctx.store.updateJob(jobId, { checkpoint })
      ctx.consumeCoordination(jobId)
    }
    if (status === 'succeeded' && followUps.length > 0) {
      await ctx.queueReviewFollowUps(job, followUps)
      await ctx.releasePendingFollowups(job.repo_id)
      await ctx.releasePendingMention(job.repo_id)
    }
    if (status === 'succeeded' && job.kind === 'triage' && triage !== null) {
      // The board is the record, and its first row is what the scheduler can pick
      // up: a work item for the proposal is the same path discovery already uses.
      ctx.store.updateJob(jobId, { triage_json: JSON.stringify(triage) })
      const next = triage.next
      if (next !== null) {
        const priority = triage.items.find((item) => item.issue === next.issue)?.priority ?? 0
        const existing = ctx.store.findWorkItemByIssueUrl(job.repo_id, next.url)
        if (existing === undefined) {
          ctx.store.createWorkItem({ id: randomId('work'), repoId: job.repo_id, userId: job.user_id, title: next.title, issueUrl: next.url, state: 'proposed', priority })
        } else if (existing.state !== 'closed' && existing.state !== 'merged') {
          ctx.store.updateWorkItem(existing.id, { priority })
        }
        ctx.store.audit(job.user_id, 'job.triage_proposal', `${jobId}: #${next.issue} -> work item`)
      }
    }
    if (status === 'succeeded' && job.work_item_id !== null) {
      const item = ctx.store.getWorkItem(job.work_item_id)
      if (item !== undefined && job.kind === 'scope') ctx.store.updateWorkItem(item.id, { state: 'assigned' })
      if (item !== undefined && job.kind === 'verify') ctx.store.updateWorkItem(item.id, { state: 'in_review' })
    }
    if (status === 'succeeded' && job.kind === 'review' && job.work_item_id !== null) {
      const item = ctx.store.getWorkItem(job.work_item_id)
      if (item !== undefined) {
        const outcome = followUps.length > 0 || (reviewScore !== undefined && reviewScore < 80) ? 'changes_requested' : 'approved'
        ctx.store.updateWorkItem(item.id, { state: outcome })
        // #794: the recorded decision carries its own identity — the review job,
        // the model that answered, and the tip that review covered. The review's
        // own follow-up is the only place the tip is reported for this PR; a
        // review with no body has none, and then the row says `-` instead of
        // borrowing the merge tip.
        const reviewModel = parseModelRun(job.model_json)?.model?.label ?? null
        const reviewedTip = item.pr_url === null
          ? null
          : followUps.find((follow) => follow.prUrl === item.pr_url)?.headSha ?? null
        ctx.store.audit(job.user_id, 'work_item.review_outcome', formatReviewOutcomeDetail({
          workItemId: item.id,
          outcome,
          score: reviewScore ?? null,
          reviewJobId: job.id,
          model: reviewModel,
          tip: reviewedTip,
        }))
      }
    }
    if (status === 'succeeded') await ctx.verifyAndMaybeMerge(jobId)
    return { ok: true }
  }

export async function withJobLock<T>(locks: Map<string, Promise<void>>, jobId: string, run: () => Promise<T>): Promise<T> {
    const previous = locks.get(jobId) ?? Promise.resolve()
    const current = previous.then(run, run)
    const tail = current.then(() => undefined, () => undefined)
    locks.set(jobId, tail)
    try {
      return await current
    } finally {
      if (locks.get(jobId) === tail) locks.delete(jobId)
    }
  }
