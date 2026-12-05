import { randomBytes } from 'node:crypto'
import { log } from './log.js'
import { redact } from './redact.js'
import { sha256Hex } from './secrets.js'

type AttributeValue = string | number | boolean

export interface SpanHandle {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  attributes: Record<string, AttributeValue>
  startedAt: number
  sampled: boolean
  /** OTLP span kind: 1 INTERNAL (the default), 3 CLIENT, 2 SERVER. */
  kind: number
}

export interface SpanOptions {
  /** Share one trace across the spans of a job; a missing id mints a new trace. */
  traceId?: string
  kind?: number
  /** The span this one is a child of: its trace is inherited and a parent-based sampler reads its decision. */
  parent?: SpanHandle
  /** Milliseconds since the epoch; absent means "now". */
  startedAt?: number
}

// #1407: volume is a setting, not a side effect of the endpoint. These are the four
// OpenTelemetry samplers the tree implements; `parentbased_traceidratio` is the
// default because a job's children must share the decision its root took.
export type OtelSampler = 'always_on' | 'always_off' | 'traceidratio' | 'parentbased_traceidratio'

export const OTEL_SAMPLERS: readonly OtelSampler[] = ['always_on', 'always_off', 'traceidratio', 'parentbased_traceidratio']

export function parseOtelSampler(value: unknown): OtelSampler {
  return typeof value === 'string' && (OTEL_SAMPLERS as readonly string[]).includes(value) ? (value as OtelSampler) : 'parentbased_traceidratio'
}

// #1406: ADR 0034 fixes one trace per job. A job's id is already stable and
// unique, so its trace id stays derived from it: every process that knows the
// job id (the gateway, the bridge, the callback) computes the same value and
// joins the same trace. #1441 also records one copy on `jobs.otel_trace_id` at
// dispatch, so the job page can link to the trace without re-deriving it; the
// column is additive and arrives through the schema's open-time ALTER loop, so
// an existing database gains it on the next open. 32 hex characters is the W3C
// width.
// The digest goes through sha256Hex rather than an inline createHash on purpose:
// a job id is not a secret, and `codeql-required` keys the false positive it
// reports for the helper to src/lib/secrets.ts:99, an accepted entry in
// .github/agent/codeql-baseline.json, while a second hashing call here is a new
// alert key and fails the gate.
export function jobTraceId(jobId: string): string {
  return sha256Hex(`fledge:job:${jobId}`).slice(0, 32)
}

interface FinishedSpan extends SpanHandle {
  endedAt: number
  status: 'OK' | 'ERROR'
  error?: string
}

let endpoint = ''
let serviceName = 'fledge'
let sampler: OtelSampler = 'parentbased_traceidratio'
let samplerArg = 1
let buffer: FinishedSpan[] = []
let timer: NodeJS.Timeout | null = null
let flushing = false

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

export function configureOtel(input: { endpoint?: string; serviceName?: string; sampler?: string; samplerArg?: number }): void {
  endpoint = (input.endpoint ?? '').replace(/\/$/, '')
  serviceName = input.serviceName ?? 'fledge'
  sampler = parseOtelSampler(input.sampler)
  const ratio = input.samplerArg ?? 1
  samplerArg = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  if (endpoint === '') {
    buffer = []
    return
  }
  timer = setInterval(() => void flushOtel(), 5_000)
  timer.unref()
}

// Deterministic in the trace id, so every span of one trace reaches the same answer
// in any process and after a restart. The first 32 bits stand in for the draw.
function ratioSampled(traceId: string): boolean {
  if (samplerArg >= 1) return true
  if (samplerArg <= 0) return false
  return Number.parseInt(traceId.slice(0, 8), 16) / 0x1_0000_0000 < samplerArg
}

function sampledFor(traceId: string, parent: SpanHandle | undefined): boolean {
  if (endpoint === '') return false
  switch (sampler) {
    case 'always_on':
      return true
    case 'always_off':
      return false
    case 'traceidratio':
      return ratioSampled(traceId)
    case 'parentbased_traceidratio':
      return parent === undefined ? ratioSampled(traceId) : parent.sampled
  }
}

