// The review gate's decision, in one place so the required check and the
// rollup-repair step judge a tip with the same code.
//
// `api` performs one authenticated request and returns the parsed JSON body; it
// throws on a non-2xx response. Everything else here is a decision over data.
//
// A verdict is only ever looked for *at the tip*, and the newest conclusion wins.
// Two consequences are by design, not defects:
//   - a PASS that arrives after a REQUEST_CHANGES at the same SHA still exits 1
//     until a new commit moves the tip or one run at that SHA is re-run
//     (scripts/gate-repair.mjs performs that re-run);
//   - the gate needs nothing from the pull request tree: the policy comes from
//     the base ref, the tier from the API and the verdicts from the API.
import { loadRules, tierForChanges } from './risk.mjs'
import { mechanicalDiffShape, mechanicalRelease } from './mechanical-release.mjs'
import { compareVersions, nextReleaseVersion } from './release-version.mjs'

export const REQUIRED_CONTEXT = 'review-gate'

// The verdict is a review object now, so its poster is `review.user.login` and
// no body line has to assert it. A verdict posted as an issue comment is the old
// shape: it stays valid only until this date, and this constant is the whole
// policy for it. It gates the comment path alone; the review path never expires.
export const COMMENT_VERDICT_FALLBACK_UNTIL = '2026-12-14T00:00:00.000Z'

export function commentVerdictFallbackOpen(now = Date.now()) {
  const until = Date.parse(COMMENT_VERDICT_FALLBACK_UNTIL)
  return Number.isFinite(now) && Number.isFinite(until) && now <= until
}

export function firstLine(body) {
  return String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? ''
}

export function parseConclusion(body) {
  const head = firstLine(body)
  const fixed = /^Verdict:\s+(PASS|INC|REQUEST_CHANGES)\s+at\s+([0-9a-f]{7,40})\b/i.exec(head)
  if (fixed !== null) return { verdict: fixed[1].toUpperCase(), sha: fixed[2] }
  const heading = /^##\s*Review\s*[—:-]\s*(PASS|FAIL|INC|REQUEST_CHANGES)\b/i.exec(head)
  if (heading !== null) {
    const sha = /\b([0-9a-f]{7,40})\b/i.exec(String(body ?? ''))?.[1]
    return sha === undefined ? null : { verdict: heading[1].toUpperCase(), sha }
  }
  return null
}

export function writtenBy(body) {
  const match = /^\s*Written-by:\s*(.+)$/im.exec(String(body ?? ''))
  return match?.[1]?.trim() ?? ''
}

export function postedBy(body) {
  const match = /^\s*Posted-by:\s*(.+)$/im.exec(String(body ?? ''))
  return match?.[1]?.trim() ?? ''
}

export function hasNotRun(body) {
  return /(^|\n)\s*Not run[^\n:]*[:：]/i.test(String(body ?? ''))
}

