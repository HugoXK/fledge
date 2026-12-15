// Types for the out-of-run aggregate (#855). The publisher workflow reads a
// finished `CI` run's job list and publishes the `ci-ok` check run itself, so
// the suite needs the pure half to assert what a head cannot do.
export interface FinishedJob {
  id?: number
  name?: string
  status?: string
  conclusion?: string | null
  completed_at?: string | null
}

/** One job object seen for a required context, as the published summary quotes
 *  it (#1273). `status` and `conclusion` are whitelisted values or `unknown`. */
export interface SeenConclusion {
  key: string
  name: string
  id: number | null
  status: string
  conclusion: string
  completedAt: string
  result: string
}

export interface JobResult {
  result: string
}

export interface AggregateVerdict {
  needs: Record<string, JobResult>
  lines: string[]
  problems: string[]
  ok: boolean
  /** Present on a verdict built from a job list; a hand-built red may omit it. */
  seen?: SeenConclusion[]
}

export interface AggregateInput {
  jobs: FinishedJob[]
  eventName?: string
  changes?: Record<string, boolean | string>
  required?: string[]
}

export interface CheckRunPayload {
  name: string
  head_sha: string
  status: string
  conclusion: string
  started_at: string
  output: { title: string; summary: string }
}

/** #1828: what to do with a head that already carries a `ci-ok` run. */
export interface PublicationPlan {
  publish: boolean
  reason: string
  supersedes: number | null
}

export interface FinishedRun {
  conclusion?: string | null
  event?: string
  pull_requests?: Array<{ base?: { sha?: string; ref?: string } }>
}

export interface MergedPullRequest {
  number: number | null
  mergedAt: string
}

export declare const REQUIRED_CHECK: string
export declare const HEAD_AGGREGATE_JOB: string
export declare const CHECK_STATUS: string
export declare const CHECK_CONCLUSIONS: Readonly<{ pass: string; fail: string }>
export declare const SKIP_REASONS: Readonly<{ superseded: string; merged: string; notARun: string }>
/** #1273: the word an unsettled job object gets; red, and not `missing`. */
export declare const PENDING: string
export declare function runIdFrom(input?: { args?: string[]; env?: Record<string, string | undefined> }): number
export declare function jobKey(name: string, required?: string[]): string | null
export declare function conclusionsSeen(jobs: FinishedJob[], required?: string[]): SeenConclusion[]
export declare function needsFromJobs(jobs: FinishedJob[], required?: string[]): Record<string, JobResult>
/** The required contexts whose evidence is unsettled; non-empty means the
 *  publisher creates no check run. */
export declare function pendingRequired(needs: Record<string, JobResult> | null | undefined | unknown, required?: string[]): string[]
/** #1828: one publication per (head, conclusion); `existing: null` is unreadable. */
export declare function publicationPlan(input: {
  existing: Array<{ id?: number; name?: string; status?: string; conclusion?: string | null; completed_at?: string | null }> | null
  conclusion: string
}): PublicationPlan
export declare function withSupersedes(payload: CheckRunPayload, supersedes: number | null | undefined): CheckRunPayload
export declare const STATUS_CONTEXT: string
/** #1828: the commit status body for one verdict; an unmappable conclusion throws. */
export declare function statusPayload(input: {
  headSha: string
  conclusion: string
  title?: string
  runUrl?: string
}): CommitStatusPayload
export declare interface CommitStatusPayload {
  state: string
  context: string
  description?: string
  target_url?: string
}
/** #1828: one status per (head, conclusion); `existing: null` is an unreadable read. */
export declare function statusPlan(input: {
  existing?: { state?: string } | null
  conclusion: string
}): { publish: boolean; reason: string }
export declare function verdict(input: AggregateInput): AggregateVerdict

/**
 * The log lines a workflow comparison's accepted changes contribute (#1764).
 * A comparison without the field yields an empty list, so an older caller keeps
 * working; the lines never reach the check run's title or summary.
 */
export declare function acceptedLines(comparison?: { accepted?: string[] } | null): string[]
export declare function baseShas(run: FinishedRun | null): string[]
export declare function lostItsBase(run: FinishedRun | null): boolean
export declare function mergedPullRequestOf(candidate: unknown): MergedPullRequest | null
export declare function skipReason(run: FinishedRun | null, mergedCandidate?: unknown): string | null
export declare function skipDetail(run: FinishedRun | null, reason: string | null, mergedCandidate?: unknown): string
export declare function shouldPublish(run: FinishedRun | null, mergedCandidate?: unknown): boolean
export declare function checkRunPayload(input: {
  headSha: string
  result: AggregateVerdict
  runId: number
  runUrl?: string
  /** The judged run's own `run_started_at`; the verdict carries it so the
   *  freshness rule times the run, not the publish. */
  runStartedAt: string
  /** The base the run was judged against (a PR base, a queue entry's first
   *  parent, or the default-branch head for push/schedule). */
  judgedBase: string
  required?: string[]
  /** #1116: the policy this verdict was computed under. When present it is
   *  written into the summary so the out-of-band scanner can compare hashes
   *  instead of inferring from a title. */
  policy?: { requiredHash: string; gateSha: string; text: string }
}): CheckRunPayload

