// #1388 b1: the Postgres schema is ddl the operator applies, never something a
// process does on startup. These tests pin the three promises that make that
// true — the plan the runner prints, the refusal a pending database gets, and
// the idempotence of a second run — against a fake executor, so they run in the
// unit job. The last group talks to a real server through `FLEDGE_TEST_PG_URL`,
// which is what the CI job's service container provides, and is skipped (loudly)
// when it is unset.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { Store } from '../src/db.js'
import {
  ADOPT_DIGESTS_COMMAND,
  MIGRATIONS_DIR,
  MIGRATION_COMMAND,
  MIGRATIONS_TABLE,
  MigrationDriftError,
  PendingMigrationsError,
  SchemaNewerError,
  adoptMigrationDigests,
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
  /** What each recorded version wrote: a row from before this build has no digest. */
  readonly names = new Map<number, string>()
  readonly digests = new Map<number, string | null>()
  hasTable = false
  /** False for a table created by a build that recorded no digest at all. */
  hasDigestColumn = true
  failOn: string | null = null
  /** Another runner creates the bookkeeping table first: our CREATE loses the race. */
  raceCreate = false
  /** A losing CREATE that still leaves no table — a real failure, not a resolved race. */
  raceCreateLeavesNoTable = false
  /** A version that lands in the ledger between our probe and our insert. */
  raceInsertVersion: number | null = null

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>> }> {
    this.statements.push(sql)
    if (this.failOn !== null && new RegExp(this.failOn).test(sql)) throw new Error('boom')
    if (/SELECT to_regclass/.test(sql)) return { rows: [{ present: this.hasTable ? MIGRATIONS_TABLE : null }] }
    if (/CREATE TABLE IF NOT EXISTS fledge_migrations/.test(sql)) {
      if (this.raceCreate) {
        if (!this.raceCreateLeavesNoTable) this.hasTable = true
        throw Object.assign(new Error('duplicate key value violates unique constraint "pg_type_typname_nsp_index"'), { code: '23505' })
      }
      this.hasTable = true
      return { rows: [] }
    }
    if (/SELECT version, name, digest FROM fledge_migrations/.test(sql)) {
      // A real server answers `column "digest" does not exist`; the reader must
      // still work on a table an older build created.
      if (!this.hasDigestColumn) throw Object.assign(new Error('column "digest" does not exist'), { code: '42703' })
      return {
        rows: this.versions.map((version) => ({
          version,
          name: this.names.get(version) ?? 'unknown',
          digest: this.digests.get(version) ?? null,
        })),
      }
    }
    if (/SELECT version, name FROM fledge_migrations/.test(sql)) {
      return { rows: this.versions.map((version) => ({ version, name: this.names.get(version) ?? 'unknown' })) }
    }
    if (/INSERT INTO fledge_migrations/.test(sql)) {
      const version = Number(params[0])
      if (this.raceInsertVersion === version && !this.versions.includes(version)) {
        this.versions.push(version)
        this.names.set(version, String(params[1]))
        this.digests.set(version, (params[2] as string | null) ?? null)
      }
      // `ON CONFLICT (version) DO NOTHING ... RETURNING` records nothing, and
      // returns no row, when another runner got there first.
      if (this.versions.includes(version)) return { rows: [] }
      this.versions.push(version)
      this.names.set(version, String(params[1]))
      this.digests.set(version, (params[2] as string | null) ?? null)
      return { rows: [{ version }] }
    }
    if (/ALTER TABLE fledge_migrations ADD COLUMN IF NOT EXISTS digest/.test(sql)) {
      this.hasDigestColumn = true
      return { rows: [] }
    }
    if (/UPDATE fledge_migrations SET digest/.test(sql)) {
      const version = Number(params[1])
      const current = this.digests.get(version) ?? null
      if (!this.versions.includes(version) || current !== null) return { rows: [] }
      this.digests.set(version, String(params[0]))
      return { rows: [{ version }] }
    }
    return { rows: [] }
  }

  /** Every statement that is not a read: the read path must leave this empty. */
  writes(): string[] {
    return this.statements.filter((sql) => !/^\s*SELECT\b/i.test(sql))
  }

  /** CREATE TABLE only, so a second apply can prove it creates nothing. */
  ddl(): string[] {
    return this.statements.filter((sql) => /^\s*CREATE\s/i.test(sql))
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
  assert.deepEqual(database.writes(), [], 'a refusal writes nothing at all')
})

