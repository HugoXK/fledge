// Types for the pure repair planner, so the TypeScript suite can unit-test the
// invariant directly instead of only through the CLI.
export declare const REQUIRED_CONTEXT: string
export declare const MAX_REPAIR_ATTEMPT: number

// One required context and the single workflow whose re-run repaints it (#770).
export interface RepairableContext {
  context: string
  workflowName: string
  workflowPath: string
}

export declare const REPAIRABLE_CONTEXTS: RepairableContext[]

// #1760: the context the comment job repaints. Not a member of
// REPAIRABLE_CONTEXTS: its check is decided by the comment timeline, not by a
// verdict, so the repair planner must never re-run it on a PASS.
export declare const APPROVAL_LINE_CONTEXT: RepairableContext

// Newest completed run of that workflow at the head, current run excluded.
export declare function approvalLineRunsToRerun(runs: GateWorkflowRun[], currentRunId?: string): GateWorkflowRun[]

export type ApprovalLinePlan =
  | { action: 'rerun'; runId: number | string; attempt: number; reason: string }
  | { action: 'wait'; reason: string }
  | { action: 'none'; reason: string }

export declare function approvalLineRepaintPlan(runs: GateWorkflowRun[], currentRunId?: string): ApprovalLinePlan

export interface GateCheckRun {
  id?: number | string
  name: string
  status: string
  conclusion: string | null
  started_at?: string
  completed_at?: string
  check_suite?: { id?: number | string }
}

export interface GateWorkflowRun {
  id: number | string
  run_attempt: number | string
  status?: string
  conclusion: string | null
  created_at?: string
  // What `ownsContext` reads: the runs API reports both, and a renamed workflow
  // keeps its path.
  name?: string
  path?: string
  // Read by the above-cap fallback, which matches a standing red to the run whose
  // suite painted it.
  check_suite_id?: number | string
}

export interface GateJob {
  name: string
  conclusion: string | null
}

// #1427: a discriminated union, so `repaint`'s own fields are readable after the
// action narrows instead of being invisible to the TypeScript caller that the
// runtime already hands them to. `scripts/gate-repair.mjs` reads `plan.attempt`
// only inside the `repaint` branch, which is exactly the shape encoded here.
export type RepairPlan =
  | { action: 'rerun'; ids: Array<number | string>; reason: string }
  | { action: 'none'; ids: Array<number | string>; reason: string }
  | { action: 'blocked'; ids: Array<number | string>; reason: string }
  | { action: 'wait'; ids: Array<number | string>; reason: string }
  | {
    action: 'repaint'
    ids: Array<number | string>
    /** The run above the attempt cap that the plan repaints. */
    runId: number | string
    /** That run's `run_attempt`, so the log names the attempt it repaints. */
    attempt: number
    reason: string
  }

export type RepairPlanAction = RepairPlan['action']

// #1427: the spec is optional so the existing callers stay on the required
// context; a caller judging another context passes its own spec.
export declare function isGateRun(run: GateWorkflowRun, spec?: RepairableContext): boolean

export declare function isRepairCandidate(run: GateWorkflowRun, currentRunId?: string): boolean

export declare function isRepairCandidateFor(run: GateWorkflowRun, spec: RepairableContext, currentRunId?: string): boolean

export declare function isRepairCandidateForAny(run: GateWorkflowRun, currentRunId?: string): boolean

export declare function isBlockingCandidateForAny(run: GateWorkflowRun, currentRunId?: string): boolean

export declare function standingChecks(checkRuns: GateCheckRun[]): GateCheckRun[]

export declare function repairPlan(input: {
  expected: 'success' | 'failure'
  checkRuns: GateCheckRun[]
  runs: GateWorkflowRun[]
  jobsFor: (runId: number | string) => GateJob[]
  currentRunId?: string
  // The newest verdict's timestamp. Three readers: the above-cap `blocked` reason
  // (#341), the repaint boundary, and the PASS path's `wait`. The rejection path's
  // wait (#1415) does not read it — that path has no red to bound a wait by, so a
  // live `Review gate` run at the SHA decides whenever it was created.
  verdictAt?: string
  // #1425: `false` means this tier needs no verdict at all (T0/T1), so an
  // above-cap red has no standing decision to be ordered against. Absent means
  // required, which keeps the fail-closed answer every earlier caller got.
  verdictRequired?: boolean
}): RepairPlan

// #1489: the bounded wait before the second snapshot read. Read from
// `GATE_REPAIR_REREAD_MS`; absent or unparseable means the 20 s default, and the
// answer is always an integer inside `[0, 60000]`.
export declare function rereadWaitMs(raw: string | undefined): number
