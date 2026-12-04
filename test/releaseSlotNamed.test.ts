import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SLOT_EXIT_CODES,
  checkSlot,
  dispatchWindow,
  readReleaseWindow,
  releaseSlotVerdict,
  slotRecovery,
} from '../scripts/trigger-release.mjs'

// #1325 on the weekly slot (#1532): the slot proof must be askable about a
// *named* slot from any clock. Before this, `releaseSlotVerdict` placed its window
// from the UTC day of `now`, so a tick before the boundary judged an unborn slot,
// a host clock running ahead (#758) could read a real dispatch as absent, and a
// past slot could not be re-read at all. These cases pin the one rule: the window
// comes from the slot, never from the caller's clock; a named slot that has not
// opened is `slot-future` (exit 2, no judgement), never a failure and never a pass.
//
// The slot is Friday 12:00Z (ADR 0030), so every instant below is a Friday noon
// or a reading placed around one.

const WEEK = 7 * 24 * 60 * 60 * 1000

/** One `daily-release` run, as the reader returns it. */
function run(id: number, event: string, createdAt: string, conclusion: string | null = 'success') {
  return { id, event, createdAt, conclusion }
}

const SLOT_W0 = '2026-11-20T12:00:00.000Z'
const SLOT_W1 = '2026-11-27T12:00:00.000Z'
const SLOT_W2 = '2026-12-04T12:00:00.000Z'

// A reading on Friday 2026-12-04 at 10:18:05Z is before this week's boundary, so
// it judges 11-27. The 11-27 window holds four runs; the fill is the earliest.
const RUN_11_28_0341 = run(46104072221, 'push', '2026-11-28T03:41:42.000Z')
const RUN_11_28_0400 = run(46105489136, 'push', '2026-11-28T04:00:28.000Z')
const RUN_11_29_0938 = run(46131414824, 'schedule', '2026-11-29T09:38:27.000Z')
const RUN_11_29_1058 = run(46137663448, 'schedule', '2026-11-29T10:58:42.000Z')
const READS_W1 = [RUN_11_29_1058, RUN_11_29_0938, RUN_11_28_0400, RUN_11_28_0341]

function fakeFetch(answers: Array<{ status: number; body?: string }>) {
  const calls: string[] = []
  let index = 0
  return {
    calls,
    async fetchImpl(url: string) {
      calls.push(url)
      const answer = answers[Math.min(index, answers.length - 1)]
      index += 1
      return {
        ok: (answer?.status ?? 500) >= 200 && (answer?.status ?? 500) < 300,
        status: answer?.status ?? 500,
        text: async () => answer?.body ?? '',
      }
    },
  }
}

function runsPage(runs: Array<{ id: number; event: string; createdAt: string; conclusion: string | null }>) {
  return {
    status: 200,
    body: JSON.stringify({
      workflow_runs: runs.map((entry) => ({ id: entry.id, event: entry.event, created_at: entry.createdAt, conclusion: entry.conclusion })),
    }),
  }
}

test('#1325 AC1.1 — a reading before the boundary names the previous slot, and names the earliest run in it', () => {
  const early = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T10:18:05.000Z' })
  assert.equal(early.boundary, SLOT_W1, 'a Friday tick before noon still judges the previous Friday slot')
  assert.equal(early.state, 'slot-late', 'a run landed inside the previous slot, so it is late rather than missed')
  assert.equal(early.run?.id, 46104072221, 'the fill is the earliest run in the window, not the newest')
  assert.equal(early.event, 'push')

  const afternoon = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T15:32:28.000Z' })
  assert.equal(afternoon.boundary, SLOT_W2, 'the afternoon reading keeps its own slot boundary')
  assert.equal(afternoon.state, 'slot-missed', 'the 11-28 runs land before 11:55Z on 12-04, so they cannot fill the 12-04 slot')
})

test('#1325 AC1.2 — the dispatch guard does not move (#881 anti-regression)', () => {
  for (const reading of ['2026-12-04T10:18:05.000Z', '2026-12-04T11:32:00.000Z', '2026-12-04T11:59:59.000Z']) {
    const window = dispatchWindow(reading)
    assert.equal(window.dispatch, false, `${reading} must not dispatch`)
    assert.match(window.reason, /^before-boundary: /)
  }
  // Another weekday is a deliberate manual cut and stays allowed.
  assert.equal(dispatchWindow('2026-12-02T09:00:00.000Z').dispatch, true)
})

