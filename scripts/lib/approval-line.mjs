// #1503: the repo-side net over the shared guard's concatenated greps.
//
// `teams/bin/auto-merge.sh:33-39` greps the pull request body plus every comment
// as one blob: `grep -F 'Owner approval' | grep -qF "$sha"` is satisfied by one
// comment that mentions the phrase and another that carries the head sha, which
// is how #1500 merged. This module reads each comment line by line and refuses
// anything that is not a single, current, unedited approval line by an identity
// the base policy trusts. The pull request body is never an approval corpus: it
// is written by whoever opened the pull request, so a body line cannot be a
// signature (#1555, amendment 2 of the shape-A decision).
//
// The matcher is pure: the workflow fetches the body, the comments and the tier
// and passes them in, so every refusal is testable without an API.

import { classify } from './risk.mjs'

/** Refusal codes. Each is a stable string a workflow log and a doc can name. */
export const APPROVAL_REFUSALS = {
  NO_LINE: 'no-line',
  PLACEHOLDER_LINE: 'placeholder-line',
  WRONG_SHA: 'wrong-sha',
  EDITED_COMMENT: 'edited-comment',
  PR_AUTHOR: 'pr-author',
  NOT_RELAY: 'not-relay',
  BAD_TIMESTAMP: 'bad-timestamp',
  INCOHERENT_INSTANT: 'incoherent-instant',
  SPLIT_ACROSS_COMMENTS: 'split-across-comments',
  API_ERROR: 'api-error',
  TRUNCATED_COMMENTS: 'truncated-comments',
  UNREADABLE_BODY: 'unreadable-body',
  UNREADABLE_POLICY: 'unreadable-policy',
  NO_PATCH: 'no-patch',
  IMPERSONATED: 'impersonated',
}

/** The tier that needs an approval line. Computed from the diff, never a label. */
export const APPROVAL_TIER = 'T3'

/**
 * The tier the CI gate itself would compute for this change: `classify()` and
 * `tierForChanges()` both apply the T3 diff patterns (#1701), so this reader and
 * the review gate cannot read a T3-by-pattern tip as T1/T2.
 *
 * The diff text is rebuilt from the `+`/`-` lines alone. Both readers ignore
 * context lines, so a line nobody changed cannot raise the tier. A file the API
 * returned without a patch (a binary, or a diff too large to inline) refuses:
 * nothing may be inferred from lines nobody read.
 */
export function classifyChangedFiles(files, rules) {
  const parts = []
  for (const file of files) {
    if (typeof file.patch !== 'string') {
      return {
        ok: false,
        code: APPROVAL_REFUSALS.NO_PATCH,
        reason: `the changed file ${String(file.path)} arrived without a patch, so its lines cannot be classified`,
      }
    }
    const changed = []
    for (const line of file.patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+') || line.startsWith('-')) changed.push(line)
    }
    parts.push(`diff --git a/${file.path} b/${file.path}`, ...changed)
  }
  const result = classify(files.map((file) => file.path), parts.join('\n'), rules)
  return { ok: true, tier: result.tier, basis: result.basis }
}

// #1761: the retrospective slot is captured because that variant is exempt from
// "not before the tip commit" — it is written after the fact — and from nothing
// else.
const LINE = /^\s*Owner approval( \(retrospective\))? ([0-9a-fA-F]{40}) — by (\S+) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z) (\S.*?)\s*$/
const PHRASE = /\bOwner approval\b/
const SHA = /\b[0-9a-fA-F]{40}\b/
const PLACEHOLDER = /[<>]|\bhex\b|\bUTC\b/
// The relay stamps the line by hand after reading the owner's sentence; the
// observed skew is one second, so a minute is measurement slack, not approval
// window (#1761's assumption, `#1758`).
const MAX_CLOCK_SKEW_MS = 60_000

// Refusals are ranked so a corpus with several bad lines reports the one that
// says the most about who wrote what. A valid line anywhere wins over all of them.
const PRECEDENCE = [
  'pr-author',
  'impersonated',
  'edited-comment',
  'not-relay',
  'incoherent-instant',
  'bad-timestamp',
  'wrong-sha',
  'placeholder-line',
  'split-across-comments',
  'no-line',
]

function rank(code) {
  const at = PRECEDENCE.indexOf(code)
  return at === -1 ? PRECEDENCE.length : at
}

function worst(codes) {
  return [...codes].sort((left, right) => rank(left) - rank(right))[0]
}

function sameLogin(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase()
}

function inRelay(relay, login) {
  return relay.some((entry) => sameLogin(entry, login))
}

