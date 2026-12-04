// The canary reads the promotion ledger and answers one question: is the
// candidate at least as good as the version the stable pointer names? It opens
// the database read-only and never moves a pointer: the owner presses the final
// promotion after reading this verdict (#428).
import { DatabaseSync } from 'node:sqlite'

export const CANARY_METRICS = [
  'success_rate',
  'merge_rate',
  'revert_rate',
  'review_score',
  'evidence_completeness',
  'cost_per_merged_pr',
]

// Every metric is compared the way a maintainer reads it: a lower revert rate and
// a lower cost per merged PR are better, everything else is better when higher.
const HIGHER_IS_BETTER = new Set(['success_rate', 'merge_rate', 'review_score', 'evidence_completeness'])
const DAY_MS = 86_400_000

export function canaryDefaults() {
  // Conservative on purpose: a short window promotes on thin evidence, and a
  // minSamples of 1 turns a single evaluation into a verdict.
  return { windowDays: 14, minSamples: 5, tolerance: 0.05 }
}

// The three settings have one name per source: the CLI flag, the environment
// variable `src/config.ts` parses, and the compiled default. `docs/architecture.md`
// promises an operator the `FLEDGE_CANARY_*` names, so the script that applies
// them reads the same names instead of quietly using only its flags.
const CANARY_SETTINGS = [
  { key: 'windowDays', flag: 'window-days', env: 'FLEDGE_CANARY_WINDOW_DAYS', whole: true },
  { key: 'minSamples', flag: 'min-samples', env: 'FLEDGE_CANARY_MIN_SAMPLES', whole: true },
  { key: 'tolerance', flag: 'tolerance', env: 'FLEDGE_CANARY_TOLERANCE', whole: false },
]

function parseSetting(raw, label, whole) {
  const parsed = Number(raw)
  if (whole) {
    if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive whole number`)
    return parsed
  }
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${label} must be a non-negative number`)
  return parsed
}

/**
 * The window, the minimum sample and the tolerance: flag, then environment,
 * then default. A value that does not parse is refused by the name that carried
 * it, because a variable a maintainer set and the script silently ignored is
 * how a promotable candidate becomes a `rollback`.
 */
export function resolveCanaryConfig(args = [], env = {}) {
  const resolved = canaryDefaults()
  for (const setting of CANARY_SETTINGS) {
    const index = args.indexOf(`--${setting.flag}`)
    if (index >= 0) {
      const raw = args[index + 1]
      if (raw === undefined || raw.startsWith('--')) throw new Error(`--${setting.flag} requires a value`)
      resolved[setting.key] = parseSetting(raw, `--${setting.flag}`, setting.whole)
      continue
    }
    // A variable exported empty by a shell is absent, not zero.
    const fromEnv = env[setting.env]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      resolved[setting.key] = parseSetting(fromEnv.trim(), setting.env, setting.whole)
    }
  }
  return resolved
}

export function windowStart(now, windowDays) {
  return new Date(Date.parse(now) - windowDays * DAY_MS).toISOString()
}

// Sample-weighted mean, not a mean of means: a metric reported once with 40
// samples must not weigh the same as one reported once with 2.
export function aggregateMetrics(rows, { now, windowDays }) {
  const start = windowStart(now, windowDays)
  const totals = new Map()
  for (const row of rows) {
    if (!CANARY_METRICS.includes(row.metric)) continue
    if (String(row.created_at) < start || String(row.created_at) > now) continue
    const weight = Number(row.samples) > 0 ? Number(row.samples) : 1
    const current = totals.get(row.metric) ?? { weighted: 0, samples: 0 }
    current.weighted += Number(row.value) * weight
    current.samples += weight
    totals.set(row.metric, current)
  }
  const metrics = {}
  for (const [metric, total] of totals) metrics[metric] = { value: total.weighted / total.samples, samples: total.samples }
  return metrics
}

function worseThan(candidate, stable, metric, tolerance) {
  const relative = Math.abs(stable) < 1e-12 ? candidate - stable : (candidate - stable) / Math.abs(stable)
  return HIGHER_IS_BETTER.has(metric) ? relative < -tolerance : relative > tolerance
}

