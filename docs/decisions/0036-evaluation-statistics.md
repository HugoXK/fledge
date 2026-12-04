# 0036 — Evaluation statistics: the paired bootstrap bound, the sample minimum and the refusal

- **Status:** Proposed
- **Date:** 2026-12-04
- **Card:** #426
- **Supersedes:** nothing (it completes ADR 0003's evidence contract, it does not
  replace it)

## Context

ADR 0003 makes a promotion depend on evidence: at least 30 jobs per arm or 20
paired comparisons, a paired 95% **lower** bound above zero, no regression in
merge/revert/review/CI first-pass, cost per merged PR no worse than +10%, and an
approver. The ledger records `evaluations` rows and `promotions` rows, and
`#1114` gave `src/lib/evaluation.ts` the interval arithmetic for a single
proportion (Wilson) and for the difference of two (Newcombe). What no module
did was turn paired per-fixture observations into the one number the contract
names: the lower bound on the *paired difference*. `compareVersions` reports a
two-sided `differs`, so today a negative effect and a positive one both read as
"differs" and neither is the gate.

## Decision

1. **Statistic of record.** The paired bootstrap 95% **lower** bound on the mean
   difference over paired observations, computed by resampling the pairs with
   replacement and taking the 2.5th percentile of the resampled means. A
   candidate is promote-eligible only when that bound is above zero. The bound,
   not the point estimate, is what the gate reads: a wide interval over a
   positive mean is not evidence. The percentile is a **nearest-rank read**
   (`Math.round` on the order statistic), not an interpolation: it returns a mean
   that was actually resampled, which is what makes the number reproducible from
   the seed, and at 2000 draws the two differ by at most one index.
2. **Minimum sample.** At least 20 paired comparisons, which is ADR 0003's
   alternative to 30 jobs per arm. Below it the answer is `defer`, and the
   reason names the shortfall (`"3 paired comparisons, 20 required"`). A thin
   sample is never reported as a zero effect: the point estimate and the
   interval are still the observed ones, only the decision changes.
3. **Refusal.** A contaminated dataset or a mismatched artifact/dataset pair is
   `reject`, not `defer`: the evidence is unusable, so more of it would not
   help. `reject` is decided before the sample and the bound, and both are still
   reported so the card shows what was thrown away. A cell that is not a finite
   number, a fixture counted twice, or a missing metric or rules digest is
   refused the same way, and the reason names the fixture — but there is no
   statistic to report, so that card carries zeros (not measured) rather than a
   `NaN` that would read as a number. A resample count below **200** is refused
   for the same reason: one draw relabels the point estimate as an interval and
   promotes what the default defers, and zero draws leaves no distribution to
   read, so a "measured" bound of zero for a run that never happened was the
   worst of the shapes — it looked like a result.
4. **Evidence hash.** Over the dataset id, the artifact id, the artifact hash,
   the metric and the rules digest — never over the sample, the seed or the
   window. It is recorded on the **promotion** row (`promotions.evidence_hash`),
   which is where ADR 0003 puts it, not on `evaluations`. A changed rule or a
   changed dataset therefore cannot wear an old hash, and the same evidence
   re-hashes to the same value.
5. **Determinism.** The bootstrap takes an explicit seed and an explicit
   resample count, and the module does no I/O: no gate, no network, no model, no
   clock read. A verdict is reproducible from its inputs alone, and a test may
   compare two intervals byte for byte.
6. **Cost is a number or unbounded, never `Infinity`.** A zero baseline with a
   non-zero candidate has no finite relative delta, so `costDelta` is
   `number | null` and `null` means unbounded — the decision defers on it. It is
   not `Infinity` because `JSON.stringify` writes `Infinity` as `null` anyway,
   and a consumer that reads the card back would then compare `null > 0.1`,
   which is false, turning "cost is unbounded" into "cost is fine".

## Out of v1

- **Conformal intervals.** They need a calibration split this card does not
  allocate, and a calibration split changes what the exporter hands the
  evaluator (ADR 0003's dataset registry owns that split). Named as a follow-up,
  not built here.
- **Always-valid sequential stopping.** It makes the published number depend on
  when it was read, which contradicts decision 1's "one number for one dataset".
  A separate decision.
- **A model judge.** The metric is a number the fixtures produce, not a score a
  model assigns.
- **Automatic promotion.** The card's `decision` is evidence; flipping the
  pointer stays a recorded decision with an approver.

## Consequences

- The module is one pure function beside `artifacts.ts` and `dataset.ts`, so the
  split, the hash and the verdict are testable without a database.
- `src/db.ts` gains no column and no migration: `createEvaluation` already takes
  `value`/`ci_low`/`ci_high`/`samples` and `createPromotion` already takes
  `evidenceHash`, so the card's numbers land in rows that exist. Older
  `evaluations` rows keep their two-sided intervals and are not rewritten.
- `compareVersions`' two-sided `differs` is unchanged. The one-sided gate is a
  separate function, because widening `differs` would silently change what
  every existing caller means by it.
- A metric whose paired differences have no variance produces a degenerate
  interval that equals the point estimate. That is correct for the data and a
  reason to record `pairs` beside the interval.
- A future guard on this path is T2: `src/lib/**`, `test/**` and this directory,
  with no `src/db.ts` change.
