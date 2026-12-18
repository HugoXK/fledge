# Observability and operations

## Metrics

`GET /metrics` exposes Prometheus text format. A production process refuses to
start unless `METRICS_TOKEN` is set; with a token, send
`Authorization: Bearer <token>`. The token is read from that header only — a
`?token=` value is not accepted, because a URL ends up in proxy access logs,
browser history and `Referer` headers — and it is compared in constant time.

Outside production an empty `METRICS_TOKEN` leaves `/metrics` loopback-only: a
local shell keeps working without configuration, and a public peer never does.
"Loopback" means the peer the configured `TRUST_PROXY` hop saw, so a
client-supplied `X-Forwarded-For` cannot make a public request look local. Name
the proxy hop in `TRUST_PROXY` (see `docs/deploy.md`); the default is the
loopback list for the direct-nginx path.

Test evidence is also checked against the PR check runs: a claimed green test with a failing test check is contradicted and blocks auto-merge.

Core series:

- `fledge_http_requests_total{method,route,status}` and
  `fledge_http_request_seconds`
- `fledge_db_query_seconds{statement}` — every `Store` read/write through one
  timer, labelled with a generated verb-and-table name (`select:jobs`,
  `insert:quota_ledger`, `pragma:user_version`). The label never carries SQL text,
  a parameter, a row body or a token; cardinality is bounded by the schema. A
  statement at or above `SLOW_QUERY_MS` (default 200) also enters the bounded
  in-process slow-query ring.
- `fledge_jobs_total{status,kind}`, `fledge_job_seconds`,
  `fledge_job_queue_seconds`, `fledge_job_output_total`, `fledge_jobs_active`,
  `fledge_jobs_queued`
- `fledge_automation_idle_with_work_seconds{repo}` — how long a repository has
  had ready work with no active job. The series is **absent** when the repository
  is not waiting, so an empty panel means "nothing is idle", not "the scheduler
  is silent".
- `fledge_automation_dispatch_latency_seconds{kind}` — seconds from ready work
  to a dispatched job, so a near-zero reading means "the next item started at
  once" — the reading a successful work job should now give (#801) — and a
  15-minute one means a run that did not succeed held it. It keeps the default
  bucket list like every other histogram, and `FledgeDispatchLatencyHigh` pages
  on its p95 above 900s. The console prints the mean in milliseconds.
- `fledge_automation_blocked_total{reason}` — ready work that did not start, by
  reason (`cooldown`, `failure_backoff`, `active_job`, `instance_not_ready`,
  `user_not_ready`, `quota`). A failure shows `failure_backoff` instead of a
  dispatch, and a repository that is merely throttled shows `cooldown` — so a
  `cooldown` on a repository whose last work job succeeded means something other
  than the success wait held it.
- `fledge_queue_depth`, `fledge_lease_expired_total{kind}`,
  `fledge_admission_rejected_total{reason}`, `fledge_meta_issue_total`,
  `fledge_auto_merge_candidates`, `fledge_ops_alerts_open`
- `fledge_job_lease_age_seconds` — the age of the oldest lease the platform
  still holds, published on each scheduler tick. The series is **absent** when no
  lease is live, so an empty panel means "no live lease", not "the scheduler is
  silent". The `/admin/metrics` automation card names the job, kind and
  repository behind the reading.
- `fledge_job_lease_renew_failures_total{kind}` — a live job's heartbeat renewal
  was refused because the lease moved; a terminal row releasing its lease is the
  normal end and is not counted. The reaper's own count is
  `fledge_lease_expired_total{kind}`, which counts the terminal `reaped`
  attempt.
- `fledge_retries_total{kind}`, `fledge_merges_total{result}`,
  `fledge_path_guard_blocked_total`, `fledge_verification_failed_total`
- `fledge_gateway_requests_total{tenant}` — only while
  `GATEWAY_TENANT_METERING=on`: authenticated gateway requests as
  `tenant="user:<id>"` and, for a repository token, `tenant="repo:<id>"` on the
  same request. With the switch off the series is absent, because nothing was
  metered.
- `fledge_notification_outbox{status}` — queued or delivered notifications by
  outbox state; a state with no rows is absent, so an empty panel means "none",
  not "zero delivered".
