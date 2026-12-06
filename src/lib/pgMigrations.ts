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
//
// #1646: that reasoning covers a replay of the *same* file. It says nothing
// about a file whose bytes changed after it ran — the ddl is never re-executed,
// so the schema keeps the old shape and the version row keeps saying "applied".
// A row therefore records the digest of the file it ran, and every reader
// compares it with the file on disk: a mismatch is drift, refused by name, never
// a silent pass. A row written before digests existed has NULL there: unknown is
// its own answer (not drift, not matching) and one operator command adopts it.

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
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
  /** sha256 of the file's bytes, lowercase hex: what a recorded row is compared against. */
  digest: string
}

/** One row of `fledge_migrations`, as the runner reads it. */
export interface AppliedMigration {
  version: number
  name: string
  /** NULL for a row recorded by a build that kept no digests. */
  digest: string | null
}

export interface MigrationDrift {
  version: number
  file: string
  /** `digest` when the bytes changed, `name` when the file was renamed. */
  reason: 'digest' | 'name'
  recordedName: string
  recordedDigest: string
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
  /**
   * Versions whose row carries no digest: recorded before this build could
   * compare one. Neither current nor drifted, so it is reported and does not
   * block; `adoptMigrationDigests` turns them into comparisons.
   */
  unknown: number[]
  /** The first recorded version whose file no longer matches it, or null. */
  drift: MigrationDrift | null
}

export interface MigrationResult extends MigrationStatus {
  /** Versions this run executed; empty when the database was already current. */
  ran: number[]
  /** True when the database was already current and nothing ran. */
  alreadyCurrent: boolean
}

export interface MigrationAdoption {
  /** Versions whose NULL digest this run filled from the file on disk. */
  adopted: number[]
}

export const MIGRATIONS_TABLE = 'fledge_migrations'
export const MIGRATION_COMMAND = 'npm run db:migrate -- --apply'
export const ADOPT_DIGESTS_COMMAND = 'npm run db:migrate -- --adopt-digests'
export const MIGRATIONS_DIR = join(projectRoot(), 'db', 'postgres')

const FILE_PATTERN = /^(\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
  version integer PRIMARY KEY,
  name text NOT NULL,
  digest text,
  applied_at timestamptz NOT NULL DEFAULT now()
)`
// A table created before #1646 has the version row and no column to compare.
// Added by a command that writes (apply or --adopt-digests), never by a read.
const ADD_DIGEST_COLUMN = `ALTER TABLE ${MIGRATIONS_TABLE} ADD COLUMN IF NOT EXISTS digest text`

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
 * The database applied one file and holds a different one at the same version.
 * Named, with the file and the command: restoring the file and adopting the new
 * bytes are opposite fixes, so the operator has to be told which question they
 * are answering.
 */
export class MigrationDriftError extends Error {
  readonly drift: MigrationDrift

  constructor(drift: MigrationDrift) {
    const cause = drift.reason === 'name'
      ? `the file was renamed: the row records name \`${drift.recordedName}\``
      : `the file's bytes changed after it was applied (recorded digest ${drift.recordedDigest.slice(0, 12)}…)`
    super(
      `migration ${drift.file} (version ${String(drift.version)}) no longer matches this database: ${cause}. ` +
        'The schema keeps the shape the old file produced and nothing here repairs it. Restore the file, or, ' +
        `if the change is intended, adopt the current digest with \`${ADOPT_DIGESTS_COMMAND}\`.`,
    )
    this.name = 'MigrationDriftError'
    this.drift = drift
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
    // The digest is over the bytes, not over a decoded string: a trailing-newline
    // or encoding change is exactly the edit this has to notice.
    const bytes = readFileSync(join(directory, file))
    return {
      version,
      name: match[2] ?? '',
      file,
      sql: bytes.toString('utf8'),
      digest: createHash('sha256').update(bytes).digest('hex'),
    }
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

