<p align="center">
  <picture>
    <img src="docs/images/fledge-wordmark.svg" alt="Fledge — 羽巢" width="720">
  </picture>
</p>

<p align="center">
  <b>Hosted repositories that grow themselves.</b><br>
  Connect a repo. A FlyBot agent writes a failing test, makes the smallest fix, and opens one PR you can review.
</p>

<p align="center">
  <a href="https://github.com/HugoXK/fledge/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/fledge/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/HugoXK/fledge/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HugoXK/fledge/actions/workflows/codeql.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/HugoXK/fledge/releases"><img alt="Release" src="https://img.shields.io/github/v/release/HugoXK/fledge?display_name=tag"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.9-339933?logo=node.js&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/license-Apache_2.0-green">
  <a href="https://github.com/HugoXK/fledge/pkgs/container/fledge"><img alt="GHCR" src="https://img.shields.io/badge/ghcr.io-hugoxk%2Ffledge-2496ED?logo=docker&logoColor=white"></a>
</p>

<p align="center">English | <a href="README.zh.md">中文</a> · <a href="https://docs.fledge.hugoxk.online/">Docs</a></p>

---

Fledge is a small, self-hosted platform for **reviewable repository growth**. A
user signs in with GitHub, connects one or more repositories with a fine-grained
token, and gives each repository a goal. Fledge hands the work to a FlyBot agent
through a signed bridge; the agent writes a failing test, makes the smallest
correct fix, opens one pull request, and reports back. Fledge never pushes to the
default branch, does not merge by default, and never runs a user repository itself.

> **Status:** `v0.7.1` is the latest release (2026-12-22). The hosted instance is
> <https://fledge.hugoxk.online/>; it is deployed separately from a release, and
> `GET /healthz` names the version it actually runs.
> A release is *planned* every Friday at 20:00 Asia/Shanghai (12:00 UTC, with a
> 13:00 UTC catch-up), and only when the release rule is met: at least 10 merged
> pull requests since the last published tag, 5 of them features, one
> `changelog.d/` fragment and a green `ci-ok` on `main`. The tag and the published
> image follow a person's merge of that pull request. The first release of a UTC
> week bumps the minor; a later release in the same week bumps the patch.
> Login is GitHub OAuth; the hosted instance has the token-login fallback
> disabled. Documentation is at <https://docs.fledge.hugoxk.online/>; the project
> homepage and guide are at <https://hugoxk.online/fledge/>.

## Table of contents

