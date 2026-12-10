import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { SCHEMA_VERSION, Store } from '../src/db.js'
import { PostgresDialect, ReplaceWithoutPrimaryKeyError, SchemaVersionWriteRefusedError } from '../src/db/postgres.js'
import { SqliteDialect } from '../src/db/sqlite.js'
import { PostgresAdapterMissingError, guardPostgresStartup } from '../src/lib/pgGuard.js'
import { applyMigrations, loadMigrations } from '../src/lib/pgMigrations.js'

// #1229: one set of cases for the dialect seam. The port case runs against the
// SQLite adapter directly; the Store case runs through the public Store methods,
// which must delegate to the same port rather than keep a raw handle.

interface CrudSurface {
  exec(sql: string): void | Promise<void>
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } | void | Promise<{ changes: number; lastInsertRowid: number } | void>
  get<T = unknown>(sql: string, ...params: unknown[]): T | undefined | Promise<T | undefined>
  all<T = unknown>(sql: string, ...params: unknown[]): T[] | Promise<T[]>
}

// #1648: the same case runs through a synchronous surface (SQLite) and an
// asynchronous one (PostgreSQL), so every statement is awaited and each call may
// return either shape.
async function crudCase(db: CrudSurface): Promise<void> {
  await db.exec('CREATE TABLE contract (id TEXT PRIMARY KEY, n INTEGER NOT NULL UNIQUE)')
  await db.run('INSERT INTO contract (id, n) VALUES (?, ?)', 'a', 1)
  assert.equal((await db.get<{ n: number }>('SELECT n FROM contract WHERE id = ?', 'a'))?.n, 1)
  assert.equal((await db.all('SELECT id FROM contract')).length, 1)
  await db.run('UPDATE contract SET n = ? WHERE id = ?', 2, 'a')
  assert.equal((await db.get<{ n: number }>('SELECT n FROM contract WHERE id = ?', 'a'))?.n, 2)
  await db.run('DELETE FROM contract WHERE id = ?', 'a')
  assert.equal((await db.all('SELECT id FROM contract')).length, 0)
}

function storeSurface(store: Store): CrudSurface {
  return {
    exec: (sql) => {
      store.run(sql)
    },
    run: (sql, ...params) => {
      store.run(sql, ...params)
    },
    get: (sql, ...params) => store.get(sql, ...params),
    all: (sql, ...params) => store.all(sql, ...params),
  }
}

test('the CRUD contract case passes through the port and through Store', async () => {
  const dialect = new SqliteDialect(':memory:')
  try {
    await crudCase(dialect)
  } finally {
    dialect.close()
  }
  const store = new Store(':memory:')
  try {
    await crudCase(storeSurface(store))
  } finally {
    store.close()
  }
})

test('the prepared statement result contract is {changes, lastInsertRowid} through the port', () => {
  const dialect = new SqliteDialect(':memory:')
  try {
    dialect.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT)')
    const first = dialect.run('INSERT INTO r (v) VALUES (?)', 'one')
    assert.equal(first.changes, 1)
    assert.equal(first.lastInsertRowid, 1)
    const same = dialect.prepare('UPDATE r SET v = ? WHERE id = ?').run('two', 1)
    assert.equal(same.changes, 1)
    assert.equal(typeof same.lastInsertRowid, 'number', 'the result keeps the second contract field')
    const inserted = dialect.prepare('INSERT INTO r (v) VALUES (?)').run('three')
    assert.equal(inserted.changes, 1)
    assert.equal(typeof inserted.lastInsertRowid, 'number', 'prepare().run() normalizes the driver bigint too')
    assert.equal(dialect.get<{ v: string }>('SELECT v FROM r WHERE id = 1')?.v, 'two')
  } finally {
    dialect.close()
  }
})

