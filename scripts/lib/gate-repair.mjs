// Which workflow run has to be re-run so every required check at a tip carries
// the conclusion its newest verdict implies.
//
// Pure: the caller supplies the check runs and the workflow runs it read from the
// API, plus a lookup for a run's jobs. Five invariants live here:
//
//   - only the workflow that owns a required context is a target for it, and one
//     required check can be owned by exactly one workflow. Re-running another
//     workflow at the SHA paints no check of that context, so it would exit 0
//     while the tip is still unrepainted. `pr-lint` has owned its own workflow
//     since #753; before #770 this planner only ever targeted `Review gate`, so a
//     stale red `pr-lint` blocked the merge while the step said the tip was fine.
//   - standing is per check suite, and the newest attempt stands inside a suite.
//     A check run belongs to the suite of the workflow run that produced it. A
//     re-run replaces the check run inside its own suite, so the superseded
//     conclusion there is history; a *second workflow run* at the same SHA opens
//     a new suite and leaves the earlier suite's conclusion in place. The merge
//     gate reads suites, which is why #175 stayed blocked while the newest check
//     run by name was green: nothing had repainted the failing suite.
//   - a completed run only. A run that is still executing cannot be re-run: the
//     API answers 409, the step exits 1, and the in-flight run may still publish
//     its own conclusion.
//   - an attempt at most MAX_REPAIR_ATTEMPT. #175's failing run had already been
//     re-run by hand and sat on attempt 2, which is exactly the state a PASS can
//     arrive into, so it must stay reachable. The cap is what stops the loop: a
//     re-run raises `run_attempt`, the planner repairs a run once more at most,
//     and anything at the cap is reported as blocked on a new commit instead of
//     being re-run forever.
//   - the run that is currently executing is never a target.
export const REQUIRED_CONTEXT = 'review-gate'
export const GATE_WORKFLOW_NAME = 'Review gate'
export const GATE_WORKFLOW_PATH = '.github/workflows/review-gate.yml'
// Highest `run_attempt` the planner will re-run. One automatic repair on top of
// whatever attempts already exist; after that a red suite needs a new commit.
export const MAX_REPAIR_ATTEMPT = 2

// The required contexts a verdict can make wrong, each with the one workflow whose
// re-run repaints it. `.github/agent/required-checks.md` is the record of the set
// the branch protection enforces; this table is where each of those contexts that
// a verdict can invalidate becomes repaintable. `ci-ok` is absent on purpose: no
// verdict can make a tree check wrong, so it has no stale-verdict case.
export const REPAIRABLE_CONTEXTS = [
  { context: 'review-gate', workflowName: GATE_WORKFLOW_NAME, workflowPath: GATE_WORKFLOW_PATH },
  { context: 'pr-lint', workflowName: 'pr-lint', workflowPath: '.github/workflows/pr-lint.yml' },
]

// #1760: `approval-line` is judged from the comment timeline (`#1503`), and a
// comment starts no pull request run at all — so a row posted on an already-red
// tip left the check red at the head and the merge waited on nothing (`#1758`,
// 90 minutes). The comment job repaints it by re-running this workflow's newest
// completed run at the head: the same run answers the same event shape, and the
// re-run reads the timeline again, which is where the row now is.
//
// Deliberately not a `REPAIRABLE_CONTEXT`: that table feeds `repairPlan`, whose
// answers are decided by a verdict and a standing red. A comment is neither, and
// adding the context there would let a PASS re-run a check the verdict does not
// decide.
export const APPROVAL_LINE_CONTEXT = {
  context: 'approval-line',
  workflowName: 'Approval line',
  workflowPath: '.github/workflows/approval-line.yml',
}

// A cancelled run is a standing red, not a non-event: a fresh workflow run opens
// a new suite and cannot retire the suite the cancellation left behind. The run
// itself has to be re-run, and its job concluded `cancelled` for the same reason,
// so both predicates accept the pair.
const RED_RUN_CONCLUSIONS = new Set(['failure', 'cancelled'])

function isRedRunConclusion(conclusion) {
  return RED_RUN_CONCLUSIONS.has(String(conclusion ?? ''))
}

