// Parked follow-up and mention bookkeeping for the job service.
// One pull request at one head has one parked request; one repository has one
// pending mention. The keys and the merge rule live here so the service reads
// as the flow that uses them.
import { createHash } from 'node:crypto'
import type { ReviewAuthor } from '../lib/revisionBudget.js'
import type { FollowUpRequest, FollowUpTrigger } from './service.js'

// #251: the follow-up's duplicate key and parked key are both built from this,
// never from `reason` alone. `reason` is the constant `review requested changes`
// for a review, so keying on it collapsed two different requests on one commit
// into a duplicate, and overwrote the first parked request with the second.
export function followUpFingerprint(reason: string, instruction: string | undefined): string {
  return createHash('sha256').update(`${reason}\n${instruction ?? ''}`).digest('hex').slice(0, 16)
}

export interface ParkedFollowUpRequest {
  reason: string
  instruction?: string
  trigger?: FollowUpTrigger
  reviewAuthor?: ReviewAuthor
}

// One pull request at one head has ONE parked request, whatever arrived while the
// review was running: the second update merges into the first, and the release
// pass then queues one job carrying both. Keying the park by the request's
// fingerprint turned two updates into two rows and later two jobs.
// #637: the identity a mention job was started for, so a second mention with the
// same identity is recognised without reading the job's goal.
export function mentionJobKey(jobId: string): string {
  return `mention_job:${jobId}`.slice(0, 300)
}

// One parked mention per repository: the newest one is what starts next, so a
// second mention replaces the first instead of queueing behind it.
export function pendingMentionKey(repoId: string): string {
  return `pending_mention:${repoId}`.slice(0, 300)
}

// #1624: a head is a commit, never a job id or any other id-shaped string. The
// parked key, the duplicate key and the revision counter are all built from it,
// so one rule says what a head is: a full lowercase 40-hex commit sha.
export function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

// A request whose head cannot be read yet is parked without one and the replay
// pass fills the head in. The key carries the head only when there really is a
// commit, so no row can be keyed by an id that does not exist.
export function pendingFollowUpKey(repoId: string, prUrl: string, headSha: string | null): string {
  return `pending_followup:${repoId}:${prUrl}:${isCommitSha(headSha) ? headSha : ''}`.slice(0, 300)
}

// #637: one parked row may hold several requests, but the replay starts one job,
// so the row carries one author. A person's request wins: merging must never let
// a budget refuse a job the budget would have allowed on its own. Otherwise the
// strictest bot class present wins, so a third-party bot's single fix is charged
// to it rather than hidden behind the platform's own larger allowance.
export function parkedReviewAuthor(requests: ParkedFollowUpRequest[]): ReviewAuthor | undefined {
  const authors = new Set<ReviewAuthor>()
  for (const request of requests) {
    if (request.reviewAuthor !== undefined) authors.add(request.reviewAuthor)
  }
  if (authors.has('human')) return 'human'
  if (authors.has('bot')) return 'bot'
  if (authors.has('reviewer')) return 'reviewer'
  return undefined
}

function isReviewAuthor(value: unknown): value is ReviewAuthor {
  return value === 'human' || value === 'bot' || value === 'reviewer'
}

// #2083: the parked row is untrusted JSON from an earlier process. A request is
// admitted only when its documented fields have the documented shapes, so a
// malformed row cannot inject a non-string reason or object instruction into
// the next job's goal.
function parkedEntry(value: unknown): ParkedFollowUpRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const entry = value as Record<string, unknown>
  if (typeof entry.reason !== 'string' || entry.reason === '') return null
  if (entry.instruction !== undefined && typeof entry.instruction !== 'string') return null
  if (entry.trigger !== undefined && (typeof entry.trigger !== 'object' || entry.trigger === null || Array.isArray(entry.trigger))) return null
  if (entry.reviewAuthor !== undefined && !isReviewAuthor(entry.reviewAuthor)) return null
  return {
    reason: entry.reason,
    ...(entry.instruction === undefined ? {} : { instruction: entry.instruction }),
    ...(entry.trigger === undefined ? {} : { trigger: entry.trigger as FollowUpTrigger }),
    ...(entry.reviewAuthor === undefined ? {} : { reviewAuthor: entry.reviewAuthor }),
  }
}

export function mergeParkedFollowUp(existingJson: string | undefined, input: FollowUpRequest): string {
  const requests: ParkedFollowUpRequest[] = []
  if (existingJson !== undefined) {
    try {
      const parsed: unknown = JSON.parse(existingJson)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        if (Array.isArray(record.requests)) {
          for (const raw of record.requests) {
            const entry = parkedEntry(raw)
            if (entry !== null) requests.push(entry)
          }
        } else {
          const legacy = parkedEntry(record)
          if (legacy !== null) requests.push(legacy)
        }
      }
    } catch {
      // A corrupt parked row is replaced by the request in hand: losing the
      // trigger that is arriving is worse than losing a row nobody can read.
    }
  }
  const incoming: ParkedFollowUpRequest = {
    reason: input.reason,
    ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
    ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
    ...(input.reviewAuthor === undefined ? {} : { reviewAuthor: input.reviewAuthor }),
  }
  const duplicate = requests.some((request) =>
    request.reason === incoming.reason &&
    (request.instruction ?? '') === (incoming.instruction ?? '') &&
    (request.trigger?.commentId ?? '') === (incoming.trigger?.commentId ?? ''))
  if (!duplicate) requests.push(incoming)
  const reasons = [...new Set(requests.map((request) => request.reason))]
  const instructions = requests.flatMap((request) => (request.instruction === undefined || request.instruction === '' ? [] : [request.instruction]))
  const author = parkedReviewAuthor(requests)
  const merged = {
    prUrl: input.prUrl,
    branch: input.branch,
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
    reason: reasons.join(', '),
    headSha: input.headSha,
    ...(instructions.length === 0 ? {} : { instruction: instructions.join(' — also: ') }),
    ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
    // #637: the replay reads this row as a `FollowUpRequest`, so the author has
    // to be at the top level; keeping it only inside `requests` made every
    // parked fix start with no budget decision and no counter.
    ...(author === undefined ? {} : { reviewAuthor: author }),
    requests,
  }
  return JSON.stringify(merged)
}
