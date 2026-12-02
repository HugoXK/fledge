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
export const RELEASE_DECISIONS = ['pushed', 'declined-no-fragments', 'blocked-missing-ci-ok', 'failed']

/** The values that may conclude `success`; every other value reds the run. */
const GREEN_DECISIONS = new Set(['pushed', 'declined-no-fragments'])

/** The step conclusion a decision must produce. */
export function conclusionFor(decision) {
  if (!RELEASE_DECISIONS.includes(decision)) throw new Error(`unknown release decision: ${String(decision)}`)
  return GREEN_DECISIONS.has(decision) ? 'success' : 'failure'
}

/**
 * Decide what this run reports, from the drive's action and the planner's plan.
 *
 * `action` is `decideWithCiRetry`'s answer (`open-pr`, `enqueue`, `wait-ci`,
 * `report-blocked`, `none`). A plan that says `shouldRelease: false` is a decline
 * before anything else is read, because that answer is the planner's and not the
 * drive's.
 */
export function decideRelease({ action = '', plan = null } = {}) {
  const reason = typeof plan?.reason === 'string' ? plan.reason : ''
  if (plan !== null && typeof plan === 'object' && plan.shouldRelease === false) {
    return { decision: 'declined-no-fragments', reason: reason === '' ? 'the planner declined: nothing to release' : reason }
  }
  const verb = String(action)
  if (verb === 'open-pr') return { decision: 'pushed', reason: 'the release pull request was opened for this slot' }
  if (verb === 'enqueue') return { decision: 'pushed', reason: 'the slot already has its release pull request, and this run enqueued it' }
  if (verb === 'wait-ci') {
    return { decision: 'blocked-missing-ci-ok', reason: 'the rule was met but no `ci-ok` conclusion settled on the tip to release' }
  }
  return { decision: 'failed', reason: reason === '' ? `the drive refused with action \`${verb === '' ? '(none)' : verb}\`` : reason }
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
