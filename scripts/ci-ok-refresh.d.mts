import type { GateChange, GateChangeError } from './lib/ci-freshness.d.mts'
import type { GateChanges } from './lib/ciChanges.d.mts'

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
 *  import in the entry). `changes` is the classified diff and is required: the
 *  evaluator forgives a skipped conditional job only when its category flag is
 *  false, so an all-true guess would redden every legitimately skipped job.
 *  `payload` is the check-run body to publish; `refusal` names why none could be
 *  built, and the sweep then keeps today's refusal. */
export function recomputeVerdict(input: {
  run: Record<string, unknown> | null
  jobs: unknown[]
  baseWorkflow: string
  headWorkflow: string
  policy: { requiredHash: string; gateSha: string; text: string }
  changes: GateChanges | null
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

/** The gate categories of the compare API's file list, classified by the same
 *  `classifyChanges` the CI job uses. A null `changes` is a refusal: an
 *  unclassifiable diff keeps today's fail-closed red. */
export function changesFromCompare(body: unknown): {
  changes: GateChanges | null
  refusal: string | null
}

/** Candidate runs worth re-judging, newest first, with the publisher's
 *  `skipReason` filter applied (a cancelled run is superseded, a run whose base
 *  the merge removed has no candidate). Exported so the entry test drives the
 *  skip decision without an API stub. */
export function judgeableRuns(
  runs: unknown[],
  mergedFor?: (run: Record<string, unknown>) => Promise<unknown>,
): Promise<Record<string, unknown>[]>
