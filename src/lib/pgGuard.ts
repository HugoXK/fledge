// #1388 b1: what a process does when it is pointed at a PostgreSQL database.
//
// The schema ships before the store adapter, so the honest answer today is a
// refusal in two steps: first the schema, because an operator who forgot the
// migration step must hear about that and not about an adapter, then the
// adapter, because this build has none. b2 replaces only the second refusal —
// the first one is the invariant, and it is why `assertSchemaCurrent` runs on
// the startup path rather than inside a store constructor. #1646 adds one more
// schema answer ahead of the adapter: a file whose bytes no longer match the row
// that recorded it is drift, and naming the missing adapter would send the
// operator to the wrong repair.

import { assertSchemaCurrent, loadMigrations, type Migration, type MigrationDatabase } from './pgMigrations.js'

export class PostgresAdapterMissingError extends Error {
  constructor() {
    super(
      'DATABASE_URL names a PostgreSQL database and its schema is current, but this build ships the schema and the migration runner only: ' +
        'the Postgres store adapter is #1388 b2. Unset DATABASE_URL to run on SQLite.',
    )
    this.name = 'PostgresAdapterMissingError'
  }
}

/**
 * Guard the startup path. Pending migrations refuse with the operator command
 * (`PendingMigrationsError`); a recorded version whose file changed refuses as
 * drift (`MigrationDriftError`); a current schema refuses because no adapter
 * exists in this build yet. Either way a Postgres process never starts on a
 * schema this build cannot enforce, and never migrates one on its own.
 */
export async function guardPostgresStartup(database: MigrationDatabase, available: Migration[] = loadMigrations()): Promise<never> {
  await assertSchemaCurrent(database, available)
  throw new PostgresAdapterMissingError()
}
