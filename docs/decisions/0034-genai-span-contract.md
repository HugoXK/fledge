# 0034 — a job's trace carries job, stage, model, tool and bridge spans under the OpenTelemetry GenAI conventions, and never records prompt or response content

Status: **accepted** — decided on `#1405` (T0, docs only) as the contract `#394` implements; the card's acceptance criteria are the bar, and this file is the one place the names live
Date: 2026-11-30
Decision owner: Fledge Platform Dev Lead (sign-off); written by Fledge Platform Dev-3
Settles: `#394`, whose "Product decision (ADR brief, 2026-11-20)" names the three options and the four rules the contract must fix; `#1405` is the card that decided it without code
Pin: `ba112c5c0c48563a335b4c07a249abee9f53336a` — every `file:line` below resolves at it

Numbering: `0031` is the highest entry on `main`; `0032` is staged in `#1404` and `0033` is reserved for `#1388` by `#1387`'s body. This decision therefore takes `0034`, and no number is reused if `#1404` or `#1388` is withdrawn — the reservation stays on record.

## Context

Fledge exports traces today, but they are platform-level and flat, and nothing in
them can attribute a cost or a failure to a model call or a tool call:

- **Every span is its own trace.** `startSpan` mints a `traceId` per call
  (`src/lib/otel.ts:46-56`, `traceId: hex(16)` at `:48`), so three spans from one
  job share no identifier and a trace cannot be read as one job.
- **Three names exist, all transport-shaped**: `http.request`
  (`src/app.ts:767`), `github.request` (`src/repos/github.ts:242` and `:619`) and
  `bridge.dispatch` (`src/jobs/flybot.ts:169`, whose only attributes are `kind`
  and `job`). No span names a stage, a model call or a tool call.
- **Every span is exported as INTERNAL.** `kind: 1` is hard-coded in the OTLP
  payload (`src/lib/otel.ts:94`), so a collector cannot tell a server span from a
  client call even where the direction is known.
- **Sampling is a side effect of configuration.** `sampled` is
  `endpoint !== ''` (`src/lib/otel.ts:53`): either every span is exported or
  none is, and there is no volume control short of turning the exporter off.
- **The cost lives in the ledger, not in the trace.** `quota_ledger`
  (`src/db.ts:1624-1637`) records `cost_usd`, `currency`, `cost_known`, `model`
  and the usage JSON in `meta`, written through `recordUsage`
  (`src/gateway/gateway.ts:518-525`). The trace has none of it, so "which model
  call caused this spend" needs a join a person does by hand.
- **No GenAI name appears anywhere in the tree.** The question `#394` opens with
  — which model or tool caused this cost — cannot be answered from a trace as it
  is built today.

The cost of leaving it undecided is that each slice of `#394` invents its own
names: a model-call span called `llm.call` in one slice and `model.request` in
the next, token attributes that sometimes mean prompt tokens and sometimes
total, and a second consumer that has to translate every one of them.

## Decision

Option 1 from the brief, with the names fixed here rather than in code.

**Span kinds and names.** One job produces one trace; every span below carries
that job's `traceId`, and a stage's children are the calls it caused.

| Span kind | Span name | Required attributes |
|---|---|---|
| job | `job.run` | `fledge.job.id`, `fledge.repo.id`, `fledge.cost.known` always; `fledge.cost.usd`, `fledge.cost.currency`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` optional, present only when the ledger knows them (an unknown total is omitted, never reported as zero; all Fledge-specific except the two `gen_ai.usage.*` names) |
| stage | `job.stage` | `fledge.job.id`, `fledge.repo.id`, `fledge.stage`, `fledge.stage.outcome` (all Fledge-specific) |
| model call | `<gen_ai.operation.name> <gen_ai.request.model>` — for a chat completion, `chat <model>` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` (all six OpenTelemetry GenAI conventions), `fledge.job.id`, `fledge.stage`, `fledge.cost.usd`, `fledge.cost.currency`, `fledge.cost.known`, `fledge.content.prompt.sha256`, `fledge.content.prompt.length`, `fledge.content.response.sha256`, `fledge.content.response.length` (all Fledge-specific) |
| tool call | `<gen_ai.operation.name> <gen_ai.tool.name>` — for a tool execution, `execute_tool <tool>` | `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.call.id` (OpenTelemetry GenAI conventions), `fledge.job.id`, `fledge.stage` (Fledge-specific) |
| bridge call | `bridge.dispatch` | `fledge.job.id`, `fledge.repo.id`, `fledge.bridge.kind`, and `fledge.bridge.span_id` when the bridge answers a child context (all Fledge-specific) |

