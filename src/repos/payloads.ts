// GitHub REST payload shapes and their mapping onto the client's return types.
// Kept apart from the transport so an endpoint's mapping can be read on its own.
import { sha256Hex } from '../lib/secrets.js'
import { GithubError } from './githubError.js'
import type { GithubReleaseInfo, PullRequestInfo, RepoInfo, WorkflowRunInfo } from './github.js'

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
  // #1879: over 1 MiB the contents API answers `encoding:"none"` with an empty
  // `content`. That is "this read got no bytes", not an empty file.
  const size = Number(raw.size ?? 0)
  if (raw.encoding !== 'base64' && Number.isFinite(size) && size > 0) {
    throw new GithubError(500, `${path} is ${String(size)} bytes; the contents API returned no base64 content`, 'unmappable')
  }
  return Buffer.from(raw.content, 'base64').toString('utf8')
}

// #1881: the transport type does not validate the runtime shape, and this body
// is dereferenced field by field by callers that treat a `GithubError` as a
// refusal and a `TypeError` as a crash. A body missing `head`/`base`, a string
// field, or the required `draft`/`merged` booleans is a failed read here; a
// missing `draft` is refused rather than guessed `false`.
export function mapPullRequestPayload(value: unknown, owner: string, name: string, number: number): PullRequestInfo {
  const raw = plainRecord(value)
  const head = raw === null ? null : plainRecord(raw.head)
  const base = raw === null ? null : plainRecord(raw.base)
  const user = raw === null ? null : plainRecord(raw.user)
  const prNumber = raw?.number
  const htmlUrl = raw?.html_url
  const title = raw?.title
  const state = raw?.state
  const headRef = head?.ref
  const headSha = head?.sha
  const baseRef = base?.ref
  const mergeable = raw?.mergeable
  const draft = raw?.draft
  const merged = raw?.merged
  if (
    raw === null
    || typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0
    || typeof htmlUrl !== 'string' || typeof title !== 'string' || typeof state !== 'string'
    || !nonEmptyString(headRef) || !nonEmptyString(headSha) || !nonEmptyString(baseRef)
    || !(mergeable === null || typeof mergeable === 'boolean')
    || typeof draft !== 'boolean' || typeof merged !== 'boolean'
  ) {
    throw new GithubError(500, `pull request ${owner}/${name}#${String(number)} could not be mapped; refusing to answer from a short read`, 'unmappable')
  }
  const login = user?.login
  const mergeCommitSha = raw.merge_commit_sha
  const changedFiles = raw.changed_files
  return {
    number: prNumber,
    url: htmlUrl,
    title,
    state,
    head: headRef,
    base: baseRef,
    headSha,
    ...(typeof login === 'string' ? { author: login } : {}),
    mergeable: mergeable as boolean | null,
    mergeableState: typeof raw.mergeable_state === 'string' ? raw.mergeable_state : '',
    draft: draft as boolean,
    merged: merged as boolean,
    ...(typeof mergeCommitSha === 'string' ? { mergeCommitSha } : {}),
    changedFiles: Number(changedFiles ?? 0),
    body: typeof raw.body === 'string' ? raw.body : '',
  }
}

