# Evolution runs: the contract before the job exists

Fledge does not run an evolution job today. AgentDescent's `LoopKernel`,
`RSIPlatform` and `PlatformCampaign` already provide a durable loop with
at-least-once step/apply, a stop policy, a compute policy and a run database;
`#106` was a one-off shadow experiment on top of them. This page states the
contract any Fledge adapter must satisfy before it is written, so an
implementation cannot settle the open questions by accident.

It deliberately ships no code path: no `evolution` job kind, no adapter, no run
store and no route.

## Dataset ownership

The dataset belongs to the person whose repository and work it came from. Fledge
is the custodian, not the owner: it may store the dataset the exporter produced
under that person's `evolution_consent`, and it may use it for the run that
consent named, and for nothing else.

- A dataset is identified by its manifest (`ds_` id and `contentHash`), and every
  run records the dataset id it read. A run that cannot name its dataset is not
  a run Fledge can report.
- Deleting a repository or withdrawing consent removes that repository's rows
  from future exports. It does not retroactively rewrite a run's manifest: the
  run's record says which dataset it read, and the dataset says which rows it
  had.
- The owner of a dataset is the person, not the team: a team member's run never
  reads another member's dataset without that member's consent.

## What may leave a repository

Only redacted data leaves, and never a credential.

- A row may carry prompts, diffs, review text, test output and model labels —
  after redaction of secrets, tokens, email addresses, cookies and clone URLs
  with credentials.
- A GitHub token, an App installation token, an SMTP credential, a session
  cookie or an API key never leaves a repository, in any field, in any export,
  in any bridge message. A candidate that needs a credential to be evaluated is
  refused, not sent with one.
- Redaction happens on the way out, not on the way in: the exporter is the last
  point that still has the raw row, so it is the point that redacts.

## No cross-repository execution in v1

An evolution run evaluates candidates for one repository at a time. It never
executes code from repository A against repository B's verifier, and it never
mixes two repositories' rows in one candidate's evaluation. There is **no
cross-repository execution in v1** — that sentence is the decision, not a
description of a temporary limitation.

The reasons are trust and provenance: a cross-repository run would let one
repository's test suite score another repository's candidate, and Fledge cannot
yet say which consent covers that, which gating applies, or which owner answers
for the result. The quarantine (`evolution.candidate.refused`) is per repository
for the same reason.

## Resume and at-least-once semantics

An adapter must satisfy these before it exists, because the loop's failure mode
is a duplicated step, not a lost one:

1. **A step is idempotent under replay.** Each step carries a stable step id; a
   re-delivered step applies once. The adapter records the applied step id
   before it answers.
2. **Apply happens once per step.** A crash after a step is applied but before
   the answer is recorded replays the step; the adapter must return the recorded
   result instead of applying it again.
3. **A run resumes from its database, not from memory.** Restarting Fledge
   resumes the run at the last recorded step; it never restarts the run from
   step 0 and never re-scores a candidate that already scored.
4. **A stop is durable.** A stop policy that fired stays fired across a restart;
   a resumed run does not quietly continue past its budget or its stop.
5. **A missing adapter fails closed.** A run whose adapter is not installed or
   not configured is refused before it starts, with the refusal recorded; it
   never executes a degraded in-process substitute.

## Failure modes

- **Missing adapter** — fails closed: the run is refused and recorded, no
  candidate is evaluated and no promotion is suggested.
- **Verifier unavailable** — the step is retried, and a run that exceeds its
  compute budget stops with its reason recorded; it does not fall back to a
  cheaper verifier silently.
- **Dataset gone** — the run stops and names the missing dataset id; it does not
  substitute another repository's rows.
- **Consent withdrawn mid-run** — the run stops before the next step and the
  partial result is labelled as incomplete.

## The open question for the owner

May an evolution job ever run across repositories, and if so under which dataset
ownership and consent? This page says v1 does not; it does not decide whether a
later version should. That is the owner's decision, and until it is answered
every adapter is written for one repository.
