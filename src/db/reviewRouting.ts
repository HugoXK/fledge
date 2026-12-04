// #1395: the review routing decision is a row, not a live computation. The
// table sits beside `src/db.ts` for the same reason `jobTotals.ts` does: that
// file is grandfathered at its current size and may not grow, so the storage
// for this slice lives in its own module and `db.ts` only embeds the DDL.

import { nowIso } from '../lib/time.js'

/** The machine tokens the row may carry. Exactly one, or none. */
export const FALLBACK_REASONS = [
  'owner-unavailable',
  'owner-overloaded',
  // #1523: the two causes the old token merged. A row written before the split
  // still carries `no-rule-maintainer-fallback`, so it stays accepted.
  'no-codeowners-file',
  'no-rule-matched-paths',
  'no-rule-maintainer-fallback',
  'team-entry-unexpanded',
  'routing-budget',
  'routing-unavailable',
] as const
export type FallbackReason = (typeof FALLBACK_REASONS)[number]

/** The SQLite DDL, embedded into `SCHEMA` by `src/db.ts`. */
export const REVIEW_ROUTING_DDL = `
CREATE TABLE IF NOT EXISTS review_routing (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  pr_url TEXT NOT NULL,
  required_owners TEXT NOT NULL,
  rule_path TEXT,
  rule_line INTEGER,
  reviewer TEXT,
  fallback_reason TEXT,
  load_at_decision INTEGER,
  decided_head_sha TEXT,
  decided_at TEXT NOT NULL,
  UNIQUE (job_id, pr_url)
);
CREATE INDEX IF NOT EXISTS review_routing_pr_idx ON review_routing (repo_id, pr_url);
CREATE INDEX IF NOT EXISTS review_routing_reviewer_idx ON review_routing (reviewer);
`

/**
 * #1396: the row is bound to the head it decided at, so a push that grows the
 * diff cannot merge on a decision taken for an earlier tree. Rows written before
 * the column existed carry NULL and the merge gate refuses them as stale: a
 * decision nobody can tie to a tip is not a decision. The DDL above is what a new
 * database gets; this is the same shape for one that already exists.
 */
export function migrateReviewRoutingColumns(store: { all<T>(sql: string, ...params: unknown[]): T[]; exec(sql: string): void }): void {
  const columns = store.all<{ name: string }>('PRAGMA table_info(review_routing)')
  if (!columns.some((column) => column.name === 'decided_head_sha')) {
    store.exec('ALTER TABLE review_routing ADD COLUMN decided_head_sha TEXT')
  }
}

export interface ReviewRoutingRow {
  id: number
  repo_id: string
  job_id: string
  pr_url: string
  /** The individual logins the matched rule required, in rule order. */
  required_owners: string[]
  /** The `CODEOWNERS` file the matched rule was read from. */
  rule_path: string | null
  rule_line: number | null
  reviewer: string | null
  fallback_reason: FallbackReason | null
  load_at_decision: number | null
  /** The pull-request head the decision was taken at; null on pre-#1396 rows. */
  decided_head_sha: string | null
  decided_at: string
  /**
   * The stored column whose value cannot be read, or null. A row a hand edit or
   * a corrupt write left outside the written contract is refused by the merge
   * gate instead of decoding into "no requirement".
   */
  unreadable: string | null
}

export interface ReviewRoutingInput {
  repoId: string
  jobId: string
  prUrl: string
  requiredOwners: string[]
  rulePath: string | null
  ruleLine: number | null
  reviewer: string | null
  fallbackReason: FallbackReason | null
  loadAtDecision: number | null
  /** The head the decision was taken at. A merge at another head is refused. */
  decidedHeadSha?: string | null
  decidedAt?: string
}

/** The slice of the store this module reads and writes: `Store` itself. */
export interface ReviewRoutingStore {
  get<T>(sql: string, ...params: unknown[]): T | undefined
  all<T>(sql: string, ...params: unknown[]): T[]
  run(sql: string, ...params: unknown[]): void
}

type Row = Omit<ReviewRoutingRow, 'required_owners'> & { required_owners: string }

