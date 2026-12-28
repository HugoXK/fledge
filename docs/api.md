# API

All browser routes are HTML. Machine routes are JSON. Errors use:

```json
{ "error": { "type": "quota_exhausted", "code": "FLEDGE_QUOTA_EXHAUSTED", "message": "..." } }
```

## Browser routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/` | public | Landing or redirect to dashboard |
| GET | `/auth/github` | public | Start OAuth |
| GET | `/auth/github/callback` | public | OAuth callback |
| GET | `/auth/github/app/install` | approved | Redirect to the GitHub App installation page |
| GET | `/auth/github/app/installed` | approved | Bind an installation to the current user (falls back to a matching unbound installation) |
| GET | `/auth/github/app/callback` | approved | Alias for the installed callback |
| GET | `/auth/github/reauthorize` | approved | Re-authorize with repo scope for user-attributed App writes |
| GET | `/repos/new` | approved | GitHub App installations and repository picker |
| POST | `/repos/app` | approved + CSRF | Connect repositories through an installation |
| POST | `/api/github/webhook` | GitHub signature + delivery id | GitHub App webhook ingestion, replay dedupe and CI/review/auto-merge follow-up |
| POST | `/auth/token` | public, rate-limited | Sign in with a GitHub token when OAuth is not configured |
| POST | `/auth/logout` | session + CSRF | Sign out |
| GET | `/apply` | session | Disclaimer and information-security signature |
| POST | `/apply` | session + CSRF | Submit the signed application once |
| GET | `/apply/status` | session | Live queue position and status |
| GET | `/api/application` | session | JSON status/queue for the status page |
| GET | `/dashboard` | approved + session | Repos, quota, jobs, personal delivery metrics (`?window=7 or 30`) |
| GET | `/console` | approved + session | Workspace overview (repos, jobs, quota) |
| POST | `/repos` | approved + CSRF, expensive rate limit | Add an upstream repository; Fledge checks or creates the user's fork |
| GET | `/repos/:id` | owner | Repo detail, including the selected role, delivery board and allowed roles (`?workState=...` filters the work-item list) |
| GET | `/repos/:id/ci-gate` | owner | Read-only CI gate report: the workflows that trigger on `pull_request`, the test command they run, the default branch's required checks, and merged pull requests in the last 14 days that landed without a successful check. Names the file or branch it read; writes nothing to the repository |
| GET | `/repos/:id/gate` | owner | Gate page: stored sessions, the plan each one hashed, and the create form for a confirmed plan |
| POST | `/repos/:id/gate/sessions` | maintainer + CSRF | Store a proposed gate plan; refuses a stale `baseSha` and writes nothing to the repository |
| GET | `/repos/:id/gate/sessions/:sessionId` | owner | The stored plan, hash, status, branch, PR URL and `errorCode` |
| POST | `/repos/:id/gate/sessions/:sessionId/confirm` | maintainer + CSRF | Record the human decision (`confirmed`) after recomputing the plan hash |
| POST | `/repos/:id/gate/sessions/:sessionId/create` | maintainer + CSRF | Apply a confirmed plan once: re-read the base branch, refuse a moved SHA, then create one branch, the gate files and one pull request. `GATE_PR_ALREADY_CREATED` on a session that already has a PR |
| GET | `/readyz` | public | Database and per-repository instance readiness summary |
| GET | `/metrics` | `Authorization: Bearer <METRICS_TOKEN>` only | Prometheus metrics; a production start refuses an empty `METRICS_TOKEN`, so there is no unauthenticated production path, and a `?token=` query value is not accepted |
| GET | `/api/read/metrics` | approved | Read-only metrics: a super admin gets the global window, users get their own personal window (`?window=7 or 30`) |
| GET | `/schedule` | approved | Schedule preview page: a mode picker (interval, daily, weekdays, weekly, monthly, advanced cron), local times and DST skips |
| GET | `/api/schedule/preview` | approved | The same preview as JSON |
| GET | `/repos/:id/schedule` | owner | Schedule console: the stored schedule, the planner's next run, the newest decided instant (state, reason, attempts, lease) and the last success; an unknown value prints `unknown` |
| POST | `/repos/:id/schedule` | owner + CSRF | Save the console form (cron or interval, zone, window); audits `schedule.saved` and writes nothing when the form is refused |
| POST | `/repos/:id/schedule/remove` | owner + CSRF | Delete the schedule so the repository returns to its legacy interval; audits `schedule.removed` |
| POST | `/repos/:id/schedule/pause` | maintainer + CSRF | Pause the schedule: the worker records passing instants as `skipped` with reason `paused` and dispatches nothing until it is resumed; audits `schedule.pause` |
| POST | `/repos/:id/schedule/resume` | maintainer + CSRF | Resume the schedule from the next instant, without replaying the paused window; audits `schedule.resume` |
| POST | `/repos/:id/run` | owner + CSRF, expensive rate limit | Enqueue a manual iterate job; plan-first repositories enqueue a plan |
| POST | `/repos/:id/rules` | maintainer + CSRF, destructive rate limit | Save one repository rule override against its expected revision |
| POST | `/repos/:id/work` | owner + CSRF | Create a work item |
| POST | `/repos/:id/work/:workItemId/state` | owner + CSRF | Move a work item through the triage/assignment/review state machine |
| POST | `/repos/:id/work/:workItemId/run` | owner + CSRF | Start a plan or iterate job for a work item |
| POST | `/repos/:id/work/:workItemId/scope` | owner + CSRF | Queue a Product scope job for a work item |
| POST | `/repos/:id/work/:workItemId/verify` | owner + CSRF | Queue a Test verify job for a work item with a PR |
| POST | `/repos/:id/role` | owner + CSRF | Select `maintainer` or `developer` for this user-repository connection |
| POST | `/repos/:id/plan` | owner + CSRF | Enqueue a plan-only job (no code, branch or PR) |
| POST | `/repos/:id/instance` | owner + CSRF | Start the per-repository FlyBot instance |
| POST | `/repos/:id/instance/stop` | owner + CSRF | Stop the per-repository FlyBot instance; if docker cannot remove the container the answer is an error, and the row keeps the failure instead of reading `stopped` |
| POST | `/repos/:id/refresh` | owner + CSRF | Re-check the upstream, fork and permissions |
| POST | `/repos/:id/enable` | owner + CSRF | Enable the repository connection |
| POST | `/repos/:id/disable` | owner + CSRF | Disable scheduling and cancel active jobs |
| GET | `/api/inbox/events` | approved | Server-Sent Events stream of the user's inbox |
| POST | `/repos/:id/review` | owner + CSRF | Enqueue a manual review job |
| GET | `/repos/:id/jobs/:jobId` | owner | Job detail: evidence, cost, attribution, retry |
| GET | `/repos/:id/jobs/:jobId/replay.json` | owner or member | One read-only replay document for a finished job: `schema`, an allowlisted `job`, the newest 200 `events` in ascending order, and `unknown` for every absent, refused or truncated part; secrets redacted, addresses masked, `409 JOB_NOT_FINISHED` before the terminal decision. A `meta` value must be JSON: a plain-text `meta` is reported as `unparsable` and its text is not published |
| POST | `/repos/:id/jobs/:jobId/retry` | owner + CSRF | Retry a failed job, including its checkpoint |
| POST | `/repos/:id/jobs/:jobId/approve-plan` | maintainer + CSRF | Approve a completed plan with allowed/forbidden paths |
| POST | `/repos/:id/jobs/:jobId/reject-plan` | maintainer + CSRF | Reject a completed plan |
| POST | `/repos/:id/jobs/:jobId/execute` | maintainer + CSRF | Execute an approved plan as an iterate job |
| POST | `/repos/:id/jobs/:jobId/recheck` | owner + CSRF | Re-read the PR, checks, reviews and changed files; store verification and path-guard state |
| POST | `/repos/:id/jobs/:jobId/merge` | maintainer + CSRF | Re-check paths, evidence, checks and protection, then squash-merge a Fledge PR |
| POST | `/repos/:id/delivery/merge-clean` | maintainer + CSRF | Re-check paths, evidence and merge gates for all clean Fledge PRs, skipping blocked ones |
| POST | `/repos/:id/jobs/:jobId/cancel` | owner + CSRF | Cancel a queued or running job |
| POST | `/repos/:id/jobs/:jobId/pause` | owner + CSRF | Pause a queued or running job |
| POST | `/repos/:id/jobs/:jobId/resume` | owner + CSRF | Resume a paused job from its checkpoint |
| GET | `/repos/:id/workspace` | owner | Fledge-branded agent workspace shell |
| `*` | `/repos/:id/workspace/app/*` | owner | Authenticated reverse proxy to the per-repo DSH UI |
| GET | `/repos/:id/team` | superadmin | Team console |
| GET | `/api/repos/:id/team` | superadmin | Team state JSON (polling fallback) |
| GET | `/api/repos/:id/team/events` | superadmin | Server-Sent Events snapshot stream |
| POST | `/repos/:id/team/guidance` | superadmin + CSRF | Send guidance to a role |
| POST | `/repos/:id/chief/message` | owner + CSRF | Send guidance to the Chief from the simplified UI |
| GET | `/api/repos/:id/chief/messages` | owner | Chief conversation snapshot (filtered/redacted) |
| GET | `/api/repos/:id/chief/events` | owner | Server-Sent Events for new Chief messages |
| POST | `/api/repos/:id/team/answer` | superadmin + CSRF | Answer a team question |
| POST | `/api/repos/:id/team/stop` | superadmin + CSRF | Stop the active roles (hard when possible, otherwise a stop request) |
| POST | `/repos/:id/settings` | owner + CSRF | Goal, target branch, role, plan-first, path constraints, merge method/protection, stage mode, budgets, model selection, bot models, cadence, enabled, reviewer interval. A budget field that is present but not a plain number, or outside `0..10000`, is refused and nothing is written; an empty field still means "no cap". A present, non-empty enum field (`mergeMethod`, `stageMode`, `jobBudgetAction`, `repoBudgetAction`, `principalBudgetAction`, `repoRole`) outside its closed set is refused the same way with `field=<name>` and `code=INVALID_FIELD`; a missing or empty field keeps its default or current role, and the successful save's audit records the stored merge method (#2007) |
| POST | `/repos/:id/policy` | maintainer + CSRF | Repository policy documents (`allow_paths`, `deny_paths`, `monthly_budget_cny`, `job_budget_cny`, `job_budget_action`); an empty field inherits the owner's user default, a negative or non-integer amount and an unknown action are refused with the field named, and the write is refused while `POLICY_DOCUMENTS` is off |
| POST | `/settings/policy` | approved + CSRF | The signed-in user's default policy documents and budget defaults; the user comes from the session, never the form, and the write is refused while `POLICY_DOCUMENTS` is off |
| POST | `/repos/:id/policy-check` | member + CSRF | Dry run for one path: answers `allowed` or `refused`, the pattern that matched, the level it came from (`repository-document`, `repository-column`, `user-default`, `compiled-default`), the resolved pair and the `effectivePolicyHash` it was computed under. Writes nothing; an empty, `..`-bearing, multi-line or over-length path answers `400` with `field: "path"` |
| POST | `/repos/:id/delete` | owner + CSRF | Delete the Fledge connection after typing the repository name; GitHub is untouched. It refuses while the workspace container is still present, so a container that survived teardown is never left unrecorded |
| GET | `/settings` | approved | Account, model providers and models, API tokens |
| GET | `/admin/webhooks` | superadmin | Recent GitHub webhook deliveries, filters and retry state |
| POST | `/admin/webhooks/:id/retry` | superadmin + CSRF | Retry one failed delivery from its stored payload |
| GET | `/admin/metrics` | superadmin | Product funnel, delivery efficiency, daily trend, failure breakdown, cost breakdown, actionable alerts, team participation, attribution and stage metrics (`?window=7 or 30`) |
| POST | `/settings/notifications` | approved + CSRF | Notification email, job/question mail, per-job success mail, daily digest, test mail |
| POST | `/settings/tokens` | approved + CSRF | Create a `flg_` token |
| POST | `/settings/tokens/:id/revoke` | owner + CSRF | Revoke a token |
| POST | `/notifications/read` | approved + CSRF | Mark notifications read |
| GET | `/admin` | admin / super admin | Scoped pending users, quotas, jobs and audit (admins see themselves and normal users only) |
| POST | `/admin/users/:id/approve` | admin + CSRF | Approve |
| POST | `/admin/users/:id/reject` | admin + CSRF | Reject |
| POST | `/admin/users/:id/quota` | admin / super admin + CSRF | Set quota in CNY; unlimited is super-admin-only |
| POST | `/admin/users/:id/role` | owner + CSRF, destructive rate limit | Promote a normal user to admin or demote an admin |
| POST | `/admin/simulation` | owner + CSRF | Toggle the normal-user UI preview |
| POST | `/admin/platform/stop` | admin + CSRF | Stop all platform work: every enqueue is refused with `PLATFORM_PAUSED`, active jobs are paused or cancelled, one audit row records who and why. The read-only preview does not block it |
| POST | `/admin/platform/resume` | admin + CSRF | Clear the platform stop and report the repositories the next tick will consider; it re-enqueues nothing |
| GET | `/approve/:token` | token | Confirmation page |
| POST | `/approve/:token` | token | Apply approve/reject |
| GET | `/actions/:id` | approved | One action item assigned to the viewer |
| POST | `/actions/:id/resolve` | approved + CSRF | Resolve an action item |
| GET | `/admin/deployments` | admin | Deployment history: the recorded promotions and rollbacks, newest first |
| POST | `/admin/deployments/promote` | admin + CSRF | Record a promotion of one environment to a commit |
| POST | `/admin/deployments/rollback` | admin + CSRF | Record a rollback of one environment to an earlier commit |
| GET | `/admin/export/audit.csv` | admin | Export the audit rows the search matched; a result above the row cap is refused instead of streamed |
| GET | `/admin/export/jobs.csv` | admin | Export the job rows the search matched; a result above the row cap is refused instead of streamed |
| GET | `/admin/jobs/:jobId` | admin | Support view of one job, limited to the users the viewer may see |
| GET | `/admin/notifications` | superadmin | Notification outbox page, filtered by state and transport |
| POST | `/admin/notifications/:id/resend` | superadmin + CSRF | Resend one outbox row; a delivery that is not failed is refused |
| GET | `/admin/product` | superadmin | Loop statistics: funnel, delivery efficiency, cost and team participation (`?window=7 or 30`) |
| GET | `/admin/product.csv` | superadmin | The same loop statistics as CSV; `404` when the statistics switch is off |
| POST | `/admin/release` | superadmin + CSRF, destructive rate limit | One-click release: needs `RELEASE_DISPATCH_TOKEN`, a CSRF token and a recent sign-in |
| GET | `/admin/search` | admin | Cross-user audit and job search, limited to the users the viewer may see |
| GET | `/admin/trials` | admin | Trial queue: the requesting users and their trial state (`?trial=...`) |
| GET | `/admin/users` | admin | Redirect to the user section of `/admin` |
| GET | `/admin/users/:id` | admin | Support view of one user; writes an `admin.support_view` audit row |
| GET | `/admin/users/:id/delete` | superadmin | Confirmation page before an account is deleted |
| POST | `/admin/users/:id/delete` | superadmin + CSRF, destructive rate limit | Delete an account once the confirmation text matches; the preview answers `403 PREVIEW_READ_ONLY` |
| POST | `/admin/users/:id/resend-approval` | admin + CSRF | Resend the approval mail for one pending user |
| GET | `/api/admin/deployments` | admin | The same deployment history as JSON; the read-only preview answers `403 PREVIEW_READ_ONLY` |
| GET | `/api/auth/me` | approved | The signed-in viewer as JSON, with `cache-control: no-store` |
| GET | `/api/feedback/:ref` | triage token | The feedback, the error report and the event list of one reference, read with a triage token |
| POST | `/api/feedback/:ref/triage` | triage token | Record a triage decision on one feedback reference |
| POST | `/api/inbound/email` | inbound email secret | Inbound reply mail from the configured relay; `503` when no secret is configured |
| POST | `/api/repos/:id/chief/message` | owner + CSRF | Hand one message from the team console to the repository's running instance |
| GET | `/auth/dev` | public, development only | Development sign-in; `404` in production and when no dev login is configured |
| GET | `/density/:mode` | public | Remember the `comfortable` or `compact` density and redirect back |
| POST | `/errors/:ref/report` | public, error-report rate limit | Send one error report after the authorization checkbox; an unknown reference answers `404` |
| POST | `/feedback` | approved + CSRF, feedback rate limit | Store one feedback note about the page it was sent from |
| GET | `/healthz` | public | Liveness and readiness answer used by the deploy; it needs no session |
| GET | `/lang/:locale` | public | Remember one supported locale and redirect to `?next` |
| GET | `/pending` | session | Pending approval page with the queue position; an approved viewer is sent to `/dashboard` |
| GET | `/repos` | approved | Start the GitHub App install flow, or the dashboard anchor when no App is configured |
| GET | `/repos/:id/:action` | owner | A repository tab that is not its own route; redirects to `/repos/:id` |
| POST | `/repos/:id/jobs/:jobId/ack-rule-change` | maintainer + CSRF | Acknowledge a rule change before the job continues |
| POST | `/repos/:id/jobs/:jobId/decision` | owner + CSRF | Record a maintainer decision on a job question |
| POST | `/repos/:id/jobs/:jobId/priority` | owner + CSRF | Change the priority of a queued job |
| POST | `/repos/:id/jobs/:jobId/red-test` | owner + CSRF | Submit the red-test evidence a job produced |
| POST | `/repos/:id/jobs/:jobId/relations` | owner + CSRF | Record the duplicate or superseded relations of a job |
| GET | `/repos/:id/jobs/:jobId/replay` | owner | Replay page for a finished job; the same document as `replay.json` |
| POST | `/repos/:id/jobs/:jobId/revise-plan` | owner + CSRF | Ask for a revised plan with the reviewer's feedback |
| GET | `/repos/:id/memory` | owner | Repository memory entries and their versions, filtered by the viewer's role |
| POST | `/repos/:id/memory` | owner + CSRF | Propose or record one repository memory entry |
| POST | `/repos/:id/memory/:key/accept` | owner + CSRF | Accept a proposed memory version |
| POST | `/repos/:id/memory/:key/reject` | owner + CSRF | Reject a proposed memory version |
| POST | `/repos/:id/models/apply` | maintainer + CSRF | Apply the selected model set; a retired model is refused |
| POST | `/repos/:id/release` | owner + CSRF, destructive rate limit | Create a release for the repository |
| GET | `/repos/:id/release-readiness` | owner | Release readiness: the version, the changelog state and the checks that run before a tag |
| POST | `/repos/:id/release-readiness/tag` | owner + CSRF, destructive rate limit | Create the release tag once the readiness report agrees |
| POST | `/repos/:id/releases/:releaseId/analyze` | owner + CSRF | Ask the model for a release-note analysis of one stored release |
| POST | `/repos/:id/releases/:releaseId/check` | owner + CSRF | Re-run the checks of one stored release |
| GET | `/repos/:id/rules` | maintainer | Rule overrides page; anyone who is not the maintainer gets `403 MAINTAINER_ONLY` |
| POST | `/repos/:id/rules/delete` | maintainer + CSRF | Delete one rule override |
| POST | `/repos/:id/schedule/run-now` | owner + CSRF | Run the schedule once now, without waiting for the next instant |
| POST | `/repos/:id/security-findings/:findingId/dismiss` | owner + CSRF | Dismiss one security finding |
| POST | `/repos/:id/security-findings/:findingId/fix` | owner + CSRF | Queue a fix job for one security finding |
| GET | `/repos/:id/settings` | owner | Redirect to the settings tab of `/repos/:id` |
| POST | `/repos/:id/skill-source` | owner + CSRF, destructive rate limit | Set the skill-bundle source; it changes what a later job may load |
| GET | `/repos/:id/strategy` | owner | The repository's strategy pointers and bundles |
| POST | `/repos/:id/strategy` | owner + CSRF | Save, select or drop a strategy bundle |
| POST | `/repos/:id/team/answer` | owner + CSRF | Answer a team question that is waiting on a person |
| POST | `/repos/:id/team/stop` | owner + CSRF, expensive rate limit | Stop every working team session, hard where the instance answers and as a request everywhere else |
| POST | `/repos/:id/triage` | owner + CSRF | Queue a triage job for one issue |
| GET | `/search` | approved | Search the viewer's own repositories, jobs and work items |
| POST | `/settings/appearance` | approved + CSRF | Save the appearance preferences: theme, density and locale |
| POST | `/settings/sessions/:hash/revoke` | approved + CSRF | Revoke one session of the viewer |
| POST | `/settings/sessions/revoke-others` | approved + CSRF | Revoke every other session of the viewer |
| POST | `/settings/sessions/rotate` | approved + CSRF | Rotate the viewer's session secret |
| GET | `/theme/:mode` | public | Remember the `light`, `dark` or `system` theme and redirect to `?next` |

