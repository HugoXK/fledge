#!/usr/bin/env node
// #1116: recompute the merge verdict when the required set grows.
//
// `ci-ok` is published once, when a `CI` run completes. Nothing re-asks when
// `scripts/ci-ok.mjs` gains a required job, so a head can keep a green verdict
// computed under a policy that no longer exists (#1016), and a head that renames
// `name: CI` never gets a publisher verdict at all (#1108 hole 2).
//
// This scanner runs on `push: [main]`, enumerates the open pull request heads and
// publishes a red `ci-ok` wherever the newest published verdict was computed under
// a different policy, or where the CI workflow finished, the publisher is not
// running, and no verdict naming a policy exists. It changes no file and merges
// nothing: it writes the required context and nothing else — the check run and,
// since #1828, the commit status beside it.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/ci-ok-refresh.mjs --repo .
//   ... --dry-run
//
// `--repo <dir>` is the default-branch checkout; the gate blob named in every
// verdict comes from it, so the identity is the policy this run publishes under
// and not the pull request's copy.

import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import { REQUIRED_JOBS } from './ci-ok.mjs'
import { closurePolicyIdentity, refreshDecision, verdictJudged } from './lib/ci-ok-refresh.mjs'
import { freshnessPayload, freshnessRefusal, GATE_PATHS, parseGateChange } from './lib/ci-freshness.mjs'
import { classifyChanges } from './lib/ciChanges.mjs'
import {
  baseShas,
  checkRunPayload,
  lostItsBase,
  mergedPullRequestOf,
  pendingRequired,
  skipReason,
  verdict,
} from './lib/ci-ok-run.mjs'
import { publishStatus } from './lib/ci-ok-status.mjs'
import { GATE_COMPARE_FILE, compareGate } from './lib/gate-compare.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const DRY_RUN = process.argv.includes('--dry-run')
const MAX_PAGES = 10

const CHECKOUT = (() => {
  const index = process.argv.indexOf('--repo')
  return index === -1 || process.argv[index + 1] === undefined ? '.' : process.argv[index + 1]
})()

// The workflow file whose completion the scanner reads. The *path* is stable
// while `name:` is the head's to change, which is the whole point of #1108 hole 2.
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml'
// The publisher's own path: while one of its runs is queued or in progress for
// this head, its verdict is imminent and nothing may be published against the
// in-run aggregate that briefly carries the same check name.
const PUBLISH_WORKFLOW_PATH = '.github/workflows/ci-ok-publish.yml'

function fail(message) {
  console.error(`ci-ok-refresh: ${message}`)
  process.exit(1)
}

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'fledge-ci-ok-refresh',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`GitHub ${String(response.status)} ${path}: ${text.slice(0, 200)}`)
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`GitHub ${String(response.status)} ${path} returned non-JSON`)
  }
}

// #1767: the identity is the gate's module closure, not one file — see
// `scripts/lib/module-closure.mjs` for why the one-file hash left open heads
// labelled current after verdict-producing code changed.
function gatePolicy() {
  try {
    return closurePolicyIdentity({
      required: REQUIRED_JOBS,
      read: (path) => {
        const result = spawnSync('git', ['-C', CHECKOUT, 'show', `HEAD:${path}`], { encoding: 'utf8' })
        if (result.status !== 0) throw new Error(`cannot read ${path} at HEAD`)
        return result.stdout ?? ''
      },
    })
  } catch {
    return undefined
  }
}

async function openPullRequests() {
  const pulls = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await api(`/repos/${REPO}/pulls?state=open&per_page=100&page=${String(page)}`)
    const list = Array.isArray(batch) ? batch : []
    pulls.push(...list.filter((pull) => typeof pull?.head?.sha === 'string'))
    if (list.length < 100) break
  }
  return pulls
}

async function checkRuns(headSha) {
  const body = await api(`/repos/${REPO}/commits/${headSha}/check-runs?check_name=ci-ok&filter=all&per_page=100`)
  return Array.isArray(body?.check_runs) ? body.check_runs : []
}

// #1338: the base's last change to a gate input. The default-branch checkout
// carries full history for this read (`fetch-depth: 0` in the workflow); a
// checkout without it fails closed rather than assuming the head is fresh.
function baseGateChange() {
  const result = spawnSync('git', ['-C', CHECKOUT, 'log', '-1', '--format=%H%n%cI%n%s', '--name-status', '--', ...GATE_PATHS], { encoding: 'utf8' })
  if (result.status !== 0) return { error: `git log exited ${String(result.status ?? 'null')}` }
  return parseGateChange(result.stdout) ?? { error: 'the gate history did not resolve' }
}

