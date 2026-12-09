// #1648: the PostgreSQL sibling of the SQLite adapter. `SqlDialect` is
// synchronous and `pg` has no synchronous API, so this class keeps the port's
// operation names and result shapes without implementing it; the contract suite
// holds it to the same CRUD/transaction/constraint cases. It is not wired into
// startup. `translatePlaceholders()` is the one translation point.

import { AsyncLocalStorage } from 'node:async_hooks'

import { Pool, type PoolClient } from 'pg'

import type { SqlRunResult } from './dialect.js'

const MIGRATIONS_TABLE = 'fledge_migrations'
const REPLACE_MARKER = '/* fledge:insert-or-replace */'
const INSERT_TABLE = /^\s*INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i

export class SchemaVersionWriteRefusedError extends Error {
  constructor(version: number) {
    super(`refusing to write schema version ${version}: the migration runner is the only writer of ${MIGRATIONS_TABLE}`)
    this.name = 'SchemaVersionWriteRefusedError'
  }
}

export class ReplaceWithoutPrimaryKeyError extends Error {
  constructor(table: string) {
    super(`cannot replace into ${table}: a table with no primary key has no conflict target`)
    this.name = 'ReplaceWithoutPrimaryKeyError'
  }
}

export class InsertOrReplaceConflictError extends Error {
  constructor(sql: string) {
    super(`statement already carries ON CONFLICT, refusing to double it: ${sql}`)
    this.name = 'InsertOrReplaceConflictError'
  }
}

/** Replaces every bare `?` with `$n`, leaving literals, identifiers and comments alone. */
export function translatePlaceholders(sql: string): string {
  let out = ''
  let index = 0
  let next = 1
  while (index < sql.length) {
    const skip = skippedSpan(sql, index)
    if (skip !== null) {
      out += sql.slice(index, skip)
      index = skip
    } else {
      out += sql.slice(index, index + 1) === '?' ? `$${String(next++)}` : sql.slice(index, index + 1)
      index += 1
    }
  }
  return out
}

/**
 * Appends the conflict clause an insert-or-replace needs. A statement that
 * already carries one, and a table with no primary key, are refused by name
 * rather than emitted as SQL the server would reject.
 */
export function appendReplaceClause(sql: string, primaryKey: readonly string[], columns: readonly string[]): string {
  if (/\bON\s+CONFLICT\b/i.test(sql)) throw new InsertOrReplaceConflictError(sql)
  const table = INSERT_TABLE.exec(sql)?.[1]
  if (table === undefined) throw new Error(`not an INSERT this adapter can complete: ${sql}`)
  if (primaryKey.length === 0) throw new ReplaceWithoutPrimaryKeyError(table)
  const target = primaryKey.map(quoteIdentifier).join(', ')
  const updates = columns.filter((column) => !primaryKey.includes(column)).map((column) => `${quoteIdentifier(column)} = EXCLUDED.${quoteIdentifier(column)}`)
  const conflict = updates.length === 0 ? `ON CONFLICT (${target}) DO NOTHING` : `ON CONFLICT (${target}) DO UPDATE SET ${updates.join(', ')}`
  return `${sql} ${conflict}`
}

interface Statement {
  run(...params: unknown[]): Promise<SqlRunResult>
  get<T = unknown>(...params: unknown[]): Promise<T | undefined>
  all<T = unknown>(...params: unknown[]): Promise<T[]>
}