// A run belongs to a context's workflow, by name or by path: both are what the
// runs API reports, and a renamed workflow keeps its path. A missing spec is a
// caller bug, and it answers `false` rather than throwing on `spec.workflowName`:
// a plan that cannot name the context it judges must not claim any run.
function ownsContext(run, spec) {
  if (spec === undefined || spec === null) return false
  return run?.name === spec.workflowName || run?.path === spec.workflowPath
}

// #1427: the default keeps every existing caller on the required context, while a
// plan that judges another context passes its own spec instead of an index.
export function isGateRun(run, spec = REPAIRABLE_CONTEXTS[0]) {
  return ownsContext(run, spec)
}

// #1427: a workflow run that has not published a conclusion yet. `queued` and
// `in_progress` are what this planner used to know; the API also reports
// `pending` (waiting for a runner or a concurrency slot), `waiting` (waiting on an
// environment rule) and `requested` (accepted, not started), and re-running any of
// them is refused with a 409 for the same reason a live run is. `requested` is
// this module's one disagreement with the siblings that dispatch it
// (`ci-watchdog.mjs` and `ci-ok-run.mjs` already count it as active), and the
// above-cap branch below reads a `requested` attempt as `wait` anyway, so leaving
// it out here would make the rejection path the only one that calls such a run
// finished.
const LIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'pending', 'waiting', 'requested'])

function isLiveRun(run) {
  return LIVE_RUN_STATUSES.has(String(run?.status ?? ''))
}

function newestFirst(a, b) {
  return Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0)
}

// A run the plan may re-run for one context: that context's workflow, completed,
// not the run executing right now, and still below the attempt cap. Exported so
// the caller reads the jobs of exactly the runs the plan can choose.
export function isRepairCandidateFor(run, spec, currentRunId) {
  return ownsContext(run, spec)
    && run?.status === 'completed'
    && Number(run.run_attempt ?? 0) <= MAX_REPAIR_ATTEMPT
    && String(run.id) !== String(currentRunId ?? '')
}

export function isRepairCandidate(run, currentRunId) {
  return isRepairCandidateFor(run, REPAIRABLE_CONTEXTS[0], currentRunId)
}

// Every context's candidate in one predicate, so the caller widens the set it
// reads jobs for instead of keeping a second, drifting list.
export function isRepairCandidateForAny(run, currentRunId) {
  return REPAIRABLE_CONTEXTS.some((spec) => isRepairCandidateFor(run, spec, currentRunId))
}

// A run whose jobs the caller has to read even though it is above the cap: the
// above-cap fallback (#341) decides on the red that run owns, and the in-flight
// case needs its status. Exported so the caller widens the same set it widened
// for the cap path instead of keeping a second, drifting list.
export function isBlockingCandidate(run, currentRunId) {
  return isGateRun(run)
    && String(run.id) !== String(currentRunId ?? '')
    && (run?.status !== 'completed' || Number(run.run_attempt ?? 0) > MAX_REPAIR_ATTEMPT)
}

export function isBlockingCandidateForAny(run, currentRunId) {
  return REPAIRABLE_CONTEXTS.some((spec) => ownsContext(run, spec))
    && String(run.id) !== String(currentRunId ?? '')
    && (run?.status !== 'completed' || Number(run.run_attempt ?? 0) > MAX_REPAIR_ATTEMPT)
}

// #1760: the completed `Approval line` runs at one head, newest first, without the
// attempt cap that `isRepairCandidateFor` applies. The cap bounds an automatic
// loop — a re-run raises `run_attempt` with nobody in the way, so the planner
// re-runs once and then asks for a new commit. Here every re-run is started by a
// person posting a comment, so a cap would refuse the third correction of an
// approval row and leave the tip blocked: exactly the dead end the card removes.
export function approvalLineRunsToRerun(runs, currentRunId) {
  return (runs ?? [])
    .filter((run) => ownsContext(run, APPROVAL_LINE_CONTEXT)
      && run?.status === 'completed'
      && String(run.id) !== String(currentRunId ?? ''))
    .sort(newestFirst)
}

