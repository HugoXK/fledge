// #426: the evidence card. One pure function turns paired observations into the
// number a promotion decision rests on, and no decision here promotes anything:
// `promote` means "the evidence clears every bar", not "flip the pointer".
//
// Two invariants the tests pin and the ADR records:
// - the statistic of record is the paired bootstrap 95% *lower* bound on the mean
//   difference, so a thin sample widens the interval instead of reading as zero;
// - the hash covers the dataset, the artifact, the metric and the rules digest,
//   never the sample, so the same evidence re-hashes to the same value and a
//   changed rule or dataset cannot wear an old hash.
import { createHash } from 'node:crypto'
import { canonicalJson } from '../../gates/plan.js'

/** ADR 0003's alternative to 30 jobs per arm: 20 paired comparisons. */
export const MIN_PAIRS = 20

/** Cost per merged PR may rise by at most 10% against the baseline. */
export const MAX_COST_DELTA = 0.1

/**
 * #1542: the resample count has a floor because the 2.5th percentile of fewer
 * draws is not a percentile. One draw relabels the point estimate as an
 * interval and promotes a sample the default defers; zero draws leaves `means`
 * empty, so the card used to report a "measured" bound of zero for a run that
 * never happened.
 */
export const MIN_RESAMPLES = 200

/** The default resample count, used when the caller names none. */
export const DEFAULT_RESAMPLES = 2000

export interface PairedObservation {
  fixtureId: string
  baseline: number
  candidate: number
}

export interface EvidenceBars {
  merge: number
  revert: number
  review: number
  ciFirstPass: number
}

export interface EvidenceInput {
  metric: string
  pairs: readonly PairedObservation[]
  rulesDigest: string
  datasetId: string
  artifactId: string
  artifactHash: string
  contamination?: 'clean' | 'contaminated'
  mismatch?: boolean
  bars: { baseline: EvidenceBars; candidate: EvidenceBars }
  costPerMergedPr: { baseline: number; candidate: number }
  seed?: number
  resamples?: number
}

export type EvidenceDecision = 'promote' | 'defer' | 'reject'

export interface EvidenceCard {
  metric: string
  pairs: number
  effect: number
  lower: number
  upper: number
  contamination: 'clean' | 'contaminated'
  mismatch: boolean
  /** True when that bar is worse than the baseline arm. */
  regressions: Record<keyof EvidenceBars, boolean>
  /** Relative cost change; `null` means unbounded (a zero baseline with a non-zero candidate), never `Infinity`, which serializes to `null` anyway. */
  costDelta: number | null
  decision: EvidenceDecision
  reasons: string[]
  evidenceHash: string
}

// mulberry32: a tiny seeded generator, so a verdict can be reproduced from its
// inputs alone. A real RNG would make the interval unreproducible.
function generator(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))))
  return sorted[index] as number
}

/** The paired bootstrap: resample the pairs, keep the distribution of the mean difference. */
function pairedInterval(differences: readonly number[], seed: number, resamples: number): { effect: number; lower: number; upper: number } {
  const effect = meanOf(differences)
  if (differences.length === 0) return { effect: 0, lower: 0, upper: 0 }
  const random = generator(seed)
  const means: number[] = []
  for (let round = 0; round < resamples; round += 1) {
    let sum = 0
    for (let pick = 0; pick < differences.length; pick += 1) {
      sum += differences[Math.floor(random() * differences.length)] as number
    }
    means.push(sum / differences.length)
  }
  means.sort((a, b) => a - b)
  return { effect, lower: percentile(means, 0.025), upper: percentile(means, 0.975) }
}

const HIGHER_IS_BETTER: ReadonlyArray<keyof EvidenceBars> = ['merge', 'review', 'ciFirstPass']

function regressionsOf(input: EvidenceInput): Record<keyof EvidenceBars, boolean> {
  const bars = ['merge', 'revert', 'review', 'ciFirstPass'] as const
  const out = {} as Record<keyof EvidenceBars, boolean>
  for (const bar of bars) {
    const before = input.bars.baseline[bar]
    const after = input.bars.candidate[bar]
    out[bar] = HIGHER_IS_BETTER.includes(bar) ? after < before : after > before
  }
  return out
}

function costDeltaOf(input: EvidenceInput): number | null {
  const before = input.costPerMergedPr.baseline
  const after = input.costPerMergedPr.candidate
  // #1542: `Infinity` is not a number that survives JSON — it serializes to
  // `null` — so unbounded is `null` on purpose and decided as unbounded.
  if (before === 0) return after === 0 ? 0 : null
  return (after - before) / before
}

function evidenceHashOf(input: EvidenceInput): string {
  // The projection is the contract: adding a field here changes every hash, so
  // the set is named once and the ADR lists it.
  const projection = {
    datasetId: input.datasetId,
    artifactId: input.artifactId,
    artifactHash: input.artifactHash,
    metric: input.metric,
    rulesDigest: input.rulesDigest,
  }
  return createHash('sha256').update(canonicalJson(projection), 'utf8').digest('hex')
}

