import test from 'node:test'
import assert from 'node:assert/strict'
import { evidenceCard, type EvidenceInput, type PairedObservation } from '../src/lib/evolution/evidence.js'

// #426 AC5: six cases, each written before the module existed. The statistic of
// record is the paired bootstrap 95% lower bound on the difference; a promotion
// is eligible only when that bound is above zero on at least 20 pairs with
// clean, matched evidence and no regression bar worse than the baseline.

const CLEAN_BARS = { merge: 0.5, revert: 0.02, review: 4, ciFirstPass: 0.7 }

/** n pairs whose candidate arm is better by `effect`, with the arms wobbling apart. */
function improvingPairs(n: number, effect = 0.2, seed = 7): PairedObservation[] {
  // Deterministic wobble on both arms: a difference that is the same number on
  // every fixture has no variance, so the interval would collapse onto the point
  // estimate and the test would prove nothing about a bootstrap.
  return Array.from({ length: n }, (_, index) => {
    const baselineWobble = (((seed * 31 + index * 17) % 11) - 5) / 100
    const candidateWobble = (((seed * 13 + index * 29) % 7) - 3) / 100
    const baseline = 0.5 + baselineWobble
    return { fixtureId: `fixture-${index}`, baseline, candidate: baseline + effect + candidateWobble }
  })
}

function input(overrides: Partial<EvidenceInput> = {}): EvidenceInput {
  return {
    metric: 'merge_rate',
    pairs: improvingPairs(25),
    rulesDigest: 'rules-abc',
    datasetId: 'ds_01',
    artifactId: 'review-playbook',
    artifactHash: 'sha256:deadbeef',
    contamination: 'clean',
    mismatch: false,
    bars: { baseline: CLEAN_BARS, candidate: CLEAN_BARS },
    costPerMergedPr: { baseline: 0.4, candidate: 0.4 },
    seed: 20261204,
    resamples: 400,
    ...overrides,
  }
}

test('#426 AC5.1 — a positive effect on enough pairs promotes', () => {
  const card = evidenceCard(input())
  assert.equal(card.decision, 'promote')
  assert.ok(card.pairs >= 20)
  assert.ok(card.effect > 0)
  assert.ok(card.lower > 0, `lower bound ${card.lower} must clear zero`)
  assert.ok(card.upper > card.lower)
  assert.ok(card.reasons.some((reason) => reason.includes('promote')))
})

test('#426 AC5.2 — three pairs defer and name the shortfall', () => {
  const card = evidenceCard(input({ pairs: improvingPairs(3) }))
  assert.equal(card.decision, 'defer')
  assert.ok(card.reasons.some((reason) => reason.includes('3') && reason.includes('20')))
  // A thin sample is not a zero: the point estimate is still the observed one.
  assert.ok(card.effect > 0)
})

test('#426 AC5.3 — a contaminated dataset is rejected, not deferred', () => {
  const card = evidenceCard(input({ contamination: 'contaminated' }))
  assert.equal(card.decision, 'reject')
  assert.ok(card.reasons.some((reason) => /contaminated/i.test(reason)))
})

test('#426 AC5.4 — a mismatched artifact/dataset pair is rejected', () => {
  const card = evidenceCard(input({ mismatch: true }))
  assert.equal(card.decision, 'reject')
  assert.ok(card.reasons.some((reason) => /mismatch/i.test(reason)))
})

test('#426 AC5.5 — the seed reproduces the interval exactly and a second seed moves it without moving the decision', () => {
  const first = evidenceCard(input({ seed: 11 }))
  const again = evidenceCard(input({ seed: 11 }))
  assert.equal(first.lower, again.lower)
  assert.equal(first.upper, again.upper)

  const other = evidenceCard(input({ seed: 12 }))
  assert.notEqual(other.lower, first.lower)
  assert.equal(other.decision, first.decision)
})

test('#426 AC5.6 — the evidence hash covers the rules digest and the dataset id', () => {
  const base = evidenceCard(input())
  assert.equal(evidenceCard(input()).evidenceHash, base.evidenceHash)
  assert.notEqual(evidenceCard(input({ rulesDigest: 'rules-xyz' })).evidenceHash, base.evidenceHash)
  assert.notEqual(evidenceCard(input({ datasetId: 'ds_02' })).evidenceHash, base.evidenceHash)
  assert.notEqual(evidenceCard(input({ artifactHash: 'sha256:cafebabe' })).evidenceHash, base.evidenceHash)
})

test('#426 AC3 — a lower bound that does not clear zero defers even on a full window', () => {
  // +/- wobble around a zero mean: enough pairs, no evidence of an improvement.
  const pairs: PairedObservation[] = Array.from({ length: 24 }, (_, index) => ({
    fixtureId: `flat-${index}`,
    baseline: 0.5,
    candidate: index % 2 === 0 ? 0.5 : 0.49,
  }))
  const card = evidenceCard(input({ pairs }))
  assert.equal(card.decision, 'defer')
  assert.ok(card.lower <= 0)
  assert.ok(card.reasons.some((reason) => /lower bound/i.test(reason)))
})