// #1421 review: the read path used to create the bookkeeping table, so
// "--status writes nothing" was false. A fresh database is not an error — it is
// "no version recorded", which reads as every migration pending.
test('status and the startup guard read a fresh database without writing', async () => {
  const database = new FakeDatabase()
  const migrations = loadMigrations()
  const status = await migrationStatus(database)
  assert.deepEqual(status.applied, [])
  assert.deepEqual(status.pending, migrations.map((migration) => migration.version))
  assert.deepEqual(database.writes(), [], 'status creates no table')

  await assert.rejects(guardPostgresStartup(database), PendingMigrationsError)
  assert.deepEqual(database.writes(), [], 'the startup guard creates no table either')
  assert.equal(database.hasTable, false, 'the bookkeeping table is still absent')
})

test('the second apply is a no-op that says so and executes no migration', async () => {
  const database = new FakeDatabase()
  const first: MigrationResult = await applyMigrations(database)
  assert.equal(first.alreadyCurrent, false)
  assert.deepEqual(first.ran, loadMigrations().map((m) => m.version), 'ran is this run\'s work')
  assert.deepEqual(first.applied, loadMigrations().map((m) => m.version), 'applied is still what the database has')
  const afterFirst = database.ddl().length
  assert.equal(afterFirst, 1, 'the bookkeeping table is created')

  const writesAfterFirst = database.writes().length
  const second = await applyMigrations(database)
  assert.equal(second.alreadyCurrent, true)
  assert.deepEqual(second.ran, [], 'nothing is applied twice')
  assert.equal(database.ddl().length, afterFirst, 'no second create')
  assert.equal(database.writes().length, writesAfterFirst, 'a current database gets reads only')
  const status = await migrationStatus(database)
  assert.deepEqual(status.pending, [])
})

test('a database from a newer build is refused instead of migrated', async () => {
  const database = new FakeDatabase()
  // A recorded version above this build means the bookkeeping table exists.
  database.hasTable = true
  database.versions = [999]
  await assert.rejects(applyMigrations(database), (error: unknown) => {
    assert.ok(error instanceof SchemaNewerError)
    assert.match(error.message, /newer than this build supports/)
    return true
  })
  assert.deepEqual(database.writes(), [], 'a newer schema is never touched, not even the bookkeeping table')
})

// #1421 re-review, Reviewer 1's first finding: `--status` asked only "is
// anything pending?", so a database from a newer build — nothing pending, one
// version this build cannot read — answered "database is current" and exited 0,
// while `--apply` on the same database refused it. Status has to carry the fact.
test('a database from a newer build is reported as newer, not as current', async () => {
  const migrations = loadMigrations()
  const newerVersion = migrations.length + 1
  const database = new FakeDatabase()
  database.hasTable = true
  database.versions = [...migrations.map((migration) => migration.version), newerVersion]
  const status = await migrationStatus(database)
  assert.deepEqual(status.pending, [], 'nothing is pending, which is why "current" was the wrong answer')
  assert.deepEqual(status.newer, { applied: newerVersion, supported: migrations.length })
  await assert.rejects(assertSchemaCurrent(database), SchemaNewerError)
  assert.deepEqual(database.writes(), [], 'a newer schema is still read only')
})

