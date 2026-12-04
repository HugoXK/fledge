# 0032 — the storage seam is per unit, and the boundary is stated before a second implementation exists

Status: **accepted** — the card's issue review passed at body `3301b9c16a96`, and the shape was narrowed to per-unit interfaces with Fledge Lead's resolution on [`#1387`](https://github.com/HugoXK/fledge/issues/1387) (comment `7267080598`)
Date: 2026-11-30
Decision owner: Fledge Platform Lead (sign-off); written by Fledge Platform Dev-1
Settles: [`#1387`](https://github.com/HugoXK/fledge/issues/1387), slice a of [`#387`](https://github.com/HugoXK/fledge/issues/387)
Pin: `ba112c5c0c48563a335b4c07a249abee9f53336a` — every `file:line` resolves at it.

## Context

Every caller touches the concrete SQLite class: `src/db.ts:2789` declares `Store`
with more than a hundred methods, and at the pin `src/jobs/service.ts` alone
makes **113** distinct `store.<method>` names, `src/app.ts` **233**. A literal
Store-wide interface is therefore larger than the change that needs it, and the
card's own 400-line bound cannot hold it.

The counts are of distinct `store.<method>` names, deduplicated within each file,
with module paths such as `../store.js` excluded — counted that way the
dispatcher unit reads two methods, not three. The unit this card moves is
smaller than either file: `tickOnce()` touches **27** store methods directly in
its 317 lines, and the dispatcher's claim decision touches two (`countRunningJobs`,
`claimQueuedJob`). That is why the seam starts at the dispatcher rather than at the
class: the interface a test has to implement is two methods, not a hundred.

The invariant that makes a second store hard is stated twice today: "The service
is a single Node process behind nginx; SQLite is single-writer" (`AGENTS.md`) and
"Use a process supervisor … and a single instance: SQLite is …" (`docs/deploy.md`).

## Decision

1. **The seam is per unit, not per class.** `src/store.ts` declares the interfaces
   a unit actually reads — `SettingsStore`, `EventsStore`, `QueueStore` — with the
   methods that unit calls and no more. The first unit to take one is the queue
   dispatcher (`src/jobs/dispatch.ts`, `claimNextQueued`), because it is small,
   load-bearing, and testable with a fake store that imports no SQLite driver.
   `Store` satisfies the interfaces **structurally**; no caller is rewritten for
   the seam's sake.
2. **Slice b follows.** `src/app.ts` and `src/views/` keep typing against `Store`.
   This ADR does not claim a finished boundary: the per-unit seam is the shape,
   and the remaining callers move to it in a later card. A reader who sees
   `Store` in `src/app.ts` after this decision is seeing the deliberate remainder,
   not an oversight.
3. **Slice b, not this card, owns the rest of the boundary.** The single-writer
   invariant becomes "one writer per store — SQLite stays single-writer, Postgres
   may have several", the scheduler is elected by a leader lease rather than by
   being the only process, and transactions stay inside the interface. None of
   that is implemented here: this card moves types and extracts one decision.
4. **The cluster-wide job limit is not implemented by a startup migration.** It is
   a `settings` row seeded from the environment value, and deciding on it belongs
   to the multi-instance slice [`#1390`](https://github.com/HugoXK/fledge/issues/1390).
   This card does not move that value, read it through the seam, or migrate a
   database at startup: nothing here can change how many jobs run.

## Consequences

- A fake store can drive the dispatcher and the settings read in a test that does
  not import `node:sqlite`; the import boundary is asserted in
  `test/storeSeam.test.ts` against the measured set of driver modules
  (`src/db.ts`, `src/db/sqlite.ts`, `src/lib/dbHealth.ts`,
  `src/lib/evolution/export.ts`, `src/lib/prevRelease.ts`), so a new importer has
  to be argued for rather than slip in.
- The seam can be extended one unit at a time without a flag day, which is the
  only shape that fits the line budget and keeps behaviour identical.
- SQLite remains the only implementation and the default. No migration runs on
  startup against an existing database, and no second implementation exists.

## The declaration-only module and the changed-lines gate

`src/store.ts` declares interfaces and nothing else. TypeScript erases them, so a
value import of the module loads it but executes no statement, and the coverage
report prints no row for it — measured: a probe test that does
`import * as seam from './src/store.js'` and asserts `Object.keys(seam)` is empty
prints only `all files` in its report. The changed-lines gate fails closed on a
missing row (`scripts/lib/coverage-diff.mjs:317-323`), and ADR
[0029](0029-coverage-measurement-semantics.md) exempts a `name: Type` member but
not a method signature (`getSetting(key: string): string | undefined` is a
declaration member with parameters, so the line-shape rule measures it), so every
measured line in this file is a violation no test can clear.

The pull request carries one `No-test:` line naming those lines and the same
reason. Widening the classifier to exempt a method signature inside an interface
block is the gate's own change, not this card's, and it is reported rather than
done here: ADR 0029 made the classifier line-level by decision, so extending it is
a new record with its own evidence.

## Alternatives considered

- **One Store-wide interface**: refused — larger than the change, and it fires the
  card's own split rule on day one.
- **A `Store` class split into domain classes first**: refused for this slice —
  that is a behaviour-adjacent refactor across 347 call sites, not a type move.
- **Wait for Postgres to justify the seam**: refused — the boundary is cheapest to
  state while nothing depends on it.
