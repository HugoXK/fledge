#!/usr/bin/env node
// Publish the `ci-ok` check run from the default branch's copy of the gate.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo CI_OK_RUN_ID=... node scripts/ci-ok-run.mjs
//   ... node scripts/ci-ok-run.mjs --dry-run
//
// `ci-ok-publish.yml` runs this on `workflow_run`, after a `CI` run completes,
// so the file that decides the merge is the default branch's and not the pull
// request's. #1273 renamed the in-run aggregate to `ci-ok-head`, so the
// required context `ci-ok` has one producer — this verdict — and every check
// run at the head sha still counts: no green can retire a red.
//
// A concluded run can still carry an unsettled job object (`status:
// in_progress` beside a `conclusion`, jobs 138082842033 and 138086900960).
// While any required context is unsettled this publishes nothing at all: the
// word `pending` goes to this log, and the absent context stays red through
// the reader's `missing` branch. A red check run that invented a conclusion
// would keep the duplicate-producer shape #863 removed.
//
// The trigger names the finished run as an integer (`CI_OK_RUN_ID`, set from
// `github.event.workflow_run.id`), and every fact about that run is then read
// from the API: the job list, the head, the event, the pull requests. No file is
// read, so nothing a file holds can become part of a request.
//
// #1108: the job list alone cannot prove a required job did its work. It reports
// the job's *name* and its conclusion, so a head can keep the name `mock-check`
// and make the body `run: true`. A pull request run is therefore also compared
// against the default branch's copy of `.github/workflows/ci.yml` — every
// top-level block outside `jobs:` and every key of every required job, with
// `scripts/lib/gate-compare.mjs` deciding — and a mismatch is a refusal that
// names the job and the key. Both workflow texts are
// read through the contents API at the head sha and the default branch, not from
// the checkouts, for the same reason the run id is: a file read whose bytes end
// up in the check-run body is the `js/file-access-to-http` shape alert 140
// removed, and the checkouts stay data that nothing here reads.
//
// The default branch is read from the repository API, not from the run object:
// the run's slim `repository` has no `default_branch` key (run 44670966564 is
// the proof), so reading it there refuses every pull request. The
// `ci-workflow-change` label is not read at all: it only changed the wording of
// a refusal, never its conclusion, so reading it would add a permission for a
// sentence. Every refusal names the reviewed-change path instead.
//
// A push or a merge-queue entry is not compared: the queue head's tree already
// contains the reviewed change, and a push has no base range at all.
//
// A superseded (`cancelled`) run is skipped: a newer run for the same head is
// the one whose verdict counts. A `pull_request` run whose payload no longer
// names its base is skipped too when the head's pull request is already merged:
// the base is missing because the merge removed it, not because anything about
// the change failed, and there is no merge candidate left to judge (#1117).
// Every other unreadable run still publishes a red.
//
// Nothing here is allowed to turn silence into a pass: a run whose evidence
// cannot be read publishes `failure` with the reason, because a missing
// required check and a red one block a merge either way, and only the red one
// explains itself.

import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { REQUIRED_JOBS } from './ci-ok.mjs'
import { closurePolicyIdentity } from './lib/ci-ok-refresh.mjs'
import { allGateChanges } from './lib/ciChanges.mjs'
import {
  REQUIRED_CHECK,
  acceptedLines,
  checkRunPayload,
  lostItsBase,
  mergedPullRequestOf,
  pendingRequired,
  publicationPlan,
  runIdFrom,
  skipDetail,
  skipReason,
  verdict,
  withSupersedes,
} from './lib/ci-ok-run.mjs'
import { publishStatus } from './lib/ci-ok-status.mjs'
import { GATE_COMPARE_FILE, compareGate } from './lib/gate-compare.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const DRY_RUN = process.argv.includes('--dry-run')
const MAX_JOB_PAGES = 50
// #1782: a dispatch recompute names a pull request head, and the judged CI run at
// that head may be a push or a workflow_dispatch run whose own payload carries no
// base. The dispatcher (`ci-ok-recompute.mjs`) reads the open pull request's base
// and passes it here, so the recompute is ranged exactly like the pull request
// run it stands in for. `CI_OK_RECOMPUTE` marks the request: without it, a push
// or schedule run keeps its base-less verdict, and with it a missing base is a
// refusal rather than a green.
const RECOMPUTE = process.env.CI_OK_RECOMPUTE === '1'
const JUDGED_BASE = /^[0-9a-f]{40}$/.test(String(process.env.CI_OK_JUDGED_BASE ?? '')) ? String(process.env.CI_OK_JUDGED_BASE) : undefined
const JUDGED_REF = typeof process.env.CI_OK_JUDGED_REF === 'string' && process.env.CI_OK_JUDGED_REF !== '' ? process.env.CI_OK_JUDGED_REF : undefined

