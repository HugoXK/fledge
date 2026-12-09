// Types for the publisher entrypoint, so a test can import the entry itself and
// exercise the guarded range. A lib-level test cannot see the entry's wiring:
// the two `ReferenceError`s on main and the hoisted-throw below are all defects
// that only a test importing the entry can fail on.
export interface JudgedRange {
  from: { base: string | undefined; ref: string | undefined }
  refusal: string | null
}

/**
 * The base the dispatcher read for a run whose own payload names none (#1782).
 * The hint is used only for events `range()` cannot answer from the payload, so a
 * `pull_request` keeps its own base and a `merge_group` keeps its first parent.
 */
export interface JudgedHint {
  base?: string | undefined
  ref?: string | undefined
}

/** The base range, as the run's payload or the dispatch hint supplied it. */
export interface BaseRange {
  base?: string | undefined
  ref?: string | undefined
}

/** The range `range()` would return, or the refusal its throw becomes. Never throws. */
export declare function judgedRange(run: unknown, hint?: JudgedHint): JudgedRange

/**
 * Whether the base-side gate comparison must run for this run (#1782). A pull
 * request always compares; a dispatch recompute compares when it named a base;
 * a merge queue entry and a plain push do not.
 */
export declare function comparisonApplies(input: { run?: { event?: string } | undefined; from?: BaseRange; recompute?: boolean }): boolean

/** The refusal line a recompute prints when it named no base, or `null` when it has one. */
export declare function missingBaseRefusal(input: { from?: BaseRange; recompute?: boolean }): string | null

/** One verdict: the job-list result plus the base-side comparison. */
export declare function mergeComparison(
  result: import('./lib/ci-ok-run.d.mts').AggregateVerdict,
  comparison: import('./lib/gate-compare.d.mts').GateCompareResult,
): import('./lib/ci-ok-run.d.mts').AggregateVerdict

/** The run object the entry reads: the API's run, not the slim event payload. */
export interface RunLike {
  id?: number | string
  head_sha?: string
  run_started_at?: string
  html_url?: string
  event?: string
  pull_requests?: Array<{ base?: { sha?: string; ref?: string } }>
}

export interface PayloadDecision {
  /** `null` when a required context has not settled: nothing is published. */
  payload: import('./lib/ci-ok-run.d.mts').CheckRunPayload | null
  pending: string[]
}

/** The payload the entry would publish, or `null` plus the unsettled contexts. */
export declare function payloadDecision(input: {
  run: RunLike
  from: { base: string | undefined; ref: string | undefined }
  result: import('./lib/ci-ok-run.d.mts').AggregateVerdict
  policy: import('./lib/ci-ok-refresh.d.mts').PolicyIdentity | undefined
}): PayloadDecision

/** The red result a refused or uncomputable run publishes. */
export declare function refusalResult(run: RunLike, reason: string): import('./lib/ci-ok-run.d.mts').AggregateVerdict