/**
 * The first recorded version whose file disagrees with it. A version this build
 * has no file for is the newer-build case, not drift; a NULL digest is unknown,
 * not drift. The name is compared beside the bytes so a rename is caught even
 * when the content is identical.
 */
function driftFor(recorded: AppliedMigration[], available: Migration[]): MigrationDrift | null {
  const byVersion = new Map(available.map((migration) => [migration.version, migration]))
  for (const row of recorded) {
    const migration = byVersion.get(row.version)
    if (migration === undefined || row.digest === null) continue
    const reason: MigrationDrift['reason'] | null =
      row.digest !== migration.digest ? 'digest' : row.name !== migration.name ? 'name' : null
    if (reason === null) continue
    return { version: row.version, file: migration.file, reason, recordedName: row.name, recordedDigest: row.digest }
  }
  return null
}

/** A duplicate object or a lost `pg_type` race: `IF NOT EXISTS` is not atomic. */
function isConcurrentCreate(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === '42P07' || code === '23505'
}

/** `undefined_column`: the table predates the digest column. */
function isMissingDigestColumn(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '42703'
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

async function ensureDigestColumn(database: MigrationDatabase): Promise<void> {
  await database.query(ADD_DIGEST_COLUMN)
}

interface AppliedRows {
  exists: boolean
  /** False when the table exists without the digest column: every row is unknown. */
  hasDigest: boolean
  rows: AppliedMigration[]
}

// #1421 review: the read path must not create the bookkeeping table. A missing
// table is not an error and not a reason to write — it is exactly "no version is
// recorded", so every migration is pending and the operator sees the command
// that creates it. `to_regclass` answers presence without touching the catalog.
// #1646: the same rule applies to the digest column — a table an older build
// created is read through a fallback, and only a command that writes adds it.
async function appliedVersions(database: MigrationDatabase): Promise<AppliedRows> {
  const probe = await database.query('SELECT to_regclass($1) AS present', [MIGRATIONS_TABLE])
  const present = probe.rows[0]?.present
  if (present === null || present === undefined) return { exists: false, hasDigest: true, rows: [] }

  let raw: Array<Record<string, unknown>>
  try {
    const result = await database.query(`SELECT version, name, digest FROM ${MIGRATIONS_TABLE} ORDER BY version`)
    raw = result.rows
  } catch (error) {
    if (!isMissingDigestColumn(error)) throw error
    const result = await database.query(`SELECT version, name FROM ${MIGRATIONS_TABLE} ORDER BY version`)
    return { exists: true, hasDigest: false, rows: rowsOf(result.rows) }
  }
  return { exists: true, hasDigest: true, rows: rowsOf(raw) }
}

function rowsOf(rows: Array<Record<string, unknown>>): AppliedMigration[] {
  return rows
    .map((row) => ({
      version: Number(row.version),
      name: typeof row.name === 'string' ? row.name : '',
      digest: typeof row.digest === 'string' ? row.digest : null,
    }))
    .filter((row) => Number.isInteger(row.version))
}

function statusOf(rows: AppliedMigration[], available: Migration[]): MigrationStatus {
  const applied = rows.map((row) => row.version)
  return {
    applied,
    pending: pendingMigrations(applied, available).map((migration) => migration.version),
    newer: newerThanBuild(applied, available),
    unknown: rows.filter((row) => row.digest === null).map((row) => row.version),
    drift: driftFor(rows, available),
  }
}

/** What the database has and what it lacks; reads only, never writes. */
export async function migrationStatus(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<MigrationStatus> {
  const { rows } = await appliedVersions(database)
  return statusOf(rows, available)
}

/**
 * Refuse a database a process may not run against. Called before the store is
 * opened on any path that names a Postgres database, so a deployment that forgot
 * the operator step fails with the command instead of writing to a schema it
 * does not understand. The order is the operator's order: a missing migration
 * first, then files that no longer match, then a database too new for this
 * build — "your files do not match your database" must never be answered with
 * "no adapter".
 */
export async function assertSchemaCurrent(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<void> {
  const status = await migrationStatus(database, available)
  const pending = available.filter((migration) => status.pending.includes(migration.version))
  if (pending.length > 0) throw new PendingMigrationsError(pending)
  if (status.drift !== null) throw new MigrationDriftError(status.drift)
  if (status.newer !== null) throw new SchemaNewerError(status.newer.applied, status.newer.supported)
}

/**
 * Fill the digest of every row that has none, from the file this build holds.
 * This is the explicit upgrade path for rows recorded before #1646: adoption is
 * a statement that the file on disk is what the database has, so it is an
 * operator command and never a startup step. A non-NULL digest is never
 * rewritten — overwriting it would erase the very drift this records.
 */
export async function adoptMigrationDigests(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<MigrationAdoption> {
  const { exists, hasDigest, rows } = await appliedVersions(database)
  if (!exists) return { adopted: [] }
  const newer = newerThanBuild(rows.map((row) => row.version), available)
  if (newer !== null) throw new SchemaNewerError(newer.applied, newer.supported)
  if (!hasDigest) await ensureDigestColumn(database)
  const byVersion = new Map(available.map((migration) => [migration.version, migration]))
  const adopted: number[] = []
  for (const row of rows) {
    if (row.digest !== null) continue
    const migration = byVersion.get(row.version)
    // A version this build has no file for cannot be adopted, and it is the
    // newer-build case the guard above already refused.
    if (migration === undefined) continue
    const recorded = await database.query(
      `UPDATE ${MIGRATIONS_TABLE} SET digest = $1 WHERE version = $2 AND digest IS NULL RETURNING version`,
      [migration.digest, row.version],
    )
    if (recorded.rows.length > 0) adopted.push(row.version)
  }
  return { adopted }
}

/**
 * Apply every pending migration, recording each version after its file
 * returns. This is the only path that creates the bookkeeping table. A current
 * database gets a report and no statement beyond the reads, so the second run
 * is the no-op the card asks for. A drifted version is refused before anything
 * runs: re-running the file is not a repair, and neither is rewriting the row.
 */
export async function applyMigrations(database: MigrationDatabase, available: Migration[] = loadMigrations(), options: { onApplied?: (migration: Migration) => void } = {}): Promise<MigrationResult> {
  const { exists, hasDigest, rows } = await appliedVersions(database)
  const applied = rows.map((row) => row.version)
  const newer = newerThanBuild(applied, available)
  if (newer !== null) throw new SchemaNewerError(newer.applied, newer.supported)
  // Refused before the table is created and before any pending file runs: a
  // pending migration applied on top of a schema nobody can describe is worse
  // than no progress at all.
  const drift = driftFor(rows, available)
  if (drift !== null) throw new MigrationDriftError(drift)
  // Created only when absent, and only after the version check: a current
  // database gets reads only, and a newer one is refused without a statement.
  // The digest column follows the same rule for a table an older build made.
  if (!exists) await ensureTable(database)
  else if (!hasDigest) await ensureDigestColumn(database)
  const pending = pendingMigrations(applied, available)
  const ran: number[] = []
  for (const migration of pending) {
    await database.query(migration.sql)
    const recorded = await database.query(
      `INSERT INTO ${MIGRATIONS_TABLE} (version, name, digest) VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING RETURNING version`,
      [migration.version, migration.name, migration.digest],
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
  const after = ran.length === pending.length
    ? [...rows, ...ran.map((version) => {
        const migration = available.find((candidate) => candidate.version === version)!
        return { version, name: migration.name, digest: migration.digest }
      })]
    : (await appliedVersions(database)).rows
  return {
    ...statusOf(after, available),
    ran,
    alreadyCurrent: pending.length === 0,
  }
}