- `fledge_github_requests_total{method,status}`,
  `fledge_github_request_seconds`
- `fledge_bridge_requests_total{status}`, `fledge_bridge_request_seconds`
- `fledge_backup_age_hours`, `fledge_backup_copies`,
  `fledge_backup_encrypted_copies`, `fledge_restore_drill_age_hours` and
  `fledge_restore_drill_ok` — published at scrape time from the two readers the
  admin backup card already uses (`readBackupStatus`, `readRestoreDrill`), so the
  scrape and the page can never disagree. The scrape reads names, counts and
  ages only, so it never hashes a copy the way the card does once per render. A
  platform with no copy publishes no
  `fledge_backup_age_hours` series rather than a zero age, and a platform with no
  drill record publishes neither `fledge_restore_drill_ok` nor
  `fledge_restore_drill_age_hours` rather than a zero verdict — an absent series
  is "never measured", 0 is "measured and not passing", and
  `FledgeRestoreDrillFailing` reads the 0 as a drill that ran and failed.
  `fledge_backup_copies 0` stays a real observation ("no copy on disk") because
  `FledgeBackupStale` reads the age series, so a fresh install still says nothing.
- `fledge_clock_skew_seconds` — the last measured offset against GitHub's `Date`
  header, positive when the process clock is ahead. The series is **absent** when
  nothing has been measured, so an empty panel means "unknown", not "aligned"; a
  scrape with no reading removes it rather than publishing a `0`.
- `fledge_router_up`, `fledge_router_probe_seconds` — the shared model router,
  and only while `MODEL_ROUTER_URL` is set. `up` is 1 when the last probe read a
  health answer; `probe_seconds` is how long that read took.
  `fledge_router_mode_rate_total` and `fledge_router_mode_budget_total` count
  what the router reported, while `fledge_router_all_keys_rate_limited_total`
  and `fledge_router_all_keys_exhausted_total` are incremented **only** when
  every key the router reports is capped with that one cause — a single cooling
  key never reaches the all-keys names, and a mixed cap (one key budget-capped,
  the others rate-capped) increments neither, because the names say why nothing
  can serve and a mixed cause is reported in `router.state` instead.
  `fledge_router_unreachable_total` counts probes that could
  not read an answer. The gauges are `fledge_router_key_spend{key}`,
  `fledge_router_key_max{key}`, `fledge_router_rate_cooldown_seconds`,
  `fledge_router_budget_cooldown_seconds` and `fledge_router_queue_depth`; `key`
  is one of the fixed aliases `primary`, `alt`, `third` and never a key value, a
  key file or a repository. A probe that cannot read an answer removes every
  label combination of those gauges, the per-key ones included, instead of
  leaving the previous reading, so an empty panel means "unknown", and a
  deployment with no `MODEL_ROUTER_URL` publishes none of these series.

The `/admin/metrics` page carries the same numbers as one `Automation health`
card — repositories with ready work and no active job, the mean dispatch latency
since the process started, the queue depth, the oldest live lease and the last
reaped lease — so an operator reading the page and an operator reading a
dashboard are looking at one measurement, not two definitions of it. The counter
rows restart from zero with the process; the two lease rows are read from the
database, so a reap survives a restart.

The same page carries a read-only `SQLite health` card: the file size, the
freelist, the largest tables and the slowest statements, with the newest slow
query and the configured `SLOW_QUERY_MS` threshold. The table counts are read
from the database; the slow list is the bounded 20-entry ring and starts empty
after a restart. It names the same `fledge_db_query_seconds` series a dashboard
reads, so the page and the scrape cannot disagree.

Automation alerts:

- The store raises `automation_idle_with_work` (warning; critical at twice the
  threshold) when a repository the scheduler may dispatch to has ready work and
  no running job for `AUTOMATION_IDLE_ALERT_MINUTES` (default 30) since its last
  run or its oldest ready item. "May dispatch to" is the dispatcher's own test —
  enabled, automatic iteration on, the owner approved, the bridge instance ready
  when the installation runs instances — and it lives in one place,
  `Store.automationDispatchBlocker`, so the alert cannot call a repository idle
  after the dispatcher has refused it as `user_not_ready` or
  `instance_not_ready`. The alert clears as soon as a job starts, because the
  condition is recomputed rather than remembered, and the notification pass
  keeps one per `OPS_ALERT_COOLDOWN_MINUTES` window.