// The one action the comment job takes, in the planner's own vocabulary:
//
//   - `rerun` — a completed run at the head exists; re-run the newest, which reads
//     the comment timeline again and repaints `approval-line` there.
//   - `wait`  — the newest run at the head is still executing. A re-run of a live
//     run is refused with a 409 and the live run will publish its own conclusion
//     for the comment that woke this job, so writing nothing is correct.
//   - `none`  — no `Approval line` run exists at this head at all, so there is no
//     run to re-run and nothing this job can do; the next pull request trigger
//     paints the check. A red at the head always has a run behind it.
export function approvalLineRepaintPlan(runs, currentRunId) {
  // #1904: the newest run at this head decides, regardless of whether it has
  // completed. An older completed run must not be re-run while a newer live run
  // is still executing: that run will publish its own conclusion for the
  // comment, and a re-run of the older one would write a stale repaint.
  const headRuns = (runs ?? [])
    .filter((run) => ownsContext(run, APPROVAL_LINE_CONTEXT) && String(run.id) !== String(currentRunId ?? ''))
    .sort((left, right) => {
      const byTime = newestFirst(left, right)
      if (Number.isFinite(byTime) && byTime !== 0) return byTime
      return Number(right.id) - Number(left.id)
    })
  const newestRun = headRuns[0]
  if (newestRun === undefined) {
    return {
      action: 'none',
      reason: `no completed ${APPROVAL_LINE_CONTEXT.workflowName} run exists at this head to re-run`,
    }
  }
  if (newestRun.status !== 'completed') {
    return {
      action: 'wait',
      reason: `run ${newestRun.id} of ${APPROVAL_LINE_CONTEXT.workflowName} is still ${String(newestRun.status)}; its own conclusion answers the comment that woke this job`,
    }
  }
  return {
    action: 'rerun',
    runId: newestRun.id,
    attempt: Number(newestRun.run_attempt ?? 0),
    reason: `run ${newestRun.id} (attempt ${String(newestRun.run_attempt ?? 0)}) is the newest completed run of ${APPROVAL_LINE_CONTEXT.workflowName} at this head`,
  }
}

function repairable(runs, currentRunId, spec = REPAIRABLE_CONTEXTS[0]) {
  return (runs ?? []).filter((run) => isRepairCandidateFor(run, spec, currentRunId))
}

function redOfSuite(reds, suiteId) {
  if (suiteId === undefined || suiteId === null) return []
  return reds.filter((check) => String(check?.check_suite?.id ?? '') === String(suiteId))
}

function newestCompletedAt(checks) {
  return [...checks].sort((a, b) => Date.parse(b.completed_at ?? '') - Date.parse(a.completed_at ?? ''))[0]
}

// The run behind a red that the cap would otherwise stop. A red whose suite
// belongs to one of these runs is the one that has to be repainted; when the
// payload does not name suites (a fixture, or an older shape) the newest run in
// the set stands in for it.
//
// #341 generalised: the set is read for whichever context is being judged, so an
// above-cap `pr-lint` red is repainted from the run behind it exactly like an
// above-cap `review-gate` one. The default keeps mapping-only callers on the gate
// context, as #1427 did for `isGateRun`.
function blockingRun(reds, runs, jobsFor, currentRunId, spec = REPAIRABLE_CONTEXTS[0]) {
  const above = (runs ?? []).filter((run) => isGateRun(run, spec)
    && String(run.id) !== String(currentRunId ?? '')
    && Number(run.run_attempt ?? 0) > MAX_REPAIR_ATTEMPT)
  const failed = above.filter((run) => (jobsFor(run.id) ?? []).some((job) => job.name === spec.context && job.conclusion === 'failure'))
  const pool = failed.length > 0 ? failed : above
  const owning = pool.filter((run) => redOfSuite(reds, run?.check_suite_id).length > 0)
  return [...(owning.length > 0 ? owning : pool)].sort(newestFirst)[0]
}