const COMMAND_FIRST = /^(?:npm|node|npx|docker|git|gh|curl|pnpm|yarn)\b/i
const RAN_LABEL = /^\s*Ran[^\n:]*[:：]\s*(.*)$/
const BLOCK_END = /^\s*(?:#{1,6}\s|Not run[^\n:]*[:：]|Findings\s*[:：])/i
const FENCE = /^\s*```/

// Position, not markup: a step counts only when its first token is a command
// word. Prose that mentions a CLI ("I did not run npm today") and an API call
// (`GET /repos/...`) do not count, while a bare `- npm ci`, a backticked
// command and a `$ <cmd>` line do.
// #1819: a step may carry env assignments ahead of the command
// (`TMPDIR=/tmp/x npx tsx --test …`). A leading `NAME=value` token and an
// `env` wrapper are position, not prose, so they are stripped before the
// COMMAND_FIRST test. Only a shell name is an assignment — `--flag=1` and
// `$(pwd)` stay in place — and the strip runs before the command test, so
// `- TMPDIR=/tmp/x review-gate` is still prose, not a command.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*/
// #1832: `env` takes three options that consume the next word (`-u/--unset
// NAME`, `-C/--chdir DIR`, `-S/--split-string STRING`), each of which may carry
// its argument in the same token (`-uFOO`, `--unset=FOO`). Deleting options
// without their argument left `FOO` as the first token, so a real
// `env -u FOO npm test` was refused. The wrapper is also re-examined after
// assignments now, because `FOO=1 env npm test` is the same run in reverse.
// `-S` is special: its argument is the argv `env` re-splits, so `-S "npm test"`
// is the run `npm test`; treating the argument as consumed would refuse it.
const ENV_WORD_OPTION = /^(?:-[uC]|--(?:unset|chdir))$/
const ENV_ATTACHED_OPTION = /^(?:-[uC].+|--(?:unset|chdir)=.+)$/
const ENV_SPLIT_OPTION = /^(?:-S.*|--split-string(?:=.*)?)$/
function stripQuotes(text) {
  return text.replace(/^(['"])([\s\S]*)\1$/, '$2')
}
function stripEnvOption(rest) {
  const token = /^\S+/.exec(rest)?.[0] ?? ''
  if (token === '') return ''
  const after = rest.slice(token.length).trim()
  if (ENV_SPLIT_OPTION.test(token)) {
    const inline = /^(?:-S|--split-string)=?(.+)$/.exec(token)?.[1] ?? ''
    return stripQuotes([inline, after].filter(Boolean).join(' '))
  }
  if (ENV_ATTACHED_OPTION.test(token)) return after
  if (!ENV_WORD_OPTION.test(token)) return after
  const value = /^\S+/.exec(after)?.[0]
  return value === undefined ? '' : after.slice(value.length).trim()
}

function stripAssignments(rest) {
  for (;;) {
    const match = ASSIGNMENT.exec(rest)
    if (match === null) return rest
    rest = rest.slice(match[0].length).trim()
  }
}

function stripEnvOptions(rest) {
  for (;;) {
    if (!rest.startsWith('-')) return rest
    // `--` ends the option list: the next word is the command name.
    if (/^--(?:\s|$)/.test(rest)) return rest.slice(2).trim()
    const token = /^\S+/.exec(rest)?.[0] ?? ''
    if (ENV_SPLIT_OPTION.test(token)) {
      // The split string is argv, not more options, so it is returned as-is.
      const inline = /^(?:-S|--split-string)=?(.+)$/.exec(token)?.[1] ?? ''
      return stripQuotes([inline, rest.slice(token.length).trim()].filter(Boolean).join(' '))
    }
    rest = stripEnvOption(rest)
  }
}

function stripEnvPrefix(text) {
  let rest = stripAssignments(text.trim())
  for (;;) {
    if (!/^env(?:\s|$)/.test(rest)) return rest
    rest = stripAssignments(stripEnvOptions(rest.slice(3).trim()))
  }
}

function ranCommand(text) {
  const first = stripEnvPrefix(
    String(text)
      .trim()
      .replace(/^[-*]\s+/, '')
      .replace(/^`+/, '')
      .replace(/^\$\s+/, '')
      .trim(),
  )
  return COMMAND_FIRST.test(first)
}

export function hasRan(body) {
  let inRan = false
  let fence = false
  let fenceChecked = false
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (!inRan) {
      const label = RAN_LABEL.exec(line)
      if (label === null) continue
      inRan = true
      if (ranCommand(label[1] ?? '')) return true
      continue
    }
    if (fence) {
      if (FENCE.test(line)) {
        fence = false
        continue
      }
      if (!fenceChecked && line.trim() !== '') {
        fenceChecked = true
        if (ranCommand(line)) return true
      }
      continue
    }
    if (FENCE.test(line)) {
      fence = true
      fenceChecked = false
      continue
    }
    if (BLOCK_END.test(line)) return false
    if (ranCommand(line)) return true
  }
  return false
}

// #862: the file list decides the tier and the commit list decides who authored
// the tip, so a fixed page cap makes a *prefix* of a large pull request decide
// both: 401 files could put the only T3 path past page 4, and a reviewer-authored
// commit past page 4 was invisible to the independence check (#144). The reader
// therefore keeps asking while a page comes back full, and `LIST_MAX_PAGES` is an
// absurdity guard that refuses — a cap that returns a prefix is the same bypass
// one size larger, so it is never the answer.
export const LIST_PER_PAGE = 100
export const LIST_MAX_PAGES = 40

export async function paginate(api, path, maxPages = LIST_MAX_PAGES) {
  const out = []
  for (let page = 1; page <= maxPages; page += 1) {
    const sep = path.includes('?') ? '&' : '?'
    const items = await api(`${path}${sep}per_page=${String(LIST_PER_PAGE)}&page=${String(page)}`)
    if (!Array.isArray(items)) throw new Error(`${path} returned no list on page ${String(page)}, so the list cannot be read`)
    out.push(...items)
    if (items.length < LIST_PER_PAGE) return out
  }
  throw new Error(`the list at ${path} was still full after ${String(maxPages)} pages of ${String(LIST_PER_PAGE)}; refusing to decide from a partial list`)
}

// #862: completeness is a property, not a page count. The pull request object
// reports how many files and commits it has, so the caller compares the list it
// read with that number and refuses when they differ — a list that ends early is
// not a smaller pull request. A missing count fails closed the same way: "did not
// say how many" is not evidence that the list was whole.
export function incompleteList(label, read, reported) {
  // `Number(null)` is 0, which would call an empty read complete, so a count is
  // used only when it is a number and never coerced (#862 Security read).
  const expected = typeof reported === 'number' ? reported : Number.NaN
  if (!Number.isSafeInteger(expected) || expected < 0) {
    return `the pull request does not report a ${label} count, so its ${label} list cannot be called complete`
  }
  if (read === expected) return ''
  if (read > expected) {
    return `the ${label} list returned ${String(read)} entries for a pull request that reports ${String(expected)}; refusing to decide from a list that does not add up`
  }
  return `the ${label} list is incomplete: read ${String(read)} of ${String(expected)}`
}

// #144: a tip is only independently reviewed when the reviewer identity did not
// author it. `#104` and `#112` merged on 2026-11-09 with a `HugoXK-bot` PASS over
// a tip whose commit was authored by `HugoXK-bot` while the pull request author
// read `HugoXK` — the old check compared the verdict to `pr.user.login` and never
// looked at the commits, so the reviewer signed work it had written.
//
// #1633: identity is the account GitHub linked (`author.login`), and, when no
// account is linked, a name the base policy already admits in `authors` (or
// `writers` on a base that predates the split) — the same binding
// `resolveTipAuthor` in `scripts/lib/approval-line.mjs` applies. The policy no
// longer carries a personal mailbox: an address is a field the pusher writes, so
// it cannot be the one thing that decides who authored a tip.
//
// Dropping that fallback must not relax #144, so it is replaced by a fail-closed
// answer rather than a skip: a commit that resolves to neither a login nor an
// admitted name is reported as unattributable and refused, because "nobody can
// say who wrote this" is not "not the reviewer". `commit.author.name` is read
// only as a seat already published in the policy; it can never match by itself.
export function reviewerAuthoredCommit(commits, policy) {
  const names = new Set(
    [policy?.requiredPass, ...(Array.isArray(policy?.reviewers) ? policy.reviewers : [])]
      .map((name) => String(name ?? '').trim().toLowerCase())
      .filter((name) => name !== ''),
  )
  const admitted = new Set(
    (Array.isArray(policy?.authors) ? policy.authors : Array.isArray(policy?.writers) ? policy.writers : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
      .map((entry) => String(entry ?? '').trim().toLowerCase())
      .filter((entry) => entry !== ''),
  )
  for (const commit of Array.isArray(commits) ? commits : []) {
    const sha = String(commit?.sha ?? '')
    const login = String(commit?.author?.login ?? '').trim().toLowerCase()
    if (login !== '') {
      if (names.has(login)) return { sha, identity: login }
      continue
    }
    const name = String(commit?.commit?.author?.name ?? '').trim().toLowerCase()
    if (name !== '' && names.has(name)) return { sha, identity: name }
    if (name !== '' && admitted.has(name)) continue
    return { sha, identity: '', unattributable: true }
  }
  return null
}


// #1581: a T3 seat is a **declared** `Reviewer:` attestation on a PASS review at
// the head, not a login. The Owner's ruling (2026-12-05, Chief's option 2) is that
// one admitted login may hold two declared seats, which is the reading the merge
// helper `check-verdict.sh` already applies: seats are deduplicated by the name a
// body declares, so two bodies declaring one seat are one seat. A PASS that
// declares no seat sits in its login's single implicit seat, so one login cannot
// multiply seats without declaring them. Admission is still by login — the
// policy's `seatLogins` (absent: `requiredPass` plus `reviewers`) names who may
// hold a seat at all — so a pull request cannot widen its own seat set.
//
// The count is the policy's, never a constant. A base that predates the key reads
// as **one** seat — the rule the gate already applied — because a count of two
// against a policy that has not armed it would refuse every computed T3 tip from
// the merge that introduced it. A policy whose count is not a positive integer is
// unreadable and refused rather than defaulted.
export function t3SeatCount(policy) {
  const raw = policy?.t3Seats
  if (raw === undefined || raw === null) return { count: 1, error: '' }
  const count = Number(raw)
  if (!Number.isInteger(count) || count < 1) {
    return { count: 0, error: `the review policy carries no usable t3Seats count (${JSON.stringify(raw)}), so a T3 tip has no seat rule to apply` }
  }
  return { count, error: '' }
}

export function admittedSeatLogins(policy) {
  // `seatLogins` names the logins that may hold a seat. Falling back to
  // `requiredPass` plus `reviewers` keeps a policy that predates the key readable
  // without widening it: the key decides admission, `t3Seats` decides how many
  // declared seats are required, and the two no longer have to be equal.
  const declared = Array.isArray(policy?.seatLogins) ? policy.seatLogins : null
  const names = declared !== null
    ? declared
    : [policy?.requiredPass, ...(Array.isArray(policy?.reviewers) ? policy.reviewers : [])]
  return [...new Set(names.map((name) => String(name ?? '').trim().toLowerCase()).filter((name) => name !== ''))]
}

// The seat a PASS body declares, lowercased; '' when it declares none. `Seat:`
// is deliberately not read — it is a position note, and reading it would let one
// body claim a second seat by relabelling itself.
export function declaredSeatName(body) {
  const match = /^Reviewer:[ \t]*(.+?)[ \t]*$/mu.exec(String(body ?? ''))
  return match === null ? '' : match[1].trim().toLowerCase()
}

export function passSeatNames(reviews, headSha, admitted, prAuthor = '') {
  const seats = new Set()
  const logins = new Set()
  const seen = new Set()
  const author = String(prAuthor ?? '').trim().toLowerCase()
  for (const review of Array.isArray(reviews) ? reviews : []) {
    const login = String(review?.user?.login ?? '').trim().toLowerCase()
    if (login !== '') seen.add(login)
    const parsed = parseConclusion(review?.body)
    if (parsed === null || parsed.verdict !== 'PASS') continue
    if (!String(headSha).startsWith(parsed.sha)) continue
    if (login === '') continue
    // The tip author's own PASS is not a seat: a second seat must be a second
    // reviewer, not the author agreeing with itself.
    if (login === author) continue
    if (!admitted.includes(login)) continue
    // The declared name is the seat; a body that declares none is that login's
    // single implicit seat. Two bodies declaring the same seat are one seat.
    seats.add(declaredSeatName(review?.body) || login)
    logins.add(login)
  }
  return { seats: [...seats], logins: [...logins], seen: [...seen] }
}

// The mechanical release follows the same cadence as the planner: the first
// release of an ISO week bumps the minor, later releases in that week bump the
// patch. The week comes from the last tag's commit time and the head commit's
// committer time (the branch the release routine pushed that night). Unreadable
// dates fall back to the minor, so the gate never exempts a patch it cannot
// explain.
async function expectedNextVersion(api, repo, ref, headSha) {
  try {
    const file = await api(`/repos/${repo}/contents/package.json?ref=${encodeURIComponent(ref)}`)
    const text = Buffer.from(String(file?.content ?? ''), 'base64').toString('utf8')
    const packageVersion = String(JSON.parse(text)?.version ?? '')
    const refs = await paginate(api, `/repos/${repo}/git/matching-refs/tags/v`)
    const tags = (Array.isArray(refs) ? refs : [])
      .map((entry) => String(entry?.ref ?? '').replace(/^refs\/tags\//, ''))
      .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
      .sort((left, right) => compareVersions(left.slice(1), right.slice(1)))
    const lastTag = tags.at(-1) ?? ''
    const lastTagCommittedAt = lastTag === ''
      ? ''
      : String((await api(`/repos/${repo}/commits/${encodeURIComponent(lastTag)}`))?.commit?.committer?.date ?? '')
    const head = await api(`/repos/${repo}/commits/${encodeURIComponent(headSha)}`)
    const releaseAt = String(head?.commit?.committer?.date ?? '')
    return nextReleaseVersion({ packageVersion, lastTagCommittedAt, releaseAt }).version
  } catch {
    return ''
  }
}

// `kind` tells a caller why the tip did not pass:
//   pass    - nothing to do
//   verdict - the newest conclusion at the tip does not allow a merge (the case
//             the repair step can repaint at the head SHA)
//   hold    - a maintainer parked the pull request; repainting cannot help
//   error   - the gate could not decide; nothing at the SHA may be re-run
// `now` exists so a test can stand past COMMENT_VERDICT_FALLBACK_UNTIL; the CLI
// never passes it and the date itself is never a parameter.

// #308: a thread's `line` is null once it is outdated — exactly the state #299's
// four CodeQL threads were in when their fix landed — so `originalLine` decides
// when `line` does not, and a location never prints a null or a guess.
function threadLocation(thread) {
  const path = typeof thread?.path === 'string' && thread.path !== '' ? thread.path : '(unknown file)'
  const line = Number.isInteger(thread?.line) ? thread.line : Number.isInteger(thread?.originalLine) ? thread.originalLine : null
  const where = line === null ? `${path} (no line)` : `${path}:${line}`
  return thread?.isOutdated === true ? `${where} (outdated)` : where
}

// Fail closed on every shape that is not a thread list: a missing reader, a
// rejecting query, a payload that is not a list. "Could not read" is never "no
// threads" — that is the assumption that let a green check sit on a tip the merge
// API refused.
async function readUnresolvedThreads(reader, repo, prNumber) {
  if (typeof reader !== 'function') {
    return { ok: false, kind: 'error', message: 'the review-thread reader is not configured, so the gate cannot tell whether the tip can merge' }
  }
  let nodes
  try {
    nodes = await reader(repo, prNumber)
  } catch (cause) {
    return {
      ok: false,
      kind: 'error',
      message: `cannot read the review threads, so the tip cannot be called ready: ${cause instanceof Error ? cause.message : String(cause)}`,
    }
  }
  if (!Array.isArray(nodes)) {
    return { ok: false, kind: 'error', message: 'the review-thread reader returned no thread list, so the tip cannot be called ready' }
  }
  return { ok: true, threads: nodes.filter((node) => node?.isResolved !== true) }
}

export async function evaluateGate({ api, threads, repo, policy, prNumber, tier: tierOverride, sha: shaOverride, now = Date.now() }) {
  const failed = (message, kind = 'verdict') => ({ ok: false, kind, message })
  const threw = (cause, prefix) => failed(`${prefix}${cause instanceof Error ? cause.message : String(cause)}`, 'error')

  let pr
  try {
    pr = await api(`/repos/${repo}/pulls/${prNumber}`)
  } catch (cause) {
    return threw(cause, '')
  }
  const headSha = String(shaOverride ?? pr.head?.sha ?? '')
  if (headSha === '') return failed('the pull request has no head SHA', 'error')

  const labels = (pr.labels ?? []).map((label) => label.name)
  if (labels.includes('hold')) return failed('the pull request carries the hold label', 'hold')

  // #308: the branch requires conversation resolution, so an unresolved review
  // thread blocks the merge whatever this check says. Reading it before the tier
  // short-circuit is deliberate: a T0 tip cannot merge over an open thread either.
  const threadState = await readUnresolvedThreads(threads, repo, prNumber)
  if (!threadState.ok) return failed(threadState.message, threadState.kind)
  if (threadState.threads.length > 0) {
    const count = threadState.threads.length
    const locations = threadState.threads.map(threadLocation).join(', ')
    return failed(`${count === 1 ? '1 unresolved review thread blocks' : `${count} unresolved review threads block`} the merge: ${locations}`)
  }

  let files
  try {
    files = await paginate(api, `/repos/${repo}/pulls/${prNumber}/files`)
  } catch (cause) {
    return threw(cause, '')
  }
  // #862: classify nothing from a list that cannot be shown to be the whole list.
  const filesIncomplete = incompleteList('changed-file', files.length, pr.changed_files)
  if (filesIncomplete !== '') return failed(filesIncomplete, 'error')
  // The mechanical daily release is the one identity-based exemption from the
  // PASS requirement, and it is honoured here for the same reason it is honoured
  // in risk-gate: otherwise the release PR's own review-gate fails forever on the
  // `package.json` basis and `decideDrive` could never enqueue it. The exemption is
  // earned, not declared: the identity must match *and* the diff must have the
  // shape the release routine writes, or the tier stays what the paths say (T3).
  // The exemption is only for the release this repository's routine writes: the
  // head branch must live in this repository (a fork can call itself release/vX.Y.Z
  // just as easily), and the version must be the next minor the planner computes
  // from the base's package.json, not one the author typed into a branch name.
  const headRepo = String(pr.head?.repo?.full_name ?? '')
  const sameRepo = headRepo !== '' && headRepo.toLowerCase() === String(repo).toLowerCase()
  const identity = sameRepo
    ? mechanicalRelease({ branch: pr.head?.ref, title: pr.title, files: files.map((file) => String(file.filename)) })
    : { mechanical: false, version: '', reason: `${headRepo === '' ? 'the head repository' : headRepo} is not ${repo}` }
  const nextVersion = identity.mechanical ? await expectedNextVersion(api, repo, String(pr.base?.sha ?? ''), headSha) : ''
  const versionMatches = identity.mechanical && nextVersion !== '' && identity.version === nextVersion
  const shape = versionMatches
    ? mechanicalDiffShape(files, identity.version)
    : {
        shaped: false,
        reason: identity.mechanical
          ? `the release version v${identity.version} is not the computed next ${nextVersion === '' ? 'of the base branch' : `v${nextVersion}`}`
          : identity.reason,
      }
  const declaredTier = String(tierOverride ?? tierForChanges(files.map((file) => ({ path: file.filename, patch: file.patch })), loadRules()).tier).toUpperCase()
  const tier = tierOverride === undefined && shape.shaped ? 'T0' : declaredTier
  if (!['T0', 'T1', 'T2', 'T3'].includes(tier)) return failed(`unknown tier ${tier}`, 'error')

  // #1425: this branch is the one legal `success` shape with no verdict
  // timestamp. Saying so here is what lets the repair planner tell "the caller
  // forgot the timestamp" from "this tier has no verdict to compare against".
  if (tier === 'T0' || tier === 'T1') return { ok: true, kind: 'pass', verdictRequired: false, message: `${tier} at ${headSha.slice(0, 12)} needs no PASS` }

  let comments
  let reviews
  try {
    comments = await paginate(api, `/repos/${repo}/issues/${prNumber}/comments`)
    reviews = await paginate(api, `/repos/${repo}/pulls/${prNumber}/reviews`)
  } catch (cause) {
    return threw(cause, '')
  }

  const candidates = []
  const trusted = ['OWNER', 'MEMBER', 'COLLABORATOR']
  for (const comment of comments) {
    if (!trusted.includes(comment.author_association)) continue
    const parsed = parseConclusion(comment.body)
    if (parsed === null) continue
    candidates.push({
      at: comment.created_at,
      source: 'comment',
      author: comment.user?.login ?? 'unknown',
      association: comment.author_association,
      body: comment.body,
      ...parsed,
    })
  }
  // A review object is a platform fact about who wrote the verdict, so its
  // presence — not its text — decides which identity rule applies below. Reviews
  // from accounts the API does not trust as maintainers do not count as one.
  const reviewObjects = reviews.filter((review) => trusted.includes(review.author_association))
  for (const review of reviewObjects) {
    const parsed = parseConclusion(review.body)
    if (parsed === null) continue
    candidates.push({
      at: review.submitted_at ?? review.created_at,
      source: 'review',
      author: review.user?.login ?? 'unknown',
      association: review.author_association,
      body: review.body,
      ...parsed,
    })
  }
  candidates.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const newest = candidates.at(-1)
  if (newest === undefined) return failed(`no conclusion at ${headSha}; a ${tier} tip needs a PASS`)
  if (!headSha.startsWith(newest.sha)) return failed(`newest conclusion is for ${newest.sha}, but the head is ${headSha}`)

  // Precedence. The review object is the evidence; a comment-shaped verdict is
  // the old shape and may only decide while this pull request has no review
  // object at all, and only before the fallback date. Both miss = fail closed.
  if (newest.source === 'comment') {
    if (reviewObjects.length > 0) {
      return failed('the newest conclusion is an issue comment, but this pull request has a review object; post the verdict as a review so its identity comes from the platform')
    }
    if (!commentVerdictFallbackOpen(now)) {
      return failed(`the comment-shaped verdict path closed on ${COMMENT_VERDICT_FALLBACK_UNTIL.slice(0, 10)}; post the verdict as a review`)
    }
  }

  const writer = writtenBy(newest.body)
  if (writer === '') return failed('the newest conclusion has no Written-by line')
  if (!policy.writers.map((name) => String(name).toLowerCase()).includes(writer.toLowerCase())) return failed(`writer "${writer}" is not in the review policy`)

  const requiredPass = String(policy.requiredPass ?? '').trim()
  if (newest.source === 'review') {
    // `Posted-by:` is not read here at all: the login on the review object is
    // the poster, and `Author:` is a declaration the gate never consults.
    if (requiredPass !== '' && newest.author.toLowerCase() !== requiredPass.toLowerCase()) {
      return failed(`the required PASS must come from a review by ${requiredPass}, not ${newest.author}`)
    }
  } else {
    // Legacy comment path: the poster can only be asserted by the body, so it is
    // checked against the comment's author and the required identity.
    const poster = postedBy(newest.body)
    if (poster === '') return failed('the newest conclusion has no Posted-by line')
    if (poster.toLowerCase() !== newest.author.toLowerCase()) return failed(`Posted-by "${poster}" does not match the poster "${newest.author}"`)
    if (requiredPass !== '' && newest.author.toLowerCase() !== requiredPass.toLowerCase()) return failed(`the required PASS must be posted by ${requiredPass}, not ${newest.author}`)
  }
  if (requiredPass !== '' && writer.toLowerCase() !== requiredPass.toLowerCase()) return failed(`the required PASS identity is ${requiredPass}, not ${writer}`)

  const author = String(pr.user?.login ?? '')
  const selfReview = (policy.selfReview ?? []).map((name) => String(name).toLowerCase())
  const signers = newest.source === 'review' ? [writer, newest.author] : [writer]
  if (author !== '' && signers.some((name) => name.toLowerCase() === author.toLowerCase()) && !selfReview.includes(writer.toLowerCase())) {
    return failed(`the pull request author "${author}" may not PASS its own tip`)
  }

  if (newest.verdict !== 'PASS') return failed(`newest conclusion is ${newest.verdict} at ${newest.sha}`)
  if (!hasRan(newest.body)) return failed('the PASS has no real Ran: command; it is not a conclusion')
  if (!hasNotRun(newest.body)) return failed('the PASS has no Not run: line; it is not a conclusion')

  // #1581: the tier above is read from the diff, so a `risk:` label cannot lower
  // it, and the count comes from the base policy's `t3Seats` — never a constant.
  // Every seat must be a distinct declared `Reviewer:` name on a PASS review at
  // this head from a login the policy admits, so one login can hold the two seats
  // the Owner ruled for T3 while a missing declaration cannot multiply them.
  if (tier === 'T3' && newest.source === 'review') {
    const required = t3SeatCount(policy)
    if (required.error !== '') return failed(required.error)
    const admitted = admittedSeatLogins(policy)
    const { seats, logins, seen } = passSeatNames(reviewObjects, headSha, admitted, author)
    if (seats.length < required.count) {
      const who = seats.length === 0 ? 'none' : seats.join(', ')
      const outside = seen.filter((login) => !logins.includes(login))
      const extra = outside.length === 0 ? '' : `; reviews at this head came from ${outside.join(', ')}, which the policy does not admit as seat holders`
      return failed(`T3 needs ${required.count} distinct declared reviewer seats with a PASS review at ${headSha.slice(0, 12)}, found ${seats.length}: ${who}${extra}`)
    }
  }

  // #144: the verdict's identity is checked above; this is the other half — who
  // authored the commits under it. Read every page: the helper requests 100 per
  // page, so a reviewer commit can sit past page 1. A failed read fails closed,
  // the same rule as the review-thread reader: "could not read" is never "no
  // reviewer commits".
  let tipCommits
  try {
    tipCommits = await paginate(api, `/repos/${repo}/pulls/${prNumber}/commits`)
  } catch (cause) {
    return threw(cause, 'cannot read the pull request commits, so the tip cannot be called independently reviewed: ')
  }
  // #862: a commit list that ended early can hide exactly the commit this check
  // exists to find, so an incomplete read is refused rather than searched.
  const commitsIncomplete = incompleteList('commit', tipCommits.length, pr.commits)
  if (commitsIncomplete !== '') return failed(`${commitsIncomplete}, so the tip cannot be called independently reviewed`, 'error')
  const authored = reviewerAuthoredCommit(tipCommits, policy)
  if (authored !== null) {
    const at = authored.sha === '' ? '' : ` (${authored.sha.slice(0, 12)})`
    // #1633: with the address fallback gone, an unlinked commit is only an
    // ordinary author when the policy admits its name. Anything else has no
    // identity, and letting it through would read "unknown" as "not the reviewer".
    if (authored.unattributable === true) {
      return failed(`the tip carries a commit${at} that cannot be attributed to an account: it has no linked login and no name the base policy admits, so a PASS cannot make it independently reviewed`)
    }
    return failed(`the tip carries a commit authored by reviewer identity ${authored.identity}${at}; a PASS cannot make that work independently reviewed`)
  }
  const where = newest.source === 'review' ? `a review by ${newest.author}` : `a comment by ${newest.author}`
  // #341: the repair planner compares a standing red's `completed_at` against
  // the newest verdict's own timestamp, and this is where that value already
  // lives. Returning it adds no request and keeps one resolution of "newest".
  return { ok: true, kind: 'pass', message: `${tier} PASS at ${headSha.slice(0, 12)} by ${writer} from ${where}`, verdictAt: newest.at }
}