// #1882: GitHub's compare status is one of four values, so `unknown` was the
// client's word for "this body did not map"; `ahead_by` is always present on a
// real answer. Anything else is a failed read, and `temporalDelta`'s catch
// turns the throw into `complete: false`.
export function mapComparePayload(value: unknown, base: string, head: string): { status: string; aheadBy: number } {
  const raw = plainRecord(value)
  const status = raw?.status
  const aheadBy = raw?.ahead_by
  if (
    (status !== 'ahead' && status !== 'behind' && status !== 'diverged' && status !== 'identical')
    || typeof aheadBy !== 'number' || !Number.isInteger(aheadBy) || aheadBy < 0
  ) {
    throw new GithubError(500, `compare ${base}...${head} could not be mapped; refusing to answer from a short read`, 'unmappable')
  }
  return { status, aheadBy }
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

// #2052: a contents read answers with a file, a directory listing or a 404.
// Anything else is a refusal; reading an unreadable body as an empty file hides
// a missing rule or source from the caller.
const BASE64_BODY = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

export function mapContentAtRef(
  data: unknown,
  path: string,
  ref: string,
): { type: string; sha: string; size: number; content: string } | null {
  if (Array.isArray(data)) return null
  if (data === null || typeof data !== 'object' || typeof (data as { type?: unknown }).type !== 'string') {
    throw new GithubError(500, `file ${path} at ${ref} could not be read; refusing to read an unmappable body as a missing file`, 'unmappable')
  }
  const record = data as { type: string; sha?: unknown; size?: unknown; content?: unknown; encoding?: unknown }
  if (record.type !== 'file') {
    return { type: record.type, sha: typeof record.sha === 'string' ? record.sha : '', size: Number(record.size ?? 0), content: '' }
  }
  const unreadable = (): GithubError => new GithubError(500, `file ${path} at ${ref} could not be mapped; refusing to read an unreadable file body as an empty file`, 'unmappable')
  const rawContent = record.content
  if (typeof rawContent !== 'string') throw unreadable()
  const rawSha = record.sha
  if (rawSha !== undefined && (typeof rawSha !== 'string' || rawSha === '')) throw unreadable()
  const rawSize = record.size
  if (rawSize !== undefined && (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0)) throw unreadable()
  const encoding = record.encoding
  if (encoding !== undefined && encoding !== 'base64') {
    // #1879: a big file's `encoding:"none"` is a failed read, not empty content;
    // a real zero-byte file still maps to empty content below.
    if ((rawSize ?? 0) > 0) throw new GithubError(500, `${path} is ${String(rawSize)} bytes; the contents API returned no base64 content`, 'unmappable')
    if (rawContent !== '') throw unreadable()
  }
  const invalidUtf8 = (): GithubError => new GithubError(500, `file ${path} at ${ref} could not be mapped; refusing to read an invalid UTF-8 file body`, 'unmappable')
  let content: string
  let bodyBytes: number
  if (encoding === 'base64') {
    // #2110: Node's base64 decoder silently drops non-alphabet characters and
    // accepts short input, so validate first. GitHub wraps base64 at 60 columns;
    // the line breaks are transport formatting, not payload.
    const compact = rawContent.replace(/[\r\n]/g, '')
    if (!BASE64_BODY.test(compact)) throw unreadable()
    const decoded = Buffer.from(compact, 'base64')
    try {
      // #2113: a strict UTF-8 decode refuses replacement text as rule content.
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decoded)
    } catch {
      throw invalidUtf8()
    }
    bodyBytes = decoded.length
  } else {
    if (hasLoneSurrogate(rawContent)) throw invalidUtf8()
    content = rawContent
    bodyBytes = Buffer.byteLength(rawContent, 'utf8')
  }
  // #2112: a declared size must describe the mapped body; a small claim must
  // not bypass the rule/skill size ceiling.
  if (rawSize !== undefined && rawSize !== bodyBytes) {
    throw new GithubError(500, `file ${path} at ${ref} could not be mapped; refusing a file whose size does not match its body`, 'unmappable')
  }
  return {
    type: 'file',
    sha: rawSha === undefined ? sha256Hex(content) : rawSha,
    size: rawSize === undefined ? bodyBytes : rawSize,
    content,
  }
}

// #1887 and #2060: "protected with nothing required" is a legal answer, and an
// unreadable sub-gate must not silently become "no approvals" or "no checks".
export function mapBranchProtection(
  result: unknown,
  branch: string,
): { protected: true; requiredChecks: string[]; requiredApprovals: number } {
  const unmappable = new GithubError(500, `branch protection for ${branch} could not be mapped; refusing to read it as no required checks`, 'unmappable')
  if (typeof result !== 'object' || result === null || Array.isArray(result)) throw unmappable
  const record = result as Record<string, unknown>
  const known = ['required_status_checks', 'required_pull_request_reviews', 'enforce_admins', 'restrictions', 'required_linear_history']
  if (!known.some((key) => key in record)) throw unmappable
  const statusChecks = record.required_status_checks
  let requiredChecks: string[] = []
  if (statusChecks !== undefined && statusChecks !== null) {
    if (typeof statusChecks !== 'object' || Array.isArray(statusChecks)) throw unmappable
    const subfields = statusChecks as { contexts?: unknown; checks?: unknown }
    const contexts = subfields.contexts
    if (!Array.isArray(contexts) || !contexts.every((context) => typeof context === 'string' && context !== '')) throw unmappable
    // #2114: a checks list that disagrees with contexts could read as "no
    // required checks" and skip the merge gate; validate it without mapping it.
    const checks = subfields.checks
    if (checks !== undefined && checks !== null) {
      if (!Array.isArray(checks)) throw unmappable
      for (const check of checks) {
        const entry = plainRecord(check)
        if (entry === null || typeof entry.context !== 'string' || entry.context === '') throw unmappable
        if (!contexts.includes(entry.context)) throw unmappable
      }
    }
    requiredChecks = contexts
  }
  const reviews = record.required_pull_request_reviews
  let requiredApprovals = 0
  if (reviews !== undefined && reviews !== null) {
    if (typeof reviews !== 'object' || Array.isArray(reviews)) throw unmappable
    const count = (reviews as { required_approving_review_count?: unknown }).required_approving_review_count
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) throw unmappable
    requiredApprovals = count
  }
  return { protected: true, requiredChecks, requiredApprovals }
}