test('a constraint violation is refused through the port and through Store', () => {
  const dialect = new SqliteDialect(':memory:')
  try {
    dialect.exec('CREATE TABLE uniq (id INTEGER PRIMARY KEY, v TEXT UNIQUE)')
    dialect.run('INSERT INTO uniq (v) VALUES (?)', 'x')
    assert.throws(() => dialect.run('INSERT INTO uniq (v) VALUES (?)', 'x'), /UNIQUE|constraint/i)
  } finally {
    dialect.close()
  }
  const store = new Store(':memory:')
  try {
    store.run('CREATE TABLE uniq (id INTEGER PRIMARY KEY, v TEXT UNIQUE)')
    store.run('INSERT INTO uniq (v) VALUES (?)', 'x')
    assert.throws(() => store.run('INSERT INTO uniq (v) VALUES (?)', 'x'), /UNIQUE|constraint/i)
  } finally {
    store.close()
  }
})

test('a foreign-key violation is refused through the port and through Store', () => {
  // PRAGMA foreign_keys defaults to OFF in SQLite, so this is the one dialect
  // setting a second backend can silently differ on; the port case turns it on
  // and proves the refusal, and Store turns it on in its constructor.
  const dialect = new SqliteDialect(':memory:')
  try {
    dialect.exec('PRAGMA foreign_keys = ON')
    assert.equal(dialect.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1)
    dialect.exec('CREATE TABLE fk_parent (id TEXT PRIMARY KEY)')
    dialect.exec('CREATE TABLE fk_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES fk_parent(id))')
    assert.throws(() => dialect.run('INSERT INTO fk_child (id, parent_id) VALUES (?, ?)', 'c1', 'missing'), /FOREIGN KEY|constraint/i)
    dialect.run('INSERT INTO fk_parent (id) VALUES (?)', 'p1')
    dialect.run('INSERT INTO fk_child (id, parent_id) VALUES (?, ?)', 'c1', 'p1')
    assert.equal(dialect.all('SELECT id FROM fk_child').length, 1)
  } finally {
    dialect.close()
  }
  const store = new Store(':memory:')
  try {
    store.exec('CREATE TABLE fk_parent (id TEXT PRIMARY KEY)')
    store.exec('CREATE TABLE fk_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES fk_parent(id))')
    assert.throws(() => store.run('INSERT INTO fk_child (id, parent_id) VALUES (?, ?)', 'c1', 'missing'), /FOREIGN KEY|constraint/i)
    store.run('INSERT INTO fk_parent (id) VALUES (?)', 'p1')
    store.run('INSERT INTO fk_child (id, parent_id) VALUES (?, ?)', 'c1', 'p1')
    assert.equal(store.all('SELECT id FROM fk_child').length, 1)
  } finally {
    store.close()
  }
})

test('a transaction commits and a throw rolls back through the port and through Store', () => {
  const dialect = new SqliteDialect(':memory:')
  try {
    dialect.exec('CREATE TABLE tx (id INTEGER PRIMARY KEY, v TEXT)')
    dialect.transaction(() => {
      dialect.run('INSERT INTO tx (v) VALUES (?)', 'kept')
    })
    assert.equal(dialect.all('SELECT id FROM tx').length, 1)
    assert.throws(() =>
      dialect.transaction(() => {
        dialect.run('INSERT INTO tx (v) VALUES (?)', 'rolled back')
        throw new Error('rollback')
      }),
    )
    assert.equal(dialect.all('SELECT id FROM tx').length, 1)
  } finally {
    dialect.close()
  }
  const store = new Store(':memory:')
  try {
    store.run('CREATE TABLE tx (id INTEGER PRIMARY KEY, v TEXT)')
    store.transaction(() => {
      store.run('INSERT INTO tx (v) VALUES (?)', 'kept')
    })
    assert.equal(store.all('SELECT id FROM tx').length, 1)
    assert.throws(() =>
      store.transaction(() => {
        store.run('INSERT INTO tx (v) VALUES (?)', 'rolled back')
        throw new Error('rollback')
      }),
    )
    assert.equal(store.all('SELECT id FROM tx').length, 1)
  } finally {
    store.close()
  }
})

