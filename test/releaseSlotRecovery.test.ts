import test from 'node:test'
import assert from 'node:assert/strict'

import { releaseSlotVerdict, slotRecovery } from '../scripts/trigger-release.mjs'

// #1374: the slot check reads one five-minute window, so telling an operator to
// re-run it is an instruction that cannot succeed — the two 16:07Z retries on
// 2026-11-30 are the evidence. The verdict stays strict (`slot-late` is a
// failure by the 2026-11-30 ruling); what changes is that the check now prints
// the recovery that can close the red.
//
// ADR 0030 moved the slot to Friday 12:00Z, so the fixtures are a Friday.

const SLOT_DAY = '2026-11-27'
const LATE_RUN = { id: 46248586463, event: 'schedule', createdAt: `${SLOT_DAY}T19:40:45.000Z`, conclusion: 'success' }

test('a late slot names the closed window and the schedule that clears it', () => {
  const verdict = releaseSlotVerdict({ runs: [LATE_RUN], now: `${SLOT_DAY}T20:12:02.000Z` })
  assert.equal(verdict.state, 'slot-late', 'the strict reading stands: a late slot is still a failure')
  const recovery = slotRecovery(verdict)
  assert.ok(recovery !== null)
  assert.match(recovery, /^release-slot-recovery: /)
  assert.match(recovery, /cannot pass/, 'the operator is told why a re-run is not the fix')
  assert.match(recovery, /12:10Z Friday schedule/, 'and which run clears main')
  assert.match(recovery, new RegExp(String(verdict.boundary).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the closed window is named with its boundary')
})

test('a missed slot names the catch-up dispatch', () => {
  const verdict = releaseSlotVerdict({ runs: [], now: `${SLOT_DAY}T20:12:02.000Z` })
  assert.equal(verdict.state, 'slot-missed')
  const recovery = slotRecovery(verdict)
  assert.ok(recovery !== null)
  assert.match(recovery, /catch-up dispatch/)
  assert.match(recovery, /13:00Z Friday/, 'the recovery names the cron that is the catch-up, not a promise the watchdog cannot keep')
  assert.match(recovery, /cannot pass/)
})

test('the two non-failing states print no recovery line', () => {
  const dispatched = releaseSlotVerdict({
    runs: [{ id: 1, event: 'workflow_dispatch', createdAt: `${SLOT_DAY}T12:00:04.000Z`, conclusion: null }],
    now: `${SLOT_DAY}T12:10:00.000Z`,
  })
  assert.equal(dispatched.state, 'slot-dispatched')
  assert.equal(slotRecovery(dispatched), null)

  const pending = releaseSlotVerdict({ runs: [], now: `${SLOT_DAY}T12:01:00.000Z` })
  assert.equal(pending.state, 'slot-pending')
  assert.equal(slotRecovery(pending), null, 'a slot still inside its deadline has nothing to recover')

  assert.equal(slotRecovery(null), null)
})