const CHECKOUT = (() => {
  const index = process.argv.indexOf('--repo')
  return index === -1 || process.argv[index + 1] === undefined ? '.' : process.argv[index + 1]
})()

function fail(message) {
  console.error(`ci-ok-run: ${message}`)
  process.exit(1)
}

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'fledge-ci-ok-run',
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

// The workflow names the run it was triggered by; the run itself is then read
// from the API so the facts (head, event, pull requests, conclusion) come from
// one place rather than from a payload shaped per event.
function triggeredRunId() {
  try {
    return runIdFrom({ args: process.argv, env: process.env })
  } catch (error) {
    fail(error.message)
  }
}

async function loadRun(runId) {
  const run = await api(`/repos/${REPO}/actions/runs/${String(runId)}`)
  if (run === null || typeof run !== 'object') throw new Error(`run ${String(runId)} answered nothing`)
  return run
}

async function loadJobs(runId) {
  const jobs = []
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const body = await api(`/repos/${REPO}/actions/runs/${String(runId)}/jobs?filter=latest&per_page=100&page=${String(page)}`)
    const batch = Array.isArray(body?.jobs) ? body.jobs : []
    jobs.push(...batch)
    if (batch.length < 100) break
  }
  return jobs
}

function git(args) {
  return spawnSync('git', ['-C', CHECKOUT, ...args], { encoding: 'utf8' })
}

// The commit the tree under test is compared against, and the branch name the
// classifier may fetch when the sha is not in the checkout. A push or a
// scheduled run verifies the whole tree, so it has no range at all.
function range(run, hint = {}) {
  const pulls = Array.isArray(run.pull_requests) ? run.pull_requests : []
  if (run.event === 'pull_request') {
    const bases = new Set(pulls.map((pull) => pull?.base?.sha).filter((sha) => typeof sha === 'string' && sha !== ''))
    if (bases.size !== 1) {
      throw new Error(`a pull request run must name exactly one base sha, got ${String(bases.size)}`)
    }
    const [sha] = [...bases]
    const ref = pulls[0]?.base?.ref
    return { base: sha, ref: typeof ref === 'string' ? ref : undefined }
  }
  if (run.event === 'merge_group') {
    // A queue entry's head is the synthetic merge commit; its first parent is
    // the branch tip the queue measured against. The payload's pull request
    // list is not guaranteed for this event, so the commit graph says it.
    const parent = git(['rev-parse', '--verify', `${String(run.head_sha)}^1`])
    if (parent.status !== 0) throw new Error('a merge queue head has no first parent in the checkout')
    const ref = pulls[0]?.base?.ref
    return { base: parent.stdout.trim(), ref: typeof ref === 'string' ? ref : undefined }
  }
  // #1782: a dispatch names the base in its environment; a workflow_run payload
  // for a push or dispatch CI run carries none. The hint wins only where the
  // run's own payload cannot answer, so a pull request keeps its own base.
  if (typeof hint.base === 'string' && /^[0-9a-f]{40}$/.test(hint.base)) {
    return { base: hint.base, ref: typeof hint.ref === 'string' && hint.ref !== '' ? hint.ref : undefined }
  }
  return { base: undefined, ref: undefined }
}

// `range()` throws for a malformed run: a pull request that names zero or
// several base shas, or a queue entry whose first parent is not in the checkout.
// The call is made above the `try` because the payload below reads it, so the
// throw lands outside the refusal path — `main()` would exit on a stack trace
// and publish nothing, and an unpublished `ci-ok` is the silent failure this
// entry exists to end. The guard converts that throw into the refusal the `try`
// publishes as a red verdict. Exported so a test can import the entry and
// exercise this wiring (a lib-level test cannot see it).
export function judgedRange(run, hint = {}) {
  try {
    return { from: range(run, hint), refusal: null }
  } catch (error) {
    return {
      from: { base: undefined, ref: undefined },
      refusal: error instanceof Error ? error.message : String(error),
    }
  }
}