The attribute set is closed: an attribute not in that table is not part of the
contract, and adding one is a change to this file first and to the code second.

The table names the contract; the tree reaches it unevenly, and this file says so
rather than pretending otherwise. The dispatch builds its span as
`startSpan('bridge.dispatch', { kind, job })` (`src/jobs/flybot.ts:169`) — both
keys bare, the job's id under `job` — and closes it with `fledge.bridge.span_id`
when the bridge answers a child context. Those two bare keys are what
`fledge.bridge.kind` and `fledge.job.id` become when the span migration reaches
this call; that rename is its own card, and a reader comparing the table with the
code today should expect the difference.

**Which names come from outside Fledge, and which do not.** The eight `gen_ai.*`
names are the OpenTelemetry GenAI semantic conventions, adopted as spelled:
`gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`,
`gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.usage.output_tokens`, `gen_ai.tool.name`, `gen_ai.tool.call.id`. Every
other attribute is Fledge-specific and carries the `fledge.` prefix, so a
consumer can tell a standard name from ours by the prefix alone and a future
convention rename touches only the `gen_ai.*` half.

**The job span closes on the terminal transition and reports the ledger, not a price.** A job opens one `job.run` span when it is dispatched and closes it where its outcome is committed, so its duration is the job's own and a bridge that answers by callback stays inside one span rather than starting a second. Its `fledge.cost.usd`, `fledge.cost.currency` and `fledge.cost.known` are the sum of the `quota_ledger` rows for that job and its `gen_ai.usage.*` counts are those rows' `usage` blocks — the span reads the ledger the console reads and never prices a call itself. A job whose rows are unpriced, or priced in a currency other than USD, reports `fledge.cost.known=false`, because its dollar figure is then a lower bound; a job with no row carries `known=false` and no amount rather than a zero nobody measured. A stage span is a child of the job's span, named `job.stage` with `fledge.stage` (`dispatch`, `finalize`) and `fledge.stage.outcome` (`succeeded`, `failed`, `running`, the terminal status for `finalize`); the parent link is the OTLP `parentSpanId`, and the child inherits the job's trace id and its sampling decision.

**Span kinds in the OTLP payload.** `job.run` and `job.stage` are `INTERNAL`;
`bridge.dispatch`, `http.request`, `github.request` and every model and tool call
are `CLIENT`/`SERVER` as the direction demands. `startSpan` takes the kind as an
option (`src/lib/otel.ts:76`, `options.kind ?? 1`), and `#394` moves the remaining
call sites onto it; this file fixes the target, not the patch.

**Content rule: prompt and response are never recorded.** No span, log line or
exported attribute carries prompt text, response text, a tool argument or a tool
result. A model or tool span records the sha256 of the exact bytes and their
length — `fledge.content.prompt.sha256`, `fledge.content.prompt.length`,
`fledge.content.response.sha256`, `fledge.content.response.length` — so two calls
with the same input are recognizable without the input being recoverable. A
caller that cannot hash the content (a stream that is not materialized) omits the
attribute and cannot substitute the text: an unhashable body is dropped, never
recorded.

**Token and cost attributes equal the ledger for the same call.** The model-call
span's `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` are the
`usage.prompt_tokens` and `usage.completion_tokens` values carried in `meta` of
the `quota_ledger` row that call wrote, and `fledge.cost.usd`,
`fledge.cost.currency` and `fledge.cost.known` are that same row's `cost_usd`,
`currency` and `cost_known` (`src/db.ts:1624-1637`,
`src/gateway/gateway.ts:518-525`). The span reads the ledger row it caused; it
never prices a call on its own, and a call whose row is written after the span
closes gets the row's values, not an estimate. A call with no ledger row — a
refused request, an unpriced model — carries `fledge.cost.known=false` and no
token attributes rather than zeros that read as a real measurement.

