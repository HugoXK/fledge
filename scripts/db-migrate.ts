#!/usr/bin/env tsx
// #1388 b1: the only command that moves the PostgreSQL schema.
//
//   npm run db:migrate                       # what is pending (default: --status)
//   npm run db:migrate -- --status
//   npm run db:migrate -- --apply
//   npm run db:migrate -- --apply --url postgres://user:pass@host:5432/fledge
//
// `--url` falls back to `DATABASE_URL`. The exit codes are the contract an
// operator script reads: 0 = current (or applied and now current), 3 = pending
// or a schema this build is too old for, 2 = usage, 1 = the database refused or
// was unreachable. A `--status` run writes nothing; `--apply` is the only path
// that executes a migration file, and it never runs on process startup.

import { Pool } from 'pg'

import {
  MIGRATION_COMMAND,
  MIGRATIONS_DIR,
  PendingMigrationsError,
  SchemaNewerError,
  applyMigrations,
  loadMigrations,
  migrationStatus,
} from '../src/lib/pgMigrations.js'

const USAGE = 'usage: npm run db:migrate -- [--status | --apply] [--url <postgres-url>]'
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const EXIT_NOT_CURRENT = 3

interface ParsedArgs {
  status: boolean
  apply: boolean
  url: string | null
}

// #1421 review: the documented contract is exit 2 for an unknown flag, so argv
// is validated before anything connects. An unknown token used to be ignored and
// the run went on to a connect that could hang for a minute.
function parseArgs(argv: string[]): ParsedArgs | { usage: string } {
  const parsed: ParsedArgs = { status: false, apply: false, url: null }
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
  if (parsed.status && parsed.apply) {
    console.error(`db:migrate: --status and --apply are different questions\n${USAGE}`)
    return Promise.resolve(EXIT_USAGE)
  }
  const url = (parsed.url ?? process.env.DATABASE_URL ?? '').trim()
  if (url === '') {
    console.error(`db:migrate: no database named (pass --url or set DATABASE_URL)\n${USAGE}`)
    return Promise.resolve(EXIT_USAGE)
  }
  const migrations = loadMigrations()
  // #1421 review: a blackholed host must fail with a sentence, not hang boot.
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 })
  return run(pool, migrations, parsed.apply).finally(() => pool.end())
}

async function run(pool: Pool, migrations: ReturnType<typeof loadMigrations>, apply: boolean): Promise<number> {
  try {
    if (!apply) {
      const report = await migrationStatus(pool, migrations)
      const pending = migrations.filter((migration) => report.pending.includes(migration.version))
      console.log(
        `postgres: ${String(migrations.length)} available, ${String(report.applied.length)} applied, ${String(pending.length)} pending (${MIGRATIONS_DIR})`,
      )
      for (const migration of pending) console.log(`  pending ${migration.file}`)
      if (pending.length > 0) {
        console.error(`db:migrate: ${String(pending.length)} migration(s) pending — apply them with \`${MIGRATION_COMMAND}\``)
        return EXIT_NOT_CURRENT
      }
      console.log('db:migrate: database is current')
      return 0
    }
    const result = await applyMigrations(pool, migrations, {
      onApplied: (migration) => console.log(`  applied ${migration.file}`),
    })
    if (result.alreadyCurrent) {
      console.log('db:migrate: nothing to apply; database is current')
      return 0
    }
    console.log(`db:migrate: applied ${String(result.ran.length)} migration(s); database is current`)
    return 0
  } catch (error) {
    if (error instanceof PendingMigrationsError || error instanceof SchemaNewerError) {
      console.error(`db:migrate: ${error.message}`)
      return EXIT_NOT_CURRENT
    }
    console.error(`db:migrate: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_FAILED
  }
}

process.exitCode = await main()
