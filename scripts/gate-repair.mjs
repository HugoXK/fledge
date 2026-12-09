#!/usr/bin/env node
// Make the required `review-gate` check at a PR head carry the conclusion its
// newest verdict implies.
//
//   GITHUB_TOKEN=... node scripts/gate-repair.mjs --pr 12
//
// A verdict posted as a comment or as a review does not, by itself, repaint the
// check run that already sits at the head SHA: a run started by `issue_comment`
// lands its checks on the default branch, and a run started by a review only adds
// a check of its own. So this step evaluates the gate (same code as the required
// check, scripts/lib/review-gate.mjs), reads the standing `review-gate` check at
// the head SHA and the workflow runs there, and takes at most one action:
//
//   - a PASS with a failed run below attempt 3      -> re-run those runs, one per
//                                                     required context whose own
//                                                     workflow run is wrong;
//   - a rejection with no red at the SHA           -> re-run the newest Review gate
//                                                     run there (never another
//                                                     workflow's run, which would
//                                                     paint no review-gate check);
//   - nothing to repaint                           -> exit 0, no write.
//   - a red nothing below the attempt cap can paint -> see below (`blocked`):
//                                                     a PASS exits 0 with a
//                                                     warning, a rejection
//                                                     exits 1.
//
// #1489: the snapshot the plan is made from is taken at one instant, and another
// workflow may still be settling at the same SHA, so a `blocked` answer can be
// stale before it is printed: on `#1485` the `pr-lint` run the job was waiting on
// went green 39 s after the job failed. Before `blocked` is reported the snapshot
// is read once more, after a bounded wait, and the plan is made again — one extra
// read, never a loop. A moved world takes its own branch (`wait`, `none` or a
// re-run); only a world that did not move keeps `blocked`.
//
// #1489 Rev 2 (shape (a)): a `blocked` PASS must not add a red of its own. On
// `#1485` the failure the merge report had to clear was `review-gate-repair`
// itself — the repair job's own check — and that context is deliberately not
// repaintable, so the job's red was the last thing `check-verdict.sh` refused.
// The standing red of the blocking context stays visible on its own context, and
// the merge script still refuses on it; the repair job only has to record the
// refusal it could not resolve. So: a `blocked` plan with `expected === 'success'`
// prints one `::warning::` line, writes the summary `gate-repair: blocked — see
// the job log` and exits 0. A `blocked` rejection keeps exit 1 — there the red it
// painted (`review-gate`) is the only place the refusal can be seen, so it has to
// stay red. Every other failure (missing token, repository or number, an API read
// that failed, a re-run that could not be posted) is unchanged.
//
// It cannot loop: every re-run raises `run_attempt`, and a run above
// `MAX_REPAIR_ATTEMPT` (2) is never a target again, so one failed run is re-run at
// most twice (1 -> 2, then 2 -> 3) and the next trigger exits 1 with its name
// instead of re-running forever. What is idempotent is the rejection path: it finds
// the red it painted and makes no write.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { evaluateGate } from './lib/review-gate.mjs'
import { apiClient, arg, loadPolicy, pullRequestNumber, readEvent } from './lib/gate-env.mjs'
import { reviewThreadsClient } from './lib/review-threads.mjs'
import { REPAIRABLE_CONTEXTS, isBlockingCandidateForAny, isRepairCandidateForAny, repairPlan, rereadWaitMs } from './lib/gate-repair.mjs'
import { warningLine } from './lib/annotation.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const EVENT = process.env.GITHUB_EVENT_PATH ?? ''
const CURRENT_RUN = process.env.GITHUB_RUN_ID ?? ''

// #1489: how long the job waits before it reads the snapshot a second time, and
// only when the first read answered `blocked`. The default and its clamp live in
// the planner module beside the plan they serve (`rereadWaitMs`), so a unit test
// pins the bound instead of a 60 s wall clock inside this job.
const REREAD_MS = rereadWaitMs(process.env.GATE_REPAIR_REREAD_MS)