// #1782: which runs must be compared against a base tree. A pull request is
// compared against its base — that is #1108. A merge-queue head is not: its tree
// already contains the reviewed change. A dispatch recompute is a pull request
// head judged out of band, so it is compared when the dispatcher supplied the
// base; without one the recompute refuses (above) rather than comparing against
// nothing, because `allGateChanges()` would let a green through that never saw
// the base's gate.
export function comparisonApplies({ run, from, recompute = false }) {
  if (run?.event === 'pull_request') return true
  return recompute === true && typeof from?.base === 'string' && from.base !== ''
}

/** The line a recompute must print, and publish nothing, when it has no base. */
export function missingBaseRefusal({ from, recompute = false }) {
  if (recompute !== true) return null
  if (typeof from?.base === 'string' && from.base !== '') return null
  return `the dispatch recompute names no base sha for this head, so the gate cannot be compared with the base it will merge into`
}

/** Fold the base-side comparison into the job-list verdict, as one verdict. */
export function mergeComparison(result, comparison) {
  return {
    needs: result.needs,
    lines: [...result.lines, ...comparison.lines],
    problems: [...result.problems, ...comparison.problems],
    ok: result.ok && comparison.ok,
  }
}

// #1116: the policy this verdict is computed under, as the evaluator the default
// branch publishes. An unreadable gate is not "no policy": a verdict that cannot
// name its policy cannot be compared later, so it is red below.
// #1767: one path was the identity before this; the gate's closure is what
// produces a verdict, so every module reachable from either entry point is read
// and hashed together. A module that cannot be read makes the identity empty, and
// an empty identity is published red, never "no policy".
// #1782/#1767: the closure is read from the checkout this file was loaded from
// (its own tree's `HEAD`), not from a second checkout at `<repo>/base`. The
// publisher is executed as `base/scripts/ci-ok-run.mjs` by `ci-ok-publish.yml`,
// so its own tree *is* the default-branch tree the identity has to name; deriving
// the root from `import.meta.url` also means the walk starts in the one checkout
// that is guaranteed to carry every module this file imports. The old
// `<repo>/base` guess made a checkout that carried only `scripts/ci-ok.mjs` — the
// shape a fixture used, and the shape the one-blob identity allowed — unable to
// name a policy at all, so a comparison refusal lost the job it was naming.
const GATE_TREE = fileURLToPath(new URL('..', import.meta.url))

function gatePolicy() {
  try {
    return closurePolicyIdentity({
      required: REQUIRED_JOBS,
      read: (path) => {
        const result = spawnSync('git', ['-C', GATE_TREE, 'show', `HEAD:${path}`], { encoding: 'utf8' })
        if (result.status !== 0) throw new Error(`cannot read ${path} at the gate checkout's HEAD`)
        return result.stdout ?? ''
      },
    })
  } catch {
    return undefined
  }
}