- `FledgeDispatchLatencyHigh` pages when the p95 dispatch latency is above 15
  minutes. Thresholds are configured in the rules file; the store threshold is
  configured by `AUTOMATION_IDLE_ALERT_MINUTES`.
- `FledgeLeaseReaped` pages when `increase(fledge_lease_expired_total[15m]) > 0`:
  a worker stopped renewing and the reaper wrote a terminal `reaped` attempt. The
  counter names the job kind; the admin card names the job, kind and repository.
  A refused renewal that has not been reaped yet is
  `fledge_job_lease_renew_failures_total{kind}`.
- Labels carry a `owner/name` repository label, the job kind and the reason. No
  issue title, URL, token or email reaches a metric label: the dispatcher passes
  only those three values.

Suggested SLOs:

| SLO | Target |
|---|---|
| job success rate (succeeded+failed, 7d) | ≥ 90% |
| p95 queue wait | < 10 min |
| p95 job duration | < 30 min |
| merge success after green checks | ≥ 98% <!-- slo:reported-only --> |
| bridge availability | ≥ 95% (failure rate ≤ 5% of non-2xx bridge requests) |
| GitHub 429 rate | ≤ 0.1 req/s (status=429 only) |

`test/sloDefinitions.test.ts` reads this table and the rules file together, so a
row and its rule cannot disagree about the unit (a share versus an absolute
rate), the selector (which responses are counted) or the target by more than one
percentage point. A target with no rule carries the `<!-- slo:reported-only -->`
marker instead: it is reported, not paged on, and pretending otherwise reads as
coverage that does not exist. The bridge and GitHub rows state the shipped rule
exactly; raising either target means changing `deploy/prometheus/fledge-alerts.yml`
in the same PR, which is an alerting change and not a documentation edit.

## The product loop page (#635)

`/admin/product` (superadmins only) answers the two questions the existing counts
cannot: how long connected repositories take to reach their first job, PR and
merge, and how often a human has to step in. It is server-rendered from one read
model, `Store.productLoopMetrics`, so the page, the CSV and the optional push
cannot disagree about a number.

The record behind it is deliberately narrow. `product_events` has five columns —
`id`, `name`, `at`, `repo_hash`, `duration_ms` — and no column for a user, an
account, an e-mail, a prompt, code, a token or a URL. `name` is checked against a
closed set in `src/metrics/product.ts`, so a caller cannot store free text, and
`repo_hash` is a SHA-256 prefix of `repo:<installation salt>:<repository id>`, so
two different accounts doing the same thing produce rows that differ only in that
digest. The salt lives in a `settings` row and rotating it changes every
fingerprint; `deleteRepo` removes the repository's rows with it.

- **Off switch.** `settings.product.analytics = 'off'` stops the write before it
  starts: no row, and no salt minted. The page then says so instead of drawing an
  empty table that would read as zero activity, and `/admin/product.csv` answers
  404 and is not linked.
- **Export.** `GET /admin/product.csv` renders the same snapshot as a
  `section,metric,value` table — counts, durations and rates, no digest and no
  account. It is not reachable while analytics is off.
- **Optional receiver.** `PRODUCT_LOOP_WEBHOOK_URL` is the only switch for the
  outbound push; unset means nothing leaves the process. When set and analytics is
  on, the scheduler pushes `product.loop` at most once per UTC day (the
  `product_push:last` setting marks the day, and only after a 2xx). The payload is
  the read model — funnel, durations, rescue counts and evidence rates — with no
  repository fingerprint, account or free text.
- **Retention.** `product_events` is a retention class of its own
  (`RETENTION_PRODUCT_EVENTS_DAYS`, default 730) and `product_push:` markers age
  out in 30 days, so a backup cannot carry the history past the operator's window.

## Incident bundle (#1234)

