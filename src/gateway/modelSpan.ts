import type { SpanHandle } from '../lib/otel.js'
import { endSpan, jobTraceId, startSpan } from '../lib/otel.js'
import { sha256Hex } from '../lib/secrets.js'

// ADR 0034: a model call is one CLIENT span named `chat <request model>`. The
// attribute set is closed by the ADR, so the names here are the whole surface:
// the six `gen_ai.*` values, the job id, the ledger's cost and the two content
// digests. Nothing in this file ever holds prompt or response text.

export interface ModelCharge {
  usd: number
  currency: string | null
  known: boolean
  /** The `usage` block the ledger row carries; null when the provider sent none. */
  usage: unknown
}

export interface ModelSpanEnd {
  provider: string
  responseModel: string
  charge: ModelCharge
  /** Exact bytes of the response body when it was materialised; null for a stream. */
  response: Buffer | string | null
}

function contentAttributes(kind: 'prompt' | 'response', bytes: Buffer | string): Record<string, string | number> {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
  return { [`fledge.content.${kind}.sha256`]: sha256Hex(buffer), [`fledge.content.${kind}.length`]: buffer.byteLength }
}

export function tokenAttributes(usage: unknown): Record<string, number> {
  if (usage === null || typeof usage !== 'object') return {}
  const block = usage as { prompt_tokens?: unknown; completion_tokens?: unknown }
  const prompt = block.prompt_tokens
  const completion = block.completion_tokens
  const attributes: Record<string, number> = {}
  // Absent or untrustworthy stays absent: a missing or malformed count is not a
  // zero count. OTLP would turn Infinity into a null double.
  if (typeof prompt === 'number' && Number.isSafeInteger(prompt) && prompt >= 0) attributes['gen_ai.usage.input_tokens'] = prompt
  if (typeof completion === 'number' && Number.isSafeInteger(completion) && completion >= 0) attributes['gen_ai.usage.output_tokens'] = completion
  return attributes
}

export function startModelSpan(input: { jobId: string | null; requestModel: string; messages?: unknown }): SpanHandle {
  const attributes: Record<string, string | number> = {
    'gen_ai.operation.name': 'chat',
    'gen_ai.request.model': input.requestModel,
  }
  if (input.jobId !== null) attributes['fledge.job.id'] = input.jobId
  if (input.messages !== undefined) Object.assign(attributes, contentAttributes('prompt', JSON.stringify(input.messages)))
  return startSpan(`chat ${input.requestModel}`, attributes, {
    kind: 3,
    ...(input.jobId === null ? {} : { traceId: jobTraceId(input.jobId) }),
  })
}

export function endModelSpan(span: SpanHandle, status: 'OK' | 'ERROR', end: ModelSpanEnd | null, error?: string): void {
  if (end === null) {
    // No charge means no ledger row: say unknown, rather than leaving the reader
    // to guess whether a missing attribute is zero or unmeasured.
    endSpan(span, status, error, { 'fledge.cost.known': false })
    return
  }
  const attributes: Record<string, string | number | boolean> = {
    'gen_ai.provider.name': end.provider,
    'gen_ai.response.model': end.responseModel,
  }
  if (end.charge.known) {
    attributes['fledge.cost.usd'] = end.charge.usd
    attributes['fledge.cost.currency'] = end.charge.currency ?? 'USD'
    attributes['fledge.cost.known'] = true
    Object.assign(attributes, tokenAttributes(end.charge.usage))
  } else {
    // No ledger row or no price: unknown, never a zero that reads as measured.
    attributes['fledge.cost.known'] = false
  }
  if (end.response !== null) Object.assign(attributes, contentAttributes('response', end.response))
  endSpan(span, status, error, attributes)
}
