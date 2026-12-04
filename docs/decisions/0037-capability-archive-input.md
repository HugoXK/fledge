# 0037 — Capability archive input: three sightings of one failure class, one manifest, one elite

- **Status:** accepted
- **Date:** 2026-12-05
- **Card:** #432
- **Supersedes:** nothing

## Context

Fledge already records the raw material this decision needs.

A failed, stalled or cancelled job writes exactly one `postmortems` row from the
guarded terminal transition (`#384`), and the row carries `repo_id`, `category`,
`status`, `first_seen_at`, `last_seen_at` and `recurrence_key`
(`src/db.ts:2034-2059`). The key is the platform's own normalisation, not a new
taxonomy: `recurrenceKeyFor` hashes the failure category with
`failureSignature`, which is the stable error code when one exists and otherwise
the lower-cased error sentence with job ids replaced by `job`, URLs by `url`,
8-or-more hex runs by `id`, every digit run by `n`, and the result cut at 240
characters (`src/lib/postmortem.ts:48-64`). The `postmortem_recurrences` ledger
keeps one row per key with `count`, `repositories_json` and `escalated_at`
(`src/db.ts:2061-2071`).

The work-type registry (`#390`, `src/lib/workTypes.ts`, ADR 0014) gives each job
the contract it is held to. A request records the work types its counted
failures came from — as a list, because one cause can appear under `triage` and
`iterate` — so a reader knows which contract the capability is meant to serve.

ADR 0003 fixes the evolution loop this record feeds: an artifact is state, a
candidate is a diff, evidence decides, and `artifact_versions`,
`artifact_pointers`, `evaluations` and `promotions` are the ledger
(`docs/decisions/0003-agentdescent-evolution.md:97-111`). The eligible artifact
kinds and the frozen paths are data in `src/lib/evolution/artifacts.ts`, a
candidate that names a frozen path is refused before evaluation
(`docs/decisions/0003-agentdescent-evolution.md:113-122`), and the exporter
reads only repositories whose `repos.evolution_consent = 1`
(`src/db.ts:3190`, `src/lib/evolution/export.ts:30`) with the default off
(`docs/decisions/0003-agentdescent-evolution.md:153`).

What no record says is where the RSI loop's evidence threshold sits: what makes a
repeated failure a capability *request* rather than an anecdote, and what may end
up in the archive. That boundary decides whether one bad afternoon can become a
shipped capability, so it is fixed here before `#430`'s selection record and
`#431`'s bias audit bind themselves to a shape and leave the threshold to
whichever implementation lands first.

## Decision

### 1. A request is made from three sightings of one normalised failure class in one repository

The unit of evidence is `(repos.id, postmortems.recurrence_key)`. The class is
the key Fledge already computes; the work types travel as metadata and are never
hashed into the class, so a registry change cannot split one cause into two.

The floor is **three distinct `postmortems` rows** in that repository under that
key — one failure is an incident, three is a gap — and three rules make the
floor checkable:

- **Rows, not the ledger counter.** `postmortem_recurrences.count` is keyed
  globally and its `repositories_json` proves one count spans repositories, so
  three sightings spread one per repository are not three here. The count is
  `select count(*) from postmortems where repo_id = ? and recurrence_key = ?`.
- **A prevented class is not a gap.** When every counted row already carries
  `preventive_verified = 1`, the cause has a verified action and the request is
  refused (`prevented`). The rows still count as sightings; the refusal says the
  gap is closed rather than re-proposing a fixed cause.
- **No time window.** The ledger is cumulative and a window would let a
  long-running cause reset by waiting. An old class stays eligible until its
  rows are verified as prevented.

The request cites the rows it counted, so "why this capability" is answered with
row ids and never with a summary: `motivating_evidence` is
`{ repo_id, recurrence_key, work_types, postmortem_ids, first_seen_at, last_seen_at }`,
with at least the three ids that met the floor.