test('transaction() opens with BEGIN IMMEDIATE, so a second writer is refused at once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-contract-'))
  const first = new SqliteDialect(join(dir, 'locks.db'))
  const second = new SqliteDialect(join(dir, 'locks.db'))
  try {
    first.exec('CREATE TABLE lockcase (id INTEGER PRIMARY KEY)')
    first.transaction(() => {
      // BEGIN IMMEDIATE takes the write lock; a deferred BEGIN would not.
      assert.throws(() => {
        second.exec('BEGIN IMMEDIATE')
      }, /busy|locked/i)
    })
  } finally {
    try {
      second.exec('ROLLBACK')
    } catch {
      // The second writer never opened a transaction; nothing to roll back.
    }
    second.close()
    first.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Store constructor runs the journal_mode, user_version and ALTER TABLE migration steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-migrate-'))
  const store = new Store(join(dir, 'migrate.db'))
  try {
    assert.equal(store.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode, 'wal')
    assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION)
    const scheduleColumns = store.all<{ name: string }>('PRAGMA table_info(schedules)').map((column) => column.name)
    assert.ok(scheduleColumns.includes('grace_ms'), 'migrateScheduleMisfireColumns added grace_ms')
    assert.ok(scheduleColumns.includes('daily_runs'), 'migrateScheduleBudgetColumns added daily_runs')
    const testRunColumns = store.all<{ name: string }>('PRAGMA table_info(test_runs)').map((column) => column.name)
    assert.ok(testRunColumns.includes('head_sha'), 'migrateTestRunsShape replaced the old key with head_sha')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('only the SQLite adapter imports node:sqlite under src/', () => {
  const root = process.cwd()
  // The two exceptions are named here on purpose: adding a third means editing
  // this set and the architecture paragraph together, so the surface cannot
  // drift one file at a time.
  const allowed = new Set(['src/db/sqlite.ts', 'src/lib/prevRelease.ts', 'src/lib/evolution/export.ts'])
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile() && entry.name.endsWith('.ts') && readFileSync(absolute, 'utf8').split('\n').some((line) => line.includes("node:sqlite") && /import|require|createRequire/.test(line))) {
        found.push(relative(root, absolute).replaceAll('\\', '/'))
      }
    }
  }
  walk(join(root, 'src'))
  assert.deepEqual(found.sort(), [...allowed].sort(), 'only the adapter and the two named exceptions touch node:sqlite')
})

test('#1640: the port carries the pragma set, the schema version and the column list', () => {
  const dialect = new SqliteDialect(':memory:')
  try {
    assert.equal(dialect.schemaVersion(), 0, 'a fresh database reports version 0')
    dialect.setSchemaVersion(41)
    assert.equal(dialect.schemaVersion(), 41, 'the version read is the version written')
    assert.deepEqual(dialect.columns('absent'), [], 'a table that does not exist yet has no columns')
    dialect.configure()
    assert.equal(dialect.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1, 'configure() turns the pragma set on')
    dialect.exec('CREATE TABLE keys (id TEXT PRIMARY KEY, n INTEGER NOT NULL)')
    assert.deepEqual(dialect.columns('keys').sort(), ['id', 'n'].sort())
    const spelled = dialect.insertOrReplace()
    dialect.run(`${spelled} INTO keys (id, n) VALUES (?, ?)`, 'a', 1)
    dialect.run(`${spelled} INTO keys (id, n) VALUES (?, ?)`, 'a', 2)
    assert.equal(dialect.all('SELECT id FROM keys').length, 1, 'the second write replaces the row')
    assert.equal(dialect.get<{ n: number }>('SELECT n FROM keys WHERE id = ?', 'a')?.n, 2, 'and keeps the second value')
  } finally {
    dialect.close()
  }
})

test('#1640: the dialect spellings live in the adapter, with one named exception', () => {
  const root = process.cwd()
  // `src/db.ts` and `src/db/` are the schema's home. The adapter owns the pragma
  // text and the insert-or-replace spelling; one table-introspection site is still
  // spelled in `src/db/reviewRouting.ts`, and it is listed here so a second one
  // cannot appear without editing this line. `src/lib` (the health pragmas, the
  // incident query and the prev-release reader) is outside this card's scope and
  // not scanned.
  const exception = new Set(['src/db/reviewRouting.ts:41'])
  const found: string[] = []
  const scan = (file: string): void => {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (line.includes('PRAGMA') || line.includes('INSERT OR REPLACE')) {
          found.push(`${relative(root, file).replaceAll('\\', '/')}:${String(index + 1)}`)
        }
      })
  }
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile() && entry.name.endsWith('.ts') && !absolute.endsWith('src/db/sqlite.ts')) scan(absolute)
    }
  }
  scan(join(root, 'src/db.ts'))
  walk(join(root, 'src/db'))
  assert.deepEqual(found.sort(), [...exception].sort(), 'only the named introspection site keeps a dialect spelling outside the adapter')
})