- [Why Fledge](#why-fledge)
- [Features](#features)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Documentation](#documentation)
- [Releases and docs](#releases-and-docs)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Quota](#quota)
- [Security](#security)
- [Deployment](#deployment)
- [API](#api)
- [Development](#development)
- [Workflow](#workflow)
- [Project layout](#project-layout)
- [Roadmap](#roadmap)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)
- [Acknowledgements](#acknowledgements)

## Why Fledge

Most “AI coding” tools optimize for a demo: a prompt, a diff, a video. Fledge
optimizes for the artifact a maintainer actually needs: **one focused pull
request, with a test, at a tip anyone can re-run**.

The name comes from a fledgling: a young bird that has grown its flight feathers
and leaves the nest because it is ready, not because it was pushed. A repository
in Fledge stays in your account, under your review, and gradually produces its
own improvements. See [docs/decisions/0001-name.md](docs/decisions/0001-name.md).

### What it is

- A **multi-repository** control plane for a FlyBot agent.
- A **per-user quota gateway** (1 CNY by default) with an own-model fallback.
- A **review-first** delivery loop: one PR per job, no auto-merge by default, full audit.

### What it is not

- Not a code runner: Fledge never clones or executes a user repository.
- Not a CI system: it uses the repository's own tests and CI.
- Not an unconditional auto-merge bot: a human (or the repository's own review gate) decides unless a maintainer explicitly enables auto-merge.
- Not a GitHub replacement: it is a thin, auditable layer on top of GitHub.

## Features

### Access and safety

- **GitHub OAuth login** with an application gate. A new user signs the
  disclaimer and the information-security commitment, submits the application
  and then sees a live queue position; submitting it sends the single-use
  approval email to `admin@hugoxk.online` (forwarded to the operator's inbox).
  Outgoing mail is sent from `fledge@hugoxk.online`; user confirmations go to
  the user's GitHub email.
- **Admin panel** for approve/reject, quota, user activity (last login, repos,
  jobs), audit and recent jobs. Admin-only; normal users never see it.
- **Workspace** at `/console`: an approved Fledge user gets a focused overview
  of connected repositories, active jobs and quota, with shortcuts to the full
  repository list, settings and docs. Cmd+K (Ctrl+K elsewhere) opens a command
  palette of the owner's common actions; global search covers jobs, and theme,
  density and language follow the account across devices. The shared Portal is
  linked in the footer; Fledge approval never grants access to other services.
- **Fork-aware onboarding**: enter the upstream repository; Fledge checks for a
  same-name fork, creates it when needed, keeps issues and PRs on the upstream,
  and pushes branches to the fork. If you own the upstream, no fork is created.
- **Self-selected repository roles**: when hosting a repository, choose
  `maintainer` or `developer` based on your GitHub permission. `admin`/`maintain`
  may choose either; every other permission can only choose `developer`.
  Maintainer unlocks review/maintenance actions and an opt-in auto-merge switch;
  developer runs iterate/plan jobs only. Roles are per repository and never
  assigned by a platform admin. Fledge verifies the PR state, check runs and
  review conclusions before it performs an auto-merge; the agent never merges.
- **Reviewer role** for repository maintainers (`admin`/`maintain`): a scheduled FlyBot
  reviewer scores every open upstream PR — including pull requests Fledge did not
  open — and posts a COMMENT review. Fledge verifies the PR before any
  maintainer-enabled auto-merge; the reviewer never merges.
- **Fine-grained GitHub tokens** or a **GitHub App installation**, validated for
  write access on add, encrypted with AES-256-GCM, and decrypted only inside the
  process for GitHub calls and job credentials; a token is never rendered back
  to a page.
- **Sessions and CSRF** on every browser form; approval links are single-use and
  expire in 7 days.
- **SSRF guard** for user model URLs; public endpoints must use HTTPS.
- **Redacted logs**: no request bodies, no tokens, no full emails.

### Repositories and jobs

- **One account, many repositories.** Each repo has its own goal, cadence
  (manual, every 15 minutes to every 30 days), enabled flag and last status.
  The interval is the minimum gap between runs; it does not cap the number of
  PRs or issues the repository can produce.
- **Job lifecycle**: `queued → running → succeeded | failed | cancelled | paused | quota_exhausted | superseded`.
- **Work items and gates**: triage-to-merge work items linked to issues, PRs and jobs; optional plan-first approval with allowed/forbidden paths; per-job pause/resume/cancel; target-branch preflight. An open work item changes what the next scheduled run continues; it never blocks a due repository.
- **Schedules**: a cron schedule per repository with a next-run preview, pause, resume and run-now, plus a daily run limit.
- **Talk to the team**: an audited conversation with the repository's Chief bot, plus an inbox where the agent's questions wait for your answer. Live team state (per-bot activity, tool calls, timeline) is on the repository page.
- **Project memory**: the agent proposes durable notes about the repository; you accept or reject each one, and only accepted memory is carried into later runs.
- **Issue and PR commands**: `status`, `plan`, `fix`, `approve`, `retry`, `pause`, `resume` and `cancel` from a comment, plus an `@fledge` mention trigger with its own governance rules.
- **Continuity across scheduled runs**: the next job receives a bounded carry-over block with the last three run digests and open work items. The scheduler prefers finishing or reviewing existing work, and classifies each run as `pr`, `issue`, `review`, `zero`, `meta` or `failed`; a meta inventory issue is not counted as product work.
- **Per-repository FlyBot**: each repository gets a separate container, a
  private bridge/model proxy and a team (Chief, Lead, Product, Test, Security,
  Reviewer, two Devs). With per-repository instances enabled — the documented
  setup — the shared operator FlyBot is never used for user jobs; Fledge only
  falls back to `FLYBOT_BRIDGE_URL` when no per-repository bridge is resolved.
- **FlyBot bridge**: Fledge sends a job descriptor; the agent fetches a scoped
  GitHub credential, uses a job-scoped model token, opens a PR and calls back
  with a signature.
- **Mock runner** for local demos and tests; no network required.
- **Timeout and stale-job handling**, one active job per repo, a global cap.

### Review, delivery and release

- **Review at the tip**: the required `review-gate` check reads the newest verdict at the exact head SHA. A T2/T3 change needs a PASS with a real `Ran:` command from a reviewer identity other than the tip author; a new commit voids the PASS.
- **Risk tiers from the diff**: T0/T1 merge on green `ci-ok`; T2/T3 need the tip PASS. The tier is computed from every changed path, never from a label.
- **Opt-in auto-merge**: only a maintainer can enable it. Fledge independently verifies the PR is open and mergeable, every required check is green, no review requests changes, the path guard and test evidence pass, and the newest iterate job succeeded. It also honours a rule change you have not acknowledged, instruction adherence, CODEOWNERS ownership, branch protection and an independent adversarial pass before it merges with the repository's configured method (squash by default).
- **Stage gates**: plan → confirm → apply. A confirmed plan is the one place Fledge writes into your repository, and every write is recorded.
- **CODEOWNERS review routing**: a `CODEOWNERS` match becomes a review packet and a persisted routing decision, and the recorded owner is load-bearing at merge time.
- **Budget scopes**: job, repository and principal budgets, each with an `alert`, `pause` or `cancel` action when a job goes over.
- **Mechanical releases**: the weekly workflow plans the next version, pushes one `release/v<version>` branch and opens one mechanical pull request — only when at least 10 pull requests merged since the last published tag, 5 of them are features, at least one `changelog.d/` fragment exists and `ci-ok` is green on `main`. The first release of a UTC week bumps the minor; later releases in that week bump the patch. After a person merges it, the tag job creates the annotated tag and dispatches the publish run; the release image carries an SBOM and a build-provenance attestation.
- **Duplicate-work preflight**: before an iterate job opens a branch, it checks the upstream open PRs and refuses work already covered by an open pull request.
- **Repository releases**: release readiness, tagging, draft-note analysis and a compare range for each connected repository, all from the repository page.

### Operations

- **Health and readiness**: `/healthz` answers `ok`, `service`, `version` and `time` publicly, and adds the commit and build time only for the metrics credential; `/readyz` reports the database, the per-repository instance counts and, when configured, the model router.
- **Metrics and traces**: Prometheus `/metrics` (bearer token, constant-time compare) and optional OTLP/HTTP traces cover HTTP requests, GitHub calls, job runs and stages, tool calls, bridge dispatches and model calls; retries and merges are counters, not spans. `npm run slo:report` prints `n/a` for a quiet window instead of a confident zero (it reads `dist/`, so build first).
- **Alerts and webhook delivery**: operational alerts are delivered in-app and to the optional webhook with cooldown dedupe; a failed GitHub webhook delivery is visible to a super admin and can be retried once.
- **Audit trail**: `audit_log` carries a SHA-256 hash chain that `npm run audit:verify` checks, and retention windows with a purge preview are on the admin retention card.
- **Backup and restore**: `npm run db:backup` takes an online SQLite backup; the restore drill refuses a copy with no application schema and runs in CI on every change.
- **Instance health and session reconciliation**: the health sweep probes DSH `state`, restarts an idle instance whose DSH died, recovers a failed instance when DSH answers again, and refreshes stored team session IDs before dispatch.
- **GitHub API budget**: a per-token request budget with `Retry-After` handling; webhooks are delivery-deduped.

### Model and quota

- **1 CNY initial platform quota** per user (`INITIAL_QUOTA_CNY`).
- OpenAI-compatible gateway at `/v1`; cost is read from
  `x-litellm-response-cost` (USD), or estimated from token usage.
- A hard **HTTP 402 `FLEDGE_QUOTA_EXHAUSTED`** with a settings link when the
  platform quota is gone, plus an in-app notification and at most one email per
  day.
- **Own model fallback**: any OpenAI-compatible Base URL / Key / Model; saving
  performs a 1-token test and bypasses the platform quota.
- A per-request `quota_ledger` and an admin-adjustable quota.

## How it works

```mermaid
flowchart LR
  U[User] -->|GitHub OAuth| F[Fledge]
  F -->|store token encrypted| DB[(SQLite)]
  F -->|validate repo| G[GitHub API]
  F -->|enqueue| J[Job queue]
  J -->|signed descriptor| B[FlyBot bridge]
  B --> A[FlyBot agent]
  A -->|GET credential| F
  A -->|POST callback| F
  A -->|open PR| G
  F -->|platform key / own model| M[Model gateway]
  M -->|OpenAI compatible| P[Provider / router]
  U -->|review| G
```

1. The user signs in and is approved by the administrator.
2. They add a repository with a fine-grained token and a goal.
3. A manual or scheduled job is created with a job-scoped `flg_` token.
4. The FlyBot agent gets the repo token from a scoped credential URL, uses the
   model through Fledge's gateway, and opens one PR.
5. The agent posts the branch and PR URL back with the job callback secret.
6. Fledge records the result, revokes the job token, meters the cost and notifies
   the user. A human reviews the PR.

## Architecture

```
Browser ──cookie session──► Fastify (src/app.ts)
                              ├─ SQLite (src/db.ts)          users, repos, jobs, quota, audit
                              ├─ GitHub API (src/repos/)     validate tokens, PRs
                              ├─ SMTP (src/email/)           operator SMTP
                              ├─ /v1 (src/gateway/)          per-user quota / own model
                              └─ jobs (src/jobs/) ──► FlyBot bridge ──► FlyBot agent
```

Detailed design: [docs/architecture.md](docs/architecture.md) · trust boundaries:
[docs/security.md](docs/security.md) · quota semantics: [docs/quota.md](docs/quota.md).

## Documentation

The user guide and reference live at
<https://docs.fledge.hugoxk.online/> (mirrored at
<https://hugoxk.online/fledge/docs/>). They are built from this repository's
`README.md`, `README.zh.md` and `docs/` by [HugoXK/fledge-docs](https://github.com/HugoXK/fledge-docs).

## Releases and docs

The release routine runs weekly: `.github/workflows/daily-release.yml` (named
"Weekly minor release") schedules **Friday 12:00 UTC** (20:00 Asia/Shanghai) plus
a 13:00 UTC catch-up, and an external trigger dispatches the same workflow at
12:00 UTC ([ADR 0030](docs/decisions/0030-weekly-release-cadence.md)). When the
release rule is met it plans the next version, pushes `release/v<version>` and
opens one mechanical pull request; it never merges. The first release of a UTC
week bumps the minor; every later release in the same week bumps the patch.
After a person merges the release PR, the tag job writes the annotated tag and
dispatches the publish run; the published image carries an SBOM and a
build-provenance attestation.

`README.md`, `README.zh.md` and `docs/` are the source for the documentation site.
A release that changes user-facing behaviour updates them in the same pull
request, and the docs site rebuilds from this repository instead of a pinned copy.

## Quick start

Requirements: **Node 22.9+** (the app uses `node:sqlite`) and npm.

```sh
git clone https://github.com/HugoXK/fledge.git
cd fledge
npm ci
cp .env.example .env

# Generate the two secrets:
node -e "console.log('SESSION_SECRET='+require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log('TOKEN_ENCRYPTION_KEY='+require('crypto').randomBytes(32).toString('base64'))"

npm run dev
# http://localhost:8080
```

For a local demo without GitHub OAuth, set `DEV_LOGIN_LOGIN=dev` in `.env` and
open <http://localhost:8080/auth/dev>. That route answers 404 when
`NODE_ENV=production` or `DEV_LOGIN_LOGIN` is empty, and the app refuses to start
in production if the variable is set. A deployed instance without an OAuth App
must set `ALLOW_TOKEN_LOGIN_ONLY=true` — production startup fails closed
otherwise — and can then use the landing page's **GitHub token login**; the token
is used only for `GET /user` to confirm identity and is never stored.

### Docker

```sh
cp .env.example .env
# fill the secrets, the OAuth app (or ALLOW_TOKEN_LOGIN_ONLY=true),
# METRICS_TOKEN, SMTP and the model settings
docker compose up -d --build
```

The compose file runs with `NODE_ENV=production`, so the production startup gate
below applies.

The image is also published on a tag as
`ghcr.io/hugoxk/fledge:<version>`.

### GitHub OAuth app

Create an OAuth app at <https://github.com/settings/developers>:

- Homepage: `https://fledge.example.com` (or `http://localhost:8080`)
- Callback: `https://fledge.example.com/auth/github/callback`

Default scope: `read:user user:email`. Users still supply a per-repository
fine-grained token when they add a repo; the OAuth login never needs repo access.

### FlyBot bridge

`RUNNER_MODE=mock` (default) simulates a job without touching a repository. For
real iteration, run the bridge on the FlyBot host:

```sh
BRIDGE_TOKEN="$(openssl rand -base64 32)" \
FLYBOT_CHAT_SESSION_ID=session-... \
node bridge/flybot-bridge.mjs
```

Then set `RUNNER_MODE=flybot`, `FLYBOT_BRIDGE_URL` and `FLYBOT_BRIDGE_TOKEN` in
Fledge. See [bridge/README.md](bridge/README.md).

## Configuration

All settings are environment variables. [.env.example](.env.example) documents the
common ones with comments; [docs/deploy.md](docs/deploy.md) and `src/config.ts`
carry the rest.

| Variable | Default | Meaning |
|---|---|---|
| `BASE_URL` | `http://localhost:8080` | Public origin for OAuth, cookies and email links |
| `SESSION_SECRET` | — | Recent random secret; signs CSRF and session values |
| `TOKEN_ENCRYPTION_KEY` | — | 32-byte base64 key for AES-256-GCM |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | — | OAuth App |
| `ALLOW_TOKEN_LOGIN_ONLY` | `false` | Accept the GitHub token login when no OAuth App is configured |
| `ADMIN_GITHUB_LOGIN` | empty | Auto-approved bootstrap super admin; set your own GitHub login |
| `DEV_LOGIN_LOGIN` | empty | Local demo login; must be empty in production |
| `MAIL_TRANSPORT` | `console` | `console` writes `.eml` files; `smtp` sends |
| `MAIL_FROM` / `ADMIN_EMAIL` | `fledge@hugoxk.online` / `admin@hugoxk.online` in `.env.example` (code default `no-reply@example.com` / `admin@example.com`) | Service sender and admin recipient (role aliases) |
| `INITIAL_QUOTA_CNY` | `1` | Initial platform budget per user |
| `USD_CNY_RATE` | `7.2` | Conversion for display and enforcement |
| `RUNNER_MODE` | `mock` | `mock` or `flybot` |
| `FLYBOT_INSTANCE_IMAGE` | empty | Pinned FlyBot image for per-repository containers; empty disables them |
| `FLYBOT_BRIDGE_URL` / `FLYBOT_BRIDGE_TOKEN` | empty | Shared bridge, used only when no per-repository image is configured |
| `GITHUB_REQUESTS_PER_MINUTE` | `120` | Per-token GitHub API budget |
| `METRICS_TOKEN` | — | Bearer token for `/metrics`; a production start refuses an empty value |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty | Optional OTLP/HTTP trace export |
| `NOTIFY_WEBHOOK_URL` | empty | Optional alert webhook; must be an absolute `https:` URL |
| `DATA_DIR` / `DB_PATH` | `./data` / `./data/fledge.db` | Data root and SQLite file |
| `ALLOW_PRIVATE_MODEL_URLS` | `false` | Allow loopback model URLs in development |

Production startup fails closed in `buildApp()` when the session/encryption keys,
the OAuth app (or `ALLOW_TOKEN_LOGIN_ONLY=true`) or `METRICS_TOKEN` are missing,
when `MAIL_TRANSPORT=smtp` without `SMTP_PASS`, when `RUNNER_MODE=flybot` without
`PLATFORM_LLM_KEY`, when `DEV_LOGIN_LOGIN` is set, or when `NOTIFY_WEBHOOK_URL` /
`PRODUCT_LOOP_WEBHOOK_URL` is not an absolute `https:` URL.

## Quota

- New users start with **1 CNY**.
- The gateway records the real cost from `x-litellm-response-cost` (USD) or
  estimates it from token usage.
- Remaining = `max(0, quota_cny - quota_used_usd * USD_CNY_RATE)`; an account
  marked unlimited reports its full `quota_cny`.
- At zero: HTTP 402, `code: FLEDGE_QUOTA_EXHAUSTED`, a settings link, an in-app
  notice, and at most one email per day.
- If the user configured their own model, the gateway proxies to it and does not
  touch the platform quota.

The full rules, edge cases and the 402 body are in [docs/quota.md](docs/quota.md).

## Security

- AES-256-GCM at rest for GitHub tokens and user model keys.
- HttpOnly/SameSite sessions; CSRF on every form; single-use approval links.
- SSRF checks on user model URLs; public endpoints must use HTTPS.
- `flg_` tokens are hashed, scoped and revocable; job tokens are revoked when the
  job finishes or times out.
- Logs are redacted; request bodies are never logged.
- Security headers: nosniff, referrer policy and frame deny on every response;
  CSP on every response that is not `/v1` or `/api/`; HSTS when `BASE_URL` is
  `https:`.
- No admin merge, no bypass of a required check, and no auto-merge of user PRs unless a maintainer explicitly enables it.

Report a vulnerability privately: see [SECURITY.md](SECURITY.md). The full model
is in [docs/security.md](docs/security.md).

## Deployment

- [docs/deploy.md](docs/deploy.md) — OAuth, SMTP, nginx, systemd, Docker, backup.
- [deploy/](deploy/) — systemd unit and nginx sample.
- `npm run db:backup` — online SQLite backup (safe while serving).
- The service is single-writer SQLite; run one instance per database.
- The FlyBot bridge listens on loopback and should never be public.

## API

- Browser routes and the job credential/callback endpoints:
  [docs/api.md](docs/api.md).
- A token-authenticated API v1 (`GET /api/v1/jobs`) with a published OpenAPI
  3.1 contract at `GET /api/v1/openapi.json`; `GET /api/auth/me` is the
  session-authenticated identity route and is not part of the token API.
- Model gateway: OpenAI-compatible at `${BASE_URL}/v1`; authenticate with a
  `flg_` token. Example:

```sh
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer flg_…" \
  -H "Content-Type: application/json" \
  -d '{"model":"your-model","messages":[{"role":"user","content":"hi"}],"max_tokens":64}'
```

## Development

```sh
npm run check        # lint + typecheck + tests + build
npm test             # the full node:test suite (500+ files, ~5,000 tests, fake GitHub/model/SMTP)
npm run dev          # watch mode
npm run db:backup
```

The tests use an in-memory SQLite database and local fake servers; no network is
required (the PostgreSQL contract suite is separate — `npm run test:postgres`
needs a real server). CI runs lint, typecheck, the suite and the build as
separate jobs — the suite on Node 24 and again instrumented on Node 22 — and it
builds, scans and smoke-runs the Docker image, audits dependencies, checks
changelog fragments and computes the risk tier. The required checks are
**`ci-ok`** (published from the default branch by `ci-ok-publish.yml`; the
in-run aggregate is `ci-ok-head`), **`review-gate`** and **`pr-lint`**.

### Project layout

| Path | What it is |
|---|---|
| `src/app.ts`, `src/index.ts`, `src/worker.ts` | Fastify app, routes, bootstrap, job-worker entrypoint |
| `src/config.ts` | Environment loading and the production startup gate |
| `src/db.ts`, `src/db/`, `src/store.ts` | `Store` and schema; dialect port, SQLite/PostgreSQL adapters, users facade, scheduler lease |
| `src/auth/`, `src/users/` | OAuth, sessions, approvals, trials |
| `src/repos/` | GitHub API client behind the `SourceProvider` port, token validation |
| `src/jobs/` | Job queue, dispatch, leases, callbacks, mock/FlyBot runners |
| `src/flybot/`, `src/gates/`, `src/releases/` | Per-repository workspaces, gate plans, release flows |
| `src/gateway/` | Model gateway, quota, SSRF guard, model fallback |
| `src/schedules/`, `src/strategy/`, `src/notifications/`, `src/management/` | Scheduling core, strategy bundles, notification outbox, management receipts |
| `src/identity/`, `src/metrics/`, `src/actions/`, `src/feedback/` | Capabilities and service actors, cost and product metrics, evidence intake, triage |
| `src/lib/` | Shared helpers: secrets, audit chain, health, policy, redaction, evolution |
| `src/routes/`, `src/api/` | Typed route registry and the OpenAPI 3.1 contract |
| `src/email/` | Console/SMTP mailer, templates |
| `src/views/`, `public/` | Server-rendered UI and assets |
| `src/i18n.ts`, `src/rules.ts`, `src/version.ts` | Translator, repository rules and skills, version |
| `bridge/` | Bridge for the FlyBot host |
| `test/` | Unit and integration tests |
| `deploy/` | systemd and nginx samples |
| `docs/` | Architecture, API, deploy, quota, security, workflow, roadmap, decisions |

## Workflow

Fledge is developed with the pipeline it describes:

```
issue → claim → worktree → red test → fix → gates → PR
      → review at the tip → risk tier → merge queue → release
```

- [AGENTS.md](AGENTS.md) — the binding pipeline, tiers, labels and hard rules.
- [LESSONS.md](LESSONS.md) — dated lessons; promote after 3 days.
- [docs/code-standards.md](docs/code-standards.md) — Verifier honesty, review
  format, merge rules.
- [docs/autonomous-dev.md](docs/autonomous-dev.md) — maintenance, claims, release.
- [docs/evolution.md](docs/evolution.md) — the evolution-run contract: dataset
  ownership, egress, resume semantics, failure modes.

The tier is computed from the diff (`node scripts/risk-gate.mjs --base
origin/main`), never from a label. T0/T1 merge on green `ci-ok`; T2/T3 need a
PASS at the same tip, with a real `Ran:` command.

## Roadmap

| Version | Focus |
|---|---|
| `v0.1`–`v0.3` | Login and approval, multi-repo onboarding, quota gateway, per-repo FlyBot teams, roles, work items, plan-first, tip review, release automation |
| `v0.4` | Durable attempts and lease fencing, decision pauses, strategy bundles, schedule occurrences with pause/resume/run-now, notification outbox, `GET /api/v1/jobs`, rules/skills, layered budgets, flight-deck console (the `0.4.x` series, `v0.4.0`–`v0.4.5`) |
| `v0.5.0` | Owner-authorized release of the accumulated `0.4.1`–`0.4.5` work and the roadmap (2026-11-23) |
| `v0.5.x` | Foundation renewal: the four monoliths split behind seams, architecture gates, a dialect port, lease/query/maintenance visibility, an audit hash chain, a release fault matrix (#1224–#1236), the OpenAPI 3.1 contract (#1243) and an axe a11y gate in the visual matrix (#1240) |
| `v0.6` | Owner loop and openness: cross-device preferences, a worker entrypoint with a per-database scheduler lease, an audit tail anchor, release verification that needs no secret. Still open: the `AgentRunner` port (#1242) and the i18n gate (#1239 — a script that is not wired into CI) |
| `v0.7` | Command palette (#1237), the `SourceProvider` port (#1241), job replay, policy documents that carry the stage gate, merge method and budgets, a policy check that runs no job, and the users/identity facade (#1224) |
| `v1.0` | A Postgres store and a worker pool (#387 — the adapter, schema and migration runner exist, and the store still refuses `DATABASE_URL`), a second source provider and runtime, a second T3 identity, merge queue and signing, audit retention, external review |

Full list, workstreams, exit criteria and open questions: [docs/roadmap.md](docs/roadmap.md).

## FAQ

**Does Fledge push to my default branch?**
No. A job creates a branch and one pull request. Fledge never pushes `main` and
does not merge by default; only a maintainer can opt in to auto-merge.

**Where is my GitHub token stored?**
Encrypted with AES-256-GCM using `TOKEN_ENCRYPTION_KEY`; it is decrypted only
inside the process — for GitHub calls, repository-token resolution and workspace
bridge tokens — and is never rendered back.

**What happens when the 1 CNY quota is gone?**
The gateway returns HTTP 402 and the UI asks you to add your own model API. Jobs
stop using the platform key; they continue on your key once configured.

**Is the platform itself open source?**
Yes, Apache-2.0. The hosted instance at `fledge.hugoxk.online` is the same code
with the operator's OAuth app and bridge.

**Can I self-host it?**
Yes. Docker or `npm start`, a GitHub OAuth app (or `ALLOW_TOKEN_LOGIN_ONLY=true`),
SMTP, `METRICS_TOKEN`, and an optional FlyBot bridge — one instance per SQLite
file. See [docs/deploy.md](docs/deploy.md).

**Does it support GitLab?**
Not yet: GitHub is the only source provider. The client sits behind the
`SourceProvider` port (`src/repos/source.ts`), and a second provider is a
roadmap item.

**Why `node:sqlite`?**
It removes a native build dependency for a small self-hosted service. The driver
sits behind one dialect port (`src/db/dialect.ts`) with a SQLite adapter and a
PostgreSQL sibling, and `db/postgres/` already carries the schema and its
migrations, so the move is a store swap rather than a rewrite — though
`src/db.ts`, which holds the `Store` and the schema, is still large and
size-gated.

## Contributing

Contributions are welcome when they follow [CONTRIBUTING.md](CONTRIBUTING.md),
[AGENTS.md](AGENTS.md) and [docs/code-standards.md](docs/code-standards.md).

- One issue, one branch, one PR. If an issue already has a PR, push there.
- Add a failing test first; list what you ran and did not run.
- Never commit secrets. Never open a public issue with exploit detail.
- User-facing UI text is bilingual Chinese/English; keep both translations and the two READMEs in step.

## License

[Apache-2.0](LICENSE). By contributing you agree that your contribution is
licensed under the same terms (section 5 of the licence).

## Built with

[Fastify](https://fastify.dev/), SQLite, the GitHub API, and
[FlyBot](https://github.com/ThinkFlowLab/FlyBot) as the agent runtime.

---

<p align="center"><sub>Fledge / 羽巢 · hosted repositories that grow themselves · <a href="https://hugoxk.online/fledge/">hugoxk.online/fledge</a></sub></p>
