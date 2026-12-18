import { log } from '../lib/log.js'
import { incCounter, observeHistogram } from '../lib/metrics.js'
import { endSpan, startSpan } from '../lib/otel.js'
import { acquireGithubBudget, noteGithubRateLimit } from '../lib/githubBudget.js'
import type { MergedPullRequest } from '../lib/duplicates.js'
import { sha256Hex } from '../lib/secrets.js'
import { GithubError } from './githubError.js'
import { incompleteTagList, pullUrlOf, requireCheckRunEntry, requireDirectoryEntry, requireInstallationEntry, requireMergedPullRequestEntry, requireMergedPullRequestSinceEntry, requireOpenPullRequestEntry, requirePullRequestFileEntry, requireRecentCommitEntry, requireReviewEntry, requireTagEntry, requireWorkflowJobEntry, requireWorkflowRunEntry } from './listEntries.js'
import { COLLECT_PAGES_CAP, apiUrlFor, collectPages, walkStep } from './githubPages.js'
import { mapRelease, mapRepo, mapWorkflowRun, type GithubRepoPayload, type ReleasePayload, type WorkflowRunListPayload } from './payloads.js'
import type { SourceProvider } from './source.js'
export { GithubError } from './githubError.js'

const DEFAULT_API = 'https://api.github.com'
const SEGMENT = /^[A-Za-z0-9_.-]+$/
const REVIEW_PERMISSIONS = new Set(['admin', 'maintain', 'write'])

export type RepoPermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none'

export interface RepoPermissions {
  admin: boolean
  maintain: boolean
  push: boolean
  triage: boolean
  pull: boolean
}

export interface RepoInfo {
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  private: boolean
  canPush: boolean
  htmlUrl: string
  isFork: boolean
  parent: string | null
  permissions: RepoPermissions
}

export interface ViewerInfo {
  login: string
  id: number
}

export interface PreparedRepo {
  viewer: ViewerInfo
  upstream: RepoInfo
  fork: RepoInfo
  isFork: boolean
  forkCreated: boolean
  permission: RepoPermission
  canReview: boolean
  canCreateIssue: boolean
}

export interface PullRequestInfo {
  number: number
  url: string
  title: string
  state: string
  head: string
  base: string
  headSha: string
  /** The pull request's author login; the ownership gate never counts it. */
  author?: string
  mergeable: boolean | null
  mergeableState: string
  draft: boolean
  merged: boolean
  // #540 slice 6: a reconciled merge records the commit GitHub actually made.
  mergeCommitSha?: string
  changedFiles: number
  // #373: the body is what the agent already wrote about the change. The job
  // page shows it; nothing here interprets it.
  body: string
}

// #373: the job page shows how large the change is. The per-file walk below
// already carries `additions` and `deletions`, so the sum is defined once, next
// to the reader that owns the walk and its cap.
export function summarizePullRequestFiles(
  files: ReadonlyArray<{ additions: number; deletions: number }>,
): { files: number; additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += Number.isFinite(file.additions) ? file.additions : 0
    deletions += Number.isFinite(file.deletions) ? file.deletions : 0
  }
  return { files: files.length, additions, deletions }
}

export interface CheckRunInfo {
  name: string
  status: string
  conclusion: string | null
}

export interface WorkflowJobInfo {
  id: number
  name: string
  status: string
  conclusion: string | null
  htmlUrl: string
}

// A failed job log can be the whole CI transcript. Eight MiB is the cap this
// path will read; the caller takes a much smaller excerpt from it.
export const MAX_JOB_LOG_BYTES = 8 * 1024 * 1024

export interface ReviewInfo {
  state: string
  user: string
  submittedAt: string
}

// #546 slice 3: one workflow run for the tag, its jobs, and a GitHub Release.
// The tracker reads these and writes only a draft Release; `conclusion` is null
// while a run is still going, which is what keeps a draft from being prepared
// early.
export interface WorkflowRunInfo {
  id: number
  name: string | null
  path: string | null
  status: string
  conclusion: string | null
  headSha: string
  headBranch: string | null
  runAttempt: number
  htmlUrl: string
  event: string
}

export interface GithubReleaseInfo {
  id: number
  tagName: string
  name: string | null
  draft: boolean
  prerelease: boolean
  htmlUrl: string
  targetCommitish: string | null
}

export interface GithubReleaseInput {
  tagName: string
  targetCommitish: string
  name: string
  body: string
  prerelease: boolean
}


export function parseRepoInput(input: string): { owner: string; name: string } {
  const cleaned = input.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '')
  const parts = cleaned.split('/').filter((part) => part !== '')
  if (parts.length !== 2) throw new Error('仓库格式应为 owner/name')
  const [owner, name] = parts as [string, string]
  if (!SEGMENT.test(owner) || !SEGMENT.test(name)) throw new Error('仓库名只能包含字母、数字、. _ -')
  return { owner, name }
}

function permissionOf(info: RepoInfo): RepoPermission {
  if (info.permissions.admin) return 'admin'
  if (info.permissions.maintain) return 'maintain'
  if (info.permissions.push) return 'write'
  if (info.permissions.triage) return 'triage'
  if (info.permissions.pull) return 'read'
  return 'none'
}

function canReview(permission: RepoPermission): boolean {
  return REVIEW_PERMISSIONS.has(permission)
}