`GET /admin/incident/<window>` (superadmin only) returns a read-only JSON bundle;
`?format=markdown` returns the same artifact as markdown. The window is `1h`
through `24h`; anything else is a 400. The bundle carries the release surface,
build commit and time, schema version, user/repository/job counts, the
`/readyz`-style database, instance, clock and router readings, open alerts,
recent job events, audit rows, the latest deployment and a config fingerprint of
**names only**. Every string is passed through `redact()` and capped; absolute
host paths are masked as `[path]` — any `/`-rooted token with at least two
segments whose `/` is not part of a URL, and the Windows `C:\...` form — so the
bundle contains no request body, query, cookie, token, email or host path.

The role is deliberate. This is an operator artifact, not an admin-wide page: a
plain admin gets the same 403 as any other non-superadmin account, and a
superadmin browsing in preview mode is redirected to `/console` instead of
receiving the bundle.

`npm run incident:bundle -- --db <copy.db> [--window 6h] [--format markdown]`
prints the same artifact from a copy. It refuses the configured `DB_PATH` or
`DATA_DIR`, because the admin route is the live export; the copy is the safe
path for a support conversation.

## Alert rules and SLO report

Prometheus alert rules live in [`deploy/prometheus/fledge-alerts.yml`](../deploy/prometheus/fledge-alerts.yml).
They cover job success, p95 queue wait, p95 job duration, bridge failure rate,
GitHub 429s, clock skew, backup staleness, the restore drill and open operational
alerts, each with a runbook link. `FledgeBackupStale` pages at
`fledge_backup_age_hours > 26` (the default `BACKUP_EXPECTED_HOURS`), and
`FledgeRestoreDrillFailing` at `fledge_restore_drill_ok == 0`, which covers a
failed drill and one that stopped running; a deployment that never recorded a
drill has no such series, so the rule cannot select it; both name `docs/deploy.md`
as the runbook because the fix is a host command.
`FledgeClockSkewHigh` pages at `abs(fledge_clock_skew_seconds) > 120` sustained
for ten minutes; its runbook is [`docs/deploy.md`](deploy.md), because the action
is on the host rather than in the application.

```sh
npm run build
PROMETHEUS_URL=http://127.0.0.1:9090 npm run slo:report
```

Set `PROMETHEUS_AUTH_HEADER` when Prometheus needs authentication: it is sent as
the request's `authorization` header and never travels in the URL. A
`PROMETHEUS_URL` that carries a username or password is refused before any
request — the credential is not scrubbed out of the URL, the URL itself is the
error — because Node prints a URL it cannot use into its own error text, and that
text lands in a terminal, a CI log or a shell history. A header is only sent over
`https:` unless the host is loopback (`127.0.0.1`, `localhost` or `::1`).

The report prints the 7-day success rate, remaining error budget, queue/job p95,
bridge success and GitHub 429 rate. Missing series render as `n/a`, and so does a
quiet window — counters present but flat — in the five rows that can then be
non-finite: the success rate, the error budget derived from it, both p95 values
and the bridge success rate. The GitHub 429 rate and the open-alert count read a
real `0` on the same window and keep printing it.

The job success rate counts only `succeeded` and `failed` jobs. The other terminal
states — `cancelled`, `paused`, `quota_exhausted` and `superseded` — are excluded
from the numerator and from the denominator alike, so the percentage is a rate
over jobs that ran to success or failure, not over every job Fledge accepted: a
surge of quota refusals, cancellations or superseded queued jobs shrinks that
population without moving the rate, and the report does not show how many jobs it
left out. A `superseded` job is one a newer trigger replaced before it started, so
it neither failed nor ran. The set itself is decided
in [decisions/0008](decisions/0008-slo-denominator.md).

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to an OTLP/HTTP collector (for example
`http://127.0.0.1:4318`). Fledge exports JSON spans for HTTP requests, GitHub
calls and bridge dispatches. With an empty endpoint tracing is a no-op.

### Linking a job to its trace

A job's trace id is derived from the job id (`jobTraceId`), recorded on
`jobs.otel_trace_id` when the job is dispatched — including a dispatch that
fails — and null when tracing is off. The job page prints a link to it only when
the deployment also sets `OTEL_TRACE_UI_BASE_URL`, the prefix of its own trace
UI (`https://traces.example/trace/`, one trailing slash is added when missing):
the link is that prefix plus the id, and an empty prefix renders no link rather
than a dead one. The log-search token beside it is the job id and stays a
separate control; the two are never rendered as the same thing.

