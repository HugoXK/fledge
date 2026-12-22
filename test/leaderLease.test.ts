import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from '../src/db.js'
import { acquireLeaderLease, leaderLease, releaseLeaderLease, renewLeaderLease } from '../src/db/leaderLease.js'
import type { RepoRow } from '../src/db.js'
import { seedMaxActiveJobs, storedMaxActiveJobs } from '../src/jobs/leaderLease.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner } from '../src/jobs/runner.js'
import type { SettingsStore } from '../src/store.js'
import { makeUser, MemoryMailer, testConfig, verifiedCredential } from './helpers.js'

// #1390: two processes over one database must not both schedule. The lease is a
// single row whose deadline is written and compared by SQLite, so every case
// below moves a stored instant instead of sleeping.

const capture: Runner = { name: 'capture', async run() { return { status: 'running' } } }

function tempDatabase(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-leader-lease-'))
  return { path: join(dir, 'fledge.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A repository that is due the moment it exists: no `last_run_at`, so the first tick schedules it. */
function dueRepo(store: Store, login: string, id: string): RepoRow {
  const user = makeUser(store, { login, status: 'approved' })
  return store.createRepo({
    id, userId: user.id, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x',
    permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: true, intervalMinutes: 1440,
  })
}

test('the cap is seeded from the environment at startup, and every reader uses the row', async () => {
  const { path, cleanup } = tempDatabase()
  const a = new Store(path)
  const b = new Store(path)
  try {
    const jobs = new Jobs(a, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 7 } }), capture, new MemoryMailer())
    assert.equal(a.getSetting('runner.max_active_jobs'), '7', 'the environment value is the seed')
    assert.equal(jobs.maxActiveJobs(), 7)
    // The row is the shared number: a live edit changes a process that never
    // started again, and startup is what puts the environment back in it.
    a.setSetting('runner.max_active_jobs', '4')
    assert.equal(jobs.maxActiveJobs(), 4, 'the readers follow the row, not the constant')
    assert.equal(new Jobs(b, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 3 } }), capture, new MemoryMailer()).maxActiveJobs(), 3, 'a start re-seeds the row from its own environment')
  } finally {
    a.close()
    b.close()
    cleanup()
  }
})