function canCreateIssue(info: RepoInfo, permission: RepoPermission): boolean {
  return !info.private || permission === 'admin' || permission === 'maintain' || permission === 'write' || permission === 'triage'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The duplicate preflight matches a pull request's body for a reference to the
// job's issue; it never shows or stores the body (the audit line and the event
// carry the URL), so a body longer than this contributes nothing but work: at
// the 65,535-character GitHub cap one body measured 4,564 ms to scan. Both ends
// are kept because a closing `Fixes #N` line sits at the top of a description or
// at its bottom, and dropping only the tail would silently miss the reference
// and let the second pull request through. The newline at the seam stops a path
// from being read across the cut; the only body a seam can affect is one whose
// reference is split exactly at 4,000 characters.
const BODY_CAP_HEAD = 4_000
const BODY_CAP_TAIL = 4_000

function capBody(body: string): string {
  if (body.length <= BODY_CAP_HEAD + BODY_CAP_TAIL) return body
  return `${body.slice(0, BODY_CAP_HEAD)}\n${body.slice(-BODY_CAP_TAIL)}`
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    const chunk = Buffer.from(value)
    if (total + chunk.length > maxBytes) {
      if (maxBytes > total) chunks.push(chunk.subarray(0, maxBytes - total))
      truncated = true
      await reader.cancel().catch(() => {
        // The read stopped at the cap on purpose; the rest of the stream is not needed.
      })
      break
    }
    chunks.push(chunk)
    total += chunk.length
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return truncated ? `${text}\n[log truncated at ${maxBytes} bytes]` : text
}

// #1728/#1753: the merge gate cannot tell a short read from a healthy one, so
// the walk that feeds it shares the ten-page bound of the paged walk.
const MERGE_INPUT_PAGE_CAP = COLLECT_PAGES_CAP

export class GithubClient implements SourceProvider {
  constructor(
    private readonly token: string,
    private readonly apiBase = DEFAULT_API,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { data } = await this.requestWithHeaders<T>(method, path, body)
    return data
  }

  private async requestWithHeaders<T>(method: string, path: string, body?: unknown): Promise<{ data: T; link: string | null }> {
    const span = startSpan('github.request', { method, path: path.split('?')[0] ?? path })
    const startedAt = Date.now()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response: Response
      await acquireGithubBudget(this.token)
      try {
        const target = apiUrlFor(this.apiBase, path)
        if (target === null) throw new GithubError(500, `refusing to send the GitHub token outside ${this.apiBase}`)
        response = await fetch(target, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'fledge/0.1',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        })
      } catch (error) {
        incCounter('fledge_github_requests_total', { method, status: 0 }, 1, 'GitHub API requests')
        endSpan(span, 'ERROR', error instanceof Error ? error.message : String(error), { status: 0 })
        throw error
      }
      incCounter('fledge_github_requests_total', { method, status: response.status }, 1, 'GitHub API requests')
      observeHistogram('fledge_github_request_seconds', (Date.now() - startedAt) / 1000, { method }, 'GitHub request duration')
      const text = await response.text()
      if (response.ok) {
        endSpan(span, 'OK', undefined, { status: response.status })
        return { data: (text === '' ? {} : JSON.parse(text)) as T, link: response.headers.get('link') }
      }
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text) as { message?: string }
        if (parsed.message !== undefined) message = parsed.message
      } catch {}
      const retryable = response.status === 429 || (method === 'GET' && response.status >= 500) || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.get('retry-after') !== null || /rate limit/i.test(message)))
      if (!retryable || attempt === 2) {
        endSpan(span, 'ERROR', message, { status: response.status })
        throw new GithubError(response.status, message)
      }
      const retryAfter = Number(response.headers.get('retry-after'))
      const reset = Number(response.headers.get('x-ratelimit-reset'))
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 10_000)
        : Number.isFinite(reset) && reset > 0
          ? Math.min(Math.max(0, reset * 1000 - Date.now()), 10_000)
          : Math.min(500 * 2 ** attempt, 5_000)
      noteGithubRateLimit(this.token, waitMs)
      await sleep(waitMs)
    }
    throw new GithubError(500, 'GitHub request failed')
  }

  async getViewer(): Promise<ViewerInfo> {
    const user = await this.request<{ login: string; id: number }>('GET', '/user')
    return { login: user.login, id: user.id }
  }

  async listUserInstallations(): Promise<Array<{ id: number }>> {
    let pageNumber = 0
    const { items, complete, refusedNext } = await collectPages<{ id: number }>('/user/installations?per_page=100', this.apiBase, async (path) => {
      const page = await this.requestWithHeaders<unknown>('GET', path)
      pageNumber += 1
      // #1756 shape on the installation walk: a 2xx page that is not the array
      // the client maps is a failed read, not an empty page the walk steps past.
      if (!Array.isArray(page.data)) throw new GithubError(500, 'the user installation list page could not be mapped; ownership cannot be answered from a short read', 'unmappable')
      return { items: (page.data as unknown[]).map((entry) => requireInstallationEntry(entry, pageNumber)), link: page.link }
    })
    // #1753/#1759: a spent cap and a refused next page both truncate this list,
    // and the ownership check in `src/app.ts` must not answer from either.
    if (!complete) {
      throw new GithubError(500, refusedNext
        ? `the user installation list names a next page outside ${this.apiBase}; refusing to answer ownership from a short list`
        : `the user installation list is incomplete after ${COLLECT_PAGES_CAP} pages (${items.length}); refusing to answer ownership from a short list`)
    }
    return items.map((entry) => ({ id: entry.id }))
  }

  async getRepo(owner: string, name: string): Promise<RepoInfo> {
    const repo = await this.request<GithubRepoPayload>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
    return mapRepo(repo)
  }

  async getRepoOrNull(owner: string, name: string): Promise<RepoInfo | null> {
    try {
      return await this.getRepo(owner, name)
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  async createFork(owner: string, name: string): Promise<RepoInfo> {
    const repo = await this.request<GithubRepoPayload>('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/forks`, {})
    return mapRepo(repo)
  }

  async waitForRepo(owner: string, name: string, timeoutMs = 30_000, intervalMs = 2_000): Promise<RepoInfo> {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown
    while (Date.now() < deadline) {
      try {
        return await this.getRepo(owner, name)
      } catch (error) {
        lastError = error
        if (!(error instanceof GithubError) || error.status !== 404) throw error
        await sleep(intervalMs)
      }
    }
    throw new Error(`等待 fork ${owner}/${name} 创建超时${lastError instanceof Error ? `：${lastError.message}` : ''}`)
  }

  async getBranch(owner: string, name: string, branch: string): Promise<{ name: string; sha: string } | null> {
    try {
      const data = await this.request<{ name?: string; commit?: { sha?: string } }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches/${encodeURIComponent(branch)}`)
      if (typeof data.name !== 'string' || typeof data.commit?.sha !== 'string') throw new GithubError(500, `branch ${branch} could not be mapped; a branch read must name its commit`, 'unmappable')
      return { name: data.name, sha: data.commit.sha }
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  async canReadContents(owner: string, name: string, ref: string): Promise<boolean> {
    try {
      await this.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/?ref=${encodeURIComponent(ref)}`)
      return true
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return true
      throw error
    }
  }

  async getContentAtRef(
    owner: string,
    name: string,
    path: string,
    ref: string,
  ): Promise<{ type: string; sha: string; size: number; content: string } | null> {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/')
    try {
      const data = await this.request<{
        type?: string
        sha?: string
        size?: number
        content?: string
        encoding?: string
      }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`)
      if (Array.isArray(data)) return null // a directory listing holds no file to read
      if (typeof data.type !== 'string') throw new GithubError(500, `file ${path} at ${ref} could not be read; refusing to read an unmappable body as a missing file`, 'unmappable')
      if (data.type !== 'file') {
        return { type: data.type, sha: typeof data.sha === 'string' ? data.sha : '', size: Number(data.size ?? 0), content: '' }
      }
      const content = typeof data.content === 'string' && data.encoding === 'base64'
        ? Buffer.from(data.content, 'base64').toString('utf8')
        : typeof data.content === 'string' ? data.content : ''
      return {
        type: 'file',
        sha: typeof data.sha === 'string' ? data.sha : sha256Hex(content),
        size: Number(data.size ?? Buffer.byteLength(content)),
        content,
      }
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  async listDirectory(
    owner: string,
    name: string,
    path: string,
    ref: string,
  ): Promise<Array<{ name: string; type: string; path: string; sha: string }> | null> {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/')
    try {
      const data = await this.request<Array<{ name?: string; type?: string; path?: string; sha?: string }>>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      )
      if (!Array.isArray(data)) throw new GithubError(500, `directory ${path} could not be mapped; refusing to read it as an empty directory`, 'unmappable')
      return data.map((value) => {
        const entry = requireDirectoryEntry(value, path)
        return {
          name: entry.name,
          type: entry.type,
          path: typeof entry.path === 'string' ? entry.path : `${path}/${entry.name}`,
          // The release-readiness view needs the blob sha: an edited fragment is
          // still pending work even when its filename is already released.
          sha: typeof entry.sha === 'string' ? entry.sha : '',
        }
      })
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  async createPullRequest(
    owner: string,
    name: string,
    input: { title: string; head: string; base: string; body: string },
  ): Promise<PullRequestInfo> {
    const pr = await this.request<{ number: number; html_url: string; title: string; state: string; head: { ref: string; sha: string }; base: { ref: string }; mergeable?: boolean | null; mergeable_state?: string; draft?: boolean; merged?: boolean; changed_files?: number; body?: string | null }>(
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
      input,
    )
    return {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      state: pr.state,
      head: pr.head.ref,
      base: pr.base.ref,
      headSha: pr.head.sha,
      mergeable: pr.mergeable ?? null,
      mergeableState: pr.mergeable_state ?? 'unknown',
      draft: pr.draft === true,
      merged: pr.merged === true,
      changedFiles: Number(pr.changed_files ?? 0),
      body: typeof pr.body === 'string' ? pr.body : '',
    }
  }

  // #543: the gate pull request is the only place Fledge creates a branch and
  // writes a file, so both writes live here next to the reader that found the
  // SHA they build on. A branch is created from an explicit commit, never from a
  // branch name: the plan's base SHA is the thing the human reviewed.
  async createBranch(owner: string, name: string, branch: string, sha: string): Promise<{ ref: string; sha: string }> {
    const data = await this.request<{ ref?: string; object?: { sha?: string } }>(
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/refs`,
      { ref: `refs/heads/${branch}`, sha },
    )
    return {
      ref: typeof data.ref === 'string' ? data.ref : `refs/heads/${branch}`,
      sha: typeof data.object?.sha === 'string' ? data.object.sha : sha,
    }
  }

  async putFile(
    owner: string,
    name: string,
    input: { path: string; content: string; message: string; branch: string; sha?: string },
  ): Promise<{ path: string; sha: string; commitSha: string }> {
    const encodedPath = input.path.split('/').map(encodeURIComponent).join('/')
    const body: Record<string, unknown> = {
      message: input.message,
      content: Buffer.from(input.content, 'utf8').toString('base64'),
      branch: input.branch,
    }
    // Updating an existing file must name the blob it replaces; creating one
    // must not, or GitHub refuses the write.
    if (input.sha !== undefined && input.sha !== '') body.sha = input.sha
    const data = await this.request<{ content?: { path?: string; sha?: string }; commit?: { sha?: string } }>(
      'PUT',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}`,
      body,
    )
    return {
      path: typeof data.content?.path === 'string' ? data.content.path : input.path,
      sha: typeof data.content?.sha === 'string' ? data.content.sha : '',
      commitSha: typeof data.commit?.sha === 'string' ? data.commit.sha : '',
    }
  }

  async getPullRequest(owner: string, name: string, number: number): Promise<PullRequestInfo> {
    const pr = await this.request<{
      number: number
      html_url: string
      title: string
      state: string
      head: { ref: string; sha: string }
      base: { ref: string }
      user?: { login?: string } | null
      mergeable: boolean | null
      mergeable_state: string
      draft: boolean
      merged: boolean
      merge_commit_sha?: string | null
      changed_files?: number
      body?: string | null
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
    )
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
      mergeableState: pr.mergeable_state,
      draft: pr.draft,
      merged: pr.merged,
      ...(typeof pr.merge_commit_sha === 'string' ? { mergeCommitSha: pr.merge_commit_sha } : {}),
      changedFiles: Number(pr.changed_files ?? 0),
      body: typeof pr.body === 'string' ? pr.body : '',
    }
  }

  // #1728: the two reads the pre-merge check trusts are walked with the same
  // parser `collectPages` uses, bounded, and they refuse rather than answer from
  // a short list — `verifyPullRequest`'s existing catch turns the throw into a
  // refusal, so a truncated read can never read as healthy.
  private async collectMergeInput<T>(
    firstPath: string,
    label: string,
    read: (path: string) => Promise<{ data: T[] | null; link: string | null }>,
  ): Promise<T[]> {
    const items: T[] = []
    let path: string | null = firstPath
    let pages = 0
    while (path !== null) {
      const page = await read(path)
      pages += 1
      // #1756: a page the caller cannot map is a failed read, not an empty one;
      // `verifyPullRequest` turns the throw into a refusal.
      if (!Array.isArray(page.data)) {
        throw new GithubError(500, `${label} list page ${pages} could not be mapped; the merge gate cannot trust a short read`, 'unmappable')
      }
      items.push(...page.data)
      const step = walkStep(page.link, this.apiBase, pages, MERGE_INPUT_PAGE_CAP)
      if (step.kind === 'truncated' && step.reason === 'refused') throw new GithubError(500, `${label} list names a next page outside ${this.apiBase}; the merge gate cannot trust a truncated read`)
      if (step.kind === 'truncated') throw new GithubError(500, `${label} list is incomplete after ${MERGE_INPUT_PAGE_CAP} pages (${items.length}); the merge gate cannot trust a truncated read`)
      path = step.kind === 'next' ? step.path : null
    }
    return items
  }

  async listCheckRuns(owner: string, name: string, ref: string): Promise<CheckRunInfo[]> {
    let pageNumber = 0
    return this.collectMergeInput<CheckRunInfo>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`,
      'check run',
      async (path) => {
        const page = await this.requestWithHeaders<{ check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }> }>('GET', path)
        pageNumber += 1
        return {
          data: Array.isArray(page.data.check_runs)
            ? page.data.check_runs.map((run) => { const entry = requireCheckRunEntry(run, pageNumber); return { name: entry.name, status: entry.status, conclusion: typeof entry.conclusion === 'string' ? entry.conclusion : null } })
            : null,
          link: page.link,
        }
      },
    )
  }

  async getCombinedStatus(owner: string, name: string, ref: string): Promise<{ state: string; count: number }> {
    const result = await this.request<{ state?: string; statuses?: unknown[] }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}/status`,
    )
    if (typeof result.state !== 'string' || !Array.isArray(result.statuses)) throw new GithubError(500, 'combined status could not be mapped; the merge gate cannot read an unreadable status as none', 'unmappable')
    return { state: result.state, count: result.statuses.length }
  }

  // The workflow-run payload names a run, not the job that failed. The job list
  // is the bounded bridge to a job id; `filter=latest` keeps a previous attempt
  // of a rerun out of the set.
  // #1755: "the cap is spent" and "the run has no more jobs" must not be the
  // same answer; a full last page means another page may exist.
  async listWorkflowJobs(owner: string, name: string, runId: number, maxPages = 2): Promise<{ jobs: WorkflowJobInfo[]; complete: boolean }> {
    if (!Number.isInteger(runId) || runId <= 0) throw new GithubError(400, 'invalid workflow run id')
    const jobs: WorkflowJobInfo[] = []
    let complete = true
    for (let page = 1; page <= maxPages; page += 1) {
      const result = await this.request<{ jobs?: Array<{ id?: number; name?: string; status?: string; conclusion?: string | null; html_url?: string } | null> }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`,
      )
      // #1756 shape on the job list: a page that is not the array the client
      // maps is a failed read, not an empty page that ends the walk as complete.
      if (!Array.isArray(result.jobs)) throw new GithubError(500, `workflow run ${runId} job list page ${page} could not be mapped`, 'unmappable')
      const batch = result.jobs
      for (const entry of batch) {
        const job = requireWorkflowJobEntry(entry, runId, page)
        jobs.push({
          id: job.id,
          name: typeof job.name === 'string' ? job.name : 'job',
          status: typeof job.status === 'string' ? job.status : 'unknown',
          conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
          htmlUrl: typeof job.html_url === 'string' ? job.html_url : '',
        })
      }
      if (batch.length < 100) break
      if (page === maxPages) complete = false
    }
    return { jobs, complete }
  }

  // GitHub answers the log endpoint with a redirect to a short-lived storage URL.
  // That target is followed without the GitHub token, the body is read only up
  // to `maxBytes`, and the whole path uses the same budget and retry rules as
  // every other GitHub request.
  async getJobLog(owner: string, name: string, jobId: number, maxBytes = MAX_JOB_LOG_BYTES): Promise<string> {
    if (!Number.isInteger(jobId) || jobId <= 0) throw new GithubError(400, 'invalid workflow job id')
    let target = `${this.apiBase.replace(/\/$/, '')}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/jobs/${jobId}/logs`
    let authorized = true
    let baseIsLoopback = false
    try {
      baseIsLoopback = isLoopbackHost(new URL(this.apiBase).hostname)
    } catch {
      // An unparseable API base fails at fetch; it cannot make a non-https redirect acceptable.
    }
    for (let hop = 0; hop < 4; hop += 1) {
      const result = await this.fetchBoundedText(target, authorized, maxBytes)
      if (result.status >= 300 && result.status < 400) {
        if (result.location === null) throw new GithubError(502, 'GitHub returned a log redirect without a location')
        let next: URL
        try {
          next = new URL(result.location, target)
        } catch {
          throw new GithubError(502, 'GitHub returned an invalid log redirect')
        }
        // A signed log URL is always https. A loopback API base may redirect to
        // loopback over http so a test fake can exercise the path; production's
        // api.github.com base can only move to another https URL.
        if (next.protocol !== 'https:' && !(baseIsLoopback && isLoopbackHost(next.hostname))) throw new GithubError(502, 'GitHub returned a non-https log redirect')
        target = next.toString()
        // The storage URL is signed, so it needs no credential and must not see ours.
        authorized = false
        continue
      }
      return result.text
    }
    throw new GithubError(502, 'too many log redirects')
  }

  private async fetchBoundedText(url: string, authorized: boolean, maxBytes: number): Promise<{ status: number; text: string; location: string | null }> {
    const span = startSpan('github.request', { method: 'GET', path: url.replace(this.apiBase, '').split('?')[0] ?? url })
    const startedAt = Date.now()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await acquireGithubBudget(this.token)
      let response: Response
      try {
        response = await fetch(url, {
          method: 'GET',
          headers: {
            ...(authorized ? { authorization: `Bearer ${this.token}` } : {}),
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'fledge/0.1',
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        })
      } catch (error) {
        incCounter('fledge_github_requests_total', { method: 'GET', status: 0 }, 1, 'GitHub API requests')
        endSpan(span, 'ERROR', error instanceof Error ? error.message : String(error), { status: 0 })
        throw error
      }
      incCounter('fledge_github_requests_total', { method: 'GET', status: response.status }, 1, 'GitHub API requests')
      observeHistogram('fledge_github_request_seconds', (Date.now() - startedAt) / 1000, { method: 'GET' }, 'GitHub request duration')
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {
          // A redirect body carries nothing this method needs.
        })
        endSpan(span, 'OK', undefined, { status: response.status })
        return { status: response.status, text: '', location }
      }
      if (!response.ok) {
        const text = await response.text()
        let message = text.slice(0, 300)
        try {
          const parsed = JSON.parse(text) as { message?: string }
          if (parsed.message !== undefined) message = parsed.message
        } catch {}
        const retryable = response.status === 429 || response.status >= 500 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.get('retry-after') !== null || /rate limit/i.test(message)))
        if (!retryable || attempt === 2) {
          endSpan(span, 'ERROR', message, { status: response.status })
          throw new GithubError(response.status, message)
        }
        const retryAfter = Number(response.headers.get('retry-after'))
        const reset = Number(response.headers.get('x-ratelimit-reset'))
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 10_000)
          : Number.isFinite(reset) && reset > 0
            ? Math.min(Math.max(0, reset * 1000 - Date.now()), 10_000)
            : Math.min(500 * 2 ** attempt, 5_000)
        noteGithubRateLimit(this.token, waitMs)
        await sleep(waitMs)
        continue
      }
      const text = await readBoundedText(response, maxBytes)
      endSpan(span, 'OK', undefined, { status: response.status })
      return { status: response.status, text, location: null }
    }
    throw new GithubError(500, 'GitHub request failed')
  }

  async listReviews(owner: string, name: string, number: number): Promise<ReviewInfo[]> {
    let pageNumber = 0
    return this.collectMergeInput<ReviewInfo>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}/reviews?per_page=100`,
      'review',
      async (path) => {
        const page = await this.requestWithHeaders<Array<{ state?: string; user?: { login?: string }; submitted_at?: string }>>('GET', path)
        pageNumber += 1
        return {
          data: Array.isArray(page.data)
            ? page.data.map((review) => { const entry = requireReviewEntry(review, pageNumber); return { state: entry.state, user: typeof entry.user?.login === 'string' ? entry.user.login : '', submittedAt: typeof entry.submitted_at === 'string' ? entry.submitted_at : '' } })
            : null,
          link: page.link,
        }
      },
    )
  }

  // #1747: this walk used to be a three-page counter that discarded the `Link`
  // header and returned a bare array, so "the open list ended" and "I stopped
  // reading" were the same answer — and the duplicate preflight recorded "no pull
  // request in flight" for work a truncated read had never seen. Same shape as the
  // merged walk below: follow the header with the read that keeps it, and
  // `complete` says whether the page cap cut the walk short.
  async listOpenPullRequests(owner: string, name: string, maxPages = 3): Promise<{ pulls: Array<{ number: number; url: string; title: string; body: string; head: string; base: string }>; complete: boolean }> {
    const pulls: Array<{ number: number; url: string; title: string; body: string; head: string; base: string }> = []
    let path: string | null = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=open&per_page=100`
    let pages = 0
    // The first entry is the literal above and every later one comes from the
    // assignment below, which is followed by the null check and the cap return —
    // so this condition has no false branch. Keep `true` and let the two breaks
    // be the exits; the comparison it replaces was dead code.
    while (true) {
      const page = await this.requestWithHeaders<Array<{ number?: number; html_url?: string; title?: string; body?: string | null; head?: { ref?: string }; base?: { ref?: string } } | null>>('GET', path)
      pages += 1
      if (!Array.isArray(page.data)) throw new GithubError(500, `open pull request list page ${pages} could not be mapped; the duplicate preflight cannot answer from a short list`, 'unmappable')
      const batch = page.data
      if (batch.length === 0) break
      for (const entry of batch) {
        const pull = requireOpenPullRequestEntry(entry, pages)
        pulls.push({
          number: pull.number,
          url: pullUrlOf(pull.html_url, owner, name, pull.number, this.apiBase),
          title: typeof pull.title === 'string' ? pull.title : '',
          body: typeof pull.body === 'string' ? capBody(pull.body) : '',
          head: typeof pull.head?.ref === 'string' ? pull.head.ref : '',
          base: typeof pull.base?.ref === 'string' ? pull.base.ref : '',
        })
      }
      const step = walkStep(page.link, this.apiBase, pages, maxPages)
      // #1759: a refused target leaves the list as unfinished as a spent cap does.
      if (step.kind !== 'next') return { pulls, complete: step.kind === 'end' }
      path = step.path
    }
    return { pulls, complete: true }
  }

  // #174: a merged pull request that mentions the issue proves nothing on its own —
  // `Follow-up to #42` is a mention, not a fix. The issue's state is the fact that
  // decides it, so `already-fixed` is only answered for a closed issue. One read,
  // made only after a merged candidate matched.
  async issueIsClosed(owner: string, name: string, issueNumber: number): Promise<boolean> {
    const issue = await this.request<{ state?: string }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${issueNumber}`,
    )
    return String(issue?.state ?? '') === 'closed'
  }

  // #174: `already-fixed` needs the pull requests that already landed. Same read
  // shape as the open list, but closed and merged only: a pull request that was
  // closed without merging is not evidence that anything was fixed, so it is
  // dropped here rather than filtered by every caller.
  // #1736: this walk used to stop at three `?page=N` pages and return a bare
  // array, so a capped history and a complete one answered the same thing and the
  // duplicate preflight read the cap as "nothing landed". It follows the `Link`
  // header now — `requestWithHeaders` is the read that keeps it, the same one the
  // installation lists and the two merge-gate reads use — and `complete` says
  // whether the walk reached the end of the history or stopped at the cap.
  async listMergedPullRequests(owner: string, name: string, maxPages = 10): Promise<{ pulls: MergedPullRequest[]; complete: boolean }> {
    const pulls: MergedPullRequest[] = []
    let path: string | null = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=closed&sort=updated&direction=desc&per_page=100`
    let pages = 0
    while (path !== null) {
      const page = await this.requestWithHeaders<Array<{ number?: number; html_url?: string; title?: string; body?: string | null; head?: { ref?: string }; base?: { ref?: string }; merged_at?: string | null; merge_commit_sha?: string | null }>>('GET', path)
      pages += 1
      if (!Array.isArray(page.data)) throw new GithubError(500, `merged pull request history page ${pages} could not be mapped; the duplicate preflight cannot read an unreadable page as the end of the history`, 'unmappable')
      const batch = page.data
      if (batch.length === 0) break
      for (const value of batch) {
        const pull = requireMergedPullRequestEntry(value, pages)
        if (typeof pull.merged_at !== 'string' || pull.merged_at === '') continue
        pulls.push({
          number: pull.number,
          url: typeof pull.html_url === 'string' ? pull.html_url : `https://github.com/${owner}/${name}/pull/${pull.number}`,
          title: typeof pull.title === 'string' ? pull.title : '',
          body: typeof pull.body === 'string' ? capBody(pull.body) : '',
          head: typeof pull.head?.ref === 'string' ? pull.head.ref : '',
          base: typeof pull.base?.ref === 'string' ? pull.base.ref : '',
          mergedAt: pull.merged_at,
          mergeCommitSha: typeof pull.merge_commit_sha === 'string' && pull.merge_commit_sha !== '' ? pull.merge_commit_sha : null,
        })
      }
      const step = walkStep(page.link, this.apiBase, pages, maxPages)
      // #1759: a refused target leaves the history as unfinished as a spent cap.
      if (step.kind !== 'next') return { pulls, complete: step.kind === 'end' }
      path = step.path
    }
    return { pulls, complete: true }
  }

  // The changed-file listing is capped at 30 pages (3,000 files) so one huge
  // pull request cannot cost unbounded requests. `complete` says whether the
  // collected list reached the count the pull request reports; a caller that
  // treats an incomplete list as a pass would let a file past the cap through.
  async listPullRequestFiles(
    owner: string,
    name: string,
    number: number,
    reportedFiles = 0,
    maxPages = 30,
  ): Promise<{ files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>; complete: boolean }> {
    const files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }> = []
    let capped = true
    for (let page = 1; page <= maxPages; page += 1) {
      const batch = await this.request<Array<{ filename?: string; status?: string; additions?: number; deletions?: number; patch?: string }>>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}/files?per_page=100&page=${page}`,
      )
      if (!Array.isArray(batch)) throw new GithubError(500, `pull request file list page ${page} could not be mapped; an unreadable page is not a complete change`, 'unmappable')
      for (const value of batch) {
        const file = requirePullRequestFileEntry(value, page)
        files.push({
          filename: file.filename,
          status: file.status ?? 'modified',
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          // The patch is what an independent reviewer reads; the path guard only
          // needs the name, so it ignores this field.
          ...(typeof file.patch === 'string' && file.patch !== '' ? { patch: file.patch } : {}),
        })
      }
      if (batch.length < 100) {
        capped = false
        break
      }
      if (reportedFiles > 0 && files.length >= reportedFiles) {
        capped = false
        break
      }
    }
    const complete = reportedFiles > 0 ? files.length >= reportedFiles : !capped
    return { files, complete }
  }

  // #373: the job page needs the change size, not the file list. A capped walk is
  // reported as such rather than summed: a total taken from part of the change
  // would understate it, and the page says the fact is unavailable instead.
  async pullRequestDiffTotals(
    owner: string,
    name: string,
    number: number,
    reportedFiles = 0,
  ): Promise<{ totals: { files: number; additions: number; deletions: number } | null; complete: boolean }> {
    const listed = await this.listPullRequestFiles(owner, name, number, reportedFiles)
    if (!listed.complete) return { totals: null, complete: false }
    return { totals: summarizePullRequestFiles(listed.files), complete: true }
  }

  async getBranchProtection(owner: string, name: string, branch: string): Promise<{ protected: boolean; requiredChecks: string[]; requiredApprovals: number } | null> {
    try {
      const result = await this.request<{
        required_status_checks?: { contexts?: string[] } | null
        required_pull_request_reviews?: { required_approving_review_count?: number } | null
      }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches/${encodeURIComponent(branch)}/protection`)
      // #1887: "protected with nothing required" is a legal answer, so an unmappable 2xx passed for it and skipped both merge-gate sub-gates.
      const unmappable = new GithubError(500, `branch protection for ${branch} could not be mapped; refusing to read it as no required checks`, 'unmappable')
      if (typeof result !== 'object' || result === null || Array.isArray(result)) throw unmappable
      const statusChecks = result.required_status_checks
      const approvals = result.required_pull_request_reviews?.required_approving_review_count
      if (!['required_status_checks', 'required_pull_request_reviews', 'enforce_admins', 'restrictions', 'required_linear_history'].some((key) => key in result) || (statusChecks != null && !Array.isArray(statusChecks.contexts)) || (approvals != null && !(Number.isInteger(approvals) && approvals >= 0))) throw unmappable
      return { protected: true, requiredChecks: Array.isArray(statusChecks?.contexts) ? statusChecks.contexts : [], requiredApprovals: approvals ?? 0 }
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return { protected: false, requiredChecks: [], requiredApprovals: 0 }
      if (error instanceof GithubError && error.status === 403) return null
      throw error
    }
  }

  async mergePullRequest(owner: string, name: string, number: number, input: { sha: string; mergeMethod?: 'merge' | 'squash' | 'rebase' }): Promise<{ merged: boolean; sha?: string; message?: string }> {
    const result = await this.request<{ merged?: boolean; sha?: string; message?: string }>(
      'PUT',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}/merge`,
      { sha: input.sha, merge_method: input.mergeMethod ?? 'squash' },
    )
    return { merged: result.merged === true, ...(result.sha === undefined ? {} : { sha: result.sha }), ...(result.message === undefined ? {} : { message: result.message }) }
  }

  async comment(owner: string, name: string, number: number, body: string): Promise<void> {
    await this.request('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`, { body })
  }

  // Release management (#546): read the tag list and a commit range, read one
  // file at a ref, and write an annotated tag object plus its ref. Nothing here
  // moves or deletes a ref; the ref call reports a 422 instead of forcing.
  async listTags(owner: string, name: string): Promise<Array<{ name: string; sha: string }>> {
    const tags: Array<{ name: string; sha: string }> = []
    for (let page = 1; page <= 10; page += 1) {
      const list = await this.request<Array<{ name: string; commit: { sha: string } }>>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tags?per_page=100&page=${page}`,
      )
      if (!Array.isArray(list)) throw new GithubError(500, `tag list page ${page} could not be mapped; refusing to read a short list as the whole one`, 'unmappable')
      for (const entry of list) tags.push(requireTagEntry(entry, page))
      if (list.length < 100) return tags
    }
    throw incompleteTagList(tags.length)
  }

  async compareCommits(owner: string, name: string, base: string, head: string): Promise<{ status: string; aheadBy: number }> {
    const result = await this.request<{ status?: string; ahead_by?: number }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    )
    return { status: result.status ?? 'unknown', aheadBy: result.ahead_by ?? 0 }
  }

  // #546 slice 3: the same compare endpoint, read for its contents. `totalCommits`
  // is what tells the notes whether the range was read whole — the endpoint caps
  // its `commits` array, so a body built from a short array without this check
  // would silently describe a smaller release.
  async compareReleaseRange(
    owner: string,
    name: string,
    base: string,
    head: string,
  ): Promise<{ status: string; aheadBy: number; totalCommits: number; commits: Array<{ sha: string; title: string; url: string }> }> {
    const result = await this.request<{
      status?: string
      ahead_by?: number
      total_commits: number
      commits: Array<{ sha?: string; html_url?: string; commit?: { message?: string } }>
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    )
    if (!Array.isArray(result.commits) || !Number.isFinite(result.total_commits)) throw new GithubError(500, `compare ${base}...${head} could not be mapped; refusing to describe a release from an unreadable range`, 'unmappable')
    const commits: Array<{ sha: string; title: string; url: string }> = []
    for (const entry of result.commits) {
      if (typeof entry.sha !== 'string') continue
      // The first line is the title: everything after the blank line is the
      // commit body and does not belong in a release-note bullet.
      const title = (entry.commit?.message ?? '').split('\n')[0]?.trim() ?? ''
      commits.push({
        sha: entry.sha,
        title,
        url: typeof entry.html_url === 'string' ? entry.html_url : `https://github.com/${owner}/${name}/commit/${entry.sha}`,
      })
    }
    return {
      status: result.status ?? 'unknown',
      aheadBy: result.ahead_by ?? 0,
      totalCommits: result.total_commits,
      commits,
    }
  }

  // A release target is a SHA a maintainer types by hand, so existence is a
  // question with a boolean answer: the caller refuses by name instead of
  // discovering the missing object as a 404 from compare or a 422 from a write.
  async commitExists(owner: string, name: string, sha: string): Promise<boolean> {
    try {
      await this.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(sha)}`)
      return true
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return false
      throw error
    }
  }

  // #546: the readiness view needs one commit's date to bound the merged
  // pull-request window. A tag that no longer resolves returns null rather than
  // throwing, because the page reports what it could not read.
  async getCommitMeta(owner: string, name: string, ref: string): Promise<{ sha: string; committedAt: string } | null> {
    try {
      const data = await this.request<{ sha?: string; commit?: { committer?: { date?: string } } }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}`,
      )
      const committedAt = data.commit?.committer?.date
      if (typeof data.sha !== 'string' || typeof committedAt !== 'string') return null
      return { sha: data.sha, committedAt }
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  // #371: the post-merge ledger needs the base branch's recent history to spot a
  // revert. Git names the reverted commit in its own trailer, so one page of
  // commits is enough for the merges a window can see; a page cap is reported
  // instead of pretending the history ended.
  async listRecentCommits(owner: string, name: string, branch: string, perPage = 50): Promise<Array<{ sha: string; message: string }>> {
    const data = await this.request<Array<{ sha?: string; commit?: { message?: string } } | null>>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits?sha=${encodeURIComponent(branch)}&per_page=${Math.max(1, Math.min(100, Math.round(perPage)))}`,
    )
    if (!Array.isArray(data)) throw new GithubError(500, 'recent commit list page could not be mapped; refusing to read a short history as none', 'unmappable')
    return data.map((entry) => requireRecentCommitEntry(entry))
  }

  // Merged pull requests after one instant, with the labels the feature rule
  // reads. The list is ordered by `updated_at`, so a pull request merged before
  // the window can still appear on an early page with a comment; the filter runs
  // per entry instead of stopping at the first old row. `complete` is false only
  // when the page cap was reached while every row seen was still inside the
  // window, and the caller reports that rather than a smaller count.
  async listMergedPullRequestsSince(
    owner: string,
    name: string,
    since: string,
    maxPages = 3,
  ): Promise<{ pulls: Array<{ number: number; title: string; url: string; labels: string[]; mergedAt: string; mergeCommitSha: string }>; complete: boolean }> {
    const sinceMs = Date.parse(since)
    const pulls: Array<{ number: number; title: string; url: string; labels: string[]; mergedAt: string; mergeCommitSha: string }> = []
    let complete = false
    for (let page = 1; page <= maxPages; page += 1) {
      const batch = await this.request<Array<{
        number?: number
        html_url?: string
        title?: string
        merged_at?: string | null
        updated_at?: string | null
        merge_commit_sha?: string | null
        labels?: Array<{ name?: string }>
      }>>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
      )
      if (!Array.isArray(batch)) throw new GithubError(500, `merged pull request list page ${page} could not be mapped; refusing to report a short window as complete`, 'unmappable')
      if (batch.length === 0) { complete = true; break }
      let oldestUpdated = Number.POSITIVE_INFINITY
      for (const value of batch) {
        const pull = requireMergedPullRequestSinceEntry(value, page)
        const updated = typeof pull.updated_at === 'string' ? Date.parse(pull.updated_at) : Number.NaN
        if (!Number.isNaN(updated) && updated < oldestUpdated) oldestUpdated = updated
        if (typeof pull.merged_at !== 'string' || pull.merged_at === '') continue
        if (!(Date.parse(pull.merged_at) >= sinceMs)) continue
        pulls.push({
          number: pull.number,
          title: typeof pull.title === 'string' ? pull.title : '',
          url: typeof pull.html_url === 'string' ? pull.html_url : `https://github.com/${owner}/${name}/pull/${pull.number}`,
          labels: Array.isArray(pull.labels)
            ? pull.labels.flatMap((label) => (typeof label.name === 'string' ? [label.name] : []))
            : [],
          mergedAt: pull.merged_at,
          // The notes decide range membership by this sha, so a missing one is
          // an empty string rather than a guess at the pull request's head.
          mergeCommitSha: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : '',
        })
      }
      if (batch.length < 100) {
        complete = true
        break
      }
      // Every later page is older by `updated_at`, and a merged pull request is
      // updated no earlier than it merged, so this bounds the window exactly.
      if (oldestUpdated < sinceMs) {
        complete = true
        break
      }
    }
    return { pulls, complete }
  }

  async getRepoFile(owner: string, name: string, path: string, ref: string): Promise<string | null> {
    try {
      const file = await this.request<{ content?: string }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
      )
      return file.content === undefined ? null : Buffer.from(file.content, 'base64').toString('utf8')
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  async createAnnotatedTag(owner: string, name: string, input: { tag: string; message: string; target: string }): Promise<{ sha: string }> {
    const tag = await this.request<{ sha: string }>('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/tags`, {
      tag: input.tag,
      message: input.message,
      object: input.target,
      type: 'commit',
    })
    return { sha: tag.sha }
  }

  async createTagRef(owner: string, name: string, input: { ref: string; sha: string }): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
    try {
      await this.request('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/refs`, { ref: input.ref, sha: input.sha })
      return { ok: true }
    } catch (error) {
      if (error instanceof GithubError) return { ok: false, status: error.status, message: error.message }
      throw error
    }
  }

  // #546 slice 3: read the runs for the tag and the jobs of the chosen one, then
  // create a draft Release only. Both lists are bounded (three pages) because a
  // reconcile is a user-facing read, not a history crawl. The ref is a server-side
  // filter, so a busy repository cannot push the tag's run out of the window; a
  // run that still names another ref is dropped rather than offered as a
  // fallback, because no run at all is an honest `run_missing`.
  async listWorkflowRunsForRef(owner: string, name: string, ref: string): Promise<WorkflowRunInfo[]> {
    const runs: WorkflowRunInfo[] = []
    for (let page = 1; page <= 3; page += 1) {
      const list = await this.request<WorkflowRunListPayload>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs?branch=${encodeURIComponent(ref)}&per_page=100&page=${page}`,
      )
      if (!Array.isArray(list.workflow_runs)) throw new GithubError(500, `workflow run list page ${page} could not be mapped; refusing to read a short run list as none`, 'unmappable')
      const entries = list.workflow_runs
      for (const entry of entries) runs.push(mapWorkflowRun(requireWorkflowRunEntry(entry, page)))
      if (entries.length < 100) break
    }
    return runs.filter((run) => run.headSha === ref || run.headBranch === ref)
  }

  async getReleaseByTag(owner: string, name: string, tag: string): Promise<GithubReleaseInfo | null> {
    try {
      const release = await this.request<ReleasePayload>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/tags/${encodeURIComponent(tag)}`,
      )
      return mapRelease(release)
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null
      throw error
    }
  }

  // A draft is the only release this client creates: `draft` is fixed true here,
  // not a caller input, so a tracked run cannot publish a Release by accident.
  async createRelease(owner: string, name: string, input: GithubReleaseInput): Promise<GithubReleaseInfo> {
    const release = await this.request<ReleasePayload>(
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases`,
      {
        tag_name: input.tagName,
        target_commitish: input.targetCommitish,
        name: input.name,
        body: input.body,
        draft: true,
        prerelease: input.prerelease,
      },
    )
    return mapRelease(release)
  }

  async updateRelease(
    owner: string,
    name: string,
    releaseId: number,
    input: { body?: string; name?: string; prerelease?: boolean },
  ): Promise<GithubReleaseInfo> {
    const release = await this.request<ReleasePayload>(
      'PATCH',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/${releaseId}`,
      input,
    )
    return mapRelease(release)
  }
}