// Whether the judged base contains the gate commit. The default-branch checkout
// carries full history for this read; a git that cannot answer is an error the
// caller turns into a refusal (fail closed), never an assumed fresh.
function containsInCheckout(ancestor, descendant) {
  const result = spawnSync('git', ['-C', CHECKOUT, 'merge-base', '--is-ancestor', ancestor, descendant], { encoding: 'utf8' })
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error(`git merge-base exited ${String(result.status ?? 'null')}`)
}

function newestVerdict(checks) {
  const completed = (Array.isArray(checks) ? checks : []).filter((check) => check?.name === 'ci-ok' && check?.status === 'completed')
  if (completed.length === 0) return null
  return completed.reduce((newest, check) => (Date.parse(check.completed_at) > Date.parse(newest.completed_at) ? check : newest))
}

async function runsState(headSha) {
  const body = await api(`/repos/${REPO}/actions/runs?head_sha=${headSha}&per_page=100`)
  const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : []
  return {
    ciCompleted: runs.some((run) => run?.path === CI_WORKFLOW_PATH && run?.status === 'completed'),
    // `status !== 'completed'` covers queued, in_progress, waiting and requested:
    // every state in which the publisher has been asked and has not answered yet.
    publisherPending: runs.some((run) => run?.path === PUBLISH_WORKFLOW_PATH && run?.status !== 'completed'),
  }
}

const TITLES = {
  'stale-policy': 'computed under a superseded required set',
  'no-published-verdict': 'a finished CI run has no published ci-ok',
}

function payloadFor(headSha, policy, decision) {
  return {
    name: 'ci-ok',
    head_sha: headSha,
    status: 'completed',
    conclusion: 'failure',
    output: {
      title: TITLES[decision.reason] ?? 'the published ci-ok is not satisfying',
      summary: [
        policy.text,
        '',
        decision.detail,
        '',
        `reason: ${decision.reason}`,
        `head: ${headSha}`,
        'Published by the push-to-main scanner (#1116); the pull request body still carries the review record.',
      ].join('\n'),
    },
  }
}

async function publish(payload) {
  const headSha = String(payload.head_sha)
  const conclusion = String(payload.conclusion)
  if (DRY_RUN) {
    console.log(JSON.stringify(payload, null, 2))
    const planned = await publishStatus({ api, repo: REPO, headSha, conclusion, title: payload.output?.title, dryRun: true })
    console.log(JSON.stringify({ status: planned.payload }, null, 2))
    return
  }
  await api(`/repos/${REPO}/check-runs`, { method: 'POST', body: JSON.stringify(payload) })
  // #1828: a red that existed only as a check run could stand beside a green
  // commit status from an earlier verdict, and the channel a rerun cannot shadow
  // would then be the one saying the gate passed. The sweep writes both, through
  // the same function the verdict publisher uses, so the two channels agree.
  const status = await publishStatus({
    api,
    repo: REPO,
    headSha,
    conclusion,
    title: payload.output?.title,
    warn: (message) => {
      console.error(`ci-ok-refresh: ${message}`)
    },
  })
  if (status.error !== null) throw new Error(status.error)
}

// The freshness decision, exported so `test/ciOkRefreshEntry.test.ts` can import
// this entrypoint and exercise the wiring: a lib-level test cannot see that the
// entry never imported `verdictJudged` (that is exactly how main d775f95 broke).
export function judgedRefusal({ summary, gate, contains }) {
  const judged = verdictJudged(summary)
  if (judged === null) {
    return 'freshness: ci-ok carries no judged run start and base, so freshness cannot be proven; refusing'
  }
  try {
    return freshnessRefusal({
      checkName: 'ci-ok',
      startedAt: judged.startedAt,
      base: gate,
      judgedBase: judged.base,
      contains,
    })
  } catch (error) {
    return `freshness: the judged base cannot be checked for the gate change (${String(error?.message ?? error).slice(0, 160)}); refusing`
  }
}

