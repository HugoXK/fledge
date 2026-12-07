#!/usr/bin/env node
// Restore a required status check that stopped reporting although it was green
// at the pull request head (#1416).
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/required-check-repair.mjs --pr 1705
//   ... --pr 1705 --apply
//   node scripts/required-check-repair.mjs --sha <sha> --repo owner/repo --api-base http://127.0.0.1:1234
//
// Read-only unless `--apply`: the only write this tool can make is a rerun of the
// workflow run whose later attempt completed `startup_failure` (or `cancelled`)
// after a green suite at the same head. It publishes no check run, so it can
// never turn a red context green, and it never merges, labels, comments, or
// edits branch protection.
//
// One machine line on stdout, one exit code:
//
//   0   required-check-repair: CLEAN …      every required context is green and no suite superseded it
//   10  required-check-repair: RERUN …      repairs were planned (without `--apply`) or performed
//   11  required-check-repair: BLOCKED …    a required context is absent, pending or not `success`; it still blocks
//   12  the tool could not read its inputs (arguments, HTTP, protection) — the reason is on stderr
//   13  required-check-repair: IN-FLIGHT …   a rerun is already queued at this head, so the suite the merge box
//                                            reads has not reported yet — not CLEAN, do not merge on it
//
// Pagination is one page of 100 per read and the count is printed, so a head with
// more check runs or suites than that is visible rather than silently truncated.

import { planRequiredCheckRepair } from './lib/required-check-repair.mjs'

const DEFAULT_API = 'https://api.github.com'

function arg(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

function fail(reason) {
  console.error(`required-check-repair: ${reason}`)
  process.exit(12)
}

const apiBase = (arg(process.argv, '--api-base') ?? process.env.GITHUB_API_URL ?? DEFAULT_API).replace(/\/$/, '')
const repo = arg(process.argv, '--repo') ?? process.env.GITHUB_REPOSITORY ?? ''
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const prArg = arg(process.argv, '--pr')
const shaArg = arg(process.argv, '--sha')
const APPLY = process.argv.includes('--apply')

if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) fail('--repo owner/name (or GITHUB_REPOSITORY) is required')
if (prArg === undefined && shaArg === undefined) fail('--pr <number> or --sha <sha> is required')
if (apiBase === DEFAULT_API && token === '') fail('GITHUB_TOKEN is not set (pass --api-base for a fixture)')

function headers() {
  const value = { accept: 'application/vnd.github+json', 'user-agent': 'fledge-required-check-repair' }
  if (token !== '') value.authorization = `Bearer ${token}`
  return value
}

