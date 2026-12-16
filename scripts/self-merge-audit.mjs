#!/usr/bin/env node
// #1820: book every merged pull request whose merge was signed by the same
// credential that approved it, or by the one that minted its fence.
//   GITHUB_TOKEN=... node scripts/self-merge-audit.mjs --since <ISO> [--until <ISO>] [--repo owner/name] [--base main]
//
// #1815 is the incident: merge, APPROVED review `6281752787` and head fence all
// booked to `HugoXK-bot`, so the credential that owed the second pair of eyes
// supplied them. Facts are credential-level only, and `merged_by` exists only
// after the merge, so this audits, it cannot gate. No APPROVED review or no
// successful fence at the head makes a merge `unattributable`, never clean, and
// any signature match flags it. Exit 1 on a finding, 2 on a bad invocation.
//
// #1844: the fence also has to come from an admitted credential. The base copy
// of `.github/agent/review-policy.json` names them (`relay`, falling back to
// `writers`); a fence minted by a login outside that list authorised nothing
// this audit can attribute, and a policy that names nobody refuses instead of
// admitting everyone.
import { apiClient, arg } from './lib/gate-env.mjs'
import { relayIdentities } from './lib/approval-line.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const FENCE = 'chief-merge-authorization'
const MAX_PAGES = 10
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const api = apiClient({ token: TOKEN, base: API, userAgent: 'fledge-self-merge-audit' })

function fail(message) {
  console.error(`self-merge-audit: ${message}`)
  process.exit(2)
}

function instant(value, name) {
  if (typeof value !== 'string' || !INSTANT.test(value)) fail(`--${name} must be an ISO-8601 UTC instant, e.g. 2026-12-10T14:00:00Z`)
  return Date.parse(value)
}

const repo = arg(process.argv, '--repo', process.env.GITHUB_REPOSITORY ?? '')
if (TOKEN === '') fail('GITHUB_TOKEN is empty, and the audit reads the API with it')
if (!/^[^/]+\/[^/]+$/.test(repo)) fail('--repo must be owner/name')
const sinceArg = arg(process.argv, '--since')
const since = instant(sinceArg, 'since')
const untilArg = arg(process.argv, '--until')
const until = untilArg === undefined ? Date.now() : instant(untilArg, 'until')
// An empty or inverted window is a typo, not a scan: refuse before the first
// request and echo both instants so the wrong one is visible.
if (since >= until) fail(`--since ${sinceArg} is not earlier than --until ${untilArg ?? new Date(until).toISOString()}`)
// #1892: GitHub sets GITHUB_BASE_REF to an empty string on push events, so the
// env default is only a default when it names a branch; an explicit blank
// --base still fails the check below.
const base = arg(process.argv, '--base', process.env.GITHUB_BASE_REF?.trim() || 'main')
if (base.trim() === '') fail('--base must name the base branch the review policy is read from')

// #1844: the admitted minters come from the base copy of the policy, once per
// run and before the walk: a pull request cannot widen the list from its own
// tree, and a policy that names nobody is a refusal, not an admission.
async function admittedMinters() {
  const file = await api(`/repos/${repo}/contents/.github/agent/review-policy.json?ref=${encodeURIComponent(base)}`)
  if (file?.encoding !== 'base64' || typeof file?.content !== 'string') {
    return fail(`the review policy at ${base} is not a base64 file object, so the admitted minters cannot be read`)
  }
  const relay = relayIdentities(Buffer.from(file.content, 'base64').toString('utf8'))
  if (!relay.ok) fail(`${relay.reason} at ${base}, so the audit cannot tell an admitted mint from a foreign one`)
  return relay.relay
}

// `updated_at` never precedes `merged_at`, so a page whose updates all fall
// before the window has nothing older left to offer and the walk can stop.
async function mergedPulls() {
  const found = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await api(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)
    for (const pull of batch) {
      const merged = pull.merged_at == null ? Number.NaN : Date.parse(pull.merged_at)
      if (merged >= since && merged < until) found.push(pull)
    }
    if (batch.length < 100 || batch.every((pull) => Date.parse(pull.updated_at ?? '') < since)) return found
  }
  // #862: a full last page means the walk stopped on its guard, so the totals
  // would describe a prefix. Refuse instead of printing a number over it.
  return fail(`the walk reached MAX_PAGES (${String(MAX_PAGES)}) with a full page, so the totals would describe a prefix; narrow the window with --since/--until`)
}

// #1905: list reviews and list commit statuses are paginated endpoints, and a
// single `per_page=100` read silently dropped any later page: a superseding
// review at the merged head or a fence minted beyond page 1 never reached the
// verdict. Walk pages until a short one; a full last allowed page is the same
// prefix failure as `mergedPulls` (#862), so refuse rather than judge a prefix.
async function listAll(path) {
  const found = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await api(`${path}?per_page=100&page=${page}`)
    if (!Array.isArray(batch)) fail(`${path} returned no list, so the merge cannot be judged (unattributable)`)
    found.push(...batch)
    if (batch.length < 100) return found
    if (page === MAX_PAGES) {
      return fail(`listing ${path} reached MAX_PAGES (${String(MAX_PAGES)}) with a full page, so the merge cannot be judged (unattributable); narrow the audit instead of judging a prefix`)
    }
  }
  return found
}