// Owner item 6 (2026-12-09): the sweep is the only fast producer of a verdict and
// it could write only reds. A red at an unchanged head is permanent — every check
// run at the head sha counts, so the publisher's later green cannot retire it
// (#1763 carries both) — so a head whose published verdict predates the base gate
// change is *recomputed*, not reddened: its newest completed `pull_request` run is
// re-judged under the default branch's current `ci.yml`, through the same helpers
// the publisher uses, and the conclusion is published. Only facts the caller
// fetched are read here (the run, its jobs, both workflow texts, the classified
// diff), which is what lets the entry-level test drive the real step: a lib-only
// test cannot see a missing import in the entry (#1108).
//
// The diff is a required input on purpose. `allGateChanges()` reports every
// category as present, and `scripts/ci-ok.mjs` forgives a skipped conditional job
// only when its category flag is false — so feeding it made every legitimately
// skipped gate job read as `required job did not succeed: … (skipped)`, and the
// green branch was unreachable for any diff that did not touch every category.
// That is the same false-red class this step exists to remove, so the caller must
// classify the real diff and an unclassifiable diff refuses.
//
// `gatePaths` is the second required input and it closes the opposite direction.
// Every `GATE_PATHS` entry is re-applied by a recompute — `ci.yml` by `compareGate`
// at the head sha, `ci-ok.mjs`/`gate-compare.mjs`/the two `ci-ok-*.yml` workflows
// because this process runs them from its own default-branch checkout — except the
// arch ratchet, which is a test and a module list nothing here executes. A base
// commit that tightened a boundary therefore left every old verdict "stale" while
// the recompute saw `ci.yml` unchanged on both sides and published a *green* for a
// gate that never ran against the head. That is the one shape where a recompute can
// admit a merge on a gate it did not apply, so an unreappliable input keeps today's
// refusal (#1116 principle: a green may not be counted when it was produced before
// the gate that would have failed it).
const UNREAPPLICABLE_GATE_PATHS = ['test/archBoundaries.test.ts', 'scripts/lib/arch-boundaries.mjs']

function basesOf(run) {
  const bases = new Set()
  for (const pull of Array.isArray(run.pull_requests) ? run.pull_requests : []) {
    const sha = pull?.base?.sha
    if (typeof sha === 'string' && sha !== '') bases.add(sha)
  }
  return bases
}

export function recomputeVerdict({ run, jobs, baseWorkflow, headWorkflow, policy, changes, gatePaths }) {
  if (run === null || typeof run !== 'object') return { payload: null, refusal: 'the newest pull request run cannot be read' }
  const headSha = String(run.head_sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(headSha)) return { payload: null, refusal: 'the newest pull request run names no head sha' }
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
    return { payload: null, refusal: 'the changed paths could not be classified, so a skipped gate job cannot be told from a missing one' }
  }
  const bases = basesOf(run)
  if (bases.size !== 1) {
    return { payload: null, refusal: `the newest pull request run names ${String(bases.size)} base shas, so the recomputed verdict could not name its judged base` }
  }
  if (!Array.isArray(gatePaths) || gatePaths.some((path) => typeof path !== 'string')) {
    return { payload: null, refusal: 'the gate inputs since the judged base could not be read, so a recomputed verdict could assert a gate that never ran' }
  }
  const unreappliable = [...new Set(gatePaths)].filter((path) => UNREAPPLICABLE_GATE_PATHS.includes(path))
  if (unreappliable.length > 0) {
    return { payload: null, refusal: `the base gate change since the judged base touches ${unreappliable.join(', ')}, which this sweep cannot re-apply; refusing` }
  }
  const [judgedBase] = [...bases]
  let result
  try {
    const judged = verdict({ jobs, eventName: 'pull_request', changes })
    const pending = pendingRequired(judged.needs)
    if (pending.length > 0) return { payload: null, refusal: `run ${String(run.id)} has unsettled required job(s): ${pending.join(', ')}` }
    // #1108: the job list proves a job with a required name succeeded; the two
    // workflow texts prove it still does the required thing. Both are read at the
    // head sha and the default branch through the contents API, exactly as the
    // publisher does, so the head cannot weaken its own gate.
    const comparison = compareGate({ base: String(baseWorkflow ?? ''), head: String(headWorkflow ?? ''), required: REQUIRED_JOBS })
    result = {
      needs: judged.needs,
      lines: [...judged.lines, ...comparison.lines],
      problems: [...judged.problems, ...comparison.problems],
      ok: judged.ok && comparison.ok,
      seen: judged.seen,
    }
  } catch (error) {
    return { payload: null, refusal: `the run could not be recomputed (${String(error?.message ?? error).slice(0, 160)})` }
  }
  try {
    return {
      payload: checkRunPayload({
        headSha,
        result,
        runId: run.id,
        runUrl: typeof run.html_url === 'string' ? run.html_url : undefined,
        runStartedAt: String(run.run_started_at ?? ''),
        judgedBase,
        required: REQUIRED_JOBS,
        policy,
      }),
      refusal: null,
    }
  } catch (error) {
    return { payload: null, refusal: `the recomputed payload could not be built (${String(error?.message ?? error).slice(0, 160)})` }
  }
}

