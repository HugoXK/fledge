import type { GateChange, GateChangeError } from './lib/ci-freshness.d.mts'

/** The sweep's freshness decision for one published verdict, exported so a test can
 *  import the entrypoint and exercise the wiring (a missing import in an entry is
 *  invisible to lib-level tests). */
export function judgedRefusal(input: {
  summary: unknown
  gate: GateChange | GateChangeError | null
  contains?: (ancestor: string, descendant: string) => boolean
}): string | null

/** Owner item 6: the deferral line when the publisher owns this head, else null.
 *  A head with a finished `CI` run is the publisher's to answer, and the sweep's
 *  red would be permanent there (#1763). */
export function sweepDeferral(input?: { ciCompleted?: boolean; publisherPending?: boolean }): string | null