### GenAI span and attribute contract

A job's trace carries the job, its stages, and the model, tool and bridge calls
those stages make. The contract is decided in
[decisions/0034-genai-span-contract.md](decisions/0034-genai-span-contract.md);
this section names the same attribute set, and the ADR's table is the closed
list — an attribute that is not on this page is not part of the contract.

| Span kind | Span name | Required attributes |
|---|---|---|
| job | `job.run` | `fledge.job.id`, `fledge.repo.id`, `fledge.cost.known` always; `fledge.cost.usd`, `fledge.cost.currency`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` only when the ledger knows them (the job's own totals; an unknown total is omitted, never reported as zero) |
| stage | `job.stage` | `fledge.job.id`, `fledge.repo.id`, `fledge.stage`, `fledge.stage.outcome` |
| model call | `<gen_ai.operation.name> <gen_ai.request.model>` (`chat <model>`) | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `fledge.job.id`, `fledge.stage`, `fledge.cost.usd`, `fledge.cost.currency`, `fledge.cost.known`, `fledge.content.prompt.sha256`, `fledge.content.prompt.length`, `fledge.content.response.sha256`, `fledge.content.response.length`; the two usage attributes are present only when the provider supplied a non-negative safe integer (a missing or malformed count is omitted, never zero) |
| tool call | `<gen_ai.operation.name> <gen_ai.tool.name>` (`execute_tool <tool>`) | `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `fledge.job.id`, `fledge.stage` |
| bridge call | `bridge.dispatch` | `fledge.job.id`, `fledge.repo.id`, `fledge.bridge.kind`, `fledge.bridge.span_id` (when the bridge answers a child context) |

Each attribute comes from one of two places, and its prefix says which:

| Attribute | Convention |
|---|---|
| `gen_ai.operation.name` | OpenTelemetry GenAI semantics |
| `gen_ai.provider.name` | OpenTelemetry GenAI semantics |
| `gen_ai.request.model` | OpenTelemetry GenAI semantics |
| `gen_ai.response.model` | OpenTelemetry GenAI semantics |
| `gen_ai.usage.input_tokens` | OpenTelemetry GenAI semantics |
| `gen_ai.usage.output_tokens` | OpenTelemetry GenAI semantics |
| `gen_ai.tool.name` | OpenTelemetry GenAI semantics |
| `gen_ai.tool.call.id` | OpenTelemetry GenAI semantics |
| `fledge.job.id` | Fledge-specific |
| `fledge.repo.id` | Fledge-specific |
| `fledge.stage` | Fledge-specific |
| `fledge.bridge.kind` | Fledge-specific |
| `fledge.bridge.span_id` | Fledge-specific |
| `fledge.cost.usd` | Fledge-specific |
| `fledge.cost.currency` | Fledge-specific |
| `fledge.cost.known` | Fledge-specific |
| `fledge.content.prompt.sha256` | Fledge-specific |
| `fledge.content.prompt.length` | Fledge-specific |
| `fledge.content.response.sha256` | Fledge-specific |
| `fledge.content.response.length` | Fledge-specific |

What an operator can rely on:

- **No content is recorded.** Prompt and response appear only as the sha256 of
  their bytes and their length; a body that cannot be hashed is omitted, never
  recorded as text.

### What ships today (#1406, #1407)

Every row of the table above is emitted at `main` except the bridge row, which
is partly reached: the dispatch span carries `job` and `kind` under their bare
names and no `fledge.repo.id`. Where a row is only partly reached, the gap is
named rather than approximated:

- **Model call.** One `chat <model>` CLIENT span per gateway request, in the
  job's trace (`fledge.job.id` derives the trace id, so two processes that know a
  job id join one trace; the job row also keeps the copy the dispatch recorded,
  see "Linking a job to its trace" above, so the page can link without
  re-deriving it). It opens before the first
  upstream attempt and closes exactly once, where the ledger row is written: after
  the body is read for a non-streaming answer, at the single end of a stream, or
  as `ERROR` when the provider is unreachable or refuses the call. Its
  `fledge.cost.*` values are the row's own numbers, and its token counts come
  from the same `usage` block, so a span never claims a cost the ledger did not
  record.