// #1590: `Date.parse` is lenient about the day — `2026-02-31T00:00:00Z` parses
// to 2026-03-03, `2025-02-29` to 2025-03-01 and `T24:00:00Z` to the next day —
// so a stamp that names no moment used to read as one. The six components are
// what the line prints, so they are what decides: build the instant from them
// and accept only when reading it back reproduces the same six numbers.
function realInstant(stamp) {
  if (typeof stamp !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/.exec(stamp)
  if (match === null) return false
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  const built = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    built.getUTCFullYear() === year &&
    built.getUTCMonth() === month - 1 &&
    built.getUTCDate() === day &&
    built.getUTCHours() === hour &&
    built.getUTCMinutes() === minute &&
    built.getUTCSeconds() === second
  )
}

/**
 * Reads the relay identities from the base copy of `.github/agent/review-policy.json`.
 * `relay` is honoured when a later policy adds it; until then `writers` is the list
 * of accounts that may write a verdict or an approval.
 * @param {string | null | undefined} text
 * @returns {{ ok: true, relay: string[] } | { ok: false, code: string, reason: string }}
 */
export function relayIdentities(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, code: APPROVAL_REFUSALS.UNREADABLE_POLICY, reason: 'the base review policy is empty or unreadable' }
  }
  let policy
  try {
    policy = JSON.parse(text)
  } catch {
    return { ok: false, code: APPROVAL_REFUSALS.UNREADABLE_POLICY, reason: 'the base review policy is not JSON' }
  }
  const list = Array.isArray(policy.relay) ? policy.relay : policy.writers
  if (!Array.isArray(list) || list.length === 0 || !list.every((entry) => typeof entry === 'string')) {
    return { ok: false, code: APPROVAL_REFUSALS.UNREADABLE_POLICY, reason: 'the base review policy names no relay identities' }
  }
  return { ok: true, relay: list }
}

/**
 * Resolves the tip commit's author to an identity that can be compared with a
 * comment author (#1555 seat 2, blocker B1).
 *
 * Only GitHub's own resolution is trusted: `author.login` is the account the
 * service linked to the commit. When no account is linked, a name the base
 * policy already admits in `authors` (or `writers` on a pre-split base) is that
 * seat. An address is a field the pusher writes, so it is never an identity —
 * the policy no longer carries a reviewer mailbox (#1633). An unattributed tip
 * returns the empty string and can collide with no comment author.
 * @param {object} commit
 * @param {{ requiredPass?: string, authors?: unknown, writers?: unknown }} policy
 * @returns {string}
 */
export function resolveTipAuthor(commit, policy = {}) {
  const login = typeof commit?.author?.login === 'string' ? commit.author.login.trim() : ''
  if (login !== '') return login
  // A Dev tip commits under an unlinked address, so GitHub returns no login.
  // The admitted seats are the curated `authors` list from the base policy: a
  // name from that list is that seat, and a name outside it is refused. The
  // list is the same one that admits the pull request's author, so this adds no
  // identity the policy had not already published; a relay name that returned
  // is refused as `pr-author` by the matcher anyway.
  const name =
    typeof commit?.commit?.author?.name === 'string' ? commit.commit.author.name.trim() : ''
  const admitted = Array.isArray(policy?.authors)
    ? policy.authors
    : Array.isArray(policy?.writers)
      ? policy.writers
      : []
  const names = admitted
    .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
    .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
  if (name !== '' && names.includes(name)) return name
  return ''
}

/**
 * Whether an unattributed tip must stop the check. The refusal is a T3 rule:
 * below T3 the tier does not require a line, and the promise is that such a tip
 * passes without one (#1555 review B2).
 * @param {string} tier
 * @param {unknown} tipAuthor
 * @returns {boolean}
 */
export function refusesUnattributedTip(tier, tipAuthor) {
  return tier === APPROVAL_TIER && (typeof tipAuthor !== 'string' || tipAuthor.trim() === '')
}

function lines(text) {
  return typeof text === 'string' ? text.split('\n') : []
}

/**
 * @param {{
 *   headSha: string,
 *   tier: string,
 *   body: string | null,
 *   comments: Array<{ author: string, createdAt?: string, updatedAt?: string, body: string }>,
 *   relay: string[],
 *   tipAuthor: string,
 * }} input
 * @returns {{ ok: true, required: boolean, line: string | null, author?: string, where?: string }
 *   | { ok: false, code: string, reason: string }}
 */
