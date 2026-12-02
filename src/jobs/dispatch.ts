import type { JobRow } from '../db.js'
import type { QueueStore } from '../store.js'

/**
 * #1389: the one lease length both entrypoints claim with. The queue dispatcher
 * and the worker process renew at `leaseMs / 5` while a job runs, so a second
 * five-minute literal in the worker would be the second lease value this card
 * forbids.
 */
export const JOB_LEASE_MS = 5 * 60_000

/**
 * #1387: the queue dispatcher's storage decision, extracted so a fake store can
 * drive it without SQLite. Behaviour is the loop it replaces: while fewer than
 * `maxActive` jobs run, take the next queued job; stop at the cap or when the
 * queue is empty. The caller still dispatches one job at a time, so the cap is
 * measured against what is actually running rather than against a batch.
 */
const seam = {
  claimNextQueued(
    store: QueueStore,
    options: { worker: string; leaseMs: number; maxActive: number },
  ): JobRow | undefined {
    if (store.countRunningJobs() >= options.maxActive) return undefined
    return store.claimQueuedJob(options.worker, options.leaseMs)
  },
}

export const { claimNextQueued } = seam
