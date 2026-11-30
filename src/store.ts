// #1387: the storage seam, per unit rather than one Store-wide interface.
//
// `Store` is a concrete SQLite class with more than a hundred methods, and a
// literal interface of all of them would be larger than the change that needs it
// (measured: 113 distinct `store.*` calls in `src/jobs/service.ts` alone). So the
// seam is declared where a unit actually reads storage, and `Store` satisfies the
// interfaces structurally — nobody is rewritten for the seam's sake.
//
// Slice b carries the rest: `src/app.ts` and `src/views/` still type against
// `Store`, and the ADR says so, so a later reader does not mistake this for a
// finished boundary.
import type { JobRow } from './db.js'

/** The key/value settings a unit reads or writes; one row per key. */
export interface SettingsStore {
  getSetting(key: string): string | undefined
  setSetting(key: string, value: string): void
}

/** The audit trail a unit appends to; a read of it is not part of this seam. */
export interface EventsStore {
  event(name: string, input?: { userId?: string | null; repoId?: string | null; jobId?: string | null; meta?: string | null }): void
  recordJobEvent(input: {
    jobId: string
    repoId?: string | null
    userId?: string | null
    kind: string
    role?: string | null
    step?: string | null
    meta?: string | null
    at?: string
  }): void
}

/** What the queue dispatcher needs to take the next queued job, and nothing else. */
export interface QueueStore {
  countRunningJobs(): number
  claimQueuedJob(owner: string, leaseMs: number): JobRow | undefined
}