export function matchApprovalLine(input) {
  const tier = typeof input.tier === 'string' ? input.tier : APPROVAL_TIER
  if (tier !== APPROVAL_TIER) {
    return { ok: true, required: false, line: null }
  }
  const comments = Array.isArray(input.comments) ? input.comments : []
  const relay = Array.isArray(input.relay) ? input.relay : []
  const head = typeof input.headSha === 'string' ? input.headSha.toLowerCase() : ''
  const tipAuthor = typeof input.tipAuthor === 'string' ? input.tipAuthor : ''
  // #1761: a sha is approved at a moment, and that moment can be checked
  // against the two instants the record already carries — the tip commit and
  // the comment that posts the line. Without the tip instant there is nothing
  // to compare, so the check refuses rather than skipping the comparison.
  const tipCommittedAt = Date.parse(typeof input.tipCommittedAt === 'string' ? input.tipCommittedAt : '')
  if (!Number.isFinite(tipCommittedAt)) {
    return {
      ok: false,
      code: APPROVAL_REFUSALS.INCOHERENT_INSTANT,
      reason: 'the tip commit carries no readable committer instant, so an approval line cannot be placed against it',
    }
  }

  // The approval corpus is the comments, and only the comments (#1555, amendment 2
  // of the shape-A decision): the body is written by whoever opened the pull
  // request, so it can never carry a signature. The body is not read for an
  // approval line and not read for the split-across check either — a perfect
  // grammar in the body yields `no-line` no matter who opened the pull request.
  const commentEntries = comments.map((entry, index) => ({
    body: typeof entry.body === 'string' ? entry.body : '',
    author: entry.author,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    where: `comment ${String(index + 1)}`,
  }))

  const refusals = new Set()
  let phraseElsewhere = false
  let shaElsewhere = false
  // The specific incoherence (which instant is on the wrong side of which)
  // rides beside the stable code; the code table names the class.
  let incoherentReason = null

  for (const entry of commentEntries) {
    for (const line of lines(entry.body)) {
      if (!PHRASE.test(line)) {
        if (SHA.test(line)) shaElsewhere = true
        continue
      }
      phraseElsewhere = true
      const match = LINE.exec(line)
      if (match === null) {
        // A marker only means "placeholder" when the line does not read as an
        // approval at all: the reason clause is free text, so `UTC`, an
        // angle-bracketed tag or the word `hex` after the instant is prose, not a
        // template (#1675). A line that satisfies LINE is judged on its slots.
        if (PLACEHOLDER.test(line)) refusals.add(APPROVAL_REFUSALS.PLACEHOLDER_LINE)
        // The phrase and the sha on one line but not the rest of the grammar: an
        // approval that cannot be read is a timeline problem, not an absent one.
        else if (SHA.test(line)) refusals.add(APPROVAL_REFUSALS.BAD_TIMESTAMP)
        else shaElsewhere = true
        continue
      }
      const [, retrospective, sha, who, stamp] = match
      if (!realInstant(stamp)) {
        refusals.add(APPROVAL_REFUSALS.BAD_TIMESTAMP)
        continue
      }
      if (sha.toLowerCase() !== head) {
        refusals.add(APPROVAL_REFUSALS.WRONG_SHA)
        continue
      }
      // The account that wrote the words must be the identity the line names: a
      // login in the text is a declaration, and the comment's own account is the
      // signature. A line naming someone else is an impersonation, whatever the
      // relay list says.
      if (!sameLogin(entry.author, who)) {
        refusals.add(APPROVAL_REFUSALS.IMPERSONATED)
        if (sameLogin(who, tipAuthor)) refusals.add(APPROVAL_REFUSALS.PR_AUTHOR)
        continue
      }
      // The tip's author is the identity the policy binds the approval to, not
      // the pull request opener: a Dev can open the pull request and still be the
      // author of the tip, so `tipAuthor` alone decides self-approval.
      if (sameLogin(who, tipAuthor)) {
        refusals.add(APPROVAL_REFUSALS.PR_AUTHOR)
        continue
      }
      if (!inRelay(relay, who)) {
        refusals.add(APPROVAL_REFUSALS.NOT_RELAY)
        continue
      }
      if (entry.updatedAt !== entry.createdAt) {
        refusals.add(APPROVAL_REFUSALS.EDITED_COMMENT)
        continue
      }
      // #1761: the line's instant has to be a moment this comment could name.
      // A sha cannot be approved before it exists (unless the line is the
      // retrospective variant, which is written after the fact), and a comment
      // cannot have carried, when it was posted, an instant still in its future.
      const approvalAt = Date.parse(stamp)
      const commentAt = Date.parse(typeof entry.createdAt === 'string' ? entry.createdAt : '')
      if (!Number.isFinite(commentAt)) {
        refusals.add(APPROVAL_REFUSALS.INCOHERENT_INSTANT)
        incoherentReason ??= `the comment carrying the line (${entry.where}) has no readable createdAt, so the line's instant cannot be checked`
        continue
      }
      if (retrospective === undefined && approvalAt < tipCommittedAt) {
        refusals.add(APPROVAL_REFUSALS.INCOHERENT_INSTANT)
        incoherentReason ??= `the approval instant ${stamp} is earlier than the tip commit ${new Date(tipCommittedAt).toISOString()}, so it cannot approve that commit`
        continue
      }
      if (approvalAt > commentAt + MAX_CLOCK_SKEW_MS) {
        refusals.add(APPROVAL_REFUSALS.INCOHERENT_INSTANT)
        incoherentReason ??= `the approval instant ${stamp} is later than the comment that carries it (${String(entry.createdAt)}), so it was not true when posted`
        continue
      }
      return { ok: true, required: true, line, author: who, where: entry.where }
    }
  }

  if (phraseElsewhere && shaElsewhere) refusals.add(APPROVAL_REFUSALS.SPLIT_ACROSS_COMMENTS)
  if (refusals.size === 0) {
    return {
      ok: false,
      code: APPROVAL_REFUSALS.NO_LINE,
      reason: `no comment reads "Owner approval <sha> — by <identity> <instant> <reason>" at ${head.slice(0, 8)}`,
    }
  }
  const code = worst([...refusals])
  if (code === APPROVAL_REFUSALS.INCOHERENT_INSTANT && incoherentReason !== null) {
    return { ok: false, code, reason: incoherentReason }
  }
  return { ok: false, code, reason: reasonFor(code, head) }
}