// --- through a real PostgreSQL server ---------------------------------------
//
// Skipped in the unit job (no database there); `npm run test:postgres` — the
// `postgres-migrations` job — sets both variables and runs it, and a skip in
// that job is a broken run rather than a green one.

const PG_URL = process.env.FLEDGE_TEST_PG_URL
const PG_ALLOW_DROP = process.env.FLEDGE_TEST_PG_ALLOW_DROP === '1'
const postgres = {
  skip: PG_URL === undefined
    ? 'FLEDGE_TEST_PG_URL is not set'
    : PG_ALLOW_DROP ? false : 'FLEDGE_TEST_PG_ALLOW_DROP is not 1, so the destructive reset is refused',
}

async function withPostgres(run: (dialect: PostgresDialect) => Promise<void>): Promise<void> {
  const dialect = new PostgresDialect(String(PG_URL))
  try {
    await run(dialect)
  } finally {
    await dialect.close()
  }
}

test('#1648 acceptance 2: the CRUD contract case passes through the Postgres adapter', postgres, async () => {
  await withPostgres(async (dialect) => {
    await dialect.exec('DROP TABLE IF EXISTS contract CASCADE')
    await crudCase(dialect)
    await dialect.exec('DROP TABLE IF EXISTS contract CASCADE')
  })
})

test('#1648 acceptance 3: a throw inside transaction() leaves no row and returns the client', postgres, async () => {
  await withPostgres(async (dialect) => {
    await dialect.exec('DROP TABLE IF EXISTS pg_contract_tx CASCADE; CREATE TABLE pg_contract_tx (id TEXT PRIMARY KEY, v TEXT NOT NULL)')
    await dialect.ping()
    const idleBefore = dialect.pool.idleCount
    let visibleInside = -1
    await assert.rejects(dialect.transaction(async () => {
      await dialect.run('INSERT INTO pg_contract_tx (id, v) VALUES (?, ?)', 'tx', 'rolled back')
      visibleInside = (await dialect.all('SELECT id FROM pg_contract_tx')).length
      throw new Error('rollback')
    }), /rollback/)
    assert.equal(visibleInside, 1, 'the write went through the transaction\'s client')
    assert.equal((await dialect.all('SELECT id FROM pg_contract_tx')).length, 0, 'the throw rolled it back')
    assert.equal(dialect.pool.idleCount, idleBefore, 'the client went back to the pool, not stranded')
    await dialect.exec('DROP TABLE pg_contract_tx')
  })
})

test('#1789: a nested transaction() rides the outer one, so the outer rollback takes its row', postgres, async () => {
  await withPostgres(async (dialect) => {
    await dialect.exec('DROP TABLE IF EXISTS pg_nested_tx CASCADE; CREATE TABLE pg_nested_tx (id TEXT PRIMARY KEY, v TEXT NOT NULL)')
    await dialect.ping()
    const idleBefore = dialect.pool.idleCount
    await assert.rejects(dialect.transaction(async () => {
      await dialect.run('INSERT INTO pg_nested_tx (id, v) VALUES (?, ?)', 'outer', 'A')
      await dialect.transaction(async () => {
        await dialect.run('INSERT INTO pg_nested_tx (id, v) VALUES (?, ?)', 'inner', 'B')
      })
      throw new Error('outer rollback')
    }), /outer rollback/)
    assert.deepEqual(
      (await dialect.all('SELECT id FROM pg_nested_tx ORDER BY id')).map((row) => (row as { id: string }).id),
      [],
      'the outer rollback takes the nested row with it: one connection, one transaction',
    )
    await dialect.transaction(async () => {
      await dialect.run('INSERT INTO pg_nested_tx (id, v) VALUES (?, ?)', 'outer', 'A')
      await dialect.transaction(async () => {
        await dialect.run('INSERT INTO pg_nested_tx (id, v) VALUES (?, ?)', 'inner', 'B')
      })
    })
    assert.deepEqual(
      (await dialect.all('SELECT id FROM pg_nested_tx ORDER BY id')).map((row) => (row as { id: string }).id),
      ['inner', 'outer'],
      'the outer commit keeps both rows',
    )
    assert.equal(dialect.pool.idleCount, idleBefore, 'no nested call left a connection behind')
    await dialect.exec('DROP TABLE pg_nested_tx')
  })
})

