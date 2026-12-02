// #1407: a job opens one `job.run` span at its dispatch and closes it on its
// terminal transition; each piece of work inside is a `job.stage` child. The
// spans live here because the bridge answers by callback, in another request:
// the code that opens a span is not the code that closes it. `src/jobs/service.ts`
// is a grandfathered file that may not grow, so the logic sits beside it.

import type { JobRow, Store } from '../db.js'
import { jobLedgerTotals, type JobLedgerTotals } from '../db/jobTotals.js'
import { log } from '../lib/log.js'
import { endSpan, jobTraceId, startSpan, type SpanHandle } from '../lib/otel.js'
import { toolSpanAttributes, toolSpanName, type ToolEvent } from './toolEvents.js'

interface ActiveStage {
  name: string
  span: SpanHandle
}

export class JobSpans {
  private readonly open = new Map<string, SpanHandle>()
  // #1430: the stage a tool call belongs to. The bridge reports tool calls on
  // later requests, and the dispatch stage is over by then (the runner returns
  // as soon as the bridge accepts), so the last stage opened stays recorded
  // until the root closes instead of being dropped when its work ends.
  private readonly stages = new Map<string, ActiveStage>()
  // #1430 AC 6: the call ids this job has already recorded. A bridge retries a
  // delivery, so a repeat that arrives in a later request is the same call and
  // must not add a second span. Scoped to the job, cleared with the root.
  private readonly seenCalls = new Map<string, Set<string>>()

  constructor(private readonly store: Store) {}

  /**
   * The root span of a job, opened at dispatch and starting at the job row's own
   * start time. A job that reaches its terminal transition with no dispatch (a
   * reaper, a quota refusal) gets no span: opening one at the close would report
   * work that never happened.
   */
  root(job: JobRow): SpanHandle {
    const existing = this.open.get(job.id)
    if (existing !== undefined) return existing
    // The dispatch sites hand over the row they claimed, captured before
    // `startJobAttempt` writes `started_at`; read the row again so a queued
    // job's span starts at dispatch instead of including its queue wait.
    const row = this.store.getJob(job.id) ?? job
    const startedAt = Date.parse(row.started_at ?? row.created_at)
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
    this.stages.set(job.id, { name, span })
    try {
      const value = await run()
      endSpan(span, 'OK', undefined, { 'fledge.stage.outcome': outcome(value) })
      return value
    } catch (error) {
      endSpan(span, 'ERROR', error instanceof Error ? error.message : String(error), { 'fledge.stage.outcome': 'failed' })
      throw error
    }
  }

  /** The stage a tool call from this job belongs to, or undefined before any stage. */
  currentStage(jobId: string): ActiveStage | undefined {
    return this.stages.get(jobId)
  }

  /**
   * #1430: one `execute_tool` client span per reported call, a child of the stage
   * it belongs to. A call that arrives with no stage on record is refused rather
   * than attached to a span that does not exist; the caller reports it.
   */
  toolEvent(job: JobRow, event: ToolEvent): 'ok' | 'duplicate' | 'no_stage' {
    const stage = this.stages.get(job.id)
    if (stage === undefined) return 'no_stage'
    const seen = this.seenCalls.get(job.id) ?? new Set<string>()
    if (seen.has(event.callId)) return 'duplicate'
    seen.add(event.callId)
    this.seenCalls.set(job.id, seen)
    // The bridge's own `at` is the start time when it can be read and is not in
    // the future: a call that happened before the callback arrived belongs at
    // the time it happened, and a clock skew falls back to now.
    const reported = event.at === '' ? Number.NaN : Date.parse(event.at)
    const now = Date.now()
    const span = startSpan(toolSpanName(event), toolSpanAttributes(job.id, stage.name, event), {
      kind: 3,
      traceId: stage.span.traceId,
      parent: stage.span,
      startedAt: Number.isFinite(reported) && reported <= now ? reported : now,
    })
    endSpan(span, event.outcome === 'ok' ? 'OK' : 'ERROR')
    return 'ok'
  }

  /**
   * The terminal transition is the job's last stage; the root then closes with the
   * ledger's own numbers. A job with no row says unknown, not a zero nobody measured.
   * The transition has already committed when this runs, so a failed ledger read
   * must not fail the callback, hold the lease or lose the job result.
   */
  close(job: JobRow, status: string): void {
    try {
      this.closeRoot(job, status)
    } catch (error) {
      log.warn('job span close failed', { trace: job.id, error: String(error) })
    }
  }

  private closeRoot(job: JobRow, status: string): void {
    const root = this.open.get(job.id)
    if (root === undefined) return
    // The ledger read is the only step that can fail. It runs, and is caught,
    // before the handle is dropped and before any child is exported: a locked
    // read must still end the root (saying unknown, not zero) and must not leave
    // a `finalize` child whose parent never closed.
    let totals: JobLedgerTotals | null = null
    try {
      totals = jobLedgerTotals(this.store, job.id)
    } catch (error) {
      log.warn('job span ledger read failed', { trace: job.id, error: String(error) })
    }
    this.open.delete(job.id)
    this.stages.delete(job.id)
    this.seenCalls.delete(job.id)
    const spanStatus = status === 'succeeded' ? 'OK' : 'ERROR'
    const finalize = startSpan('job.stage', { 'fledge.job.id': job.id, 'fledge.repo.id': job.repo_id, 'fledge.stage': 'finalize' }, { traceId: root.traceId, parent: root })
    endSpan(finalize, spanStatus, undefined, { 'fledge.stage.outcome': status })
    const attributes: Record<string, string | number | boolean> = { 'fledge.cost.known': totals?.known ?? false }
    if (totals !== null && totals.usd !== null) {
      attributes['fledge.cost.usd'] = totals.usd
      attributes['fledge.cost.currency'] = 'USD'
    }
    if (totals !== null && totals.inputTokens !== null) attributes['gen_ai.usage.input_tokens'] = totals.inputTokens
    if (totals !== null && totals.outputTokens !== null) attributes['gen_ai.usage.output_tokens'] = totals.outputTokens
    endSpan(root, spanStatus, undefined, attributes)
  }
}
