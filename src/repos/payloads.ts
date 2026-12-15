// GitHub REST payload shapes and their mapping onto the client's return types.
// Kept apart from the transport so an endpoint's mapping can be read on its own.
import type { GithubReleaseInfo, PullRequestInfo, RepoInfo, WorkflowRunInfo } from './github.js'

export interface GithubRepoPayload {
  name: string
  full_name: string
  default_branch: string
  private: boolean
  html_url: string
  fork?: boolean
  parent?: { full_name?: string } | null
  owner: { login: string }
  permissions?: { push?: boolean; admin?: boolean; maintain?: boolean; triage?: boolean; pull?: boolean }
}

export interface WorkflowRunPayload {
  id?: number
  name?: string | null
  path?: string | null
  status?: string
  conclusion?: string | null
  head_sha?: string
  head_branch?: string | null
  run_attempt?: number
  html_url?: string
  event?: string
}

export interface WorkflowRunListPayload {
  total_count?: number
  workflow_runs?: WorkflowRunPayload[]
}

export interface ReleasePayload {
  id?: number
  tag_name?: string
  name?: string | null
  draft?: boolean
  prerelease?: boolean
  html_url?: string
  target_commitish?: string | null
}

export function mapRepo(repo: GithubRepoPayload): RepoInfo {
  return {
    owner: repo.owner.login,
    name: repo.name,
    fullName: repo.full_name,
    defaultBranch: repo.default_branch,
    private: repo.private,
    canPush: repo.permissions?.push === true || repo.permissions?.admin === true || repo.permissions?.maintain === true,
    htmlUrl: repo.html_url,
    isFork: repo.fork === true,
    parent: repo.parent?.full_name ?? null,
    permissions: {
      admin: repo.permissions?.admin === true,
      maintain: repo.permissions?.maintain === true,
      push: repo.permissions?.push === true,
      triage: repo.permissions?.triage === true,
      pull: repo.permissions?.pull === true,
    },
  }
}

export function mapWorkflowRun(run: WorkflowRunPayload): WorkflowRunInfo {
  return {
    id: Number(run.id ?? 0),
    name: typeof run.name === 'string' ? run.name : null,
    path: typeof run.path === 'string' ? run.path : null,
    status: String(run.status ?? 'unknown'),
    conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
    headSha: String(run.head_sha ?? ''),
    headBranch: typeof run.head_branch === 'string' ? run.head_branch : null,
    runAttempt: Number(run.run_attempt ?? 1),
    htmlUrl: String(run.html_url ?? ''),
    event: String(run.event ?? ''),
  }
}

export function mapRelease(release: ReleasePayload): GithubReleaseInfo {
  return {
    id: Number(release.id ?? 0),
    tagName: String(release.tag_name ?? ''),
    name: typeof release.name === 'string' ? release.name : null,
    draft: release.draft === true,
    prerelease: release.prerelease === true,
    htmlUrl: String(release.html_url ?? ''),
    targetCommitish: typeof release.target_commitish === 'string' ? release.target_commitish : null,
  }
}

export interface GithubPullRequestPayload {
  number?: number
  html_url?: string
  title?: string
  state?: string
  head?: { ref?: string; sha?: string } | null
  base?: { ref?: string } | null
  user?: { login?: string } | null
  mergeable?: boolean | null
  mergeable_state?: string
  draft?: boolean
  merged?: boolean
  merge_commit_sha?: string | null
  changed_files?: number
  body?: string | null
}

// #1881: the transport type does not validate the runtime shape, and this body
// is dereferenced field by field by callers that treat a `GithubError` as a
// refusal and a `TypeError` as a crash. A body missing `head`/`base`, a string
// field, or the required `draft`/`merged` booleans is a failed read here; a
// missing `draft` is refused rather than guessed `false`.
export function mapPullRequestPayload(pr: GithubPullRequestPayload): PullRequestInfo | null {
  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number)) return null
  if (typeof pr.html_url !== 'string' || typeof pr.title !== 'string' || typeof pr.state !== 'string') return null
  if (typeof pr.head?.ref !== 'string' || pr.head.ref === '' || typeof pr.head.sha !== 'string' || pr.head.sha === '') return null
  if (typeof pr.base?.ref !== 'string' || pr.base.ref === '') return null
  if (!(pr.mergeable === null || typeof pr.mergeable === 'boolean')) return null
  if (typeof pr.draft !== 'boolean' || typeof pr.merged !== 'boolean') return null
  return {
    number: pr.number,
    url: pr.html_url,
    title: pr.title,
    state: pr.state,
    head: pr.head.ref,
    base: pr.base.ref,
    headSha: pr.head.sha,
    ...(typeof pr.user?.login === 'string' ? { author: pr.user.login } : {}),
    mergeable: pr.mergeable,
    mergeableState: pr.mergeable_state ?? '',
    draft: pr.draft,
    merged: pr.merged,
    ...(typeof pr.merge_commit_sha === 'string' ? { mergeCommitSha: pr.merge_commit_sha } : {}),
    changedFiles: Number(pr.changed_files ?? 0),
    body: typeof pr.body === 'string' ? pr.body : '',
  }
}

// #1882: GitHub's compare status is one of four values, so `unknown` was the
// client's word for "this body did not map"; `ahead_by` is always present on a
// real answer. Anything else is a failed read, and `temporalDelta`'s catch
// turns the throw into `complete: false`.
export function mapComparePayload(result: { status?: string; ahead_by?: number }): { status: string; aheadBy: number } | null {
  const status = result.status
  const aheadBy = result.ahead_by
  if (status !== 'ahead' && status !== 'behind' && status !== 'diverged' && status !== 'identical') return null
  if (typeof aheadBy !== 'number' || !Number.isInteger(aheadBy) || aheadBy < 0) return null
  return { status, aheadBy }
}

// #1879: over 1 MiB the contents API answers `encoding:"none"` with an empty
// `content`. That is "this read got no bytes", not an empty file, and the two
// answers callers branch on are `null` and `''` — so it is refused here. A real
// zero-byte file (`size: 0`) still maps to empty content.
export function contentMappingRefusal(path: string, payload: { size?: number; encoding?: string }): string | null {
  const size = Number(payload.size ?? 0)
  if (payload.encoding === 'base64' || size <= 0) return null
  return `${path} is ${String(size)} bytes; the contents API returned no base64 content`
}