test('#1325 AC3 row 1 — a dispatch decides before the clock does, including at S − 2s', () => {
  const kept = releaseSlotVerdict({
    runs: [run(9101, 'workflow_dispatch', '2026-12-04T12:00:04.000Z', null)],
    now: '2026-12-04T12:10:00.000Z',
  })
  assert.equal(kept.state, 'slot-dispatched')
  assert.equal(kept.run?.id, 9101)

  const twoSecondsEarly = releaseSlotVerdict({
    runs: [run(9102, 'workflow_dispatch', '2026-12-04T11:59:58.000Z', null)],
    now: '2026-12-04T12:10:00.000Z',
  })
  assert.equal(twoSecondsEarly.state, 'slot-dispatched', 'a dispatch two seconds before the boundary is still this slot')
  assert.equal(twoSecondsEarly.run?.id, 9102)
})

test('#1325 AC3 row 2 — a named slot that has not opened is slot-future, not a failure and not a pass', () => {
  const future = releaseSlotVerdict({ runs: [], now: '2026-12-04T10:18:05.000Z', slot: SLOT_W2 })
  assert.equal(future.state, 'slot-future')
  assert.equal(future.boundary, SLOT_W2)
  assert.equal(SLOT_EXIT_CODES['slot-future'], 2, 'no judgement is its own exit code')

  const offset = releaseSlotVerdict({ runs: [], now: '2026-12-04T11:32:00.000Z', slot: SLOT_W2 })
  assert.equal(offset.state, 'slot-future', 'a clock 28 minutes ahead cannot turn an unborn slot into a pass')
})

test('#1325 AC3 rows 3 and 5 — pending is only the slot that has opened, and an abutting window owns one slot', () => {
  const pending = releaseSlotVerdict({ runs: [], now: '2026-12-04T12:03:00.000Z', slot: SLOT_W2 })
  assert.equal(pending.state, 'slot-pending')

  // A run two seconds before 12-04's boundary belongs to 12-04's window, which
  // opens at 11:55Z; 11-27's window closes at the same instant, so the previous
  // slot cannot see it either.
  const previous = releaseSlotVerdict({
    runs: [run(9102, 'workflow_dispatch', '2026-12-04T11:59:58.000Z', null)],
    now: '2026-12-04T11:59:59.000Z',
    slot: SLOT_W1,
  })
  assert.equal(previous.state, 'slot-missed', 'a run past the previous window belongs to exactly one slot')
  assert.equal(previous.run, null)
})

test('#1325 AC3 row 4 — the late fill is the earliest run in the window, whatever the reading', () => {
  const asOf0430 = releaseSlotVerdict({ runs: [RUN_11_28_0400, RUN_11_28_0341], now: '2026-11-28T04:30:00.000Z', slot: SLOT_W1 })
  assert.equal(asOf0430.state, 'slot-late')
  assert.equal(asOf0430.run?.id, 46104072221, 'the earliest run is the fill; the newest is not')

  const asOf1013 = releaseSlotVerdict({ runs: READS_W1, now: '2026-11-28T10:13:40.000Z', slot: SLOT_W1 })
  assert.equal(asOf1013.state, 'slot-late')
  assert.equal(asOf1013.run?.id, 46104072221, 'two later schedule fills must not take the name')

  const namedLate = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T10:18:05.000Z', slot: SLOT_W1 })
  assert.equal(namedLate.state, 'slot-late')
  assert.equal(namedLate.run?.id, 46104072221, 'the named slot reads its own week')
})

test('#1325 AC2 — a named slot reads its own window from any wall clock', () => {
  const dispatched = releaseSlotVerdict({ runs: [run(45530021841, 'workflow_dispatch', '2026-11-20T12:01:58.000Z', null)], now: '2026-12-04T09:00:00.000Z', slot: SLOT_W0 })
  assert.equal(dispatched.state, 'slot-dispatched', '11-20 keeps its dispatch however late the reading is')
  assert.equal(dispatched.run?.id, 45530021841)

  // A run 49m before the slot's own lower bound does not fill it.
  const missed = releaseSlotVerdict({
    runs: [run(47009323743, 'schedule', '2026-11-20T11:10:26.000Z'), run(47001741908, 'push', '2026-11-20T11:00:00.000Z')],
    now: '2026-12-04T09:00:00.000Z',
    slot: SLOT_W0,
  })
  assert.equal(missed.state, 'slot-missed')
})

test('#1325 AC4 — a clock offset cannot flip a named slot', () => {
  const dispatchRun = run(9103, 'workflow_dispatch', '2026-12-04T12:00:04.000Z', null)
  const onTime = releaseSlotVerdict({ runs: [dispatchRun], now: '2026-12-04T12:10:00.000Z', slot: SLOT_W2 })
  const offset = releaseSlotVerdict({ runs: [dispatchRun], now: '2026-12-04T12:38:00.000Z', slot: SLOT_W2 })
  assert.equal(onTime.state, 'slot-dispatched')
  assert.equal(offset.state, 'slot-dispatched', '+28 minutes of clock offset may not hide a real dispatch')

  const listOnly = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T12:10:00.000Z', slot: SLOT_W2 })
  const listOnlyOffset = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T12:38:00.000Z', slot: SLOT_W2 })
  assert.notEqual(listOnly.state, 'slot-dispatched')
  assert.notEqual(listOnlyOffset.state, 'slot-dispatched', 'the 12-04 list has no dispatch at either reading')
})

