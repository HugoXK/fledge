// Types for the comment-path repaint selector (#1760).
export interface ApprovalLineContext {
  context: string
  workflowName: string
  workflowPath: string
}

export declare const APPROVAL_LINE_CONTEXT: ApprovalLineContext

export interface ApprovalLineRun {
  id: number | string
  run_attempt: number | string
  status?: string
  conclusion: string | null
  created_at?: string
  // What `ownsContext` reads: the runs API reports both, and a renamed workflow
  // keeps its path.
  name?: string
  path?: string
}

export type ApprovalLinePlan =
  | { action: 'rerun'; runId: number | string; attempt: number; reason: string }
  | { action: 'busy'; reason: string }
  | { action: 'absent'; reason: string }

// `currentRunId` is the comment job's own run id, so a manual run can never
// select itself.
export declare function approvalLineRepaintPlan(runs: ApprovalLineRun[], currentRunId?: string): ApprovalLinePlan