test('#426 AC3 — a regression bar or a cost over 10% defers and names it', () => {
  const regressed = evidenceCard(input({ bars: { baseline: CLEAN_BARS, candidate: { ...CLEAN_BARS, revert: 0.05 } } }))
  assert.equal(regressed.decision, 'defer')
  assert.equal(regressed.regressions.revert, true)
  assert.ok(regressed.reasons.some((reason) => /revert/.test(reason)))

  const costly = evidenceCard(input({ costPerMergedPr: { baseline: 0.4, candidate: 0.5 } }))
  assert.equal(costly.decision, 'defer')
  assert.equal(typeof costly.costDelta, 'number', '0.4 → 0.5 is a finite delta, not unbounded')
  assert.ok(Math.abs((costly.costDelta as number) - 0.25) < 1e-9, `expected +25%, got ${String(costly.costDelta)}`)
  assert.ok(costly.reasons.some((reason) => /cost/i.test(reason)))
})

test('#426 AC2 — the card carries exactly the documented fields and no conformal or sequential one', () => {
  const card = evidenceCard(input())
  assert.deepEqual(Object.keys(card).sort(), [
    'contamination',
    'costDelta',
    'decision',
    'effect',
    'evidenceHash',
    'lower',
    'metric',
    'mismatch',
    'pairs',
    'reasons',
    'regressions',
    'upper',
  ])
  assert.equal('conformal' in card, false)
  assert.equal('sequential' in card, false)
})

// #1542 review: `evidenceCard` treated its input as trusted, so a cell that is
// not a finite number — or one fixture counted many times — could promote on a
// sample that cannot be measured. Both are refused by name, per ADR-0036
// decision 3, before any statistic is computed.

test('#1542 — a NaN cell is refused by name and never promotes', () => {
  const pairs = improvingPairs(25)
  pairs[7] = { ...(pairs[7] as PairedObservation), candidate: Number.NaN }
  const card = evidenceCard(input({ pairs }))
  assert.equal(card.decision, 'reject')
  assert.ok(
    card.reasons.some((reason) => reason.includes('fixture-7')),
    `the refusal must name the fixture, got ${card.reasons.join(' | ')}`,
  )
  assert.equal(Number.isFinite(card.effect), true, 'a refused card carries no NaN statistic')
})

test('#1542 — an infinite cell is refused by the same guard', () => {
  const pairs = improvingPairs(25)
  pairs[3] = { ...(pairs[3] as PairedObservation), baseline: Number.POSITIVE_INFINITY }
  const card = evidenceCard(input({ pairs }))
  assert.equal(card.decision, 'reject')
  assert.ok(card.reasons.some((reason) => reason.includes('fixture-3')))
})

test('#1542 — twenty-five rows over two fixtures are not twenty-five pairs', () => {
  const pairs: PairedObservation[] = Array.from({ length: 25 }, (_, index) => ({
    fixtureId: `fixture-${index % 2}`,
    baseline: 0.5,
    candidate: 0.7,
  }))
  const card = evidenceCard(input({ pairs }))
  assert.notEqual(card.decision, 'promote', 'a repeated fixture is not another pair')
  assert.ok(card.reasons.some((reason) => reason.includes('fixture-0')), 'the refusal names the repeated fixture')
})

// #1542 review (B1): the resample count is caller-supplied and reached the loop
// unfenced, so `resamples: 1` relabelled the point estimate as an interval and
// promoted a sample the default defers, while `0` produced a "measured" bound of
// zero for a run that never happened. Both are refused by name, like other
// unusable input, before any statistic is computed.
test('#1542 B1 — a resample count below the floor is refused by name', () => {
  const card = evidenceCard(input({ resamples: 1 }))
  assert.equal(card.decision, 'reject')
  assert.ok(card.reasons.some((reason) => reason.includes('resamples')), `the refusal must name the count, got ${card.reasons.join(' | ')}`)
  assert.equal(card.effect, 0, 'a refused card carries no statistic to read as an effect')
})

test('#1542 B1 — zero, negative and fractional resample counts are refused', () => {
  for (const resamples of [0, -5, 1.5, Number.NaN]) {
    const card = evidenceCard(input({ resamples }))
    assert.equal(card.decision, 'reject', `resamples ${String(resamples)} must be refused`)
    assert.equal(
      card.reasons.some((reason) => reason.includes('the 95% lower bound')),
      false,
      `a refused run must not report a measured bound, got ${card.reasons.join(' | ')}`,
    )
  }
})

// #1542 review (B2): an unbounded cost delta was `Infinity`, which `JSON.stringify`
// turns into `null`, and `null > MAX_COST_DELTA` is false — so the one state that
// means "cost is unbounded" read as acceptable in every serialized form.
test('#1542 B2 — an unbounded cost delta is null in memory and in JSON', () => {
  const card = evidenceCard(input({ costPerMergedPr: { baseline: 0, candidate: 1 } }))
  assert.equal(card.costDelta, null, 'unbounded is null, never Infinity')
  assert.equal(card.decision, 'defer')
  assert.ok(card.reasons.some((reason) => reason.includes('unbounded')))
  const roundTripped = JSON.parse(JSON.stringify(card)) as { costDelta: number | null }
  assert.equal(roundTripped.costDelta, null)
})
