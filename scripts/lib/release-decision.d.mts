// Types for the release-decision module, so the TypeScript suite can run the
// same decision code the `Decide` step runs (#1432).
export type ReleaseDecision = 'pushed' | 'declined-no-fragments' | 'preview' | 'blocked-missing-ci-ok' | 'failed'

export interface ReleasePlanShape {
  shouldRelease?: boolean
  reason?: string
}

export interface ReleaseDecisionRecord {
  decision: ReleaseDecision
  reason: string
}

export interface ReleaseDecisionReadOk {
  ok: true
  decision: ReleaseDecision
  shouldRelease: boolean
  ciOkReads: string[]
  reason: string
}

export interface ReleaseDecisionReadError {
  ok: false
  error: string
}

export const RELEASE_DECISIONS: ReleaseDecision[]
export function conclusionFor(decision: string): 'success' | 'failure'
export function decideRelease(input?: {
  action?: string
  plan?: ReleasePlanShape | null
  reason?: string
  dryRun?: boolean
}): ReleaseDecisionRecord
export function readReleaseDecision(payload: unknown): ReleaseDecisionReadOk | ReleaseDecisionReadError
