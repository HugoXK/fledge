#!/usr/bin/env node
// #1389: which worker holds which job right now, and whether that lease is
// already past its deadline.
//
//   node scripts/worker-state.mjs                  # DATA_DIR / DB_PATH, as the service reads them
//   node scripts/worker-state.mjs --db /srv/fledge/data/fledge.db
//
// One line per live lease, `owner=<worker> job=<id> lease_until=<iso>
// expired=yes|no`, and nothing on a quiet system. Exit `0` when the database was
// readable, `2` when it was not: an operator script that returned `0` on a
// missing file would report "no leases" for a deployment that is simply down.
import { formatLeases, parseArgs, readLeases, UsageError, USAGE } from './lib/workerState.mjs'

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    process.exit(0)
  }
  process.stdout.write(formatLeases(readLeases(options.db), Date.now()))
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error)
  process.stderr.write(`worker-state: ${reason}\n`)
  if (error instanceof UsageError) process.stderr.write(`${USAGE}\n`)
  process.exit(2)
}