test('the stored cap bounds admission, not the environment', async () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 5 } }), capture, new MemoryMailer())
    const user = makeUser(store, { login: 'cap-user', status: 'approved' })
    const busy = store.createRepo({ id: 'repo_cap_busy', userId: user.id, owner: 'o', name: 'cap-busy', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const next = store.createRepo({ id: 'repo_cap_next', userId: user.id, owner: 'o', name: 'cap-next', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.setSetting('runner.max_active_jobs', '1')
    store.createJob({ id: 'job_cap_busy', repoId: busy.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h1', platformTokenHash: '' })
    store.updateJob('job_cap_busy', { status: 'running' })

    const result = await jobs.enqueue(store.getRepo(next.id)!, 'manual')
    assert.equal(result.ok, false, 'one active job against a stored cap of one is full')
    assert.equal(result.code, 'JOB_LIMIT')
  } finally {
    store.close()
  }
})

test('the scheduling pass reads the stored cap too, not only admission', async () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 5 } }), capture, new MemoryMailer())
    const user = makeUser(store, { login: 'pass-cap-user', status: 'approved' })
    const busy = store.createRepo({ id: 'repo_pass_busy', userId: user.id, owner: 'o', name: 'pass-busy', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    dueRepo(store, 'pass-cap-due', 'repo_pass_due')
    store.setSetting('runner.max_active_jobs', '1')
    store.createJob({ id: 'job_pass_busy', repoId: busy.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h2', platformTokenHash: '' })
    store.updateJob('job_pass_busy', { status: 'running' })

    await jobs.tick()
    assert.equal(store.listJobsForRepo('repo_pass_due', 5).length, 0, 'the pass stops at the stored cap')
  } finally {
    store.close()
  }
})

test('a follower does not schedule while another process holds the lease', async () => {
  const { path, cleanup } = tempDatabase()
  const a = new Store(path)
  const b = new Store(path)
  try {
    const config = testConfig()
    dueRepo(a, 'follower-a', 'repo_follower_a')
    // The holder names itself at its first tick, so the test cannot pick the
    // holder string: a row written under a name no process owns would only prove
    // that an unknown holder blocks — the point is that this process owns it.
    const leader = new Jobs(a, config, capture, new MemoryMailer())
    verifiedCredential(leader, 'repo_follower_a', 'repo_follower_b')
    await leader.tick()
    assert.equal(leaderLease(a)?.holder, leader.leaderId, 'the first process owns the row')
    assert.equal(a.listJobsForRepo('repo_follower_a', 5).length, 1, 'the holder schedules')

    // Created after the leader's pass, so only a second pass could schedule it.
    // Both stores read the same file, and a pass schedules every due repository.
    dueRepo(b, 'follower-b', 'repo_follower_b')
    await new Jobs(b, config, capture, new MemoryMailer()).tick()
    assert.equal(b.listJobsForRepo('repo_follower_b', 5).length, 0, 'a follower must not schedule')
    assert.equal(leaderLease(a)?.holder, leader.leaderId, 'a follower does not take the row')

    await leader.tick()
    assert.equal(leaderLease(a)?.holder, leader.leaderId, 'the holder renews its own row')
    assert.equal(a.listJobsForRepo('repo_follower_b', 5).length, 1, 'the holder picks up the new repository')
  } finally {
    a.close()
    b.close()
    cleanup()
  }
})

test('an expired deadline hands leadership over with no sleep and the old holder stops', async () => {
  const { path, cleanup } = tempDatabase()
  const a = new Store(path)
  const b = new Store(path)
  try {
    const config = testConfig()
    dueRepo(a, 'takeover-a', 'repo_takeover_a')
    const leader = new Jobs(a, config, capture, new MemoryMailer())
    verifiedCredential(leader, 'repo_takeover_a', 'repo_takeover_a2')
    await leader.tick()
    assert.equal(leaderLease(a)?.holder, leader.leaderId)
    assert.equal(a.listJobsForRepo('repo_takeover_a', 5).length, 1)

    // A zero-length renew leaves the deadline at the store's own `now`, which is
    // already expired for the next read — the handover happens with no sleep and
    // no clock in the test.
    assert.equal(renewLeaderLease(a, leader.leaderId, -1), true)
    assert.equal(acquireLeaderLease(b, 'process-b', 60_000), true, 'an expired lease is free for the next process')
    assert.equal(leaderLease(a)?.holder, 'process-b', 'both processes read the same row')
    assert.equal(renewLeaderLease(a, leader.leaderId, 60_000), false, 'the deposed holder cannot renew')

    // Due only after the handover: a deposed leader that kept scheduling would
    // start this one on its next tick.
    dueRepo(a, 'takeover-a2', 'repo_takeover_a2')
    await leader.tick()
    assert.equal(a.listJobsForRepo('repo_takeover_a2', 5).length, 0, 'the deposed leader must not schedule at its next tick')
  } finally {
    a.close()
    b.close()
    cleanup()
  }
})

test('a single instance schedules without a lease row and can release it', async () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig(), capture, new MemoryMailer())
    dueRepo(store, 'single-user', 'repo_single')
    verifiedCredential(jobs, 'repo_single')
    await jobs.tick()
    assert.equal(store.listJobsForRepo('repo_single', 5).length, 1, 'self-hosting keeps scheduling')
    assert.equal(releaseLeaderLease(store, leaderLease(store)?.holder ?? ''), true)
    assert.equal(leaderLease(store), undefined, 'a released lease is free')
  } finally {
    store.close()
  }
})

// #1390 review: the seeding log is part of the contract — a restart that
// replaces an operator's stored value must say so, and a first start has nothing
// to report. The sink is stdout as JSON lines, the same shape `src/lib/log.ts`
// writes.
function captureLog(): { lines: Array<Record<string, unknown>>; restore: () => void } {
  const lines: Array<Record<string, unknown>> = []
  const stdout = process.stdout.write
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    for (const line of text.split('\n')) {
      if (!line.startsWith('{"ts":"')) continue
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      } catch {}
    }
    return (stdout as unknown as (this: unknown, value: string | Uint8Array, ...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest)
  }) as typeof process.stdout.write
  return { lines, restore: () => { process.stdout.write = stdout } }
}