// Above the cap the attempt count cannot decide, because it cannot tell "this red
// is older than the standing verdict" from "this run failed after the verdict".
// The blocking red check's own `completed_at` can, and it is the field that only
// moves when the gate job itself re-runs. Equality is repaint on purpose: repaint
// is the harmless branch and blocked the costly one, so the boundary must never
// resolve to blocked.
//
// #341 scoped that comparison to REQUIRED_CONTEXT, so a `pr-lint` red above the
// cap was refused a repaint that is legal and effective: #770/#822 generalised the
// below-cap re-run path to every REPAIRABLE_CONTEXT and left this one behind. Both
// contexts now reach this single implementation; the caller supplies the sentences
// it wants when there is nothing to compare against, because those are the ones its
// callers already read (#1356's cancelled `pr-lint` at the cap).
function aboveCapPlan({ spec, reds, runs, jobsFor, currentRunId, verdictAt, verdictRequired = true, noRunReason, uncomparableReason }) {
  const blocking = blockingRun(reds, runs, jobsFor, currentRunId, spec)
  if (blocking === undefined) return { action: 'blocked', ids: [], reason: noRunReason }
  if (blocking.status !== 'completed') {
    // `POST /actions/runs/<id>/rerun` is refused while the run is live, and "a
    // new commit is needed" would be false: the attempt still has to publish its
    // own conclusion. Empty ids keep the caller's rerun loop out of reach.
    return { action: 'wait', ids: [], reason: `run ${blocking.id} (attempt ${blocking.run_attempt}) is still ${String(blocking.status)}; the trigger after it settles decides again` }
  }
  const verdictMs = Date.parse(String(verdictAt ?? ''))
  const suiteReds = redOfSuite(reds, blocking?.check_suite_id)
  const red = newestCompletedAt(suiteReds.length > 0 ? suiteReds : reds)
  const redMs = Date.parse(String(red?.completed_at ?? ''))
  if (!Number.isFinite(verdictMs) || !Number.isFinite(redMs)) {
    // #1425: a tier that needs no PASS has no standing verdict, so a missing
    // timestamp here is not a caller mistake — it is the state of the tip. The
    // red still cannot be repainted (there is nothing to order it against), but
    // the reason has to name that, not ask for a timestamp nobody can supply.
    if (verdictRequired === false && Number.isFinite(redMs)) {
      return { action: 'blocked', ids: [], reason: `run ${blocking.id} at attempt ${blocking.run_attempt} is above attempt ${MAX_REPAIR_ATTEMPT} and this tier needs no verdict, so there is no standing decision to compare its red (${String(red.completed_at)}) against; a new commit is needed` }
    }
    // Fail closed: comparing against `undefined` would repaint on a belief.
    const missing = Number.isFinite(verdictMs) ? 'the standing red has no completed_at' : 'no verdict timestamp was supplied'
    return { action: 'blocked', ids: [], reason: uncomparableReason ?? `cannot compare the standing red to the newest verdict (${missing}); not repainting run ${blocking.id}` }
  }
  if (redMs <= verdictMs) {
    return { action: 'repaint', ids: [blocking.id], runId: blocking.id, attempt: Number(blocking.run_attempt ?? 0), reason: `run ${blocking.id} is above attempt ${MAX_REPAIR_ATTEMPT} and its red completed at ${String(red.completed_at)}, at or before the newest verdict (${String(verdictAt)})` }
  }
  return { action: 'blocked', ids: [], reason: `run ${blocking.id} at attempt ${blocking.run_attempt} failed after the newest verdict (${String(red.completed_at)} > ${String(verdictAt)}); a new commit is needed` }
}

// #1143: the run that will paint a non-gate context next. Queued or in progress
// at this SHA and created after the standing red started, so a run that predates
// the red cannot be mistaken for its replacement. An unparseable red timestamp
// returns undefined on purpose: without the boundary the plan fails closed to
// `blocked`, never to a wait that would loop on an old run.
function liveRunBehindRed(runs, spec, red, currentRunId) {
  const redAt = Date.parse(String(red?.started_at ?? red?.completed_at ?? ''))
  if (!Number.isFinite(redAt)) return undefined
  const live = (runs ?? []).filter((run) => ownsContext(run, spec)
    && String(run.id) !== String(currentRunId ?? '')
    && isLiveRun(run)
    && Date.parse(String(run?.created_at ?? '')) > redAt)
  return [...live].sort(newestFirst)[0]
}

// #1415: the rejection path has no standing red to bound its wait by — that is the
// branch that runs only when `reds.length === 0` — so this predicate carries no
// timestamp at all. A `Review gate` run at this SHA that is `queued` or
// `in_progress` is executing the rejected tree: it has painted nothing yet, but it
// will publish its own conclusion, and a re-run of a live run is refused with a 409
// while "a new commit is needed" would be false. Waiting cannot loop: `wait` writes
// nothing and the caller exits before the rerun loop, the run consumes no
// `run_attempt`, and its own conclusion either stands as the red (next plan:
// `none`) or is a PASS (nothing to repaint). The one way to stay here is a run
// that never leaves `queued`, which is a GitHub-side stall, not a plan loop.
function liveGateRun(runs, spec, currentRunId) {
  const live = (runs ?? []).filter((run) => isGateRun(run, spec)
    && String(run.id) !== String(currentRunId ?? '')
    && isLiveRun(run))
  return [...live].sort(newestFirst)[0]
}