// The latest object wins: a required check is judged on the newest status per
// context, so the newest fence authorised the merge. Older fences are printed
// as `multi-fence` evidence, never judged: a rule firing on any fence by the
// merger would flag exactly the trusted heads, whose press mints its own fence.
function latest(list, field) {
  return list.reduce((best, item) => (best === undefined || Date.parse(item[field] ?? '') > Date.parse(best[field] ?? '') ? item : best), undefined)
}

function fenceNote(tag, rows) {
  if (rows.length < 2) return undefined
  const said = (row) => (/verdict\s+\d+/i.test(row.description ?? '') ? 'names-verdict' : 'generic')
  return `${tag} multi-fence: ${rows.map((row) => `${String(row.id)} ${row.creator?.login ?? '?'} ${String(row.created_at)} ${said(row)}`).join('; ')}`
}

async function audit(pull, admitted) {
  const head = pull.head?.sha ?? ''
  // The list endpoint omits `merged_by`, so the actor is read from the pull itself.
  const mergedBy = pull.merged_by?.login ?? (await api(`/repos/${repo}/pulls/${String(pull.number)}`)).merged_by?.login ?? ''
  const tag = `${repo}#${String(pull.number)} ${head.slice(0, 8)}`
  const reviews = await listAll(`/repos/${repo}/pulls/${String(pull.number)}/reviews`)
  // The newest review at the merged head decides authorisation, the same way
  // review-gate reads it. Filtering to APPROVED first hides the merge that most
  // needs booking: an approval a later CHANGES_REQUESTED superseded authorised
  // nothing, and the run would print no line at all (#1831 review 6310066793).
  const atHead = reviews.filter((review) => review.commit_id === head)
  const newest = latest(atHead, 'submitted_at')
  const approval = newest?.state === 'APPROVED' ? newest : undefined
  const statuses = await listAll(`/repos/${repo}/commits/${head}/statuses`)
  const rows = statuses.filter((status) => status.context === FENCE)
  const minted = latest(rows.filter((status) => status.state === 'success'), 'created_at')
  // A fence is a pre-merge object: one minted after `merged_at` cannot have
  // authorised that merge, so the ordering is booked instead of counted.
  const mergedAt = Date.parse(pull.merged_at ?? '')
  const lateFence = minted !== undefined && Number.isFinite(mergedAt) && Date.parse(minted.created_at) > mergedAt
  const fence = lateFence ? undefined : minted
  const note = fenceNote(tag, rows)
  // #1844: advisory only. A fence minted by an admitted identity that is
  // neither the merger nor the owner is a fact about the record, not a ruling
  // on who may mint — that stays with #1827 — so it prints and changes nothing.
  const creator = typeof fence?.creator?.login === 'string' ? fence.creator.login : ''
  const advisory =
    fence !== undefined && admitted.includes(creator) && creator !== mergedBy && creator !== 'HugoXK'
      ? `${tag} third-party fence: ${FENCE} ${String(fence.id)} minted by ${creator}, merged by ${mergedBy}, head ${head}`
      : undefined
  const reasons = []
  // The approval half is the sound one: the credential that merged also wrote
  // the APPROVED review at the merged head. The fence only corroborates it when
  // the same credential minted it; a fence minted by the merging credential with
  // the review written by another one is the delegated press, not a self-merge
  // (#1833).
  const authoredApproval = mergedBy !== '' && approval?.user?.login === mergedBy
  if (authoredApproval) reasons.push(`authored APPROVED review ${String(approval.id)}`)
  if (authoredApproval && fence?.creator?.login === mergedBy) reasons.push(`created ${FENCE} ${String(fence.id)}`)
  if (reasons.length > 0) return { kind: 'flagged', line: `${tag} self-signed: the credential that merged (${mergedBy}) also ${reasons.join(' and ')}`, note, advisory }
  const missing = []
  if (mergedBy === '') missing.push('the merge has no readable actor')
  if (approval === undefined) missing.push(newest === undefined ? 'no APPROVED review at the merged head' : `the newest review at the merged head is ${String(newest.state)}`)
  if (lateFence) missing.push(`the ${FENCE} status ${String(minted.id)} was created after the merge, so it authorised nothing`)
  else if (fence === undefined) missing.push(`no successful ${FENCE} status at the merged head`)
  else if (creator === '') missing.push(`the ${FENCE} status ${String(fence.id)} carries no readable creator, so it cannot be attributed to an admitted identity`)
  else if (!admitted.includes(creator)) missing.push(`the ${FENCE} status ${String(fence.id)} was minted by ${creator}, who is not in the base policy relay list`)
  if (missing.length > 0) return { kind: 'unattributable', line: `${tag} unattributable: ${missing.join('; ')}`, note, advisory }
  return { kind: 'clean', note, advisory }
}

let results
try {
  const admitted = await admittedMinters()
  results = []
  for (const pull of await mergedPulls()) results.push(await audit(pull, admitted))
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const flagged = results.filter((result) => result.kind === 'flagged').length
const unattributable = results.filter((result) => result.kind === 'unattributable').length
for (const result of results) {
  if (result.line !== undefined) console.log(result.line)
  if (result.advisory !== undefined) console.log(result.advisory)
  if (result.note !== undefined) console.log(result.note)
}
console.log(`self-merge-audit: ${String(results.length)} merged pull request(s); ${String(flagged)} self-signed; ${String(unattributable)} unattributable`)
process.exit(flagged + unattributable === 0 ? 0 : 1)