test('#1325 AC2/AC8 — the check answers a named slot and refuses a boundary it cannot place', async () => {
  const fake = fakeFetch([runsPage([run(45530021841, 'workflow_dispatch', '2026-11-20T12:01:58.000Z', null)])])
  const answered = await checkSlot({ repo: 'HugoXK/fledge', token: 'secret-token', fetchImpl: fake.fetchImpl, now: '2026-12-04T09:00:00.000Z', slot: SLOT_W0 })
  assert.equal(answered.exitCode, 0)
  assert.equal(answered.verdict?.state, 'slot-dispatched')
  assert.equal(answered.payload?.boundary, SLOT_W0)
  assert.equal(answered.payload?.run, 45530021841)
  assert.equal(answered.recovery, null)
  assert.match(fake.calls[0] ?? '', /created=/, 'the read is bounded from the slot, not from now')
  assert.doesNotMatch(JSON.stringify(answered), /secret-token/)

  const refused = fakeFetch([])
  const notABoundary = await checkSlot({ repo: 'HugoXK/fledge', token: 'secret-token', fetchImpl: refused.fetchImpl, now: '2026-12-04T09:00:00.000Z', slot: '2026-11-25T03:00:00.000Z' })
  assert.equal(notABoundary.exitCode, 2, 'an unplaceable name is no judgement, not a miss')
  assert.match(notABoundary.message ?? '', /Friday 12:00Z slot boundary/)
  assert.equal(refused.calls.length, 0, 'a refused name makes no request')
})

test('#1325 AC2 — a full page is refused instead of read as the whole window', async () => {
  const fullPage = Array.from({ length: 50 }, (_unused, index) => run(5000 + index, 'push', new Date(Date.parse(SLOT_W1) + 60_000 + index * 60_000).toISOString()))
  const result = await checkSlot({ repo: 'HugoXK/fledge', token: 'secret-token', fetchImpl: fakeFetch([runsPage(fullPage)]).fetchImpl, now: '2026-11-29T09:00:00.000Z', slot: SLOT_W1 })
  assert.equal(result.exitCode, 2, 'a truncated window cannot answer, so it does not answer')
  assert.match(result.message ?? '', /full page/)
  assert.equal(result.verdict, null)

  const window = await readReleaseWindow({ repo: 'HugoXK/fledge', token: 'secret-token', fetchImpl: fakeFetch([runsPage(fullPage)]).fetchImpl, sinceIso: SLOT_W1, untilIso: new Date(Date.parse(SLOT_W1) + WEEK).toISOString() })
  assert.equal(window.complete, false)
  assert.equal(window.runs.length, 50)
})

test('#1325 AC6 — the recovery names the slot it judged', () => {
  const late = releaseSlotVerdict({ runs: READS_W1, now: '2026-12-04T10:18:05.000Z' })
  const missed = releaseSlotVerdict({ runs: [], now: '2026-12-04T15:32:28.000Z' })
  for (const verdict of [late, missed]) {
    const recovery = slotRecovery(verdict)
    assert.notEqual(recovery, null)
    const interval = `[${verdict.boundary}, ${verdict.deadline}]`
    assert.ok(String(recovery).includes(interval), `the recovery names ${interval}`)
  }
  for (const state of ['slot-dispatched', 'slot-pending', 'slot-future'] as const) {
    assert.equal(slotRecovery({ state, event: null, boundary: SLOT_W2, deadline: '2026-12-04T12:05:00.000Z', run: null }), null)
  }
})

test('#1325 AC8 — the exit contract is 0 passed, 1 failed, 2 no judgement', () => {
  assert.deepEqual(
    { ...SLOT_EXIT_CODES },
    { 'slot-dispatched': 0, 'slot-pending': 0, 'slot-future': 2, 'slot-late': 1, 'slot-missed': 1 },
  )
})

test('#1325 AC1.3 — one rule: the verdict holds no inline boundary arithmetic', () => {
  const source = readFileSync('scripts/trigger-release.mjs', 'utf8')
  const start = source.indexOf('export function releaseSlotVerdict')
  const end = source.indexOf('export function slotRecovery')
  assert.ok(start > 0 && end > start, 'the verdict is one function in the script')
  const body = source.slice(start, end)
  assert.doesNotMatch(body, /Date\.UTC/, 'the boundary comes from slotFor, not from a second Date.UTC')
  assert.match(body, /slotFor\(/, "the verdict calls the watchdog's slot rule")
  assert.match(source, /from '\.\/lib\/release-slot-watchdog\.mjs'/)
})