## Management commands (internal)

There is no public management HTTP endpoint yet; #392 exposes one. The contract
is internal (`src/management/`) and the console call it outlives:

```ts
POST /repos/:id/jobs/:jobId/cancel   // form adapter, carries expected_revision and idempotency_key
POST /repos/:id/jobs/:jobId/pause    // same adapter shape, behind MANAGEMENT_SERVICE
POST /repos/:id/jobs/:jobId/resume   // same adapter shape, fenced on the job
POST /repos/:id/jobs/:jobId/retry    // same adapter shape, fenced on the job
POST /repos/:id/run                  // task.create, fenced on the project
POST /repos/:id/plan                 // task.create, kind=plan
POST /repos/:id/review               // task.create, kind=review
POST /repos/:id/triage               // task.create, kind=triage
POST /repos/:id/work/:itemId/run     // task.create with a work item
POST /repos/:id/work/:itemId/scope   // task.create, kind=scope
POST /repos/:id/work/:itemId/verify  // task.create, kind=verify
POST /repos/:id/jobs/:jobId/execute  // task.create from an approved plan
```

A command is `{ operation, target: { projectId, jobId? }, arguments,
expected_revision, idempotency_key, source_conversation?, source_message? }`.
The server fills the actor; a payload that carries an identity field is refused.
`task.create` takes `{ kind, goal?, workItemId?, prUrl?, priority? }`; a
`workItemId` must belong to the project, checked again at execution time, and a
`priority` outside `0..100` (or not an integer) is refused rather than clamped.

`/execute` is the only create drawn on a job page, so it is the one form whose
hidden revision is the **project's**: cancel, pause, resume and retry fence the
job they are printed on, but an execute starts a new job and must send the
revision `task.create` compares. It also writes the `job.executed` audit row
that links the plan to the job it started.

| Outcome | Meaning |
|---|---|
| `succeeded` | The business write ran; the receipt records before/after revision and result |
| replay of a `succeeded` receipt | Same key and same arguments; nothing runs again |
| `idempotency_conflict` | Same key, different arguments; refused, the first receipt stands |
| `management_revision_conflict` | The resource moved on; nothing was written |
| `authorization_revoked` | The caller lost the capability between acceptance and execution; nothing was written |
| `job_not_cancellable` | The job had already finished; the cancel operation refused |
| `job_not_pausable` | The job had already finished; the pause operation refused |
| `job_not_resumable` | The job is not paused; the resume operation refused |
| `job_not_retryable` | The job is queued or running; the retry operation refused |
| `invalid_arguments` | The command's arguments failed validation; nothing was written |
| `work_item_not_found` | The named work item is not in this project |
| `task_not_queued` | `Jobs.enqueue` refused without a code of its own |
| `command_in_progress` | The receipt is `accepted`, `running` or `unknown`: the command is still unresolved, so replaying the same key answers this and never a success notice |

An operation may also fail with its service's admission code (`REPO_DISABLED`,
`JOB_ACTIVE`, `BRANCH_MISSING`, `QUEUE_LIMIT`, …). The receipt keeps that code
verbatim in `error_code`, plus `error_detail` when a banner sentence
interpolates a parameter, so a replay answers with the same refusal and the same
sentence.

Operation names today: `task.cancel`, `task.pause`, `task.create`, `task.resume`,
`task.retry`. The catalog is closed — an unknown operation is
`unknown_operation`, never a fallback.

`MANAGEMENT_SERVICE=off|shadow|on` decides how far the `task.pause` adapter goes.
`off` (the default) keeps the route that existed before it: the same write and the
same outcome, with the notice now chosen through `t()`, so an English-locale
viewer reads it in English where the old route always wrote Chinese; `shadow`
reserves the receipt and then runs that same route, recording what the contract
would have decided, so a divergence is visible in `management_commands` and not in
the page; `on` runs the command and turns its receipt into the response.
`task.cancel`, `task.create`, `task.resume` and `task.retry` run through the
service in every mode: the switch was the pilot's safety net for one operation. A stale page in `shadow` still writes no receipt — the
revision fence runs before the receipt insert, as it does everywhere else — and a
replayed key settles nothing, so a receipt that already answered is never
rewritten and the revision moves once per command.

## Public API v1

Token-authenticated, versioned; job reads and enqueue are available today. A
personal `flg_` token is
the only credential; a browser session is not accepted here, and a token from
this surface is not accepted as a session anywhere.

Every route answers three stable failure shapes before it does any work, in the
same words as the model gateway because both read the same authenticator
(`src/lib/apiToken.ts`):

| Status | `error.type` | When |
|---|---|---|
| `401` | `invalid_api_key` | no `flg_` token, an unknown hash, a revoked token, an expired `expires_at`, or a token whose user is not approved |
| `403` | `insufficient_scope` | a live token whose `scope` is not the one the route requires; `last_used_at` is not written, so a refused token leaves no trace |
| `429` | `rate_limited` | the shared API limiter refused the request |

A token's scope is its whole capability. `gateway` reaches `/v1/models` and
`/v1/chat/completions`; `jobs:read` reaches `GET /api/v1/jobs` and the read MCP
tools; `jobs:write` reaches `POST /api/v1/jobs`, the three job-control routes
(`POST /api/v1/jobs/:id/pause`, `/resume` and `/cancel`) and the MCP
`enqueue_job` tool. None substitutes for another; `POST /mcp` accepts either
jobs scope and each tool checks the scope it needs. `/settings` mints all three.

`POST /mcp` is a sibling token surface, not part of the `/api/v1` OpenAPI
document; it is listed here because it uses the same token, authenticator,
error envelopes and API limiter.

Routes on this surface:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/v1/jobs` | `flg_` token, scope `jobs:read` | The caller's own jobs, newest first |
| POST | `/api/v1/jobs` | `flg_` token, scope `jobs:write` | Enqueue one job for the caller's repository |
| POST | `/api/v1/jobs/:id/pause` | `flg_` token, scope `jobs:write` | Pause a queued or running job of the caller |
| POST | `/api/v1/jobs/:id/resume` | `flg_` token, scope `jobs:write` | Resume a paused job of the caller |
| POST | `/api/v1/jobs/:id/cancel` | `flg_` token, scope `jobs:write` | Cancel a queued or running job of the caller |
| GET | `/api/v1/openapi.json` | public | The OpenAPI document for the v1 surface |
| POST | `/mcp` | `flg_` token, scope `jobs:read` or `jobs:write` | Stateless MCP JSON-RPC endpoint |

### `GET /api/v1/jobs`

```bash
curl -H "Authorization: Bearer flg_…" 'http://localhost:8080/api/v1/jobs?limit=50'
```

Answers the caller's own jobs, newest first, as:

```json
{ "data": [ { "id": "job_…", "kind": "implement", "status": "succeeded", "repo": "repo_…",
              "createdAt": "2026-11-15T03:00:00.000Z", "finishedAt": "2026-11-15T03:04:11.000Z",
              "prUrl": "https://github.com/acme/demo/pull/7", "issueUrl": null,
              "reviewScore": 91, "costUsd": 0.25 } ],
  "next_cursor": null }
