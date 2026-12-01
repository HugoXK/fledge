// Types for the JS failure-record planner in release-failure.mjs, so the
// TypeScript test suite can import it under `tsc --noEmit` without allowJs.

export interface ReleaseFailureComment {
  body?: string | null
}

export type ReleaseState = 'present' | 'absent' | 'unreadable'

export type ReleaseFailureDecision = 'post' | 'skip' | 'refuse'

export interface ReleaseFailureInput {
  tag?: string | null
  commit?: string | null
  /** The failing step's name; an empty value is recorded as the unknown-step sentence. */
  failingStep?: string | null
  /** What `GET /releases/tags/{tag}` answered, classified by `release-lookup.mjs`. */
  releaseState?: ReleaseState | string | null
  /** The run that failed, so a reader of the record can open it. */
  runUrl?: string | null
  /** The `#80` comment list, or raw bodies in a fixture. */
  comments?: Array<ReleaseFailureComment | string> | null
}

export interface ReleaseFailurePlan {
  decision: ReleaseFailureDecision
  marker: string
  body: string
  reason: string
}

export const RELEASE_FAILURE_MARKER_PREFIX: string
export const RELEASE_FAILURE_UNKNOWN_STEP: string
export const RELEASE_FAILURE_GATE_STEPS: string[]

export function releaseFailureMarker(tag: string): string

export function reportedReleaseFailureTags(comments?: Array<ReleaseFailureComment | string> | null): string[]

export function planReleaseFailure(input?: ReleaseFailureInput): ReleaseFailurePlan
