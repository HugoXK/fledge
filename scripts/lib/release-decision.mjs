#!/usr/bin/env node
// What a `daily-release` run decided, in a value the run writes itself (#1432).
//
// The slot's silence had one cause that a reader could not name: a run whose
// plan said `shouldRelease: true` could skip every write and still conclude
// `success`, so the watchdog below it had to guess whether the gate was never
// asked or the planner declined. The guess is removed at the writer: the
// `Decide` step computes one of four values, records it in `release-decision.json`
// and reds the run unless that value means "the slot got what it was owed".
//
// The closed set, and what each one means for the slot:
//   - `pushed` — the run opened the release pull request, or found it open and
//     enqueued it. The slot has its release in flight; green.
//   - `declined-no-fragments` — the planner's own answer: nothing worth a
//     release tonight. The only other green value.
//   - `blocked-missing-ci-ok` — the rule was met but the drive waited for a
//     `ci-ok` read that never settled. Not a decline: a gate that was never
//     asked. Red.
//   - `preview` — a manual dry run: the drive computed what it would have done
//     and wrote nothing, because that is what the operator asked for. Green.
//   - `failed` — the drive refused for any other reason (an orphan branch, a
//     release pull request that is not the mechanical one, an unreadable plan).
//     Red.
//
// A fifth value is a contract change: add it here, to `conclusionFor` and to the
// decision table in `test/releaseDecision.test.ts` in the same pull request.
//
// Pure: no clock, no network, no filesystem. The workflow passes its drive
// result and the planner's plan; the tests pass the same shapes.

/** The closed vocabulary a `daily-release` run may report. */
export const RELEASE_DECISIONS = ['pushed', 'declined-no-fragments', 'preview', 'blocked-missing-ci-ok', 'failed']

/** The values that may conclude `success`; every other value reds the run. */
const GREEN_DECISIONS = new Set(['pushed', 'declined-no-fragments', 'preview'])

/** The step conclusion a decision must produce. */
export function conclusionFor(decision) {
  if (!RELEASE_DECISIONS.includes(decision)) throw new Error(`unknown release decision: ${String(decision)}`)
  return GREEN_DECISIONS.has(decision) ? 'success' : 'failure'
}

/**
 * Decide what this run reports, from the drive's action, the planner's plan and
 * the drive's own reason.
 *
 * The order matters, and each step is a case a green preview or a stale decline
 * was recorded for before (#1480):
 *   1. the drive's refusal beats the planner's decline, because the drive sees
 *      states the plan cannot (`report-blocked` for an orphan branch);
 *   2. a wait that hit its bound is `blocked-missing-ci-ok`, never a decline and
 *      never a silent refusal — `decideWithCiRetry` names that bound
 *      `ci-ok-unsettled`;
 *   3. the planner's decline is the planner's answer, recorded as such;
 *   4. a manual dry run writes nothing on purpose, so it is `preview`, not a red;
 * then the two actions that mean the slot has its release.
 *
 * `reason` is the drive's sentence when it has one: the record explains the run
 * without the reader having to open the workflow log.
 */
export function decideRelease({ action = '', plan = null, reason = '', dryRun = false } = {}) {
  const verb = String(action)
  const driveReason = typeof reason === 'string' ? reason : ''
  const plannerReason = typeof plan?.reason === 'string' ? plan.reason : ''
  if (verb === 'report-blocked') {
    return { decision: 'failed', reason: driveReason === '' ? 'the drive refused to act on this slot' : driveReason }
  }
  if (verb === 'wait-ci' || verb === 'ci-ok-unsettled') {
    return {
      decision: 'blocked-missing-ci-ok',
      reason: driveReason === '' ? 'the rule was met but no `ci-ok` conclusion settled on the tip to release' : driveReason,
    }
  }
  if (plan !== null && typeof plan === 'object' && plan.shouldRelease === false) {
    return { decision: 'declined-no-fragments', reason: plannerReason === '' ? 'the planner declined: nothing to release' : plannerReason }
  }
  if (verb === 'open-pr') return { decision: 'pushed', reason: 'the release pull request was opened for this slot' }
  if (verb === 'enqueue') return { decision: 'pushed', reason: 'the slot already has its release pull request, and this run enqueued it' }
  if (dryRun === true) {
    return { decision: 'preview', reason: driveReason === '' ? 'a manual dry run recorded the action it would have taken and wrote nothing' : driveReason }
  }
  return { decision: 'failed', reason: driveReason === '' ? `the drive refused with action \`${verb === '' ? '(none)' : verb}\`` : driveReason }
}

/**
 * Read the decision a `daily-release` run recorded. Never defaults to a value:
 * a missing or malformed record is a named error, because "we could not tell"
 * must not read as "the planner declined".
 *
 * Returns `{ ok: true, decision, shouldRelease, ciOkReads, reason }` or
 * `{ ok: false, error: 'decision-invalid: <field>' }`.
 */
export function readReleaseDecision(payload) {
  if (payload === null || payload === undefined) return { ok: false, error: 'decision-invalid: artifact' }
  if (typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, error: 'decision-invalid: decision' }
  const record = payload
  if (!RELEASE_DECISIONS.includes(record.decision)) return { ok: false, error: 'decision-invalid: decision' }
  if (typeof record.shouldRelease !== 'boolean') return { ok: false, error: 'decision-invalid: shouldRelease' }
  if (!Array.isArray(record.ciOkReads)) return { ok: false, error: 'decision-invalid: ciOkReads' }
  return {
    ok: true,
    decision: record.decision,
    shouldRelease: record.shouldRelease,
    ciOkReads: record.ciOkReads.map((entry) => String(entry)),
    reason: typeof record.reason === 'string' ? record.reason : '',
  }
}
