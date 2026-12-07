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

### The bias estimate

One audit run writes one estimate over its sample:

| Field | Meaning |
|---|---|
| `deltaHat` | The estimated bias: the signed mean of `oracleScore − proxyScore`. |
| `residualSd` | The standard deviation of the per-unit residual. |
| `standardError` | `residualSd / √n`; the interval the decision reads is `deltaHat ± 2·standardError`. |
| `sampleSize` | Units measured. |
| `status` | `pending`, `measured`, `stale` or `insufficient oracle`. |

### The numbers

These are checked values, not adjectives. A reader can compute every one of
them from the store:

1. **Sample rate: 5%**, stratified by `workType`. Every stratum is sampled; a
   stratum smaller than 20 units is audited in full rather than sampled, because
   5% of 12 units is not a measurement. The seed is stored with the estimate, so
   the same dataset and seed yield the same sample.
2. **Bias threshold: 0.05 of the metric's range.** With the interval above, a
   promotion defers when `|deltaHat| − 2·standardError > 0.05 × range` — the
   *lower* end of the interval must clear the threshold, so sampling noise alone
   cannot defer, and a small sample that cannot clear it defers nothing.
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
- `docs/code-standards.md` — why a proxy's bias is a gate question.
- AgentDescent `audit` module — the bias estimator and the sampled-oracle
  protocol this contract borrows its shape from.
