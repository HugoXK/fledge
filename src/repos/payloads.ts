// GitHub REST payload shapes and their mapping onto the client's return types.
// Kept apart from the transport so an endpoint's mapping can be read on its own.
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