const MAX_RUN_PAGES = 10

// The merged pull request behind a run that lost its base, or `null`. Only the
// lost-base shape asks: a run that can still be ranged is always judged, and an
// unreadable lookup leaves the run a red rather than resolving it to a skip
// (#1117). Mirrors `mergedHead` in `scripts/ci-ok-run.mjs`.
async function mergedPullRequestForRun(run) {
  const headSha = String(run?.head_sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(headSha)) return null
  try {
    const pulls = await api(`/repos/${REPO}/commits/${headSha}/pulls?per_page=100`)
    for (const pull of Array.isArray(pulls) ? pulls : []) {
      if (mergedPullRequestOf(pull) !== null) return pull
    }
  } catch (error) {
    console.error(`ci-ok-refresh: could not read the pull requests of ${headSha} (${String(error?.message ?? error).slice(0, 120)})`)
  }
  return null
}

// The candidate runs worth re-judging, newest first, with the publisher's own
// skip rules applied (`skipReason` in `scripts/lib/ci-ok-run.mjs`): a cancelled
// run is superseded by a newer run for the same head, and a pull-request run
// whose base the merge removed has no candidate left to judge (#1117). Without
// the filter a cancelled run would be recomputed into a verdict about a run the
// platform threw away. `mergedFor` is a parameter so the entry-level test drives
// the decision without an API stub.
export async function judgeableRuns(runs, mergedFor = mergedPullRequestForRun) {
  const list = (Array.isArray(runs) ? runs : [])
    .filter((run) => run?.path === CI_WORKFLOW_PATH && run?.event === 'pull_request' && run?.status === 'completed')
    .filter((run) => Number.isFinite(Date.parse(String(run.created_at ?? ''))))
    .sort((left, right) => Date.parse(String(right.created_at)) - Date.parse(String(left.created_at)))
  const judgeable = []
  for (const run of list) {
    const merged = lostItsBase(run) ? await mergedFor(run) : null
    if (skipReason(run, merged) !== null) continue
    judgeable.push(run)
  }
  return judgeable
}

// The newest judgeable `pull_request` run of the CI workflow at this head, by
// `created_at`. Paginated on purpose: on a busy head the newest run can be off
// page 1, and a single-page read would push every stale head into the refusal
// fallback — repainting the permanent red this step exists to remove.
async function newestCompletedPullRequestRun(headSha) {
  const runs = []
  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    const body = await api(`/repos/${REPO}/actions/runs?head_sha=${headSha}&event=pull_request&status=completed&per_page=100&page=${String(page)}`)
    const batch = Array.isArray(body?.workflow_runs) ? body.workflow_runs : []
    runs.push(...batch)
    if (batch.length < 100) break
  }
  const judgeable = await judgeableRuns(runs)
  return judgeable.length === 0 ? null : judgeable[0]
}

let cachedBranch = null

async function branchName() {
  if (cachedBranch !== null) return cachedBranch
  const repository = await api(`/repos/${REPO}`)
  const branch = repository?.default_branch
  if (typeof branch !== 'string' || branch === '') throw new Error('the repository API names no default branch, so the current gate is unknown')
  cachedBranch = branch
  return branch
}

// The workflow text at a ref, as bytes the contents API serves — the same read
// the publisher makes, so the sweep judges the head against the default branch's
// gate rather than against a checkout it does not have. Anything but file content
// is a refusal, never an assumption that the gate is intact.
async function workflowTextAt(ref) {
  const body = await api(`/repos/${REPO}/contents/${GATE_COMPARE_FILE}?ref=${encodeURIComponent(ref)}`)
  if (body === null || body.encoding !== 'base64' || typeof body.content !== 'string') {
    throw new Error(`${GATE_COMPARE_FILE} at ${ref} is not served as file content, so the gate cannot be compared`)
  }
  return Buffer.from(body.content, 'base64').toString('utf8')
}

async function loadJobs(runId) {
  const jobs = []
  for (let page = 1; page <= MAX_PAGES * 5; page += 1) {
    const body = await api(`/repos/${REPO}/actions/runs/${String(runId)}/jobs?filter=latest&per_page=100&page=${String(page)}`)
    const batch = Array.isArray(body?.jobs) ? body.jobs : []
    jobs.push(...batch)
    if (batch.length < 100) break
  }
  return jobs
}

