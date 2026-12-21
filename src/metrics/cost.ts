/**
 * #636: request-level model cost.
 *
 * The ledger keeps a snapshot of the price a request was charged at, so a later
 * price change never rewrites history, and a request that cannot be priced is
 * `unknown` rather than a free call. A per-token price in USD cannot answer
 * either question on its own: it carries no model, no currency and no cache
 * rate, and `0` is both "free" and "we do not know".
 */

export interface ModelPrice {
  model: string
  currency: string
  inputPerToken: number
  outputPerToken: number
  cachedInputPerToken: number
}

export type PriceSnapshot = ModelPrice

export type UnknownReason = 'no_price' | 'no_usage' | 'no_tokens'

export interface KnownRequestCost {
  known: true
  model: string
  currency: string
  amount: number
  snapshot: PriceSnapshot
  tokens: { input: number; cached: number; completion: number }
}

export interface UnknownRequestCost {
  known: false
  model: string
  reason: UnknownReason
}

export type RequestCost = KnownRequestCost | UnknownRequestCost

export type PriceTable = Map<string, ModelPrice>

/**
 * A count or a price is a finite JSON number >= 0; a numeric string is the one
 * tolerated spelling and only when it is decimal. `Number()` alone would coerce
 * `null`, booleans and `""` into 0 and `"0x10"`/`"0b10"`/`"0o10"` into real
 * numbers, which turns an absent count into a measured zero and a malformed
 * price into a real one (#1724, #2084).
 */
const DECIMAL_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || !DECIMAL_NUMBER.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function count(value: unknown): number | null {
  return nonNegativeNumber(value)
}

function money(value: unknown): number | null {
  return nonNegativeNumber(value)
}

/**
 * A price table is configuration, not a security boundary: a malformed entry is
 * dropped, which makes that model `unknown` at pricing time. A malformed table
 * therefore under-reports cost but can never invent a price.
 */
export function parsePriceTable(json: string | null | undefined): PriceTable {
  const table: PriceTable = new Map()
  if (json === null || json === undefined || json.trim() === '') return table
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return table
  }
  if (!Array.isArray(parsed)) return table
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const model = typeof record.model === 'string' ? record.model.trim() : ''
    const currency = typeof record.currency === 'string' ? record.currency.trim().toUpperCase() : ''
    const input = money(record.inputPerToken)
    const output = money(record.outputPerToken)
    const cached = money(record.cachedInputPerToken)
    if (model === '' || !/^[A-Z]{3}$/.test(currency)) continue
    if (input === null || output === null || cached === null) continue
    table.set(model, { model, currency, inputPerToken: input, outputPerToken: output, cachedInputPerToken: cached })
  }
  return table
}

/** The single platform price, as a one-entry table in USD, for a config that predates the table. */
export function fallbackPriceTable(model: string, pricePerTokenUsd: number): PriceTable {
  const table: PriceTable = new Map()
  const price = money(pricePerTokenUsd)
  if (model.trim() === '' || price === null) return table
  table.set(model, { model, currency: 'USD', inputPerToken: price, outputPerToken: price, cachedInputPerToken: price })
  return table
}

function cachedTokens(record: Record<string, unknown>, input: number): number {
  const details = record.prompt_tokens_details
  const nested = details !== null && typeof details === 'object'
    ? count((details as Record<string, unknown>).cached_tokens)
    : null
  // DeepSeek reports the same quantity as prompt_cache_hit_tokens. Both name
  // the same subset, so a zero from one must not shadow a positive count in the
  // other (#1726).
  const flat = count(record.prompt_cache_hit_tokens)
  const cached = Math.max(nested ?? 0, flat ?? 0)
  return Math.min(input, Math.max(0, cached))
}

/**
 * A cached token is a subset of the input tokens, so it is charged at the cached
 * price instead of the input price; charging both would bill it twice.
 */
export function requestCost(usage: unknown, model: string, table: PriceTable): RequestCost {
  const price = table.get(model)
  if (price === undefined) return { known: false, model, reason: 'no_price' }
  if (usage === null || typeof usage !== 'object') return { known: false, model, reason: 'no_usage' }
  const record = usage as Record<string, unknown>
  const prompt = count(record.prompt_tokens)
  const completion = count(record.completion_tokens)
  const total = count(record.total_tokens)
  if (prompt === null && completion === null && total === null) return { known: false, model, reason: 'no_tokens' }
  // `total_tokens` is the sum of the prompt and completion counts, so a missing
  // half is derived from it in either direction (#1725). A split that cannot be
  // derived, or a negative derivation (inconsistent provider numbers), is an
  // unpriced call: unknown, never a fabricated zero for the missing half.
  let input: number
  let output: number
  if (prompt !== null && completion !== null) {
    input = prompt
    output = completion
  } else if (total === null || (prompt === null && completion === null)) {
    return { known: false, model, reason: 'no_tokens' }
  } else if (prompt !== null) {
    output = total - prompt
    input = prompt
    if (output < 0) return { known: false, model, reason: 'no_tokens' }
  } else if (completion !== null) {
    input = total - completion
    output = completion
    if (input < 0) return { known: false, model, reason: 'no_tokens' }
  } else {
    return { known: false, model, reason: 'no_tokens' }
  }
  const cached = cachedTokens(record, input)
  const amount = (input - cached) * price.inputPerToken + cached * price.cachedInputPerToken + output * price.outputPerToken
  return {
    known: true,
    model,
    currency: price.currency,
    amount,
    snapshot: { ...price },
    tokens: { input, cached, completion: output },
  }
}

export interface CostBucket {
  currency: string
  amount: number
  requests: number
}

export interface CostReport {
  buckets: CostBucket[]
  unknownRequests: number
  /** `lower_bound` while any request in the window is unknown. */
  semantics: 'exact' | 'lower_bound'
}
