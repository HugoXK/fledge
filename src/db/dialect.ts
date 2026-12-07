// #1229: the seam a second SQLite backend can be proven against. `Store` talks
// only to this port; `src/db/sqlite.ts` is the one production adapter over the
// SQLite driver. The contract suite (test/dbContract.test.ts) runs one set of
// CRUD/transaction/constraint/migration cases through `Store` and through the
// port, so a later backend is held to the same cases and not to a promise.
export interface SqlRunResult {
  changes: number
  lastInsertRowid: number
}

export interface SqlStatement {
  run(...params: unknown[]): SqlRunResult
  get<T = unknown>(...params: unknown[]): T | undefined
  all<T = unknown>(...params: unknown[]): T[]
}

export interface SqlDialect {
  run(sql: string, ...params: unknown[]): SqlRunResult
  get<T = unknown>(sql: string, ...params: unknown[]): T | undefined
  all<T = unknown>(sql: string, ...params: unknown[]): T[]
  exec(sql: string): void
  prepare(sql: string): SqlStatement
  transaction<T>(fn: () => T): T
  ping(): void
  close(): void
  // #1640: the dialect operations the schema bootstrap needs. They lived as
  // SQLite text in `src/db.ts` — which made the port a driver seam rather than a
  // dialect seam — and a second adapter now has everything it needs here. The
  // table names arrive from the schema as compile-time literals, never from a
  // request.
  /** Applies the pragma set this build opens a database with, in this order. */
  configure(): void
  /** The schema version the migration runner compares against; 0 when unset. */
  schemaVersion(): number
  /** Writes the schema version after the schema and the additive shims ran. */
  setSchemaVersion(version: number): void
  /** A table's column names; `[]` when the table does not exist yet. */
  columns(table: string): string[]
  /** The statement prefix that inserts a row or replaces the one with the same key. */
  insertOrReplace(): string
}
