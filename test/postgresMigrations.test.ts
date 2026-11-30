// #1388 b1: the Postgres schema is ddl the operator applies, never something a
// process does on startup. These tests pin the three promises that make that
// true — the plan the runner prints, the refusal a pending database gets, and
// the idempotence of a second run — against a fake executor, so they run in the
// unit job. The last group talks to a real server through `FLEDGE_TEST_PG_URL`,
// which is what the CI job's service container provides, and is skipped (loudly)
// when it is unset.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Store } from '../src/db.js'
import {
  MIGRATIONS_DIR,
  MIGRATION_COMMAND,
  PendingMigrationsError,
  SchemaNewerError,
  applyMigrations,
  assertSchemaCurrent,
  loadMigrations,
  migrationStatus,
  pendingMigrations,
  type MigrationDatabase,
  type MigrationResult,
} from '../src/lib/pgMigrations.js'
import { PostgresAdapterMissingError, guardPostgresStartup } from '../src/lib/pgGuard.js'
import { makeUser } from './helpers.js'

// A database that answers the runner's three questions from memory. It records
// every statement so a test can prove a second apply executes no migration.
class FakeDatabase implements MigrationDatabase {
  readonly statements: string[] = []
  versions: number[] = []
  failOn: string | null = null

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>> }> {
    this.statements.push(sql)
    if (this.failOn !== null && new RegExp(this.failOn).test(sql)) throw new Error('boom')
    if (/SELECT version FROM fledge_migrations/.test(sql)) return { rows: this.versions.map((version) => ({ version })) }
    if (/INSERT INTO fledge_migrations/.test(sql)) {
      this.versions.push(Number(params[0]))
      return { rows: [] }
    }
    return { rows: [] }
  }

  migrationsRun(): string[] {
    return this.statements.filter((sql) => /CREATE TABLE (?:IF NOT EXISTS )?(?:jobs|events)/.test(sql))
  }
}

test('the migrations directory holds numbered sql files the runner can order', () => {
  const migrations = loadMigrations()
  assert.ok(migrations.length >= 1, 'the schema this card ships cannot be empty')
  assert.deepEqual(migrations.map((migration) => migration.version), migrations.map((_, index) => index + 1), 'versions are contiguous from 1')
  for (const migration of migrations) {
    assert.match(migration.name, /^[a-z0-9-]+$/, 'a name is lowercase words, so the filename is the version and the words')
    assert.ok(migration.sql.trim().length > 0, `${migration.name} is not empty`)
  }
  assert.ok(MIGRATIONS_DIR.endsWith('/db/postgres'), 'the directory is beside the code, not in a build output')
})

test('the plan names what is pending and nothing when the database is current', () => {
  const migrations = loadMigrations()
  assert.deepEqual(pendingMigrations([], migrations).map((m) => m.version), migrations.map((m) => m.version))
  assert.deepEqual(pendingMigrations([1], migrations).map((m) => m.version), migrations.slice(1).map((m) => m.version))
  assert.deepEqual(pendingMigrations(migrations.map((m) => m.version), migrations), [])
})

test('a pending database is refused by name, with the command that fixes it', async () => {
  const database = new FakeDatabase()
  await assert.rejects(assertSchemaCurrent(database), (error: unknown) => {
    assert.ok(error instanceof PendingMigrationsError, `expected PendingMigrationsError, got ${String(error)}`)
    assert.match(error.message, /pending migration/i)
    assert.ok(error.message.includes(MIGRATION_COMMAND), 'the refusal prints the operator command')
    assert.ok(error.message.includes('0001'), 'the refusal names the migration that is missing')
    return true
  })
  assert.deepEqual(database.migrationsRun(), [], 'a refusal runs no ddl')
})

test('the second apply is a no-op that says so and executes no migration', async () => {
  const database = new FakeDatabase()
  const first: MigrationResult = await applyMigrations(database)
  assert.equal(first.alreadyCurrent, false)
  assert.deepEqual(first.applied, loadMigrations().map((m) => m.version))
  const afterFirst = database.migrationsRun().length
  assert.equal(afterFirst, 1)

  const second = await applyMigrations(database)
  assert.equal(second.alreadyCurrent, true)
  assert.deepEqual(second.applied, [], 'nothing is applied twice')
  assert.equal(database.migrationsRun().length, afterFirst, 'the ddl ran once')
  const status = await migrationStatus(database)
  assert.deepEqual(status.pending, [])
})

test('a database from a newer build is refused instead of migrated', async () => {
  const database = new FakeDatabase()
  database.versions = [999]
  await assert.rejects(applyMigrations(database), (error: unknown) => {
    assert.ok(error instanceof SchemaNewerError)
    assert.match(error.message, /newer than this build supports/)
    return true
  })
  assert.deepEqual(database.migrationsRun(), [], 'a newer schema is never touched')
})

