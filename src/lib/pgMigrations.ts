// #1388 b1: the Postgres schema is ddl in `db/postgres/`, applied by an explicit
// operator command and never by a process starting up.
//
// This module is the whole runner minus the connection: `applyMigrations` takes
// anything shaped like a query executor, so the plan, the refusal and the
// idempotence are tested with a fake while `scripts/db-migrate.ts` supplies a
// real `pg` pool. Two consequences are deliberate.
//
// - No transaction wraps a migration. A pooled executor has no single
//   connection to hold one, and a migration file is written with
//   `IF NOT EXISTS` everywhere, so a process killed between the ddl and the
//   version row replays that file as a no-op instead of leaving an unrecorded
//   half-applied schema. The version row is written only after its file
//   returns, and `ON CONFLICT DO NOTHING` makes the replay converge. The same
//   reasoning covers two operators running the command at once: a CREATE that
//   loses the race is tolerated, the loser's file replays as a no-op, and its
//   `INSERT ... RETURNING` hands back no row, so it reports no work it did not
//   record.
// - The refusal is a named error carrying the command that fixes it, because
//   the operator sees one sentence in a log: a migration count without the
//   command is a puzzle, not an instruction.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { projectRoot } from './projectRoot.js'

/** Anything that can run one statement: a `pg` Pool, a Client, or a test fake. */
export interface MigrationDatabase {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}

export interface Migration {
  /** 1-based and contiguous; the leading number of the file name. */
  version: number
  /** The words after the number, e.g. `jobs-and-events`. */
  name: string
  file: string
  sql: string
}

export interface MigrationStatus {
  applied: number[]
  pending: number[]
  /**
   * Set when the newest recorded version is beyond the files this build has.
   * Nothing is pending in that state, so a status without this field answered
   * "current" for a schema the runner would refuse — the mistake that made
   * `--status` exit 0 where `docs/deploy.md` promises 3.
   */
  newer: { applied: number; supported: number } | null
}

export interface MigrationResult extends MigrationStatus {
  /** Versions this run executed; empty when the database was already current. */
  ran: number[]
  /** True when the database was already current and nothing ran. */
  alreadyCurrent: boolean
}

export const MIGRATIONS_TABLE = 'fledge_migrations'
export const MIGRATION_COMMAND = 'npm run db:migrate -- --apply'
export const MIGRATIONS_DIR = join(projectRoot(), 'db', 'postgres')

const FILE_PATTERN = /^(\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
  version integer PRIMARY KEY,
  name text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`

export class PendingMigrationsError extends Error {
  readonly pending: number[]

  constructor(pending: Migration[]) {
    const names = pending.map((migration) => `${migration.file}`).join(', ')
    super(
      `pending migrations on this database: ${names}. Apply them with \`${MIGRATION_COMMAND}\`; ` +
        'a process never migrates on startup, so this build refuses to run against this schema until an operator does.',
    )
    this.name = 'PendingMigrationsError'
    this.pending = pending.map((migration) => migration.version)
  }
}

export class SchemaNewerError extends Error {
  constructor(previous: number, supported: number) {
    super(`database schema version ${String(previous)} is newer than this build supports (${String(supported)})`)
    this.name = 'SchemaNewerError'
  }
}

/**
 * The migration files, ordered, validated. A gap, a duplicate, a zero or a name
 * that is not the words of the file name is a refusal at load: a plan that
 * silently skips version 3 is a schema nobody can reason about.
 */
export function loadMigrations(directory: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(directory).filter((file) => file.endsWith('.sql')).sort()
  const migrations = files.map((file) => {
    const match = FILE_PATTERN.exec(file)
    if (match === null) throw new Error(`migration file ${file} is not <version>-<name>.sql`)
    const version = Number(match[1])
    if (!Number.isInteger(version) || version < 1) throw new Error(`migration file ${file} has no usable version`)
    return { version, name: match[2] ?? '', file, sql: readFileSync(join(directory, file), 'utf8') }
  })
  migrations.forEach((migration, index) => {
    const expected = index + 1
    if (migration.version !== expected) {
      throw new Error(`migrations are not contiguous from 1: expected version ${String(expected)}, found ${String(migration.version)} (${migration.file})`)
    }
  })
  return migrations
}

/** The migrations whose version the database does not have, in order. */
export function pendingMigrations(applied: number[], available: Migration[] = loadMigrations()): Migration[] {
  const seen = new Set(applied)
  return available.filter((migration) => !seen.has(migration.version))
}

function supportedVersion(available: Migration[]): number {
  return available.length === 0 ? 0 : (available[available.length - 1]?.version ?? 0)
}

function newestAppliedVersion(applied: number[]): number {
  return applied.length === 0 ? 0 : Math.max(...applied)
}

