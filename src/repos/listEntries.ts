// Entry-level validation for the list walks in `github.ts`. A row that cannot
// be mapped is refused instead of being skipped: dropping it can turn a short
// list into an answer (a green run, no open pull request, no revert).
import { GithubError } from './githubError.js'
import { webOriginOf } from '../jobs/prUrl.js'
import type { WorkflowRunPayload } from './payloads.js'

export interface WorkflowJobEntry {
  id: number
  name?: string
  status?: string
  conclusion?: string | null
  html_url?: string
}

export interface OpenPullRequestEntry {
  number: number
  html_url?: string
  title?: string
  body?: string | null
  head?: { ref?: string }
  base?: { ref?: string }
}

export interface InstallationEntry {
  id: number
}

export interface ReviewEntry {
  state: string
  user?: { login?: string | null } | null
  submitted_at?: string | null
}

export interface CheckRunEntry {
  name: string
  status: string
  conclusion?: string | null
}

export interface MergedPullRequestEntry {
  number: number
  html_url?: string
  title?: string
  body?: string | null
  head?: { ref?: string }
  base?: { ref?: string }
  merged_at?: string | null
  updated_at?: string | null
  merge_commit_sha?: string | null
  labels?: Array<{ name?: string }>
}

export interface PullRequestFileEntry {
  filename: string
  status?: string
  additions?: number
  deletions?: number
  patch?: string
}

export interface DirectoryEntry {
  name: string
  type: string
  path?: string
  sha?: string
}

