// Types for the required-context repair planner (#1416), so the TypeScript
// suite builds fixtures and runs the same decision code the entry uses.
export interface RepairRequirement {
  context?: string
  appId?: number
  // The app the branch protection names for this context. A suite from another
  // app is never evidence about this context.
  app_id?: number
}

export interface RepairCheckRun {
  id?: number
  name?: string
  status?: string
  conclusion?: string | null
  suiteId?: number
  startedAt?: string
}

export interface RepairCheckSuite {
  id?: number
  appId?: number
  status?: string
  conclusion?: string | null
  createdAt?: string
}

export interface RepairWorkflowRun {
  id?: number
  name?: string
  path?: string
  event?: string
  status?: string
  conclusion?: string | null
  createdAt?: string
  suiteId?: number
}

export interface RepairInput {
  head?: string
  required?: RepairRequirement[]
  checkRuns?: RepairCheckRun[]
  suites?: RepairCheckSuite[]
  runs?: RepairWorkflowRun[]
}

export type RepairState =
  | 'ok'
  | 'absent'
  | 'pending'
  | 'superseded'
  | 'no-conclusion'
  | string

export interface RepairDecision {
  context: string
  state: RepairState
  suiteId?: number
  runId?: number
}

export interface RepairPlan {
  decisions: RepairDecision[]
  repairs: Array<{ context: string; runId: number; suiteId: number }>
  blocked: Array<{ context: string; state: RepairState }>
  // A rerun is already queued at the head: not blocked, but not `ok` either.
  waiting: Array<{ context: string; state: RepairState }>
}

export declare function planRequiredCheckRepair(input?: RepairInput): RepairPlan
