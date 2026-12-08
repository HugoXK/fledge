// Types for the check-freshness comparison (#1338), so the TypeScript suite can
// read the exported rule without running the sweep.
export interface GateChange {
  commit: string
  at: string
  path: string
}

export interface GateChangeError {
  error: string
}

export const GATE_PATHS: string[]

/** The recovery paths the refusal summary and docs/autonomous-dev.md name (#1719). */
export const RECOVERY_PATHS: string[]

/** The sentence that closes a refusal summary; it names every RECOVERY_PATHS entry. */
export const RECOVERY_SUMMARY: string

export function freshnessRefusal(input: {
  checkName?: string
  startedAt?: string | null
  base?: GateChange | GateChangeError | null
  /** The base the run was judged against; the verdict carries it. */
  judgedBase?: string
  /** Whether `ancestor` is contained in `descendant`; throws when it cannot tell. */
  contains?: (ancestor: string, descendant: string) => boolean
}): string | null

export function parseGateChange(log: string): GateChange | null

export function freshnessPayload(input: {
  headSha: string
  policy: { text: string }
  refusal: string
}): {
  name: string
  head_sha: string
  status: string
  conclusion: string
  output: { title: string; summary: string }
}
