#!/usr/bin/env node
// Canary verdict for a promotion candidate (#428). Reads the evaluations window
// and the stable pointer, prints `promote`, `rollback` or `hold` with one reason
// per metric, and leaves the ledger exactly as it found it: the pointer flip is
// the owner's, after reading this.
import { existsSync } from 'node:fs'
import { canaryDefaults, runCanary } from './lib/canary.mjs'

const USAGE =
  'usage: node scripts/canary.mjs --artifact <id> --candidate <version> [--db <path>] [--now <iso>] [--window-days <n>] [--min-samples <n>] [--tolerance <fraction>] [--json]'

const EXIT = { promote: 0, rollback: 1, hold: 2 }

// Returns the exit code as well as setting it, so a call site reads `return
// fail(...)` and no `?? 2` sits beside a value that is already the code.
function fail(message) {
  process.stderr.write(`canary: ${message}\n`)
  process.exitCode = 2
  return 2
}

function value(args, name) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

function number(args, name, fallback) {
  const raw = value(args, name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive number`)
  return parsed
}

export function main(args, env = process.env, now = new Date().toISOString()) {
  if (args.includes('--help') || args.length === 0) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const artifact = value(args, 'artifact')
  const candidate = value(args, 'candidate')
  if (!artifact) return fail(`--artifact is required\n${USAGE}`)
  if (!candidate) return fail(`--candidate is required\n${USAGE}`)
  const dbPath = value(args, 'db') ?? env.DB_PATH ?? 'data/fledge.db'
  if (!existsSync(dbPath)) return fail(`no database at ${dbPath}`)
  const defaults = canaryDefaults()
  let config
  try {
    config = {
      windowDays: number(args, 'window-days', defaults.windowDays),
      minSamples: number(args, 'min-samples', defaults.minSamples),
      tolerance: number(args, 'tolerance', defaults.tolerance),
    }
  } catch (error) {
    return fail(error.message)
  }
  const at = value(args, 'now') ?? now
  let result
  try {
    result = runCanary({ dbPath, artifact, candidateVersion: candidate, now: at, config })
  } catch (error) {
    return fail(error.message)
  }
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(`${result.line}\n`)
    for (const reason of result.reasons) process.stdout.write(`  ${reason.verdict.padEnd(8)} ${reason.detail}\n`)
    for (const metric of result.missing) process.stdout.write(`  ${'absent'.padEnd(8)} ${metric}: no rows inside the ${config.windowDays}-day window\n`)
  }
  return EXIT[result.verdict]
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2))
