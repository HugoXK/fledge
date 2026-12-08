// #1760: which `Approval line` run the comment job re-runs.
//
// `approval-line` is judged from the comment timeline (`#1503`), and a comment
// starts no pull request run at all: the workflow's triggers are `pull_request`
// (`opened`, `synchronize`, `reopened`, `ready_for_review`) and `merge_group`
// only. A row posted on an already-red tip therefore produced no run, the check
// stayed red at the head, and the merge waited on nothing (`#1758`, 90 minutes
// lost).
//
// The comment job repaints that head by re-running this workflow's newest
// completed run there: the same event shape answers again, and the re-run reads
// the whole timeline, which is where the new row is. One re-run covers every
// comment posted before it started.
//
// Pure: the caller supplies the runs it read at the head. Three answers, and the
// caller writes only on the first:
//
//   - `rerun`  — a completed run of that workflow exists at the head. Re-run the
//                newest one.
//   - `busy`   — the newest run of that workflow at the head is still executing.
//                A re-run of a live run is refused with a 409, and the live run
//                publishes its own conclusion for the comment that woke this
//                job, so writing nothing is correct.
//   - `absent` — no run of that workflow exists at this head, so there is no
//                event shape to replay and nothing this job can do; the next
//                pull request trigger paints the check. A red at a head always
//                has a run behind it, so this is a fresh head, not a stuck one.
//
// No attempt cap: `MAX_REPAIR_ATTEMPT` bounds the automatic gate repair, where a
// re-run raises `run_attempt` with nobody in the way. Every re-run here is
// started by a person posting a comment, so a cap would refuse the third
// correction of an approval row and leave the tip blocked — the dead end this
// card removes.
export const APPROVAL_LINE_CONTEXT = {
  context: 'approval-line',
  workflowName: 'Approval line',
  workflowPath: '.github/workflows/approval-line.yml',
}

// A run belongs to a context's workflow by name or by path: both are what the
// runs API reports, and a renamed workflow keeps its path.
function ownsContext(run) {
  return run?.name === APPROVAL_LINE_CONTEXT.workflowName || run?.path === APPROVAL_LINE_CONTEXT.workflowPath
}

// Same set `scripts/lib/gate-repair.mjs` reads for a live run. Kept here rather
// than imported so this module stays free of the repair planner's state: the
// comment path must not consult a verdict.
const LIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'pending', 'waiting', 'requested'])

function isLiveRun(run) {
  return LIVE_RUN_STATUSES.has(String(run?.status ?? ''))
}

function newestFirst(a, b) {
  return Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0)
}

export function approvalLineRepaintPlan(runs, currentRunId) {
  const ours = (runs ?? []).filter((run) => ownsContext(run) && String(run.id) !== String(currentRunId ?? ''))
  const newest = ours.filter((run) => run?.status === 'completed').sort(newestFirst)[0]
  if (newest !== undefined) {
    return {
      action: 'rerun',
      runId: newest.id,
      attempt: Number(newest.run_attempt ?? 0),
      reason: `run ${newest.id} (attempt ${String(newest.run_attempt ?? 0)}) is the newest completed run of ${APPROVAL_LINE_CONTEXT.workflowName} at this head`,
    }
  }
  const live = ours.filter((run) => isLiveRun(run)).sort(newestFirst)[0]
  if (live !== undefined) {
    return {
      action: 'busy',
      reason: `run ${live.id} of ${APPROVAL_LINE_CONTEXT.workflowName} is still ${String(live.status)} at this head; its own conclusion answers the comment that woke this job`,
    }
  }
  return {
    action: 'absent',
    reason: `no ${APPROVAL_LINE_CONTEXT.workflowName} run exists at this head, so there is no run to re-run`,
  }
}
