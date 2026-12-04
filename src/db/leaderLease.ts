// #1390: one process per database schedules. Leadership is a single row whose
// deadline is written and compared by SQLite, so every instance over one
// database reads the same clock, and a restart needs no coordination beyond the
// stored row.
//
// The table is created here rather than in `src/db.ts`'s schema: that file is a
// grandfathered file under the size ratchet (#1333, `scripts/lib/arch-
// grandfather.json`) and may not grow at all, so the statement that owns this
// table lives beside the code that reads it. `ensureLeaderLease` is idempotent
// and runs once per store, from the job service's constructor.

/** The slice of the store these functions use. `Store` satisfies it. */
export interface LeaseStore {
  get<T>(sql: string, ...params: unknown[]): T | undefined
  runChanges(sql: string, ...params: unknown[]): number
}

/** The one leadership row. `deadline` is SQLite `datetime` text, in UTC. */
export interface LeaderLeaseRow {
  holder: string
  deadline: string
}

export const LEADER_LEASE_TABLE = `CREATE TABLE IF NOT EXISTS leader_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  deadline TEXT NOT NULL
)`

/** `datetime(..., modifier)` wants whole seconds with a sign; a negative or
 *  sub-second ttl lands on a deadline that is already expired. */
function leaseModifier(ttlMs: number): string {
  const seconds = Math.trunc(ttlMs / 1000)
  return `${seconds >= 0 ? '+' : ''}${seconds} seconds`
}

export function ensureLeaderLease(store: LeaseStore): void {
  store.runChanges(LEADER_LEASE_TABLE)
}

// Leadership is one row, and the winner is decided by this database. `acquire`
// writes only when no live lease stands, so two processes starting together
// cannot both win and neither consults its own clock. `datetime` keeps the
// deadline in the same shape it is compared in, and a ttl truncated to a whole
// second of `0` leaves a deadline equal to now, which is already expired.
export function acquireLeaderLease(store: LeaseStore, holder: string, ttlMs: number): boolean {
  return store.runChanges(
    `INSERT INTO leader_lease (id, holder, deadline) VALUES (1, ?, datetime('now', ?))
     ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, deadline = excluded.deadline
     WHERE leader_lease.deadline <= datetime('now')`,
    holder, leaseModifier(ttlMs),
  ) > 0
}

// A renew that comes after the deadline is refused: someone else may already
// hold the row, and a deposed leader must not write itself back in.
export function renewLeaderLease(store: LeaseStore, holder: string, ttlMs: number): boolean {
  return store.runChanges(
    `UPDATE leader_lease SET deadline = datetime('now', ?)
     WHERE id = 1 AND holder = ? AND deadline > datetime('now')`,
    leaseModifier(ttlMs), holder,
  ) > 0
}

export function releaseLeaderLease(store: LeaseStore, holder: string): boolean {
  return store.runChanges('DELETE FROM leader_lease WHERE id = 1 AND holder = ?', holder) > 0
}

export function leaderLease(store: LeaseStore): LeaderLeaseRow | undefined {
  return store.get<LeaderLeaseRow>('SELECT holder, deadline FROM leader_lease WHERE id = 1')
}
