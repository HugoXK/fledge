// #1389: the read side of the worker's leases. `scripts/worker-state.mjs` is the
// operator command, and everything it decides lives here so the suite can drive
// the formatter and the argument parser without spawning a process.
//
// Read-only by construction: the database is opened with `readOnly: true`, the
// query is one `SELECT`, and nothing here writes a lease. A repair is a worker
// restart, not a second writer with a CLI flag.
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'

export const USAGE = 'usage: node scripts/worker-state.mjs [--db <path>]'

// A bad invocation is not a database failure: the caller gets one usage line and
// the same exit code, but the message names what to fix.
export class UsageError extends Error {}

// The database the deployment actually uses: the same two variables
// `loadConfig` reads (`src/config.ts:516`, `:710`), so the operator command and
// the running service cannot disagree about which file holds the leases.
export function defaultDbPath(env = process.env) {
  const dataDir = resolve(String(env.DATA_DIR ?? './data'))
  const configured = String(env.DB_PATH ?? '').trim()
  return configured === '' ? resolve(dataDir, 'fledge.db') : resolve(configured)
}

export function parseArgs(argv, env = process.env) {
  let db
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true, db: defaultDbPath(env) }
    if (arg === '--db') {
      const value = argv[index + 1]
      if (value === undefined || value === '' || value.startsWith('-')) throw new UsageError('--db needs a path')
      if (db !== undefined) throw new UsageError('--db was given more than once')
      db = value
      index += 1
      continue
    }
    throw new UsageError(`unknown argument: ${arg}`)
  }
  return { help: false, db: db === undefined ? defaultDbPath(env) : resolve(db) }
}

/** `expired` is read against one clock, so every line of a run agrees. */
export function leaseLine(row, now = Date.now()) {
  const owner = row.owner === null || row.owner === undefined || row.owner === '' ? '-' : row.owner
  const until = row.lease_until ?? ''
  const parsed = Date.parse(until)
  const expired = Number.isNaN(parsed) || parsed <= now
  return `owner=${owner} job=${row.id} lease_until=${until === '' ? '-' : until} expired=${expired ? 'yes' : 'no'}`
}

export function formatLeases(rows, now = Date.now()) {
  if (rows.length === 0) return ''
  return `${rows.map((row) => leaseLine(row, now)).join('\n')}\n`
}

// The live leases: a queued or running job whose owner is set. `lease_until`
// being in the past is printed, not filtered — an expired lease is exactly what
// an operator runs this to find, and hiding it would make a stuck queue look
// idle.
export function readLeases(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db
      .prepare(
        "SELECT id, lease_owner AS owner, lease_until FROM jobs WHERE status IN ('queued','running') AND lease_owner IS NOT NULL ORDER BY lease_until, id",
      )
      .all()
  } finally {
    db.close()
  }
}