function format(value) {
  return Number.isFinite(value) ? value.toFixed(4) : String(value)
}

export function canaryVerdict({ stable, candidate }, config) {
  const { minSamples, tolerance } = config
  const reasons = []
  const missing = []
  for (const metric of CANARY_METRICS) {
    const stablePoint = stable.metrics[metric]
    const candidatePoint = candidate.metrics[metric]
    // A metric neither side reported is not a judgement about the candidate; it
    // is an absent input, and the caller must be able to say which one.
    if (!stablePoint || !candidatePoint) {
      missing.push(metric)
      continue
    }
    if (stablePoint.samples < minSamples || candidatePoint.samples < minSamples) {
      reasons.push({
        metric,
        verdict: 'hold',
        detail: `${metric}: ${stablePoint.samples} stable and ${candidatePoint.samples} candidate samples, ${minSamples} needed`,
      })
      continue
    }
    const regressed = worseThan(candidatePoint.value, stablePoint.value, metric, tolerance)
    reasons.push({
      metric,
      verdict: regressed ? 'rollback' : 'ok',
      detail: `${metric}: candidate ${format(candidatePoint.value)} vs stable ${format(stablePoint.value)}${
        regressed ? `, worse than the ${(tolerance * 100).toFixed(1)}% tolerance` : ', inside tolerance'
      }`,
    })
  }
  const verdict = reasons.some((reason) => reason.verdict === 'rollback')
    ? 'rollback'
    : missing.length > 0 || reasons.some((reason) => reason.verdict === 'hold')
      ? 'hold'
      : 'promote'
  const headline = reasons.find((reason) => reason.verdict === verdict) ?? null
  const line =
    verdict === 'promote'
      ? `promote: ${candidate.version} is at least as good as stable ${stable.version} on ${reasons.length} metrics`
      : verdict === 'rollback'
        ? `rollback: ${candidate.version} is worse than stable ${stable.version} on ${headline ? headline.metric : 'a metric'}`
        : `hold: ${candidate.version} cannot be judged against stable ${stable.version}${missing.length > 0 ? ` (no rows for ${missing.join(', ')})` : ''}`
  return { verdict, reasons, missing, line, stable, candidate }
}

export function runCanary({ dbPath, artifact, candidateVersion, now, config }) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const candidateRow = db.prepare('SELECT id, version FROM artifact_versions WHERE artifact = ? AND version = ?').get(artifact, candidateVersion)
    if (!candidateRow) throw new Error(`no version ${candidateVersion} for artifact ${artifact}`)
    const pointer = db.prepare("SELECT version_id FROM artifact_pointers WHERE artifact = ? AND channel = 'stable'").get(artifact)
    if (!pointer) throw new Error(`no stable pointer for artifact ${artifact}`)
    const stableRow = db.prepare('SELECT id, version FROM artifact_versions WHERE id = ?').get(pointer.version_id)
    if (!stableRow) throw new Error(`the stable pointer names a version that is not there: ${pointer.version_id}`)
    const rows = db
      .prepare('SELECT artifact_id, metric, value, samples, created_at FROM evaluations WHERE artifact_id IN (?, ?)')
      .all(stableRow.id, candidateRow.id)
    const byVersion = new Map([
      [stableRow.id, []],
      [candidateRow.id, []],
    ])
    for (const row of rows) byVersion.get(row.artifact_id)?.push(row)
    const verdict = canaryVerdict(
      {
        stable: { version: stableRow.version, metrics: aggregateMetrics(byVersion.get(stableRow.id) ?? [], { now, windowDays: config.windowDays }) },
        candidate: { version: candidateRow.version, metrics: aggregateMetrics(byVersion.get(candidateRow.id) ?? [], { now, windowDays: config.windowDays }) },
      },
      config,
    )
    return { ...verdict, artifact, stableVersion: stableRow.version, candidateVersion: candidateRow.version }
  } finally {
    db.close()
  }
}
