// Types for the JS planner in release-plan.mjs, so the TypeScript test suite can
// import it under `tsc --noEmit` without allowJs.

export interface ReleasePlanPr {
  number: number
  title: string
  labels: string[]
  mergedAt: string
}

export interface ReleasePlanInput {
  lastTag: string
  packageVersion: string
  prs: ReleasePlanPr[]
  /** How many `changelog.d/` fragments are pending: a count, never a list. A
   * malformed value counts as zero, so the night is refused. */
  fragments: number
  openReleasePr: boolean
  existingTags: string[]
  /** Tags that carry a GitHub Release. When supplied, the highest tag must be in
   * this list (or in `abandonedTags`); otherwise the plan fails closed with
   * `unreleased-tag` instead of skipping the number silently. */
  publishedTags?: string[]
  /** Tags recorded in `docs/releases/abandoned.json`. An abandoned tag is never
   * republished and is named as superseded by the next release. */
  abandonedTags?: string[]
  /** Abandoned tags whose changes already shipped in a published release
   * (`supersededBy` in the ledger). They stay in the ledger as evidence but are
   * not carried past again. */
  supersededTags?: string[]
  crossCheck?: { logPrNumbers: number[] }
  /** Commit time of lastTag. Used for the next-version week and as the count
   * window when `windowFrom` is omitted; optional because the issue's input
   * shape leaves the windowing to the caller. */
  lastTagCommittedAt?: string
  /** Commit time where the count window starts. The workflow supplies the newest
   * published tag's time when the newest tag is abandoned (#2134), and an empty
   * string when no published tag exists so the plan fails closed. Omit it to
   * keep counting from `lastTagCommittedAt`. */
  windowFrom?: string
  /** The nightly run time (ISO). With the last tag's commit time it decides
   * whether this is a patch release in the same ISO week or a new minor. */
  releaseAt?: string
  /** The `release.yml` runs the tag job dispatches, newest first. A run carries
   * the tag in `tag` (the dispatch ref, so the run's head branch). Only an
   * in-flight run created inside `PUBLISH_IN_FLIGHT_MS` of `now` explains an
   * absent Release; see #1557. */
  publishRuns?: ReleasePlanPublishRun[]
  /** The instant the plan is computed, for the in-flight window. Without it the
   * planner cannot judge a run's age and keeps the `unreleased-tag` refusal. */
  now?: string
}

export interface ReleasePlanPublishRun {
  /** Tag the run publishes: the ref `release.yml` was dispatched at. */
  tag: string
  /** A workflow run status: `queued`, `in_progress`, `completed`, …. */
  status: string
  /** ISO creation time of the run. */
  createdAt: string
}

export interface ReleasePlanResult {
  total: number
  features: number
  fragments: number
  nextVersion: string
  bump: 'minor' | 'patch' | ''
  /** Abandoned tags this release carries past, oldest first. */
  supersedes: string[]
  reason: string
  shouldRelease: boolean
}

export declare const MIN_PRS = 10
export declare const MIN_FEATURES = 5
/** How old a still-running publish may be and still count as in flight. */
export declare const PUBLISH_IN_FLIGHT_MS: number

export declare function planRelease(input: ReleasePlanInput): ReleasePlanResult