async function request(method, path) {
  let response
  try {
    response = await fetch(`${apiBase}${path}`, { method, headers: headers(), signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    fail(`could not reach ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const text = await response.text()
  if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
    fail(`${method} ${path} answered ${String(response.status)}: ${text.slice(0, 160)}`)
  }
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    fail(`${method} ${path} answered a body that is not JSON`)
  }
}

function page(payload, key) {
  const list = Array.isArray(payload?.[key]) ? payload[key] : null
  if (list === null) fail(`${key} came back without a list`)
  if (list.length >= 100) console.error(`required-check-repair: ${key} returned 100 rows; only the first page is read`)
  return list
}

async function readPullRequest() {
  if (prArg !== undefined) {
    const number = Number(prArg)
    if (!Number.isInteger(number) || number <= 0) fail(`--pr ${String(prArg)} is not a pull request number`)
    return await request('GET', `/repos/${repo}/pulls/${String(number)}`)
  }
  const sha = String(shaArg ?? '').trim()
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) fail(`--sha ${sha === '' ? '(empty)' : sha} is not a commit sha`)
  const associated = await request('GET', `/repos/${repo}/commits/${sha}/pulls`)
  const first = Array.isArray(associated) ? associated[0] : null
  if (first === null || typeof first !== 'object') fail(`no pull request is associated with ${sha}`)
  return await request('GET', `/repos/${repo}/pulls/${String(Number(first.number))}`)
}

// Branch protection answers `checks` (context + app) on a modern repository and
// only `contexts` on the older shape; `appId: 0` means "any app".
function requiredOf(protection) {
  const statusChecks = protection?.required_status_checks
  if (statusChecks === undefined || statusChecks === null) return []
  const checks = Array.isArray(statusChecks.checks) ? statusChecks.checks : null
  if (checks !== null) {
    return checks.map((entry) => ({ context: String(entry?.context ?? ''), appId: Number(entry?.app_id ?? 0) }))
  }
  const contexts = Array.isArray(statusChecks.contexts) ? statusChecks.contexts : []
  return contexts.map((context) => ({ context: String(context), appId: 0 }))
}

const pr = await readPullRequest()
const head = String(pr?.head?.sha ?? '')
if (head === '') fail('the pull request answered no head sha')
const base = String(pr?.base?.ref ?? 'main')
const number = Number(pr?.number ?? 0)

const protection = await request('GET', `/repos/${repo}/branches/${base}/protection`)
const required = requiredOf(protection)
if (required.length === 0) fail(`branch protection on ${base} carries no required context`)

const checkRuns = page(await request('GET', `/repos/${repo}/commits/${head}/check-runs?filter=all&per_page=100`), 'check_runs')
  .map((entry) => ({
    id: Number(entry?.id ?? 0),
    name: String(entry?.name ?? ''),
    status: String(entry?.status ?? ''),
    conclusion: entry?.conclusion === null || entry?.conclusion === undefined ? '' : String(entry.conclusion),
    suiteId: Number(entry?.check_suite?.id ?? 0),
    startedAt: String(entry?.started_at ?? ''),
  }))
const suites = page(await request('GET', `/repos/${repo}/commits/${head}/check-suites?per_page=100`), 'check_suites')
  .map((entry) => ({
    id: Number(entry?.id ?? 0),
    appId: Number(entry?.app?.id ?? 0),
    status: String(entry?.status ?? ''),
    conclusion: entry?.conclusion === null || entry?.conclusion === undefined ? '' : String(entry.conclusion),
    createdAt: String(entry?.created_at ?? ''),
  }))
const runs = page(await request('GET', `/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`), 'workflow_runs')
  .map((entry) => ({
    id: Number(entry?.id ?? 0),
    name: String(entry?.name ?? ''),
    path: String(entry?.path ?? ''),
    event: String(entry?.event ?? ''),
    status: String(entry?.status ?? ''),
    conclusion: entry?.conclusion === null || entry?.conclusion === undefined ? '' : String(entry.conclusion),
    createdAt: String(entry?.created_at ?? ''),
    suiteId: Number(entry?.check_suite_id ?? 0),
  }))

const plan = planRequiredCheckRepair({ head, required, checkRuns, suites, runs })
const contexts = plan.decisions.map((entry) => `${entry.context}:${entry.state}`).join(',')
const prefix = `pr=${String(number)} head=${head} required=${contexts}`

const applied = []
for (const repair of plan.repairs) {
  if (!APPLY) continue
  await request('POST', `/repos/${repo}/actions/runs/${String(repair.runId)}/rerun`)
  applied.push(repair)
}

if (plan.blocked.length > 0) {
  const blocked = plan.blocked.map((entry) => `${entry.context}:${entry.state}`).join(',')
  const repaired = applied.map((entry) => `${entry.context}:${String(entry.runId)}`).join(',')
  console.log(`required-check-repair: BLOCKED ${prefix} blocked=${blocked}${repaired === '' ? '' : ` applied=${repaired}`}`)
  console.error(
    `required-check-repair: ${blocked} cannot be repaired by this tool: only a context that is green at the head and was superseded by a run that never reported is rerun`,
  )
  process.exit(11)
}

const inFlight = plan.waiting.map((entry) => entry.context).join(',')
const inFlightNote = inFlight === '' ? '' : ` in-flight=${inFlight}`

if (plan.repairs.length > 0) {
  const list = plan.repairs.map((entry) => `${entry.context}:${String(entry.runId)}`).join(',')
  if (!APPLY) {
    console.log(`required-check-repair: RERUN ${prefix} would-rerun=${list}${inFlightNote}`)
    console.error('required-check-repair: pass --apply to rerun these workflow runs')
    process.exit(10)
  }
  console.log(`required-check-repair: RERUN ${prefix} applied=${list}${inFlightNote}`)
  process.exit(10)
}

// A rerun is already queued for every context still out of order, so nothing is
// planned — but the superseding suite has not reported, and that suite is what
// the merge box reads. `CLEAN` here would declare safe to merge while the
// required context is still the run that never started.
if (plan.waiting.length > 0) {
  console.log(`required-check-repair: IN-FLIGHT ${prefix}${inFlightNote}`)
  console.error(
    `required-check-repair: ${inFlight} is being restored by a rerun already queued at this head; poll again once the new suite reports`,
  )
  process.exit(13)
}

console.log(`required-check-repair: CLEAN ${prefix}`)
process.exit(0)