// `label` is the summary's own word, not the exit code's: #1489's blocked PASS
// exits 0 while the run is *not* ok, and a summary that said `ok` there would be
// the one line a human reads telling them nothing is wrong.
function stop(code, message, label = code === 0 ? 'ok' : 'failed') {
  const line = `gate-repair: ${message}`
  if (code === 0) console.log(line)
  else console.error(line)
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    // The summary is markdown rendered on the run page, and `message` can carry a
    // response body from the API. The summary is therefore a fixed line; the log
    // above keeps the full message for diagnosis.
    const summary = `gate-repair: ${label} — see the job log`
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
    } catch {
      // The summary is a convenience; it never changes the outcome.
    }
  }
  process.exit(code)
}

if (TOKEN === '') stop(1, 'GITHUB_TOKEN is not set')
if (REPO === '') stop(1, 'GITHUB_REPOSITORY is not set')

const ev = readEvent(EVENT)
const prNumber = pullRequestNumber(ev, arg(process.argv, '--pr', undefined))
if (!Number.isInteger(prNumber) || prNumber <= 0) stop(1, 'cannot determine the pull request number')

const localPolicy = existsSync('.github/agent/review-policy.json') ? JSON.parse(readFileSync('.github/agent/review-policy.json', 'utf8')) : {}
const api = apiClient({ token: TOKEN, base: API, userAgent: 'fledge-gate-repair' })
const threads = reviewThreadsClient({ token: TOKEN, base: API, userAgent: 'fledge-gate-repair' })
const policy = await loadPolicy({ api, repo: REPO, ev, eventPath: EVENT, localPolicy }).catch((error) => stop(1, `cannot read the review policy: ${error.message}`))

const outcome = await evaluateGate({ api, threads, repo: REPO, policy, prNumber, tier: arg(process.argv, '--tier', undefined), sha: arg(process.argv, '--sha', undefined) })
// #1780: `error` and `hold` are different facts and only one of them is a
// reason to exit 0. `error` is review-gate answering "could not read" (a missing
// thread reader, a rejecting query, a payload that is not a list) — nothing
// below this job can be re-run from a gate that did not decide, and exiting 0
// put `gate-repair: ok` in the summary over a head whose gate is red, with no
// later event guaranteed to probe it again. `hold` is a maintainer decision: it
// is green here on purpose, and the message says so.
if (!outcome.ok && outcome.kind === 'error') {
  stop(1, `failed — ${outcome.message}`)
}
if (!outcome.ok && outcome.kind === 'hold') {
  stop(0, `skipped — ${outcome.message}`)
}
const expected = outcome.ok ? 'success' : 'failure'

const pr = await api(`/repos/${REPO}/pulls/${prNumber}`).catch((error) => stop(1, `cannot read the pull request: ${error.message}`))
const headSha = String(pr.head?.sha ?? '')
if (headSha === '') stop(1, 'the pull request has no head SHA')

// One read of everything the plan decides from, in the order it needs it. Kept in
// a function because #1489 reads it twice: the second read only happens when the
// first answer was `blocked`.
async function readSnapshot() {
  // Check runs answer a wrapper object, not a bare list. `filter=all` is required
  // (#179): the merge gate judges each check suite, so a failure left in the suite
  // of an earlier run still blocks even when a later run's check is green. With
  // `filter=latest` that failure was invisible here, the plan said "nothing to do",
  // and the merge stayed blocked until someone re-ran the old run by hand.
  //
  // One read per required context, not one unfiltered read: every required context
  // is repaintable since #770 (`pr-lint` has owned its own workflow since #753), and
  // each read is small enough that a page limit cannot drop a standing check.
  const checkRuns = []
  for (const spec of REPAIRABLE_CONTEXTS) {
    const listed = await api(`/repos/${REPO}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(spec.context)}&filter=all&per_page=100`)
      .catch((error) => stop(1, `cannot read the ${spec.context} check runs at ${headSha}: ${error.message}`))
    checkRuns.push(...((listed?.check_runs ?? []).filter((check) => check.name === spec.context)))
  }
  const runs = (await api(`/repos/${REPO}/actions/runs?head_sha=${headSha}&per_page=100`)
    .catch((error) => stop(1, `cannot list the workflow runs at ${headSha}: ${error.message}`)))?.workflow_runs ?? []

  // A PASS has to know whether each failed run's own job of that context failed, so
  // the jobs of every candidate run are read before the plan is made. There are only
  // a few runs per SHA; the list is bounded by that. #341 widened the set: an
  // above-cap red is repainted from the run behind it, and a live attempt has to be
  // read to answer `wait`, so those runs' jobs are read too — otherwise the plan
  // sees no failed job and reports nothing to do over a tip that cannot merge.
  const jobs = new Map()
  for (const run of runs.filter((candidate) => isRepairCandidateForAny(candidate, CURRENT_RUN) || isBlockingCandidateForAny(candidate, CURRENT_RUN))) {
    const listed = await api(`/repos/${REPO}/actions/runs/${run.id}/jobs?per_page=100`)
      .catch((error) => stop(1, `cannot read the jobs of run ${run.id}: ${error.message}`))
    jobs.set(run.id, listed?.jobs ?? [])
  }
  return { checkRuns, runs, jobs }
}