// #2053: a compare range is only as complete as its commit list. Refuse a
// malformed entry rather than dropping it and reporting a shorter range.
export function mapCompareReleaseRange(
  result: unknown,
  owner: string,
  name: string,
  base: string,
  head: string,
): { status: string; aheadBy: number; totalCommits: number; commits: Array<{ sha: string; title: string; url: string }> } {
  const unreadable = (): GithubError => new GithubError(500, `compare ${base}...${head} could not be mapped; refusing to describe a release from an unreadable range`, 'unmappable')
  if (typeof result !== 'object' || result === null || Array.isArray(result)) throw unreadable()
  const record = result as { status?: string; ahead_by?: number; total_commits?: unknown; commits?: unknown }
  const totalCommits = record.total_commits
  // #2111: an impossible total would make `totalCommits <= commits.length`
  // claim a partial range was read whole.
  if (!Array.isArray(record.commits) || typeof totalCommits !== 'number' || !Number.isSafeInteger(totalCommits) || totalCommits < 0) throw unreadable()
  if (record.commits.length > totalCommits) throw unreadable()
  const unreadableEntry = (): GithubError => new GithubError(500, `compare ${base}...${head} could not be mapped; refusing to describe a release from an unreadable commit list`, 'unmappable')
  const commits: Array<{ sha: string; title: string; url: string }> = []
  for (const entry of record.commits) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw unreadableEntry()
    const commitRecord = entry as { sha?: unknown; html_url?: unknown; commit?: unknown }
    const sha = commitRecord.sha
    if (typeof sha !== 'string' || sha === '') throw unreadableEntry()
    let title = ''
    const commit = commitRecord.commit
    if (commit !== undefined && commit !== null) {
      if (typeof commit !== 'object' || Array.isArray(commit)) throw unreadableEntry()
      const message = (commit as { message?: unknown }).message
      if (message !== undefined) {
        if (typeof message !== 'string') throw unreadableEntry()
        title = message.split('\n')[0]?.trim() ?? ''
      }
    }
    commits.push({
      sha,
      title,
      url: typeof commitRecord.html_url === 'string' ? commitRecord.html_url : `https://github.com/${owner}/${name}/commit/${sha}`,
    })
  }
  return {
    status: record.status ?? 'unknown',
    aheadBy: record.ahead_by ?? 0,
    totalCommits,
    commits,
  }
}

// #2051: only a 404 means the commit is gone. A malformed commit 2xx is a
// refusal, not a missing commit.
export function mapCommitMeta(data: unknown, ref: string): { sha: string; committedAt: string } {
  const unreadable = (): GithubError => new GithubError(500, `commit ${ref} could not be mapped; refusing to read an unreadable commit as missing`, 'unmappable')
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw unreadable()
  const record = data as { sha?: unknown; commit?: unknown }
  const sha = record.sha
  const commit = record.commit
  if (
    typeof sha !== 'string'
    || sha === ''
    || commit === null
    || commit === undefined
    || typeof commit !== 'object'
    || Array.isArray(commit)
  ) throw unreadable()
  const committedAt = (commit as { committer?: { date?: unknown } | null }).committer?.date
  if (typeof committedAt !== 'string' || committedAt === '' || !Number.isFinite(Date.parse(committedAt))) throw unreadable()
  return { sha, committedAt }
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