/** The newer-build condition, computed once so both readers agree. */
function newerThanBuild(applied: number[], available: Migration[]): { applied: number; supported: number } | null {
  const newest = newestAppliedVersion(applied)
  const supported = supportedVersion(available)
  return newest > supported ? { applied: newest, supported } : null
}

/** A duplicate object or a lost `pg_type` race: `IF NOT EXISTS` is not atomic. */
function isConcurrentCreate(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === '42P07' || code === '23505'
}

async function ensureTable(database: MigrationDatabase): Promise<void> {
  try {
    await database.query(CREATE_TABLE)
  } catch (error) {
    // Two operators can reach a fresh database in the same second; PostgreSQL
    // answers the loser with a duplicate-object error instead of a no-op. That
    // is a resolved race when the table is there now, and a real failure when
    // it is not — the caller must not swallow a broken connection.
    if (!isConcurrentCreate(error)) throw error
    const probe = await database.query('SELECT to_regclass($1) AS present', [MIGRATIONS_TABLE])
    const present = probe.rows[0]?.present
    if (present === null || present === undefined) throw error
  }
}

// #1421 review: the read path must not create the bookkeeping table. A missing
// table is not an error and not a reason to write — it is exactly "no version is
// recorded", so every migration is pending and the operator sees the command
// that creates it. `to_regclass` answers presence without touching the catalog.
async function appliedVersions(database: MigrationDatabase): Promise<{ exists: boolean; applied: number[] }> {
  const probe = await database.query('SELECT to_regclass($1) AS present', [MIGRATIONS_TABLE])
  const present = probe.rows[0]?.present
  if (present === null || present === undefined) return { exists: false, applied: [] }
  const result = await database.query(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY version`)
  return { exists: true, applied: result.rows.map((row) => Number(row.version)).filter((version) => Number.isInteger(version)) }
}

/** What the database has and what it lacks; reads only, never writes. */
export async function migrationStatus(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<MigrationStatus> {
  const { applied } = await appliedVersions(database)
  return {
    applied,
    pending: pendingMigrations(applied, available).map((migration) => migration.version),
    newer: newerThanBuild(applied, available),
  }
}

/**
 * Refuse a database a process may not run against. Called before the store is
 * opened on any path that names a Postgres database, so a deployment that forgot
 * the operator step fails with the command instead of writing to a schema it
 * does not understand.
 */
export async function assertSchemaCurrent(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<void> {
  const status = await migrationStatus(database, available)
  if (status.newer !== null) throw new SchemaNewerError(status.newer.applied, status.newer.supported)
  const pending = available.filter((migration) => status.pending.includes(migration.version))
  if (pending.length > 0) throw new PendingMigrationsError(pending)
}

/**
 * Apply every pending migration, recording each version after its file
 * returns. This is the only path that creates the bookkeeping table. A current
 * database gets a report and no statement beyond the reads, so the second run
 * is the no-op the card asks for.
 */
export async function applyMigrations(database: MigrationDatabase, available: Migration[] = loadMigrations(), options: { onApplied?: (migration: Migration) => void } = {}): Promise<MigrationResult> {
  const { exists, applied } = await appliedVersions(database)
  const newer = newerThanBuild(applied, available)
  if (newer !== null) throw new SchemaNewerError(newer.applied, newer.supported)
  // Created only when absent, and only after the version check: a current
  // database gets reads only, and a newer one is refused without a statement.
  if (!exists) await ensureTable(database)
  const pending = pendingMigrations(applied, available)
  const ran: number[] = []
  for (const migration of pending) {
    await database.query(migration.sql)
    const recorded = await database.query(
      `INSERT INTO ${MIGRATIONS_TABLE} (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING RETURNING version`,
      [migration.version, migration.name],
    )
    // Another runner may have recorded this version while this one was reading
    // the file. `RETURNING` is the only honest answer: a version this run did
    // not write is not in `ran`, and `onApplied` is not told about it.
    if (recorded.rows.length === 0) continue
    ran.push(migration.version)
    options.onApplied?.(migration)
  }
  // `applied` keeps the status meaning (what the database has, after this run);
  // `ran` is this run's own work. #1421 review: the two used to share a name.
  // When a version arrived from another runner, the list read before the loop is
  // stale, so the answer is re-read instead of composed.
  const after = ran.length === pending.length ? [...applied, ...ran] : (await appliedVersions(database)).applied
  return {
    applied: after,
    ran,
    pending: pendingMigrations(after, available).map((migration) => migration.version),
    // Recomputed from what the database has now: a runner from a newer build can
    // record a version while this one is working, and the caller must not read
    // the result as "current" without seeing that.
    newer: newerThanBuild(after, available),
    alreadyCurrent: pending.length === 0,
  }
}
