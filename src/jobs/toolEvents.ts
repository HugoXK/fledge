// #1430: the bridge reports the tool calls it ran inside the job's own callback.
// The shape is closed (ADR 0034, tool row): five span attributes and no content.
// Validation lives here so the callback route rejects a malformed entry before
// it touches a row, and so the attribute builder has one place to change.

export const TOOL_OUTCOMES = ['ok', 'error'] as const

export type ToolOutcome = (typeof TOOL_OUTCOMES)[number]

export interface ToolEvent {
  name: string
  callId: string
  outcome: ToolOutcome
  at: string
}

export type ParsedToolEvents = { ok: true; events: ToolEvent[] } | { ok: false; error: string }

// The call id is a correlation value, not a payload: a conservative alphabet
// keeps an id that carries whitespace, punctuation or a path out of the span.
// The bound is a shape check, not a secrecy check — a bare token that fits the
// alphabet still passes — so the bridge must not send one.
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/

// The name is not free text either: it is the span name (`execute_tool <name>`)
// and `gen_ai.tool.name`, so the same alphabet keeps a path, a header value or
// any other punctuation out of the operator's trace backend. Same caveat as the
// call id: a bare token that fits the alphabet is not refused.
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/

// One callback reports one stretch of work; a body that claims more is a retry
// loop or a mistake, and the span buffer would drop the job's own spans first.
const MAX_EVENTS = 200

// #1598: Date.parse accepts an impossible calendar date by rolling it forward
// (2026-02-31 is read as 2026-03-03), so the bridge's wrong day would be stamped
// as a real one. The check compares the calendar fields the string names with the
// instant the parser produced, after the string's own offset: a real leap day is
// accepted, and an hour of 24 is not, because it names the next day.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/

function isRealInstant(value: string): boolean {
  const match = INSTANT.exec(value)
  if (match === null) return false
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return false
  const year = Number(match[1] ?? '')
  const month = Number(match[2] ?? '')
  const day = Number(match[3] ?? '')
  const hour = Number(match[4] ?? '')
  const minute = Number(match[5] ?? '')
  const second = Number(match[6] ?? '')
  const fraction = match[7]
  const offset = match[8] ?? ''
  const offsetMinutes = offset === 'Z'
    ? 0
    : (offset.startsWith('-') ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)))
  const shifted = new Date(parsed + offsetMinutes * 60_000)
  return shifted.getUTCFullYear() === year
    && shifted.getUTCMonth() + 1 === month
    && shifted.getUTCDate() === day
    && shifted.getUTCHours() === hour
    && shifted.getUTCMinutes() === minute
    && shifted.getUTCSeconds() === second
    && shifted.getUTCMilliseconds() === Number((fraction ?? '0').padEnd(3, '0'))
}

/**
 * Reads the optional `toolEvents` array from a callback body. An absent field is
 * an empty list (every callback written before this card keeps working); any
 * entry that fails validation rejects the whole callback, because a partly
 * recorded tool stream is a record nobody can trust.
 */
export function parseToolEvents(raw: unknown): ParsedToolEvents {
  if (raw === undefined) return { ok: true, events: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'toolEvents must be an array' }
  if (raw.length > MAX_EVENTS) return { ok: false, error: `toolEvents must carry at most ${MAX_EVENTS} entries` }
  const events: ToolEvent[] = []
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object') return { ok: false, error: `toolEvents[${index}] must be an object` }
    const value = entry as Record<string, unknown>
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    if (!TOOL_NAME.test(name)) return { ok: false, error: `toolEvents[${index}].name must match ${TOOL_NAME.source}` }
    const callId = typeof value.callId === 'string' ? value.callId : ''
    if (!CALL_ID.test(callId)) return { ok: false, error: `toolEvents[${index}].callId must match ${CALL_ID.source}` }
    const outcome = typeof value.outcome === 'string' ? value.outcome : ''
    if (!(TOOL_OUTCOMES as readonly string[]).includes(outcome)) {
      return { ok: false, error: `toolEvents[${index}].outcome must be one of ${TOOL_OUTCOMES.join(', ')}` }
    }
    const at = typeof value.at === 'string' ? value.at : ''
    // An absent `at` still means "read as now"; a present one has to name a real
    // instant, because the fallback cannot tell a rolled date from a reported one.
    if (at !== '' && !isRealInstant(at)) return { ok: false, error: `toolEvents[${index}].at must be a real UTC instant` }
    events.push({ name, callId, outcome: outcome as ToolOutcome, at })
  }
  return { ok: true, events }
}

export function toolSpanName(event: ToolEvent): string {
  return `execute_tool ${event.name}`
}

/**
 * The five attributes ADR 0034's tool row names, and nothing else: an extra key
 * is a change to the ADR first, so a caller cannot widen the set here.
 */
export function toolSpanAttributes(jobId: string, stageName: string, event: ToolEvent): Record<string, string> {
  return {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': event.name,
    'gen_ai.tool.call.id': event.callId,
    'fledge.job.id': jobId,
    'fledge.stage': stageName,
  }
}