test('a restart names the cap it replaced and stays silent when nothing was stored', async () => {
  const store = new Store(':memory:')
  const sink = captureLog()
  const capLines = (): Array<Record<string, unknown>> => sink.lines.filter((line) => String(line.msg ?? '').includes('job cap'))
  try {
    // First start: the row is absent, so the environment seeds it and no stored
    // value was overwritten.
    const first = new Jobs(store, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 2 } }), capture, new MemoryMailer())
    assert.equal(first.maxActiveJobs(), 2)
    assert.equal(store.getSetting('runner.max_active_jobs'), '2')
    assert.equal(capLines().length, 0, 'nothing was replaced on a first start')

    // An operator edits the row; a restart with a different environment re-seeds
    // it and the line names both numbers instead of claiming the row won.
    store.setSetting('runner.max_active_jobs', '5')
    new Jobs(store, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 3 } }), capture, new MemoryMailer())
    const lines = capLines()
    assert.equal(lines.length, 1, 'one line per restart that replaced a stored value')
    const line = lines[0]
    assert.ok(line !== undefined)
    assert.equal(line.previous, 5, 'the value the operator had stored')
    assert.equal(line.seeded, 3, 'the environment value now in the row')
    assert.equal(store.getSetting('runner.max_active_jobs'), '3')
  } finally {
    sink.restore()
    store.close()
  }
})

test('a clean stop releases the row while its deadline is still in the future', async () => {
  const { path, cleanup } = tempDatabase()
  const a = new Store(path)
  const b = new Store(path)
  try {
    const config = testConfig()
    dueRepo(a, 'stop-a', 'repo_stop_a')
    const leader = new Jobs(a, config, capture, new MemoryMailer())
    verifiedCredential(leader, 'repo_stop_a')
    await leader.tick()
    assert.equal(leaderLease(a)?.holder, leader.leaderId, 'the first process owns the row')
    // An hour of deadline means the handover below cannot be an expiry: only the
    // delete on `stop()` can free the row for the next process this soon.
    assert.equal(renewLeaderLease(a, leader.leaderId, 3_600_000), true)
    dueRepo(b, 'stop-b', 'repo_stop_b')

    leader.stop()
    assert.equal(leaderLease(a), undefined, 'a clean stop deletes its own row instead of leaving it to expire')

    const follower = new Jobs(b, config, capture, new MemoryMailer())
    verifiedCredential(follower, 'repo_stop_b')
    await follower.tick()
    assert.equal(leaderLease(a)?.holder, follower.leaderId, 'the next process takes the released row on its next tick')
    assert.equal(b.listJobsForRepo('repo_stop_b', 5).length, 1, 'the new holder schedules without waiting out the deadline')
  } finally {
    a.close()
    b.close()
    cleanup()
  }
})

function settingsWith(value: string | undefined): SettingsStore {
  return { getSetting: () => value } as unknown as SettingsStore
}

test('an unreadable stored runner.max_active_jobs falls back to the seed', () => {
  for (const value of ['', '   ', '0x10', '0b10', '0o10', '1e1', '1.0', '+2', '4x', '1 0']) {
    assert.equal(storedMaxActiveJobs(settingsWith(value), 5), 5, `fallback for ${JSON.stringify(value)}`)
  }
  assert.equal(storedMaxActiveJobs(settingsWith(undefined), 5), 5, 'an absent row uses the seed')
  assert.equal(storedMaxActiveJobs(settingsWith('0'), 5), 0, 'zero remains a legal cap')
  assert.equal(storedMaxActiveJobs(settingsWith('4'), 5), 4)
  assert.equal(storedMaxActiveJobs(settingsWith(' 4 '), 5), 4, 'surrounding whitespace is trimmed')
})

test('Jobs.maxActiveJobs falls back to its environment seed for an unreadable stored cap', () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig({ runner: { ...testConfig().runner, maxActiveJobs: 5 } }), capture, new MemoryMailer())
    store.setSetting('runner.max_active_jobs', '')
    assert.equal(jobs.maxActiveJobs(), 5)
    store.setSetting('runner.max_active_jobs', '0x10')
    assert.equal(jobs.maxActiveJobs(), 5)
    store.setSetting('runner.max_active_jobs', '0')
    assert.equal(jobs.maxActiveJobs(), 0)
  } finally {
    store.close()
  }
})

test('seeding reports a previous value only when the old stored cap was readable', () => {
  const store = new Store(':memory:')
  try {
    store.setSetting('runner.max_active_jobs', '0x4')
    assert.deepEqual(seedMaxActiveJobs(store, 3), { previous: undefined, seeded: 3 })
    store.setSetting('runner.max_active_jobs', '4')
    assert.deepEqual(seedMaxActiveJobs(store, 3), { previous: 4, seeded: 3 })
  } finally {
    store.close()
  }
})