- **Job and stage.** One `job.run` span per job, opened at dispatch and closed
  where the terminal transition is committed; `dispatch` and `finalize` hang off
  it as `job.stage` children with `parentSpanId` links and a `fledge.stage.outcome`
  of `succeeded`, `failed` or `running` (the terminal status for `finalize`). The
  job's cost and token attributes are the sums of its `quota_ledger` rows, a
  read-only aggregation, so the trace and the console cannot disagree; a job with
  no priced row says `fledge.cost.known=false` rather than reporting zero. The
  span status is coarser than the job status by design: `succeeded` closes as
  `OK`, and `failed`, `cancelled`, `paused` and `quota_exhausted` all close as
  `ERROR`; the exact terminal status is on the `finalize` child's
  `fledge.stage.outcome` and on the job row, so a trace reader must not read the
  span status as the job's.
- **`fledge.stage` is omitted on the model call.** The gateway's request scope
  carries the job, the user and the model, not a stage, and the ADR forbids
  inventing one; the attribute lands when a stage is threaded through the job
  context (the `job.stage` row above).
- **Tool call.** A job callback may carry `toolEvents`; each entry becomes one
  `execute_tool <name>` CLIENT span in the job's trace, a child of the stage it
  belongs to, carrying exactly the five tool-row attributes
  (`gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.call.id`,
  `fledge.job.id`, `fledge.stage`) and closing `OK` or `ERROR` from the reported
  outcome. Arguments and results are never recorded. `name` and `callId` are
  bounded to `[A-Za-z0-9_.:-]{1,128}`: that bound keeps whitespace, `=`, `/` and
  other punctuation out of the span name and the attribute, so a path, or an
  `Authorization` header in its usual `<scheme> <token>` form, cannot be written
  there, but it is a shape check and not a secrecy check — a bare token that fits
  the alphabet still passes (a header written without the space is one token and
  does fit), and the bridge must not send one. One `callId` is one call for the
  life of the job, so a retried delivery adds no second span.

- **The numbers are the ledger's.** Token counts and the three cost attributes
  equal the `quota_ledger` row the same call wrote, so a trace and the console
  never disagree; a call with no row carries `fledge.cost.known=false` and no
  token counts.
- **The dispatch runs in the job's trace, and the bridge joins it.** The
  dispatch span takes `traceId: jobTraceId(job.id)` (`fledge.job.id` derives the
  trace id, as on the model span), and its POST carries the W3C `traceparent`
  header; a bridge that parses it answers `202` with a `traceparent` of its own in
  the same trace — same trace id, new span id — which the dispatch keeps when the
  trace id matches and records as `fledge.bridge.span_id`. The dispatch's own
  attributes are still the bare `kind` and `job`, and it carries no
  `fledge.repo.id`, until the span migration reaches the call: the dispatch hands
  the span the kind and the job id and nothing else, so the job and kind are
  spelled bare and the repo id is missing. A bridge that ignores the header, or
  answers none, is a working bridge and
  the dispatch stays a success.
- **Volume is a setting.** `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG`
  control it beside the endpoint; the default keeps every span when an endpoint
  is set, and an unknown sampler name falls back to that default. The decision is
  taken where a span starts, a stage inherits its job's decision, and a
  sampled-out job is still counted, still billed and still on the job page. A broken exporter is logged and dropped, and
  never fails a job.

## Operational alerts

`Jobs.notifyOpsAlerts()` runs on the scheduler tick. Stalled jobs, stale PRs,
invalid credentials and budgets near their limit are notified to the repository
owner in-app, posted to the optional notification webhook as `ops.alert`, and
deduplicated for `OPS_ALERT_COOLDOWN_MINUTES`. Resolving an alert clears its
marker, so a later recurrence notifies again. A stale PR is aged from when that
PR first became visible on its job (`jobs.pr_opened_at`), not from the job's
queue time, and a job that picks the same PR up again keeps that opening time;
rows written before the column existed fall back to the job's completion time
and then its queue time.

## Model router