export async function repoPermissionWithToken(token: string, owner: string, name: string, apiBase?: string): Promise<RepoPermission> {
  const client = new GithubClient(token, apiBase)
  return permissionOf(await client.getRepo(owner, name))
}

export async function prepareRepo(
  token: string,
  owner: string,
  name: string,
  expectedLogin?: string,
  apiBase?: string,
): Promise<PreparedRepo> {
  const client = new GithubClient(token, apiBase)
  let viewer: ViewerInfo
  let upstream: RepoInfo
  try {
    viewer = await client.getViewer()
    if (expectedLogin !== undefined && viewer.login.toLowerCase() !== expectedLogin.toLowerCase()) {
      throw new Error(`这个 GitHub token 属于 @${viewer.login}，请使用当前登录用户 @${expectedLogin} 的 token`)
    }
    upstream = await client.getRepo(owner, name)
  } catch (error) {
    if (error instanceof GithubError) {
      if (error.status === 401) throw new Error('GitHub token 无效或已过期')
      if (error.status === 404) throw new Error('上游仓库不存在，或 token 没有该仓库的访问权限')
      if (error.status === 403) throw new Error('GitHub 拒绝了访问，请检查 token 权限或组织 SSO 授权')
    }
    log.warn('repo preparation failed', { error: String(error) })
    throw error
  }

  const permission = permissionOf(upstream)
  if (viewer.login.toLowerCase() === upstream.owner.toLowerCase()) {
    if (!canReview(permission)) throw new Error(`token 对自己的仓库 ${upstream.fullName} 没有写权限（需要 Contents: write + Pull requests: write）`)
    return {
      viewer,
      upstream,
      fork: upstream,
      isFork: false,
      forkCreated: false,
      permission,
      canReview: true,
      canCreateIssue: canCreateIssue(upstream, permission),
    }
  }

  let fork = await client.getRepoOrNull(viewer.login, upstream.name)
  let forkCreated = false
  if (fork === null) {
    try {
      await client.createFork(upstream.owner, upstream.name)
      fork = await client.waitForRepo(viewer.login, upstream.name)
      forkCreated = true
    } catch (error) {
      if (error instanceof GithubError) {
        if (error.status === 403) throw new Error('无法创建 fork：token 权限不足，或上游组织禁止 fork')
        if (error.status === 422) throw new Error('无法创建 fork：你的账号下已有同名仓库或组织策略冲突')
      }
      throw error
    }
  } else if (!fork.isFork || (fork.parent ?? '').toLowerCase() !== upstream.fullName.toLowerCase()) {
    throw new Error(`你的账号下已有 ${fork.fullName}，但它不是 ${upstream.fullName} 的 fork；请先处理同名仓库，或直接填写你自己的仓库`)
  }

  const forkPermission = permissionOf(fork)
  if (!canReview(forkPermission)) {
    throw new Error(`token 对 fork ${fork.fullName} 没有写权限（需要 Contents: write + Pull requests: write）`)
  }

  return {
    viewer,
    upstream,
    fork,
    isFork: true,
    forkCreated,
    permission,
    canReview: canReview(permission),
    canCreateIssue: canCreateIssue(upstream, permission),
  }
}

export async function validateRepoToken(token: string, owner: string, name: string, apiBase?: string): Promise<RepoInfo> {
  const prepared = await prepareRepo(token, owner, name, undefined, apiBase)
  return prepared.upstream
}

export async function prepareRepoWithInstallation(
  token: string,
  owner: string,
  name: string,
  installationLogin: string,
  apiBase?: string,
): Promise<PreparedRepo> {
  const client = new GithubClient(token, apiBase)
  const upstream = await client.getRepo(owner, name)
  const permission = permissionOf(upstream)
  if (!canReview(permission)) {
    throw new Error(`GitHub App 对 ${upstream.fullName} 没有写权限，请重新安装并授予 Contents / Pull requests / Issues 写权限`)
  }
  return {
    viewer: { login: installationLogin, id: 0 },
    upstream,
    fork: upstream,
    isFork: false,
    forkCreated: false,
    permission,
    canReview: canReview(permission),
    canCreateIssue: canCreateIssue(upstream, permission),
  }
}
