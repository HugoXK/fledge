# 0039 — A sampled-oracle bias audit for the evaluation proxy

- **Status:** accepted
- **Date:** 2026-12-08
- **Card:** #431
- **Supersedes:** nothing

## Context

Fledge's review score, CI checks and test evidence are proxies. If RSI optimises
a proxy that is systematically generous, or blind to a class of failure, every
gate reads the same proxy and a regression looks like an improvement. `#430`
records one selection run per round; `#432` will archive capabilities from that
record. Neither of them measures whether the proxy the selection trusted was
biased, so the bias of the proxy is currently invisible at the two points where
it matters: promotion and the archive.

AgentDescent carries an `audit` module that estimates that bias against a
sampled oracle. Fledge has no such audit. This record fixes the contract — what
one audit run produces, and when promotion reads it — before the implementation
card that Product files next. It is a decision record, not code: no sampling, no
store, no promotion change lands here.

## Decision

Fledge measures proxy bias with a **sampled oracle audit** and reads the result
at promotion. The audit is designed to be *advisory-gating*:

- an audit that shows bias beyond the threshold **defers** a promotion;
- an audit that is stale **defers** a promotion;
- an audit with no oracle **records** its status and corrects nothing;
- no audit ever approves a promotion on its own. Approval stays with the human
  decision `#430` already records.

A defer keeps the candidate, its evidence and its record. Nothing is deleted by
a defer, and a later passing audit can release it without re-running selection.

### The audit unit

One audit unit measures one evaluation: a cheap proxy score and an oracle score
for the same work, under the same verifier. These fields are the contract; the
job page and `#432`'s archive read them by name.

| Field | Meaning |
|---|---|
| `proxyScore` | The review/CI/test score the selection read, on the metric's scale. |
| `oracleScore` | The sampled ground truth for the same work, on the same scale. |
| `workType` | The evaluation's work type — the stratum the sample was drawn from. |
| `seed` | The seed the sampler used, stored so the sample can be reproduced. |
| `artifactId` / `verifierVersion` | The artifact that was evaluated and the verifier that scored it. |
| `runId` / `datasetId` | The run and the dataset the evaluation belongs to; the store key derives from them. |

### The bias estimate, and the interval it is read through

One audit run writes one estimate over its sample. These fields are the contract;
`#432` reads them by name:

| Field | Meaning |
|---|---|
| `deltaHat` | The estimated bias: the **stratum-weighted** mean of `oracleScore − proxyScore`. |
| `intervalLow` / `intervalHigh` | The 95% interval on `deltaHat`: the 2.5th and 97.5th nearest-rank percentiles of the stratified bootstrap below. |
| `residualSd` | The pooled within-stratum standard deviation of the per-unit residual. Descriptive; no decision reads it. |
| `standardError` | `√Var(deltaHat)` from the stratified variance below. Reported for readers; the decision reads the interval, not this. |
| `sampleSize` | Units measured, over all strata. |
| `resamples` | Bootstrap replicates behind this interval; never below 200. |
| `status` | `pending`, `measured`, `stale` or `insufficient oracle`. |

**Why a bootstrap, and why it is 0036's.** `0036-evaluation-statistics.md:24-59`
fixes the shape of a Fledge interval: a seeded bootstrap, a nearest-rank
percentile read, a refusal below 200 resamples, and a determinism clause that
lets a verdict be reproduced from its inputs alone. This record adopts that
mechanism instead of defining a second one. The estimand differs — 0036 bounds
the **paired difference between two arms**; the audit estimates a **one-sample
bias** on one arm's stratified sample — but the interval is the same kind of
object, and the implementation should share 0036's percentile reader. The
analytic `residualSd / √n` interval this record first carried is withdrawn: it
assumes simple random sampling, which the design below does not mandate.

**The estimator.** The sample is stratified by `workType` (see the numbers
below), so the estimate is computed per stratum and combined with population
weights: for stratum `h`, `N_h` units in the dataset, `n_h` sampled,
`W_h = N_h / N`, and `d̄_h` the mean of `d = oracleScore − proxyScore`.

- `deltaHat = Σ_h W_h · d̄_h` — the weighted mean, not the unweighted sample mean.
- `Var(deltaHat) = Σ_h W_h² · (1 − n_h/N_h) · s_h²/n_h`, with `s_h²` the sample
  variance of `d` within `h` and `(1 − n_h/N_h)` the finite population
  correction; `standardError` is its square root, reported but not read by the
  decision.