The shared model router is a separate service, and Fledge probes it only when
`MODEL_ROUTER_URL` is set. `/readyz` then carries a `router` object beside the
database, instance and clock fields, with `state` (`ok`, `rate-limited`,
`budget-exhausted`, `unreachable`) and `latencyMs` and nothing else. Readiness
fails only on `unreachable` or on a router whose every reported key is capped:
`mode: rate` with one key cooling is a detail, not an outage, and a deployment
with no `MODEL_ROUTER_URL` answers exactly as it did before the probe existed.
An answer Fledge cannot parse — non-200, truncated, missing or unknown `mode` —
reads as `unreachable`, and `FledgeRouterUnavailable` pages on `fledge_router_up == 0`.

The ops alert goes to the superadmin (`ADMIN_GITHUB_LOGIN`) through the same
cooldown, event row and `ops.alert` webhook every other alert uses, because a
router with no serving key is not one repository's problem. The alert text and
the metric labels carry the state and the fixed key aliases only.

Operating the router:

- **Add a key.** Write the provider key to the router's key file and restart the
  router (`MODEL_ROUTER_PRIMARY_KEY_FILE`, `MODEL_ROUTER_ALT_KEY_FILE`,
  `MODEL_ROUTER_THIRD_KEY_FILE`; `MODEL_ROUTER_THIRD_MAX_BUDGET` caps the third).
  Fledge needs no change: the next probe reports the new key's spend and budget,
  and `/readyz` flips back to `ok` as soon as a key can serve.
- **Rotate a key.** Replace the file, restart the router, and watch
  `fledge_router_key_spend{key}` return to 0 with `fledge_router_key_max{key}`
  set. The spend history lives in the router's state file
  (`MODEL_ROUTER_STATE`) and follows the key alias, not the secret, so a rotation
  does not reset a budget that was already exhausted.
- **Tune the cooldowns.** `MODEL_ROUTER_RATE_WINDOW_MS` (default 60000) is how
  long a key stays cooling after a 429; `MODEL_ROUTER_QUEUE_DEPTH` (default 32)
  and `MODEL_ROUTER_MAX_WAIT_MS` (default 2000) bound the queue in front of the
  keys. Raising the window keeps a throttled key out of rotation longer, and the
  cooldown gauges show the effect immediately.
- **When every key is capped**, `/readyz` answers 503 with
  `router.state` naming `rate-limited` or `budget-exhausted`, the ops alert opens
  once per `OPS_ALERT_COOLDOWN_MINUTES`, and the fix is on the router: wait for
  the rate window, or add or rotate a key. Fledge does not retry, queue or spend
  on the router's behalf — it only reports.

## Instance health

The scheduler probes each ready instance through the bridge for DSH `state`.
A bridge that answers `/healthz` but cannot reach DSH is not ready. Failed instances are probed too; a healthy bridge and DSH move them back to ready and audit `flybot.instance.recovered`. A healthy probe also refreshes the stored team session IDs from DSH `state`, and a container restart clears the persisted DSH team lock first, and the same refresh runs before job dispatch; the change is audited as `flybot.team.sessions_refreshed`. When no job
is active, Fledge restarts the container, waits for DSH `state` and audits
`flybot.instance.auto_restarted`; the restart is rate-limited to once per ten
minutes. An instance with an active job is marked failed instead of restarted.

A bridge token that is missing or cannot be decrypted with the configured
`TOKEN_ENCRYPTION_KEY` is a local configuration fault, not a container fault.
The instance is marked failed with the cause in `last_error`
(`bridge token missing` or `bridge token cannot be decrypted`), one
`flybot.instance.config_error` audit row is written for that cause, and no
docker call is made: a restart cannot produce a usable token, and the wait after
it would fail on the same token. The instance stays failed — and its jobs stay
blocked — until an operator restores the key or re-provisions it.

## Shutdown and recovery

On `SIGTERM`/`SIGINT` Fledge stops scheduling, waits up to
`SHUTDOWN_GRACE_SECONDS` for active jobs, closes HTTP, flushes traces and closes
SQLite. Startup removes orphan `retry_pending:`/`pending_followup:` settings,
orphan job events and orphan instances.

## Backup restore drill

`npm run db:restore-drill -- --db <path> --backup-dir <dir>` proves a backup
restores without touching the live database. CI runs
`npm run db:restore-drill:ci` against a disposable database.
