import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, type ScheduleRow } from '../src/db.js'
import { nextRunFor } from '../src/lib/nextRunFor.js'
import { nextTime } from '../src/schedules/next.js'
import { scheduleFromRow } from '../src/schedules/tick.js'
import { makeUser } from './helpers.js'

// #1943: a saved schedule row is not a promise the worker runs it; gates answer first.
const NOW = Date.parse('2026-12-17T00:00:00Z')
function fixture(over: { autoIterate?: boolean; instanceReady?: boolean; activeJob?: boolean } = {}) {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'next-run-for-user', status: 'approved' })
  const repo = store.createRepo({ id: 'repo_next_run_for', userId: user.id, owner: 'acme', name: 'demo', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: over.autoIterate ?? true, intervalMinutes: 1440 })
  const row = store.saveSchedule({ id: 'sch_next_run_for', repoId: repo.id, kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })
  const answer = (r: ScheduleRow = row, gate: { activeJob?: boolean; instanceReady?: boolean } = over) => nextRunFor({
    repo: store.getRepo(repo.id)!, row: r, openWork: true, activeJob: gate.activeJob ?? false,
    instanceReady: gate.instanceReady ?? true, workCooldownMinutes: 15, now: NOW,
  })
  return { store, repo, row, answer }
}

test('a saved schedule answers auto-off, not-ready and active-job before the planner instant', () => {
  for (const [gate, state] of [
    [{ autoIterate: false }, 'auto-off'],
    [{ instanceReady: false }, 'not-ready'],
    [{ activeJob: true }, 'active-job'],
  ] as const) {
    const { store, answer } = fixture(gate)
    try {
      assert.deepEqual(answer(), { at: null, state })
    } finally {
      store.close()
    }
  }
  const { store, row, answer } = fixture()
  try {
    assert.deepEqual(answer(), { at: nextTime(scheduleFromRow(row)!, NOW), state: 'scheduled' })
  } finally {
    store.close()
  }
})

test('paused, unreadable and closed saved rows keep their answer before the gates', () => {
  const { store, repo, answer } = fixture({ autoIterate: false, instanceReady: false, activeJob: true })
  try {
    store.setScheduleStatus(repo.id, 'paused', NOW)
    assert.deepEqual(answer(store.scheduleForRepo(repo.id)!), { at: null, state: 'paused' })
    store.setScheduleStatus(repo.id, 'active', NOW)
    assert.deepEqual(answer(store.saveSchedule({ id: 'sch_bad', repoId: repo.id, kind: 'cron', expression: null, timezone: 'Asia/Shanghai' })), { at: null, state: 'unknown-unreadable' })
    assert.deepEqual(answer(store.saveSchedule({ id: 'sch_closed', repoId: repo.id, kind: 'interval', everyMs: 60_000, endAt: NOW - 1 })), { at: null, state: 'unknown-closed' })
  } finally {
    store.close()
  }
})