// #1425: `verdictRequired` travels with the outcome so the planner can tell the
// two sources of a missing timestamp apart — "the caller supplied none" and "this
// tier has no verdict to supply". Absent means required, so a caller that only
// forwards `verdictAt` keeps the fail-closed behaviour it had.
function planFor({ checkRuns, runs, jobs }) {
  return repairPlan({ expected, checkRuns, runs, jobsFor: (id) => jobs.get(id) ?? [], currentRunId: CURRENT_RUN, verdictAt: outcome.verdictAt, verdictRequired: outcome.verdictRequired !== false })
}

let plan = planFor(await readSnapshot())
// #1489: `blocked` is a claim about a moment. Read the moment once more before the
// job fails on it, and let a world that moved answer for itself; a refusal that
// survives the second read is the one this job reports.
if (plan.action === 'blocked') {
  await new Promise((resolve) => setTimeout(resolve, REREAD_MS))
  const reread = planFor(await readSnapshot())
  console.log(`gate-repair: re-read the snapshot after ${REREAD_MS}ms — ${plan.action} became ${reread.action} (${reread.reason})`)
  plan = reread
}
if (plan.action === 'none') stop(0, `nothing to do — ${plan.reason} (${expected} expected at ${headSha})`)
if (plan.action === 'blocked') {
  // #1489 Rev 2: the PASS branch exits 0 with a warning so the repair job cannot
  // leave a red of its own; the blocking red stays on its own context and the
  // merge script still refuses on that. The rejection branch keeps exit 1: the red
  // `review-gate` is the only place that refusal is visible.
  if (expected === 'success') {
    console.log(warningLine(`gate-repair: ${headSha} cannot be repainted — ${plan.reason}`))
    stop(0, `${headSha} cannot be repainted — ${plan.reason}`, 'blocked')
  }
  stop(1, `${headSha} cannot be repainted — ${plan.reason}`)
}
// #341: a live attempt is not a failure and must not be re-run. Exit 0 before the
// loop so no shape of this plan can POST a rerun against a running workflow.
if (plan.action === 'wait') stop(0, `STATE=wait — ${plan.reason} (${expected} expected at ${headSha})`)
if (plan.action === 'repaint') {
  const id = plan.ids[0]
  await api(`/repos/${REPO}/actions/runs/${id}/rerun`, { method: 'POST' })
    .catch((error) => stop(1, `cannot re-run ${id}: ${error.message}`))
  stop(0, `STATE=repainted run=${id} attempt=${plan.attempt} — the blocking red predates the newest verdict (${expected} expected at ${headSha})`)
}

for (const id of plan.ids) {
  await api(`/repos/${REPO}/actions/runs/${id}/rerun`, { method: 'POST' })
    .catch((error) => stop(1, `cannot re-run ${id}: ${error.message}`))
}
stop(0, `re-ran ${plan.ids.join(', ')} so ${headSha} shows ${expected}`)