function startedAt(check) {
  return Date.parse(check.started_at ?? check.completed_at ?? '') || 0
}

// #1489: how long the job waits before it reads the snapshot a second time, and
// only when the first read answered `blocked`. The number is a compromise, not a
// guarantee: `#1485` measured 24 s from the failed repair to attempt 2's start and
// 39 s to its green, so the 20 s default sits *below* that window — a re-read with
// it lands before the moving run exists and answers `blocked` again. It is still
// worth the read: a world that settled inside 20 s (a `pr-lint` that was seconds
// from finishing) is answered by it, and the class fix for a slower world is the
// `blocked` PASS exiting 0 with a warning (#1489 Rev 2 AC3), not a longer poll. The
// cap is what keeps this a re-read rather than a poller, and the floor lets a test
// drive the second read without spending the wait.
export function rereadWaitMs(raw) {
  if (raw === undefined || raw === '') return 20_000
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 20_000
  return Math.min(Math.max(Math.trunc(parsed), 0), 60_000)
}

// The newest check run of each suite stands at the SHA. Ties break on the id,
// because a re-run can start in the same second as the run it replaces. A payload
// that does not name its suite (an older caller or a fixture) falls back to the
// check name, which is the pre-#179 grouping.
function suiteKey(check) {
  const suite = check?.check_suite?.id
  if (suite !== undefined && suite !== null) return `suite:${suite}`
  return `name:${String(check?.name ?? REQUIRED_CONTEXT)}`
}

export function standingChecks(checkRuns) {
  const standing = new Map()
  for (const check of checkRuns ?? []) {
    const name = suiteKey(check)
    const current = standing.get(name)
    if (current === undefined) {
      standing.set(name, check)
      continue
    }
    const newer = startedAt(check) === startedAt(current)
      ? Number(check.id ?? 0) > Number(current.id ?? 0)
      : startedAt(check) > startedAt(current)
    if (newer) standing.set(name, check)
  }
  return [...standing.values()]
}

// The reds standing for one required context. Scoped per context on purpose: a red
// `pr-lint` is not a red `review-gate`, and reading one as the other is how a
// rejection would look already painted.
function redOfContext(completed, context) {
  return completed.filter((check) => check.name === context && check.conclusion !== 'success' && check.conclusion !== 'skipped')
}

