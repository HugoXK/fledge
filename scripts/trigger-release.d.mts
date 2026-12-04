export interface DispatchReleaseInput {
  repo: string
  token: string
  ref?: string
  workflow?: string
  /** Injected for a deterministic proof in tests; defaults to the wall clock. */
  clock?: () => string
  fetchImpl?: (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>
}

export interface DispatchReleaseResult {
  ok: true
  at: string
  repo: string
  workflow: string
  ref: string
}

/** One run as the check reads it: the event is what tells the slot from the
 * scheduled fallback. */
export interface ReleaseRun {
  id: number
  event: string
  createdAt: string
  conclusion: string | null
}

export interface DispatchRunProof extends ReleaseRun {}

export interface DispatchProof extends DispatchReleaseResult {
  run: DispatchRunProof | null
}

/** #881: no request was made, because the clock had not reached the day's
 * `12:00Z Friday` boundary yet. */
export interface DispatchRefusal {
  ok: false
  reason: string
  at: string
  boundary: string
  repo: string
  workflow: string
  ref: string
  run: null
}

export type DispatchWithProofResult = DispatchProof | DispatchRefusal

export interface DispatchWindow {
  dispatch: boolean
  boundary: string
  reason: string
}

export interface ReleaseSlotVerdict {
  state: 'slot-dispatched' | 'slot-future' | 'slot-pending' | 'slot-late' | 'slot-missed'
  event: string | null
  boundary: string
  deadline: string
  run: ReleaseRun | null
}

export function dispatchRelease(input: DispatchReleaseInput): Promise<DispatchReleaseResult>
export function readReleaseRuns(input: DispatchReleaseInput & { sinceIso?: string }): Promise<ReleaseRun[]>
/** #1325: one page of runs inside `[sinceIso, untilIso)`, plus whether that page
 * can be the whole window. `complete: false` is a truncated read, which the
 * caller must refuse to answer from. */
export function readReleaseWindow(input: DispatchReleaseInput & { sinceIso?: string; untilIso?: string }): Promise<{ runs: ReleaseRun[]; complete: boolean }>
export function dispatchWithProof(input: DispatchReleaseInput): Promise<DispatchWithProofResult>
export function dispatchWindow(now: string): DispatchWindow
export function slotWindow(now: string): { boundary: string; deadline: string }
/** #1325: the boundary comes from `slot` when the caller names one, otherwise
 * from `slotFor(now).slot`; `deadlineMinutes` stays declared because it is the
 * five-minute promise the existing callers and this type already carry. */
export function releaseSlotVerdict(input: { runs: ReleaseRun[]; now: string; slot?: string; deadlineMinutes?: number }): ReleaseSlotVerdict
export interface SlotBounds {
  slotMs: number
  boundary: string
  deadline: string
  readFrom: string
  readUntil: string
}
export function slotBounds(slot: string): SlotBounds
export const SLOT_EXIT_CODES: Record<ReleaseSlotVerdict['state'], 0 | 1 | 2>
/** The `--check-slot` read for one slot: the stdout payload and exit code, or a
 * `message` when the slot could not be judged at all (exit 2). */
export function checkSlot(input: { repo?: string; token: string; now?: string; slot?: string; fetchImpl?: DispatchReleaseInput['fetchImpl'] }): Promise<{
  exitCode: 0 | 1 | 2
  payload: { state: ReleaseSlotVerdict['state']; boundary: string; deadline: string; event: string | null; run: number | null } | null
  verdict: ReleaseSlotVerdict | null
  recovery: string | null
  message: string | null
}>

/** #1374: the recovery a failing verdict can act on, or null when the verdict
 * is not a failure. A re-run cannot fill a closed slot, so the line names the
 * path that does. */
export function slotRecovery(verdict: ReleaseSlotVerdict | null | undefined): string | null