- A **census** stratum (`n_h = N_h`) contributes **no** sampling variance: its
  term is zero and only its observed mean enters `deltaHat`. A stratum audited
  in full is measured, not estimated.

**The interval.** `intervalLow` / `intervalHigh` are the 2.5th and 97.5th
nearest-rank percentiles of `resamples` stratified replicates. One replicate
draws `n_h` units **with replacement within each sampled stratum**, holds every
census stratum at its observed mean, and records the recomputed `Σ_h W_h · d̄_h`;
the percentile is the nearest order statistic, not an interpolation, for the
reason 0036 gives. The draw is seeded: `seed` is stored with the estimate, the
replicate seed is derived from `seed` and `datasetId`, so the same row re-derives
the same interval byte for byte. Below 200 resamples the estimate is refused,
because one draw is a point estimate wearing an interval's name.

### The numbers

These are checked values, not adjectives. A reader can compute every one of
them from the store:

1. **Sample rate: 5%**, stratified by `workType`. Every stratum is sampled; a
   stratum smaller than 20 units is audited in full rather than sampled, because
   5% of 12 units is not a measurement. The seed is stored with the estimate, so
   the same dataset and seed yield the same sample.
2. **Bias threshold: 0.05 of the metric's range.** The decision reads the
   interval, not the standard error: a promotion defers when the interval lies
   wholly outside the threshold band — when `intervalLow > 0.05 × range` or
   `intervalHigh < −0.05 × range`. Sampling noise alone cannot defer, because a
   wide interval reaches into the band and a thin sample widens it, so a sample
   that cannot clear the threshold defers nothing. Stating the rule on the
   interval, rather than as `|deltaHat| − 2·standardError`, keeps the decision
   independent of a normal approximation the bootstrap does not need.
3. **Staleness is bounded to a version change.** An estimate is current while
   its `verifierVersion` and `artifactId` are still the ones being promoted. A
   change to either makes the estimate `stale` and a promotion that would read it
   defers. Time alone never expires an estimate: a six-month-old sample measured
   by the same verifier on the same artifact is still current.
4. **A missing oracle is never "no bias".** When the sampler cannot reach an
   oracle — consent absent, no label supplier, the sample not yet measured — the
   run records `insufficient oracle` and corrects nothing. The job page and the
   archive must render that status, not a zero bias and not a green tick, because
   the two states call for different human decisions: "not measured" asks for a
   measuring path, "measured and unbiased" asks for nothing.
5. **Consent and redaction.** Oracle samples are taken only from work whose
   owners consented (`evolution_consent`), are redacted before they are stored,
   and are never fed back into candidate generation. A sample is evidence about
   the proxy; it is not training data, and an audit-only copy of user work must
   not become a source the next round can read.

### The store key

The audit store's key is derived from `runId` and `datasetId` — a deterministic
key both the producer and every reader compute. A store only the caller knows
(a random key, a per-process cache) is not a valid audit, because it cannot be
read by the promotion gate or by `#432`, and the two of them are the reason the
record exists.

## Consequences

- The next card implements sampling, the store and the promotion defer. It may
  not change the field names above without a new decision record, because
  `#432` binds to them.
- A defer is not a rejection: the candidate stays promotable, so the audit can
  never silently delete work.
- The verifier and artifact versions become part of promotion's inputs. A change
  to either routinely defers promotions until the sample is re-measured — that
  is the intended cost of not trusting a stale measurement.
- A missing oracle is visible but not blocking. If that proves too weak in
  practice, the change is a new threshold in this record, not a second status.

## References

- `#430` — the RRSI selection decision record this audit reads.
- `#432` — the capability archive that consumes the audit fields.
- `docs/decisions/0036-evaluation-statistics.md` — the seeded bootstrap whose
  shape and resample floor this record's interval follows.
- `docs/decisions/0037-capability-archive-input.md` — the archive card whose
  record reads the audit fields by name.
- `docs/decisions/0038-rrsi-selection-contract.md` — the selection record whose
  `score` is the proxy side of the audit's residual.
- `docs/code-standards.md` — why a proxy's bias is a gate question.
- AgentDescent `audit` module — the bias estimator and the sampled-oracle
  protocol this contract borrows its shape from.
