import type { JobEventRow, JobRow, JobStatus } from '../db.js'
import { maskEmail, redact } from './redact.js'

// #1379: one read-only replay document per finished job. The response is an
// allowlist, not the row with fields removed: `JobRow` has 76 fields at this tip
// and every `*_enc`, `*_hash`, `lease_*` and `*_json` column outside the list
// below is credential or lease state that must never leave the process, not even
// encrypted. A field that cannot be published is *named* in `unknown`; it is
// never silently dropped and never passed through raw.

export const REPLAY_SCHEMA = 'fledge.replay/v1'

/** The document's top-level keys, in the order a reader should expect them. */
export const REPLAY_TOP_LEVEL_KEYS = ['schema', 'job', 'unknown', 'events'] as const

/** The statuses that mean a job has reached its terminal decision. */
export const TERMINAL_STATUSES: readonly JobStatus[] = ['succeeded', 'failed', 'cancelled', 'superseded', 'quota_exhausted']

export function isTerminalStatus(status: JobStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/** The closed vocabulary for `unknown[].reason`; a new reason is a new contract. */
export type ReplayUnknownReason = 'null' | 'unparsable' | 'truncated' | 'redacted-key'

export interface ReplayUnknown {
  field: string
  reason: ReplayUnknownReason
}

export interface ReplayEvent {
  id: number
  kind: string
  at: string
  meta?: unknown
}

export interface ReplayDocument {
  schema: typeof REPLAY_SCHEMA
  job: Record<string, unknown>
  unknown: ReplayUnknown[]
  events: ReplayEvent[]
}

/** The 16-name allowlist the card spells out, split by how each value is read. */
const JSON_FIELDS = ['evidence_json', 'path_guard_json', 'verification_json', 'continuity_json', 'model_json'] as const
const SCALAR_FIELDS = [
  'id', 'status', 'summary', 'error', 'error_code', 'base_sha',
  'provider_label', 'provider_model', 'retry_attempt', 'retry_of',
] as const

// #1380: how many of the newest events a document carries, and why the read asks
// for one more than that: `listJobEvents` is `ORDER BY id DESC LIMIT ?` and cannot
// report whether it stopped at the limit, so the extra row is the presence proof.
export const REPLAY_EVENT_LIMIT = 200
export const REPLAY_EVENT_READ = REPLAY_EVENT_LIMIT + 1

// A `meta` key that names a credential keeps its name and loses its value: a
// reader can tell the field existed and held a secret, which a silently dropped
// key cannot say. This is wider than `SECRET_KEY` on purpose — `meta` is where a
// pasted token, cookie or authorization header is most likely to land.
const META_CREDENTIAL_KEY = /token|secret|key|password|cookie|authorization/i

// A key inside a published JSON blob that names a credential or a lease is not a
// string leaf to redact — it is a field that should not be in the document at
// all, so it is named as `redacted-key` rather than masked into a fake value.
const SECRET_KEY = new RegExp(
  [
    // snake_case: `platform_token_enc`, `callback_hash`, `lease_owner`, …
    '(?:^|_)(?:enc|hash|fingerprint|secret|password|token)$',
    '^lease_',
    '^(?:api_key|access_key|private_key|callback_secret|platform_token)$',
    // camelCase: a blob may spell `apiKey`, `callbackSecret` — review `6104004434`
    '(?:enc|hash|fingerprint|Secret|Password|Token|ApiKey|AccessKey|PrivateKey)$',
  ].join('|'),
  'i',
)

// `maskEmail()` masks one address, and a sentence is not an address: handing it a
// summary or a provider label returns `***`, which would erase the field the
// acceptance requires to survive ("names the stored model/config"). So the
// second function runs on the address-shaped tokens of a leaf, after `redact()`
// has removed the secrets the first function knows. A leaf that is exactly an
// address is therefore masked exactly as `maskEmail()` masks it.
function maskAddresses(value: string): string {
  return value.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (address) => maskEmail(address))
}

function scrub(value: unknown, path: string, unknown: ReplayUnknown[]): unknown {
  if (typeof value === 'string') return maskAddresses(redact(value))
  if (Array.isArray(value)) return value.map((item, index) => scrub(item, `${path}[${String(index)}]`, unknown))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) {
        unknown.push({ field: `${path}.${key}`, reason: 'redacted-key' })
        continue
      }
      out[key] = scrub(inner, `${path}.${key}`, unknown)
    }
    return out
  }
  return value
}

function scrubMeta(value: unknown): unknown {
  if (typeof value === 'string') return maskAddresses(redact(value))
  if (Array.isArray(value)) return value.map((item) => scrubMeta(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = META_CREDENTIAL_KEY.test(key) ? '[redacted-key]' : scrubMeta(inner)
    }
    return out
  }
  return value
}

/** One event row as it is published; a `meta` blob that does not parse is named. */
function replayEvent(event: JobEventRow, unknown: ReplayUnknown[]): ReplayEvent {
  const entry: ReplayEvent = { id: event.id, kind: event.kind, at: event.at }
  if (event.meta === null) {
    entry.meta = null
    return entry
  }
  try {
    entry.meta = scrubMeta(JSON.parse(event.meta))
  } catch {
    unknown.push({ field: `events.${String(event.id)}.meta`, reason: 'unparsable' })
  }
  return entry
}

/**
 * Build the replay document for one finished job. The caller decides whether the
 * job is finished; this function only assembles what may be published.
 */
export function replayDocument(job: JobRow, events: JobEventRow[] = []): ReplayDocument {
  const unknown: ReplayUnknown[] = []
  const out: Record<string, unknown> = {}
  const row = job as unknown as Record<string, unknown>
  for (const field of SCALAR_FIELDS) {
    const value = row[field]
    if (value === null || value === undefined) {
      unknown.push({ field: `job.${field}`, reason: 'null' })
      continue
    }
    // A number stays a number: `retry_attempt` is a counter, and stringifying it
    // would make a consumer guess at the type the row declares.
    const text = String(value)
    out[field] = typeof value === 'number' ? value : maskAddresses(redact(text))
  }
  for (const field of JSON_FIELDS) {
    const value = row[field]
    if (value === null || value === undefined) {
      unknown.push({ field: `job.${field}`, reason: 'null' })
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(String(value))
    } catch {
      // A blob that does not parse is not evidence: publishing it raw would put
      // an unchecked byte string in a document that promises JSON.
      unknown.push({ field: `job.${field}`, reason: 'unparsable' })
      continue
    }
    out[field] = scrub(parsed, `job.${field}`, unknown)
  }
  // `events` arrives newest-first from the store. The extra read proves whether a
  // 201st row exists; the published slice is the newest `REPLAY_EVENT_LIMIT` in
  // ascending id order, and the truncation is a closed token rather than prose.
  const published = events.slice(0, REPLAY_EVENT_LIMIT).reverse()
  const timeline = published.map((event) => replayEvent(event, unknown))
  if (events.length > REPLAY_EVENT_LIMIT) unknown.push({ field: 'events', reason: 'truncated' })
  return { schema: REPLAY_SCHEMA, job: out, unknown, events: timeline }
}
