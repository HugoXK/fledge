import type { Config } from '../config.js'
import type { JobRow } from '../db.js'
import type { Translate } from '../i18n.js'
import { escapeHtml } from './layout.js'

// #1441: the job's trace lives on the instance's own trace backend; Fledge only
// links to it. Both halves are required — the operator's prefix and the id the
// dispatch recorded — so an instance that configures neither of the two renders
// nothing rather than a dead link.
export function jobTraceLink(t: Translate, config: Config, job: JobRow): string {
  const base = config.otel.traceUiBaseUrl
  const traceId = job.otel_trace_id
  if (base === '' || traceId === null) return ''
  const href = escapeHtml(`${base}${traceId}`)
  return `\n    <p class="fine" data-trace-link="1">${escapeHtml(t('追踪', 'Trace'))}: <a href="${href}" rel="noreferrer noopener" target="_blank">${escapeHtml(t('在追踪后端打开这个任务', 'Open this job in the trace backend'))}</a> <code>${escapeHtml(traceId)}</code> — ${escapeHtml(t('这是派发 span 的 trace id，不是上面的日志检索令牌；后端地址由实例的 OTEL_TRACE_UI_BASE_URL 决定。', 'this is the dispatch span\'s trace id, not the log search token above; the backend address comes from the instance\'s OTEL_TRACE_UI_BASE_URL.'))}</p>`
}