// Reviewer 1's second finding, both halves. `ran` is this run's own work, so a
// version another runner recorded between our probe and our insert is not ours;
// and a CREATE that loses to a concurrent runner is a resolved race, not a
// crash, because the loser's migration file is `IF NOT EXISTS` all the way down.
test('a version another runner recorded is not claimed as this run\'s work', async () => {
  const migrations = loadMigrations()
  const done = migrations.slice(0, -1).map((migration) => migration.version)
  const raced = migrations[migrations.length - 1]!.version
  const database = new FakeDatabase()
  database.versions = [...done]
  database.raceInsertVersion = raced
  const claimed: number[] = []
  const result = await applyMigrations(database, migrations, { onApplied: (migration) => claimed.push(migration.version) })
  assert.deepEqual(result.ran, [], 'this run recorded nothing')
  assert.deepEqual(claimed, [], 'and it does not report the file as applied')
  assert.deepEqual(result.applied, migrations.map((migration) => migration.version), 'the database has the version, recorded by the other runner')
  assert.deepEqual(database.versions, migrations.map((migration) => migration.version), 'the ledger holds one row per version, not two')
})

test('a runner that loses the CREATE race converges instead of crashing', async () => {
  const migrations = loadMigrations()
  const database = new FakeDatabase()
  database.raceCreate = true
  const result = await applyMigrations(database)
  assert.deepEqual(result.applied, migrations.map((migration) => migration.version), 'the schema is at every version exactly once')
  assert.deepEqual(database.versions, migrations.map((migration) => migration.version), 'the ledger holds one row per version, not two')
})

test('a CREATE that fails and still leaves no table is an error, not a resolved race', async () => {
  const database = new FakeDatabase()
  database.raceCreate = true
  database.raceCreateLeavesNoTable = true
  await assert.rejects(applyMigrations(database), /duplicate key value/)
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
  assert.deepEqual(database.writes(), [], 'the boot guard writes nothing before it refuses')
})

// #1421 review: `docs/deploy.md` promises exit 2 for an unknown flag, and the
// parser used to ignore one and connect. This runs the real CLI: the usage answer
// is a code path an operator script reads, so it is tested as a process.
test('db:migrate answers an unknown flag with usage and exit 2, without connecting', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const cli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'scripts/db-migrate.ts', ...args], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: '' },
    encoding: 'utf8',
    timeout: 60_000,
  })

  const unknown = run('--nosuchflag')
  assert.equal(unknown.status, 2, `expected exit 2, got ${String(unknown.status)}: ${String(unknown.stderr)}`)
  assert.match(unknown.stderr, /unknown argument --nosuchflag/)
  assert.match(unknown.stderr, /usage: npm run db:migrate/)

  const missingValue = run('--url')
  assert.equal(missingValue.status, 2)
  assert.match(missingValue.stderr, /--url needs a value/)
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

// --- digests (#1646) ---------------------------------------------------------
//
// A version row says that a file ran; the digest says which bytes ran. The cases
// below pin the three answers that follow: an edited file is drift, a renamed
// file is drift, and a row from a build that recorded no digest is *unknown* —
// not drift, not matching, and fixable by exactly one operator command.

function recordedDatabase(migrations = loadMigrations()): FakeDatabase {
  const database = new FakeDatabase()
  database.hasTable = true
  database.versions = migrations.map((migration) => migration.version)
  for (const migration of migrations) {
    database.names.set(migration.version, migration.name)
    database.digests.set(migration.version, migration.digest)
  }
  return database
}

test('an edited migration file is drift: status and the guard refuse by version, file and command', async () => {
  const migrations = loadMigrations()
  const edited = migrations[1]!
  const database = recordedDatabase(migrations)
  database.digests.set(edited.version, 'f'.repeat(64))

  const status = await migrationStatus(database)
  assert.deepEqual(status.pending, [], 'the version is recorded, so nothing looks pending — which is the bug')
  assert.equal(status.drift?.version, edited.version)
  assert.equal(status.drift?.file, edited.file)
  assert.equal(status.drift?.reason, 'digest')

  await assert.rejects(assertSchemaCurrent(database), (error: unknown) => {
    assert.ok(error instanceof MigrationDriftError, `expected MigrationDriftError, got ${String(error)}`)
    assert.ok(error.message.includes(edited.file), 'the refusal names the file')
    assert.ok(error.message.includes(`version ${String(edited.version)}`), 'and the version')
    assert.ok(error.message.includes(ADOPT_DIGESTS_COMMAND), 'and the command that resolves it')
    return true
  })
  await assert.rejects(guardPostgresStartup(database), MigrationDriftError, 'drift is refused before the missing adapter is named')
  assert.deepEqual(database.writes(), [], 'reading the record writes nothing')
})