function changesFor(run, from) {
  if (from.base === undefined) return allGateChanges()
  const classifier = fileURLToPath(new URL('./ci-changes.mjs', import.meta.url))
  const args = [classifier, '--repo', CHECKOUT, '--git-base', from.base, '--git-head', String(run.head_sha)]
  if (from.ref !== undefined) args.push('--base-ref', from.ref)
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    const tail = (result.stderr ?? '').trim().split('\n').filter((line) => line !== '').pop()
    throw new Error(`the base classifier could not read the diff: ${tail ?? `exit ${String(result.status)}`}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error('the base classifier did not print JSON')
  }
}

function failingResult(message) {
  return { needs: {}, lines: [], problems: [message], ok: false }
}

// #1108: the workflow text at a ref, as bytes the contents API serves. Anything
// else — a missing file, a symlink, a file past the API's 1 MB limit — is a
// reason to refuse rather than a reason to assume the gate is intact.
async function workflowText(ref) {
  const body = await api(`/repos/${REPO}/contents/${GATE_COMPARE_FILE}?ref=${encodeURIComponent(ref)}`)
  if (body === null || body.encoding !== 'base64' || typeof body.content !== 'string') {
    throw new Error(`${GATE_COMPARE_FILE} at ${ref} is not served as file content, so the comparison cannot be made`)
  }
  return Buffer.from(body.content, 'base64').toString('utf8')
}

// The branch the base workflow is read at. The run object's `repository` is a
// slim shape with no `default_branch` (the key is absent from run 44670966564),
// so the repository endpoint is the trusted answer; an unavailable one is a
// refusal, not a fallback to the head's own tree.
async function baseBranch() {
  const repository = await api(`/repos/${REPO}`)
  const branch = repository?.default_branch
  if (typeof branch !== 'string' || branch === '') {
    throw new Error('the repository API names no default branch, so the base workflow is unknown')
  }
  return branch
}

async function gateComparison(run) {
  const headSha = String(run.head_sha)
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error('the finished run names no 40-character head sha')
  const branch = await baseBranch()
  const [base, head] = await Promise.all([workflowText(branch), workflowText(headSha)])
  return compareGate({ base, head, required: REQUIRED_JOBS })
}

async function publish(payload) {
  if (DRY_RUN) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }
  await api(`/repos/${REPO}/check-runs`, { method: 'POST', body: JSON.stringify(payload) })
}

// #1828: the head's published `ci-ok` runs. A failed read is null, never an empty
// list: the plan records `existing-unreadable` instead of claiming a first publication.
async function publishedChecks(headSha) {
  try {
    const body = await api(`/repos/${REPO}/commits/${headSha}/check-runs?check_name=${REQUIRED_CHECK}&filter=all&per_page=100`)
    // #1828: a 2xx without a `check_runs` array is a body this reader does not
    // understand; `[]` would read as a first publication (review finding 1).
    if (!Array.isArray(body?.check_runs)) throw new Error('the response carried no check_runs array')
    return body.check_runs
  } catch (error) {
    console.error(`ci-ok-run: could not read the existing ${REQUIRED_CHECK} runs for ${headSha}: ${error.message}`)
    return null
  }
}

// The head a squashed or merged pull request used to have is not on the default
// branch, so reachability says nothing here: the commit's own pull request list
// says whether the merge is what removed the base. The lookup is made only for
// the run shape that lost its own list, and a lookup that fails answers nothing,
// which falls through to the red — an unreadable base is still a finding.
async function mergedHead(run) {
  if (!lostItsBase(run)) return null
  const headSha = String(run.head_sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(headSha)) return null
  let pulls
  try {
    pulls = await api(`/repos/${REPO}/commits/${headSha}/pulls?per_page=100`)
  } catch (error) {
    console.error(`ci-ok-run: could not read the pull requests of ${headSha}: ${error.message}`)
    return null
  }
  for (const pull of Array.isArray(pulls) ? pulls : []) {
    if (mergedPullRequestOf(pull) !== null) return pull
  }
  return null
}

// The seam the card asks for (#1364): the payload decision, callable without a
// token and without a check-run write, in the shape `judgedRefusal` already has
// in the refresh entry. `checkRunPayload` and the `judgedBase` it carries are
// built here and nowhere else, so a test calling this drives the real payload
// path rather than re-deriving it.
export function payloadDecision({ run, from, result, policy }) {
  const pending = pendingRequired(result.needs)
  if (pending.length > 0) return { payload: null, pending }
  return {
    pending,
    payload: checkRunPayload({
      headSha: String(run.head_sha),
      result,
      runId: run.id,
      runUrl: typeof run.html_url === 'string' ? run.html_url : undefined,
      runStartedAt: String(run.run_started_at ?? ''),
      // The base the run was judged against: a pull request's base, a queue
      // entry's first parent, or the default-branch head for a push/schedule run.
      judgedBase: from.base === undefined ? String(run.head_sha) : String(from.base),
      required: REQUIRED_JOBS,
      policy,
    }),
  }
}

/** The red verdict a refused or uncomputable run publishes. */
export function refusalResult(run, reason) {
  return failingResult(`ci-ok could not be computed from run ${String(run.id)}: ${reason}`)
}

async function main() {
  if (TOKEN === '') fail('GITHUB_TOKEN is empty, and the check run cannot be created without it')
  if (REPO === '') fail('GITHUB_REPOSITORY is empty')
  const run = await loadRun(triggeredRunId())
  const merged = await mergedHead(run)
  const reason = skipReason(run, merged)
  if (reason !== null) {
    console.log(`ci-ok-run: run ${String(run.id)} skipped (${reason}): ${skipDetail(run, reason, merged)}`)
    return
  }
  const policy = gatePolicy()
  let result
  let accepted = []
  // Hoisted above the `try` because the payload below reads it, and a value
  // declared inside the block is not in scope there (the second `ReferenceError`
  // of the same class as the missing import in `ci-ok-refresh.mjs`). The call
  // itself stays guarded, so a malformed run publishes a red refusal instead of
  // escaping `main()` with a stack trace.
  const { from, refusal } = judgedRange(run, { base: JUDGED_BASE, ref: JUDGED_REF })
  const noBase = missingBaseRefusal({ from, recompute: RECOMPUTE })
  if (noBase !== null && refusal === null) {
    // #1782: a recompute that cannot name its base publishes nothing. A verdict
    // computed without a base would come from `allGateChanges()`, which sees only
    // that base gate files changed — not that this head's tree ever applied them.
    console.log(`ci-ok-run: refused — ${noBase}; no check run is created`)
    return
  }
  try {
    if (refusal !== null) throw new Error(refusal)
    if (policy === undefined) throw new Error('the checkout this gate was loaded from cannot read its own module closure, so the verdict cannot name its policy')
    const jobs = await loadJobs(run.id)
    const changes = changesFor(run, from)
    result = verdict({ jobs, eventName: run.event, changes })
    // #1108: the job list proves a job with a required *name* succeeded. The
    // workflow text is what says the job still does the required thing, so a
    // pull request run is refused when a required job's definition differs from
    // the base tree. Silence never passes: `ok` is the conjunction.
    if (comparisonApplies({ run, from, recompute: RECOMPUTE })) {
      const comparison = await gateComparison(run)
      accepted = acceptedLines(comparison)
      result = mergeComparison(result, comparison)
    }
  } catch (error) {
    result = refusalResult(run, error.message)
  }
  // #1273, shape 1: a required context that has not settled is not a verdict,
  // and the order matters — `payloadDecision` reads `pendingRequired` *before*
  // it builds anything, so a concluded run still carrying an `in_progress` job
  // publishes nothing at all. #1377: the other order's real cost is a payload
  // built for a run that never publishes — wasted work plus an ordering
  // assumption nobody checked, not a published wrong verdict (this return runs
  // before `publish`). `test/ciOkRunOrder.test.ts` is what enforces the order.
  const decision = payloadDecision({ run, from, result, policy })
  if (decision.payload === null) {
    console.log(`ci-ok-run: pending — run ${String(run.id)} has unsettled required job(s): ${decision.pending.join(', ')}; no check run is created`)
    return
  }
  // #1828: read what the head already carries, so a re-judge cannot publish a
  // second contradictory conclusion. No update path: a change is a new run.
  const headSha = String(run.head_sha)
  const existing = await publishedChecks(headSha)
  const plan = publicationPlan({ existing, conclusion: decision.payload.conclusion })
  if (plan.publish) {
    const payload = withSupersedes(decision.payload, plan.supersedes)
    await publish(payload)
    console.log(`ci-ok-run: ${payload.conclusion} at ${payload.head_sha} (${payload.output.title}; reason=${plan.reason}${plan.supersedes === null ? '' : ` supersedes=${String(plan.supersedes)}`})`)
  } else {
    console.log(`ci-ok-run: unchanged — ${decision.payload.conclusion} is already published for ${headSha} (reason=${plan.reason}); no check run is created`)
  }
  // #1828 (the suite half): the same verdict also goes out as a commit status.
  // The two plans are read from different feeds on purpose — the run plan says
  // `conclusion-unchanged` exactly when the head already carries this verdict,
  // which is the case where a suite that never advanced leaves the context
  // unsatisfiable; the status plan is decided from the status feed instead, so
  // the run plan cannot silence the channel that survives a rerun.
  const status = await publishStatus({
    api,
    repo: REPO,
    headSha,
    conclusion: decision.payload.conclusion,
    title: decision.payload.output?.title,
    runUrl: typeof run.html_url === 'string' ? run.html_url : undefined,
    dryRun: DRY_RUN,
    warn: (message) => {
      console.error(`ci-ok-run: ${message}`)
    },
  })
  if (DRY_RUN) {
    console.log(JSON.stringify({ status: status.payload }, null, 2))
  } else {
    console.log(`ci-ok-run: status ${String(status.payload.state)} at ${headSha} (reason=${status.reason})`)
  }
  for (const line of result.lines) console.log(line)
  for (const line of accepted) console.log(line)
  for (const problem of result.problems) console.error(problem)
  // The check run is already published, so a refused status write leaves a
  // context that exists rather than one that went missing; it is still a
  // half-published verdict, so the run ends non-zero instead of pretending.
  if (status.error !== null) {
    console.error(`ci-ok-run: ${status.error}`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

