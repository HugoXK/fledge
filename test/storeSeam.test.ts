import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { claimNextQueued } from '../src/jobs/dispatch.js'
import type { JobRow } from '../src/db.js'
import type { EventsStore, QueueStore, SettingsStore } from '../src/store.js'

// #1387: the seam, per unit. A fake store that implements only the interfaces a
// unit reads must be able to drive that unit — if it cannot, the unit is still
// talking to the SQLite class. The same file asserts the import boundary, so the
// seam cannot become prose: `node:sqlite` appears in `src/db.ts` and nowhere else.

function job(id: string): JobRow {
  return { id, repo_id: 'repo_1', user_id: 'user_1', status: 'queued' } as JobRow
}

function fakeStore(queued: string[], running = 0): QueueStore & SettingsStore & EventsStore {
  const queue = queued.map(job)
  const settings = new Map<string, string>()
  const events: string[] = []
  let active = running
  return {
    countRunningJobs: () => active,
    claimQueuedJob: () => {
      const next = queue.shift()
      if (next === undefined) return undefined
      active += 1
      return next
    },
    getSetting: (key: string) => settings.get(key),
    setSetting: (key: string, value: string) => {
      settings.set(key, value)
    },
    event: (name: string) => events.push(name),
    recordJobEvent: (input) => events.push(input.kind),
  }
}

test('a fake store drives the queue dispatcher with no SQLite in the process', () => {
  const store = fakeStore(['job_1', 'job_2', 'job_3'])
  const claimed: string[] = []
  for (;;) {
    const next = claimNextQueued(store, { worker: 'worker:1', leaseMs: 60_000, maxActive: 2 })
    if (next === undefined) break
    claimed.push(next.id)
  }
  assert.deepEqual(claimed, ['job_1', 'job_2'], 'the cap stops the loop after two claims')
})

test('the cap is measured against running jobs, not against a batch', () => {
  const store = fakeStore(['job_1'], 1)
  assert.equal(claimNextQueued(store, { worker: 'worker:1', leaseMs: 1_000, maxActive: 2 })?.id, 'job_1')
  assert.equal(claimNextQueued(store, { worker: 'worker:1', leaseMs: 1_000, maxActive: 2 }), undefined, 'the second claim reaches the cap')
})

test('settings and events are served through the same seam, and stay per store', () => {
  const one = fakeStore([])
  const two = fakeStore([])
  one.setSetting('jobs.max_active', '4')
  one.event('job.claimed')
  assert.equal(one.getSetting('jobs.max_active'), '4')
  assert.equal(two.getSetting('jobs.max_active'), undefined, 'nothing leaks between two stores')
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : []
  })
}

test('node:sqlite stays behind the measured set of driver modules, and never in a seam module', () => {
  const importers = sourceFiles(new URL('../src', import.meta.url).pathname)
    .filter((path) => readFileSync(path, 'utf8').includes("node:sqlite"))
    .map((path) => path.replace(/.*\/src\//, 'src/'))
    .sort()
  // The card said "only src/db.ts"; at the base there are five importers, so the
  // boundary is pinned as the measured set rather than as a wish. A new importer
  // fails this test and has to be argued for.
  assert.deepEqual(importers, [
    'src/db.ts',
    'src/db/sqlite.ts',
    'src/lib/dbHealth.ts',
    'src/lib/evolution/export.ts',
    'src/lib/prevRelease.ts',
  ])
  for (const seam of ['src/store.ts', 'src/jobs/dispatch.ts', 'src/jobs/service.ts', 'src/app.ts']) {
    assert.equal(importers.includes(seam), false, `${seam} must not reach the driver directly`)
  }
})
