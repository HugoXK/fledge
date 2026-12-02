// #1395: the review routing decision is a row, not a live computation. The
// table sits beside `src/db.ts` for the same reason `jobTotals.ts` does: that
// file is grandfathered at its current size and may not grow, so the storage
// for this slice lives in its own module and `db.ts` only embeds the DDL.

import { nowIso } from '../lib/time.js'

/** The machine tokens the row may carry. Exactly one, or none. */
export const FALLBACK_REASONS = ['owner-unavailable', 'owner-overloaded', 'no-rule-maintainer-fallback', 'team-entry-unexpanded', 'routing-budget'] as const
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
  decided_at TEXT NOT NULL,
  UNIQUE (job_id, pr_url)
);
CREATE INDEX IF NOT EXISTS review_routing_pr_idx ON review_routing (repo_id, pr_url);
CREATE INDEX IF NOT EXISTS review_routing_reviewer_idx ON review_routing (reviewer);
`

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
  decided_at: string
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
  let owners: unknown = []
  try {
    owners = JSON.parse(row.required_owners)
  } catch {
    owners = []
  }
  return {
    ...row,
    required_owners: Array.isArray(owners) ? owners.filter((owner): owner is string => typeof owner === 'string') : [],
    fallback_reason: FALLBACK_REASONS.includes(row.fallback_reason as FallbackReason) ? (row.fallback_reason as FallbackReason) : null,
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
  if (token !== null && input.reviewer === null && token !== 'no-rule-maintainer-fallback') {
    throw new Error(`fallback ${token} must name the fallback reviewer`)
  }
  if (token === null && input.reviewer === null) throw new Error('a decision with no fallback must name a reviewer')
  store.run(
    `INSERT INTO review_routing
      (repo_id, job_id, pr_url, required_owners, rule_path, rule_line, reviewer, fallback_reason, load_at_decision, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    input.decidedAt ?? nowIso(),
  )
  const row = getReviewRoutingByJob(store, input.jobId)
  if (row === undefined) throw new Error(`review routing row ${input.jobId} was not stored`)
  return row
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