function reasonFor(code, head) {
  switch (code) {
    case APPROVAL_REFUSALS.PLACEHOLDER_LINE:
      return 'the only line that mentions an approval is a quoted template or a placeholder'
    case APPROVAL_REFUSALS.WRONG_SHA:
      return `an approval line names a different sha than the head ${head.slice(0, 8)}`
    case APPROVAL_REFUSALS.EDITED_COMMENT:
      return 'the approving comment was edited after it was posted'
    case APPROVAL_REFUSALS.IMPERSONATED:
      return 'the approval line names an identity other than the account that wrote the comment carrying it'
    case APPROVAL_REFUSALS.PR_AUTHOR:
      return 'the approving comment was written by the tip commit author'
    case APPROVAL_REFUSALS.NOT_RELAY:
      return 'the approving identity is not in the base policy relay list'
    case APPROVAL_REFUSALS.BAD_TIMESTAMP:
      return 'the approval line carries no timestamp that parses to a real instant'
    case APPROVAL_REFUSALS.INCOHERENT_INSTANT:
      return 'the approval instant cannot be a moment this comment names: it is earlier than the tip commit or later than the comment'
    case APPROVAL_REFUSALS.SPLIT_ACROSS_COMMENTS:
      return 'the phrase and the head sha are in different places: the old concatenated greps are not an approval'
    default:
      return 'no approval line at this tip'
  }
}

/**
 * Reads one pull request through a client and judges it. Every failure of the
 * client — a rejected call, a short page, a missing body — is a refusal: a check
 * that cannot see the evidence must not pass the tip.
 * @param {{
 *   client: { readPull: () => Promise<{ body: string | null, headSha: string }>, listComments: () => Promise<{ items: Array<object>, truncated: boolean }> },
 *   owner: string,
 *   repo: string,
 *   number: number,
 *   headSha: string,
 *   tier: string,
 *   relay: string[],
 *   tipAuthor: string,
 *   tipCommittedAt: string,
 * }} options
 */
export async function evaluateApprovalFromClient(options) {
  if (typeof options.tier === 'string' && options.tier !== APPROVAL_TIER) {
    return { ok: true, required: false, line: null }
  }
  let pull
  try {
    pull = await options.client.readPull()
  } catch {
    return {
      ok: false,
      code: APPROVAL_REFUSALS.API_ERROR,
      reason: `could not read ${options.owner}/${options.repo}#${String(options.number)} through the API`,
    }
  }
  if (pull === null || typeof pull !== 'object') {
    return { ok: false, code: APPROVAL_REFUSALS.UNREADABLE_BODY, reason: 'the pull request could not be read' }
  }
  let page
  try {
    page = await options.client.listComments()
  } catch {
    return {
      ok: false,
      code: APPROVAL_REFUSALS.API_ERROR,
      reason: `could not read the comments of ${options.owner}/${options.repo}#${String(options.number)}`,
    }
  }
  if (page === null || typeof page !== 'object' || !Array.isArray(page.items)) {
    return { ok: false, code: APPROVAL_REFUSALS.TRUNCATED_COMMENTS, reason: 'the comment list could not be read in full' }
  }
  if (page.truncated === true) {
    return {
      ok: false,
      code: APPROVAL_REFUSALS.TRUNCATED_COMMENTS,
      reason: `the comment list is truncated: ${String(page.items.length)} read, more exist`,
    }
  }
  return matchApprovalLine({
    headSha: typeof pull.headSha === 'string' ? pull.headSha : options.headSha,
    tier: options.tier,
    body: pull.body,
    comments: page.items,
    relay: options.relay,
    tipAuthor: options.tipAuthor,
    tipCommittedAt: options.tipCommittedAt,
  })
}
