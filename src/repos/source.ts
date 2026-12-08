import type { MergedPullRequest } from '../lib/duplicates.js'
import type {
  CheckRunInfo,
  GithubReleaseInfo,
  GithubReleaseInput,
  PullRequestInfo,
  RepoInfo,
  ReviewInfo,
  WorkflowJobInfo,
  WorkflowRunInfo,
} from './github.js'
import { GithubClient } from './github.js'

/**
 * #1241: the seam between the rest of the app and the code host.
 *
 * `src/jobs/**` is typed by this port, never by `GithubClient`, so a second
 * provider is a new implementation instead of a second job path. No transport
 * crosses it: the token, the budget and the rate-limit handling stay inside the
 * adapter, and a failure arrives as `GithubError` from `github.js` — the
 * vocabulary every job already catches.
 *
 * Payload shapes still live in `github.js` in this slice (adapter types may stay
 * exported); what moves is the client type, not the data.
 *
 * The surface is every method a caller outside the adapter calls, not only the
 * job path's: `src/jobs/**`, `src/app.ts`, and the helpers `app.ts` hands the
 * client to (`src/releases/**`, `src/gates/apply.ts`, `src/actions/**`). That is
 * what makes the follow-up card (#1652) an import swap rather than a redesign. Three
 * methods stay on the adapter: `getViewer`, `createFork` and `waitForRepo` are
 * only reached from inside `prepareRepo`, whose call sites this slice keeps
 * (decision 5), and `updateRelease` has no caller in the tree.
 */
export interface SourceProvider {
  getRepo(owner: string, name: string): Promise<RepoInfo>
  getRepoOrNull(owner: string, name: string): Promise<RepoInfo | null>
  getBranch(owner: string, name: string, branch: string): Promise<{ name: string; sha: string } | null>
  canReadContents(owner: string, name: string, ref: string): Promise<boolean>
  getContentAtRef(
    owner: string,
    name: string,
    path: string,
    ref: string,
  ): Promise<{ type: string; sha: string; size: number; content: string } | null>
  listDirectory(
    owner: string,
    name: string,
    path: string,
    ref: string,
  ): Promise<Array<{ name: string; type: string; path: string; sha: string }> | null>
  getPullRequest(owner: string, name: string, number: number): Promise<PullRequestInfo>
  listPullRequestFiles(
    owner: string,
    name: string,
    number: number,
    reportedFiles?: number,
    maxPages?: number,
  ): Promise<{
    files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>
    complete: boolean
  }>
  pullRequestDiffTotals(
    owner: string,
    name: string,
    number: number,
    reportedFiles?: number,
  ): Promise<{ totals: { files: number; additions: number; deletions: number } | null; complete: boolean }>
  listOpenPullRequests(
    owner: string,
    name: string,
    maxPages?: number,
  ): Promise<{ pulls: Array<{ number: number; url: string; title: string; body: string; head: string; base: string }>; complete: boolean }>
  listMergedPullRequests(owner: string, name: string, maxPages?: number): Promise<{ pulls: MergedPullRequest[]; complete: boolean }>
  listMergedPullRequestsSince(
    owner: string,
    name: string,
    since: string,
    maxPages?: number,
  ): Promise<{
    pulls: Array<{ number: number; title: string; url: string; labels: string[]; mergedAt: string; mergeCommitSha: string }>
    complete: boolean
  }>
  listCheckRuns(owner: string, name: string, ref: string): Promise<CheckRunInfo[]>
  getCombinedStatus(owner: string, name: string, ref: string): Promise<{ state: string; count: number }>
  listReviews(owner: string, name: string, number: number): Promise<ReviewInfo[]>
  issueIsClosed(owner: string, name: string, issueNumber: number): Promise<boolean>
  getBranchProtection(
    owner: string,
    name: string,
    branch: string,
  ): Promise<{ protected: boolean; requiredChecks: string[]; requiredApprovals: number } | null>
  mergePullRequest(
    owner: string,
    name: string,
    number: number,
    input: { sha: string; mergeMethod?: 'merge' | 'squash' | 'rebase' },
  ): Promise<{ merged: boolean; sha?: string; message?: string }>
  comment(owner: string, name: string, number: number, body: string): Promise<void>
  compareCommits(owner: string, name: string, base: string, head: string): Promise<{ status: string; aheadBy: number }>
  getCommitMeta(owner: string, name: string, ref: string): Promise<{ sha: string; committedAt: string } | null>
  listRecentCommits(
    owner: string,
    name: string,
    branch: string,
    perPage?: number,
  ): Promise<Array<{ sha: string; message: string }>>
  getRepoFile(owner: string, name: string, path: string, ref: string): Promise<string | null>
  listUserInstallations(): Promise<Array<{ id: number }>>

  // Writing a branch: `src/gates/apply.ts` composes a gate plan and lands it as
  // one branch plus one pull request.
  createPullRequest(
    owner: string,
    name: string,
    input: { title: string; head: string; base: string; body: string },
  ): Promise<PullRequestInfo>
  createBranch(owner: string, name: string, branch: string, sha: string): Promise<{ ref: string; sha: string }>
  putFile(
    owner: string,
    name: string,
    input: { path: string; content: string; message: string; branch: string; sha?: string },
  ): Promise<{ path: string; sha: string; commitSha: string }>

  // Reading a release: `src/releases/**` reads tags, the commit range and the
  // workflow runs that produced the tag it is about to describe.
  listTags(owner: string, name: string): Promise<Array<{ name: string; sha: string }>>
  compareReleaseRange(
    owner: string,
    name: string,
    base: string,
    head: string,
  ): Promise<{ status: string; aheadBy: number; totalCommits: number; commits: Array<{ sha: string; title: string; url: string }> }>
  commitExists(owner: string, name: string, sha: string): Promise<boolean>
  listWorkflowRunsForRef(owner: string, name: string, ref: string): Promise<WorkflowRunInfo[]>
  // #1755: `complete` is false when the page cap was spent on a full page, so a
  // caller cannot read a truncated job list as "the run has no failed job".
  listWorkflowJobs(owner: string, name: string, runId: number, maxPages?: number): Promise<{ jobs: WorkflowJobInfo[]; complete: boolean }>
  getJobLog(owner: string, name: string, jobId: number, maxBytes?: number): Promise<string>
  getReleaseByTag(owner: string, name: string, tag: string): Promise<GithubReleaseInfo | null>

  // Creating a release: an annotated tag, its ref, then the release itself.
  createAnnotatedTag(owner: string, name: string, input: { tag: string; message: string; target: string }): Promise<{ sha: string }>
  createTagRef(owner: string, name: string, input: { ref: string; sha: string }): Promise<{ ok: true } | { ok: false; status: number; message: string }>
  createRelease(owner: string, name: string, input: GithubReleaseInput): Promise<GithubReleaseInfo>
}

/**
 * The one place the GitHub adapter is chosen. A job holds a repo token, not an
 * adapter, so the factory takes the token and the configured API base; `app.ts`
 * keeps constructing `GithubClient` directly until #1652 moves it.
 */
export function sourceForToken(token: string, apiBase?: string): SourceProvider {
  return new GithubClient(token, apiBase)
}