// `expected` is the conclusion the tip deserves: 'success' from a PASS,
// 'failure' from a rejection.
//
// A rejection is satisfied by any completed red standing for `review-gate` at the
// SHA. When none stands yet, the newest repairable run of the gate workflow is
// re-run in full (`rerun`, all jobs): a rejection must be able to repaint a run that
// is currently green, and that is the only way. This path is idempotent — the re-run
// paints the red it was asked for, so a repeated rejection finds that red and writes
// nothing.
//
// A PASS re-runs, for every required context, each failed run of the workflow that
// owns that context whose job of that name failed (`run_attempt <=
// MAX_REPAIR_ATTEMPT`). One action repaints all of them. Every re-run raises
// `run_attempt`, so one failed run is re-run at most twice if the same PASS is
// posted twice (1 -> 2, then 2 -> 3); once it stands above the cap, a red it still
// owns is blocked on a new commit instead of another re-run. That bound is what
// makes this loop terminate. A red in a context with no repairable run behind it is
// reported, never passed silently: the tip is still blocked, and the caller must
// know that.
// #1425: `verdictRequired` is what separates the two sources of a missing
// `verdictAt`: `false` means this tier has no verdict at all (T0/T1 need no
// PASS), so there is nothing to compare a red against and no timestamp the
// caller could have supplied. It defaults to `true`, so every existing caller —
// and every test that passes only `verdictAt` — keeps the fail-closed answer.
export function repairPlan({ expected, checkRuns, runs, jobsFor, currentRunId, verdictAt, verdictRequired = true }) {
  const completed = standingChecks(checkRuns).filter((check) => check.status === 'completed')
  const reds = redOfContext(completed, REQUIRED_CONTEXT)

  if (expected === 'failure') {
    if (reds.length > 0) return { action: 'none', ids: [], reason: 'a failed review-gate already stands at this SHA' }
    const newest = [...repairable(runs, currentRunId)].sort(newestFirst)[0]
    if (newest === undefined) {
      // #1415: before saying the tip cannot be repainted, check whether the run
      // that will answer it is already in flight at this SHA. #1427: the context
      // is looked up by name, so the wait cannot drift to whichever spec sits at
      // index 0 when the table is reordered.
      const gateSpec = REPAIRABLE_CONTEXTS.find((spec) => spec.context === REQUIRED_CONTEXT)
      const live = liveGateRun(runs, gateSpec, currentRunId)
      if (live !== undefined) {
        return {
          action: 'wait',
          ids: [],
          reason: `run ${live.id} (attempt ${String(live.run_attempt ?? 0)}) is still ${String(live.status)} at this SHA; the result of that run decides again`,
        }
      }
      return { action: 'blocked', ids: [], reason: 'no Review gate run at this SHA can be re-run to paint a rejection' }
    }
    return { action: 'rerun', ids: [newest.id], reason: 'the rejection is not visible at the head SHA yet' }
  }

  const targets = []
  const repainted = []
  for (const spec of REPAIRABLE_CONTEXTS) {
    const failed = repairable(runs, currentRunId, spec)
      .filter((run) => isRedRunConclusion(run.conclusion))
      .filter((run) => (jobsFor(run.id) ?? []).some((job) => job.name === spec.context && isRedRunConclusion(job.conclusion)))
    if (failed.length === 0) continue
    repainted.push(spec.context)
    targets.push(...failed)
  }
  if (targets.length > 0) {
    const ids = [...targets].sort(newestFirst).map((run) => run.id)
    return { action: 'rerun', ids, reason: `a failed run of ${repainted.join(' and ')} at this SHA is still below attempt ${MAX_REPAIR_ATTEMPT + 1}` }
  }
  if (reds.length === 0) {
    for (const spec of REPAIRABLE_CONTEXTS) {
      if (spec.context === REQUIRED_CONTEXT) continue
      const contextReds = redOfContext(completed, spec.context)
      if (contextReds.length === 0) continue
      const red = newestCompletedAt(contextReds)
      // #1143: a run that is queued or running at this SHA has not painted
      // anything yet, but it is coming — so the tip is not "cannot be
      // repainted". Wait, write nothing, and let the run that settles it decide.
      const live = liveRunBehindRed(runs, spec, red, currentRunId)
      if (live !== undefined) {
        return {
          action: 'wait',
          ids: [],
          reason: `run ${live.id} of ${spec.workflowName} is still ${String(live.status)} and was created after the standing ${String(red?.conclusion ?? 'failed')} ${spec.context} (${String(red?.started_at ?? red?.completed_at ?? 'unknown time')}); the result of that run decides again`,
        }
      }
      // One refusal sentence for both dead ends: no run left to re-run inside the
      // cap, or no verdict timestamp to compare the red against. That is the
      // sentence this path answered with before it could repaint at all.
      const refusal = `a ${String(red?.conclusion ?? 'failed')} ${spec.context} still stands at this SHA and no completed ${spec.workflowName} run below attempt ${MAX_REPAIR_ATTEMPT + 1} can be re-run; a new commit is needed`
      return aboveCapPlan({
        spec,
        reds: contextReds,
        runs,
        jobsFor,
        currentRunId,
        verdictAt,
        noRunReason: refusal,
        uncomparableReason: refusal,
      })
    }
    return { action: 'none', ids: [], reason: 'no failed required check at this SHA' }
  }

  // The same above-cap boundary for the required context: #341's original shape,
  // now the shared implementation.
  return aboveCapPlan({
    spec: REPAIRABLE_CONTEXTS.find((candidate) => candidate.context === REQUIRED_CONTEXT),
    reds,
    runs,
    jobsFor,
    currentRunId,
    verdictAt,
    verdictRequired,
    noRunReason: 'a failed review-gate still stands at this SHA and no gate run behind it can be re-run; a new commit is needed',
  })
}