export class PostgresDialect {
  readonly pool: Pool
  // A transaction is one client, and every statement its callback issues must
  // use it; AsyncLocalStorage carries that client without changing the
  // callback's signature.
  private readonly binding = new AsyncLocalStorage<PoolClient>()

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString })
  }

  async run(sql: string, ...params: unknown[]): Promise<SqlRunResult> {
    const result = await this.query(await this.statement(sql), params)
    // PostgreSQL has no rowid: the port's second result field is 0 here, and no
    // contract case reads it through this adapter.
    return { changes: result.rowCount ?? 0, lastInsertRowid: 0 }
  }

  async get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return (await this.query(await this.statement(sql), params)).rows[0] as T | undefined
  }

  async all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]> {
    return (await this.query(await this.statement(sql), params)).rows as T[]
  }

  async exec(sql: string): Promise<void> {
    await this.query(translatePlaceholders(sql))
  }

  prepare(sql: string): Statement {
    const run = async (...params: unknown[]): Promise<SqlRunResult> => {
      const result = await this.query(await this.statement(sql), params)
      return { changes: result.rowCount ?? 0, lastInsertRowid: 0 }
    }
    return {
      run,
      get: async <T = unknown>(...params: unknown[]) => (await this.query(await this.statement(sql), params)).rows[0] as T | undefined,
      all: async <T = unknown>(...params: unknown[]) => (await this.query(await this.statement(sql), params)).rows as T[],
    }
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    // A nested call rides the outer transaction. Opening a second connection
    // would let the inner COMMIT land while the outer ROLLBACK undoes only its
    // own, so the port's promise that a throw rolls back the whole callback
    // would be false for everything written inside the nested block.
    const outer = this.binding.getStore()
    if (outer !== undefined) return this.binding.run(outer, fn)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const value = await this.binding.run(client, fn)
      await client.query('COMMIT')
      return value
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // A broken connection has nothing to roll back; release discards it.
      }
      throw error
    } finally {
      client.release()
    }
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1')
  }

  configure(): void {
    // No journal mode, per-connection foreign-key switch or busy timeout here.
  }

  async schemaVersion(): Promise<number> {
    const present = await this.pool.query<{ present: string | null }>('SELECT to_regclass($1) AS present', [MIGRATIONS_TABLE])
    if (present.rows[0]?.present == null) return 0
    const result = await this.pool.query<{ version: number | string }>(`SELECT coalesce(max(version), 0) AS version FROM ${MIGRATIONS_TABLE}`)
    return Number(result.rows[0]?.version ?? 0)
  }

  setSchemaVersion(version: number): never {
    throw new SchemaVersionWriteRefusedError(version)
  }

  async columns(table: string): Promise<string[]> {
    return this.columnRows(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, table)
  }

  insertOrReplace(): string {
    return `INSERT ${REPLACE_MARKER}`
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  private async statement(sql: string): Promise<string> {
    const translated = translatePlaceholders(sql)
    if (!translated.includes(REPLACE_MARKER)) return translated
    const bare = translated.replace(REPLACE_MARKER, '')
    const table = INSERT_TABLE.exec(bare)?.[1]
    if (table === undefined) throw new Error(`insertOrReplace() must prefix an INSERT INTO <table> statement: ${sql}`)
    const [primaryKey, columns] = await Promise.all([this.primaryKey(table), this.columns(table)])
    return appendReplaceClause(bare, primaryKey, columns)
  }

  private async primaryKey(table: string): Promise<string[]> {
    return this.columnRows(
      `SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_schema = tc.constraint_schema AND kcu.constraint_name = tc.constraint_name AND kcu.table_name = tc.table_name WHERE tc.table_schema = current_schema() AND tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position`,
      table,
    )
  }

  private async columnRows(sql: string, table: string): Promise<string[]> {
    const result = await this.query(sql, [table])
    return result.rows.map((row) => String((row as { column_name: unknown }).column_name))
  }

  private client(): Pool | PoolClient {
    return this.binding.getStore() ?? this.pool
  }

  private async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }> {
    const client = this.client()
    const result = params === undefined ? await client.query(sql) : await client.query(sql, params)
    return { rows: result.rows, rowCount: result.rowCount }
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function skippedSpan(sql: string, index: number): number | null {
  const char = sql.slice(index, index + 1)
  if (char === "'" || char === '"') return endOfQuoted(sql, index, char)
  if (char === '-' && sql[index + 1] === '-') return lineCommentEnd(sql, index)
  if (char === '/' && sql[index + 1] === '*') return endOfBlockComment(sql, index)
  if (char === '$') return dollarBodyEnd(sql, index)
  return null
}

function endOfQuoted(sql: string, start: number, quote: string): number {
  let index = start + 1
  while (index < sql.length) {
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) {
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return sql.length
}

function lineCommentEnd(sql: string, start: number): number {
  const newline = sql.indexOf('\n', start)
  return newline === -1 ? sql.length : newline + 1
}

function endOfBlockComment(sql: string, start: number): number {
  let depth = 0
  let index = start
  while (index < sql.length) {
    if (sql[index] === '/' && sql[index + 1] === '*') {
      depth += 1
      index += 2
    } else if (sql[index] === '*' && sql[index + 1] === '/') {
      depth -= 1
      index += 2
      if (depth === 0) return index
    } else {
      index += 1
    }
  }
  return sql.length
}

function dollarBodyEnd(sql: string, start: number): number | null {
  const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(start))?.[0]
  if (tag === undefined) return null
  const close = sql.indexOf(tag, start + tag.length)
  return close === -1 ? sql.length : close + tag.length
}