test('a renamed migration file is drift even when its bytes are unchanged', async () => {
  const migrations = loadMigrations()
  const renamed = migrations[0]!
  const database = recordedDatabase(migrations)
  database.names.set(renamed.version, 'the-old-name')

  const status = await migrationStatus(database)
  assert.deepEqual(status.pending, [], 'a rename is not a pending version')
  assert.equal(status.drift?.reason, 'name', 'the recorded name is compared, not only the bytes')
  await assert.rejects(assertSchemaCurrent(database), MigrationDriftError)
})

test('a row recorded before digests is unknown, not drift, and the read path still works', async () => {
  const migrations = loadMigrations()
  const database = recordedDatabase(migrations)
  // The table itself predates the column, so the row carries no digest at all.
  database.hasDigestColumn = false
  database.digests.clear()

  const status = await migrationStatus(database)
  assert.deepEqual(status.unknown, migrations.map((migration) => migration.version), 'every row is unknown')
  assert.equal(status.drift, null, 'unknown is not drift')
  assert.deepEqual(status.pending, [], 'and it does not read as pending either')
  await assertSchemaCurrent(database)
  assert.deepEqual(database.writes(), [], 'an unknown row must not make --status write the column')
})

test('adoption writes a digest for exactly the unknown rows and never rewrites a recorded one', async () => {
  const migrations = loadMigrations()
  const unknown = migrations[1]!
  const recorded = migrations[2]!
  const unchangedDigest = 'a'.repeat(64)
  const database = recordedDatabase(migrations)
  database.digests.set(unknown.version, null)
  database.digests.set(recorded.version, unchangedDigest)

  const first = await adoptMigrationDigests(database)
  assert.deepEqual(first.adopted, [unknown.version], 'exactly the row with no digest')
  assert.equal(database.digests.get(unknown.version), unknown.digest, 'the current file bytes are adopted')
  assert.equal(database.digests.get(recorded.version), unchangedDigest, 'a recorded digest is never rewritten')

  const second = await adoptMigrationDigests(database)
  assert.deepEqual(second.adopted, [], 'the second run has nothing to adopt')
  assert.equal(database.statements.filter((sql) => /^\s*UPDATE\s/i.test(sql)).length, 1, 'and issues no second UPDATE')

  // Adoption fixed the unknown row and left the drift alone: the drift still refuses.
  await assert.rejects(assertSchemaCurrent(database), MigrationDriftError)
})

test('adoption adds the digest column to a table an older build created', async () => {
  const migrations = loadMigrations()
  const database = recordedDatabase(migrations)
  database.hasDigestColumn = false
  database.digests.clear()

  const adopted = await adoptMigrationDigests(database)
  assert.deepEqual(adopted.adopted, migrations.map((migration) => migration.version))
  assert.equal(database.hasDigestColumn, true, 'the column is added by the command that writes')
  const status = await migrationStatus(database)
  assert.deepEqual(status.unknown, [])
  assert.equal(status.drift, null)
  assert.deepEqual(status.pending, [])
})

test('an applied version with a matching digest is skipped, and only the pending file runs', async () => {
  const migrations = loadMigrations()
  const last = migrations[migrations.length - 1]!
  const database = recordedDatabase(migrations.slice(0, -1))

  const result = await applyMigrations(database)
  assert.deepEqual(result.ran, [last.version], 'the pending version is this run\'s work')
  assert.equal(result.alreadyCurrent, false)
  assert.ok(database.statements.includes(last.sql), 'the pending file ran')
  for (const migration of migrations.slice(0, -1)) {
    assert.ok(!database.statements.includes(migration.sql), `${migration.file} matched its digest, so it was not executed`)
  }
  assert.deepEqual(database.ddl(), [], 'the bookkeeping table already exists')

  const current = recordedDatabase(migrations)
  const second = await applyMigrations(current)
  assert.equal(second.alreadyCurrent, true, 'every version matches its digest, so nothing is pending')
  assert.deepEqual(second.ran, [])
  assert.deepEqual(current.writes(), [], 'a matching database gets reads only')
  assert.deepEqual(second.unknown, [])
  assert.equal(second.drift, null)
})

