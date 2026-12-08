# 0033 — the PostgreSQL schema is a file, it is applied by a command, and the process refuses rather than migrates

Status: **accepted** — written for [`#1388`](https://github.com/HugoXK/fledge/issues/1388) slice b1; the
card's issue review passed at body `a7e7e1c7c1bb`
Date: 2026-11-30
Decision owner: Fledge Platform Lead (sign-off); written by Fledge Platform Dev-3
Settles: slice b1 of [`#1388`](https://github.com/HugoXK/fledge/issues/1388), inside [`#387`](https://github.com/HugoXK/fledge/issues/387)
Pin: `c0f63ac40a45a50288a86ad434c53436e2e2b0fd` — every `file:line` resolves at it, plus the new files this decision adds.

## Context

[0032](0032-storage-seam-and-adapter-boundary.md) declared the seam and moved one
decision onto it. It deliberately left the second implementation out, and stated
the invariant that makes it hard: "SQLite is single-writer" (`AGENTS.md`,
`docs/deploy.md`). A PostgreSQL adapter needs two things that did not exist: a
schema that is the *same* schema rather than a second opinion, and one command
that moves it, on one host, at a known time.

Two temptations were rejected before this decision was written.

1. **Migrate at startup.** `src/db.ts` already runs the whole SQLite schema
   (`SCHEMA`, `src/db.ts:1339`) with `CREATE TABLE IF NOT EXISTS` on every cold
   start, so "do it in the adapter" looks free. It is not: startup migrations make a rollback a data decision, let
   two instances race the same DDL, and turn a typo in a migration into a boot
   loop on a host an operator may not be watching. The single-writer invariant
   that 0032 preserved is exactly what startup DDL erodes.
2. **Reverse-engineer the DDL from `src/db.ts`.** The SQLite schema is one
   template literal of `CREATE TABLE` statements (`src/db.ts:1339`). Deriving the Postgres DDL
   at runtime would make the live schema a function of the running binary, so a
   downgrade would silently describe a newer database and the next write would
   fail on a column the old process cannot fill.

## Decision

1. **The schema is a checked-in file, and its order is its version.**
   `db/postgres/0001-jobs-and-events.sql` is the first one. A file is named
   `NNNN-name.sql` with a four-digit version, and `loadMigrations()`
   (`src/lib/pgMigrations.ts:85`) refuses a directory whose versions are not a
   `1..n` run: a gap is a migration someone forgot to commit, and a duplicate is
   two files claiming one version. Refusing loudly at load time is cheaper than
   discovering it on a database.
2. **Only a command applies migrations.** `npm run db:migrate -- --apply`
   (`scripts/db-migrate.ts:1`) is the only path that executes a migration file.
   `--status` is the default and writes nothing. The exit codes are the contract
   an operator script reads: `0` current, `3` pending or too new, `2` usage, `1`
   the database refused. Nothing in the process applies a migration, on any
   event, with any flag.
3. **Strictness at boot is a refusal, not a repair.** When `DATABASE_URL` is set
   (`src/config.ts:688`), `src/index.ts:14` checks the schema version before the
   app is built and exits `1` with the fix in the message
   (`src/lib/pgMigrations.ts:59` for a pending migration,
   `src/lib/pgMigrations.ts:73` for a database newer than the build). It touches
   no table. In this slice it then refuses anyway
   (`src/lib/pgGuard.ts:12`), because the adapter is slice b2: a process that
   accepted `DATABASE_URL` and quietly served SQLite would be a lie an operator
   only discovers from the data.
4. **Migrations are replayable, not transactional.** `applyMigrations()`
   (`src/lib/pgMigrations.ts:145`) runs each file and then records its version in
   `fledge_migrations` with `INSERT … ON CONFLICT (version) DO NOTHING`. A pool
   is not a connection, so a single transaction spanning the file and its version
   row is not available without pinning a client; the two can therefore diverge
   on a crash. The answer is `IF NOT EXISTS` on every statement in the file,
   measured: deleting the version row and re-running `--apply` converges instead
   of failing on an existing table.
5. **The first schema carries no parent tables and no foreign keys to them.**
   `jobs` and `events` reference `users`, `repos` and `principals` by value in
   SQLite. Half a parent schema here would be a second truth for those rows, and
   a foreign key to a table this slice does not own would pin the DDL to an order
   the conformance suite in b2 has to choose. The columns, the nullability and
   the `jobs_one_active_per_repo` partial unique index
   (`db/postgres/0001-jobs-and-events.sql:107`) are carried; the constraints wait
   for the slice that owns both sides.
6. **One CI job boots a real server, unconditionally.** `postgres-migrations`
   in `ci.yml:582` runs on a `postgres:16` service container, applies the schema,
   applies it again, and asserts the status. It is in `REQUIRED_JOBS`
   (`scripts/ci-ok.mjs:52`) and carries no job-level `if:`, because the flag it
   would have read cannot exist: that flag has to be published from the
   `changes` job's `outputs:`, `changes` is itself required, and
   `scripts/lib/gate-compare.mjs` refuses a required job whose keys differ from
   the base tree — measured on the pull request that added this job, where
   `ci-ok` answered `1 required job(s) did not pass` and named the added output
   as the difference. One throwaway container per pull request is cheaper than a
   gate that cannot pass, and it is `mock-check`'s decision: a gate a classifier
   can switch off is a gate a bad classifier can switch off.

## Consequences

- The default deployment is unchanged: no `DATABASE_URL`, no change to
  `docker-compose.yml`'s `fledge` service, SQLite still the only writer, and
  `docker compose up` still starts one container. The Postgres service added
  there sits behind `profiles: ["postgres"]`, and its superuser password has an
  empty default rather than a shipped one: the image refuses to initialize
  without a password, and compose interpolates the file before it applies a
  profile, so a `:?` here would have broken the default `docker compose up` for a
  service it was never going to start (measured; `test/composePostgresProfile`).
- A schema change is a reviewable diff in one file with a version in its name,
  and the CI job that has to be reconstructed is a service container instead of a
  mock. A statement Postgres rejects, or an index a replay cannot create twice,
  fails on the pull request rather than on an operator's database.
- The migration table is part of the contract: a database whose `fledge_migrations`
  is missing reads as "nothing applied", which is why every statement is
  idempotent. A future migration that cannot be made idempotent has to say so in
  its own ADR instead of assuming the crash case away.
- Slice b2 owns the adapter and the conformance suite. Until it lands, `npm run
  db:migrate -- --status` is the only supported way to point anything at a
  Postgres server, and that server is not a Fledge deployment.
- `DATABASE_URL` is the only new configuration value; it is documented in
  `.env.example`, `docs/deploy.md` and this file, and it is not a secret by
  itself — the credential inside it is.

## The adapter's placeholder translation (#1648)

`src/db/postgres.ts` is the async sibling of the dialect port: `SqlDialect` is
synchronous and `pg` has no synchronous API, so the adapter keeps the operation
names and result shapes without `implements SqlDialect`, and the contract suite
holds it to the same CRUD, transaction and constraint cases. `?` placeholders are
translated once, in the adapter, by a scanner that skips `'…'`, `"…"`, `--`,
`/*…*/` and `$tag$…$tag$` bodies — a `?` inside a LIKE pattern or a JSON document
is not a parameter. `insertOrReplace()` is an `INSERT` prefix that the adapter
completes with `ON CONFLICT (<primary key>) DO UPDATE`, the conflict target being
read from `information_schema` rather than parsed out of the statement; a table
with no primary key, and a statement that already carries `ON CONFLICT`, are
refused by name instead of becoming SQL the server rejects. The adapter is not
wired into startup: `guardPostgresStartup` still refuses, and starting the
platform on Postgres remains the next slice.
