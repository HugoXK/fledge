import type { GateChange, GateChangeError } from './lib/ci-freshness.d.mts'

/** The sweep's freshness decision for one published verdict, exported so a test can
 *  import the entrypoint and exercise the wiring (a missing import in an entry is
 *  invisible to lib-level tests). */
export function judgedRefusal(input: {
  summary: unknown
  gate: GateChange | GateChangeError | null
  contains?: (ancestor: string, descendant: string) => boolean
}): string | null

/** Owner item 6: recompute a stale head's verdict under the default branch's
 *  current gate. Pure over the facts the caller fetched, and exported so an
 *  entry-level test drives the real step (a lib-only test cannot see a missing
 *  import in the entry). `payload` is the check-run body to publish; `refusal`
 *  names why none could be built, and the sweep then keeps today's refusal. */
export function recomputeVerdict(input: {
  run: Record<string, unknown> | null
  jobs: unknown[]
  baseWorkflow: string
  headWorkflow: string
  policy: { requiredHash: string; gateSha: string; text: string }
}): {
  payload: {
    name: string
    head_sha: string
    status: string
    conclusion: string
    started_at: string
    output: { title: string; summary: string }
  } | null
  refusal: string | null
}
