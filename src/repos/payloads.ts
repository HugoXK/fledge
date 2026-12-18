// GitHub REST payload shapes and their mapping onto the client's return types.
// Kept apart from the transport so an endpoint's mapping can be read on its own.
import { GithubError } from './githubError.js'
import type { GithubReleaseInfo, RepoInfo, WorkflowRunInfo } from './github.js'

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
  workflow_runs?: Array<WorkflowRunPayload | null>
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

// #2038: `mapRelease` coerced missing fields into `0`, `''` and `false`, so an
// empty 200 read as an existing Release. Every required field must be present
// and the right type; `name` and `target_commitish` stay nullable (and may be
// absent, which maps to null like before).
export function mapRelease(release: ReleasePayload): GithubReleaseInfo {
  const raw: unknown = release
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw unmappableRelease()
  const fields = raw as Record<string, unknown>
  const { id, tag_name: tagName, name, draft, prerelease, html_url: htmlUrl, target_commitish: targetCommitish } = fields
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > Number.MAX_SAFE_INTEGER ||
    typeof tagName !== 'string' || tagName === '' ||
    typeof htmlUrl !== 'string' || htmlUrl === '' ||
    typeof draft !== 'boolean' || typeof prerelease !== 'boolean' ||
    (name !== undefined && name !== null && typeof name !== 'string') ||
    (targetCommitish !== undefined && targetCommitish !== null && typeof targetCommitish !== 'string')) {
    throw unmappableRelease()
  }
  return {
    id,
    tagName,
    name: typeof name === 'string' ? name : null,
    draft,
    prerelease,
    htmlUrl,
    targetCommitish: typeof targetCommitish === 'string' ? targetCommitish : null,
  }
}

function unmappableRelease(): GithubError {
  return new GithubError(500, 'release could not be mapped; refusing to treat an unmappable body as a release', 'unmappable')
}

// #2043: `PUT /pulls/{n}/merge` always carries a boolean `merged`; a merge that
// reported success must also name the merged commit, and any `sha`/`message`
// present must be a string. An unreadable 2xx is not "GitHub refused".
export function mapMergePullRequestPayload(payload: unknown, number: number): { merged: boolean; sha?: string; message?: string } {
  const unmappable = new GithubError(500, `pull request ${number} merge could not be mapped; refusing to read an unreadable answer as a refused merge`, 'unmappable')
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw unmappable
  const answer = payload as { merged?: unknown; sha?: unknown; message?: unknown }
  if (typeof answer.merged !== 'boolean') throw unmappable
  if (answer.sha !== undefined && (typeof answer.sha !== 'string' || answer.sha === '')) throw unmappable
  if (answer.merged && answer.sha === undefined) throw unmappable
  if (answer.message !== undefined && typeof answer.message !== 'string') throw unmappable
  return {
    merged: answer.merged,
    ...(answer.sha === undefined ? {} : { sha: answer.sha }),
    ...(answer.message === undefined ? {} : { message: answer.message }),
  }
}

// #2044: the gate writer maps the exact branch ref and file path GitHub answers
// with; a body that cannot prove the branch or file was written is refused.
export function mapCreatedBranchPayload(payload: unknown, branch: string): { ref: string; sha: string } {
  const unmappable = new GithubError(500, `branch ${branch} could not be mapped; refusing to report an unreadable body as a created branch`, 'unmappable')
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw unmappable
  const result = payload as { ref?: unknown; object?: unknown }
  const object = result.object
  if (typeof result.ref !== 'string' || result.ref !== `refs/heads/${branch}` || typeof object !== 'object' || object === null || Array.isArray(object)) throw unmappable
  const objectSha = (object as { sha?: unknown }).sha
  if (typeof objectSha !== 'string' || objectSha === '') throw unmappable
  return { ref: result.ref, sha: objectSha }
}

export function mapWrittenFilePayload(payload: unknown, path: string, branch: string): { path: string; sha: string; commitSha: string } {
  const unmappable = new GithubError(500, `writing ${path} on ${branch} could not be mapped; refusing to report an unreadable body as a written file`, 'unmappable')
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw unmappable
  const result = payload as { content?: unknown; commit?: unknown }
  const content = result.content
  const commit = result.commit
  if (
    typeof content !== 'object' || content === null || Array.isArray(content) ||
    typeof commit !== 'object' || commit === null || Array.isArray(commit)
  ) throw unmappable
  const contentPath = (content as { path?: unknown }).path
  const contentSha = (content as { sha?: unknown }).sha
  const commitSha = (commit as { sha?: unknown }).sha
  if (typeof contentPath !== 'string' || contentPath !== path || typeof contentSha !== 'string' || contentSha === '' || typeof commitSha !== 'string' || commitSha === '') throw unmappable
  return { path: contentPath, sha: contentSha, commitSha }
}
