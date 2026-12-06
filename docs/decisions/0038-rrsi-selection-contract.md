# 0038 — RRSI selection: a Fledge-native decision record, with the port behind it

- **Status:** accepted
- **Date:** 2026-12-06
- **Card:** #430
- **Supersedes:** nothing

## Context

Fledge has no candidate-selection algorithm. An evolution run (#429's contract)
would compare candidates with generic evidence and no regularized search, so it
would spend evaluation budget on candidates that cannot improve and would have
no record of why one candidate was chosen over another. AgentDescent carries a
microport of Regularized Recursive Self-Improvement (RRSI): a historical-best
floor, two cost-rule branches, structural-component novelty, a cosine edit-budget
schedule, a per-edit ledger, stall exploration and a leakage screen.

The question this record answers is not "which algorithm". It is "what must one
selection run *produce*", because two later cards consume that output: `#431`
measures proxy bias against it and `#432` archives capabilities from it. If the
port lands first, its internal types become the contract by accident, and both
followers bind themselves to a module that was free to change. The record is the
stable surface; the strategy behind it is replaceable.

## Decision

Fledge defines a **Fledge-native decision record** and places the RRSI microport
behind it as the only v1 strategy (option 2, implemented by option 1 in the next
slice). v1 selects **one candidate per round**; multi-candidate `select_round`
aggregation is a named follow-up, not an undefined gap.

### The record's fields

One selection run writes one record per round. These fields are the contract;
`#431` and `#432` read them by name:

| Field | Meaning | Read by |
|---|---|---|
| `round` | The round this decision belongs to, starting at 0. | `#432` |
| `candidateId` | The candidate the round selected, or the refused one. | `#432` |
| `arm` | Which strategy arm produced the candidate (v1: `rrsi`). | `#432` |
| `score` | The measured score, on the dataset's metric scale. | `#431` |
| `historicalBestFloor` | The floor the candidate had to beat to be selected. | `#431` |
| `novelty` | The component-novelty flags (`prompt`, `skill`, `memory`, `clientTool`). | `#432` |
| `editBudgetSpent` / `editBudgetRemaining` | Edits spent and left on the annealed budget. | `#432` |
| `rejectReason` | Why the candidate was refused, or `null` when it was selected. | `#431` |
| `verifierVersion` | The verifier that scored it. | `#431` |
| `datasetId` | The training dataset the round read. | `#431` |

The record is Fledge's, not the algorithm's. Replacing the RRSI microport with
another strategy never changes the record, and a record produced by the port is
accepted only because it has these fields — not because the port produced it.

### The ordering guarantee

The critic screen runs **before** measurement and never reads the final holdout.
This is a property of the record, not of the algorithm:

1. A round whose record shows a measurement before the critic screen is invalid.
2. No field of the record may be derived from the holdout; a record that names
   the holdout as its dataset is invalid.
3. A different selection strategy must keep both properties, because the record
   is what later cards consume.

### Options considered

1. **Adopt the microport as the contract** — port it to
   `src/lib/evolution/select.ts`, keep its fixtures as the conformance suite, and
   define the record as its output. *Rejected as the v1 decision*: it binds
   `#431` and `#432` to a module's internal types, so the two followers would
   have to change whenever the port does. The port still lands, but behind the
   record.
2. **Define a Fledge-native record first, with the RRSI port as the only v1
   strategy.** *Chosen.* The record is the product decision; the port is an
   implementation detail that can be replaced without touching the consumers.
3. **Record decisions only** (a ledger) and choose the selection algorithm
   later. *Rejected*: it leaves the ordering guarantee — critic screen before
   measurement, never reading the holdout — unwritten, which is precisely the
   property `#431` depends on.

## Consequences

- The next slice is implementation, filed by Product as its own T3 card: the
  RRSI semantics (historical-best floor, both cost-rule branches, component
  novelty, annealed edit budget, pruning, stall exploration, per-edit ledger)
  behind this record, with the AgentDescent fixtures as the conformance suite.
- `#431` reads `score`, `historicalBestFloor`, `rejectReason`, `verifierVersion`
  and `datasetId` from the record when it audits proxy bias.
- `#432` reads `round`, `candidateId`, `arm`, `novelty`, `editBudgetSpent` and
  `editBudgetRemaining` when it archives capabilities.
- One candidate per round in v1. `select_round` aggregation is a follow-up card,
  not a gap: a round that needs several candidates is a different record shape.
- The egress and consent rules in [docs/evolution.md](../evolution.md) apply
  unchanged: this record carries decisions, never repository content.

## References

- `#429` — the evolution-run contract this record lives inside.
- `#431` — the bias audit that consumes the record.
- `#432` — the capability archive that consumes the record.
- `docs/decisions/0032-storage-seam-and-adapter-boundary.md` and
  `docs/decisions/0033-postgres-schema-and-migrations.md` — the same
  "contract first, adapter behind it" shape.
