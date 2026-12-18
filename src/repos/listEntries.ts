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

export interface AppInstallationEntry {
  id: number
  account: { login: string; type: string }
  repository_selection: string
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isPositiveInteger(value) && value <= Number.MAX_SAFE_INTEGER
}

// #2036: an installation entry feeds the selector's account filter and its
// ownership comparison; a malformed row must refuse the page, not throw a raw
// TypeError or enter the flow with missing fields.
function isMappableInstallation(value: unknown): value is AppInstallationEntry {
  if (!isRecord(value)) return false
  const account = value.account
  return isPositiveSafeInteger(value.id) &&
    isRecord(account) &&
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
