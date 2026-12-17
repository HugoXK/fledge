// #1936: the due-retry scheduler is the part of the job lifecycle that decides
// whether a failed attempt gets another chance. It keeps the retry decision
// beside its persisted row, readable without the 5k-line service.

import type { JobRow, Store } from '../db.js'
import { classifyFailure, providerRefusalCode } from '../lib/failure.js'
import { retryDecision, reviewRetryDecision } from '../lib/retry.js'
import { incCounter } from '../lib/metrics.js'

export function scheduleRetryForJob(store: Store, job: JobRow): boolean {
  if (job.kind !== 'iterate' && job.kind !== 'verify' && job.kind !== 'review') return false
  // A review that already recorded a score posted its verdict, so a blind retry
  // could post a second COMMENT set. `summary` is not that signal: every running
  // heartbeat writes it as the progress line (the bridge posts one after each
  // major step), so gating on it refused exactly the transient failures this
  // policy exists for. The residual case — comments posted but the terminal
  // callback lost — leaves no stored marker; it stays manual and is stated in
  // docs/architecture.md.
  if (job.kind === 'review' && job.review_score !== null) return false
  // #260: a provider refusal is not a transient stall. Retrying it burns the
  // slot against the same exhausted budget, which is what the owner observed.
  if (providerRefusalCode(job.error) !== null || (job.error_code ?? '').startsWith('PROVIDER_')) return false
  const repo = store.getRepo(job.repo_id)
  if (repo === undefined || repo.enabled !== 1) return false
  const failure = classifyFailure({ status: 'failed', error: job.error, kind: job.kind })
  const decision = job.kind === 'review' ? reviewRetryDecision(failure?.kind, job.retry_attempt) : retryDecision(failure?.kind, job.retry_attempt)
  if (!decision.retry) return false
  const key = `retry_pending:${job.id}`
  if (store.getSetting(key) !== undefined) return false
  const dueAt = new Date(Date.now() + decision.delayMs).toISOString()
  store.setSetting(key, JSON.stringify({
    dueAt,
    attempt: job.retry_attempt + 1,
    goal: job.goal,
    kind: job.kind,
    branch: job.branch,
    prUrl: job.pr_url,
    baseBranch: job.base_branch,
    workItemId: job.work_item_id,
    priority: job.priority,
  }))
  incCounter('fledge_retries_total', { kind: failure?.kind ?? 'unknown' }, 1, 'Scheduled retries')
  store.audit(job.user_id, 'job.retry_scheduled', `${job.id}: ${decision.reason}, due ${dueAt}`)
  store.recordJobEvent({ jobId: job.id, repoId: job.repo_id, userId: job.user_id, kind: 'job.retry_scheduled', step: job.kind, meta: `${decision.reason}; due ${dueAt}` })
  store.notify(job.user_id, 'job', `任务 ${job.id} 属于临时失败，将在约 ${Math.round(decision.delayMs / 60_000)} 分钟后自动重试。`)
  return true
}