test('the refusal order is pending, then drift, then newer', async () => {
  const migrations = loadMigrations()
  // A pending version next to a drifted one: the missing migration is the
  // operator's first fix, so it must be the sentence they read.
  const pendingDatabase = recordedDatabase(migrations)
  const missing = migrations[1]!
  pendingDatabase.versions = pendingDatabase.versions.filter((version) => version !== missing.version)
  pendingDatabase.digests.set(migrations[0]!.version, 'b'.repeat(64))
  await assert.rejects(assertSchemaCurrent(pendingDatabase), PendingMigrationsError)

  // A drifted version next to one this build cannot read: the drift is the
  // answer, not "your database is newer".
  const driftedDatabase = recordedDatabase(migrations)
  driftedDatabase.versions = [...driftedDatabase.versions, migrations.length + 1]
  driftedDatabase.names.set(migrations.length + 1, 'from-a-newer-build')
  driftedDatabase.digests.set(migrations.length + 1, 'c'.repeat(64))
  driftedDatabase.digests.set(migrations[0]!.version, 'b'.repeat(64))
  await assert.rejects(assertSchemaCurrent(driftedDatabase), MigrationDriftError)
})

test('apply refuses a drifted database instead of running its pending files', async () => {
  const migrations = loadMigrations()
  const missing = migrations[migrations.length - 1]!
  const database = recordedDatabase(migrations.slice(0, -1))
  database.digests.set(migrations[0]!.version, 'b'.repeat(64))

  await assert.rejects(applyMigrations(database), MigrationDriftError)
  assert.deepEqual(database.writes(), [], 'no migration ran and nothing was recorded')
  assert.ok(!database.statements.includes(missing.sql), 'the pending file was not executed either')
})

test('db:migrate names the adoption command and refuses two questions at once', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const cli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'scripts/db-migrate.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: '' },
  })

  const both = run('--status', '--adopt-digests')
  assert.equal(both.status, 2)
  assert.match(both.stderr, /--status and --adopt-digests are different questions/)
  assert.match(both.stderr, /--adopt-digests/, 'the usage line names the flag, so the operator can find it')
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
// #1421 review: the reset below DROPs tables in whatever database the URL names.
// The opt-in is separate from the URL on purpose: naming a database is not the
// same statement as saying it may be destroyed. CI's service container sets both.
const PG_ALLOW_DROP = process.env.FLEDGE_TEST_PG_ALLOW_DROP === '1'
const integration = {
  skip: PG_URL === undefined
    ? 'FLEDGE_TEST_PG_URL is not set'
    : PG_ALLOW_DROP ? false : 'FLEDGE_TEST_PG_ALLOW_DROP is not 1, so the destructive reset is refused',
}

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
  if (!PG_ALLOW_DROP) throw new Error('resetPostgres: FLEDGE_TEST_PG_ALLOW_DROP is not 1')
  await database.query('DROP TABLE IF EXISTS review_routing, jobs, events, fledge_migrations CASCADE')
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

// #1421 re-review: the unit case above pins the shape; this one pins it on a
// server, because `to_regclass` and a recorded version beyond the build's files
// are the two facts the answer rests on.
test('postgres: status calls a schema newer than this build newer, not current', integration, async () => {
  await withPool(async (database) => {
    await resetPostgres(database)
    await applyMigrations(database)
    const newerVersion = loadMigrations().length + 1
    await database.query('INSERT INTO fledge_migrations (version, name) VALUES ($1, $2)', [newerVersion, 'from-a-newer-build'])
    const status = await migrationStatus(database)
    assert.deepEqual(status.pending, [], 'nothing is pending — that is why "current" was the wrong answer')
    assert.deepEqual(status.newer, { applied: newerVersion, supported: loadMigrations().length })
    await assert.rejects(assertSchemaCurrent(database), SchemaNewerError)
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
