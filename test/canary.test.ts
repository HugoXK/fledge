import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  CANARY_METRICS,
  aggregateMetrics,
  canaryDefaults,
  canaryVerdict,
  resolveCanaryConfig,
  runCanary,
} from '../scripts/lib/canary.mjs'

const NOW = '2026-12-04T10:00:00.000Z'

/** A database with only the three tables the canary is allowed to read. */
function makeDb(rows: Array<{ version: string; metric: string; value: number; samples: number; ageDays: number }>): {
  path: string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-canary-'))
  const path = join(dir, 'canary.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE artifact_versions (id TEXT PRIMARY KEY, artifact TEXT NOT NULL, version TEXT NOT NULL);
    CREATE TABLE artifact_pointers (artifact TEXT NOT NULL, channel TEXT NOT NULL, version_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (artifact, channel));
    CREATE TABLE evaluations (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, dataset TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, samples INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE promotions (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL);
  `)
  const versions = new Map<string, string>()
  for (const row of rows) {
    if (!versions.has(row.version)) {
      const id = `av-${row.version}`
      versions.set(row.version, id)
      db.prepare('INSERT INTO artifact_versions (id, artifact, version) VALUES (?, ?, ?)').run(id, 'review-playbook', row.version)
    }
  }
  const stableId = versions.get('1.0.0')
  if (stableId !== undefined) {
    db.prepare('INSERT INTO artifact_pointers (artifact, channel, version_id, updated_at) VALUES (?, ?, ?, ?)').run(
      'review-playbook',
      'stable',
      stableId,
      NOW,
    )
    db.prepare('INSERT INTO promotions (id, artifact_id, decision, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'p-1',
      stableId,
      'promote',
      'the previous promotion',
      NOW,
    )
  }
  let n = 0
  for (const row of rows) {
    const created = new Date(Date.parse(NOW) - row.ageDays * 86_400_000).toISOString()
    db.prepare('INSERT INTO evaluations (id, artifact_id, dataset, metric, value, samples, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      `e-${++n}`,
      versions.get(row.version)!,
      'canary-dataset',
      row.metric,
      row.value,
      row.samples,
      created,
    )
  }
  db.close()
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Both versions sit at every metric with plenty of samples inside the window. */
function completeRows(candidateRevert: number): Array<{ version: string; metric: string; value: number; samples: number; ageDays: number }> {
  const stable = new Map<string, number>([
    ['success_rate', 0.8],
    ['merge_rate', 0.5],
    ['revert_rate', 0.02],
    ['review_score', 4],
    ['evidence_completeness', 0.9],
    ['cost_per_merged_pr', 0.4],
  ])
  const candidate = new Map(stable)
  candidate.set('revert_rate', candidateRevert)
  return [...CANARY_METRICS].flatMap((metric) => [
    { version: '1.0.0', metric, value: stable.get(metric)!, samples: 20, ageDays: 3 },
    { version: '1.1.0', metric, value: candidate.get(metric)!, samples: 20, ageDays: 1 },
  ])
}

test('#428 AC1 — a candidate worse beyond tolerance on one metric is a rollback naming it', () => {
  const fixture = makeDb(completeRows(0.06))
  try {
    const result = runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '1.1.0', now: NOW, config: canaryDefaults() })
    assert.equal(result.verdict, 'rollback')
    const named = result.reasons.filter((reason) => reason.verdict === 'rollback')
    assert.deepEqual(named.map((reason) => reason.metric), ['revert_rate'])
    assert.match(named[0]!.detail, /revert_rate/)
  } finally {
    fixture.cleanup()
  }
})

test('#428 AC2 — a candidate inside tolerance on a complete window is a promote', () => {
  const fixture = makeDb(completeRows(0.0205))
  try {
    const result = runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '1.1.0', now: NOW, config: canaryDefaults() })
    assert.equal(result.verdict, 'promote')
    assert.equal(result.reasons.length, CANARY_METRICS.length)
    assert.ok(result.reasons.every((reason) => reason.verdict !== 'rollback'))
  } finally {
    fixture.cleanup()
  }
})

test('#428 AC3 — an incomplete window is a hold, never a promote', () => {
  const rows = completeRows(0.02).filter((row) => !(row.version === '1.1.0' && row.metric === 'review_score'))
  rows.push({ version: '1.1.0', metric: 'review_score', value: 4, samples: 2, ageDays: 1 })
  const fixture = makeDb(rows)
  try {
    const result = runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '1.1.0', now: NOW, config: canaryDefaults() })
    assert.equal(result.verdict, 'hold')
    assert.ok(result.reasons.some((reason) => reason.metric === 'review_score' && reason.verdict === 'hold'))
    assert.ok(!/promote/i.test(result.line) || /hold/i.test(result.line))
  } finally {
    fixture.cleanup()
  }
})

test('#428 AC4 — the canary leaves artifact_pointers and promotions byte-identical', () => {
  const fixture = makeDb(completeRows(0.06))
  try {
    const before = readTables(fixture.path)
    const result = runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '1.1.0', now: NOW, config: canaryDefaults() })
    assert.ok(result.verdict.length > 0)
    assert.deepEqual(readTables(fixture.path), before)
  } finally {
    fixture.cleanup()
  }
})

test('#428 AC5 — the canary has no write statement in its source', () => {
  for (const file of ['scripts/canary.mjs', 'scripts/lib/canary.mjs']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    // Comments and the read-only open are fine; a statement that changes rows is not.
    const stripped = source.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(stripped, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\b/i, `${file} carries a write statement`)
    assert.doesNotMatch(stripped, /\.exec\(|\.prepare\([^)]*\)\s*\.run\(/i, `${file} executes a statement`)
  }
})

test('#428 — the window keeps only rows inside it and the aggregate is sample-weighted', () => {
  const rows = [
    { metric: 'success_rate', value: 0.9, samples: 1, created_at: '2026-12-03T00:00:00.000Z' },
    { metric: 'success_rate', value: 0.5, samples: 3, created_at: '2026-12-02T00:00:00.000Z' },
    { metric: 'success_rate', value: 0.1, samples: 9, created_at: '2026-11-01T00:00:00.000Z' },
  ]
  const aggregated = aggregateMetrics(rows, { now: NOW, windowDays: 14 })
  const point = aggregated.success_rate
  assert.ok(point !== undefined)
  assert.equal(point.samples, 4)
  assert.equal(point.value, (0.9 * 1 + 0.5 * 3) / 4)
})

test('#428 — a missing metric is an incomplete window, not a silent pass', () => {
  const fixture = makeDb(completeRows(0.02).filter((row) => !(row.version === '1.0.0' && row.metric === 'evidence_completeness')))
  try {
    const result = runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '1.1.0', now: NOW, config: canaryDefaults() })
    assert.equal(result.verdict, 'hold')
    assert.deepEqual(result.missing, ['evidence_completeness'])
    assert.ok(result.reasons.every((reason) => reason.verdict === 'ok'))
  } finally {
    fixture.cleanup()
  }
})

test('#428 — the verdict is a judgement, not a comparison: no promote without both sides', () => {
  const fixture = makeDb([])
  try {
    assert.throws(
      () => runCanary({ dbPath: fixture.path, artifact: 'review-playbook', candidateVersion: '9.9.9', now: NOW, config: canaryDefaults() }),
      /no version 9\.9\.9/,
    )
  } finally {
    fixture.cleanup()
  }
})

test('#428 — one line per metric and a stable aggregate direction', () => {
  const verdict = canaryVerdict(
    {
      stable: { version: '1.0.0', metrics: { success_rate: { value: 0.8, samples: 20 }, cost_per_merged_pr: { value: 0.4, samples: 20 } } },
      candidate: { version: '1.1.0', metrics: { success_rate: { value: 0.8, samples: 20 }, cost_per_merged_pr: { value: 0.41, samples: 20 } } },
    },
    { ...canaryDefaults(), tolerance: 0.05 },
  )
  assert.equal(verdict.verdict, 'hold')
  assert.ok(verdict.reasons.every((reason) => reason.metric !== 'merge_rate'))
  assert.match(verdict.line, /^hold\b/)
})

function readTables(dbPath: string): { pointers: unknown[]; promotions: unknown[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      pointers: db.prepare('SELECT * FROM artifact_pointers ORDER BY artifact, channel').all(),
      promotions: db.prepare('SELECT * FROM promotions ORDER BY id').all(),
    }
  } finally {
    db.close()
  }
}

// --- #428 review follow-up: the documented environment names -----------------
//
// `docs/architecture.md` says the window, the minimum sample and the tolerance
// come from `FLEDGE_CANARY_*`, and the review measured the opposite: the script
// read only `canaryDefaults()` and its flags, so `FLEDGE_CANARY_TOLERANCE=2.0`
// printed `rollback` and said nothing about the value it ignored.

const CANARY_ENV = ['FLEDGE_CANARY_WINDOW_DAYS', 'FLEDGE_CANARY_MIN_SAMPLES', 'FLEDGE_CANARY_TOLERANCE']

/** Stable `revert_rate` 0.10 against candidate 0.20: 100% worse, which the 5%
 *  default calls a rollback and a tolerance of 2.0 calls a promote. */
function doubledRevert(): Array<{ version: string; metric: string; value: number; samples: number; ageDays: number }> {
  const rows = completeRows(0.2)
  for (const row of rows) {
    if (row.version === '1.0.0' && row.metric === 'revert_rate') row.value = 0.1
  }
  return rows
}

/** The real CLI, with only the variables the case names set. */
function runCli(dbPath: string, extraEnv: Record<string, string>): { status: number | null; out: string } {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv }
  for (const name of CANARY_ENV) {
    if (!(name in extraEnv)) delete env[name]
  }
  const run = spawnSync(
    process.execPath,
    ['scripts/canary.mjs', '--artifact', 'review-playbook', '--candidate', '1.1.0', '--db', dbPath, '--now', NOW],
    { env, encoding: 'utf8' },
  )
  return { status: run.status, out: `${run.stdout ?? ''}${run.stderr ?? ''}` }
}

test('#428 review — the printed verdict changes when FLEDGE_CANARY_TOLERANCE is set', () => {
  const fixture = makeDb(doubledRevert())
  try {
    const tight = runCli(fixture.path, {})
    assert.equal(tight.status, 1, tight.out)
    assert.match(tight.out, /rollback: 1\.1\.0 is worse than stable 1\.0\.0 on revert_rate/)
    const loose = runCli(fixture.path, { FLEDGE_CANARY_TOLERANCE: '2.0' })
    assert.equal(loose.status, 0, loose.out)
    assert.match(loose.out, /promote/)
  } finally {
    fixture.cleanup()
  }
})

test('#428 review — the three documented names resolve, and a flag still outranks them', () => {
  assert.deepEqual(
    resolveCanaryConfig([], {
      FLEDGE_CANARY_WINDOW_DAYS: '7',
      FLEDGE_CANARY_MIN_SAMPLES: '9',
      FLEDGE_CANARY_TOLERANCE: '2',
    }),
    { windowDays: 7, minSamples: 9, tolerance: 2 },
  )
  assert.deepEqual(resolveCanaryConfig([], {}), canaryDefaults())
  assert.deepEqual(
    resolveCanaryConfig(['--tolerance', '0.5'], { FLEDGE_CANARY_TOLERANCE: '2' }),
    { ...canaryDefaults(), tolerance: 0.5 },
  )
  // A variable exported empty by a shell is unset, not zero.
  assert.deepEqual(resolveCanaryConfig([], { FLEDGE_CANARY_MIN_SAMPLES: '' }), canaryDefaults())
})

test('#428 review — a malformed value is refused by the name that carried it', () => {
  assert.throws(() => resolveCanaryConfig([], { FLEDGE_CANARY_WINDOW_DAYS: 'abc' }), /FLEDGE_CANARY_WINDOW_DAYS must be a positive whole number/)
  assert.throws(() => resolveCanaryConfig([], { FLEDGE_CANARY_MIN_SAMPLES: '1.5' }), /FLEDGE_CANARY_MIN_SAMPLES must be a positive whole number/)
  assert.throws(() => resolveCanaryConfig([], { FLEDGE_CANARY_TOLERANCE: '-1' }), /FLEDGE_CANARY_TOLERANCE must be a non-negative number/)
  assert.throws(() => resolveCanaryConfig(['--window-days', '0'], {}), /--window-days must be a positive whole number/)
  // Zero tolerance is legal: "no tolerance" is a setting an operator may choose.
  assert.deepEqual(resolveCanaryConfig([], { FLEDGE_CANARY_TOLERANCE: '0' }), { ...canaryDefaults(), tolerance: 0 })
})

// The type import keeps the .d.mts file honest: a field renamed on one side and
// not the other fails the typecheck instead of the test.
void (null as unknown as import('../scripts/lib/canary.mjs').CanaryVerdict)