// GitHub's compare API serves at most 300 files. A list that long may be cut,
// and a cut list would classify a diff as narrower than it is — the direction
// that turns a gate off — so a full page is treated as unreadable, not used.
const COMPARE_FILE_LIMIT = 300

// The gate categories of the diff, from the compare API's file list, classified
// by the same `classifyChanges` the shipped CI job uses. Returned as a refusal
// rather than an exception because a diff the sweep cannot classify must leave
// the head with today's fail-closed red, never with a verdict computed from a
// guess. The sweep has no checkout, so this API read is the only diff it has.
export function changesFromCompare(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { changes: null, refusal: 'the compare API served no diff, so the changed paths cannot be classified' }
  }
  const files = body.files
  if (!Array.isArray(files)) {
    return { changes: null, refusal: 'the compare API served no file list, so the changed paths cannot be classified' }
  }
  if (files.length >= COMPARE_FILE_LIMIT) {
    return { changes: null, refusal: `the compare API list is ${String(files.length)} files, which GitHub truncates at ${String(COMPARE_FILE_LIMIT)}; the changed paths are incomplete` }
  }
  const paths = []
  for (const file of files) {
    if (typeof file?.filename !== 'string' || file.filename === '') {
      return { changes: null, refusal: 'the compare API served a file without a path, so the changed paths cannot be classified' }
    }
    paths.push(file.filename)
  }
  if (paths.length === 0) {
    return { changes: null, refusal: 'the compare API served an empty file list, so the changed paths cannot be classified' }
  }
  return { changes: classifyChanges(paths), refusal: null }
}

async function diffChanges(run) {
  const shas = baseShas(run)
  if (shas.length !== 1) {
    return { changes: null, refusal: `the run names ${String(shas.length)} base shas, so its diff cannot be ranged` }
  }
  const headSha = String(run.head_sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(headSha) || !/^[0-9a-f]{40}$/.test(shas[0])) {
    return { changes: null, refusal: 'the run names a base or head that is not a 40-character sha, so its diff cannot be read' }
  }
  let body
  try {
    body = await api(`/repos/${REPO}/compare/${shas[0]}...${headSha}`)
  } catch (error) {
    return { changes: null, refusal: `the compare API could not be read (${String(error?.message ?? error).slice(0, 120)})` }
  }
  return changesFromCompare(body)
}

// The gate inputs touched between a run's own judged base and the default branch
// the checkout is on. The range form is what holds when several gate commits land
// between a run and its recompute: asking only the newest one (#1338's
// `baseGateChange()`) would miss a boundary that was tightened earlier in that
// window. Unreadable history throws, and the caller turns it into a refusal (fail
// closed) — never into an assumed-fresh recompute. `read` is a parameter so the
// entry test pins the parse without needing this checkout's history.
export function gatePathsSince(judgedBase, read = gitGatePaths) {
  const result = read(judgedBase)
  if (result?.status !== 0) throw new Error(`git log exited ${String(result?.status ?? 'null')}`)
  const paths = new Set()
  for (const line of String(result?.stdout ?? '').split('\n')) {
    const match = /^([AMDRCT])\d*\t(.+)$/.exec(line.trim())
    if (match === null) continue
    // A rename or copy names both sides; a path that is gone still had a gate
    // change, so both are counted.
    for (const path of match[2].split('\t')) if (GATE_PATHS.includes(path)) paths.add(path)
  }
  return [...paths]
}

function gitGatePaths(judgedBase) {
  return spawnSync('git', ['-C', CHECKOUT, 'log', '--format=', '--name-status', `${judgedBase}..HEAD`, '--', ...GATE_PATHS], { encoding: 'utf8' })
}

