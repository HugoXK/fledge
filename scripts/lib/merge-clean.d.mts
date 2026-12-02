// Types for the clean T0/T1 drain planner, so the TypeScript suite can build
// fixture pull requests and run the same decision code the workflow runs.
export interface MergeCandidateRepo {
  full_name?: string
}

export interface MergeCandidatePullRequest {
  number?: number
  state?: string
  draft?: boolean
  labels?: { name?: string }[]
  head?: { ref?: string; sha?: string; repo?: MergeCandidateRepo }
  base?: { ref?: string; repo?: MergeCandidateRepo }
  // `null` when the pull request is not queued; an object when auto-merge is
  // enabled. The drain skips anything it did not queue itself.
  auto_merge?: unknown
  // The API's count of changed files; the CLI compares it with the file list it
  // read to notice a truncated list.
  changed_files?: number
}

export interface MergeCandidateCheckRun {
  name?: string
  status?: string
  conclusion?: string | null
  // Ordering is by `started_at`, never by `completed_at`: a pending re-run has
  // no end time and must still win over an older green.
  started_at?: string
  completed_at?: string
}

export interface MergeCandidateEntry {
  pr?: MergeCandidatePullRequest
  // The tier the caller computed with `tierForChanges`; labels are never read
  // as a tier.
  tier?: string
  checks?: MergeCandidateCheckRun[]
  labels?: string[]
  hold?: boolean
  changesRequested?: boolean
  // The head SHA the caller re-read immediately before deciding, so a push
  // during the read produces `skip:head-moved` instead of a stale merge.
  observedHead?: string | null
  // The labels the same fresh read answered (#1440). `null`/absent means the
  // caller did not read them, which keeps the pre-#1440 behaviour; an array is
  // compared with the hold/`review:changes` inputs above, and a difference
  // reads `skip:labels-moved`.
  observedLabels?: string[] | null
  defaultBranch?: string
  filesTruncated?: boolean
}

// `disarm` (#1410) is the only action that writes without merging: it clears an
// `auto_merge` that a hold made unsafe.
export type MergeCleanAction = 'enqueue' | 'skip' | 'disarm'

export interface MergeCleanDecision {
  action: MergeCleanAction
  reason: string
  number: number
  head: string
  tier: string
  // The label that moved the input, for `labels-moved`; the empty string
  // otherwise, so the CLI prints it only when it says something.
  detail: string
}

export declare const REQUIRED_CHECKS: readonly string[]
export declare const VETO_LABELS: readonly string[]
export declare const CHANGES_LABEL: string
/** The newest run a name carries, by `started_at`. */
export declare function latestRun(
  checks: MergeCandidateCheckRun[] | undefined,
  name: string,
): MergeCandidateCheckRun | null
export declare function classifyMergeCandidate(entry?: MergeCandidateEntry): MergeCleanDecision
export declare function planMergeClean(input?: { entries?: MergeCandidateEntry[]; defaultBranch?: string }): {
  decisions: MergeCleanDecision[]
  candidates: MergeCleanDecision[]
  /** The armed PRs a hold has to disarm, kept apart from what may be merged. */
  disarms: MergeCleanDecision[]
}