test('#1648 acceptance 4 and 7: the schema version reads the newest migration; the write and the startup both refuse', postgres, async () => {
  await withPostgres(async (dialect) => {
    await applyMigrations(dialect.pool)
    const newest = loadMigrations().at(-1)?.version ?? 0
    assert.ok(newest > 0, 'the checkout carries migrations to read')
    assert.equal(await dialect.schemaVersion(), newest)
    assert.throws(() => dialect.setSchemaVersion(newest + 1), SchemaVersionWriteRefusedError)
    await assert.rejects(guardPostgresStartup(dialect.pool), PostgresAdapterMissingError, 'a current schema still refuses: this card must not half-start a platform')
  })
})

test('#1648 acceptance 5: the column list is ordinal_position order, and a missing table is []', postgres, async () => {
  await withPostgres(async (dialect) => {
    await dialect.exec('DROP TABLE IF EXISTS pg_contract_columns CASCADE; CREATE TABLE pg_contract_columns (id TEXT PRIMARY KEY, second INTEGER NOT NULL, third TEXT)')
    assert.deepEqual(await dialect.columns('pg_contract_columns'), ['id', 'second', 'third'])
    assert.deepEqual(await dialect.columns('pg_contract_absent'), [])
    await dialect.exec('DROP TABLE pg_contract_columns')
  })
})

test('#1648 acceptance 6: insert-or-replace keeps the second value without raising on the conflict', postgres, async () => {
  await withPostgres(async (dialect) => {
    await dialect.exec('DROP TABLE IF EXISTS pg_contract_keys CASCADE; CREATE TABLE pg_contract_keys (id TEXT PRIMARY KEY, n INTEGER NOT NULL)')
    const spelled = dialect.insertOrReplace()
    await dialect.run(`${spelled} INTO pg_contract_keys (id, n) VALUES (?, ?)`, 'a', 1)
    await dialect.run(`${spelled} INTO pg_contract_keys (id, n) VALUES (?, ?)`, 'a', 2)
    assert.equal((await dialect.all('SELECT id FROM pg_contract_keys')).length, 1, 'one row for one key')
    assert.equal((await dialect.get<{ n: number }>('SELECT n FROM pg_contract_keys WHERE id = ?', 'a'))?.n, 2, 'and the second value')
    await dialect.exec('DROP TABLE IF EXISTS pg_contract_nopk CASCADE; CREATE TABLE pg_contract_nopk (a TEXT, b TEXT)')
    await assert.rejects(
      dialect.run(`${spelled} INTO pg_contract_nopk (a, b) VALUES (?, ?)`, 'x', 'y'),
      ReplaceWithoutPrimaryKeyError,
      'a table with no primary key fails loudly instead of emitting SQL Postgres rejects',
    )
    await dialect.exec('DROP TABLE pg_contract_nopk; DROP TABLE pg_contract_keys')
  })
})

test('#1648 acceptance 8: only the startup guard and the Postgres adapter import pg under src/', () => {
  const root = process.cwd()
  // Named, not counted: a third importer means editing this set and the
  // architecture paragraph together, the way the node:sqlite pin above works.
  const allowed = new Set(['src/index.ts', 'src/db/postgres.ts'])
  const importsPg = (line: string): boolean => /(?:from\s+['"]pg['"]|import\s+['"]pg['"]|require\(\s*['"]pg['"]\s*\))/.test(line)
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile() && entry.name.endsWith('.ts') && readFileSync(absolute, 'utf8').split('\n').some(importsPg)) {
        found.push(relative(root, absolute).replaceAll('\\', '/'))
      }
    }
  }
  walk(join(root, 'src'))
  assert.deepEqual(found.sort(), [...allowed].sort(), 'only the startup guard and the adapter import pg')
})
