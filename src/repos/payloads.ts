// GitHub REST payload shapes and their mapping onto the client's return types.
// Kept apart from the transport so an endpoint's mapping can be read on its own.
import type { GithubReleaseInfo, RepoInfo, WorkflowRunInfo } from './github.js'
import { GithubError } from './githubError.js'

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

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
  const raw = plainRecord(repo)
  const owner = raw === null ? null : plainRecord(raw.owner)
  const login = owner?.login
  const name = raw?.name
  const fullName = raw?.full_name
  const defaultBranch = raw?.default_branch
  const htmlUrl = raw?.html_url
  if (!nonEmptyString(login) || !nonEmptyString(name) || !nonEmptyString(fullName) || !nonEmptyString(defaultBranch) || !nonEmptyString(htmlUrl)) {
    const ownerLabel = nonEmptyString(login) ? login : 'unknown'
    const nameLabel = nonEmptyString(name) ? name : 'unknown'
    throw new GithubError(500, `repository ${ownerLabel}/${nameLabel} could not be mapped; refusing to read an unreadable repository as a valid one`, 'unmappable')
  }
  return {
    owner: login,
    name,
    fullName,
    defaultBranch,
    private: repo.private,
    canPush: repo.permissions?.push === true || repo.permissions?.admin === true || repo.permissions?.maintain === true,
    htmlUrl,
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

export interface CreatedPullRequestPayload {
  number: number
  html_url: string
  title: string
  state: string
  head: { ref: string; sha: string }
  base: { ref: string }
  mergeable?: boolean | null
  mergeable_state?: string
  draft: boolean
  merged: boolean
  changed_files?: number
  body?: string | null
}

export function requireCreatedPullRequestPayload(value: unknown, owner: string, name: string): CreatedPullRequestPayload {
  const raw = plainRecord(value)
  const head = raw === null ? null : plainRecord(raw.head)
  const base = raw === null ? null : plainRecord(raw.base)
  if (
    raw === null || typeof raw.number !== 'number' || !Number.isSafeInteger(raw.number) || raw.number <= 0
    || !nonEmptyString(raw.html_url) || !nonEmptyString(raw.title) || !nonEmptyString(raw.state)
    || head === null || base === null || !nonEmptyString(head.ref) || !nonEmptyString(head.sha) || !nonEmptyString(base.ref)
    || typeof raw.draft !== 'boolean' || typeof raw.merged !== 'boolean'
  ) {
    throw new GithubError(500, `created pull request for ${owner}/${name} could not be mapped; refusing to report an unmappable response as opened`, 'unmappable')
  }
  return {
    number: raw.number,
    html_url: raw.html_url,
    title: raw.title,
    state: raw.state,
    head: { ref: head.ref, sha: head.sha },
    base: { ref: base.ref },
    mergeable: raw.mergeable as boolean | null | undefined,
    mergeable_state: raw.mergeable_state as string | undefined,
    draft: raw.draft,
    merged: raw.merged,
    changed_files: raw.changed_files as number | undefined,
    body: raw.body as string | null | undefined,
  }
}

export function mapIssueClosed(value: unknown, issueNumber: number): boolean {
  const raw = plainRecord(value)
  const state = raw?.state
  if (state !== 'open' && state !== 'closed') {
    throw new GithubError(500, `issue ${issueNumber} state could not be mapped; refusing to report an unreadable issue as open`, 'unmappable')
  }
  return state === 'closed'
}

export function mapRepoFileContent(value: unknown, path: string, ref: string): string | null {
  // A 2xx array is a directory listing, and the path holds no file.
  if (Array.isArray(value)) return null
  const raw = plainRecord(value)
  if (raw === null || (raw.type !== undefined && raw.type !== 'file') || typeof raw.content !== 'string') {
    throw new GithubError(500, `file ${path} at ${ref} could not be mapped; refusing to read an unreadable body as a missing file`, 'unmappable')
  }
  return Buffer.from(raw.content, 'base64').toString('utf8')
}

export function mapAnnotatedTagSha(value: unknown, tag: string): string {
  const raw = plainRecord(value)
  if (raw === null || !nonEmptyString(raw.sha)) {
    throw new GithubError(500, `annotated tag ${tag} could not be mapped; refusing to report an unreadable body as a created tag`, 'unmappable')
  }
  return raw.sha
}

export function requireCreatedTagRef(value: unknown, expectedRef: string): void {
  const raw = plainRecord(value)
  if (raw === null || !nonEmptyString(raw.ref) || raw.ref !== expectedRef) {
    throw new GithubError(500, `tag ref ${expectedRef} could not be mapped; refusing to report an unreadable body as a created tag`, 'unmappable')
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
