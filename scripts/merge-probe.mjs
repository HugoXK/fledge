#!/usr/bin/env node
// Why a green pull request cannot merge, answered from reads only (#1413).
//
// A head whose required contexts are all green and whose rollup reads `SUCCESS`
// can still be refused by the merge API with an opaque `405 Required status
// check "ci-ok" is expected` (#1409). The merge box was `BLOCKED` while every
// check the branch protection asks for was `success` at the head sha, and the
// one measured variable that differed from a head that merged was the check
// suite's `pull_requests` association. This script reports that shape instead of
// leaving it opaque. It never merges, labels, comments or dispatches: every
// request is a `GET`, except one read-only GraphQL query.
//
//   GITHUB_TOKEN=... node scripts/merge-probe.mjs --pr 1409
//   node scripts/merge-probe.mjs --sha <sha> --repo owner/name --api-base http://127.0.0.1:1234
//
// One machine line on stdout, one exit code:
//
//   0   merge-probe: READY …               every required context is `success` at the head and the merge box is not blocked
//   10  merge-probe: MERGE-BOX-TRANSIENT … every required context is `success` and the rollup is `SUCCESS`, yet the box says BLOCKED/UNKNOWN/BEHIND
//   11  merge-probe: REQUIRED-CHECK-RED … at least one required context is absent, pending or not `success`, each named with its state
//   12  the probe could not read its inputs (arguments, HTTP, a protection read, an unassociated sha) — the reason is on stderr
//   13  merge-probe: MERGE-CONFLICT … the head conflicts with its base; no check can make that mergeable
//
// Exit 13 is beyond the card's four codes on purpose: a conflicting head is not a
// transient merge box and not a red check, and calling it `READY` would be the
// same opaque answer this tool exists to remove.
//
// A check run is read twice: `filter=latest` is what the UI shows, and one row
// per suite hides a retried failure, so the probe also reads `filter=all` and
// judges each context by its newest row by `started_at`. A context whose newest
// row is a failure is red even when the latest row says `success`.

const DEFAULT_API = 'https://api.github.com'
const BLOCKED_STATES = new Set(['BLOCKED', 'UNKNOWN', 'BEHIND'])

function arg(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

function fail(reason) {
  console.error(`merge-probe: ${reason}`)
  process.exit(12)
}

const apiBase = (arg(process.argv, '--api-base') ?? process.env.GITHUB_API_URL ?? DEFAULT_API).replace(/\/$/, '')
const repo = arg(process.argv, '--repo') ?? process.env.GITHUB_REPOSITORY ?? ''
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const prArg = arg(process.argv, '--pr')
const shaArg = arg(process.argv, '--sha')

if (!/^[^/]+\/[^/]+$/.test(repo)) fail('--repo owner/name (or GITHUB_REPOSITORY) is required')
if (prArg === undefined && shaArg === undefined) fail('--pr <number> or --sha <sha> is required')
if (apiBase === DEFAULT_API && token === '') fail('GITHUB_TOKEN is not set (pass --api-base for a fixture)')

function headers() {
  const value = { accept: 'application/vnd.github+json', 'user-agent': 'fledge-merge-probe' }
  if (token !== '') value.authorization = `Bearer ${token}`
  return value
}

async function get(path) {
  let response
  try {
    response = await fetch(`${apiBase}${path}`, { headers: headers(), signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    fail(`could not read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.status !== 200) fail(`GET ${path} answered ${String(response.status)}`)
  try {
    return await response.json()
  } catch {
    fail(`GET ${path} answered a body that is not JSON`)
  }
}

async function graphql(query, variables) {
  let response
  try {
    response = await fetch(`${apiBase}/graphql`, {
      method: 'POST',
      headers: { ...headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    fail(`could not read the pull request: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.status !== 200) fail(`POST /graphql answered ${String(response.status)}`)
  let payload
  try {
    payload = await response.json()
  } catch {
    fail('POST /graphql answered a body that is not JSON')
  }
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    fail(`POST /graphql answered ${String(payload.errors[0]?.message ?? 'an error')}`)
  }
  return payload?.data
}

const PR_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      mergeable
      mergeStateStatus
      headRefOid
      baseRefName
      statusCheckRollup { state }
    }
  }
}`

const [owner, name] = repo.split('/')

async function readPullRequest() {
  if (prArg !== undefined) {
    const number = Number(prArg)
    if (!Number.isInteger(number) || number <= 0) fail(`--pr ${String(prArg)} is not a pull request number`)
    const data = await graphql(PR_QUERY, { owner, name, number })
    const pr = data?.repository?.pullRequest
    if (pr === null || typeof pr !== 'object') fail(`pull request #${String(number)} could not be read`)
    return pr
  }
  const sha = String(shaArg ?? '').trim()
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) fail(`--sha ${sha === '' ? '(empty)' : sha} is not a commit sha`)
  const associated = await get(`/repos/${repo}/commits/${sha}/pulls`)
  const first = Array.isArray(associated) ? associated[0] : null
  if (first === null || typeof first !== 'object') fail(`no pull request is associated with ${sha}`)
  const data = await graphql(PR_QUERY, { owner, name, number: Number(first.number) })
  const pr = data?.repository?.pullRequest
  if (pr === null || typeof pr !== 'object') fail(`pull request #${String(first.number)} could not be read`)
  return pr
}

