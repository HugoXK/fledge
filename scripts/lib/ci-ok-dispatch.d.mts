// Types for the manual recompute entry (#1769). The workflow names a head; this
// module decides whether it is judged and which run the verdict comes from.
export interface PullLike {
  number?: number
  state?: string
  head?: { sha?: string; repo?: { full_name?: string } | null }
}

export interface RunLike {
  id?: number
  path?: string
  status?: string
  conclusion?: string | null
  run_started_at?: string
  created_at?: string
}

export const CI_WORKFLOW_PATH: string

export function headRefusal(input: { head: unknown; repository: unknown; pulls: unknown }): string | null
export function runTarget(input: { head: string; runs: unknown }): { runId: number; superseded: boolean } | { refusal: string }
export function actorRefusal(input: { actor: unknown; owner: unknown; permission: unknown }): string | null
