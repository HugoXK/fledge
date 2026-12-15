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

// #1598: `Date.parse` rolls an impossible calendar date into a real one
// (2026-02-31 becomes 2026-03-03), which would put a tool call on a day the
// bridge never reported. A UTC instant is accepted only when it round-trips:
// the fields are read back from the instant and must be the ones the string
// named. The fraction is absent or exactly three digits because anything else
// would not render back to the same bytes, and `T24:00:00Z` is refused because
// the spec's `24:00` alias means the next day while a tool call is never stamped
// tomorrow.
const UTC_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/

// #1625: RFC 3339's numeric offset. An offset is a spelling of the instant, not a
// second stored form: the parser normalises it to `Z` so the record and the span
// hold one form. The offset is bounded to a real clock (hour <= 23, minute <= 59).
const OFFSET_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?([+-])(\d{2}):(\d{2})$/

/** The wall-clock fields of `match` as a UTC millisecond value, or null when they
 *  name no real calendar instant (`#1598`: 2026-02-31 is not 2026-03-03). */
function wallClock(match: RegExpExecArray): number | null {
  const [, year, month, day, hour, minute, second, fraction] = match
  const millis = fraction === undefined ? 0 : Number(fraction)
  // #1863: `Date.UTC` reads years 0..99 as 1900..1999, so the round-trip check
  // below refused legal four-digit years (`0000`, `0098`). `setUTCFullYear(0..99)`
  // sets the literal year, which keeps the field check meaningful; it also keeps
  // `0000-02-29` (year 0 is a leap year) a real date instead of rolling it.
  const instant = new Date(0)
  instant.setUTCFullYear(Number(year), Number(month) - 1, Number(day))
  instant.setUTCHours(Number(hour), Number(minute), Number(second), millis)
  const matches = instant.getUTCFullYear() === Number(year)
    && instant.getUTCMonth() === Number(month) - 1
    && instant.getUTCDate() === Number(day)
    && instant.getUTCHours() === Number(hour)
    && instant.getUTCMinutes() === Number(minute)
    && instant.getUTCSeconds() === Number(second)
    && instant.getUTCMilliseconds() === millis
  return matches ? instant.getTime() : null
}

export function isUtcInstant(value: string): boolean {
  const match = UTC_INSTANT.exec(value)
  return match !== null && wallClock(match) !== null
}

/**
 * #1625: the canonical UTC form of a reported instant, or null when `value` is
 * not one. `Z` input keeps its bytes (`#1598`); a `±hh:mm` input is normalised
 * to `Z`, because storage and the span compare one form.
 */
export function toUtcInstant(value: string): string | null {
  if (isUtcInstant(value)) return value
  const match = OFFSET_INSTANT.exec(value)
  if (match === null) return null
  const wall = wallClock(match)
  const hours = Number(match[9])
  const minutes = Number(match[10])
  if (wall === null || hours > 23 || minutes > 59) return null
  const offset = (match[8] === '-' ? -1 : 1) * (hours * 60 + minutes) * 60_000
  const canonical = new Date(wall - offset).toISOString()
  const normalized = match[7] === undefined ? canonical.replace('.000Z', 'Z') : canonical
  // #1863: the canonical form must be one this module reads back. An offset near
  // the end of year 9999 lands in year 10000 (`+010000-...Z`), which `UTC_INSTANT`
  // cannot spell, so returning it would store an instant the same parser calls
  // invalid. A value it cannot read is refused here, not written.
  return isUtcInstant(normalized) ? normalized : null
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
    const at = typeof value.at === 'string' ? toUtcInstant(value.at) : null
    if (at === null) return { ok: false, error: `toolEvents[${index}].at must be a real UTC instant` }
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