async function readRequiredContexts(baseRefName) {
  const base = baseRefName === undefined || baseRefName === '' ? 'main' : String(baseRefName)
  const protection = await get(`/repos/${repo}/branches/${base}/protection`)
  const contexts = Array.isArray(protection?.required_status_checks?.contexts) ? protection.required_status_checks.contexts : null
  if (contexts === null) fail(`branch protection on ${base} carries no readable required-context list`)
  return contexts.map((context) => String(context))
}

async function readRuns(head, filter) {
  const payload = await get(`/repos/${repo}/commits/${head}/check-runs?per_page=100&filter=${filter}`)
  const runs = Array.isArray(payload?.check_runs) ? payload.check_runs : null
  if (runs === null) fail(`the check runs at ${head} (filter=${filter}) could not be read`)
  return runs.map((run) => ({
    id: Number(run?.id ?? 0),
    name: String(run?.name ?? ''),
    status: String(run?.status ?? ''),
    conclusion: run?.conclusion === null || run?.conclusion === undefined ? '' : String(run.conclusion),
    startedAt: String(run?.started_at ?? ''),
    suite: Number(run?.check_suite?.id ?? 0),
  }))
}

/** One row per context: the newest by `started_at`, ties broken by the higher id. */
function newestRow(rows) {
  let best = null
  for (const row of rows) {
    if (best === null) {
      best = row
      continue
    }
    if (row.startedAt > best.startedAt) best = row
    else if (row.startedAt === best.startedAt && row.id > best.id) best = row
  }
  return best
}

function stateOf(context, all) {
  const row = newestRow(all.filter((entry) => entry.name === context))
  if (row === null) return { state: 'absent', row: null, attempts: 0 }
  const attempts = all.filter((entry) => entry.name === context).length
  if (row.status !== 'completed') return { state: row.status === '' ? 'pending' : row.status, row, attempts }
  return { state: row.conclusion === '' ? 'no-conclusion' : row.conclusion, row, attempts }
}

async function readSuite(suiteId) {
  const payload = await get(`/repos/${repo}/check-suites/${String(suiteId)}`)
  const prs = Array.isArray(payload?.pull_requests)
    ? payload.pull_requests.map((entry) => Number(entry?.number ?? 0)).filter((number) => Number.isInteger(number) && number > 0)
    : []
  return prs
}

const pr = await readPullRequest()
const head = String(pr.headRefOid ?? '')
if (head === '') fail('the pull request answered no headRefOid')
const required = await readRequiredContexts(pr.baseRefName)
const latestRows = await readRuns(head, 'latest')
const all = await readRuns(head, 'all')

const states = required.map((context) => ({ context, ...stateOf(context, all) }))
const requiredLine = states.map((entry) => `${entry.context}:${entry.state}`).join(',')
const status = String(pr.mergeStateStatus ?? 'UNKNOWN')

// The suite association is evidence, never a conclusion: the probe prints what it
// read and names no cause. Prefer `ci-ok` because that is the context #1409 named.
const pivot =
  states.find((entry) => entry.context === 'ci-ok' && entry.row !== null) ??
  states.find((entry) => entry.row !== null) ??
  null
let suiteLine = 'suite=none prs=[]'
if (pivot !== null && pivot.row !== null && pivot.row.suite > 0) {
  const prs = await readSuite(pivot.row.suite)
  suiteLine = `suite=${String(pivot.row.suite)} prs=[${prs.join(',')}]`
}

const prNumber = Number(pr.number ?? 0)
const prefix = `pr=${String(prNumber)} head=${head} required=${requiredLine} status=${status} ${suiteLine}`

// A retried context: the latest row says one thing and the newest row of the same
// name says another. Reported so a reader can see the probe did not take the UI's
// one-row-per-suite answer, which is the answer that hides a retried failure.
const masked = states
  .map((entry) => {
    const latestRow = newestRow(latestRows.filter((row) => row.name === entry.context))
    const latestState = latestRow === null
      ? 'absent'
      : latestRow.status !== 'completed'
        ? latestRow.status
        : latestRow.conclusion === ''
          ? 'no-conclusion'
          : latestRow.conclusion
    return latestState === entry.state ? null : `${entry.context}: latest=${latestState}, judged=${entry.state}`
  })
  .filter((line) => line !== null)

const red = states.filter((entry) => entry.state !== 'success')
if (red.length > 0) {
  console.log(`merge-probe: REQUIRED-CHECK-RED ${prefix}`)
  console.error(`merge-probe: ${red.map((entry) => `${entry.context} is ${entry.state}`).join('; ')}${masked.length === 0 ? '' : ` (retried rows: ${masked.join('; ')})`}`)
  process.exit(11)
}

const conflict = pr.mergeable === 'CONFLICTING' || status === 'DIRTY'
if (conflict) {
  console.log(`merge-probe: MERGE-CONFLICT ${prefix}`)
  console.error(`merge-probe: the head conflicts with its base (mergeable=${String(pr.mergeable ?? 'UNKNOWN')})`)
  process.exit(13)
}

if (BLOCKED_STATES.has(status)) {
  console.log(`merge-probe: MERGE-BOX-TRANSIENT ${prefix}`)
  console.error(
    `merge-probe: every required context is success at ${head} and the rollup reads ${String(pr?.statusCheckRollup?.state ?? 'UNKNOWN')}, yet the merge box says ${status}; the check-suite association above is evidence, not a cause`,
  )
  process.exit(10)
}

console.log(`merge-probe: READY ${prefix}`)
process.exit(0)
