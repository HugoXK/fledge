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
// seam cannot become prose: `node:sqlite` appears behind a measured set of
// driver modules and in no seam module.

function job(id: string): JobRow {
  return { id, repo_id: 'repo_1', user_id: 'user_1', status: 'queued' } as JobRow
}

type Call = 'count' | 'claim'

// The fake records the order of the two decisions the dispatcher makes, so a test
// can pin the loop and not only its result: a cap is a `count` with no `claim`
// after it, and every claim is preceded by its own `count`.
function fakeStore(queued: string[], running = 0): {
  store: QueueStore & SettingsStore & EventsStore
  calls: Call[]
  claimed: string[]
} {
  const queue = queued.map(job)
  const settings = new Map<string, string>()
  const events: string[] = []
  const calls: Call[] = []
  const claimed: string[] = []
  let active = running
  return {
    calls,
    claimed,
    store: {
      countRunningJobs: () => {
        calls.push('count')
        return active
      },
      claimQueuedJob: () => {
        calls.push('claim')
        const next = queue.shift()
        if (next === undefined) return undefined
        active += 1
        claimed.push(next.id)
        return next
      },
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: string) => {
        settings.set(key, value)
      },
      deleteSetting: (key: string) => {
        settings.delete(key)
      },
      event: (name: string) => events.push(name),
      recordJobEvent: (input) => events.push(input.kind),
    },
  }
}

// One loop of `claimNextQueued`, stopping on the first refusal; `limit` only keeps
// a broken cap from spinning forever, and every shape below stops before it.
function drive(store: QueueStore, maxActive: number, limit = 10): string[] {
  const claimed: string[] = []
  for (let taken = 0; taken < limit; taken += 1) {
    const next = claimNextQueued(store, { worker: 'worker:1', leaseMs: 60_000, maxActive })
    if (next === undefined) break
    claimed.push(next.id)
  }
  return claimed
}

test('cap 2 with three queued claims two, and every claim is preceded by its own count', () => {
  const { store, calls, claimed } = fakeStore(['job_1', 'job_2', 'job_3'])
  assert.deepEqual(drive(store, 2), ['job_1', 'job_2'], 'the cap stops the loop after two claims')
  assert.deepEqual(claimed, ['job_1', 'job_2'])
  assert.deepEqual(calls, ['count', 'claim', 'count', 'claim', 'count'], 'the third count is the cap, not a claim')
})

test('cap 0 asks about the running jobs once and never claims', () => {
  const { store, calls, claimed } = fakeStore(['job_1'])
  assert.deepEqual(drive(store, 0), [], 'nothing is taken when no job may run')
  assert.deepEqual(claimed, [])
  assert.deepEqual(calls, ['count'])
})

test('an empty queue is one count and one claim, and the claim returns nothing', () => {
  const { store, calls, claimed } = fakeStore([])
  assert.deepEqual(drive(store, 2), [])
  assert.deepEqual(claimed, [])
  assert.deepEqual(calls, ['count', 'claim'])
})

test('one running job under a cap of two takes the next queued job and then stops', () => {
  const { store, calls, claimed } = fakeStore(['job_1'], 1)
  assert.deepEqual(drive(store, 2), ['job_1'], 'the cap is measured against running jobs, not against a batch')
  assert.deepEqual(claimed, ['job_1'])
  assert.deepEqual(calls, ['count', 'claim', 'count'])
})

test('settings and events are served through the same seam, and stay per store', () => {
  const one = fakeStore([])
  const two = fakeStore([])
  one.store.setSetting('jobs.max_active', '4')
  one.store.event('job.claimed')
  assert.equal(one.store.getSetting('jobs.max_active'), '4')
  assert.equal(two.store.getSetting('jobs.max_active'), undefined, 'nothing leaks between two stores')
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

// #1411 acceptance 6: `src/store.ts` ends with a compile-time pin — the concrete
// `Store` must satisfy every group `AppStore` composes — and nothing asserted that
// the pin survives an edit. Delete its last two lines today and every build stays
// green, because a pin that asks no question cannot fail one. These cases read the
// committed text: `tsc` checks the pin while it is there; this checks that it is
// still there, and still applied. Whitespace is flattened first, so a harmless
// re-wrap stays green and a deleted or weakened pin does not.
// Commented-out declarations are stripped before matching: a pin that has been
// commented out is exactly the edit this suite exists to catch, and a raw text
// search would count it as present.
const storeFlat = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\/\/[^\n]*/g, ' ')
  .replace(/\s+/g, ' ')

// `assert.match` on the whole file prints ~20 KB of flattened source in the
// failure report, so the missing declaration is the message instead.
function assertPin(pattern: RegExp, what: string): void {
  assert.ok(pattern.test(storeFlat), `${what} is missing from src/store.ts, or weakened`)
}

test('the seam pin requires true, not any value', () => {
  assertPin(/type _RequireTrue<T extends true> = T(?![\w<])/, '`type _RequireTrue<T extends true> = T`')
})

test('the seam pin is exported and still compares the concrete Store to AppStore', () => {
  assertPin(
    /export type StoreSatisfiesAppStore = Store extends AppStore \? true : false(?![\w<])/,
    '`export type StoreSatisfiesAppStore = Store extends AppStore ? true : false`',
  )
})

test('the seam pin is applied, not merely declared', () => {
  assertPin(
    /type _StoreSatisfiesAppStore = _RequireTrue<StoreSatisfiesAppStore>(?![\w<])/,
    '`type _StoreSatisfiesAppStore = _RequireTrue<StoreSatisfiesAppStore>`',
  )
})

test('AppStore still composes the settings and events groups the pin covers', () => {
  const extended = /export interface AppStore extends ([^{]+) \{/.exec(storeFlat)?.[1]
  assert.ok(extended, 'AppStore no longer declares an extends list')
  for (const group of ['SettingsStore', 'EventsStore']) {
    assert.match(extended, new RegExp(`\\b${group}\\b`), `AppStore must still extend ${group}`)
  }
})
