import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../src/db.js'
import { formatLeases, leaseLine, parseArgs, readLeases, UsageError } from '../scripts/lib/workerState.mjs'
import { makeUser } from './helpers.js'

// #1389: `scripts/worker-state.mjs` is the operator's read of the leases a
// worker holds. The formatter is tested directly so a wrong `expired` cannot be
// excused by a process that exits 0, and the entrypoint is tested once through
// its own process so the exit code and the `worker-state:` prefix are real.

const SCRIPT = new URL('../scripts/worker-state.mjs', import.meta.url).pathname
const NOW = Date.parse('2026-12-02T12:00:00Z')

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'fledge-worker-state-'))
}

test('#1389 one line carries the owner, the job, the deadline and the expired flag', () => {
  assert.equal(
    leaseLine({ id: 'job_1', owner: 'worker:123', lease_until: '2026-12-02T12:04:00.000Z' }, NOW),
    'owner=worker:123 job=job_1 lease_until=2026-12-02T12:04:00.000Z expired=no',
  )
  assert.equal(
    leaseLine({ id: 'job_2', owner: 'worker:9', lease_until: '2026-12-02T11:59:59.000Z' }, NOW),
    'owner=worker:9 job=job_2 lease_until=2026-12-02T11:59:59.000Z expired=yes',
    'a deadline that has passed is printed, not hidden',
  )
})

test('#1389 an unreadable deadline and a missing owner are named instead of dropped', () => {
  assert.equal(
    leaseLine({ id: 'job_3', owner: null, lease_until: null }, NOW),
    'owner=- job=job_3 lease_until=- expired=yes',
    'a row with no lease is expired and has no owner',
  )
  assert.equal(
    leaseLine({ id: 'job_4', owner: 'worker:1', lease_until: 'not-a-date' }, NOW),
    'owner=worker:1 job=job_4 lease_until=not-a-date expired=yes',
    'an unparsable deadline is reported as expired rather than as live',
  )
})

test('#1389 the formatter prints one line per lease, and nothing when there are none', () => {
  assert.equal(formatLeases([], NOW), '', 'a quiet system writes no output')
  assert.equal(
    formatLeases(
      [
        { id: 'job_1', owner: 'worker:1', lease_until: '2026-12-02T12:01:00.000Z' },
        { id: 'job_2', owner: 'worker:2', lease_until: '2026-12-02T12:02:00.000Z' },
      ],
      NOW,
    ),
    'owner=worker:1 job=job_1 lease_until=2026-12-02T12:01:00.000Z expired=no\nowner=worker:2 job=job_2 lease_until=2026-12-02T12:02:00.000Z expired=no\n',
  )
})

test('#1389 the default database is the one the service reads', () => {
  assert.equal(parseArgs([], { DATA_DIR: '/srv/fledge/data' }).db, '/srv/fledge/data/fledge.db')
  assert.equal(parseArgs([], { DATA_DIR: '/srv/fledge/data', DB_PATH: '/srv/db/fledge.db' }).db, '/srv/db/fledge.db')
  assert.equal(parseArgs(['--db', '/tmp/direct.db'], {}).db, '/tmp/direct.db', '--db wins over the environment')
  assert.equal(parseArgs(['--help'], {}).help, true)
})

test('#1389 an unknown flag, a missing path and a repeated --db are usage errors', () => {
  assert.throws(() => parseArgs(['--verbose'], {}), UsageError)
  assert.throws(() => parseArgs(['--db'], {}), UsageError)
  assert.throws(() => parseArgs(['--db', '--verbose'], {}), UsageError)
  assert.throws(() => parseArgs(['--db', '/tmp/a.db', '--db', '/tmp/b.db'], {}), UsageError)
})

test('#1389 one open database holding one lease is one line', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'fledge.db')
  const store = openStore(dbPath)
  const user = makeUser(store, { status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_1',
    userId: user.id,
    owner: 'HugoXK',
    name: 'fledge',
    defaultBranch: 'main',
    tokenEnc: 'enc',
    goal: 'goal',
    autoIterate: false,
    intervalMinutes: 60,
  })
  const job = store.createJob({
    id: 'job_1',
    repoId: repo.id,
    userId: user.id,
    trigger: 'manual',
    goal: 'goal',
    callbackHash: 'callback-hash',
    platformTokenHash: 'platform-token-hash',
  })
  assert.equal(store.claimQueuedJob('worker:77', 60_000)?.id, job.id, 'the real claim holds the lease this reads')
  store.close()

  const rows = readLeases(dbPath)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.ok(row, 'the claimed lease is the row this reads')
  assert.equal(row.id, 'job_1')
  assert.equal(row.owner, 'worker:77')
  assert.match(String(row.lease_until), /^\d{4}-\d{2}-\d{2}T/)
  assert.match(formatLeases(rows), /^owner=worker:77 job=job_1 lease_until=\S+ expired=no\n$/)

  const stdout = execFileSync(process.execPath, [SCRIPT, '--db', dbPath], { encoding: 'utf8' })
  assert.match(stdout, /^owner=worker:77 job=job_1 lease_until=\S+ expired=no\n$/, 'the entrypoint prints the same line the formatter does')
})

test('#1389 a missing database exits 2 with a named reason instead of reporting no leases', () => {
  const missing = join(tempDir(), 'absent.db')
  const run = spawnSync(process.execPath, [SCRIPT, '--db', missing], { encoding: 'utf8' })
  assert.equal(run.status, 2, `expected exit 2, got ${run.status}: ${run.stderr}`)
  assert.match(run.stderr, /^worker-state: /)
  assert.equal(run.stdout, '', 'nothing is printed for a database that could not be read')
})

test('#1389 a file that is not a database exits 2 with a named reason', () => {
  const path = join(tempDir(), 'not-a-db')
  writeFileSync(path, 'this is not sqlite\n')
  const run = spawnSync(process.execPath, [SCRIPT, '--db', path], { encoding: 'utf8' })
  assert.equal(run.status, 2, `expected exit 2, got ${run.status}: ${run.stderr}`)
  assert.match(run.stderr, /^worker-state: /)
})

test('#1389 an unknown flag exits 2 with the usage line', () => {
  const run = spawnSync(process.execPath, [SCRIPT, '--verbose'], { encoding: 'utf8' })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /unknown argument: --verbose/)
  assert.match(run.stderr, /usage: node scripts\/worker-state\.mjs \[--db <path>\]/)
})

test('#1389 a readable database with no lease exits 0 and prints nothing', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'fledge.db')
  openStore(dbPath).close()
  const run = spawnSync(process.execPath, [SCRIPT, '--db', dbPath], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, '')
})