**Trace context propagates Fledge → bridge, and the bridge answers in the same
trace.** The dispatch POST carries the W3C `traceparent` of the `bridge.dispatch`
span. A bridge that parses it answers `202` with a `traceparent` of its own — the
same trace id, a new span id, the same flags — and writes the trace id on its
`job-forwarded` log line. Fledge keeps that answer only when its trace id is the
one it sent, and then records the returned span id as `fledge.bridge.span_id` on
the dispatch span; an answer naming another trace is dropped. The header is optional
in both directions: a dispatch without one, and a bridge that ignores it or
answers none, are both a working dispatch, and nothing about the header can
refuse a job. A value that does not parse is dropped without a word on either
side — no log line, no header, no failure.

`bridge.dispatch` runs in the job's trace. `startSpan` takes an optional
`traceId` (`src/lib/otel.ts:68`, `:70`), `jobTraceId` derives it from the job id
(`:33`), and the dispatch passes `traceId: jobTraceId(context.job.id)`
(`src/jobs/flybot.ts:169`) with the `CLIENT` kind (`:76`), exactly as the model
span already does (`src/gateway/modelSpan.ts:52`). A bridge-side failure that
logs the trace id therefore joins the job's other spans. What `#394` still owns
is the `job.run`/`job.stage`/tool rows and the `fledge.*` attribute names, not
the trace id.

**Sampling is a setting, and it is the standard one.** Volume is controlled by
`OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` — for example
`parentbased_traceidratio` with `0.1` — read beside the exporter endpoint. The
default is the current behaviour: no endpoint means no export, and an endpoint
with the default sampler keeps every span. The decision is taken where a span is
started, never where it is exported, and a child inherits its parent's decision:
`job.stage` cannot be exported while the `job.run` it hangs off was dropped. The
ratio is deterministic in the trace id, so a second process that knows the job id
reaches the same answer. Sampling out a trace does not change `/metrics`, the quota ledger or any
counter: a sampled-out job is still counted, still billed, and still visible on
the job page. The exporter remains optional and best-effort: a failed POST is
logged and dropped (`src/lib/otel.ts:107-124`, the catch at `:119-121`) and never
fails a job.

## Consequences

- An operator answers "which model or tool caused this cost" from one trace: the
  model span carries the same numbers the ledger row carries, so the two agree by
  construction rather than by a later reconciliation.
- A second consumer maps eight standard names once and reads our ids verbatim;
  no per-vendor translation layer is needed, and a future convention change
  touches only the `gen_ai.*` half.
- `#394` becomes a mechanical compliance change: name the spans and attributes
  in the table, add the two content hashes, read the sampling setting. The trace
  id half has shipped for the model and bridge spans (`jobTraceId`, then
  `startSpan(..., { traceId })`); what remains is the `job.run`, `job.stage` and
  tool rows. The design question is closed before the code starts.
- The contract constrains the implementation in two places that are easy to get
  wrong: a span that still mints its own `traceId` must take `jobTraceId`, and a
  cost must be read from the ledger row instead of computed in the span.
- Three surfaces now say the same thing: this file, the section in
  `docs/observability.md` and the `Trace context` section of
  `bridge/README.md`. The two sections are a reader's entry point and name the
  same attribute set and the same header behaviour; a change to one without the
  others is an error, and the card's acceptance criteria check both directions.
- The existing exporter, the OTLP JSON shape and `/metrics` stay compatible: no
  attribute here replaces an existing one, and nothing in this decision requires
  a collector, a vendor backend or a dashboard.

## Non-goals

No code, no configuration and no test in this change. No new collector, vendor
backend or dashboard. No prompt or response body in any record, at any sampling
rate. No change to the cost ledger's semantics: this file says a span must agree
with the ledger, not that the ledger moves to the span.