function decode(row: Row): ReviewRoutingRow {
  let owners: unknown = null
  try {
    owners = JSON.parse(row.required_owners)
  } catch {
    owners = null
  }
  const ownerList = Array.isArray(owners) && owners.every((owner) => typeof owner === 'string')
    ? (owners as string[])
    : null
  const known = row.fallback_reason !== null && FALLBACK_REASONS.includes(row.fallback_reason as FallbackReason)
  const reason = known ? (row.fallback_reason as FallbackReason) : null
  // Mirrors what `insertReviewRouting` refuses to write, so a row outside the
  // contract is a refusal and never quietly becomes "no requirement".
  const unreadable = ownerList === null ? 'required_owners'
    : row.fallback_reason !== null && !known ? 'fallback_reason'
      : reason !== null && row.reviewer === null && reason !== 'no-rule-maintainer-fallback' && reason !== 'routing-unavailable' ? 'reviewer'
        : reason === null && row.reviewer === null ? 'reviewer'
          : reason === null && ownerList.length === 0 ? 'required_owners'
            : null
  return {
    ...row,
    required_owners: ownerList ?? [],
    fallback_reason: reason,
    unreadable,
  }
}

/**
 * One row per decision, keyed by `(job_id, pr_url)`. A replay of the same
 * decision inserts nothing and returns the row that already exists, so a
 * retried enqueue cannot become a second answer.
 */
export function insertReviewRouting(store: ReviewRoutingStore, input: ReviewRoutingInput): ReviewRoutingRow {
  const token = input.fallbackReason
  if (token !== null && !FALLBACK_REASONS.includes(token)) throw new Error(`unknown fallback reason: ${token}`)
  if (token !== null && input.reviewer === null && token !== 'no-rule-maintainer-fallback' && token !== 'routing-unavailable') {
    throw new Error(`fallback ${token} must name the fallback reviewer`)
  }
  if (token === null && input.reviewer === null) throw new Error('a decision with no fallback must name a reviewer')
  store.run(
    `INSERT INTO review_routing
      (repo_id, job_id, pr_url, required_owners, rule_path, rule_line, reviewer, fallback_reason, load_at_decision, decided_head_sha, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (job_id, pr_url) DO NOTHING`,
    input.repoId,
    input.jobId,
    input.prUrl,
    JSON.stringify(input.requiredOwners),
    input.rulePath,
    input.ruleLine,
    input.reviewer,
    input.fallbackReason,
    input.loadAtDecision,
    input.decidedHeadSha ?? null,
    input.decidedAt ?? nowIso(),
  )
  const row = getReviewRoutingByJob(store, input.jobId)
  if (row === undefined) throw new Error(`review routing row ${input.jobId} was not stored`)
  return row
}

/**
 * #1396: a decision that could not be taken must not read as "nothing was
 * required". The row stays, carrying `routing-unavailable`, so the merge gate
 * refuses with its own code instead of passing on an absent row. The owner list
 * is cleared: nobody was matched, and a stale list would outlive its cause.
 */
export function markReviewRoutingUnavailable(store: ReviewRoutingStore, jobId: string): void {
  store.run(
    `UPDATE review_routing
        SET required_owners = '[]', rule_path = NULL, rule_line = NULL, reviewer = NULL,
            fallback_reason = 'routing-unavailable', load_at_decision = NULL
      WHERE job_id = ?`,
    jobId,
  )
}

/** The decision for this repository's pull request, regardless of which job wrote it. */
export function getReviewRouting(store: ReviewRoutingStore, repoId: string, prUrl: string): ReviewRoutingRow | undefined {
  const row = store.get<Row>('SELECT * FROM review_routing WHERE repo_id = ? AND pr_url = ? ORDER BY id DESC LIMIT 1', repoId, prUrl)
  return row === undefined ? undefined : decode(row)
}

/** The decision this review job was dispatched under, for the job page (#1397). */
export function getReviewRoutingByJob(store: ReviewRoutingStore, jobId: string): ReviewRoutingRow | undefined {
  const row = store.get<Row>('SELECT * FROM review_routing WHERE job_id = ? ORDER BY id DESC LIMIT 1', jobId)
  return row === undefined ? undefined : decode(row)
}

/**
 * Load is derived from rows the platform already maintains: a reviewer's open
 * reviews are the routing rows whose review job is still queued or running.
 * There is no counter to drift, and a replay does not need to re-derive it.
 */
export function reviewRoutingLoad(store: ReviewRoutingStore): Record<string, number> {
  const rows = store.all<{ reviewer: string; n: number }>(
    `SELECT lower(r.reviewer) AS reviewer, COUNT(*) AS n
       FROM review_routing r JOIN jobs j ON j.id = r.job_id
      WHERE r.reviewer IS NOT NULL AND j.status IN ('queued', 'running')
      GROUP BY lower(r.reviewer)`,
  )
  const load: Record<string, number> = {}
  for (const row of rows) load[row.reviewer] = Number(row.n)
  return load
}

/** Undo a decision whose review job was refused before it existed. */
export function deleteReviewRouting(store: ReviewRoutingStore, jobId: string): void {
  store.run('DELETE FROM review_routing WHERE job_id = ?', jobId)
}