test('a failed migration is not recorded, so the operator can fix and re-run', async () => {
  const database = new FakeDatabase()
  database.failOn = 'CREATE TABLE (?:IF NOT EXISTS )?jobs'
  await assert.rejects(applyMigrations(database), /boom/)
  assert.deepEqual(database.versions, [], 'the version is written only after its migration returns')
})

// The startup path: what a process says when it is pointed at a database it may
// not use. Both halves are asserted because "refuses to start" must name the
// right reason — a missing migration is the operator's fix, a missing adapter is
// this build's limit, and mixing them sends the operator to the wrong place.
test('a pending database refuses startup with the migration command', async () => {
  const database = new FakeDatabase()
  await assert.rejects(guardPostgresStartup(database), (error: unknown) => {
    assert.ok(error instanceof PendingMigrationsError, 'a pending schema is refused as pending, not as a missing adapter')
    assert.ok(error.message.includes(MIGRATION_COMMAND))
    return true
  })
})

test('a current database refuses startup by naming the adapter this build lacks', async () => {
  const database = new FakeDatabase()
  await applyMigrations(database)
  await assert.rejects(guardPostgresStartup(database), (error: unknown) => {
    assert.ok(error instanceof PostgresAdapterMissingError, `expected PostgresAdapterMissingError, got ${String(error)}`)
    assert.match(error.message, /#1388 b2/)
    assert.match(error.message, /Unset DATABASE_URL/)
    return true
  })
})

// The SQLite half of the admission-control promise. The Postgres index mirrors
// this one, and running the same assertion on both is how the two schemas cannot
// drift silently: one active row per repository, enforced by the database.
test('sqlite refuses a second active job for one repository', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_pg_mirror',
      userId: user.id,
      owner: 'o',
      name: 'r',
      defaultBranch: 'main',
      tokenEnc: 'x',
      permission: 'admin',
      repoRole: 'maintainer',
      goal: '',
      autoIterate: false,
      intervalMinutes: 1440,
    })
    const base = { repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: 'p' }
    store.createJob({ id: 'job_pg_one', ...base })
    assert.throws(() => store.createJob({ id: 'job_pg_two', ...base }), /UNIQUE|constraint/i)
    const index = store.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'jobs_one_active_per_repo'")
    assert.ok(index !== undefined, 'the index the Postgres schema mirrors exists on SQLite')
  } finally {
    store.close()
  }
})

// --- against a real server ---------------------------------------------------
//
// The unit job runs `npm run check` with no database; the CI job for this card
// starts a postgres service container and sets this variable. A skip here is
// loud on purpose: a silently skipped integration is how a schema stops being
// tested at all.

const PG_URL = process.env.FLEDGE_TEST_PG_URL
const integration = { skip: PG_URL === undefined ? 'FLEDGE_TEST_PG_URL is not set' : false }

async function withPool<T>(run: (database: MigrationDatabase) => Promise<T>): Promise<T> {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: PG_URL, max: 4 })
  try {
    return await run(pool)
  } finally {
    await pool.end()
  }
}

async function resetPostgres(database: MigrationDatabase): Promise<void> {
  await database.query('DROP TABLE IF EXISTS jobs, events, fledge_migrations CASCADE')
}

test('postgres: a pending database refuses, apply once migrates, and apply again is a no-op', integration, async () => {
  await withPool(async (database) => {
    await resetPostgres(database)
    await assert.rejects(assertSchemaCurrent(database), PendingMigrationsError)
    const first = await applyMigrations(database)
    assert.equal(first.alreadyCurrent, false)
    await assertSchemaCurrent(database)
    const second = await applyMigrations(database)
    assert.equal(second.alreadyCurrent, true)
    const status = await migrationStatus(database)
    assert.deepEqual(status.pending, [])
    assert.deepEqual(status.applied, loadMigrations().map((m) => m.version))
  })
})

test('postgres: the partial unique index yields one success and one refusal on the last active slot', integration, async () => {
  await withPool(async (database) => {
    await resetPostgres(database)
    await applyMigrations(database)
    const insert = `INSERT INTO jobs (id, repo_id, user_id, status, trigger, goal, callback_hash, created_at)
                    VALUES ($1, 'repo_b1', 'user_b1', 'queued', 'manual', 'g', 'h', now())`
    const results = await Promise.allSettled([database.query(insert, ['job_b1_one']), database.query(insert, ['job_b1_two'])])
    const fulfilled = results.filter((entry) => entry.status === 'fulfilled').length
    const rejected = results.filter((entry) => entry.status === 'rejected') as PromiseRejectedResult[]
    assert.equal(fulfilled, 1, 'one insert takes the slot')
    assert.equal(rejected.length, 1, 'the other is refused')
    assert.match(String(rejected[0]?.reason), /duplicate key|unique/i)
    // A finished row frees the slot, which is what the partial index is for.
    await database.query("UPDATE jobs SET status = 'succeeded' WHERE status = 'queued'")
    await database.query(insert, ['job_b1_three'])
  })
})
