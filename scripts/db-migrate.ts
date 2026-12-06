#!/usr/bin/env tsx
// #1388 b1: the only command that moves the PostgreSQL schema.
//
//   npm run db:migrate                       # what is pending (default: --status)
//   npm run db:migrate -- --status
//   npm run db:migrate -- --apply
//   npm run db:migrate -- --adopt-digests
//   npm run db:migrate -- --apply --url postgres://user:pass@host:5432/fledge
//
// `--url` falls back to `DATABASE_URL`. The exit codes are the contract an
// operator script reads: 0 = current (or applied and now current), 3 = pending,
// a file that no longer matches the row that recorded it, or a schema this build
// is too old for, 2 = usage, 1 = the database refused or was unreachable. A
// `--status` run writes nothing; `--apply` is the only path that executes a
// migration file, and it never runs on process startup. `--adopt-digests` writes
// only the digest of rows that have none, for a database migrated before digests
// were recorded (#1646).
//
// `--apply` and `--adopt-digests` hold a session advisory lock for the whole
// run. Two operators starting at once is the one shape where `IF NOT EXISTS` is
// not enough: PostgreSQL checks existence and inserts the type row separately,
// so two concurrent CREATE TABLE statements race on `pg_type_typname_nsp_index`
// and one of them dies. The lock needs one session, which is why this command
// connects a Client rather than querying a Pool: the runner's
// `MigrationDatabase` seam is deliberately connectionless, and the lock belongs
// to the command.

import { Client } from 'pg'

import {
  ADOPT_DIGESTS_COMMAND,
  MIGRATION_COMMAND,
  MIGRATIONS_DIR,
  MigrationDriftError,
  PendingMigrationsError,
  SchemaNewerError,
  adoptMigrationDigests,
  applyMigrations,
  loadMigrations,
  migrationStatus,
  type MigrationDatabase,
} from '../src/lib/pgMigrations.js'

const USAGE = 'usage: npm run db:migrate -- [--status | --apply | --adopt-digests] [--url <postgres-url>]'
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const EXIT_NOT_CURRENT = 3
// `hashtext` is the server's own hash, so the key is the same string in every
// deployment without a magic number in this file.
const LOCK = "hashtext('fledge:db-migrate')"

type Mode = 'status' | 'apply' | 'adopt'

interface ParsedArgs {
  status: boolean
  apply: boolean
  adopt: boolean
  url: string | null
}

// #1421 review: the documented contract is exit 2 for an unknown flag, so argv
// is validated before anything connects. An unknown token used to be ignored and
// the run went on to a connect that could hang for a minute.
function parseArgs(argv: string[]): ParsedArgs | { usage: string } {
  const parsed: ParsedArgs = { status: false, apply: false, adopt: false, url: null }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? ''
    if (token === '--status') {
      parsed.status = true
      continue
    }
    if (token === '--apply') {
      parsed.apply = true
      continue
    }
    if (token === '--adopt-digests') {
      parsed.adopt = true
      continue
    }
    if (token === '--url') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) return { usage: '--url needs a value' }
      parsed.url = value
      index += 1
      continue
    }
    return { usage: `unknown argument ${token}` }
  }
  return parsed
}

function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2))
  if ('usage' in parsed) {
    console.error(`db:migrate: ${parsed.usage}\n${USAGE}`)
    return Promise.resolve(EXIT_USAGE)
  }
  const questions = [
    parsed.status ? '--status' : null,
    parsed.apply ? '--apply' : null,
    parsed.adopt ? '--adopt-digests' : null,
  ].filter((question): question is string => question !== null)
  if (questions.length > 1) {
    console.error(`db:migrate: ${questions.join(' and ')} are different questions\n${USAGE}`)
    return Promise.resolve(EXIT_USAGE)
  }
  const url = (parsed.url ?? process.env.DATABASE_URL ?? '').trim()
  if (url === '') {
    console.error(`db:migrate: no database named (pass --url or set DATABASE_URL)\n${USAGE}`)
    return Promise.resolve(EXIT_USAGE)
  }
  const migrations = loadMigrations()
  // #1421 review: a blackholed host must fail with a sentence, not hang boot.
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 })
  const mode: Mode = parsed.adopt ? 'adopt' : parsed.apply ? 'apply' : 'status'
  return withClient(client, async () => {
    if (mode === 'status') return run(client, migrations, mode)
    await client.query(`SELECT pg_advisory_lock(${LOCK})`)
    try {
      return await run(client, migrations, mode)
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${LOCK})`)
    }
  })
}

async function withClient<T>(client: Client, body: () => Promise<T>): Promise<T> {
  await client.connect()
  try {
    return await body()
  } finally {
    await client.end()
  }
}

async function run(pool: MigrationDatabase, migrations: ReturnType<typeof loadMigrations>, mode: Mode): Promise<number> {
  try {
    if (mode === 'adopt') {
      const adoption = await adoptMigrationDigests(pool, migrations)
      if (adoption.adopted.length === 0) {
        console.log('db:migrate: every row already records a digest; nothing to adopt')
        return 0
      }
      console.log(`db:migrate: adopted ${String(adoption.adopted.length)} digest(s) from the files on disk`)
      return 0
    }
    if (mode === 'status') {
      const report = await migrationStatus(pool, migrations)
      const pending = migrations.filter((migration) => report.pending.includes(migration.version))
      console.log(
        `postgres: ${String(migrations.length)} available, ${String(report.applied.length)} applied, ${String(pending.length)} pending (${MIGRATIONS_DIR})`,
      )
      for (const migration of pending) console.log(`  pending ${migration.file}`)
      // #1646: a row recorded before digests existed is neither current nor
      // drifted. It is reported with the command that turns it into a
      // comparison, and it does not block a run.
      for (const version of report.unknown) {
        const migration = migrations.find((candidate) => candidate.version === version)
        console.log(`  unknown ${migration?.file ?? `version ${String(version)}`} (recorded before digests; adopt with \`${ADOPT_DIGESTS_COMMAND}\`)`)
      }
      // #1421 re-review: a newer schema has nothing pending, so the pending test
      // alone answered "current" and exited 0 where `docs/deploy.md` promises 3.
      // The catch below turns this into the documented exit code and sentence.
      if (pending.length > 0) {
        console.error(`db:migrate: ${String(pending.length)} migration(s) pending — apply them with \`${MIGRATION_COMMAND}\``)
        return EXIT_NOT_CURRENT
      }
      // #1646: pending first, then drift, then newer — the order
      // `assertSchemaCurrent` keeps, in the sentence an operator reads.
      if (report.drift !== null) throw new MigrationDriftError(report.drift)
      if (report.newer !== null) throw new SchemaNewerError(report.newer.applied, report.newer.supported)
      console.log('db:migrate: database is current')
      return 0
    }
    const result = await applyMigrations(pool, migrations, {
      onApplied: (migration) => console.log(`  applied ${migration.file}`),
    })
    // `ran` empty is also what a run that lost the race reports: the work is
    // done and recorded, just not by this process.
    if (result.alreadyCurrent || result.ran.length === 0) {
      console.log('db:migrate: nothing to apply; database is current')
      return 0
    }
    console.log(`db:migrate: applied ${String(result.ran.length)} migration(s); database is current`)
    return 0
  } catch (error) {
    if (error instanceof PendingMigrationsError || error instanceof SchemaNewerError || error instanceof MigrationDriftError) {
      console.error(`db:migrate: ${error.message}`)
      return EXIT_NOT_CURRENT
    }
    console.error(`db:migrate: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_FAILED
  }
}

process.exitCode = await main()
