import { DatabaseSync } from 'node:sqlite'
import type { SqlDialect, SqlRunResult, SqlStatement } from './dialect.js'

type SqlValue = string | number | bigint | null | Uint8Array

function resultOf(value: { changes: number | bigint; lastInsertRowid: number | bigint }): SqlRunResult {
  return { changes: Number(value.changes), lastInsertRowid: Number(value.lastInsertRowid) }
}

// #1229: the only production file that imports the SQLite driver. It owns the
// transaction statements (`BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`), normalizes the
// driver's `number | bigint` result fields, and since #1640 owns the pragma,
// `user_version`, table-introspection and insert-or-replace spellings too, so
// `src/db.ts` carries only portable SQL.
export class SqliteDialect implements SqlDialect {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
  }

  run(sql: string, ...params: unknown[]): SqlRunResult {
    return resultOf(this.db.prepare(sql).run(...(params as SqlValue[])))
  }

  get<T = unknown>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...(params as SqlValue[])) as T | undefined
  }

  all<T = unknown>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...(params as SqlValue[])) as T[]
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  prepare(sql: string): SqlStatement {
    const statement = this.db.prepare(sql)
    return {
      run: (...params: unknown[]) => resultOf(statement.run(...(params as SqlValue[]))),
      get: <T = unknown>(...params: unknown[]) => statement.get(...(params as SqlValue[])) as T | undefined,
      all: <T = unknown>(...params: unknown[]) => statement.all(...(params as SqlValue[])) as T[],
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  ping(): void {
    this.db.prepare('SELECT 1').get()
  }

  configure(): void {
    // Same three statements, same order, as the constructor used to run itself:
    // a rollback journal file from an older run is upgraded before the foreign
    // keys are switched on and before the busy timeout is set.
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
  }

  schemaVersion(): number {
    return Number(this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0)
  }

  setSchemaVersion(version: number): void {
    this.db.exec(`PRAGMA user_version = ${version};`)
  }

  columns(table: string): string[] {
    return this.all<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name)
  }

  insertOrReplace(): string {
    return 'INSERT OR REPLACE'
  }

  close(): void {
    this.db.close()
  }
}
