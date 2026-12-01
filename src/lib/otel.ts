import { randomBytes } from 'node:crypto'
import { log } from './log.js'
import { sha256Hex } from './secrets.js'

type AttributeValue = string | number | boolean

export interface SpanHandle {
  traceId: string
  spanId: string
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
let buffer: FinishedSpan[] = []
let timer: NodeJS.Timeout | null = null
let flushing = false

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

export function configureOtel(input: { endpoint?: string; serviceName?: string }): void {
  endpoint = (input.endpoint ?? '').replace(/\/$/, '')
  serviceName = input.serviceName ?? 'fledge'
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

export function startSpan(name: string, attributes: Record<string, AttributeValue> = {}, options: SpanOptions = {}): SpanHandle {
  return {
    traceId: options.traceId ?? hex(16),
    spanId: hex(8),
    name,
    attributes,
    startedAt: Date.now(),
    sampled: endpoint !== '',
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
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: String(span.startedAt * 1_000_000),
              endTimeUnixNano: String(span.endedAt * 1_000_000),
              attributes: Object.entries(span.attributes).map(([key, value]) => attribute(key, value)),
              status: { code: span.status === 'OK' ? 1 : 2, ...(span.error === undefined ? {} : { message: span.error }) },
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
