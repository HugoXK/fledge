// #1407: the job span reports the ledger, so this reads it. It sits beside
// `src/db.ts`, a grandfathered file that may not grow.

export interface JobLedgerTotals {
  calls: number
  usd: number | null
  known: boolean
  inputTokens: number | null
  outputTokens: number | null
}

type Row = { cost_usd: number; cost_known: number; currency: string | null; meta: string | null }

/** The slice of the store this module reads: `Store.all` itself. */
export interface LedgerReader {
  all<T>(sql: string, ...params: unknown[]): T[]
}

/**
 * The job's own `quota_ledger` rows, summed. No price is computed here, so a trace
 * cannot disagree with the bill. `usd` is null when no row is priced; `known` is
 * false when any row is unpriced or priced elsewhere, because the sum is then a
 * lower bound. Tokens stay null unless every row carries both counts.
 */
export function jobLedgerTotals(ledger: LedgerReader, jobId: string): JobLedgerTotals {
  const rows = ledger.all<Row>('SELECT cost_usd, cost_known, currency, meta FROM quota_ledger WHERE job_id = ?', jobId)
  if (rows.length === 0) return { calls: 0, usd: null, known: false, inputTokens: null, outputTokens: null }
  let usd = 0
  let priced = 0
  let known = true
  let inputTokens = 0
  let outputTokens = 0
  let tokensKnown = true
  for (const row of rows) {
    if (row.cost_known !== 1 || (row.currency ?? 'USD') !== 'USD') known = false
    else {
      usd += Number(row.cost_usd)
      priced += 1
    }
    const usage = usageOf(row.meta)
    const prompt = usage?.prompt_tokens
    const completion = usage?.completion_tokens
    if (typeof prompt === 'number' && typeof completion === 'number') {
      inputTokens += prompt
      outputTokens += completion
    } else tokensKnown = false
  }
  return {
    calls: rows.length,
    usd: priced === 0 ? null : usd,
    known: known && priced > 0,
    inputTokens: tokensKnown ? inputTokens : null,
    outputTokens: tokensKnown ? outputTokens : null,
  }
}

function usageOf(meta: string | null): { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined {
  if (meta === null) return undefined
  try {
    const parsed = JSON.parse(meta) as { usage?: unknown }
    const usage = parsed.usage
    if (usage === null || typeof usage !== 'object') return undefined
    return usage as { prompt_tokens?: unknown; completion_tokens?: unknown }
  } catch {
    return undefined
  }
}
