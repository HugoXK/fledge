import type { JobRow } from '../db.js'
import { compareQueued } from './queueOrder.js'

// #565: one rule for "where is this job in the queue?". #1683: that rule lives in
// `queueOrder.ts` and the claimer's `ORDER BY` is generated from it, so the
// console cannot answer with a second order. `created_at` is deliberately not a
// key: `updateJob` re-issues `queue_seq` when a priority really changes (#545),
// so arrival time stops matching queue position exactly when a user moves a job,
// and the page used to name the wrong row as next.
export interface QueueRank {
  position: number
  total: number
}

function aheadOf(candidate: JobRow, job: JobRow): boolean {
  return compareQueued(candidate, job) < 0
}

/** Position and total for every queued row, keyed by job id. */
export function queueRanks(queued: JobRow[]): Map<string, QueueRank> {
  const ranks = new Map<string, QueueRank>()
  for (const job of queued) {
    const ahead = queued.filter((other) => aheadOf(other, job)).length
    ranks.set(job.id, { position: ahead + 1, total: queued.length })
  }
  return ranks
}

export function rankQueued(queued: JobRow[], jobId: string): QueueRank | null {
  return queueRanks(queued).get(jobId) ?? null
}

export interface QueueAhead {
  owned: JobRow[]
  othersAhead: number
}

/**
 * The job page belongs to one user, the queue is instance-wide. The ahead-list
 * therefore names only the viewer's own queued jobs; jobs owned by anybody else
 * stay a count with no repository, account, priority or arrival time.
 *
 * `viewerActive` is `Store.listActiveJobsForUser`, which returns queued and
 * running rows in reverse arrival order: it is filtered to queued and re-sorted
 * here, because a running job is a separate fact, not a queue neighbour. The
 * count comes from the instance queue, which is what `position - 1` counts.
 */
export function aheadOfViewer(input: { queued: JobRow[]; viewerActive: JobRow[]; viewerId: string; jobId: string }): QueueAhead {
  const self = input.queued.find((job) => job.id === input.jobId)
  if (self === undefined) return { owned: [], othersAhead: 0 }
  const owned = input.viewerActive
    .filter((job) => job.status === 'queued' && job.id !== input.jobId && job.user_id === input.viewerId && aheadOf(job, self))
    .sort(compareQueued)
  const othersAhead = input.queued.filter((job) => job.id !== input.jobId && job.user_id !== input.viewerId && aheadOf(job, self)).length
  return { owned, othersAhead }
}