```

- `limit` is `1`–`100`, default `50`. A value outside the range is clamped, and a
  value that is not a number takes the default; the page size is not an error.
- `cursor` is the `id` of the last job in the previous page. The page boundary is
  the sort order itself (`created_at DESC, rowid DESC`'s stable pair): a job
  created between two requests cannot shift a row across pages or repeat one.
  Ties in `created_at` are broken by SQLite's internal `rowid DESC` (not the
  `job_…` `id`); the server resolves the opaque `cursor` back to that job's
  `(created_at, rowid)` and continues the keyset from there.
  `next_cursor` is `null` on the last page.
- A `cursor` that is not one of the caller's own job ids answers `400` with
  `error.type: invalid_cursor`; it is never resolved against another account.
- The item carries those ten fields and nothing else. The row behind it also
  holds a callback hash, a platform token hash and a callback secret, so the
  mapper in `src/app.ts` is the boundary that keeps them out; no body in this
  section contains a token or a secret.
- Enqueue and the job-control routes (`pause`, `resume`, `cancel`) are available
  through the `jobs:write` scope.

### `POST /api/v1/jobs`

```bash
curl -X POST -H "Authorization: Bearer flg_…" -H "Idempotency-Key: enqueue-1" \
  -H "Content-Type: application/json" \
  -d '{"repoId":"repo_…","kind":"iterate","goal":"Fix the flaky test"}' \
  'http://localhost:8080/api/v1/jobs'
```

Enqueues one manual job for a repository owned by the token user through the
management `task.create` command, and answers `200` with
`{ "jobId": "job_…" }`.

- The body is a JSON object. `repoId` and `kind` (one of `iterate`, `review`,
  `plan`, `scope`, `verify`, `discover`, `triage`) are required; `goal`, `prUrl`,
  `workItemId` and `priority` (`0`–`100`) are optional. Unknown top-level fields
  and wrong types answer `400 invalid_request`; malformed JSON does too.
- `Idempotency-Key` is required and at most 200 characters. Repeating the same
  key with the same canonical request answers the original `jobId` and creates no
  second job. Reusing the key for a different request answers
  `409 idempotency_conflict`.
- `repoId` must name a repository whose `user_id` is the token user. A missing
  repository and another user's repository both answer `404 project_not_found`
  and create no job.
- Queue admission refusals (`JOB_ACTIVE`, `REPO_DISABLED`, `BRANCH_MISSING`, …)
  answer `409` with `error.type: task_not_queued` and the original refusal code
  in `error.code`. A moved project revision or an in-progress command answers
  `409` with its own `error.type` (`management_revision_conflict`,
  `command_in_progress`).
- Session cookies are not accepted; only an `flg_` token with the `jobs:write`
  scope can call this route.

### `POST /api/v1/jobs/:id/pause`, `POST /api/v1/jobs/:id/resume`, `POST /api/v1/jobs/:id/cancel`

```bash
curl -X POST -H "Authorization: Bearer flg_…" -H "Idempotency-Key: pause-1" \
  'http://localhost:8080/api/v1/jobs/job_…/pause'
curl -X POST -H "Authorization: Bearer flg_…" -H "Idempotency-Key: resume-1" \
  'http://localhost:8080/api/v1/jobs/job_…/resume'
curl -X POST -H "Authorization: Bearer flg_…" -H "Idempotency-Key: cancel-1" \
  -H "Content-Type: application/json" -d '{"reason":"no longer needed"}' \
  'http://localhost:8080/api/v1/jobs/job_…/cancel'
