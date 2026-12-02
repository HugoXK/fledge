import type { JobRow } from '../db.js'
import { claimNextQueued } from './dispatch.js'
import type { LeaseHeartbeats } from './leaseHeartbeat.js'
import type { WorkerStore } from '../store.js'

/**
 * #1389: the worker process's loop, separated from the entrypoint so a fake
 * store can drive it. It claims through the #1387 seam (`claimNextQueued`), so
 * the cluster-wide cap stays the one `countRunningJobs()` already enforces, and
 * it renews the lease it holds through `LeaseHeartbeats` — the only renewal
 * timer in this path.
 */
export const FORCED_RELEASE_REASON = 'worker-shutdown-forced-release'

export interface WorkerLoopOptions {
  store: WorkerStore
  worker: string
  leaseMs: number
  maxActive: number
  heartbeats: LeaseHeartbeats
  /** Drives the existing `JobsService` dispatch path for the claimed row. */
  runJob: (job: JobRow) => Promise<void>
  /** How long an empty queue waits before the next claim. */
  idleWaitMs?: number
}

export type WorkerExit = 0 | 2

export class WorkerLoop {
  private readonly options: WorkerLoopOptions
  private stopping = false
  /**
   * #1389 review: the leases this process holds, not the dispatch calls in
   * progress. A bridge that answers `running` returns from the dispatch while
   * the job keeps going, so the row — not the call — is what owns a renewal
   * timer and what a shutdown has to requeue.
   */
  private readonly held = new Map<string, JobRow>()
  private exit: WorkerExit | null = null
  private readonly stopSignal: Promise<void>
  private resolveStop: (() => void) | undefined

  constructor(options: WorkerLoopOptions) {
    this.options = options
    this.stopSignal = new Promise<void>((resolve) => {
      this.resolveStop = resolve
    })
  }

  /** Claim and run at most one job. `empty` is the cap, the queue, or a stop. */
  async tick(): Promise<'claimed' | 'empty'> {
    if (this.stopping) return 'empty'
    const job = claimNextQueued(this.options.store, {
      worker: this.options.worker,
      leaseMs: this.options.leaseMs,
      maxActive: this.options.maxActive,
    })
    if (job === undefined) return 'empty'
    this.held.set(job.id, job)
    this.options.heartbeats.start(this.options.store, job.id, this.options.worker, this.options.leaseMs)
    try {
      // A shutdown does not wait for the job: `settle()` has already requeued it
      // and the epoch fence (`src/db.ts:7736`) discards whatever the abandoned
      // attempt writes afterwards. Waiting here would hang the exit on a job the
      // signal was sent to abort.
      await Promise.race([this.options.runJob(job), this.stopSignal])
    } finally {
      // A dispatch that reported `running` returns here while the bridge still
      // works: clearing the timer now would stop renewing a live lease, and the
      // reap would fail a job that is still running with `JOB_LEASE_EXPIRED`.
      // Only a row that left queued/running releases its timer.
      this.releaseIfFinished(job.id)
    }
    return 'claimed'
  }

  /**
   * Stop claiming and settle the lease this worker holds. The first call wins
   * and a second signal changes nothing: `settle()` is the idempotency guard, so
   * one shutdown writes one release.
   */
  stop(): void {
    this.stopping = true
    this.settle()
    this.resolveStop?.()
  }

  async run(): Promise<WorkerExit> {
    const idleWaitMs = this.options.idleWaitMs ?? 1_000
    try {
      while (!this.stopping) {
        for (const id of [...this.held.keys()]) this.releaseIfFinished(id)
        const outcome = await this.tick()
        if (outcome === 'empty' && !this.stopping) await Promise.race([sleep(idleWaitMs), this.stopSignal])
      }
    } finally {
      this.settle()
    }
    return this.exit ?? 0
  }

  /**
   * A finished job leaves nothing to release (`0`). Every job this process still
   * holds a lease for is put back on the queue with
   * `worker-shutdown-forced-release` on its event trail and its audit, and the
   * process exits `2` when at least one release won its guard.
   */
  private settle(): void {
    if (this.exit !== null) return
    if (this.held.size === 0) {
      this.exit = 0
      return
    }
    let released = 0
    for (const [id, held] of this.held) {
      if (this.releaseHeld(id, held)) released += 1
    }
    this.held.clear()
    this.exit = released > 0 ? 2 : 0
  }

  /** Drops a held lease whose row finished on its own; nothing is written. */
  private releaseIfFinished(id: string): void {
    const current = this.options.store.getJob(id)
    if (current !== undefined && (current.status === 'queued' || current.status === 'running')) return
    this.held.delete(id)
    this.options.heartbeats.clear(id)
  }

  /** One held lease, requeued under the guards the store owns; `false` = nothing written. */
  private releaseHeld(id: string, job: JobRow): boolean {
    // A signal can arrive between the runner's last write and the loop noticing
    // the job ended. Requeueing that row would run a finished job a second time,
    // so the store's own status decides, not the loop's memory of it.
    const current = this.options.store.getJob(id)
    if (current === undefined || (current.status !== 'queued' && current.status !== 'running')) {
      this.options.heartbeats.clear(id)
      return false
    }
    this.options.heartbeats.clear(id)
    // #1389 review: the release is guarded, not `releaseJobLease` followed by an
    // unconditional `updateJob`. That pair cleared a lease this process no longer
    // held (a lapsed lease another worker re-claimed) and left the attempt row
    // `running` beside a queued job.
    //
    // The ownership test is the renewal: it moves `lease_until` only while
    // `lease_owner` is still ours, and an extended lease cannot be claimed or
    // reaped, so the transition below is the only writer for this row until it
    // commits.
    if (!this.options.store.renewJobLease(id, this.options.worker, this.options.leaseMs)) return false
    // Holding the lease, this epoch is the attempt this process started, and
    // `claimJobTerminal` requeues the row and finalises that attempt in one
    // transaction (#247) — the reason the abandoned attempt cannot outlive it.
    const released = this.options.store.claimJobTerminal(
      id,
      'queued',
      null,
      { lease_owner: null, lease_until: null, finished_at: null },
      { epoch: current.lease_epoch, outcome: 'failed', error: 'worker-shutdown' },
    )
    if (!released) return false
    this.options.store.recordJobEvent({
      jobId: job.id,
      repoId: job.repo_id,
      userId: job.user_id,
      kind: 'job.lease_released',
      step: FORCED_RELEASE_REASON,
      meta: FORCED_RELEASE_REASON,
    })
    this.options.store.audit(job.user_id, 'job.lease_forced_release', `${id}: ${FORCED_RELEASE_REASON}`)
    return true
  }
}

// The idle wait is not unref'd: with no other handle pending, an unref'd timer
// lets the event loop empty under the entrypoint's top-level `await`, and Node
// then ends the process with exit code 13 instead of leaving the worker alive.
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