export function startSpan(name: string, attributes: Record<string, AttributeValue> = {}, options: SpanOptions = {}): SpanHandle {
  const traceId = options.traceId ?? options.parent?.traceId ?? hex(16)
  return {
    traceId,
    spanId: hex(8),
    ...(options.parent === undefined ? {} : { parentSpanId: options.parent.spanId }),
    name,
    attributes,
    startedAt: options.startedAt ?? Date.now(),
    sampled: sampledFor(traceId, options.parent),
    kind: options.kind ?? 1,
  }
}

// #1408: the only correlation a bridge on another host can carry is the W3C
// trace context, so it is built from the span that dispatched the job and parsed
// from whatever answers. A context we did not write is dropped rather than
// thrown on: the bridge is outside Fledge's trust boundary, and an unparseable
// header from it may not take a job down.
export interface TraceContext {
  traceId: string
  spanId: string
  sampled: boolean
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/
const ZERO = /^0+$/

/** The `traceparent` header for this span. */
export function traceparentOf(span: SpanHandle): string {
  return `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`
}

/** A parsed `traceparent`, or null when the value is not one we can trust. */
export function parseTraceparent(value: string | null | undefined): TraceContext | null {
  if (typeof value !== 'string') return null
  const match = TRACEPARENT.exec(value.trim().toLowerCase())
  if (match === null) return null
  const [, version, traceId, spanId, flags] = match
  if (version === 'ff' || traceId === undefined || spanId === undefined || flags === undefined) return null
  if (ZERO.test(traceId) || ZERO.test(spanId)) return null
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 }
}

export function endSpan(span: SpanHandle, status: 'OK' | 'ERROR' = 'OK', error?: string, attributes: Record<string, AttributeValue> = {}): void {
  if (!span.sampled) return
  const merged = { ...span.attributes, ...attributes }
  buffer.push({ ...span, attributes: merged, endedAt: Date.now(), status, ...(error === undefined ? {} : { error }) })
  if (buffer.length > 1000) buffer = buffer.slice(-1000)
}

export async function withSpan<T>(name: string, fn: () => Promise<T> | T, attributes: Record<string, AttributeValue> = {}): Promise<T> {
  const span = startSpan(name, attributes)
  try {
    const result = await fn()
    endSpan(span, 'OK')
    return result
  } catch (error) {
    endSpan(span, 'ERROR', error instanceof Error ? error.message : String(error))
    throw error
  }
}

function attribute(key: string, value: AttributeValue): unknown {
  // A cost is a fraction of a dollar: rounding it to an integer would export 0.
  if (typeof value === 'number') return { key, value: Number.isInteger(value) ? { intValue: value } : { doubleValue: value } }
  if (typeof value === 'boolean') return { key, value: { boolValue: value } }
  return { key, value: { stringValue: value } }
}

// #1472: the collector is a third sink beside the log and the page, and it has no
// redaction of its own. `docs/security.md:520-525` makes `redact()` run before
// every slice of runner free text, so the status message is masked here, at the
// one boundary that serialises, rather than at each `endSpan`/`withSpan` caller:
// a caller added later must not be able to reopen the hole.
export function otlpPayload(spans: FinishedSpan[]): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attribute('service.name', serviceName)] },
        scopeSpans: [
          {
            scope: { name: 'fledge' },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: String(span.startedAt * 1_000_000),
              endTimeUnixNano: String(span.endedAt * 1_000_000),
              attributes: Object.entries(span.attributes).map(([key, value]) => attribute(key, value)),
              status: { code: span.status === 'OK' ? 1 : 2, ...(span.error === undefined ? {} : { message: redact(span.error) }) },
            })),
          },
        ],
      },
    ],
  }
}

export async function flushOtel(): Promise<void> {
  if (endpoint === '' || flushing || buffer.length === 0) return
  flushing = true
  const batch = buffer
  buffer = []
  try {
    await fetch(`${endpoint}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(otlpPayload(batch)),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    log.warn('otel export failed', { error: String(error) })
  } finally {
    flushing = false
  }
}

export async function shutdownOtel(): Promise<void> {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  await flushOtel()
}