**Duplicates.** The request key is `(repo_id, recurrence_key)`. At most one open
request exists per key (`duplicate-request`), and after a decision a new request
needs a sighting count strictly greater than the count that decision recorded —
the decision stores the count it saw, so the comparison is a row read and not a
memory — so an archived capability is not re-proposed on every new failure of
the same class.

### 2. Only a manifest, never code, and only where the repository opted in

Five rules, each a refusal rather than a warning:

- **Manifest-only.** A capability is a bundle of declared text files — a
  prompt, a skill, a template, a rubric — never an executable module and never a
  file Fledge imports or runs. Fledge never executes user code (`AGENTS.md`, hard
  rule 2), so a capability that had to *run* could only run in the offline
  workspace, which is not a capability Fledge can ship.
- **Offline only, on a redacted dataset.** The bundle is evaluated in the
  offline evolution workspace (ADR 0003), never in the job execution path,
  never against a live database, and never with a user's GitHub token.
- **Per-repository opt-in.** A repository with `repos.evolution_consent = 0` is
  not exported, so it has no dataset and no archive entry (`no-consent`). The
  default is off; consent is the audited operator action ADR 0003 already
  defines.
- **No cross-repository mixing.** A v1 entry is `scope: repository` with exactly
  one `repo_id`; a dataset whose manifest names more than one repository is
  refused (`cross-repository-dataset`). Global-scope archiving is a follow-up
  with its own record, because it needs every contributing repository's consent;
  `#429`'s page (`docs/evolution.md`) states why v1 runs nothing across
  repositories.
- **Frozen paths are refused before evaluation, and re-checked at archive.**
  `frozenPathsNamed` normalises every path the bundle names and matches it
  against `FROZEN_PATHS` (`src/lib/evolution/artifacts.ts:49-57`); a hit refuses
  the capability with `frozen-path:<path>` before any evaluation runs. The check
  runs again at archive time because the frozen set is data and can change
  between the candidate and the archive; a capability that touches a frozen path
  is rejected, never down-weighted and never deferred.

### 3. The archive entry is one shape that serves the page and the audit

One archived capability is one row with these fields:

| field | what it is |
|---|---|
| capability id | `cap_<artifact_versions.id>` — immutable, the token the repository page links and `#431` quotes |
| motivating evidence | the `{ repo_id, recurrence_key, work_types, postmortem_ids, first_seen_at, last_seen_at }` object from rule 1 |
| shadow score | the held-out `evaluations.value` for the metric the bundle's contract names, read only beside its dataset id and sample count |
| elite it beat | the archive row it beat — `elite_id`, null only for the first archived row of its `(kind, scope, repo_id)` |
| dataset id | the verified dataset manifest id the score was measured on (`--verify` recomputes it), the join key `#431` reads |
| frozen-path check | the result of the archive-time match: `pass`, or `frozen-path:<path>` and no row |

The row's key — `kind`, `scope`, `repo_id`, which is what finds the elite —
comes from the `artifact_versions` row that `capability id` names, so it is not a
seventh field. The six above are pointers to rows and checks that already exist —
the postmortem rows, the evaluation row, the elite row, the dataset manifest and
the frozen-set check — not a second copy of their numbers, so an archived entry
cannot disagree with the ledger that produced it.

Archiving fails closed, and every refusal writes no archive row and is recorded
on the request: `below-floor`, `prevented`, `duplicate-request`, `no-consent`,
`cross-repository-dataset`, `not-manifest-only`, `frozen-path:<path>`,
`shadow-missing`, `not-above-elite`, `dataset-mismatch`.

### 4. Shadow evaluation is mandatory; the elite must be beaten on the same dataset