export interface AppInstallationEntry {
  id: number
  account: { login: string; type: string }
  repository_selection: string
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isPositiveInteger(value) && value <= Number.MAX_SAFE_INTEGER
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

// #2036: an installation entry feeds the selector's account filter and its
// ownership comparison; a malformed row must refuse the page, not throw a raw
// TypeError or enter the flow with missing fields.
function isMappableInstallation(value: unknown): value is AppInstallationEntry {
  if (!isPlainObject(value)) return false
  const account = value.account
  return isPositiveSafeInteger(value.id) &&
    isPlainObject(account) &&
    isNonEmptyString(account.login) &&
    isNonEmptyString(account.type) &&
    isNonEmptyString(value.repository_selection)
}

export function requireAppInstallationEntry(value: unknown, page: number): AppInstallationEntry {
  if (!isMappableInstallation(value)) {
    throw new GithubError(500, `GitHub App installation list page ${page} could not be mapped; refusing to use an unmappable installation`, 'unmappable')
  }
  return value
}

export function requireAppInstallation(value: unknown, id: number): AppInstallationEntry {
  if (!isMappableInstallation(value)) {
    throw new GithubError(500, `GitHub App installation ${id} could not be mapped; refusing to use an unmappable installation`, 'unmappable')
  }
  return value
}

export function requireWorkflowJobEntry(value: unknown, runId: number, page: number): WorkflowJobEntry {
  const job = value as Partial<WorkflowJobEntry> | null
  if (job === null || typeof job !== 'object' || !isPositiveInteger(job.id)) {
    throw new GithubError(500, `workflow run ${runId} job list page ${page} could not be mapped; refusing to drop a job from the list`, 'unmappable')
  }
  return job as WorkflowJobEntry
}

export function requireOpenPullRequestEntry(value: unknown, page: number): OpenPullRequestEntry {
  const pull = value as Partial<OpenPullRequestEntry> | null
  if (pull === null || typeof pull !== 'object' || !isPositiveSafeInteger(pull.number)) {
    throw new GithubError(500, `open pull request list page ${page} could not be mapped; the duplicate preflight cannot answer from a short list`, 'unmappable')
  }
  return pull as OpenPullRequestEntry
}

export function requireWorkflowRunEntry(value: unknown, page: number): WorkflowRunPayload {
  const run = value as Partial<WorkflowRunPayload> | null
  if (run === null || typeof run !== 'object' || !isPositiveInteger(run.id) || typeof run.head_sha !== 'string' || run.head_sha === '') {
    throw new GithubError(500, `workflow run list page ${page} could not be mapped; refusing to filter an unnameable run out of the list`, 'unmappable')
  }
  return run as WorkflowRunPayload
}

export function requireRecentCommitEntry(value: unknown): { sha: string; message: string } {
  const entry = value as { sha?: unknown; commit?: { message?: unknown } | null } | null
  if (entry === null || typeof entry !== 'object' || typeof entry.sha !== 'string' || entry.sha === '' || typeof entry.commit?.message !== 'string') {
    throw new GithubError(500, 'recent commit list page 1 could not be mapped; refusing to read a short history as none', 'unmappable')
  }
  return { sha: entry.sha, message: entry.commit.message }
}

export function requireInstallationEntry(value: unknown, page: number): InstallationEntry {
  if (!isPlainObject(value) || !isPositiveSafeInteger(value.id)) {
    throw new GithubError(500, `user installation list page ${page} could not be mapped; ownership cannot be answered from a short read`, 'unmappable')
  }
  return { id: value.id }
}

function isReviewAccount(value: Record<string, unknown>): boolean {
  if (value.user !== undefined && value.user !== null) {
    if (!isPlainObject(value.user)) return false
    if (value.user.login !== undefined && value.user.login !== null && typeof value.user.login !== 'string') return false
  }
  return value.submitted_at === undefined || value.submitted_at === null || typeof value.submitted_at === 'string'
}

export function requireReviewEntry(value: unknown, page: number): ReviewEntry {
  if (!isPlainObject(value) || typeof value.state !== 'string' || value.state === '' || !isReviewAccount(value)) {
    throw new GithubError(500, `review list page ${page} could not be mapped; refusing to read a malformed verdict as a comment`, 'unmappable')
  }
  return value as unknown as ReviewEntry
}

export function requireCheckRunEntry(value: unknown, page: number): CheckRunEntry {
  if (
    !isPlainObject(value)
    || typeof value.name !== 'string' || value.name === ''
    || typeof value.status !== 'string' || value.status === ''
    || (value.conclusion !== undefined && value.conclusion !== null && typeof value.conclusion !== 'string')
  ) {
    throw new GithubError(500, `check run list page ${page} could not be mapped; the merge gate cannot read a malformed run`, 'unmappable')
  }
  return value as unknown as CheckRunEntry
}

export function requireMergedPullRequestEntry(value: unknown, page: number): MergedPullRequestEntry {
  if (!isPlainObject(value) || !isPositiveSafeInteger(value.number)) {
    throw new GithubError(500, `merged pull request history page ${page} could not be mapped; refusing to drop a pull request from the history`, 'unmappable')
  }
  return value as unknown as MergedPullRequestEntry
}

export function requireMergedPullRequestSinceEntry(value: unknown, page: number): MergedPullRequestEntry {
  if (
    !isPlainObject(value)
    || !isPositiveSafeInteger(value.number)
    || (value.labels !== undefined && (!Array.isArray(value.labels) || value.labels.some((label) => !isPlainObject(label) || !isNonEmptyString(label.name))))
  ) {
    throw new GithubError(500, `merged pull request list page ${page} could not be mapped; refusing to drop a label from the release window`, 'unmappable')
  }
  return value as unknown as MergedPullRequestEntry
}

export function requirePullRequestFileEntry(value: unknown, page: number): PullRequestFileEntry {
  if (
    !isPlainObject(value)
    || typeof value.filename !== 'string' || value.filename === ''
    || (value.status !== undefined && (typeof value.status !== 'string' || value.status === ''))
    || (value.additions !== undefined && !isNonNegativeSafeInteger(value.additions))
    || (value.deletions !== undefined && !isNonNegativeSafeInteger(value.deletions))
    || (value.patch !== undefined && typeof value.patch !== 'string')
  ) {
    throw new GithubError(500, `pull request file list page ${page} could not be mapped; refusing to drop a file from the list`, 'unmappable')
  }
  return value as unknown as PullRequestFileEntry
}

export function requireDirectoryEntry(value: unknown, path: string): DirectoryEntry {
  if (!isPlainObject(value) || typeof value.name !== 'string' || value.name === '' || typeof value.type !== 'string' || value.type === '') {
    throw new GithubError(500, `directory ${path} could not be mapped; refusing to drop an entry from the listing`, 'unmappable')
  }
  return value as unknown as DirectoryEntry
}

export function requireTagEntry(value: unknown, page: number): { name: string; sha: string } {
  const entry = value as { name?: unknown; commit?: { sha?: unknown } | null } | null
  if (
    entry === null ||
    typeof entry !== 'object' ||
    typeof entry.name !== 'string' ||
    entry.name === '' ||
    typeof entry.commit?.sha !== 'string' ||
    entry.commit.sha === ''
  ) {
    throw new GithubError(500, `tag list page ${page} could not be mapped; refusing to drop a tag from the list`, 'unmappable')
  }
  return { name: entry.name, sha: entry.commit.sha }
}

export function incompleteTagList(tagCount: number): GithubError {
  return new GithubError(500, `tag list is incomplete after 10 pages (${tagCount} tags read); the truncated list could not be mapped as complete`, 'unmappable')
}

export function pullUrlOf(htmlUrl: string | undefined, owner: string, name: string, number: number, apiBase: string): string {
  if (typeof htmlUrl === 'string' && htmlUrl !== '') return htmlUrl
  const origin = webOriginOf(apiBase) ?? 'https://github.com'
  return `${origin}/${owner}/${name}/pull/${number}`
}