async function recomputeStale(headSha, policy, gate) {
  let run
  try {
    run = await newestCompletedPullRequestRun(headSha)
  } catch (error) {
    return { payload: null, refusal: `the pull request runs cannot be read (${String(error?.message ?? error).slice(0, 120)})` }
  }
  if (run === null) return { payload: null, refusal: 'no completed pull request CI run exists for this head, so there is nothing to recompute' }
  if (!Number.isSafeInteger(run.id) || run.id <= 0) return { payload: null, refusal: 'the newest pull request run names no run id' }
  const diff = await diffChanges(run)
  if (diff.changes === null) return { payload: null, refusal: diff.refusal }
  // An ambiguous base is refused by `recomputeVerdict` before `gatePaths` matters,
  // so the git read is only attempted once there is exactly one base to range from.
  const bases = basesOf(run)
  let gatePaths = null
  if (bases.size === 1) {
    const [judgedBase] = [...bases]
    if (/^[0-9a-f]{40}$/.test(judgedBase)) {
      try {
        gatePaths = gatePathsSince(judgedBase)
      } catch (error) {
        return { payload: null, refusal: `the gate inputs since the judged base ${judgedBase.slice(0, 8)} cannot be read (${String(error?.message ?? error).slice(0, 120)}); refusing` }
      }
      // The range covers a gate commit merged after this run's base; the cited
      // change is the one that made the verdict stale, and it belongs to the same
      // question. Both feed one answer so neither path can be dropped alone.
      const cited = typeof gate?.path === 'string' ? gate.path : null
      if (cited !== null) gatePaths = [...new Set([...gatePaths, cited])]
    }
  }
  try {
    const [jobs, branch] = await Promise.all([loadJobs(run.id), branchName()])
    const [baseWorkflow, headWorkflow] = await Promise.all([workflowTextAt(branch), workflowTextAt(headSha)])
    return recomputeVerdict({ run, jobs, baseWorkflow, headWorkflow, policy, changes: diff.changes, gatePaths })
  } catch (error) {
    return { payload: null, refusal: `the run facts cannot be read (${String(error?.message ?? error).slice(0, 120)})` }
  }
}

async function main() {
  if (TOKEN === '') fail('GITHUB_TOKEN is empty, and no check run can be created without it')
  if (REPO === '') fail('GITHUB_REPOSITORY is empty')
  const policy = gatePolicy()
  if (policy === undefined) fail('the default branch checkout cannot read the gate closure')
  console.log(`ci-ok-refresh: policy required=${policy.requiredHash} gate=${policy.gateSha}`)
  const gate = baseGateChange()
  if ('error' in gate) console.log(`ci-ok-refresh: base gate change unreadable (${gate.error}); every head will be judged stale`)
  const pulls = await openPullRequests()
  let published = 0
  let skipped = 0
  for (const pull of pulls) {
    const headSha = String(pull.head.sha)
    if (pull.draft === true) {
      skipped += 1
      console.log(`#${String(pull.number)} ${headSha.slice(0, 12)} skip draft`)
      continue
    }
    const runs = await runsState(headSha)
    let checks
    try {
      checks = await checkRuns(headSha)
    } catch (error) {
      // #1338: an unreadable check is refused, not assumed fresh.
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 160)
      await publish(freshnessPayload({ headSha, policy, refusal: `freshness: the ci-ok check cannot be read (${detail}); refusing` }))
      published += 1
      console.log(`#${String(pull.number)} ${headSha.slice(0, 12)} red stale-freshness unreadable`)
      continue
    }
    // #1338: freshness comes before the policy probe. A verdict older than the
    // base's gate change is red at this unchanged head, whatever its policy says.
    const newest = newestVerdict(checks)
    if (newest !== null && !String(newest?.output?.summary ?? '').includes('reason: stale-freshness')) {
      const refusal = judgedRefusal({ summary: newest?.output?.summary, gate, contains: containsInCheckout })
      if (refusal !== null) {
        const label = `#${String(pull.number)} ${headSha.slice(0, 12)}`
        const recomputed = await recomputeStale(headSha, policy, gate)
        if (recomputed.payload !== null) {
          await publish(recomputed.payload)
          published += 1
          console.log(`${label} recomputed ${String(recomputed.payload.conclusion)}`)
        } else {
          // Fail closed: a run that cannot be recomputed keeps today's refusal
          // rather than becoming silently fresh.
          await publish(freshnessPayload({ headSha, policy, refusal }))
          published += 1
          console.log(`${label} red stale-freshness (${String(recomputed.refusal)})`)
        }
        continue
      }
    }
    const decision = refreshDecision({
      headSha,
      policy,
      checks,
      ciCompleted: runs.ciCompleted,
      publisherPending: runs.publisherPending,
    })
    if (!decision.publish) {
      skipped += 1
      console.log(`#${String(pull.number)} ${headSha.slice(0, 12)} skip ${decision.reason}`)
      continue
    }
    await publish(payloadFor(headSha, policy, decision))
    published += 1
    console.log(`#${String(pull.number)} ${headSha.slice(0, 12)} red ${decision.reason}`)
  }
  console.log(`ci-ok-refresh: ${String(published)} published, ${String(skipped)} skipped, ${String(pulls.length)} open pull request(s)`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
