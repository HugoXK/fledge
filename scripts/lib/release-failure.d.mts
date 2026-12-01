// Types for the JS failure-record planner in release-failure.mjs, so the
// TypeScript test suite can import it under `tsc --noEmit` without allowJs.

export interface ReleaseFailureComment {
  body?: string | null
}

export interface ReleaseFailureInput {
  tag?: string | null
  commit?: string | null
  failingStep?: string | null
  /** The `#80` comment list, or raw bodies in a fixture. */
  comments?: Array<ReleaseFailureComment | string> | null
}

export interface ReleaseFailurePlan {
  post: boolean
  marker: string
  body: string
  reason: string
}

export const RELEASE_FAILURE_MARKER_PREFIX: string
export const RELEASE_FAILURE_UNKNOWN_STEP: string

export function releaseFailureMarker(tag: string): string

export function reportedReleaseFailureTags(comments?: Array<ReleaseFailureComment | string> | null): string[]

export function planReleaseFailure(input?: ReleaseFailureInput): ReleaseFailurePlan