```

Pause, resume and cancel one of the token user's own jobs through the management
`task.pause`, `task.resume` and `task.cancel` commands.

- Each route has its own `apiLimiter` bucket. A session cookie is not accepted;
  only an `flg_` token with the `jobs:write` scope can call these routes.
- `Idempotency-Key` is required and at most 200 characters. Repeating the same
  key with the same canonical request answers the same `200` body and performs
  no second stop or audit; reusing the key for a different request answers
  `409 idempotency_conflict`.
- The job and its repository must both belong to the token user. A missing job,
  another user's job and a job in another user's repository all answer
  `404 job_not_found`, and no row changes.
- Pause and resume take no body (an empty body or `{}` is accepted). Cancel
  accepts an optional JSON object `{ "reason"?: string }` of at most 500
  characters, passed as the management `reason` argument. Any other body shape,
  non-string or over-length `reason`, unknown field or malformed JSON answers
  `400 invalid_request`.
- Pause and cancel answer `200` with `{ "jobId": "job_…", "stopped": <integer> }`.
  Resume answers `200` with `{ "jobId": "job_…" }`, the id of the job the resume
  queued; the paused source job becomes `cancelled`.
- Management refusals answer `409` with `error.type` set to the management code
  (`job_not_pausable`, `job_not_cancellable`, `job_not_resumable`,
  `management_revision_conflict`, `command_in_progress`, …). A resume that the
  queue refuses answers `409` with `error.type: task_not_queued` and the original
  admission code in `error.code`, like enqueue. A refusal changes no row.

### `GET /api/v1/openapi.json`

The machine-readable contract for this API, as an OpenAPI 3.1 document:

```bash
curl 'http://localhost:8080/api/v1/openapi.json'
```

- It needs no token. The document names the instance's routes, parameters, the
  bearer scheme and the error envelopes, never a job, a user or a secret, so a
  client can be generated before one is minted.
- The paths it declares are exactly the `/api/v1/*` routes `src/app.ts`
  registers — `GET /api/v1/jobs`, `POST /api/v1/jobs`, the three job-control
  routes (`POST /api/v1/jobs/{id}/pause`, `/resume`, `/cancel`) and this route. The
  document lives in
  `src/api/openapi.ts`, and `test/openapi.test.ts` fails in both directions: a
  registered route missing from the contract, and a contract path with no route.
  The check reads every registration verb and either quote style, through the
  reader it shares with the endpoint-table check (`test/apiDocReader.ts`), so a
  `POST` or a double-quoted registration cannot slip past it. It counts path
  declarations in the contract's source too, because a duplicate key inside the
  `paths` literal collapses before the served document could show it.
- Session-only routes, the console pages and callbacks are not in it. The
  OpenAI-compatible `/v1/*` gateway keeps its own shape and is also absent.
- When a status code or a field changes, `src/api/openapi.ts` changes in the same
  pull request: a stale contract is worse than none, because a generated client
  would encode the stale one.

### MCP server (`POST /mcp`)

`POST /mcp` is a stateless Model Context Protocol server for an MCP client. It
takes one JSON-RPC 2.0 message per request, uses an `flg_` token with either the
`jobs:read` or `jobs:write` scope, and accepts no browser session. It keeps no
session id, stream, resource or prompt, exposes one write tool (`enqueue_job`),
and is not part of the `/api/v1` OpenAPI document.

```bash
curl -X POST -H "Authorization: Bearer flg_…" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  'http://localhost:8080/mcp'
```

- `initialize` answers `protocolVersion: "2025-03-26"`, `capabilities: { tools: {} }`
  and `serverInfo: { name: "fledge", version: "…" }`.
- `notifications/initialized` (no `id`) answers HTTP `202` with an empty body.
  `ping` answers `{}`; `tools/list` names exactly the three tools below.
- Unknown methods answer `-32601`; malformed JSON answers `-32700` with HTTP
  `400`; a non-object, missing `method` or wrong `jsonrpc` answers `-32600`;
  an unknown tool or invalid arguments answers `-32602`. JSON-RPC errors carry
  `{ "jsonrpc": "2.0", "id": …, "error": { "code": …, "message": … } }`, not the
  API v1 envelope. Auth and rate-limit refusals keep the API v1 `401
  invalid_api_key`, `403 insufficient_scope` and `429 rate_limited` shapes.
- `tools/call` for `list_jobs` takes optional `limit` (`1`–`100`, default `50`)
  and `cursor`, and returns the same ten-field rows and keyset paging as
  `GET /api/v1/jobs` as JSON text. An unknown or another user's cursor is a tool
  result with `isError: true` and an error envelope whose `type` is
  `invalid_cursor`; it is never resolved against another account.
- `tools/call` for `get_openapi` takes `{}` and returns the same OpenAPI 3.1
  document as `GET /api/v1/openapi.json`, as JSON text.
- `tools/call` for `enqueue_job` requires `jobs:write` and takes `repoId`, `kind`,
  `idempotencyKey` (required, 1–200 characters), and optional `goal`, `prUrl`,
  `workItemId` and `priority` (0–100). It runs the same guarded `task.create`
  path as `POST /api/v1/jobs`: ownership is checked first, the caller's
  idempotency key and canonical arguments are replayed, admission refusals keep
  their original code under `task_not_queued`, and success returns
  `{"jobId":"job_…"}` as JSON text. The same key with different arguments is an
  `idempotency_conflict`; a missing or foreign repository is
  `project_not_found`. Invalid arguments answer `-32602` and create nothing.
- A tool called with the wrong scope (for example `enqueue_job` with `jobs:read`,
  or `list_jobs` with `jobs:write`) is an `isError: true` result with error type
  `insufficient_scope`; it creates nothing.
- Every authenticated `tools/call` writes exactly one `mcp.tool_call` audit row
  with the tool name and outcome (`ok`, the error type, or
  `insufficient_scope`). The bearer token and request headers are never audited.
  The route shares the API limiter in its own `mcp:<rate-limit-key>` bucket.

## Read-only metrics

### `GET /api/read/metrics`

A session-authenticated, read-only dashboard contract for an external control
room. `window=7` (default) or `window=30` selects the time window. A normal user
receives only `personal` metrics for their own account. A super admin
receives the global `product`, `delivery`, `daily`, `team`, `repoCosts`, `modelCosts`
and `alerts` sections. The route never mutates state.

## Schedule preview

### `GET /api/schedule/preview`

Session-authenticated and read-only: it walks the planner and stores nothing.
Query parameters:

- `cron` or `every` — the legacy pair; exactly one. `cron` is a five-field
  expression; `every` is an interval with a unit, such as `90s`, `15m`, `2h` or
  `1d`, between one minute and 30 days.
- `mode` — the friendly form used by the page: `interval`, `daily`, `weekdays`,
  `weekly`, `monthly` or `custom`. It builds the same planner input:
  - `interval` reads `every_amount` (1..10080) and `every_unit` (`m`, `h`, `d`)
    and ignores `timezone`, because an interval is absolute time.
  - `daily`, `weekdays`, `weekly` and `monthly` read `time` as `HH:MM`,
    `timezone` (default `Asia/Shanghai`), and `weekday` (0=Sunday..6=Saturday)
    or `month_day` (1..31) where the mode needs one. The page itself names each
    panel's clock after its mode — `daily_time`, `weekdays_time`, `weekly_time`,
    `monthly_time` — because all four panels are in one form and a shared name
    would arrive as an array; the mode's own field wins, and `time` is the
    fallback and the name for API callers.
  - `custom` reads `cron`; the timezone defaults to `Asia/Shanghai` when omitted.
  A mode ignores the legacy `cron`/`every` values, so switching between modes in
  the page cannot leave a stale expression in the request.
- `timezone` — an IANA zone, required for the legacy `cron` form and refused for
  the legacy `every` form. The friendly modes default to `Asia/Shanghai`.
- `from` — an ISO 8601 instant with an offset; defaults to now.
- `start_at`, `end_at` — optional `[start_at, end_at)` window, same shape as `from`.
- `count` — 1..20, default 5.

A bare date and time without an offset is refused: it names a different instant
in each zone. A refusal is HTTP 400 with `{ "error": "<reason naming the
field>" }`; the sentence follows the request locale (`fledge_lang` or
`Accept-Language`) because the planner authors it in both languages, and a
request that names neither gets Chinese, the app default. Success is
`{ schedule, from, count, times, truncated }`, where each
entry carries `at` (ISO), `atMs`, `local`, `offset`, `timezone` and `skipped` —
the wall times that did not exist on the way there, which the planner skipped
rather than shifted. `local`, `offset` and `timezone` are `null` for an interval,
and `truncated` is true when the window ended before `count`.

## Email notifications

Job lifecycle mail is sent from `MAIL_FROM` (production:
`fledge@hugoxk.online`) when a job finishes, fails, or a team question is
waiting. The user can set a notification email (blank uses the GitHub email), disable job
mail, disable the daily digest, or send a test mail in Settings → Email
notifications. Approval and quota mail are not affected. A question is mailed
once per `sessionId + questionId`; the preference is stored on the user.

## Inbound email

`POST /api/inbound/email` accepts a JSON message from a mail worker:
`{ "from": "...", "to": "...", "subject": "...", "text": "..." }`. It requires
`X-Fledge-Email-Secret` to match `INBOUND_EMAIL_SECRET`, extracts the
`+token` from the recipient, checks the sender against the user's notification
email, and sends the cleaned text to the Lead as guidance. Tokens expire after
7 days; a reply to the daily digest is the only supported input.

## Workspace

`GET /repos/:id/workspace` renders the Fledge shell and embeds
`/repos/:id/workspace/app/`. The `app` path is an authenticated same-origin
reverse proxy to the per-repository DSH instance: Fledge verifies the session and
repository ownership, fetches the DSH cookie server-side, strips upstream
`Set-Cookie`/CSP/frame headers, rewrites the HTML title/base and injects the
Fledge brand, and proxies WebSocket upgrades. The raw DSH token is never sent to
the browser.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| ALL | `/repos/:id/workspace/app` | owner | Same-origin proxy to the per-repository instance for every method; it strips upstream `Set-Cookie` and CSP headers and drops the raw instance token |
| ALL | `/repos/:id/workspace/app/*` | owner | The same proxy for the instance's assets and API, including WebSocket upgrades |

## Team endpoints

`GET /api/repos/:id/team/events` is an admin-only SSE stream. It emits a
`snapshot` event when roles, questions, jobs or quota change, and a heartbeat
comment otherwise. The snapshot includes `bots` (with `tool`, `step`, `since`,
`lastActivityAt`), `questions` (with `id`, `sessionId`, `question`, `detail`,
`options`, `multiSelect`), `timeline` (active/ended role activity), `jobs`
(summary, status, issue/PR, `attribution` and the server-rendered
`attributionText`, which carries the claim marker in the request's language) and
quota. The 5-second JSON poll carries the same `attributionText` on its job
entries, so the answer does not change when the stream drops. Clients should fall
back to the 5-second JSON poll if the stream drops.

`POST /api/repos/:id/team/answer` takes JSON:

```json
{ "sessionId": "session-…", "questionId": "q1", "selected": ["Fix the bug"], "custom": "" }
```

The Fledge inbox uses the equivalent form endpoint `POST /repos/:id/team/answer`
(owner + CSRF) with `sessionId`, `questionId`, `selected`, `custom` and a safe
`returnTo` path; it redirects back with a localized notice or error.
`POST /repos/:id/team/stop` is the admin-only form counterpart for the workspace shell: it
takes `target` (empty for every working role) and `returnTo`, applies the same
stop logic as the JSON API, and redirects with an honest hard-stop/request note.

`POST /api/repos/:id/team/stop` takes `{ "target": "lead" }` or an empty target
to stop every role that is currently thinking/working. The response distinguishes
`stopped` (hard cancel) from `requested` (stop message delivered; it takes effect
at the next safe point). Both endpoints require the `x-csrf-token` header.

## GitHub webhook follow-up

`X-Hub-Signature-256` is verified against `GITHUB_APP_WEBHOOK_SECRET`, and while
an overlap window is open, also against `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS`
until `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_UNTIL` (#466). A signature that matches
only the retired value after that instant is a 401 like any other and records one
`app.webhook_secret_superseded` audit row; `docs/security.md` carries the
rotation runbook.

A verified `check_run`/`check_suite` failure or a `pull_request_review` with
`changes_requested` can enqueue a follow-up job when the PR URL matches an
existing Fledge job for a repository with the same installation. The follow-up
reuses the original branch and PR URL, skips a second PR/issue, and is deduped by
`repo + PR + head SHA + fingerprint(reason, review body)` and by
`X-GitHub-Delivery`. The `changes_requested` body is clipped to one line of at
most 1000 characters, with an ellipsis marking the cut, and carried in the job
goal, so two different reviews on one
commit are two follow-ups while the same review twice is still a duplicate; a
repo with an active job parks each pending request separately instead of
overwriting it. Arbitrary PRs with no Fledge job are ignored.

A default-branch `workflow_run.completed` failure is recorded in
`workflow_failures`. For a queued row, Fledge lists the run's jobs
(`GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs`) and reads the failed
job's log (`GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`), capping the
body at 8 MiB and following a signed redirect without the GitHub token. Only a
redacted 4,000-character excerpt is stored; a fetch failure is stored as a reason
on the row and the intake stays. This path reruns nothing and opens no issue.

## GitHub reads: origins, caps and truncated pages

Every paged GitHub read is walked on the `Link` header through one parser
(`src/repos/githubPages.ts`, `collectPages`) and is bounded. Ten pages is the
default cap and a walk that spends it reports `complete: false` rather than a
short list (#1753). The two installation lists — the user's own and the App's —
turn that into an error instead of an answer, because the ownership check behind
them decides whether a user may connect an installation: a truncated list would
deny an installation the user does own.

A `Link` target is followed only when it stays on the configured API origin
(#1754). The test is the parsed origin — scheme, host and port — not a string
prefix, so `https://api.github.com.attacker.example/...`, a protocol-relative
`//host/...` target and a non-`http(s)` scheme are all refused. A refusal is not
the end of the list: "the header names no next page" and "the header names a
page this client will not follow" are separate answers, and the second one makes
the read incomplete (#1759). Without that split a first page carrying an
attacker `Link` was reported as `complete: true`, so the installation walk
answered ownership from one page and the refusal below never fired.
Both request clients — the user-token client and the App-JWT client — resolve
every path against the API base and refuse to send a credential to any other
origin; an API base that carries a path
(`https://ghes.example/api/v3`) keeps it, so GitHub Enterprise still pages. The
request URL is rebuilt from the base and a path that has to be a relative API
path — one leading slash, no second authority — rather than reused from the
response: a target that carries its own authority (`//host/…`) or is an absolute
URL is refused before the request is built, and a path that climbs above the API
base's own path is refused too.

The branch-protection read follows the same rule (#1887, #2060).
`required_status_checks: null` and `required_pull_request_reviews: null` are
GitHub's "protected, no required checks/approvals" and still map to an empty
requirement list and zero approvals. A 2xx is an unmappable read that throws a
`GithubError` when it is not an object, names no protection key at all, carries a
non-null `required_status_checks` that is not a plain object or whose `contexts`
is not an array of non-empty strings, or carries a non-null
`required_pull_request_reviews` that is not a plain object or whose
`required_approving_review_count` is absent or anything but a non-negative
integer. Reading `{}` or a missing count as `0` skipped the approvals sub-gate,
and returning `['ci-ok', 42, '']` as `requiredChecks` broke the `string[]`
contract the merge gate matches. A body that carries `checks: [...]` and no
`contexts` is refused rather than mapped from `checks[].context`: GitHub always
sends `contexts`, so refusing it fails closed instead of merging on a guess. A
present non-null `checks` list is validated too (#2114): it must be an array of
plain objects with a non-empty string `context`, every context it names must also
appear in `contexts`, and `contexts` stays the source of `requiredChecks`; a
disagreement is refused instead of reading as "protected, no required checks".

Five walks refuse a page whose payload is not the array the client maps: the two
reads that feed the merge gate (check runs and reviews, #1756), the two
installation lists, and the workflow job list. Such a page is a failed read, not
an empty page the walk may step past: the pre-merge check refuses and names
the page it stopped on, the installation flows throw rather than answer ownership
from a short set, and the job list cannot end a walk as complete.

An App installation token is trusted only when the mint answers a non-empty string
`token` (#1884): both the cached `installationToken` and the single-use
`ephemeralToken` refuse a 200 whose token is missing or empty with
`GithubError(500, "installation <id> access token could not be mapped; refusing to use an empty token")`,
so a malformed upstream or proxy response cannot reach a request as
`Bearer undefined` and be misdiagnosed downstream as a revoked user
authorization. Only a mint whose `expires_at` parses to a finite instant is
written to the cache; a token without a usable expiry is returned for that read
but never cached.

The workflow job list is read in pages of 100; the failure-log intake, release
analysis and release tracking each read three. A full last page means the list may
continue, so the read reports `complete: false` (#1755) and each caller refuses
rather than recording `no_failed_job`, analysing a run as green, or calling a
release run green.

## Duplicate-work preflight

Before an iterate job is enqueued, Fledge reads the upstream repository's open
pull requests (`GET /repos/:owner/:name/pulls?state=open`, following the `Link`
header up to three pages of 100) and looks for one that references the job's
issue — in the pull request body, title or head branch, as a bare `#N` or as an
`/issues/N` URL for that same repository. A
cross-repository reference such as `other/repo#42`, `other/repo #42` or
`https://github.com/other/repo/issues/42` never matches, because team pull
requests routinely cite other repositories' issues. When one does match, no job
is created: the caller gets `code: "DUPLICATE_WORK"` with the existing pull
request's URL in `error`, the attempt is audited as `job.duplicate_work`, and the
`job_duplicate_work` event is recorded. No branch is created and no second pull
request is opened.

A duplicate is one of two facts, and the preflight keeps them apart (#174). An
open pull request means the work is in flight. If nothing is in flight, the same
match is repeated over the merged pull requests
(`GET /repos/:owner/:name/pulls?state=closed`, merged only, following the `Link`
header up to ten pages of 100), and a
match there means the fix already landed: the caller gets
`code: "ALREADY_FIXED"` instead, and the record names the evidence — the audit
detail reads `already fixed by <pull request url> (<merge commit>)` and the event
meta carries `outcome=already-fixed;pr=<url>;commit=<sha>`. The merged read costs up to
ten pages of 100, so it runs only when no open pull request matched, and the
issue read happens only when a merged candidate matched. A pull
request that was closed without merging is never evidence: it is dropped while
the list is read.

A merged pull request that only *mentions* the issue is not proof the fix landed —
its title, body or head branch can cite an issue it does not close. So the issue
itself decides: after a merged candidate matches, the preflight reads
`GET /repos/:owner/:name/issues/:N` once and answers `ALREADY_FIXED` only when the
issue is closed; an open issue lets the job through and records nothing, because
a mention is not a fact.

Both reads say whether they reached the end of the list they walked (#1736,
#1747). When the merged walk stops at its page cap without a match, the preflight
does not write "nothing landed": the job is admitted — the check fails open by
design — and the partial read is recorded instead, with the audit detail counting
the closed pull requests it read and the event meta carrying
`outcome=partial;read=<n>`. The open read gets the same treatment: a capped walk
without a match is not "nothing in flight", so it is answered before the merged
read, the audit detail names the open pull requests it read and the event meta
carries `outcome=partial-inflight;read=<n>`. A complete walk that finds no match
records nothing.

The refusal never creates a job, so it has no job page; the banner on the
repository page is where a maintainer reads it, and it names the pull request as a
link: the open one for `DUPLICATE_WORK`, the merged one for `ALREADY_FIXED`. The
audit row and the event meta carry the same evidence as text, with the merge commit
for an already-fixed answer.

The preflight is read-only and best-effort. It runs only for an iterate job that
does not already carry a `prUrl` — a follow-up job owns its pull request — and a
GitHub failure is logged and lets the job through, so an API outage cannot block
dispatch. The issue number comes from the work item's issue URL, falling back to
the goal text, and is read only from a reference to the same repository; a
dispatch with no such reference makes no GitHub call.

A pull request body longer than 8,000 characters is matched at both of its ends —
its first and last 4,000 characters, joined by a newline — because a closing
`Fixes #N` line sits at the top of a description or at its bottom. Only the
reference is matched: the body is not stored and not rendered, and the audit line
and the `job_duplicate_work` event carry the pull request URL.

## Changed-file listing and the path guard

`GET /repos/:owner/:name/pulls/:number/files` answers 100 entries per page, so a
pull request that changes thousands of files cannot be read in one request. The
listing walks up to 30 pages (3,000 files) and returns `{ files, complete }`
together with `changedFiles` from the pull request itself
(`changed_files`), so the guard can compare what it saw with what GitHub
reports.

Each entry in that listing carries the `patch` GitHub returns for the file when it
returns one, truncated by GitHub at its own limit and absent for a binary file.
The path guard never reads it; it matches filenames only, so an entry with a
`patch` and one without are judged the same. The field exists because the last
gate before an automatic merge (the adversarial pass in
`src/lib/adversarialReview.ts`) reviews the diff itself rather than the author's
summary, and it takes the text from this listing.

A list that stops short is never an all-clear: `checkPathGuard` returns
`ok: false` with `checkedFiles`, `reportedFiles` and `truncated`, the merge path
refuses with that reason, and the job page prints `Checked X / Y reported files`
(`已检查 X / 报告 Y 个文件`) instead of a pass. A pull request above the cap is
refused rather than judged, which is deliberate — an unread file is not a
permitted one. Rows stored before these fields existed keep their old sentence
and are upgraded on the next check, so there is no migration.

`PullRequestInfo` also carries the pull request `body`, which the reader never
interprets: the job page shows the three sections the agent wrote into it.
`pullRequestDiffTotals` reduces the same listing to `{ files, additions,
deletions }` for that page, and reports no totals when the walk was capped — the
same rule as the path guard, stated once: a partial listing is unavailable, never
rounded down and presented as the change.

## Post-merge ledger reads

`GET /repos/:owner/:name/commits?sha=<branch>&per_page=50` supplies the base
branch's recent history to the post-merge ledger (#371). `listRecentCommits`
returns `{ sha, message }` for each commit and nothing else, so the caller
recognises a revert from git's own trailer (`This reverts commit <sha>.`) rather
than from a title that merely begins with "Revert". One page is read on purpose:
the ledger only needs the history around the merges a window can see, and a
commit outside that page is simply not seen yet, not judged and skipped.

A 2xx whose body is not the array this read maps is a refused read
(`GithubError(500, ...could not be mapped...)`), not an empty history: the revert
scan must not report "no revert" from a hole (#1867). The same rule applies to
every entry (#1992): `sha` must be a non-empty string and `commit.message` must
be a string (an empty message is still a valid commit message), or the whole page
is refused with status 500 and reason `'unmappable'`. Dropping the entry would let
a nameless revert commit disappear from the ledger while the scan still looked
complete. The scan runs beside the merge row best-effort: a refused read leaves
the row un-reverted and logs `delivery revert scan failed`; it marks nothing and
emits no `delivery_reverted` event. A revert marks
`merge_commit` only when the ledger already holds that merge, so the read is
additive: an unrecorded commit, or a second scan of the same history, changes no
row and moves no clock.

## Job endpoints

These are called by the FlyBot bridge/agent, not by a browser.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/jobs/:id/context` | bearer callback secret | The job context document the bridge reads before it starts |
| GET | `/api/jobs/:id/credential` | bearer callback secret | One short-lived repository credential for the job |
| POST | `/api/jobs/:id/memory` | bearer callback secret | The memory entry the bridge writes for the job |
| POST | `/api/jobs/:id/callback` | bearer callback secret | Progress and the terminal decision the bridge reports for the job |

### `GET /api/jobs/:id/credential`

Headers: `Authorization: Bearer <callbackSecret>`

```json
{
  "token": "github_pat_…",
  "owner": "octo",
  "name": "demo",
  "defaultBranch": "main",
  "upstream": { "owner": "octo", "name": "demo", "defaultBranch": "main", "htmlUrl": "https://github.com/octo/demo" },
  "fork": { "owner": "alice", "name": "demo", "defaultBranch": "main", "htmlUrl": "https://github.com/alice/demo" },
  "isFork": true,
  "permission": "write",
  "repoRole": "maintainer",
  "autoMerge": true,
  "canReview": true,
  "canCreateIssue": true
}
```

`owner/name` is always the upstream. When the token belongs to the upstream
owner, `fork` equals `upstream` and `isFork` is false. Otherwise the agent must
push to `fork` and open the PR against `upstream`. `repoRole` is the role the
user selected for this repository; `autoMerge` is true only for an iterate job
when that role is `maintainer` and the repository auto-merge switch is on. Only
while the job is `queued` or `running`.

A `triage` job is a read-only workflow, and this response is where that is
enforced rather than described: its `token` is a GitHub App installation token
narrowed to `contents`, `issues` and `pull_requests` **read**, never the user's
`repo`-scoped OAuth token, which cannot be narrowed. When the repository has no
installation — so no narrower token can be minted — the read is refused with
`403` and a `TRIAGE_READ_ONLY_TOKEN` error instead of returning a write
credential, and the refusal is audited as `job.triage_token_unavailable`. `autoMerge`
is always false for triage.

Auto-merge only ever targets the pull request **this job produced**: the
callback's `prUrl` must be this repository's own pull request — scheme and host
equal to the recorded `upstream_html_url`/`fork_html_url` origin, or, when no
`html_url` was recorded, to the web host derived from `GITHUB_API_BASE` — and
the PR's head branch must be the job's `branch` with its base equal to the job's
base branch. The owner/name path segments are compared case-insensitively —
GitHub treats `HugoXK/fledge` and `hugoxk/fledge` as one repository — so the ref
is taken from the repository row and `canonical` is rebuilt from it; the number
must be a positive safe integer, so `pull/0` and values past
`Number.MAX_SAFE_INTEGER` are refused instead of rebuilt. A URL that does not
match, or a PR that does not belong to the job, is skipped without a merge and
recorded as `job.merge_skipped` with the specific mismatch (host, repository,
head or base).

The job state decides the automatic merge as well: for each pull request only the
newest `iterate` job for that PR may merge, and only after it has succeeded
(`created_at DESC`, `rowid DESC` as the tie-break). A queued, running, failed,
cancelled or paused follow-up therefore holds the pull request back — an older
succeeded job for the same PR never merges past its newer attempt. The scheduled
reconciler skips those PRs, and `POST /repos/:id/delivery/merge-clean` reports
them in `skipped` with the job state instead of merging them. A pull request that
is already merged is not a candidate at all: no new `iterate` job for it can
bring it back, and the bulk merge neither re-checks it nor counts it as skipped.
Each `skipped` entry carries its reason, so the operator message tells a job-state
skip apart from one where checks or branch protection refused the merge. A gate
skip also carries the family the gate took (#1567) — ownership, branch protection,
a missing required check, a pull request that is not open, or a transport failure —
and `mergeCleanMessage` prints one clause per family, with a refusal it cannot
classify still reported in the wide `未通过合并检查` clause rather than dropped. The
clauses always sum to `skipped.length`.

The ownership requirement is a fourth merge gate (#1396), and it covers exactly
the merges that go through `tryMerge`: the auto-merge loop and this endpoint's
`manualMerge` calls. `scripts/merge-clean.mjs` is not covered — that script
squashes through `PUT /repos/{owner}/{repo}/pulls/{number}/merge` itself and never
reads `review_routing`, so a clean T0/T1 tip can still be merged by it without an
owner approval. Inside `tryMerge` the gate reads the `review_routing` row recorded
for the head being merged, never the live file, and applies these rules in order:
no row at all in a repository that routes reviews refuses with
`OWNERSHIP_APPROVAL_MISSING` and the detail `routing row absent: <owner>/<name>
(<pull request url>)`, because no owner was asked to approve anything; a row whose
stored cells fall outside the written contract refuses with
`OWNERSHIP_ROUTING_UNREADABLE`, naming the column; a row whose `decided_head_sha`
is `NULL` or another head also refuses with `OWNERSHIP_APPROVAL_MISSING`, the
detail saying `row records <sha>, head is <sha>` or `head unknown (row predates
binding)`, because a decision nobody can tie to this tip is not a decision and an
older row never releases a newer tip; the pull request author is
then removed from every login the gate would require; and the token table decides
the rest. A repository that does not route reviews records no decision, so an
absent row there is not a missing decision and it keeps merging as before; turning
`reviewer_enabled` or `can_review` off releases a pull request that never got a
row, because no row is written while routing is off — the condition is "while it
stays off": `routingExpected` is recomputed at merge time, so turning either switch
back on before the merge makes the same row-less pull request refuse again with
`routing row absent: <owner>/<name> (<url>)`. It does not release a decision
already recorded — that row stays enforced, and because no new decision is written
either, the next head move leaves it stale (`row records <sha>, head is <sha>`).
Only a review job that review routing enqueues writes a fresh row: `autoQueueNextStage`
calls review routing when an iterate or verify job ends, but routing queues only
for an iterate job — `queueRoutedReview` returns for any other kind — so a verify
job writes no row. `queueRoutedReview` is the sole caller of the row writer. A routing it cannot
queue because another job holds the repository is parked, not dropped: the
decision records `review.routing_skipped` naming the holding job, the request
waits under that iterate job, and the tick's release pass replays it once the
repository is free. A replay whose enqueue is refused (for example `QUEUE_FULL`)
is retryable: the parked request waits for the next tick, no review job is
created, and the unavailable routing row written for that refused review job is
removed instead of remaining the newest decision for the pull request; only a
queued review or a terminal no-op consumes the parked request (#1937). A bare
push moves the head without writing a row, and the
other paths that start a review job — the manual `POST /repos/:id/review`, the
scheduled review scan, a plan occurrence, `resumeJob`, `retryJob` and
`releaseDueRetries` — write none either, so none of them clears the refusal; a
manual merge on GitHub is the remaining way past it.

A row whose `required_owners` are all unreachable — a login that left the
organisation, a deleted account, or a typo — is a permanent refusal, not a pending
one: nobody can post the `APPROVED` review it asks for, and the gate keeps
answering `OWNERSHIP_APPROVAL_MISSING` with the owners listed as `@login
(path:line)`, plus `; owner-overloaded (load N)` when the load also applied. The
operational answer is to re-route, so that review routing enqueues a review job
that writes a new row, or to merge by hand; waiting for the approval is waiting for
something that cannot arrive.

A refusal is recorded once per decision, not once per pass (#1521). The auto-merge
reconciler re-reads the same head every interval and reaches the same decision
again, so the ownership audit row (`job.ownership_approval_missing` and its
siblings) and its `job_events` row are written only when the head, the code or the
detail differs from what the previous pass recorded, kept in the
`ownership_refusal:<job id>:<pull request url>` setting. The pass still returns the
refusal every time, and `manualMerge` answers with the `code`, `detail` and
`fallback` the gate decided, so a deduplicated record never turns a red gate green.
The record is reclaimed, not kept by age (#1568): `cleanupOrphans()` deletes every
`ownership_refusal:` row whose job id — the first segment after the prefix, since
the url brings colons of its own — no longer exists in `jobs`, and reports the
count as `refusals` in its answer. A live job's record stays, because it is the
same-tip deduplication for the next pass.
`job.merge_skipped` and `merge.reconciled` keep their per-pass cadence: they are
the evidence the reconciler is still running.

Queue-dispatched jobs record the refusal code on `jobs.error_code` for rule loading (`RULES_INVALID`, `RULES_UNAVAILABLE`), skill bundle attestation (`SKILL_BUNDLE_HELD`, `SKILL_BUNDLE_REFUSED`) and workspace start (`BOT_MODEL_ASSIGNMENT_FAILED`, `INSTANCE_UNAVAILABLE`, `INSTANCE_NOT_READY`), keeping the loader or attestor detail in `jobs.error`; the job page and failure breakdown classify these codes instead of falling back to the unknown label (#1976). A scheduled retry refused because the platform is at its concurrency limit (`JOB_LIMIT`) stays in `retry_pending:` for a later tick (#1977), while a retry dropped by a permanent enqueue refusal writes `job.retry_dropped` to the audit log and the original job's timeline and notifies an approved user with the refusal code (#1978). A failed review-routing read reports the enqueue outcome: a refusal keeps the `routing-unavailable` row and audits `review.queue_failed`, and a queued review audits `review.auto_queued` with its actual job id (#1947). A refused discover enqueue leaves the `discover:<repo>` throttle marker untouched (#1948).

A parked retry loses its job the same way (#1714). A queued `retry_pending:` row is
a promise to a user, so the startup sweep writes the live path's own action,
`job.retry_dropped`, with a `null` actor and a detail of `<job id>: job_unavailable
sweep=startup` before it deletes the row; a live job keeps its retry and writes
nothing. The `merge_reconcile:` marker is counted in its own `reconciles` field
rather than as a `followups` drop, and the startup `orphan cleanup` log line prints
the same object with that key, so a restart that only dropped a marker is still
reported.

A parked follow-up loses its repository the same way (#1702). The release pass and
the startup `cleanupOrphans()` sweep now write the same `trigger.follow_up_dropped`
audit row: same action, `code=repo_unavailable`, a `null` actor, a detail naming the
repository and the setting key, and the `pending_followup_tries:` sibling goes with
the row. The startup sweep additionally tags its detail `sweep=startup` and drops a
key whose first segment is empty as `code=malformed_key` instead of throwing on
startup; the release pass never sees such a key, because it lists one repository's
prefix. The tries family has no retention entry, so a tries row whose repository is
gone is reclaimed even when its pending sibling was already deleted — the state a
crash between the two deletes leaves behind. A live repository's rows are untouched,
and a second sweep finds nothing to record.

The pull request author is never a required approver, because GitHub does not let
an author approve its own change. The author is excluded from every login the
gate would require — the recorded owners and the recorded substitute alike — so a
remaining owner still has to approve; when that empties the requirement it is a
recorded exemption rather than a refusal: once the merge answers, the merge audits
`job.ownership_author_exempt` as `<job id>: <token-or-none>:@<excluded login>
(<repo id>)`, where the token is the row's own fallback reason and `none` a
token-less owner row, and the routing row is left as written. That row is the
evidence the gate ran — with the author excluded a merge can complete with no
`APPROVED` review at the tip, which is also what the absent-row bug looked like. `no-rule-maintainer-fallback` with `reviewer`
`NULL` (or `''`) names nobody and needs no exclusion.

An owner decision requires an `APPROVED` review from a login the matched rule
named, compared case-insensitively, and `COMMENTED` never counts. One approval from
any owner across the union of all matched rules is enough, and a refusal quotes the
first matched rule's `path:line`. `owner-overloaded` changes nothing about who may
approve: the busy owner is still the approver, the maintainer the row records is
not a substitute, and the refusal is `OWNERSHIP_APPROVAL_MISSING` with
`; owner-overloaded (load N)` appended to the detail.

A recorded fallback lifts the requirement only when the login the row records
carries the `APPROVED` review: `owner-unavailable`, `routing-budget`, and the
three `no-rule-*` tokens — `no-rule-maintainer-fallback` (rows written before
#1523), `no-codeowners-file`, and `no-rule-matched-paths`, in which the last two
name the cause. All three accept any `APPROVED` when the row named nobody
(`reviewer` `NULL`, and also the empty string that column accepts — `loginOf`
trims it to nobody; no current writer stores `''`), and all three refuse another
login with the same `OWNERSHIP_APPROVAL_MISSING` and a detail of
`<token>:@<login> (no rule matched)`. On a lift the token is quoted in
`job.merge_ownership_fallback` (`<token>:<login>`) once the merge answers. For
these three tokens a renamed or deleted login still refuses with
`OWNERSHIP_APPROVAL_MISSING`; `OWNERSHIP_FALLBACK_NOT_APPROVED` belongs to the
other recorded fallbacks (`owner-unavailable`, `routing-budget`), whose recorded
login must itself carry the approval and cannot when it no longer exists.
`team-entry-unexpanded` never lifts. A row written when the routing read or the
enqueue failed carries `routing-unavailable` and refuses with
`OWNERSHIP_DECISION_UNAVAILABLE` — but only after the head check, which runs
first: the routing slice writes that row with `decided_head_sha` `NULL` when the
head read itself was what failed, so the common shape refuses as
`OWNERSHIP_APPROVAL_MISSING` with `head unknown (row predates binding)`. An
operator sorting refusals by code has to read the null head before the token.

Each refusal carries its own code — `OWNERSHIP_APPROVAL_MISSING`,
`OWNERSHIP_FALLBACK_NOT_APPROVED`, `OWNERSHIP_ROUTING_UNREADABLE`,
`OWNERSHIP_DECISION_UNAVAILABLE` — and a detail that
names what was missing: the required logins joined with `, ` and each written as
`@login`, followed by the matched rule as `path:line`; `team-entry-unexpanded` writes the bare token; a
fallback refusal writes `<token>:@<login>` and then the rule locator,
`(no rule resolved)` for the budget token or `(no rule matched)` for the no-rule
token; a stale decision names the recorded tip and the current head, or says the
row predates the binding; and the unreadable refusal names the column. The refusal audits the matching `job.ownership_*` action and records a
job event at step `merge`, and this endpoint re-reports it as a `gate` skip whose
message carries the same sentence. The requirement sits beside `requiredPass`; it
does not change the reviewer identity.

### `GET /api/jobs/:id/context`

Headers: `Authorization: Bearer <callbackSecret>`

Serves the exact rule or skill text recorded on that job, so a running job can
read a skill it was only told about at enqueue time:

```
GET /api/jobs/job_abc/context
                    -> {"commit": "<sha>", "files": [{"path": ".fledge/rules.md", "kind": "rule", "sha256": "…", "bytes": 1210}]}
GET /api/jobs/job_abc/context?path=.agents/skills/release-notes/SKILL.md
                    -> 200 text/plain with the recorded body and `x-content-sha256`
```

Without `path` it answers the manifest recorded at enqueue. With `path` it
serves one recorded file and refuses anything else: `400` for a path over 300
bytes or containing a NUL, `404` for a path this job did not record, `409` once
the job is no longer queued or running, `401` for a secret that is not this
job's. The body comes from `job_context_files`, never from a live read, so a
commit pushed after the job started cannot change what the job is told. Each
served file is recorded as a `job.context_read` job event with the path, and the
response is `no-store`. The endpoint is rate limited per job and caller.

### `POST /api/jobs/:id/callback`

Headers: `Authorization: Bearer <callbackSecret>`, `Content-Type: application/json`

```json
{
  "status": "succeeded",
  "branch": "fledge/fix-123",
  "prUrl": "https://github.com/octo/demo/pull/42",
  "issueUrl": "https://github.com/octo/demo/issues/41",
  "summary": "Fixed the off-by-one in the CSV splitter; added a regression test.",
  "error": "",
  "attribution": {
    "writtenBy": "Dev-1",
    "claimedBy": "Lead",
    "implementedBy": "Dev-1",
    "testedBy": "Test",
    "reviewedBy": "Reviewer"
  },
  "evidence": {
    "scope": "Fix the CSV splitter; do not change the public API",
    "acceptance": "A quoted comma stays one field",
    "testPlan": "Add a failing parser test, then a passing one",
    "testRed": "node --test tests/unit/csv.test.mjs — 1 fail",
    "testGreen": "node --test tests/unit/csv.test.mjs — 1 pass",
    "tests": "node --test tests/unit/foo.test.mjs — 12 pass",
    "checks": "CI green",
    "files": 3,
    "risk": "low",
    "rollback": "revert the commit",
    "findings": [
      { "rule": "js/path-injection", "path": "src/app.ts", "line": 120 }
    ]
  },
  "checkpoint": "implemented the parser; next: add the rejection test"
}
```

A dispatch that carries a sealed context bundle also hands the runner its hash,
and the final callback echoes it back unchanged as `contextBundleHash`:

```json
{ "status": "succeeded", "summary": "Fixed the splitter.", "contextBundleHash": "9f2c..." }
```

Fledge compares the echo with the hash recomputed from the bytes stored on the
job, not with the hash the row reports. A job whose stored bytes no longer hash to
the recorded value, or whose echo names another bundle, is recorded as a mismatch
and the job page prints it as unverified; a callback with no echo leaves the job
without a verdict rather than with a passing one. The field is optional on the
wire so an older runner keeps working, and its absence is recorded as `missing`.
The verdict is written only by a callback that is accepted: a delivery answered
with a non-2xx (already finished, timed out, not dispatched, bad branch) leaves
the stored value alone, so the job page keeps describing the accepted finish
rather than the last request that reached the row.

A top-level `branch`, when present on any callback, must be a valid branch name
and cannot name a reserved branch: the job's `base_branch`, or the repository's
`target_branch`, `upstream_default_branch` or `default_branch` when non-empty.
A callback naming one answers `400 invalid branch` and writes nothing to the
job, so a job whose base is `develop` can no longer report the repository
default as its feature branch. When the repository row is absent only the
base-branch and name checks apply.

Review jobs use `kind=review` and return `reviewScore` (0–100) instead of a
branch/PR:

```json
{ "status": "succeeded", "summary": "Reviewed 6 PRs; average 78.", "reviewScore": 78 }
```

A terminal callback may carry one `decision` instead of finishing:

```json
{ "status": "succeeded", "decision": { "question": "Ship the migration now?", "why": "It changes the schema and needs a person.", "options": ["Ship it", "Wait"] } }
```

`question` is at most 300 characters, `why` at most 500, and `options` at most
four entries of 80 characters each. The job moves to `paused` with `error` equal
to `why`, the question becomes an inbox card, and the first answer starts exactly
one retry whose goal carries the question and the answer. A second decision on
the same job is refused (`one decision per job`), a `running` heartbeat cannot
carry one, and a malformed decision is refused instead of stored.

`status` may be `running`, `succeeded` or `failed`. A `running` callback is a
progress heartbeat: it updates `summary`, `checkpoint` and optionally `branch`,
`attribution` or `evidence` without finishing the job or extending
`JOB_TIMEOUT_MINUTES`. `checkpoint` is shown on the job page and is injected
into the goal when a failed job is retried. A `plan` job writes the plan to
`summary` and must not create a branch, issue or PR; the super admin can execute it
later as an iterate job. `evidence` is stored structurally and shown on the job
detail page; the Fledge automation comment stays compact. `evidence.findings` is
the security-finding report: up to 100 `{ rule, path, line, state? }` entries,
with `rule` at most 120 characters, `path` at most 200, a positive integer
`line` and `state` one of `open`/`dismissed`. An entry that breaks any of that,
or repeats an id, is dropped and counted in `evidence.findingsDropped`; a
`findings` value that is present but not an array counts as one dropped entry,
while an omitted or `null` value means no report was given; the
ledger keeps one row per id and is described in
[security.md](security.md#security-finding-ledger-379). With
the resolved stage mode at `enforced` — the repository document first, then a
repository column that is not the compiled default, then the user default —
an iterate callback must also include `scope`,
`acceptance`, `testRed`, `testGreen` and Dev/Test attribution, and a review
callback must include a Reviewer and `reviewScore`; otherwise the job fails with
`STAGE_EVIDENCE_MISSING` and does not auto-merge. `shadow` records the same check
as an event without blocking. On
success, Fledge adds a collapsible automation block to the PR with the job,
team and the attribution steps that actually happened, so humans can see which
role claimed, implemented, tested and reviewed the change without a fabricated
"pending" row. A finished job revokes its job-scoped model token.

A callback may carry `toolEvents`, the tool calls the run made: up to 200
entries of `{ name, callId, outcome, at }` with `name` and `callId` at most 128
characters of `[A-Za-z0-9_.:-]` (a tool name is a label, not free text: the
bound keeps whitespace, `=`, `/` and other punctuation out of the span name and
the attribute, so a path, or an `Authorization` header in its usual
`<scheme> <token>` form, cannot be written there.
It is a shape check, not a secrecy check — a bare token that fits the alphabet
still passes (a header written without the space is one token and does fit), so
the bridge must not send one),
`outcome` `ok` or `error`, and `at` a real instant of the form
`YYYY-MM-DDTHH:MM:SS[.mmm]Z`, or the same with a numeric offset, which is
accepted and stored as its `Z` form (`2026-12-05T20:00:00+08:00` becomes
`2026-12-05T12:00:00Z`). The instant must round-trip: an impossible
calendar date such as `2026-02-31T00:00:00Z` (which `Date.parse` would roll to
March 3) and the `T24:00:00Z` alias are refused rather than moved to another
day, and an absent or unreadable `at` is refused too, so a tool call is never
stamped with a day the bridge did not report. A real instant in the future
(clock skew) is still read as now. Each entry becomes one `execute_tool <name>`
span in the job's
trace, a child of the stage it belongs to, carrying exactly the five attributes
[observability.md](observability.md#genai-span-and-attribute-contract) lists for
a tool call; the call's arguments and result are not part of the record. One
`callId` is one call for the life of the job: a repeated id inside one payload
is one call, and the same id in a later delivery adds no second span and the
callback answers `{ "ok": true, "duplicate": true }`, because a bridge retries a
delivery, not a call. A malformed entry answers `400 bad_tool_event: <field>`
and records nothing; `toolEvents` on a job with no stage on record — a restart
between dispatch and the callback — answers `409 no_active_stage` and writes a
`job.tool_event` job event naming `refused:no_active_stage`, so the gap is
visible instead of being attached to a stage that never existed.

A `prUrl` or `issueUrl` is stored only when it names this job's repository:
`https`, the origin `prOrigin` derives from the repository row (its
`upstream_html_url`, else `fork_html_url`, else the web host behind
`GITHUB_API_BASE`, which drops the `api.` label and any path) and the path
`<owner>/<name>/pull/<n>` or `<owner>/<name>/issues/<n>`. That is the same
origin rule the merge path uses, so the accepted host is never a literal
`github.com`. A present value that cannot be placed is treated as no link
(`pr_url`/`issue_url` become `NULL`) and the callback still answers
`200 {"ok":true}`, because a `400` would make the bridge retry the same delivery
forever; a field that is absent leaves the stored value alone. An accepted link
is stored in the canonical form the merge path compares — `https://<host>/
<owner>/<name>/<kind>/<n>` — so a trailing slash, a query string or a fragment
never becomes a second identity for one pull request (#1691). Rows written before
that rule are not migrated: the merge readers match the six legal shapes with a
constant-size probe — the canonical form, its trailing slash, and a query or
fragment with or without that slash — and `updateJobsPrState` writes a
`job.pr_state_unmatched` audit line when all six miss, so a silent non-match is a
visible record. Only a transition (`merged`, `closed`) may write that line: the
same function runs for every `pull_request` webhook, and a human PR's `opened` or
`synchronize` event cannot have had a local job, so auditing those would be
unbounded noise in the shared chain (#1707). The line is written once per link
and state: a webhook redelivery, or the console retry of a failed delivery,
repeats the same miss without appending a second row, because the chain records
the fact and not the delivery (#1707).

A review callback's `followUps` list is held to the same rule, and there the
refusal is a `400`: the list is the only copy of the reviewer's request, because
the job is terminal as soon as the callback is accepted, so a dropped entry
cannot be recovered by a later read. The whole callback answers `400` and
nothing is written — no fingerprint, no decision, no parked row — when the field
is present but not an array (`followUps must be an array`), when an entry is not
an object (`followUps[<i>] must be an object`), or when an entry's `prUrl`
cannot be placed in this repository (`followUps[<i>].prUrl must be a pull
request URL in this repository`). A corrected payload can then be retried
against the same job, and a list of one valid and one invalid entry parks
neither. An absent field and `[]` both still finish the job and park nothing.
`followUps[].branch`, and a `baseBranch` when present, must pass the same
branch-name rule as the top-level `branch`: an entry that fails refuses the
whole callback with `400 invalid follow-up branch: followUps[<i>].branch` (or
`.baseBranch`). A list longer than ten usable entries is refused the same way,
with `400 too many follow-ups: followUps[<i>] and later (at most 10)` naming the
first index the caller has to drop; ten entries are still accepted, and the cap
is checked after the entries before it so a bad early entry keeps its own
refusal.

A follow-up's head is a commit. `followUps[].headSha` is used only when it is a
full lowercase 40-hex commit; otherwise Fledge reads the pull request's head from
GitHub, and a request whose head still cannot be read is parked without one —
never with the review job's id or any other stand-in. The parked row is replayed
by the next release pass once the head resolves; until then the review has
queued no fix, and no revision counter is charged, because the per-head cap is
keyed by the commit.

### Callback idempotency

A terminal callback is keyed by the state transition, not by a delivery id.
Fledge normalises the report and stores a fingerprint of it on the job, so the
answer distinguishes a replay from a contradiction:

- the delivery that wins the transition (`queued`/`running` → `succeeded`/`failed`)
  runs the side effects exactly once: the review follow-up enqueue, the
  work-item move and the auto-merge;
- replaying the same report after the job finished answers
  `200 {"ok":true,"duplicate":true}` and writes no second event, notification or
  merge;
- a contradicting report (a different `prUrl`, a later `failed`, …) answers
  `409 {"error":"job already finished"}` and changes nothing;
- a terminal report that arrives after `JOB_TIMEOUT_MINUTES` (default 90) answers
  `409 {"error":"job timed out"}`: the reaper owns that decision, so a late
  success does not rewrite a timed-out run. The bridge does not retry a 409, so
  that result is lost by design — see `bridge/README.md`;
- a heartbeat (`{"status":"running"}`) is accepted only for a job that is
  already `running`. For a `queued` job it answers 409 and does not refresh
  `last_callback_at`, because a heartbeat may not promote a row that no worker
  has been dispatched for;
- a payload rejected with 400 (bad branch) does not refresh `last_callback_at`
  either.

Heartbeats extend the stall window (`JOB_STALL_MINUTES`, default 30) but never
the hard timeout (`JOB_TIMEOUT_MINUTES`, default 90), and they never rewrite
`started_at`. A credential read after the job finished still answers 409.

## Model gateway

OpenAI-compatible; base path `/v1`.

Every gateway route answers three stable failure shapes before it does any work:

| Status | `error.type` | When |
|---|---|---|
| `401` | `invalid_api_key` | no `flg_` token, an unknown hash, a revoked token, an expired `expires_at`, or a token whose user is not approved |
| `403` | `insufficient_scope` | a live token whose `scope` is not `gateway`; `last_used_at` is not written, so a refused token leaves no trace |
| `403` | `invalid_job_token` | a token whose name claims `job:<id>` but whose `kind` is not `job`, or whose job belongs to another user; decided before the upstream call, so a forged name spends no quota |
| `429` | `rate_limited` | the per-token or per-IP limiter refused the request |

Neither refusal echoes the token. A personal token always carries an `expires_at`
(#355); only an operator token created by an admin may be minted without one, and
`PAT_EXPIRY_DAYS` (default 90) sets the default lifetime.

A chat call records its model and its cost on a job only when the token's `kind`
is `job` and the job belongs to the token's user (#481). The `job:` prefix in the
name is a label, not the binding; a token that claims a job it does not own is
refused with `invalid_job_token` before the provider is called.

### `GET /v1/models`

```bash
curl -H "Authorization: Bearer flg_…" http://localhost:8080/v1/models
```

### `POST /v1/chat/completions`

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer flg_…" \
  -H "Content-Type: application/json" \
  -d '{"model":"your-model","messages":[{"role":"user","content":"hi"}],"max_tokens":64}'
```

The request body must be a JSON object. A valid JSON scalar or array (`"text"`,
`[]`, `7`, `true`, `null`) is refused with `400` `invalid_request` before any
provider call or quota-ledger write; authentication and rate limiting still run
before that check.

`stream` is an optional boolean. When omitted or `false` the response is a
non-streaming JSON answer; when `true` the gateway returns server-sent events.
Any other type (`"true"`, `"false"`, `1`, `0`, `null`, an object or an array) is
refused before model resolution or any upstream call with `400`:

```json
{"error":{"type":"invalid_request","message":"The stream field must be a boolean."}}
```

Response headers include:

- `x-fledge-quota-remaining-cny`
- `x-fledge-top-up-url`

When the platform quota is exhausted:

```json
{
  "error": {
    "type": "quota_exhausted",
    "code": "FLEDGE_QUOTA_EXHAUSTED",
    "message": "平台额度已用完，请到 Settings → Model 配置你自己的模型 API 后继续。",
    "quota": { "initialCny": 1, "usedCny": 1.0002, "remainingCny": 0 },
    "settingsUrl": "https://fledge.example/settings"
  }
}
```

Status code: `402`.

## Health

`GET /healthz` → `{ "ok": true, "service": "fledge", "version": "0.2.4", "time": "..." }`.

That is the whole public answer. `commit` (12-character short sha) and `builtAt`
(UTC build stamp) are served only to a caller presenting
`Authorization: Bearer <METRICS_TOKEN>`, or to a loopback caller in a
non-production build with no token configured — the same rule `/metrics` uses,
and the same reason: the live commit is a deploy-timing oracle for anyone who can
ask it. With the bearer the payload grows two fields:

```json
{ "ok": true, "service": "fledge", "version": "0.2.4", "commit": "0123456789ab", "builtAt": "2026-11-10T00:00:00Z", "time": "..." }
```

`commit` and `builtAt` are always present *for an authorised caller*; a build that
carried no stamp answers `"unknown"` for both. A caller without the credential
gets no key at all rather than `"unknown"`: `unknown` means "this build carries no
stamp", so reusing it for "not authorised" would make an unstamped production
build and a denied caller indistinguishable. The status stays `200` for every
caller — a liveness probe is never refused. The values above are illustrative;
read the real ones from the running service.

### `GET /readyz`

Public, and answerable without a token, because a readiness probe that needs a
credential fails when the credential does. The body is:

```json
{ "ok": false, "db": true, "instances": { "ready": 2, "failed": 0, "total": 2 }, "clock": { "skewSeconds": 1680, "measuredAt": "2026-11-15T21:14:02.000Z", "thresholdSeconds": 120, "state": "fail", "source": "github" } }
```

`instances` counts the per-repository instances the database knows about.
`clock.skewSeconds` is the last measured difference between this process's clock
and GitHub's `Date` header, in seconds, positive when the process is ahead.
`clock.skewSeconds` is `null` — never `0` — when no measurement has succeeded:
an unconfigured App, an unreachable GitHub, or a `Date` header that cannot be
parsed leaves no reading, and `0` would claim a clock that was verified to be
right. `clock.source` is always present and names where the number comes from
(`github`), the only source there is; when `skewSeconds` is `null` it still
says where the measurement would have come from, so a client never has to
handle a missing key. The route reads the stored measurement and makes no
GitHub call of its own, so a health probe cannot turn into traffic against the
API, and an outage cannot make readiness flap. An operator watches an absent
`fledge_clock_skew_seconds` series as "not measured", not as "aligned" (see
[`docs/deploy.md`](deploy.md)).

`clock.state` is the decision the measurement supports, and `ok` in the body
follows it:

| state | meaning | response |
|---|---|---|
| `not-configured` | this deployment has no GitHub App, so nothing is measured | `200` |
| `ok` | measured at most 15 minutes ago and within `thresholdSeconds` | `200` |
| `unknown` | never measured, or the last reading is older than 15 minutes | `200`, except a configured App that has never measured after 15 minutes of uptime: **`503`, `ok:false`** |
| `fail` | the last measurement is outside `thresholdSeconds` | **`503`, `ok:false`** |

`clock.thresholdSeconds` is `CLOCK_SKEW_FAIL_SECONDS` (`src/repos/app.ts`), the
same `120` the `FledgeClockSkewHigh` alert fires on, and `clock.measuredAt` is
when the reported reading was taken. `not-configured` stays `200` on purpose: a
deployment without an App is not a clock verdict. A merely stale `unknown` also
stays `200`, because a GitHub outage is not a clock verdict either. The one
`unknown` that fails is a configured App that has never measured a clock in a
whole reuse window — there the guard never ran, so `503` says so until a
measurement succeeds, and the scheduler's tick takes that reading on its own. In `fail` the platform also refuses work — `Jobs.enqueue` answers
`CLOCK_SKEW` before any job row is written, counted as
`fledge_admission_rejected_total{reason="clock_skew"}` — and the App JWT refuses
to sign (`CLOCK_SKEW_EXCEEDED`), where `unknown` refuses with
`CLOCK_SKEW_UNVERIFIED`.

The measurement itself lives on the GitHub App client
(`src/repos/app.ts`): `measureSkew()` reads the `Date` header of one
unauthenticated `GET /rate_limit`, records it, and leaves the last successful
reading untouched when the request fails, the header is missing, or its value is
present but unparseable (a rewriting proxy) — an unparseable header used to hand
`NaN` to `iat`, and it never replaces a real reading now. `clockSkewSeconds()`
returns that stored reading and `clockState()` turns it into the state above.
The App JWT refreshes the same figure at most every five minutes and signs only
from a reading inside the 15-minute window, so a failed refresh can no longer
keep a stale correction signing.

## Conventions

- JSON errors always have `error.type` and `error.code`.
- Browser form errors redirect back with `?error=`; API errors use HTTP status.
- All timestamps are ISO-8601 UTC.
- Money in the API is CNY unless the field says `usd`.

## Model providers and issue commands

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/settings/providers` | approved + CSRF | Add a provider; HTTP/private URLs need the per-user permission or the global flag |
| POST | `/settings/providers/:id/update` | approved + CSRF | Update a provider; existing models are re-tested through the use-time URL guard before saving |
| POST | `/settings/providers/:id/delete` | approved + CSRF | Delete a provider and its models |
| POST | `/settings/providers/:id/discover` | approved + CSRF | Read the provider's `/v1/models` list from Fledge through the use-time URL guard; malformed entries are skipped, IDs are trimmed, truncated to 120 characters, de-duplicated and stripped of blanks before the 100-model cap; a 3xx is refused and never followed |
| POST | `/settings/providers/:id/models/bulk` | approved + CSRF | Trim and test up to 100 distinct selected discovered models before saving; an empty ID or more than 100 selections rejects the whole batch |
| POST | `/settings/providers/:id/models` | approved + CSRF | Run a 1-token test from Fledge through the use-time URL guard and save the model only on success; an ID that already exists for the provider after normalization is refused without a test, save or audit write; there is no `/settings/model` form post |
| POST | `/settings/providers/:id/models/:modelId/delete` | approved + CSRF | Delete a provider model; the model must belong to the provider in `:id` |
| POST | `/admin/users/:id/private-models` | superadmin + CSRF | Grant or revoke the private/HTTP model permission for a user |

Issue comments from `OWNER`, `MEMBER` or `COLLABORATOR` accounts can run
`/fledge status`, `/fledge plan`, `/fledge approve` or `/fledge fix`, plus the four
job verbs `/fledge retry`, `/fledge pause`, `/fledge resume` and `/fledge cancel`.
Commands are deduped by comment id and reply on the issue. `/fledge approve` is
maintainer-only.

The job verbs act on the job attached to the issue's work item and never create a
work item: `retry` re-queues the latest finished job (resuming its pull request
when it has one), `pause` and `cancel` act on the queued or running job, and
`resume` creates the resumed job from the paused one. A verb with no matching job
refuses in the thread instead of starting one. Each one calls the same service
action as the console, so it writes the existing audit action (`job.retried`,
`job.paused`, `job.resumed`, `job.cancelled`) and the same job-timeline event; the
pause and cancel replies report what the stop path actually did — how many live
sessions were stopped, how many were asked to stop at the next safe point, that no
live session was reachable, or that the stop could not be delivered — so they never
claim a send that did not happen. The job is looked up by its work item, so an item
whose job is older than the repository's newest twenty is still found.


### Unreadable responses are refusals

The reads this section names in `src/repos/github.ts` treat a 2xx whose body is
not the shape they map as a failed read, not as an empty answer: an empty page,
an empty directory and "no commit status" are answers a caller cannot tell from a
short read. The shared transport refuses a non-empty 2xx body that is not JSON
with `GithubError(500, 'GitHub response body could not be parsed as JSON;
refusing to map an unreadable 2xx response', 'unmappable')` instead of letting a
native `SyntaxError` escape (#2054); an empty 200 still maps to `{}`, and non-2xx
handling and retry behavior are unchanged. The App-JWT transport applies the same
rule to `getApp`, `listInstallations`, `getInstallation`, `installationToken`,
`ephemeralToken` and `installationRepos` with
`GithubError(500, 'GitHub App response body could not be parsed as JSON; refusing
to map an unreadable 2xx response', 'unmappable')` (#2068); its empty 200 still
maps to `{}` and valid JSON, including a literal `null`, is returned unchanged.
`getBranch` (`GET /branches/{branch}`)
refuses a body that names no
commit instead of letting a raw `TypeError` escape (#1871); `listDirectory`
(`GET /contents/{path}`) refuses a body that is not a listing instead of
returning `[]`, while `404` still means "not found" (#1870); `getCombinedStatus`
(`GET /commits/{ref}/status`) requires both a `state` string and a `statuses`
array, because the two merge-gate call sites only refuse when `count > 0` and an
unreadable body must not read as "no statuses" (#1869); a 2xx `null` or other
non-object body is refused by these guards before any property access: `getBranch`
and `getCombinedStatus` keep their existing messages, and `listCheckRuns` returns
no page data so `collectMergeInput` raises the page-level `check run list page 1
could not be mapped` refusal (#2069–#2071); and `getRepoFile`
(`GET /contents/{path}`) encodes every path segment, so `#` and `?` in a filename
cannot truncate the path (#1868). The same rule covers the list walks `listTags`,
`listRecentCommits`, `listMergedPullRequestsSince`, `listOpenPullRequests` and
`listWorkflowRunsForRef`: an unmappable page throws `GithubError(500, '<label>
... could not be mapped ...')` instead of ending the walk as `complete: true`
(#1867). Two reads that the duplicate preflight and the review routing depend on
follow it too: `listMergedPullRequests` (`GET /pulls?state=closed`) refuses a page
it cannot map instead of reporting the history complete, and `listPullRequestFiles`
(`GET /pulls/{number}/files`) refuses instead of reporting a complete change with
zero paths.

Entry-level mapping is held to the same rule where dropping a row would turn a
short list into an answer (#1971, #1972, #1992, #1993, #1997). `listWorkflowJobs`
refuses a job entry whose `id` is not a positive integer, so a malformed failed
job cannot make a run look green and produce a draft. `listWorkflowRunsForRef`
refuses a run entry whose `id` is not a positive integer or whose `head_sha` is not
a non-empty string before `mapWorkflowRun` can turn it into run 0 or a filterable
empty ref. `listRecentCommits` refuses a commit entry whose `sha` is empty or not a
string, or whose `commit.message` is not a string. `listOpenPullRequests` refuses a
pull entry whose `number` is not a positive safe integer; when `html_url` is
missing or empty its fallback URL is built from the web origin behind
`GITHUB_API_BASE` (the same `api.`-label and path rule the merge path uses), never
from a literal `github.com`. `listTags` refuses an entry whose `name` or
`commit.sha` is not a non-empty string (`tag list page <page> could not be mapped;
refusing to drop a tag from the list`, #2029) instead of dropping it, and reads at
most ten pages of 100; a tenth full
page is refused as `tag list is incomplete after 10 pages`, because completeness
cannot be proved without an eleventh request. Empty arrays and entries with legal
ids but missing optional fields still map, so these refusals do not turn valid
short lists into errors. The #2030–#2033 and #2035 bundle extends that entry rule
to the remaining walks: `listUserInstallations` requires a plain object with a
positive safe integer `id`; `listReviews` requires a non-empty string `state` and,
when present, an object `user` and a string or null `submitted_at`; `listCheckRuns`
requires non-empty string `name` and `status` and a string or null `conclusion`;
`listMergedPullRequests` and `listMergedPullRequestsSince` require a positive
safe integer `number` before skipping a closed-but-unmerged pull; `listMergedPullRequestsSince` also requires a present `labels` field to be an array of objects with a non-empty string `name`, refusing the page instead of silently dropping a label, while a missing field still maps to `[]` (#2072); `listPullRequestFiles`
requires a non-empty `filename`, a non-empty `status` when present, non-negative
safe integer `additions`/`deletions` when present and a string `patch` when
present; and `listDirectory` requires non-empty string `name` and `type`.

The error class is the module's existing one, so the callers'
existing catches turn each case into a named refusal rather than an unhandled
crash. `getContentAtRef` (`GET /contents/{path}`) refuses a 2xx object that is not
a Contents body instead of returning `null` (a directory listing still maps to
`null`, since the path holds no file); `404` still means "not found" (#1889). A
`file` body whose `content` is not a string, whose non-absent `encoding` is not
`base64`, or whose present `sha` is not a non-empty string or present `size` is
not a non-negative safe integer is refused as unmappable instead of read as an
empty file (#2052). Three rules keep a corrupt body from becoming rule text:
a `base64` `content` is validated before decoding — standard alphabet, length and
padding, with GitHub's line-wrapping newlines stripped — instead of being decoded
to empty or partial content (#2110); invalid UTF-8 bytes (and lone surrogates on
a non-`base64` body) are refused instead of decoded to replacement text (#2113);
and a present `size` must equal the mapped body's actual byte length, the decoded
bytes for `base64` or `Buffer.byteLength(content)` otherwise, so an understated
size cannot bypass the rule/skill ceiling (#2112). `size` stays the decoded byte
count and a missing `size` keeps the body-length fallback.
`compareCommits` (`GET /compare/{base}...{head}`) and `getBranchProtection` (the
`contexts` of `GET /branches/{branch}/protection`) are part of the same
contract: an unmappable body throws instead of mapping to an empty answer
(#1901, #1887). The same rule covers the repository payload mappers in
`src/repos/payloads.ts`: `mapRepo` refuses a repository body whose `owner.login`
or `name`/`full_name`/`default_branch`/`html_url` is not a non-empty string
(`getRepo` and `createFork`, #2050); `createPullRequest` refuses a `POST /pulls`
body without a positive safe-integer `number`, non-empty strings, valid
`head`/`base` and boolean `draft`/`merged` (#2039); `getRepoFile` refuses an
unreadable 2xx object instead of returning `null` while a directory array keeps
its `null` and 404 meaning (#2042); `createAnnotatedTag` requires a non-empty
string `sha`, and `createTagRef` requires a `ref` equal to the requested ref
and rethrows its `unmappable` refusal instead of returning `{ ok: false }`
(#2045); and `issueIsClosed` accepts only `state: 'open' | 'closed'` (#2046).
The same contract covers identity, installations, releases and the gate writes:
`getViewer` refuses a `/user` body without a non-empty string `login` and
positive integer `id` (#2037); `listInstallations` and `getInstallation` refuse
an installation entry without its id, account and repository selection (#2036);
`mapRelease` refuses a release payload without a legal `id`, `tag_name`,
`html_url` and boolean `draft`/`prerelease` (#2038); and `mergePullRequest`,
`createBranch` and `putFile` refuse an unreadable 2xx write answer instead of
reporting a refused merge or a fabricated branch/file (#2043, #2044).

Four more reads refuse a 2xx body they cannot map instead of answering a smaller
one (#1878–#1882). `installationRepos` throws `could not be mapped` when a
repository page carries no `repositories` array rather than ending the walk on
an empty page, so an installation that holds repositories is never answered as
`[]`; `total_count` stays optional because the length-based stop is the contract
for a page that omits it. `getRepoFile` and `getContentAtRef` refuse an
`encoding` other than `base64` with a non-zero `size` — the shape GitHub uses for
a file over 1 MiB — with `<path> is <size> bytes; the contents API returned no
base64 content` instead of decoding it to empty content; a real zero-byte file
still reads as empty. `getPullRequest` throws `could not be mapped` when
`head`/`base`, the required strings or the `mergeable`/`draft`/`merged` shapes
are missing or wrong, so a truncated body is a refusal instead of a `TypeError`
or a guessed `false`. `compareCommits` throws `could not be mapped` when `status`
is not one of the four compare values or `ahead_by` is not a non-negative
integer, so `temporalDelta` records the delta as partial rather than complete.

`GithubError` carries a machine-readable `reason`: `'unmappable'` on every
`could not be mapped` throw site in `src/repos/github.ts`,
`src/repos/listEntries.ts` and `src/repos/payloads.ts` (48 sites total), `'http'`
by default for non-2xx transport failures, and `'network'` reserved for a future
wrapped fetch failure. Callers branch on `reason`, never on message text. On
`/repos/{id}/ci-gate` the five reads share one catch boundary: an `'unmappable'`
error marks that read in `CiGateInput.unreadable` and the affected finding row
renders `unknown` on a 200 page; every other error (`'http'`, raw fetch errors)
is rethrown unchanged and still reaches the generic 500 page. The five
`unreadable` kinds are `workflows`, `workflow-files`, `protection`,
`merged-pulls` and `check-runs`; one bad workflow file makes the whole workflow
segment unknown, and an unreadable merged-pull or check-run read suppresses both
the "nothing merged" and "all carried a successful check" sentences (#1889).

### Release management calls

`GithubClient` lives in `src/repos/github.ts`; the REST payload shapes and the
`mapRepo` / `mapWorkflowRun` / `mapRelease` functions that turn them into the
client's return types live in `src/repos/payloads.ts` (#1355), so an endpoint's
payload is read in one place and its transport in another. The `Link` header
parser and the page loop behind it (`nextPagePath`, `collectPages`) live in
`src/repos/githubPages.ts` (#1748), so both clients follow one copy of the walk
instead of growing two that can drift apart.

`GithubClient` carries the release writes and reads used by `src/releases/release.ts`:
`commitExists` (`GET /commits/{sha}`, `false` on 404, so a hand-typed SHA is a
named refusal instead of a crash), `listTags` (paginated tags with their commit; an unmappable page, a malformed entry or a tenth full page is a refusal, #1972, #2029),
`compareCommits` (status and `ahead_by` for `GET /compare/{base}...{head}`),
`getRepoFile` (one file at a ref, every path segment percent-encoded, `null` on
404), `createAnnotatedTag`
(`POST /git/tags`, `object` = the confirmed commit) and `createTagRef`
(`POST /git/refs`). `createTagRef` returns `{ ok: false, status, message }` when
the ref is refused instead of forcing it; a 422 becomes the `tag_exists` refusal,
while any other status becomes the fixed `the tag reference was refused by GitHub
(HTTP <status>); nothing was moved or deleted`, so no upstream body text reaches
the page. A 422 from `createAnnotatedTag` is the `target_missing` refusal rather
than an exception. No call here updates or deletes a ref.

The readiness view adds two more reads and one additive field. `getCommitMeta`
(`GET /commits/{ref}`) returns one commit's SHA and committer date, and `null`
only on 404, so a tag that stopped resolving becomes a named "could not read"
instead of an exception; a malformed 2xx commit payload is refused as unmappable
rather than read as a missing commit (#2051). `listMergedPullRequestsSince` pages `GET /pulls?state=closed` in
`updated_at` order, keeps only entries merged at or after one instant and carries
their labels, refuses a page it cannot map, and reports
`complete: false` only when the page cap was reached while every row seen was
still inside the window: a pull request merged before the window can appear on an
early page after a comment, so the filter runs per entry rather than stopping at
the first old row. `listDirectory` also returns each
entry's blob `sha`, which is how a `changelog.d` fragment that was edited is told
from one already released.

Workflow tracking uses bounded reads and one draft-only write:
`listWorkflowRunsForRef` (up to three pages of `GET /actions/runs?branch=<tag>`,
so other workflows cannot push the tag's run out of the window; a run entry
without a positive integer `id` or a non-empty string `head_sha` is refused as
unmappable rather than filtered away, #1997),
`listWorkflowJobs` (up to three pages of `GET /actions/runs/{id}/jobs`; the
client default stays at two, so the tracker and the failure-log intake both ask
for three explicitly — a job that failed on page 3 of a 300-job run is still that
run's reason; an entry without a positive integer `id` is refused rather than
dropped, #1971),
`getReleaseByTag` (`GET /releases/tags/{tag}`, `null` on 404), `createRelease`
(`POST /releases`, `draft` fixed `true`, so this client cannot publish) and
`updateRelease` (`PATCH /releases/{id}`). Only a run whose head is the tag commit
and whose path is the release workflow can produce a draft; a tag without such a
run is `run_missing`. The tracker reads an existing Release before the run: the id
the row recorded is `draft_exists` while it is a draft and `draft_published` once
the human publishes it, and every other Release is `external_release` and is never
duplicated.

`POST /repos/:id/release` (owner only, CSRF) redirects to
`/repos/:id?release=1&refused=<reason>` on a refusal and
`?release=1&tagged=<tag>` on success; a re-tag of a name that already has a
`repo_releases` row updates that row and adds `&retagged=1` so the page says the
tag already existed and the record was updated. The page renders whichever
outcome is present above the form. The first workflow observation is recorded
against the same row, and
`POST /repos/:id/releases/:releaseId/check` (owner only, CSRF, maintainer role)
repeats it, then redirects to `?release=1&checked=<message>`. The check may
prepare a draft Release; it never publishes, reruns, deletes or moves anything.

`POST /repos/:id/releases/:releaseId/analyze` (#546 slice 4) is that read's
read-only sibling: owner only, CSRF, maintainer role, redirecting to
`?release=1&notice=<message>` or `?release=1&error=<sentence>`. It explains the
failed run the row recorded: at most two failed jobs, 40 lines and 4,000
characters of each log, ANSI stripped and the whole log redacted before the
excerpt is cut, stored in `repo_releases.analysis_json`. It changes no release
state and never reruns a workflow — a row with no recorded run, a run still
running or concluded anything but a failure, a run with no failed job and an
unreadable log are each a sentence on the page.

The credential is a short-lived installation token minted outside the cache, not
the repository's cached one. `GithubApp.ephemeralToken`
(`POST /app/installations/{id}/access_tokens`) takes `permissions` plus an
optional `repositories` narrowing; the analysis asks for exactly `actions: read`
and names the one repository, which covers the two endpoints it touches —
`GET /actions/runs/{id}/jobs` and `GET /actions/jobs/{id}/logs` — and nothing
wider. `GithubApp.revokeToken` (`DELETE /installation/token`, authenticated with
that token rather than the App JWT) revokes it when the read ends and returns
`false` instead of throwing, so a failed revocation is recorded beside the result
rather than swallowing the answer. `analyzeReleaseRun` asks for the token only
after its own refusal check, so a green or running row costs no credential at
all, and a repository without a GitHub App installation is refused as
`ANALYSIS_READ_ONLY_TOKEN` instead of being read with a wider user token.

The draft body is built from the release range (#546 slice 3), not from a fixed
sentence: `compareReleaseRange` reads `GET /compare/{previous tag}...{target SHA}`
for its commits and `listMergedPullRequestsSince` supplies the merged pull
requests, each carrying the `merge_commit_sha` the range is matched against. A
pull request counts only when that merge commit is in the compared commits, so a
pull request merged before the previous tag is absent however recent its merge
date looks; its merge commit is then not printed again as a bare commit, so every
source appears exactly once. `total_commits` greater than the returned commits,
or a pull-request walk that hit its page cap, marks the notes partial and the body
says so instead of describing a smaller release. A compare body that carries no
`commits` array, or whose `total_commits` is not a non-negative safe integer or
is smaller than the returned commits, is a failed read rather than an empty range
(#1888, #2111): the fallback to `commits.length` made "the range was read whole"
true by construction, and an impossible count made the completeness test true, so
it is refused and no draft is written from it. A
commit entry that is not a plain object with a non-empty string `sha`, or whose
non-null `commit` is not an object or whose present `commit.message` is not a
string, is refused rather than dropped (#2053), so a short mapped range cannot be
written as the whole release.
The range is read only at the moment a draft is about to be written: a running,
failed or already-released run costs no compare, and a failed read keeps the
placeholder body rather than losing the Release. The exact sources are stored in
`repo_releases.notes_source_json` and the repository page lists them with their
links.

### `GET /repos/:id/release-readiness`

Owner only; no CSRF, because nothing is written. It answers whether a connected
repository can be released before a version is typed, using only GETs on the
installation token Fledge already holds — no tag is created, no Release is
prepared, and no token with release scope is requested. The server-rendered page
names the latest SemVer tag reachable from the default branch and its commit time
(the highest tag is compared first, bounded to eight `compare` probes; running out
of probes is reported as no answer rather than as "no previous tag"), the commits
since that tag, the pull requests merged since it with how many are features (an
`enhancement` or `feature` label, else a `feat` conventional title prefix, with
the page naming which rule counted each one), and the `changelog.d` fragments
present at the head with a blob the tag does not have.

A release that would not go ahead is reported with the three version-independent
refusals — `missing_gate`, `missing_release_workflow`, `no_new_commits` — printed
verbatim from `releaseRefusals`, the same table `planRelease` reads, so the page
and `POST /repos/:id/release` cannot state different reasons for the same facts.
`tag_exists` and `not_higher` stay on the write path because they need a requested
version. A merged count cut by the page cap says the count may be higher, and an
unreadable default branch, an undetermined previous tag or a failed GitHub read
renders "the repository state could not be read" instead of inventing a ready or a
refused repository.

The shared table keeps the sentences identical, not the list of checks. A
version-independent blocker added to `planRelease` later must be added to
`releaseReadiness` too; until it is, the page would predict ready where the write
path refuses. The tag route is authoritative — the page is a read-only
prediction — and the test asserts the three codes that exist today.

### `POST /repos/:id/release-readiness/tag`

Owner only, CSRF, maintainer role: the one write on the readiness page, and the
only thing it creates is an annotated tag. The form carries `version`, the 40-hex
`head` the page rendered, and `confirm=1`. The route **re-reads the default
branch immediately before it writes**, and a head that is not the one the form
carried is refused as `branch_moved`, naming both commits — because a tag is
never moved or deleted, so a stale target costs a version rather than a retry. A
version that fails `planRelease` is refused in that plan's own words, including
the suggested next version. A 403 or 404 from the ref write is refused as
`tag_scope_missing`, saying the installation needs `Contents: write`; the 422
race stays `tag_exists`; no upstream GitHub body text reaches the page. The
outcome travels to the page as a one-shot flash — "tag created" or the refusal —
and never as a query string. Nothing else is written: no Release object, no draft
notes, no workflow dispatch and no token beyond the repository's installation
token. The draft body's range notes are slice 3 of #546 and are written by the
tracking route above, not here.