- **Shadow is the held-out evaluation the candidate already carries** — an
  `evaluations` row with metric, value, interval and sample count on a split the
  candidate was not selected on (ADR 0003's repository-disjoint split). A
  candidate with no held-out evaluation is `shadow-missing`; there is no
  "obvious" archive.
- **The elite is the archived row with the highest `shadow_score`** for the same
  `(kind, scope, repo_id)`. Archiving requires `shadow_score` **strictly
  greater** on the **same dataset id**. A tie is `not-above-elite`; a comparison
  across dataset ids is `dataset-mismatch`, and when a new dataset is cut the
  current elite is re-evaluated on it before a candidate is compared against it,
  so the comparison is never between two splits.
- **The stable pointer is not the elite.** `artifact_pointers` says what is
  live; the archive says what is best. Promotion still goes through ADR 0003's
  path — human approval, canary, rollback — and an archived row promotes nothing
  by itself.

### 5. What this record reads, and what reads it

This record reads `#430`'s selection record (the dataset id and verifier version
of a selection run; the archive copies them and never re-derives them), `#384`'s
postmortems (the rows the floor counts) and `#390`'s work types (the metadata a
request carries). `#430`'s ADR had not landed when this one was written; where
its field names differ, its record wins for the copied fields, and the six names
above stay the archive's names.

It is read by the repository page — the UI slice filed after this record, which
lists proposed, evaluated and archived capabilities together with the failure
evidence that motivated them — and by `#431`'s bias audit, which reads the
entry's `dataset_id` (the join key from a sampled audit to the evaluation the
archive accepted) and its `shadow_score`.

## Alternatives considered

1. **Failure-cluster driven (chosen).** The request comes from failure evidence
   the platform already records, shadow evaluation is mandatory, and a
   capability is archived only if it beats the current elite on the held-out
   set. It uses the postmortems and recurrences the product built for exactly
   this purpose, and it puts the threshold in rows instead of in a person's
   judgment.
2. **Manual proposals only.** Rejected: a human would write each request, which
   leaves the recorded failures unused and makes the threshold whoever is writing
   that day — the ambiguity this record exists to remove. A person who believes a
   one-off failure deserves work can still file an ordinary issue; that is not a
   capability request and does not need one.
3. **Auto-archive on shadow evidence, canary afterwards.** Rejected: it archives
   before an elite comparison exists and leans on the canary to be wrong safely.
   The canary is a rollout mechanism, not an evidence floor: a capability that
   never beat the current best would still reach a canary and could stay there
   because nothing better was compared against it.

## Out of v1

- No pipeline, request store, archive table, route, UI, metric or job kind: the
  implementation is a separate T3 card that Product files once this record
  merges.
- No global-scope archive and no cross-repository dataset.
- No promotion authority for the archive, and no change to `evolution_consent`,
  the candidate refusal path or the frozen set.

## Consequences

- **The threshold is decidable from rows Fledge writes today.** No new table is
  needed to decide eligibility: `postmortems` already carries the class and the
  repository, and the recurrence ledger already carries the count and the
  affected repositories. The pipeline is the only thing the next slice adds.
- **Three is a floor, not a target.** A cause seen twice never becomes a
  capability request, even when a human believes it should. That is deliberate —
  one failure is an incident and two may be coincidence — and the escape hatch
  is an ordinary issue, not a lowered floor.
- **Jobs are the unit, not attempts.** `postmortems.job_id` is unique and a
  retry continues the same job row (`job_attempts` records the dispatch chain),
  so five attempts on one job are one sighting. The floor counts failed jobs,
  which is what the platform records and what a "repeated failure" means here;
  counting dispatch attempts would let one bad job become a class by itself.
- **Per-repository scope means the first loop learns per repository.** A
  platform-wide capability needs the global-scope record named above; it cannot
  be assembled from an archive entry that mixes repositories.
- **The archive adds a row, not an evaluation.** It re-uses the held-out
  evaluation the candidate already carries for promotion, so archiving costs
  storage and no extra model call. A new dataset id is the exception: the current
  elite is re-scored on it once before anything is archived against it, which is
  cheaper than letting a stale number crown a candidate.
- **Residual risk: a classifier change splits a class.** `category` comes from
  `classifyFailure`, so a change there changes the key of future rows while old
  rows keep the key they were written with. A cluster spanning the change is two
  classes and is not regrouped. Accepted: re-deriving keys would rewrite the
  audit trail, which is the one thing a postmortem must not do.
