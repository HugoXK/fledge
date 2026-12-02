// #1407: a job opens one `job.run` span at its dispatch and closes it on its
// terminal transition; each piece of work inside is a `job.stage` child. The
// spans live here because the bridge answers by callback, in another request:
// the code that opens a span is not the code that closes it. `src/jobs/service.ts`
// is a grandfathered file that may not grow, so the logic sits beside it.

import type { JobRow } from '../db.js'
import { jobLedgerTotals, type LedgerReader } from '../db/jobTotals.js'
import { endSpan, jobTraceId, startSpan, type SpanHandle } from '../lib/otel.js'

export class JobSpans {
  private readonly open = new Map<string, SpanHandle>()

  constructor(private readonly ledger: LedgerReader) {}

  /**
   * The root span of a job, opened at dispatch and starting at the job row's own
   * start time. A job that reaches its terminal transition with no dispatch (a
   * reaper, a quota refusal) gets no span: opening one at the close would report
   * work that never happened.
   */
  root(job: JobRow): SpanHandle {
    const existing = this.open.get(job.id)
    if (existing !== undefined) return existing
    const startedAt = Date.parse(job.started_at ?? job.created_at)
    const span = startSpan('job.run', { 'fledge.job.id': job.id, 'fledge.repo.id': job.repo_id }, {
      traceId: jobTraceId(job.id),
      startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    })
    this.open.set(job.id, span)
    return span
  }

  /**
   * A stage is a child of the job's root span and carries its own outcome. The
   * sampler sees the parent, so a job sampled out at start stays out.
   */
  async stage<T>(job: JobRow, name: string, run: () => Promise<T>, outcome: (value: T) => string): Promise<T> {
    const root = this.root(job)
    const span = startSpan('job.stage', { 'fledge.job.id': job.id, 'fledge.repo.id': job.repo_id, 'fledge.stage': name }, { traceId: root.traceId, parent: root })
    try {
      const value = await run()
      endSpan(span, 'OK', undefined, { 'fledge.stage.outcome': outcome(value) })
      return value
    } catch (error) {
      endSpan(span, 'ERROR', error instanceof Error ? error.message : String(error), { 'fledge.stage.outcome': 'failed' })
      throw error
    }
  }

  /**
   * The terminal transition is the job's last stage; the root then closes with the
   * ledger's own numbers. A job with no row says unknown, not a zero nobody measured.
   */
  close(job: JobRow, status: string): void {
    const root = this.open.get(job.id)
    if (root === undefined) return
    this.open.delete(job.id)
    const spanStatus = status === 'succeeded' ? 'OK' : 'ERROR'
    const finalize = startSpan('job.stage', { 'fledge.job.id': job.id, 'fledge.repo.id': job.repo_id, 'fledge.stage': 'finalize' }, { traceId: root.traceId, parent: root })
    endSpan(finalize, spanStatus, undefined, { 'fledge.stage.outcome': status })
    const totals = jobLedgerTotals(this.ledger, job.id)
    const attributes: Record<string, string | number | boolean> = { 'fledge.cost.known': totals.known }
    if (totals.usd !== null) {
      attributes['fledge.cost.usd'] = totals.usd
      attributes['fledge.cost.currency'] = 'USD'
    }
    if (totals.inputTokens !== null) attributes['gen_ai.usage.input_tokens'] = totals.inputTokens
    if (totals.outputTokens !== null) attributes['gen_ai.usage.output_tokens'] = totals.outputTokens
    endSpan(root, spanStatus, undefined, attributes)
  }
}