/**
 * #1542: unusable input is refused by name before any statistic is computed.
 * A non-finite cell makes every mean and both bounds NaN, and `lower <= 0` is
 * false for NaN, so the old card promoted on a sample it could not measure.
 * Repeated fixtures are not extra pairs either: twenty-five rows over two
 * fixtures used to satisfy `MIN_PAIRS` with no sample. A missing metric or rules
 * digest is refused for the same reason the hash names them — two empty strings
 * would hash alike.
 */
function inputRefusal(input: EvidenceInput): string | null {
  if (input.metric.trim() === '') return 'reject: the evidence names no metric'
  if (input.rulesDigest.trim() === '') return 'reject: the evidence names no rules digest'
  for (const pair of input.pairs) {
    if (!Number.isFinite(pair.baseline) || !Number.isFinite(pair.candidate)) {
      return `reject: fixture ${pair.fixtureId} has a non-finite cell (baseline ${String(pair.baseline)}, candidate ${String(pair.candidate)}); no effect is computed`
    }
  }
  const resamples = input.resamples ?? DEFAULT_RESAMPLES
  if (!Number.isInteger(resamples) || resamples < MIN_RESAMPLES) {
    return `reject: ${String(resamples)} resamples is below the floor of ${MIN_RESAMPLES}; the 2.5th percentile of fewer draws is not a percentile`
  }
  const seen = new Set<string>()
  for (const pair of input.pairs) {
    if (seen.has(pair.fixtureId)) return `reject: fixture ${pair.fixtureId} is repeated; a repeated fixture is not another pair`
    seen.add(pair.fixtureId)
  }
  return null
}

export function evidenceCard(input: EvidenceInput): EvidenceCard {
  const pairs = input.pairs.length
  const contamination = input.contamination ?? 'clean'
  const mismatch = input.mismatch === true
  const regressions = regressionsOf(input)
  const costDelta = costDeltaOf(input)

  const refusal = inputRefusal(input)
  if (refusal !== null) {
    // A refused card reports no statistic: the zeros mean "not measured", never
    // "no effect", and the reason is the only conclusion it carries.
    return {
      metric: input.metric,
      pairs,
      effect: 0,
      lower: 0,
      upper: 0,
      contamination,
      mismatch,
      regressions,
      costDelta,
      decision: 'reject',
      reasons: [refusal],
      evidenceHash: evidenceHashOf(input),
    }
  }

  const differences = input.pairs.map((pair) => pair.candidate - pair.baseline)
  const { effect, lower, upper } = pairedInterval(differences, input.seed ?? 1, input.resamples ?? DEFAULT_RESAMPLES)
  const reasons: string[] = []

  let decision: EvidenceDecision = 'promote'
  if (mismatch) {
    decision = 'reject'
    reasons.push('reject: the artifact and the dataset are a mismatched pair')
  }
  if (contamination === 'contaminated') {
    decision = 'reject'
    reasons.push('reject: the dataset is contaminated')
  }
  if (decision !== 'reject') {
    if (pairs < MIN_PAIRS) {
      decision = 'defer'
      reasons.push(`defer: ${pairs} paired comparisons, ${MIN_PAIRS} required`)
    }
    if (lower <= 0) {
      decision = 'defer'
      reasons.push(`defer: the 95% lower bound ${lower.toFixed(4)} is not above zero`)
    }
    const worse = (Object.keys(regressions) as Array<keyof EvidenceBars>).filter((bar) => regressions[bar])
    for (const bar of worse) {
      decision = 'defer'
      reasons.push(`defer: ${bar} is worse than the baseline (${input.bars.candidate[bar]} vs ${input.bars.baseline[bar]})`)
    }
    if (costDelta === null || costDelta > MAX_COST_DELTA) {
      decision = 'defer'
      // #1542: a zero baseline makes the relative delta unbounded; "Infinity%"
      // reads as a number and `null` compares false, so the reason says which
      // it is and the field is `null` rather than a serialized `Infinity`.
      reasons.push(costDelta === null
        ? `defer: cost per merged PR is unbounded against a zero baseline (${input.costPerMergedPr.candidate} vs ${input.costPerMergedPr.baseline})`
        : `defer: cost per merged PR is ${(costDelta * 100).toFixed(1)}% above the baseline, at most ${MAX_COST_DELTA * 100}% allowed`)
    }
    if (decision === 'promote') {
      reasons.push(`promote: effect ${effect.toFixed(4)} [${lower.toFixed(4)}, ${upper.toFixed(4)}] on ${pairs} pairs, no bar worse than the baseline`)
    }
  }

  return {
    metric: input.metric,
    pairs,
    effect,
    lower,
    upper,
    contamination,
    mismatch,
    regressions,
    costDelta,
    decision,
    reasons,
    evidenceHash: evidenceHashOf(input),
  }
}
