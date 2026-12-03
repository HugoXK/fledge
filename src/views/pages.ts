import type { Config } from '../config.js'
import type { CostReport } from '../metrics/cost.js'
import type { ActionRow, AlertView, AuditRow, DeploymentRollbackRow, DeploymentRow, FeedbackTriageRow, JobEventRow, JobRow, ModelProviderRow, NotificationOutboxRow, NotificationRow, OwnedSearch, PostmortemRecurrenceRow, PostmortemRow, ProviderModelRow, ReleaseRow, RepoInstanceRow, RepoRow, ReviewTrendWindow, SecurityFindingRow, SessionRow, UserRow, ApiTokenRow, WorkflowFailureRow, WorkItemRow, TaskRelationRow } from '../db.js'
import { isVerifiedFixed } from '../lib/securityFindings.js'
import { isTerminalStatus } from '../lib/replay.js'
import { assetUrl } from '../lib/assetVersion.js'
import { redactCommand, type DriftAssessment, type EnvironmentCurrent, type ReleaseSnapshot } from '../lib/deployments.js'
import type { ReviewRoutingRow } from '../db/reviewRouting.js'
import { agreementContent } from '../users/agreements.js'
import { quotaView } from '../gateway/quota.js'
import { humanTimeShort } from '../lib/time.js'
import { jobTraceLink } from './traceLink.js'
import { nextRun, type NextRun, type NextRunState } from '../lib/nextRun.js'
import type { ClockState } from '../repos/app.js'
import { aheadOfViewer, queueRanks, rankQueued, type QueueRank } from '../lib/queueRank.js'
import { levelFromRank, PRIORITY_LEVELS } from '../lib/priority.js'
import { RELATION_KINDS, relationKindLabel, type RelationKind } from '../lib/relations.js'
import { DECISION_KINDS, DEFAULT_DECISION, decisionKindLabel } from '../lib/taskDecision.js'
import { DISCOVERY_INTERVALS, ITERATION_INTERVALS, REVIEW_INTERVALS, intervalLabel, normalizeInterval } from '../lib/intervals.js'
import { escapeHtml, layout, money, quotaMoney, type PageNotification, type Viewer } from './layout.js'
import { appearanceCard } from './appearanceCard.js'
import { badge, deliveryStatusLabel, failureActionLabel, instanceReason, permissionLabel, readinessBadge, repoRoleLabel, roleLabel, statusLabel, triggerLabel } from './statusText.js'
import { jobStrategyBlock, type JobStrategyView } from './strategy.js'
import { reviewRoutingCard } from './reviewRoutingCard.js'
import { renderState, stateCell, type StateAction } from './states.js'
import { maskEmail, maskIp, redact } from '../lib/secrets.js'
import { REVIEW_INSTRUCTION_LABEL, reviewInstructionFromGoal } from '../lib/followUpInstruction.js'
import { isTemporalStatus, summariseDelta, type TemporalDelta } from '../lib/temporal.js'
import { icon } from './icons.js'
import { firstRunOutcome, setupChecklist, type SetupState, type SetupStepKey } from './checklist.js'
import { oauthConfigured, tokenLoginEnabled } from '../auth/login.js'
import { allowedRepoRoles, type RepoRole } from '../lib/repoRole.js'
import { parseSkillBundleRecord, type SkillBundleSourceRow } from '../lib/skillBundle.js'
// #369: the job page reads the bundle back from the row and re-hashes it, so the
// page never prints "verified" for bytes that no longer match the hash.
import { diffContextBundles, readContextBundle, verifyContextBundle } from '../lib/contextBundle.js'
import type { AdherenceRecord, AdherenceStatus, ClauseStatus, ClauseResult } from '../lib/instructions.js'
import { WORK_ITEM_STATES, WORK_ITEM_TRANSITIONS, workItemStateLabel, type WorkItemState } from '../lib/workItems.js'
import { PAT_EXPIRY_CHOICES } from '../lib/tokens.js'
import { ATTRIBUTION_FIELDS, attributionGroundFor } from '../lib/attribution.js'
import type { AttributionGround, AttributionGroundState, AttributionKey } from '../lib/attribution.js'
import { followUpLinks, summariseDeliveries, type DeliveryOutcomeRow } from '../lib/deliveryOutcome.js'
import { parseEvidenceJson } from '../lib/evidence.js'
import { planPacketHash } from '../lib/planDecision.js'
import { changeStoryFacts, type ChangeStory, type ChangeStoryFact } from '../lib/changeStory.js'
import type { PreviewResult } from '../schedules/preview.js'
import { intervalFieldText, type FrozenSnapshotField, type ScheduleConsoleState } from '../schedules/console.js'
import { contractOf, resolveWorkType, workTypeLabel, workTypePurpose } from '../lib/workTypes.js'
import { parseTriageJson, triageSummaryLine } from '../lib/triage.js'
import { repositoryPolicy, resolvePolicy, type PolicyFieldValues } from '../lib/policy.js'
import { MIN_DISCOVERY_INTERVAL_MINUTES, carryOverHeaderFromBlock, carryOverHeaderText, parseCarryOverReport } from '../jobs/continuity.js'
import { parseModelRun } from '../lib/modelRun.js'
import { mergeReadiness, parsePathGuard, parseVerification } from '../lib/verification.js'
import { reviewMergeCard, reviewMergeState, type PullTip } from './reviewMerge.js'
import { parseAdversarialRecord, type AdversarialRecord } from '../lib/adversarialReview.js'
import { UNTRUSTED_EVENT_KIND } from '../lib/firewall.js'
import { parseUntrustedMeta } from '../lib/untrusted.js'
import { releaseSurface, type ReleaseSurface } from '../lib/releaseSurface.js'
import type { ReleaseDispatchPreview } from '../lib/releaseDispatch.js'
import { readReleaseNotesProvenance, readReleaseNotesSources } from '../releases/notes.js'
import { readReleaseAnalysis } from '../releases/analysis.js'
import { compareRunning, type ReleaseStatusSnapshot } from '../lib/releaseStatus.js'
import { readBackupStatus, readRestoreDrill, SHA256_MAX_BYTES, type BackupCopyStatus, type BackupStatus, type RestoreDrillStatus } from '../lib/backupStatus.js'
import { planBackupExpiry, type BackupExpiryPlan } from '../../scripts/lib/backup-manifest.mjs'
import { RETENTION_CLASSES, RETENTION_IDLE_TABLES, RETENTION_SETTINGS_CLASS, type RetentionId } from '../../scripts/lib/retention.mjs'
import { classifyFailure, failureLabel, failureSentence, type FailureAction, type FailureKind } from '../lib/failure.js'
import { filterTrials, trialCounts, trialStateOf, TRIAL_DAYS, type TrialCandidateSource, type TrialFilter } from '../lib/trials.js'
import { STAGE_MODES } from '../lib/stages.js'
import { JOB_FILTER_KINDS, JOB_FILTER_STATUSES, jobFilterIsActive, jobFilterLabels, jobFilterParams, kindFilterLabel, statusFilterLabel, type JobFilter } from '../lib/jobFilters.js'
import type { InstallationRepo } from '../repos/app.js'
import { localizeMessage, localizeNotification, translator, type Locale, type Translate } from '../i18n.js'
import type { AutomationHealthSummary } from '../jobs/automationHealth.js'
import { DEFAULT_SLOW_QUERY_MS, type DatabaseHealth, type QueryHealthSummary } from '../lib/dbHealth.js'
import { parseTeam, type TeamLiveState, type TeamQuestionState } from '../flybot/instances.js'
import type { ChiefMessage } from '../lib/chiefTranscript.js'
import type { PlatformStopRecord } from '../jobs/service.js'

export interface InboxQuestion extends TeamQuestionState {
  repoId: string
  repoLabel: string
  /**
   * #381: a paused Fledge job can raise a decision. Such a card has no live
   * session and is answered into the job's retry, so the view marks its source.
   */
  source?: 'team' | 'job'
  jobId?: string
}

function advancedViewer(viewer: Viewer): boolean {
  return viewer.user.role === 'superadmin' && viewer.preview !== true
}

function csrf(viewer: Viewer): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(viewer.csrfToken)}" />`
}

// #379: the ledger's state labels. A fixed row is only called verified when it
// still carries the evidence the fix rested on; the store refuses to write one
// without it, and this helper is the second guard for an older or hand-built
// row. A regressed row names the job the finding was dismissed in.
function findingStateText(t: Translate, row: { state: string; reason: string | null; dismissed_in_job: string | null }): string {
  if (row.state === 'open') return t('未修复', 'Open')
  if (row.state === 'dismissed') return t('已忽略', 'Dismissed')
  if (row.state === 'regressed') {
    return row.dismissed_in_job === null
      ? t('回归（此前已修复）', 'Regressed (was fixed)')
      : t(`回归（在任务 ${row.dismissed_in_job} 被忽略）`, `Regressed (dismissed in job ${row.dismissed_in_job})`)
  }
  return isVerifiedFixed(row)
    ? t(`已修复 — ${row.reason ?? ''}`, `Fixed — ${row.reason ?? ''}`)
    : t('已修复（没有记录证据，未核实）', 'Fixed (no evidence recorded)')
}

// #379: the repository card lists the four states and offers the two written
// decisions. The forms are maintainer-only, matching the routes; the listing
// itself is readable by whoever can see the repository.
function securityFindingsCard(t: Translate, viewer: Viewer, repo: RepoRow, rows: SecurityFindingRow[]): string {
  const count = (state: string): number => rows.filter((row) => row.state === state).length
  const summary = `Open ${count('open')} · Fixed ${count('fixed')} · Regressed ${count('regressed')} · Dismissed ${count('dismissed')}`
  const actions = (row: SecurityFindingRow): string => {
    if (repo.repo_role !== 'maintainer') return ''
    const base = `/repos/${escapeHtml(repo.id)}/security-findings/${escapeHtml(encodeURIComponent(row.id))}`
    const hidden = csrf(viewer)
    return `<div class="row">
      <form method="post" action="${base}/dismiss" class="row">
        ${hidden}
        <input name="reason" maxlength="500" required placeholder="${escapeHtml(t('忽略理由', 'Reason for dismissing'))}" />
        <button class="btn btn-ghost" type="submit">${escapeHtml(t('忽略', 'Dismiss'))}</button>
      </form>
      <form method="post" action="${base}/fix" class="row">
        ${hidden}
        <input name="evidence" maxlength="500" required placeholder="${escapeHtml(t('修复证据（提交、链接或测量值）', 'Fix evidence (commit, link or measurement)'))}" />
        <button class="btn btn-ghost" type="submit">${escapeHtml(t('标记已修复', 'Mark fixed'))}</button>
      </form>
    </div>`
  }
  const list = rows.length === 0
    ? `<p class="muted">${escapeHtml(t('还没有任务上报过安全发现。', 'No job has reported a security finding yet.'))}</p>`
    : `<div class="list">${rows.map((row) => {
      const reason = row.reason === null || row.reason === '' || row.state === 'open'
        ? ''
        : `<small class="muted">${escapeHtml(row.reason)}</small>`
      return `<div class="list-row"><div class="list-main"><strong><code>${escapeHtml(row.id)}</code></strong>
        <small>${escapeHtml(findingStateText(t, row))} · ${escapeHtml(t('首次', 'first'))} ${escapeHtml(row.first_seen_job)} · ${escapeHtml(t('最近', 'last'))} ${escapeHtml(row.last_seen_job)}</small>
        ${reason}${actions(row)}</div></div>`
    }).join('')}</div>`
  return `<section class="card" id="security">
    <h2>${escapeHtml(t('安全发现', 'Security findings'))}</h2>
    <p class="muted">${escapeHtml(t('这些是任务上报的 id，不是 GitHub 的告警库；某个 id 在后续任务里没出现，不能当作已修复。', "These are ids reported by jobs, not GitHub's alert store; an id that a later job does not report is not evidence of a fix."))}</p>
    <p class="fine">${escapeHtml(summary)}</p>
    ${list}
  </section>`
}

// #379: the job page names what this job last reported and where a dismissed
// finding was dismissed, so a regression is readable without leaving the job.
function jobSecurityFindingsCard(t: Translate, rows: SecurityFindingRow[]): string {
  if (rows.length === 0) return ''
  return `<section class="card" data-security-findings>
    <h2>${escapeHtml(t('安全发现', 'Security findings'))}</h2>
    <p class="muted">${escapeHtml(t('本任务最近上报的 id，不是 GitHub 的告警库。', "The ids this job last reported — not GitHub's alert store."))}</p>
    <div class="list">${rows.map((row) => `<div class="list-row"><div class="list-main"><strong><code>${escapeHtml(row.id)}</code></strong><small>${escapeHtml(findingStateText(t, row))}</small></div></div>`).join('')}</div>
  </section>`
}


// #540: a console write carries the revision it rendered and a key that a double
// submit replays. One renderer, so run, plan, review, triage, start, scope,
// verify, execute, resume and retry all name the same two fields.
function commandHidden(fields: { revision: number; idempotencyKey: string } | undefined): string {
  if (fields === undefined) return ''
  return `<input type="hidden" name="expected_revision" value="${fields.revision}" /><input type="hidden" name="idempotency_key" value="${escapeHtml(fields.idempotencyKey)}" />`
}

// #852: a provider can stop offering a model it used to serve, and the row keeps
// the first day it said so. The marker only ever reads that column; a model that
// has answered is never labelled, and nothing here guesses a state.
function retiredOn(model: { retired_at?: string | null }): string {
  return model.retired_at === null || model.retired_at === undefined ? '' : String(model.retired_at).slice(0, 10)
}

function retiredMark(model: { retired_at?: string | null }, t: Translate): string {
  return retiredOn(model) === '' ? '' : ` · ${t('已下架', 'retired')}`
}

function infoTip(text: string): string {
  return `<button type="button" class="info-tip" data-inline-target aria-label="${escapeHtml(text)}" aria-expanded="false" data-tip="${escapeHtml(text)}">${icon('info', 12)}</button>`
}

function recurrenceRepositories(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function preventiveActionHtml(value: string | null): string {
  if (value === null || value === '') return '—'
  return /^https?:\/\//.test(value)
    ? `<a href="${escapeHtml(value)}" target="_blank" rel="noreferrer">${escapeHtml(value)}</a>`
    : `<code>${escapeHtml(value)}</code>`
}

// Counts on the path-guard line are read as plain numbers in both languages.
function formatCount(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
}

export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return '<1s'
  // #1057: each band rounds to its own precision, so its top end can round up
  // to the unit it has just completed ("60s", "60m", "24.0h"). Report the next
  // unit at that point instead; a value never prints a unit it has finished.
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  if (ms < 60_000) return '1m'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  if (ms < 3_600_000) return '1h'
  const hours = (ms / 3_600_000).toFixed(1)
  if (Number(hours) < 24) return `${hours}h`
  return `${(ms / 86_400_000).toFixed(1)}d`
}

function jobEventDetail(t: Translate, event: JobEventRow): string {
  if (event.kind === 'team.role' && event.meta !== null) {
    try {
      const parsed = JSON.parse(event.meta) as { calls?: unknown; tool?: unknown; activity?: unknown }
      const calls = typeof parsed.calls === 'number' ? parsed.calls : null
      const tool = typeof parsed.tool === 'string' && parsed.tool !== '' ? parsed.tool : ''
      const activity = typeof parsed.activity === 'string' && parsed.activity !== '' ? parsed.activity : ''
      const bits = [calls === null ? '' : t(`${calls} 次调用`, `${calls} calls`), tool, activity].filter((value) => value !== '')
      if (bits.length > 0) return bits.join(' · ')
    } catch {}
  }
  return (event.meta ?? '—').slice(0, 240)
}

function alertText(t: Translate, alert: AlertView): string {
  switch (alert.kind) {
    case 'job_stalled':
      return t(`任务 ${alert.jobId ?? ''} 已 ${alert.minutes ?? '?'} 分钟没有回调，可能已卡住`, `Job ${alert.jobId ?? ''} has not called back for ${alert.minutes ?? '?'} minutes and may be stuck`)
    case 'job_slow':
      return t(`任务 ${alert.jobId ?? ''} 已 ${alert.minutes ?? '?'} 分钟没有回调`, `Job ${alert.jobId ?? ''} has not called back for ${alert.minutes ?? '?'} minutes`)
    case 'pr_stale':
      return t(`PR 已打开 ${alert.hours ?? '?'} 小时`, `PR has been open for ${alert.hours ?? '?'} hours`)
    case 'credential_invalid':
      return t(`GitHub 凭据状态：${alert.state ?? 'unknown'}`, `GitHub credential state: ${alert.state ?? 'unknown'}`)
    case 'budget_near_limit':
      return t(
        `30 天已用 ${quotaMoney(alert.spentCny ?? 0)} / ${quotaMoney(alert.budgetCny ?? 0)}`,
        `spent ${quotaMoney(alert.spentCny ?? 0)} of ${quotaMoney(alert.budgetCny ?? 0)} in 30 days`,
      )
    // #1198: the admission guard refuses every job while the clock is `fail`,
    // and the sentence names the number the guard compared, so a reader can
    // tell a 28-minute host drift from a threshold they need to look up.
    case 'clock_skew':
      return t(
        `进程时钟与 GitHub 时间相差 ${alert.skewSeconds ?? '?'} 秒，超过 ${alert.thresholdSeconds ?? '?'} 秒阈值，所有任务都会被拒绝。修正主机时间（timedatectl set-ntp true）后，/readyz 会在一个测量窗口内恢复 200。`,
        `The process clock is ${alert.skewSeconds ?? '?'} seconds from GitHub time, past the ${alert.thresholdSeconds ?? '?'}-second threshold, so every job is refused. Correct the host clock (timedatectl set-ntp true) and /readyz returns 200 within one measurement window.`,
      )
    default:
      return alert.message
  }
}

function alertHref(alert: AlertView): string {
  if (alert.repoId !== undefined && alert.jobId !== undefined) return `/repos/${alert.repoId}/jobs/${alert.jobId}`
  if (alert.repoId !== undefined) return `/repos/${alert.repoId}`
  return ''
}

function alertRows(t: Translate, alerts: AlertView[]): string {
  return alerts.map((alert) => {
    const href = alertHref(alert)
    const level = alert.level === 'critical' ? t('严重', 'Critical') : alert.level === 'warning' ? t('警告', 'Warning') : t('提示', 'Info')
    const link = alert.prUrl !== undefined
      ? `<a class="link" href="${escapeHtml(alert.prUrl)}" target="_blank" rel="noreferrer">PR</a>`
      : href === '' ? '' : `<a class="link" href="${escapeHtml(href)}">${escapeHtml(t('打开', 'Open'))}</a>`
    return `<tr><td><span class="badge ${alert.level === 'critical' ? 'bad' : alert.level === 'warning' ? 'busy' : ''}">${escapeHtml(level)}</span></td><td>${escapeHtml(alert.kind)}</td><td>${escapeHtml(alert.repoLabel ?? '')}${alert.repoLabel === undefined || alert.repoLabel === '' ? '' : ' · '}${escapeHtml(alertText(t, alert))}</td><td>${link}</td></tr>`
  }).join('')
}

// #1198: `fail` is the only clock verdict a user has to act on, and it is read
// from the same object `/readyz` and `Jobs.enqueue` read. It renders as a banner
// above the collapsed secondary section rather than as a row in the alert table:
// the table lives inside that collapsed section, and a refused job is not a
// detail a user should have to expand "More" to discover.
function clockFailAlert(clock: ClockState | undefined): AlertView | null {
  if (clock === undefined || clock.state !== 'fail') return null
  return {
    kind: 'clock_skew',
    level: 'critical',
    message: '',
    skewSeconds: clock.skewSeconds ?? 0,
    thresholdSeconds: clock.thresholdSeconds,
  }
}

// #1255: the same banner on every page that can start or promise work. The
// dashboard shipped it in #1198 and the repository page — the page with Run now
// and the next-run line — said nothing, so this is one renderer rather than a
// second sentence about the same fact.
function clockFailBanner(clock: ClockState | undefined, t: Translate): string {
  const alert = clockFailAlert(clock)
  if (alert === null) return ''
  return `<div class="banner bad" id="clock-fail" role="alert"><strong>${escapeHtml(t('平台时钟未通过校验', 'The platform clock failed its check'))}</strong> ${escapeHtml(alertText(t, alert))}</div>`
}

function failureHref(action: FailureAction, repoId: string): string {
  if (action === 'reauthorize') return `/auth/github/reauthorize?next=${encodeURIComponent(`/repos/${repoId}`)}`
  if (action === 'settings') return '/settings'
  if (action === 'repo' || action === 'refresh') return `/repos/${repoId}`
  return ''
}



function agreementHtml(text: string): string {
  return text
    .split(/\n\n/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('')
}


function intervalOptions(t: Translate, selected = 1440, values = ITERATION_INTERVALS): string {
  const current = normalizeInterval(selected)
  const list = values.includes(current) ? values : [...values, current].sort((a, b) => a - b)
  return list
    .map((value) => `<option value="${value}"${value === current ? ' selected' : ''}>${escapeHtml(intervalLabel(value, t))}</option>`)
    .join('')
}

function reviewIntervalOptions(t: Translate, selected = 1440): string {
  return intervalOptions(t, selected, REVIEW_INTERVALS)
}

// #471: one field-error pair for every form that refuses one field. The message
// is rendered by `fieldErrorHtml` and the attributes the control needs come from
// `fieldErrorAttrs`, so the id the control names and the element that carries it
// cannot drift apart. Only the first invalid control asks for focus: HTML gives
// `autofocus` to the first element that has it, and a second one would be dead
// weight that also puts the reader on the wrong field.
export interface FieldError {
  id: string
  text: string
}

export function fieldErrorAttrs(error: FieldError | undefined, focus = false): string {
  if (error === undefined) return ''
  return ` aria-invalid="true" aria-describedby="${escapeHtml(error.id)}"${focus ? ' autofocus data-field-error-focus' : ''}`
}

export function fieldErrorHtml(error: FieldError | undefined): string {
  if (error === undefined) return ''
  return `<span class="field-error" id="${escapeHtml(error.id)}" role="alert">${escapeHtml(error.text)}</span>`
}


function goalTemplateSelect(t: Translate, target: string): string {
  return `<label>${escapeHtml(t('任务模板', 'Task template'))}
    <select data-goal-template data-goal-target="${escapeHtml(target)}">
      <option value="">${escapeHtml(t('选择一个模板…', 'Choose a template…'))}</option>
      <option value="bug" data-text="Reproduce one concrete, user-visible bug. Write a failing test first, make the smallest correct fix, run the relevant tests, and open one PR. Do not refactor unrelated code.">${escapeHtml(t('修一个可复现 bug', 'Fix a reproducible bug'))}</option>
      <option value="tests" data-text="Add focused tests for one existing module's highest-risk failure path. Write the failing test first, then the smallest fix or test-only change, and open one PR.">${escapeHtml(t('补关键测试', 'Add focused tests'))}</option>
      <option value="docs" data-text="Fix one place where the docs or comments disagree with the code. Verify the code first, make the smallest documentation change, and open one PR. Do not add unproven features.">${escapeHtml(t('修正文档/注释', 'Fix docs or comments'))}</option>
      <option value="deps" data-text="Check one dependency for a real security or compatibility issue. Make the smallest safe upgrade, run the existing tests, record pass/fail, and open one PR. Do not upgrade unrelated packages.">${escapeHtml(t('处理一个依赖问题', 'Handle one dependency issue'))}</option>
    </select>
  </label>`
}

function jobKindLabel(t: Translate, job: { kind: string }): string {
  // #568: the chain used to fall through to 迭代 / Iterate for a kind it did not
  // name, and `scope` and `verify` were missing, so two real kinds read as a
  // third. One label table (`KIND_LABELS` in `lib/jobFilters.ts`) is the source;
  // `research` stays here only for a row written before the type dropped it.
  if (job.kind === 'research') return t('分析', 'Research')
  return kindFilterLabel(t, job.kind)
}

function jobLinks(job: JobRow): string {
  const links = [
    job.pr_url === null ? '' : `<a href="${escapeHtml(job.pr_url)}" target="_blank" rel="noreferrer">PR</a>`,
    job.issue_url === null ? '' : `<a href="${escapeHtml(job.issue_url)}" target="_blank" rel="noreferrer">Issue</a>`,
  ].filter((link) => link !== '')
  return links.length === 0 ? '—' : links.join(' · ')
}

function jobSummary(locale: Locale, t: Translate, job: JobRow): string {
  // #231: the failure code decides the sentence; the dictionary stays for a row
  // that carries no code (a job written before the column, or a free-text summary).
  const byCode = job.summary === null || job.summary.trim() === '' ? failureSentence(t, job.error_code) : null
  // #458: the row is written through the redactor, but a row stored before that
  // change still holds the raw text, so the render pass is the second line of
  // defence. Every summary cell and the job page go through this function.
  const raw = redact((byCode ?? localizeMessage(locale, (job.summary ?? job.error ?? '').trim()) ?? '').trim())
  const cost = job.cost_usd > 0 ? ` · $${job.cost_usd.toFixed(4)}` : ''
  if (job.kind === 'review') {
    const score = job.review_score === null ? '' : ` · ${job.review_score}/100`
    const meaningful = raw !== '' && raw !== 'probe' && raw.length >= 12
    return meaningful ? `${raw}${score}${cost}` : `${t('审核完成', 'Review completed')}${score}${cost}`
  }
  if (raw === '' || raw === 'probe' || raw.length < 8) {
    if (job.status === 'succeeded') return `${job.kind === 'research' ? t('分析完成', 'Research completed') : t('任务完成', 'Job completed')}${cost}`
    if (job.status === 'failed') return `${job.kind === 'research' ? t('分析失败', 'Research failed') : t('任务失败', 'Job failed')}${cost}`
    if (job.status === 'paused') return `${t('已暂停', 'Paused')}${cost}`
    if (job.status === 'cancelled') return `${t('已取消', 'Cancelled')}${cost}`
    return '—'
  }
  return `${raw}${cost}`
}

function jobTeamStats(job: JobRow): Array<{ role: string; label: string; calls: number; activity: string; tool: string; step: string; lastActivityAt: number | null }> | null {
  if (job.team_stats_json === null) return null
  try {
    const parsed = JSON.parse(job.team_stats_json) as Array<Record<string, unknown>>
    if (!Array.isArray(parsed)) return null
    return parsed.filter((entry) => typeof entry.role === 'string').map((entry) => ({
      role: String(entry.role),
      label: typeof entry.label === 'string' ? entry.label : String(entry.role),
      calls: typeof entry.calls === 'number' ? entry.calls : 0,
      activity: typeof entry.activity === 'string' ? entry.activity : 'idle',
      tool: typeof entry.tool === 'string' ? entry.tool : '',
      step: typeof entry.step === 'string' ? entry.step : '',
      lastActivityAt: typeof entry.lastActivityAt === 'number' ? entry.lastActivityAt : null,
    }))
  } catch {
    return null
  }
}

// #368: what the job claimed and what the instance observed are two facts, and the
// page must not print the first as the second. The reconstruction of a row that
// predates the ground column lives in `attributionGroundFor` (#1190), shared with
// the change-story row and the console so the three cannot answer differently;
// the stored record still wins, which is the rule the dataset export reads too.
const GROUND_STATE_ORDER: Record<AttributionGroundState, number> = { grounded: 0, unobserved: 1, 'no-observation': 2 }

function groundOf(job: JobRow): AttributionGround | null {
  return attributionGroundFor({
    groundJson: job.attribution_ground_json,
    attributionJson: job.attribution_json,
    teamStatsJson: job.team_stats_json,
  })
}

export function jobAttribution(t: Translate, job: JobRow): string {
  const ground = groundOf(job)
  if (ground === null) return ''
  const byRole = new Map<string, { role: string; keys: AttributionKey[]; state: AttributionGroundState }>()
  const add = (role: string, key: AttributionKey, state: AttributionGroundState): void => {
    const entry = byRole.get(role) ?? { role, keys: [], state }
    entry.keys.push(key)
    // One ungrounded key speaks for the role: a seat seen on one kind of work and
    // not on another is not a grounded seat.
    if (GROUND_STATE_ORDER[state] > GROUND_STATE_ORDER[entry.state]) entry.state = state
    byRole.set(role, entry)
  }
  for (const step of ground.steps) {
    if (step.claimed !== null) add(step.claimed, step.key, step.state)
    // An observation that did not name the claimed seat is printed beside it,
    // unmarked, because it is what the server saw rather than what the job said.
    if (step.observed !== null && step.observed !== step.claimed) add(step.observed, step.key, 'grounded')
  }
  return [...byRole.values()].map(({ role, keys, state }) => {
    // "wrote" and "implemented" stay one contribution when one role did both, the
    // same rule `attributionJourney` applies.
    const shown = keys.includes('implementedBy') ? keys.filter((key) => key !== 'writtenBy') : keys
    const labels = shown.map((key) => {
      const field = ATTRIBUTION_FIELDS.find((entry) => entry.key === key)
      return field === undefined ? key : t(field.zh, field.en)
    })
    const marker = state === 'unobserved'
      ? t('声称，未观察', 'claimed, not observed')
      : state === 'no-observation' ? t('声称，未核实', 'claimed, not verified') : ''
    return `${role} ${labels.join(' + ')}${marker === '' ? '' : ` · ${marker}`}`
  }).join(' · ')
}

function jobPlainSummary(locale: Locale, t: Translate, job: JobRow, max = 160): { full: string; short: string } {
  const full = jobSummary(locale, t, job)
  return { full, short: full.length > max ? `${full.slice(0, max)}…` : full }
}

/** What an empty job list says; the action belongs to the page that renders it. */
interface EmptyJobs {
  title?: string
  body: string
  action?: StateAction
}

function jobRows(locale: Locale, jobs: JobRow[], empty?: EmptyJobs, ranks?: Map<string, QueueRank>): string {
  const t = translator(locale)
  if (jobs.length === 0) return stateCell(4, { kind: 'empty', title: empty?.title ?? t('还没有任务。', 'No jobs yet.'), body: empty === undefined ? t('添加仓库并选择角色后运行一次；每个任务只开一个 PR。', 'Add a repository, choose a role and run one job; each job opens at most one pull request.') : empty.body, action: empty?.action ?? { href: '/dashboard#add-repo', label: t('添加仓库', 'Add repository') } })
  return jobs
    .map((job) => {
      const summary = jobPlainSummary(locale, t, job)
      const attribution = jobAttribution(t, job)
      const rank = job.status === 'queued' ? ranks?.get(job.id) : undefined
      return `<tr data-job-id="${escapeHtml(job.id)}">
        <td class="job-cell" data-label="${escapeHtml(t('任务', 'Job'))}">
          <a href="/repos/${escapeHtml(job.repo_id)}/jobs/${escapeHtml(job.id)}"><code>${escapeHtml(job.id)}</code></a> <span class="badge kind">${escapeHtml(jobKindLabel(t, job))}</span>
          <small class="job-meta">${escapeHtml(triggerLabel(t, job.trigger))} · ${escapeHtml(humanTimeShort(job.created_at))}</small>${rank === undefined ? '' : `<small class="job-meta" title="${escapeHtml(t('队列位置按优先级、再按到达顺序', 'queue position by priority, then arrival'))}" data-queue-rank>#${rank.position}/${rank.total} · ${escapeHtml(levelFromRank(job.priority))}</small>`}
        </td>
        <td data-job-status data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, job.status)}${classifyFailure(job) === null ? '' : `<br /><small class="muted">${escapeHtml(failureLabel(t, classifyFailure(job)!.kind))}</small>`}</td>
        <td class="job-links" data-label="${escapeHtml(t('PR / Issue', 'PR / Issue'))}">${jobLinks(job)}</td>
        <td data-job-summary class="job-summary" data-priority="low" data-label="${escapeHtml(t('摘要', 'Summary'))}"><span data-job-summary-text title="${escapeHtml(summary.full)}">${escapeHtml(summary.short)}</span>${attribution === '' ? '' : `<small class="muted" data-job-attribution>${escapeHtml(attribution)}</small>`}</td>
      </tr>`
    })
    .join('')
}

function jobTable(locale: Locale, jobs: JobRow[], empty: EmptyJobs | undefined, table: { id: string; name?: string; ranks?: Map<string, QueueRank> }): string {
  const t = translator(locale)
  const name = escapeHtml(table.name ?? t('任务', 'Jobs'))
  return `<div class="table-scroll"><table class="job-table table-priority" id="${escapeHtml(table.id)}" aria-label="${name}"><thead><tr><th>${escapeHtml(t('任务', 'Job'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('PR / Issue', 'PR / Issue'))}</th><th data-priority="low">${escapeHtml(t('摘要', 'Summary'))}</th></tr></thead><tbody>${jobRows(locale, jobs, empty, table.ranks)}</tbody></table></div>`
}

function jobList(locale: Locale, jobs: JobRow[], repoLabels: Map<string, string> = new Map(), empty?: EmptyJobs): string {
  const t = translator(locale)
  if (jobs.length === 0) return renderState({ kind: 'empty', title: empty?.title ?? t('还没有任务。', 'No jobs yet.'), body: empty === undefined ? t('添加仓库并选择角色后运行一次；每个任务只开一个 PR。', 'Add a repository, choose a role and run one job; each job opens at most one pull request.') : empty.body, action: empty?.action ?? { href: '/dashboard', label: t('打开仓库', 'Open a repository') } })
  return `<div class="list">${jobs
    .map((job) => {
      const summary = jobPlainSummary(locale, t, job, 100)
      const label = repoLabels.get(job.repo_id)
      const links = jobLinks(job)
      return `<div class="list-row" data-job-id="${escapeHtml(job.id)}">
        <div class="list-main">
          <div class="list-title">${badge(t, job.status)} <span class="badge kind">${escapeHtml(jobKindLabel(t, job))}</span> <a class="list-title-link" href="/repos/${escapeHtml(job.repo_id)}/jobs/${escapeHtml(job.id)}" title="${escapeHtml(summary.full)}"><span>${escapeHtml(summary.short)}</span></a></div>
          <small>${label === undefined ? '' : `${escapeHtml(label)} · `}<a href="/repos/${escapeHtml(job.repo_id)}/jobs/${escapeHtml(job.id)}"><code>${escapeHtml(job.id)}</code></a> · ${escapeHtml(triggerLabel(t, job.trigger))} · ${escapeHtml(humanTimeShort(job.created_at))}${links === '—' ? '' : ` · ${links}`}</small>
        </div>
      </div>`
    })
    .join('')}</div>`
}

export function inboxSection(locale: Locale, viewer: Viewer, questions: InboxQuestion[], returnTo: string): string {
  const t = translator(locale)
  const cards = questions.length === 0
    ? `<p class="muted">${escapeHtml(t('没有待回答的问题。', 'No open questions.'))}</p>`
    : questions
    .map((question) => {
      const options = question.options
        .map((option) => `<label class="option-card"><input type="${question.multiSelect ? 'checkbox' : 'radio'}" name="selected" value="${escapeHtml(option)}" /><span>${escapeHtml(option)}</span></label>`)
        .join('')
      return `<div class="question-card" data-question="${escapeHtml(question.id)}">
        <div class="question-head">
          <strong>${escapeHtml(question.question || t('团队提问', 'Team question'))}</strong>
          ${question.source === 'job' && question.jobId !== undefined ? `<a class="badge" href="/repos/${escapeHtml(question.repoId)}/jobs/${escapeHtml(question.jobId)}">${escapeHtml(t('来自任务', 'From a job'))}</a>` : ''}
          <a class="badge" href="/repos/${escapeHtml(question.repoId)}${advancedViewer(viewer) ? '/team' : '#inbox'}">${escapeHtml(question.repoLabel)}</a>
        </div>
        ${question.detail === '' ? '' : `<p class="fine">${escapeHtml(question.detail)}</p>`}
        <form method="post" action="/repos/${escapeHtml(question.repoId)}/team/answer" class="form question-form" data-answer-form>
          ${csrf(viewer)}
          <input type="hidden" name="sessionId" value="${escapeHtml(question.sessionId)}" />
          <input type="hidden" name="questionId" value="${escapeHtml(question.id)}" />
          <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
          ${options === '' ? '' : `<div class="question-options">${options}</div>`}
          <div class="question-answer-row">
            <input class="question-custom" name="custom" placeholder="${escapeHtml(t('也可以填写自己的答案…', 'Or type your own answer…'))}" autocomplete="off" />
            <button class="btn btn-small" type="submit">${escapeHtml(t('发送回答', 'Send answer'))}</button>
          </div>
          <p class="fine bad question-error" data-question-error hidden></p>
        </form>
      </div>`
    })
    .join('')
  return `<section class="card inbox" id="inbox" aria-live="polite"${questions.length === 0 ? ' hidden' : ''}>
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('需要你处理', 'Needs your input'))}</div>
        <h2>${escapeHtml(t('工作区在等你回答', 'Workspace is waiting for you'))} <span class="count" data-inbox-count>${questions.length}</span></h2>
        <p class="muted">${escapeHtml(t('回答会直接发送给正在运行的团队，不需要进入仓库工作台。', 'Answers go straight to the running team; you do not need to open the repository console.'))}</p>
      </div>
      ${returnTo === '/dashboard' ? '' : `<a class="link" href="/dashboard">${escapeHtml(t('查看仓库', 'View repositories'))}</a>`}
    </div>
    <div class="inbox-list">${cards}</div>
    <p class="fine" data-inbox-status role="status" aria-live="polite"></p>
  </section>`
}

// #231: a notification that carries a failure code rebuilds its sentence from the
// code instead of translating the raw text, which is how "The job X failed:
// GitHub token 权限不足…" used to reach an English reader. The stored row keeps the
// text the writer produced, for operators and for the API.
function noticeText(locale: Locale, t: Translate, entry: NotificationRow): string {
  const sentence = failureSentence(t, entry.code)
  if (sentence !== null) {
    // The stored message keeps the wrapper its writer used, so the wrapper is
    // rebuilt with `t()` instead of reused: a `zh` reader must not get
    // "The job X failed:" around a Chinese sentence, and an `en` reader must not
    // get "任务 X 失败：" around an English one.
    const wrapper = /^(审核|任务) (\S+) 失败：|^The (review job|job) (\S+) failed: /.exec(entry.message)
    if (wrapper !== null) {
      const review = wrapper[1] === '审核' || wrapper[3] === 'review job'
      const id = wrapper[2] ?? wrapper[4] ?? ''
      return review
        ? t(`审核 ${id} 失败：${sentence}`, `The review job ${id} failed: ${sentence}`)
        : t(`任务 ${id} 失败：${sentence}`, `The job ${id} failed: ${sentence}`)
    }
    if (locale === 'en') return sentence
  }
  return localizeNotification(locale, entry.message)
}

function noticeBlock(locale: Locale, viewer: Viewer, notifications: NotificationRow[]): string {
  const t = translator(locale)
  const unread = notifications.filter((entry) => entry.read_at === null)
  if (unread.length === 0) return ''
  return `<div class="card notices"><h2>${escapeHtml(t('通知', 'Notifications'))}</h2>${unread
    .slice(0, 3)
    .map((entry) => `<div class="notice"><span>${escapeHtml(noticeText(locale, t, entry))}</span><small>${escapeHtml(humanTimeShort(entry.created_at))}</small></div>`)
    .join('')}<form method="post" action="/notifications/read">${csrf(viewer)}<button class="link" type="submit">${escapeHtml(t('全部标为已读', 'Mark all read'))}</button></form></div>`
}

export function landingPage(config: Config, viewer?: Viewer | null, devLogin = false, locale: Locale = 'zh'): string {
  const t = translator(locale)
  // The same two predicates the route guard calls; the page must not decide this alone.
  const oauth = oauthConfigured(config)
  const tokenLogin = tokenLoginEnabled(config)
  // #1267: the starting grant is an operator setting, so print the configured
  // figure in the same shape /settings prints it.
  const grant = money(config.quota.initialCny)
  const tokenForm = `<details class="card narrow mt-24" id="token-login" open>
      <summary>${escapeHtml(t('使用 GitHub token 登录（备用）', 'Sign in with a GitHub token (fallback)'))}</summary>
      <form method="post" action="/auth/token" class="form">
        <label>${escapeHtml(t('GitHub token', 'GitHub token'))} <input name="token" type="password" placeholder="github_pat_… 或 ghp_…" required autocomplete="off" /></label>
        <p class="fine">${escapeHtml(t('只用于确认 GitHub 身份，不会保存。仓库 token 在添加仓库时单独填写。', 'Used only to confirm your GitHub identity and never stored. Repository tokens are entered separately when you add a repository.'))}</p>
        <button class="btn" type="submit">${escapeHtml(t('用 token 登录', 'Sign in with token'))}</button>
      </form>
    </details>`
  const body = `<section class="hero">
    <div class="hero-copy">
      <div class="eyebrow">${escapeHtml(t('托管 · 自我迭代 · 可审查', 'Hosted, self-iterating, reviewable'))}</div>
      <h1>${escapeHtml(t('让仓库自己长大。', 'Let your repositories grow.'))}</h1>
      <p class="lede">${escapeHtml(t('把多个 GitHub 仓库交给 Fledge。FlyBot 会持续阅读代码、写失败的测试、修最小的根因，并开一个你可以审查的 PR。你只需要决定合不合。', 'Hand several GitHub repositories to Fledge. FlyBot reads the code, writes a failing test, fixes the smallest root cause and opens a pull request you can review. You only decide whether to merge.'))}</p>
      <div class="actions">
        ${oauth ? `<a class="btn" href="/auth/github">${escapeHtml(t('使用 GitHub 登录', 'Sign in with GitHub'))}</a>` : `<a class="btn" href="#token-login">${escapeHtml(t('使用 GitHub token 登录', 'Sign in with a GitHub token'))}</a>`}
        ${devLogin ? `<a class="btn btn-ghost" href="/auth/dev">${escapeHtml(t('Dev 登录（本地）', 'Dev sign-in (local)'))}</a>` : ''}
        <a class="btn btn-ghost" href="https://github.com/HugoXK/fledge" target="_blank" rel="noreferrer">${escapeHtml(t('看源码', 'View source'))}</a>
      </div>
    </div>
    <aside class="loop-card" aria-label="${escapeHtml(t('Fledge 迭代循环', 'Fledge iteration loop'))}">
      <div class="loop-head"><span>${escapeHtml(t('迭代循环', 'FLEDGE LOOP'))}</span><span class="loop-tag">${escapeHtml(t('只开 PR', 'PR ONLY'))}</span></div>
      <ol class="loop-steps">
        <li class="loop-step"><span class="loop-num">01</span><div><b>${escapeHtml(t('接入', 'Connect'))}</b><small>${escapeHtml(t('GitHub 登录 + 仓库 token', 'GitHub sign-in + repo token'))}</small></div></li>
        <li class="loop-step"><span class="loop-num">02</span><div><b>${escapeHtml(t('测试', 'Test'))}</b><small>${escapeHtml(t('先写一个失败的测试', 'Write a failing test first'))}</small></div></li>
        <li class="loop-step"><span class="loop-num">03</span><div><b>${escapeHtml(t('修复', 'Fix'))}</b><small>${escapeHtml(t('改最小的根因', 'Fix the smallest root cause'))}</small></div></li>
        <li class="loop-step"><span class="loop-num">04</span><div><b>${escapeHtml(t('审查', 'Review'))}</b><small>${escapeHtml(t('你决定合不合', 'You decide whether to merge'))}</small></div></li>
      </ol>
      <div class="loop-foot">${escapeHtml(t('一个 issue → 一个分支 → 一个 PR', 'one issue → one branch → one PR'))}</div>
    </aside>
    <div class="hero-note">
      <p class="fine">${escapeHtml(t(`首次登录需要 GitHub 授权；没有权限时先签署《免责声明》和《信息安全承诺》，提交后可在状态页查看排队位置，不要重复提交。平台初始额度 ${grant}；用完后配置自己的模型 API 即可继续。`, `The first sign-in needs GitHub authorization. Without access, sign the Disclaimer and the Information Security Commitment first; after submitting, the status page shows your queue position. Do not submit twice. The platform starts with ${grant} of quota; when it runs out, add your own model API to continue.`))}</p>
      ${oauth ? '' : `<p class="fine">${escapeHtml(t('OAuth App 尚未配置；先用 GitHub token 登录（只用于确认身份，不会保存），部署后可在 .env 补 OAuth。', 'The OAuth App is not configured yet. Use the GitHub token fallback (identity only, never stored); add OAuth in .env after deployment.'))}</p>`}
      ${tokenLogin ? tokenForm : ''}
    </div>
  </section>
  <section class="grid3">
    <article class="card feature"><span class="feature-num">01 / REPOS</span><h3>${escapeHtml(t('多仓库', 'Many repositories'))}</h3><p>${escapeHtml(t('一个账号绑定多个仓库，每个仓库有自己的目标、节奏和状态。', 'One account can connect several repositories, each with its own goal, cadence and state.'))}</p></article>
    <article class="card feature"><span class="feature-num">02 / PR</span><h3>${escapeHtml(t('可审查', 'Reviewable'))}</h3><p>${escapeHtml(t('每个任务只产出一个聚焦的 PR。不直接推 main，默认不自动合并；只有 maintainer 显式开启后才会自动合并。', 'Every job produces one focused pull request. No direct pushes to main and no auto-merge by default; only a maintainer can opt in.'))}</p></article>
    <article class="card feature"><span class="feature-num">03 / MODEL</span><h3>${escapeHtml(t('自己的模型', 'Bring your own model'))}</h3><p>${escapeHtml(t('平台额度用完不会停摆：填入任意 OpenAI 兼容服务，任务继续跑。', 'Running out of platform quota does not stop you: connect any OpenAI-compatible service and jobs keep running.'))}</p></article>
  </section>`
  return layout({ title: t('让仓库自己长大', 'Let your repositories grow'), viewer, body, config, locale, path: '/' })
}

export function pendingPage(config: Config, viewer: Viewer, locale: Locale = 'zh'): string {
  const t = translator(locale)
  const body = `<section class="card narrow">
    <div class="eyebrow">${escapeHtml(t('申请待审批', 'Application pending'))}</div>
    <h1>${escapeHtml(t('申请已提交', 'Application submitted'))}</h1>
    <p>${escapeHtml(t(`@${viewer.user.login}，你的访问申请已经发送给管理员 ${config.mail.adminEmail}。`, `@${viewer.user.login}, your access request was sent to the administrator ${config.mail.adminEmail}.`))}</p>
    <p class="muted">${escapeHtml(t(`批准后会收到邮件。通过后刷新本页即可进入控制台。申请状态：${statusLabel(t, viewer.user.status)}`, `You will receive email after approval. Refresh this page to enter the dashboard once approved. Status: ${statusLabel(t, viewer.user.status)}`))}</p>
    <form method="post" action="/auth/logout">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('退出登录', 'Sign out'))}</button></form>
  </section>`
  return layout({ title: t('申请已提交', 'Application submitted'), viewer, body, config, locale, path: '/apply/status' })
}

export function rejectedPage(config: Config, viewer: Viewer, locale: Locale = 'zh'): string {
  const t = translator(locale)
  const body = `<section class="card narrow">
    <h1>${escapeHtml(t('申请未通过', 'Application not approved'))}</h1>
    <p>${escapeHtml(t(`@${viewer.user.login}，这次申请没有通过。如果情况有变化，可以稍后重新登录申请。`, `@${viewer.user.login}, this application was not approved. If your situation changes, you can sign in and apply again later.`))}</p>
    <form method="post" action="/auth/logout">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('退出登录', 'Sign out'))}</button></form>
  </section>`
  return layout({ title: t('申请未通过', 'Application not approved'), viewer, body, config, locale, path: '/apply/status' })
}

// #285: five controls on the jobs card rebuild the same query, and each may
// change only its own parameter. The state a control must keep is read from one
// place here, because a link that re-lists the keys itself is how the window
// buttons lost the filter, both "Clear filters" links lost the window, and the
// repository pager lost both.
const NO_JOB_FILTER: JobFilter = { repo: '', status: '', kind: '', priority: '' }

/** The window and the active filter, as the query keys every control carries. */
function dashboardStateParams(filter: JobFilter, windowDays: number): Record<string, string> {
  return { ...(windowDays === 30 ? { window: '30' } : {}), ...jobFilterParams(filter) }
}

/** A `/dashboard` link that keeps the window and the filter unless `extra` changes them. */
function dashboardHref(filter: JobFilter, windowDays: number, extra: Record<string, string> = {}, hash = '#jobs'): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries({ ...dashboardStateParams(filter, windowDays), ...extra })) {
    if (value !== '') params.set(key, value)
  }
  const query = params.toString()
  return query === '' ? `/dashboard${hash}` : `/dashboard?${query}${hash}`
}

// #232: the filter is a plain GET form, so the browser owns the state and a
// refresh, a shared link and the pagination links all describe the same list.
function jobFilterForm(locale: Locale, filter: JobFilter, repos: Array<{ id: string; label: string }>, windowDays: number): string {
  const t = translator(locale)
  const options = (values: Array<{ value: string; label: string }>, selected: string): string =>
    values
      .map((option) => `<option value="${escapeHtml(option.value)}"${option.value === selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
      .join('')
  return `<form method="get" action="/dashboard#jobs" class="job-filters" data-job-filter>
    ${windowDays === 30 ? '<input type="hidden" name="window" value="30" />' : ''}
    <label>${escapeHtml(t('仓库', 'Repository'))}<select name="repo">${options(
      [{ value: '', label: t('全部仓库', 'All repositories') }, ...repos.map((repo) => ({ value: repo.id, label: repo.label }))],
      filter.repo,
    )}</select></label>
    <label>${escapeHtml(t('状态', 'Status'))}<select name="status">${options(
      [{ value: '', label: t('全部状态', 'All statuses') }, ...JOB_FILTER_STATUSES.map((status) => ({ value: status, label: statusFilterLabel(t, status) }))],
      filter.status,
    )}</select></label>
    <label>${escapeHtml(t('类型', 'Kind'))}<select name="kind">${options(
      [{ value: '', label: t('全部类型', 'All kinds') }, ...JOB_FILTER_KINDS.map((kind) => ({ value: kind, label: kindFilterLabel(t, kind) }))],
      filter.kind,
    )}</select></label>
    <label>${escapeHtml(t('优先级', 'Priority'))}<select name="priority">${options(
      [{ value: '', label: t('全部级别', 'All levels') }, ...PRIORITY_LEVELS.map((level) => ({ value: level, label: level }))],
      filter.priority,
    )}</select></label>
    <div class="job-filter-actions">
      <button class="btn btn-small" type="submit">${escapeHtml(t('筛选', 'Filter'))}</button>
      ${jobFilterIsActive(filter) ? `<a class="link" href="${escapeHtml(dashboardHref(NO_JOB_FILTER, windowDays))}">${escapeHtml(t('清除筛选', 'Clear filters'))}</a>` : ''}
    </div>
  </form>`
}

// #227: one primary action at a time. Done steps collapse to a tick, the current
// step carries the only button, and a blocked step states its reason instead of
// offering a control that cannot work yet.
function setupSection(setup: SetupState | undefined, t: Translate, primaryElsewhere = false): string {
  if (setup === undefined) return ''
  const outcome = firstRunOutcome(setup, t)
  if (outcome !== null) {
    return `<section class="card" id="first-run" data-first-pr>
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('第一次运行', 'First run'))}</div>
        <h2>${escapeHtml(outcome.title)}</h2>
        <p class="muted">${escapeHtml(outcome.body)}</p>
      </div>
      <a class="btn" href="${escapeHtml(outcome.action.href)}">${escapeHtml(outcome.action.label)}</a>
    </div>
  </section>`
  }
  const checklist = setupChecklist(setup, t)
  const rows = checklist.steps
    .map((step, index) => {
      const current = checklist.next?.key === step.key
      const mark = step.done ? icon('check', 14) : String(index + 1)
      const status = step.done
        ? `<span class="setup-done">${escapeHtml(step.note ?? t('已完成', 'Done'))}</span>`
        : step.blocked === null
          ? ''
          : `<span class="setup-blocked">${escapeHtml(step.blocked)}</span>`
      // #230: when the next-action block already renders this step's button,
      // the checklist is the detail of that action and must not repeat it.
      // An optional completed step still offers its upgrade link (add an own
      // model), because platform quota already satisfies the step.
      const action = current && step.blocked === null && !primaryElsewhere
        ? `<a class="btn btn-small" data-setup-primary href="${escapeHtml(step.action.href)}">${escapeHtml(step.action.label)}</a>`
        : step.optional === true && step.done
          ? `<a class="link" href="${escapeHtml(step.action.href)}">${escapeHtml(step.action.label)}</a>`
          : ''
      return `<li class="setup-step${step.done ? ' is-done' : ''}${current ? ' is-current' : ''}" data-setup-step="${step.key}"${current ? ' aria-current="step"' : ''}>
        <span class="setup-mark" aria-hidden="true">${mark}</span>
        <div class="setup-main"><strong>${escapeHtml(step.title)}</strong>${status}${step.warning === undefined ? '' : `<span class="setup-warning">${escapeHtml(step.warning)}</span>`}</div>
        ${action}
      </li>`
    })
    .join('')
  return `<section class="card" id="setup" data-setup data-setup-next="${checklist.next?.key ?? ''}">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('开始使用', 'Getting started'))}</div>
        <h2>${escapeHtml(t('第一次运行', 'Your first run'))}</h2>
        <p class="muted">${escapeHtml(t(`${checklist.done} / ${checklist.total} 步已完成`, `${checklist.done} of ${checklist.total} steps done`))}</p>
      </div>
      <span class="badge">${checklist.done}/${checklist.total}</span>
    </div>
    <ol class="setup-steps">${rows}</ol>
  </section>`
}

// #230: the dashboard has one next action, derived on the server from data the
// page already loads. The order is the order a person would take them: a
// question only they can answer, a blocker the platform knows about, the most
// urgent alert, the latest failed job, the unfinished first run, then a quiet
// all-clear that says when the platform runs again on its own. Nothing here
// reads a second source of truth, so the block cannot disagree with the
// sections below it.
export type NextActionKind = 'questions' | 'alert' | 'job' | 'quota' | 'setup' | 'locked' | 'clear'

export interface NextActionView {
  kind: NextActionKind
  title: string
  body: string
  href: string
  label: string
  // A step of the first-run checklist: the block carries that step's own
  // primary button so the checklist below renders the detail without a second.
  setupStep: SetupStepKey | null
  // The same next-run sentence the repository page prints (#564), carried
  // apart from the prose so both surfaces can be asserted against one string.
  nextRunLine?: string
}

// The planner's answer for a repository that has saved a schedule row (#544).
// The route computes it once per repository, and both surfaces render it through
// `plannedNextLine`, so one repository cannot be given two next-run times (#688).
export interface ScheduledNext {
  kind: 'cron' | 'interval' | 'unreadable' | 'paused'
  at: number | null
}

// The scheduler's inputs are not all on RepoRow: whether there is open work, an
// active job and a ready instance come from other tables the route reads.
export interface NextRunFact {
  repoId: string
  openWork: boolean
  activeJob: boolean
  instanceReady: boolean
  // Present only when the repository has a schedule row; absent means the legacy
  // interval rule still owns this repository's cadence (#688).
  scheduledNext?: ScheduledNext
}

function nextRunLine(next: NextRun, t: Translate): string {
  switch (next.state) {
    case 'disabled': return t('仓库已停用，自动运行不会开始', 'Repository disabled; no automatic run starts')
    case 'not-ready': return t('工作区未就绪，自动运行不会开始', 'Workspace not ready; no automatic run starts')
    case 'auto-off': return t('自动工作已关闭', 'Auto work off')
    case 'active-job': return t('当前任务结束后再排', 'After the active job finishes')
    case 'idle': return t('空闲：没有开放工作项；会按发现间隔检查', 'Idle: no open work; the discovery interval still runs')
    case 'waiting-first-run': return t('等待首次运行', 'Waiting for first run')
    case 'due': return t('等待调度', 'Waiting for the scheduler')
    case 'scheduled': return humanTimeShort(new Date(next.at ?? 0).toISOString())
  }
}

// One rendering of a schedule row's answer, shared by the repository page's
// next-run line and the dashboard's all-clear card. A row that cannot be read and
// a closed window have no instant to name, and the two surfaces say that in the
// same words instead of formatting the same state twice (#688).
function plannedNextLine(scheduled: ScheduledNext, t: Translate): string {
  // #940: a paused schedule has no next run to name. The instant it would carry
  // is skipped by the worker (`reason: 'paused'`) and is never made up, so the
  // sentence replaces the time instead of sitting beside it.
  if (scheduled.kind === 'paused') return t('排期已暂停：恢复后从下一个时刻开始', 'Schedule paused: it runs from the next instant after you resume')
  if (scheduled.kind === 'unreadable') return t('unknown（排期无法解析）', 'unknown (the schedule cannot be read)')
  if (scheduled.at === null) return t('unknown（排期窗口已结束）', 'unknown (the schedule window has closed)')
  return nextRunLine({ at: scheduled.at, state: scheduled.at <= Date.now() ? 'due' : 'scheduled' }, t)
}

// One sentence per repository, computed by the rule the worker uses (#564). The
// old dashboard answered `last_run_at + interval_minutes`, which for a default
// 1440-minute repository with open work was 23h45m away from the truth.
function nextScheduledRun(input: { repos: RepoRow[]; facts: NextRunFact[]; config: Config; t: Translate }): { text: string; line: string } {
  const { repos, facts, config, t } = input
  const automatic = repos.filter((repo) => repo.auto_iterate === 1)
  if (automatic.length === 0) return { text: t('没有仓库开启自动迭代。', 'No repository runs automatically.'), line: '' }
  const flybotAvailable = config.flybot.instanceImage !== ''
  const rows = automatic.map((repo) => {
    const fact = facts.find((entry) => entry.repoId === repo.id)
    // A schedule row owns this repository's cadence (#544), so the card prints the
    // planner's instant the repository page prints and never the interval answer
    // (#688). The row's own answers — a closed window, an unreadable row — are the
    // only ones left out of the "runs next" choice, exactly as on the page.
    const scheduled = fact?.scheduledNext
    if (scheduled !== undefined) {
      return {
        repo,
        line: plannedNextLine(scheduled, t),
        at: scheduled.at,
        // #723: a paused repository keeps its row but is never a candidate; the
        // route already withholds the row's answer for it, so this is the same
        // condition stated where the choice is made.
        // #940: a paused schedule row is the other pause that keeps the
        // repository enabled, and it is no more a candidate than a disabled one.
        runnable: repo.enabled === 1 && scheduled.kind !== 'unreadable' && scheduled.kind !== 'paused' && scheduled.at !== null,
      }
    }
    const state = nextRun({
      lastRunAt: repo.last_run_at,
      intervalMinutes: repo.interval_minutes,
      workCooldownMinutes: config.runner.workCooldownMinutes,
      autoIterate: repo.auto_iterate === 1,
      hasOpenWork: fact === undefined ? true : fact.openWork,
      hasActiveJob: fact?.activeJob ?? false,
      repoEnabled: repo.enabled === 1,
      instanceReady: flybotAvailable && fact !== undefined ? fact.instanceReady : true,
    })
    return {
      repo,
      line: nextRunLine(state, t),
      at: state.at,
      runnable: state.state === 'scheduled' || state.state === 'due',
    }
  })
  const runnable = rows.filter((row) => row.runnable)
  // A repository the scheduler knows nothing about must not shadow one it does.
  const chosen = runnable.length === 0 ? rows[0]! : runnable.reduce((a, b) => ((b.at ?? 0) < (a.at ?? 0) ? b : a))
  const label = `${chosen.repo.upstream_owner || chosen.repo.owner}/${chosen.repo.upstream_name || chosen.repo.name}`
  const text = chosen.runnable
    ? t(`下次自动运行：${label} · ${chosen.line}`, `Next automatic run: ${label} · ${chosen.line}`)
    : t(`自动运行暂停：${label} · ${chosen.line}`, `Automatic run paused: ${label} · ${chosen.line}`)
  return { text, line: chosen.line }
}

// An English page must not lead with a sentence only the platform writes in
// Chinese: `localizeMessage` maps the strings it knows, and when it has no
// mapping this test is what keeps the raw text off the headline card.
const CJK_TEXT = /[\u4e00-\u9fff]/

// #1104: the platform quota only stops a repository whose model the platform
// pays for (`platformFundedFor`, src/db.ts), so the page message states that
// split instead of claiming every job stopped, and it links the section that
// changes it — the same target the next action uses. One builder, so the
// dashboard and the console cannot drift apart.
function quotaExhaustedNotice(t: Translate): PageNotification {
  return {
    level: 'error',
    key: 'quota-exhausted',
    html: `${escapeHtml(
      t(
        '平台额度已用完：使用平台模型的仓库会暂停，直到额度恢复或为它选择自己的模型；已选自己模型的仓库照常运行。',
        'Platform quota is used up: repositories on the platform model pause until it is restored or a model is chosen for them; repositories with their own model keep running.',
      ),
    )} <a class="link" href="/settings#model-providers">${escapeHtml(t('配置模型', 'Add a model'))}</a>`,
  }
}

// #655: the run state a repository is actually in, from the inputs the row and
// the all-clear already load. A saved schedule row owns its repository's answer
// (#544), and a paused row is its own lock: the worker skips it, so no run comes
// until the person resumes it.
type RepoRunState = NextRunState | 'paused'

const LOCKED_RUN_STATES: RepoRunState[] = ['disabled', 'not-ready', 'auto-off', 'paused']

function repoRunState(repo: RepoRow, fact: NextRunFact | undefined, config: Config): RepoRunState {
  const scheduled = fact?.scheduledNext
  if (scheduled !== undefined) {
    if (scheduled.kind === 'paused') return 'paused'
    if (scheduled.kind === 'unreadable') return 'not-ready'
    return 'scheduled'
  }
  return nextRun({
    lastRunAt: repo.last_run_at,
    intervalMinutes: repo.interval_minutes,
    workCooldownMinutes: config.runner.workCooldownMinutes,
    autoIterate: repo.auto_iterate === 1,
    hasOpenWork: fact === undefined ? true : fact.openWork,
    hasActiveJob: fact?.activeJob ?? false,
    repoEnabled: repo.enabled === 1,
    instanceReady: config.flybot.instanceImage !== '' && fact !== undefined ? fact.instanceReady : true,
  }).state
}

// One lock, one sentence: what stops this repository from running on its own and
// the action that lifts it. The calm state must not be borrowed here — "nothing
// needs you" on a repository that cannot run was the defect (#655).
function repoLock(kind: RepoRunState, t: Translate, repoId: string): Pick<RepoDecisionView, 'title' | 'body' | 'href' | 'actionLabel'> | null {
  switch (kind) {
    case 'disabled':
      return {
        title: t('这个仓库已停用。', 'This repository is disabled.'),
        body: t('重新启用后，自动运行才会继续。', 'Automatic runs resume only after you enable it again.'),
        href: `/repos/${repoId}#repo-settings`,
        actionLabel: t('重新启用', 'Enable it'),
      }
    case 'not-ready':
      return {
        title: t('工作区未就绪，自动运行不会开始', 'Workspace not ready; no automatic run starts'),
        body: t('工作区启动后，这里的自动运行会继续。', 'Automatic runs here resume once the workspace is running.'),
        href: `/repos/${repoId}`,
        actionLabel: t('打开仓库', 'Open repository'),
      }
    case 'auto-off':
      return {
        title: t('这个仓库只在你手动开始时运行。', 'This repository runs only when you start it.'),
        body: t('打开自动迭代后，平台会自己继续。', 'Turn automatic iteration on and the platform continues on its own.'),
        href: `/repos/${repoId}#repo-settings`,
        actionLabel: t('打开设置', 'Open settings'),
      }
    case 'paused':
      return {
        title: t('这个仓库的排期已暂停。', 'The schedule for this repository is paused.'),
        body: t('恢复排期后，它会从下一个时刻开始运行。', 'Resume it and the next run starts from the next instant.'),
        href: `/repos/${repoId}`,
        actionLabel: t('打开仓库', 'Open repository'),
      }
    default:
      return null
  }
}

// The account's own lock: every repository is in a state that needs the person,
// so the page must not answer with the all-clear. The dominant reason gives the
// headline; a mixed board points at the rows that each carry their own sentence.
function accountLock(states: RepoRunState[], t: Translate): Pick<RepoDecisionView, 'title' | 'body' | 'href' | 'actionLabel'> | null {
  if (states.length === 0 || !states.every((state) => LOCKED_RUN_STATES.includes(state))) return null
  if (states.every((state) => state === 'disabled')) {
    return {
      title: t('所有仓库都已停用。', 'All repositories are disabled.'),
      body: t('重新启用任一仓库后，自动运行才会继续。', 'Enable one of them again and automatic runs resume.'),
      href: '#repositories',
      actionLabel: t('打开仓库', 'Open repositories'),
    }
  }
  if (states.every((state) => state === 'paused')) {
    return {
      title: t('所有仓库的排期都已暂停。', 'Every repository\'s schedule is paused.'),
      body: t('恢复任一排期后，它会从下一个时刻开始运行。', 'Resume one and it runs from the next instant.'),
      href: '#repositories',
      actionLabel: t('打开仓库', 'Open repositories'),
    }
  }
  if (states.every((state) => state === 'auto-off')) {
    return {
      title: t('自动工作已关闭。', 'Automatic work is off.'),
      body: t('为任一仓库打开自动迭代，平台才会继续工作。', 'Turn automatic iteration on for a repository and the platform resumes.'),
      href: '#repositories',
      actionLabel: t('打开仓库', 'Open repositories'),
    }
  }
  if (states.every((state) => state === 'not-ready')) {
    return {
      title: t('工作区未就绪，自动运行不会开始', 'Workspace not ready; no automatic run starts'),
      body: t('工作区启动后，自动运行会继续。', 'Automatic runs resume once the workspace is running.'),
      href: '#repositories',
      actionLabel: t('打开仓库', 'Open repositories'),
    }
  }
  return {
    title: t('没有仓库能自动运行。', 'No repository can run automatically.'),
    body: t('下面每个仓库都写明了要先解开什么。', 'Each repository below names what has to be unlocked first.'),
    href: '#repositories',
    actionLabel: t('查看仓库', 'View repositories'),
  }
}

function nextActionFor(input: {
  t: Translate
  locale: Locale
  questions: InboxQuestion[]
  alerts: AlertView[]
  // The account's newest job, not the job-table slice: the table is paged and
  // filtered, and a filter must not decide what the page leads with.
  latestJob: JobRow | undefined
  quota: ReturnType<typeof quotaView>
  setup: SetupState | undefined
  repos: RepoRow[]
  nextRunFacts: NextRunFact[]
  config: Config
}): NextActionView {
  const { t, locale, questions, alerts, latestJob, quota, setup, repos, nextRunFacts, config } = input
  if (questions.length > 0) {
    return {
      kind: 'questions',
      title: questions.length === 1
        ? t('工作区在等你回答 1 个问题。', 'Workspace is waiting on 1 answer.')
        : t(`工作区在等你回答 ${questions.length} 个问题。`, `Workspace is waiting on ${questions.length} answers.`),
      body: t('回答会直接发送给正在运行的团队。', 'Answers go straight to the running team.'),
      href: '#inbox',
      label: t('去回答', 'Answer'),
      setupStep: null,
    }
  }
  // #732: the platform quota only stops a platform-funded job. A repository
  // selection (or the legacy own model) is not platform-funded, so the quota
  // card must not tell that user to add a model they already have.
  if (quota.exhausted && (setup === undefined || !setup.modelConfigured)) {
    return {
      kind: 'quota',
      title: t('平台额度已用完。', 'Platform quota is used up.'),
      body: t('配置自己的模型 API 后任务才能继续。', 'Add your own model API to keep jobs running.'),
      href: '/settings#model-providers',
      label: t('配置模型', 'Add a model'),
      setupStep: null,
    }
  }
  const alert = alerts[0]
  if (alert !== undefined) {
    const href = alert.prUrl ?? alertHref(alert)
    return {
      kind: 'alert',
      title: alertText(t, alert),
      body: alerts.length === 1
        ? t('这是唯一需要你处理的事项。', 'This is the only item that needs you.')
        : t(`最紧急的一条；其余 ${alerts.length - 1} 条在下面列出。`, `The most urgent one; the other ${alerts.length - 1} are listed below.`),
      href: href === '' ? '#attention' : href,
      label: alert.prUrl === undefined ? t('打开', 'Open') : t('打开 PR', 'Open pull request'),
      setupStep: null,
    }
  }
  const latest = latestJob
  if (latest !== undefined && latest.status === 'failed') {
    const reason = (latest.error ?? '').trim()
    const localized = (localizeMessage(locale, reason) ?? '').trim()
    const failure = classifyFailure(latest)
    // The platform writes some failure sentences in Chinese only. Showing the
    // raw text on a page in the other language is a mixed-language headline a
    // reader cannot act on, so the card falls back to the failure class, which
    // exists in both languages, and leaves the raw text on the job page.
    const body = reason === ''
      ? t('打开任务看失败原因，修好后重跑。', 'Open the job for the reason, fix it and run again.')
      : localized !== '' && (locale !== 'en' || !CJK_TEXT.test(localized))
        ? localized.slice(0, 160)
        : t(`${failure?.label[0] ?? '任务失败'}，打开任务查看原因。`, `${failure?.label[1] ?? 'Job failed'}; open the job for the detail.`)
    return {
      kind: 'job',
      title: t(`最近一次任务失败：${latest.id}`, `The latest job failed: ${latest.id}`),
      body,
      href: `/repos/${latest.repo_id}/jobs/${latest.id}`,
      label: t('查看任务', 'Open job'),
      setupStep: null,
    }
  }
  const checklist = setup === undefined ? null : setupChecklist(setup, t)
  if (checklist !== null && checklist.next !== undefined) {
    const step = checklist.next
    return {
      kind: 'setup',
      title: step.title,
      body: step.blocked ?? t('这是第一次运行剩下的下一步。', 'The next step of your first run.'),
      href: step.action.href,
      label: step.action.label,
      setupStep: step.key,
    }
  }
  // #655: an account whose every repository is switched off is not quiet, and the
  // all-clear told it so. The lock is the account's own primary action until one
  // repository can run again.
  const locked = accountLock(repos.map((repo) => repoRunState(repo, nextRunFacts.find((fact) => fact.repoId === repo.id), config)), t)
  if (locked !== null) {
    return { kind: 'locked', title: locked.title, body: locked.body, href: locked.href, label: locked.actionLabel, setupStep: null }
  }
  const nextRunView = nextScheduledRun({ repos, facts: nextRunFacts, config, t })
  return {
    kind: 'clear',
    title: t('现在没有需要你处理的事情。', 'Nothing needs you right now.'),
    body: nextRunView.text,
    nextRunLine: nextRunView.line,
    href: '',
    label: '',
    setupStep: null,
  }
}

type LoopStage = 'connect' | 'goal' | 'work' | 'review' | 'merge'

// #953: `clear` is the quiet state, not a position in the five steps. It used to
// fall through to `merge`, so every quiet dashboard announced Merge as where the
// loop stood — even one whose account never connected a repository. A quiet
// account whose goal is written stands at Goal; a quiet account without one has
// no stage to name, and the rail marks none.
function loopStage(action: NextActionView, hasGoal: boolean): LoopStage | null {
  switch (action.kind) {
    case 'setup':
    case 'quota': return 'connect'
    case 'questions':
    case 'job': return 'work'
    case 'alert': return 'review'
    case 'locked': return null
    case 'clear': return hasGoal ? 'goal' : null
  }
}

function loopRail(action: NextActionView, t: Translate, hasGoal: boolean): string {
  const current = loopStage(action, hasGoal)
  const stages: Array<[LoopStage, string, string]> = [
    ['connect', t('接入', 'Connect'), t('添加一个仓库', 'Add a repository')],
    ['goal', t('目标', 'Goal'), t('写下一个目标', 'State one goal')],
    ['work', t('工作', 'Work'), t('团队开一个 PR', 'The team opens one PR')],
    ['review', t('审核', 'Review'), t('看 diff、检查和成本', 'Read the diff, checks and cost')],
    ['merge', t('合并', 'Merge'), t('合并后继续', 'Merge and repeat')],
  ]
  const index = current === null ? -1 : stages.findIndex(([stage]) => stage === current)
  // A quiet account that has already written its goal is not being asked for
  // one, so the rail says what it stands on instead of the stage's own prompt.
  const currentNote = action.label !== ''
    ? action.label
    : action.kind === 'clear' ? t('目标已写下，眼下没有待办', 'The goal is written; nothing is pending') : (stages[index]?.[2] ?? '')
  return `<nav class="loop-rail" aria-label="${escapeHtml(t('工作循环', 'The work loop'))}">
    ${stages.map(([stage, label, note], position) => {
      const state = position < index ? 'done' : position === index ? 'current' : 'next'
      return `<div class="loop-step" data-stage="${stage}" data-state="${state}"${position === index ? ' aria-current="step"' : ''}><span class="dot" aria-hidden="true"></span><span class="step-label">${escapeHtml(label)}</span><span class="step-note">${escapeHtml(position === index ? currentNote : note)}</span></div>`
    }).join('')}
  </nav>`
}

function nextActionSection(action: NextActionView, t: Translate): string {
  const primary = action.setupStep === null
    ? `<a class="btn" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`
    : `<a class="btn" data-setup-primary href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`
  return `<section class="card action-card" id="next-action" data-next-action="${action.kind}" aria-labelledby="next-action-title">
    <div class="eyebrow">${escapeHtml(t('下一步', 'Next action'))}</div>
    <h2 id="next-action-title">${escapeHtml(action.title)}</h2>
    <p class="muted"${action.nextRunLine === undefined ? '' : ` data-next-run="${escapeHtml(action.nextRunLine)}"`}>${escapeHtml(action.body)}</p>
    ${action.kind === 'clear' ? '' : primary}
  </section>`
}

// #655: the home answers "what needs me now?" once per repository. The single
// card above names one action for the whole account, so a second repository with
// a pending question waited behind whichever repository happened to sort first.
// Each row here carries exactly one action — the signals below are ranked, never
// stacked into a second button — and a repository that needs nothing shows the
// calm state instead of an empty widget.
export type RepoDecisionKind = 'question' | 'alert' | 'job' | 'locked' | 'growing'

export interface RepoDecisionView {
  repoId: string
  // The repository's own name, so two repositories of the same upstream are told
  // apart by the row a reader is looking at.
  repoLabel: string
  kind: RepoDecisionKind
  title: string
  body: string
  href: string
  // Empty for the calm state: a row with nothing to do has no button to press.
  actionLabel: string
  // Higher is more urgent. The page orders rows by it and never by the order the
  // repositories were created, which is what made the old card miss a question.
  rank: number
}

// One repository's newest runs, newest first, as the route reads them (#655).
// The paged table slice cannot answer for every repository, so the route passes
// a small per-repository read instead.
function repoDecisionFor(input: {
  t: Translate
  locale: Locale
  repo: RepoRow
  questions: InboxQuestion[]
  alerts: AlertView[]
  jobs: JobRow[]
  nextRunFact: NextRunFact | undefined
  config: Config
}): RepoDecisionView {
  const { t, locale, repo, questions, alerts, jobs, nextRunFact, config } = input
  const repoLabel = `${repo.upstream_owner || repo.owner}/${repo.upstream_name || repo.name}`
  const waiting = questions.filter((question) => question.repoId === repo.id)
  if (waiting.length > 0) {
    const first = waiting[0]!
    return {
      repoId: repo.id,
      repoLabel,
      kind: 'question',
      rank: 40,
      title: waiting.length === 1
        ? t('这个仓库在等你回答 1 个问题。', 'This repository is waiting on 1 answer.')
        : t(`这个仓库在等你回答 ${waiting.length} 个问题。`, `This repository is waiting on ${waiting.length} answers.`),
      body: first.question.trim().slice(0, 160),
      href: '#inbox',
      actionLabel: t('去回答', 'Answer'),
    }
  }
  // A critical alert outranks a warning and an informational one, so one row can
  // carry the repository's worst open signal without a second button beside it.
  const own = alerts.filter((alert) => alert.repoId === repo.id)
  const alert = own.find((entry) => entry.level === 'critical') ?? own.find((entry) => entry.level === 'warning') ?? own[0]
  if (alert !== undefined) {
    const href = alert.prUrl ?? alertHref(alert)
    return {
      repoId: repo.id,
      repoLabel,
      kind: 'alert',
      rank: alert.level === 'critical' ? 30 : alert.level === 'warning' ? 29 : 28,
      title: alertText(t, alert),
      body: alert.prUrl === undefined
        ? t('这条提醒属于这个仓库。', 'This alert belongs to this repository.')
        : t('这个 PR 在等你处理。', 'This pull request is waiting for you.'),
      href: href === '' ? `/repos/${repo.id}` : href,
      actionLabel: alert.prUrl === undefined ? t('打开', 'Open') : t('打开 PR', 'Open pull request'),
    }
  }
  // #655 rework: the row says "the latest job ... failed", so it must only
  // exist when the newest run is the failure. `jobs` is newest first (the route
  // reads listJobsForRepo, created_at DESC); an older failure behind a success
  // stays on the attention table and does not headline this queue. This is the
  // same rule the account card applies above.
  const newest = jobs[0]
  const failed = newest?.status === 'failed' ? newest : undefined
  if (failed !== undefined) {
    const reason = (failed.error ?? '').trim()
    const localized = (localizeMessage(locale, reason) ?? '').trim()
    const failure = classifyFailure(failed)
    // The same rule the headline card applies: a Chinese-only sentence never
    // becomes an English headline, and the failure class exists in both languages.
    const body = reason === ''
      ? t('打开任务看失败原因，修好后重跑。', 'Open the job for the reason, fix it and run again.')
      : localized !== '' && (locale !== 'en' || !CJK_TEXT.test(localized))
        ? localized.slice(0, 160)
        : t(`${failure?.label[0] ?? '任务失败'}，打开任务查看原因。`, `${failure?.label[1] ?? 'Job failed'}; open the job for the detail.`)
    return {
      repoId: repo.id,
      repoLabel,
      kind: 'job',
      rank: 20,
      title: t(`这个仓库最近一次任务失败：${failed.id}`, `The latest job in this repository failed: ${failed.id}`),
      body,
      href: `/repos/${repo.id}/jobs/${failed.id}`,
      actionLabel: t('查看任务', 'Open job'),
    }
  }
  // #655: a repository that cannot run is not calm. Its row names the lock and
  // the action that lifts it, instead of printing "nothing needs you" over a
  // repository that will never start on its own.
  const runState = repoRunState(repo, nextRunFact, config)
  const lock = repoLock(runState, t, repo.id)
  if (lock !== null) {
    return { repoId: repo.id, repoLabel, kind: 'locked', rank: 10, ...lock }
  }
  // Nothing is waiting on a person. The calm state names when the platform runs
  // here on its own and what it last produced, because an empty widget tells a
  // reader nothing about whether the repository is alive.
  const scheduled = nextRunFact?.scheduledNext
  const nextLine = scheduled === undefined
    ? nextRunLine(nextRun({
        lastRunAt: repo.last_run_at,
        intervalMinutes: repo.interval_minutes,
        workCooldownMinutes: config.runner.workCooldownMinutes,
        autoIterate: repo.auto_iterate === 1,
        hasOpenWork: nextRunFact === undefined ? true : nextRunFact.openWork,
        hasActiveJob: nextRunFact?.activeJob ?? false,
        repoEnabled: repo.enabled === 1,
        instanceReady: config.flybot.instanceImage !== '' && nextRunFact !== undefined ? nextRunFact.instanceReady : true,
      }), t)
    : plannedNextLine(scheduled, t)
  const lastGood = jobs.find((job) => job.pr_url !== null && job.pr_state === 'merged')
  const produced = lastGood !== undefined
    ? t(`最近合并的 PR：${lastGood.pr_url ?? ''}。`, `Last merged pull request: ${lastGood.pr_url ?? ''}.`)
    : repo.last_run_at === null
      ? t('还没有运行过。', 'Nothing has run yet.')
      : t(`最近一次运行：${humanTimeShort(repo.last_run_at)}。`, `Last run: ${humanTimeShort(repo.last_run_at)}.`)
  return {
    repoId: repo.id,
    repoLabel,
    kind: 'growing',
    rank: 0,
    title: t('这个仓库现在不需要你。', 'Nothing needs you in this repository.'),
    body: t(`下次自动运行：${nextLine} ${produced}`, `Next automatic run: ${nextLine} ${produced}`),
    href: `/repos/${repo.id}`,
    actionLabel: '',
  }
}

function repoDecisionsFor(input: {
  t: Translate
  locale: Locale
  repos: RepoRow[]
  questions: InboxQuestion[]
  alerts: AlertView[]
  decisionJobs: JobRow[]
  nextRunFacts: NextRunFact[]
  config: Config
}): RepoDecisionView[] {
  const decisions = input.repos.map((repo) => repoDecisionFor({
    t: input.t,
    locale: input.locale,
    repo,
    questions: input.questions,
    alerts: input.alerts,
    // `decisionJobs` is every repository's own runs; the table slice would make a
    // failure in the eleventh repository invisible.
    jobs: input.decisionJobs.filter((job) => job.repo_id === repo.id),
    nextRunFact: input.nextRunFacts.find((fact) => fact.repoId === repo.id),
    config: input.config,
  }))
  return decisions.sort((a, b) => (b.rank === a.rank ? a.repoLabel.localeCompare(b.repoLabel) : b.rank - a.rank))
}

function repoDecisionsSection(decisions: RepoDecisionView[], t: Translate): string {
  if (decisions.length === 0) return ''
  const rows = decisions.map((decision) => `<li class="decision-row" data-decision="${decision.kind}" data-decision-repo="${escapeHtml(decision.repoId)}">
        <div class="decision-main">
          <a class="decision-repo" href="/repos/${escapeHtml(decision.repoId)}">${escapeHtml(decision.repoLabel)}</a>
          <p class="decision-title">${escapeHtml(decision.title)}</p>
          <p class="muted">${escapeHtml(decision.body)}</p>
        </div>
        ${decision.actionLabel === '' ? '' : `<a class="link" data-decision-action href="${escapeHtml(decision.href)}">${escapeHtml(decision.actionLabel)}</a>`}
      </li>`).join('')
  return `<section class="card" id="decisions" aria-labelledby="decisions-title">
    <div class="eyebrow">${escapeHtml(t('下一步', 'Next action'))}</div>
    <h2 id="decisions-title">${escapeHtml(t('每个仓库，一件事', 'One thing per repository'))}</h2>
    <p class="muted">${escapeHtml(t('按影响排序：先回答问题，再看失败的任务，然后是等待解锁的仓库，最后是现在不需要你的仓库。', 'Ordered by impact: an answer first, then a failed job, then a repository waiting to be unlocked, and last the ones that need nothing.'))}</p>
    <ol class="decision-list">${rows}</ol>
  </section>`
}

export function dashboardPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repos: RepoRow[]
  jobs: JobRow[]
  // #230 review: the headline job is the account's newest, which the route
  // reads separately from the paged and filtered table slice.
  latestJob?: JobRow
  notifications: NotificationRow[]
  // #633: the open decisions for this account, one row per action id.
  actions?: ActionRow[]
  questions?: InboxQuestion[]
  personal?: {
    repos: number
    jobs: number
    succeeded: number
    failed: number
    prs: number
    merged: number
    costUsd: number
    // #957: priced rows billed in another currency. They are shown beside the
    // USD figure in their own currency, never converted into it.
    otherCurrencies?: Array<{ currency: string; amount: number; requests: number }>
    openWorkItems: number
    lastJobAt: string | null
  }
  windowDays?: number
  alerts?: AlertView[]
  reposPage?: number
  reposTotal?: number
  jobsPage?: number
  jobsTotal?: number
  jobFilter?: JobFilter
  repoOptions?: Array<{ id: string; label: string }>
  // #230: the page slice is enough for the table, but the next scheduled run
  // must consider every repository, not only the visible page of ten.
  allRepos?: RepoRow[]
  // #564: open work, an active job and a ready instance decide the next run, and
  // they live outside RepoRow, so the route reads them for every repository. A
  // caller that omits them still gets the shared formula, not a second one.
  nextRunFacts?: NextRunFact[]
  // #655: every repository's own newest runs, read per repository by the route.
  // The paged table slice would make a failure in the eleventh repository
  // invisible to the queue that is supposed to answer for all of them.
  decisionJobs?: JobRow[]
  // #565: the instance queue is wider than the visible table slice, so a queued
  // row's position and total come from the route's queue read, not the page. A
  // caller that omits the queue renders the list exactly as before.
  queued?: JobRow[]
  setup?: SetupState
  // #1104 review: whether any repository of this account still runs on the
  // platform model, so the quota banner warns about a paused repository rather
  // than about the account. A mixed account is `false` for `setup.modelConfigured`
  // — it does own a model — but `true` here, because its other repository is
  // still paused. Absent means the caller did not read the fact; the banner
  // keeps its pre-#1104 answer.
  platformFunded?: boolean
  // #1198: the same `clockState()` the admission guard and `/readyz` read. Only
  // `fail` is news to a user — `unknown` covers a young process and a GitHub
  // outage, `not-configured` is a deployment with no App, and neither is a clock
  // verdict, so neither may paint a permanent banner.
  clock?: ClockState
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repos, jobs, notifications, notice, error } = input
  const ranks = input.queued === undefined ? undefined : queueRanks(input.queued)
  const questions = input.questions ?? []
  const personal = input.personal
  const openWorkItems = personal?.openWorkItems ?? 0
  const windowDays = input.windowDays ?? 7
  const alerts = input.alerts ?? []
  const reposPage = input.reposPage ?? 1
  const reposTotal = input.reposTotal ?? repos.length
  const jobsPage = input.jobsPage ?? 1
  const jobsTotal = input.jobsTotal ?? jobs.length
  const jobFilter = input.jobFilter ?? { repo: '', status: '' as const, kind: '', priority: '' }
  const repoOptions = input.repoOptions ?? []
  const t = translator(locale)
  const clockBanner = clockFailBanner(input.clock, t)
  const quota = quotaView(viewer.user, config)
  // #472 slice 3: page-level messages are entries, not hand-written banners.
  // The stack owns their order, region and dismiss control.
  const pageMessages: PageNotification[] = []
  // #1104 review: the quota pauses a repository, not an account, so the banner
  // is shown while this account still has a repository the platform pays for.
  // `setup.modelConfigured` cannot answer that — it is the checklist's account
  // fact and is true for a mixed account whose other repository is still paused.
  // Absent means the caller did not read the fact, and the banner keeps the
  // answer it had before the fact existed.
  if (quota.exhausted && input.platformFunded !== false) {
    pageMessages.push(quotaExhaustedNotice(t))
  }
  const loopRepos = input.allRepos ?? repos
  const nextAction = nextActionFor({
    t,
    locale,
    questions,
    alerts,
    latestJob: input.latestJob ?? jobs[0],
    quota,
    setup: input.setup,
    repos: loopRepos,
    nextRunFacts: input.nextRunFacts ?? [],
    config,
  })
  const decisions = repoDecisionsFor({
    t,
    locale,
    repos: loopRepos,
    questions,
    alerts,
    decisionJobs: input.decisionJobs ?? jobs,
    nextRunFacts: input.nextRunFacts ?? [],
    config,
  })
  // The add-repository form, the inbox, the attention table and the job table
  // all live inside the disclosure. A browser does not open <details> for an
  // in-page anchor, so the disclosure must already be open or a link that points
  // inside it lands on hidden content. The pager and the filter form are the
  // other two ways in: both target `#jobs`, so a page loaded on page two or with
  // an active filter is a page whose table must be visible.
  const jobTableDeepLinked = jobsPage > 1 || jobFilterIsActive(jobFilter)
  const secondaryOpen = jobTableDeepLinked || reposPage > 1 || ['#repositories', '#add-repo', '#inbox', '#attention'].includes(nextAction.href) || decisions.some((decision) => decision.href === '#inbox' || decision.href === '#attention')
  const repoRows = repos.length === 0
    ? stateCell(5, { kind: 'empty', title: t('还没有仓库。', 'No repositories yet.'), body: t('添加第一个仓库并选择你的角色，任务才会开始。', 'Add your first repository and choose your role before any job can start.'), action: { href: '#add-repo', label: t('添加仓库', 'Add repository') } })
    : repos
        .map(
          (repo) => `<tr data-repo-id="${escapeHtml(repo.id)}">
            <td data-label="${escapeHtml(t('仓库', 'Repository'))}"><a href="/repos/${escapeHtml(repo.id)}"><strong>${escapeHtml(repo.upstream_owner || repo.owner)}/${escapeHtml(repo.upstream_name || repo.name)}</strong></a>${repo.is_fork === 1 ? `<br /><small class="muted">${escapeHtml(t('fork', 'fork'))} ${escapeHtml(repo.fork_owner)}/${escapeHtml(repo.fork_name)}</small>` : ''} <span class="badge kind">${escapeHtml(repoRoleLabel(t, repo.repo_role))}</span>${repo.reviewer_enabled === 1 ? ` <span class="badge">${escapeHtml(t('审核者', 'Reviewer'))}</span>` : ''}${repo.repo_role === null ? `<br /><small class="muted">${escapeHtml(t('打开仓库选择角色', 'Open the repository to choose a role'))}</small>` : ''}</td>
            <td data-label="${escapeHtml(t('模式', 'Mode'))}">${repo.auto_iterate === 1 ? `<span class="badge good">${escapeHtml(t('自动工作', 'Auto work'))}</span>` : `<span class="badge">${escapeHtml(t('手动', 'Manual'))}</span>`}</td>
            <td data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, repo.last_status ?? 'idle')}</td>
            <td data-label="${escapeHtml(t('上次运行', 'Last run'))}">${escapeHtml(humanTimeShort(repo.last_run_at))}</td>
            <td data-label="${escapeHtml(t('操作', 'Actions'))}"><a class="link" href="/repos/${escapeHtml(repo.id)}">${escapeHtml(t('打开', 'Open'))}</a></td>
          </tr>`,
        )
        .join('')
  const manualForm = `      <form method="post" action="/repos" class="form">
        ${csrf(viewer)}
        <label>${escapeHtml(t('上游仓库', 'Upstream repository'))}${infoTip(t('Fledge 会在需要时创建 fork（上游就是你自己的仓库则直接用），开发分支推到 fork，issue 和 PR 提到上游。', 'Fledge forks when needed, branches go to the fork and issues/PRs stay upstream (own upstream: work directly).'))} <input name="repo" placeholder="owner/name" required autocomplete="off" /></label>
        <label>${escapeHtml(t('GitHub token', 'GitHub token'))}${infoTip(t('token 需要能读上游、写 fork，加密保存且不回显。', 'The token must read the upstream and write the fork, and it is stored encrypted and never shown again.'))} <input name="token" type="password" placeholder="github_pat_… 或 ghp_…" required autocomplete="off" /></label>
        ${goalTemplateSelect(t, 'goal-new')}
        <label>${escapeHtml(t('迭代目标（可选）', 'Iteration goal (optional)'))}${infoTip(t('目标越具体，产出越稳定，模板会填入一个可执行的目标。', 'The more concrete the goal, the steadier the output, and a template fills in a ready prompt.'))} <textarea id="goal-new" name="goal" rows="3" placeholder="${escapeHtml(t('例如：持续修复 issue 里的可复现 bug，只改最小范围。', 'For example: fix reproducible bugs from issues with the smallest safe change.'))}"></textarea></label>
        <div class="row" data-auto-group>
          <label class="check"><input type="checkbox" name="auto" value="1" /> ${escapeHtml(t('自动迭代', 'Auto-iterate'))}</label>
          <label>${escapeHtml(t('发现间隔', 'Discovery interval'))}${infoTip(t('没有工作项时按此间隔做一次发现（最少 60 分钟、最多开一个 issue），有工作项时按全局最短间隔推进。', 'With no open work one discovery runs per interval (60 min minimum, one issue at most), otherwise the global cooldown.'))} <select name="interval">${intervalOptions(t, 1440, DISCOVERY_INTERVALS)}</select></label>
        </div>
        <div class="row" data-review-group>
          <label class="check"><input type="checkbox" name="review" value="1" /> ${escapeHtml(t('启用 PR 审核角色', 'Enable PR reviewer role'))}${infoTip(t('只有 maintainer 角色且 GitHub admin/maintain 权限时可启用，审核任务独立于迭代。', 'Only with the maintainer role and admin/maintain permission, and review jobs run apart from iterate jobs.'))}</label>
          <label>${escapeHtml(t('审核间隔', 'Review interval'))} <select name="reviewInterval">${reviewIntervalOptions(t)}</select></label>
        </div>
        <p class="fine">${escapeHtml(t('添加后请选择你的角色；未选择前不会启动任务。', 'Choose your role after adding; jobs stay paused until you do.'))}</p>
        <button class="btn" type="submit">${escapeHtml(t('添加仓库', 'Add repository'))}</button>
      </form>`
  const addRepoOptions = config.githubApp.id === ''
    ? `<p class="fine">${escapeHtml(t('GitHub App 未配置，请使用下面的 fine-grained token。', 'The GitHub App is not configured; use the fine-grained token below.'))}</p>${manualForm}`
    : `<div class="add-choice"><h3>${escapeHtml(t('方式一（推荐）：GitHub App', 'Option 1 (recommended): GitHub App'))}</h3><p class="muted">${escapeHtml(t('安装 App 并选择仓库，不需要创建 PAT；Fledge 使用短时 installation token。', 'Install the App and choose repositories; no PAT is needed. Fledge uses short-lived installation tokens.'))}</p><p><a class="btn" href="/auth/github/app/install">${escapeHtml(t('通过 GitHub App 接入', 'Connect with GitHub App'))}</a> <a class="link" href="/repos/new">${escapeHtml(t('选择已安装的仓库', 'Choose installed repositories'))}</a></p></div><details class="add-manual"><summary>${escapeHtml(t('方式二：手动提供 fine-grained token', 'Option 2: provide a fine-grained token manually'))}</summary>${manualForm}</details>`
  // The add flow is a modal rather than a permanent half-width card, so the
  // repository table owns the row. `#add-repo` stays on the dialog: the empty
  // state, next action and setup checklist link to it, and every dashboard
  // error redirect carries it, because this closed dialog is that slot's only
  // renderer (`src/app.ts`, every error redirect that lands on the dashboard).
  const addRepoDialog = `<dialog id="add-repo" class="add-repo-dialog" aria-labelledby="add-repo-title">
    <div class="row between dialog-head">
      <h2 id="add-repo-title">${escapeHtml(t('添加仓库', 'Add repository'))}</h2>
      <button class="link" type="button" data-close-dialog>${escapeHtml(t('关闭', 'Close'))}</button>
    </div>
    ${error === undefined || error === '' ? '' : `<div class="banner bad" role="alert">${escapeHtml(error)}</div>`}
    ${addRepoOptions}
    <p class="fine">${escapeHtml(t('两种方式选一种即可；GitHub App 不需要 PAT。', 'Choose one of the two options; the GitHub App does not need a PAT.'))}</p>
  </dialog>
  <noscript><style>
    #add-repo { display:block; position:static; width:auto; max-width:none; max-height:none; margin:16px 0; padding:0; border:0; background:none; box-shadow:none; }
    #add-repo::backdrop { display:none; }
    #add-repo .dialog-head .link { display:none; }
    [data-open-dialog="add-repo"] { display:none; }
  </style></noscript>`
  const body = `<section class="masthead">
    <div class="masthead-copy">
      <h1>${escapeHtml(t('仓库', 'Repositories'))}</h1>
      <p class="lede">${escapeHtml(t('接入仓库、写下一个目标；团队每次只交回一个 PR，由你审核并合并。', 'Connect a repository and state one goal; the team returns one pull request for you to review and merge.'))}</p>
      <div class="masthead-meta"><span><b>${reposTotal}</b> ${escapeHtml(t('个仓库', `repositor${reposTotal === 1 ? 'y' : 'ies'}`))}</span><span><b>${jobsTotal}</b> ${escapeHtml(t('个任务', `job${jobsTotal === 1 ? '' : 's'}`))}</span><span><b>${openWorkItems}</b> ${escapeHtml(t('个未完成工作项', `open work item${openWorkItems === 1 ? '' : 's'}`))}</span></div>
    </div>
    ${loopRail(nextAction, t, loopRepos.some((repo) => repo.goal.trim() !== ''))}
  </section>${clockBanner === '' ? '' : `
  ${clockBanner}`}
  ${noticeBlock(locale, viewer, notifications)}
  ${nextActionSection(nextAction, t)}
  ${repoDecisionsSection(decisions, t)}
  <details class="secondary" data-secondary${secondaryOpen ? ' open' : ''}>
    <summary>${escapeHtml(t('更多：仓库、交付与任务', 'More: repositories, delivery and jobs'))}</summary>
    <div class="secondary-body">
  ${setupSection(input.setup, t, nextAction.setupStep !== null)}
  <section class="quota-card card" id="quota">
    <div>
      <div class="eyebrow">${escapeHtml(t('平台额度', 'Platform quota'))}</div>
      <div class="quota-big">${quota.unlimited ? escapeHtml(t('不限额', 'Unlimited')) : quotaMoney(quota.remainingCny)}${quota.unlimited ? '' : `<small> / ${money(quota.initialCny)}</small>`}</div>
      <p class="muted">${escapeHtml(quota.unlimited ? t(`已用 ${quotaMoney(quota.usedCny)} · 平台额度不限额`, `Used ${quotaMoney(quota.usedCny)} · platform quota is unlimited`) : t(`已用 ${quotaMoney(quota.usedCny)} · 平台额度用完后可配置自己的模型 API`, `Used ${quotaMoney(quota.usedCny)} · add your own model API when the platform quota runs out`))}</p>
    </div>
    <div class="meter"><span style="width:${quota.unlimited ? '0' : Math.min(100, Math.max(0, (quota.usedCny / Math.max(0.0001, quota.initialCny)) * 100)).toFixed(2)}%"></span></div>
  </section>
  ${inboxSection(locale, viewer, questions, '/dashboard')}
  ${(input.actions ?? []).length === 0 ? '' : `<section class="band" id="actions-needed">
    <div class="row between"><h2>${escapeHtml(t('需要你决定', 'Needs your decision'))}</h2><span class="fine">${escapeHtml(t('每条只有一个处理动作；处理完会自动消失。', 'One action per item; it clears when you handle it.'))}</span></div>
    <ul class="list">${(input.actions ?? []).map((action) => `<li class="list-row"><div class="list-main"><span class="badge">${escapeHtml(action.kind)}</span> <strong>${escapeHtml(localizeMessage(locale, action.reason) ?? action.reason)}</strong><small>${escapeHtml(action.id)}</small></div><div class="row"><a class="btn" href="/actions/${escapeHtml(action.id)}">${escapeHtml(localizeMessage(locale, action.label) ?? action.label)}</a><form method="post" action="/actions/${escapeHtml(action.id)}/resolve" class="inline">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('已处理', 'Done'))}</button></form></div></li>`).join('')}</ul>
  </section>`}
  ${alerts.length === 0 ? '' : `<section class="card" id="attention">
    <div class="row between"><h2>${escapeHtml(t('需要处理', 'Needs attention'))}</h2><span class="fine">${escapeHtml(t('只显示你自己的仓库和任务。', 'Only your repositories and jobs.'))}</span></div>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('级别', 'Level'))}</th><th>${escapeHtml(t('类型', 'Kind'))}</th><th>${escapeHtml(t('详情', 'Detail'))}</th><th></th></tr></thead><tbody>${alertRows(t, alerts)}</tbody></table></div>
  </section>`}

  <section class="card" id="delivery">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('我的交付', 'My delivery'))}</div>
        <h2>${escapeHtml(t('交付与成本', 'Delivery and cost'))}</h2>
        <p class="muted">${escapeHtml(t(`最近 ${windowDays} 天；只统计你自己的工作。缺失数据用 — 表示。`, `Last ${windowDays} days; your work only. Missing data is shown as —.`))}</p>
      </div>
      <div class="row">
        <a class="btn ${windowDays === 7 ? '' : 'btn-ghost'}" href="${escapeHtml(dashboardHref(jobFilter, windowDays, { window: '7' }))}">${escapeHtml(t('7 天', '7 days'))}</a>
        <a class="btn ${windowDays === 30 ? '' : 'btn-ghost'}" href="${escapeHtml(dashboardHref(jobFilter, windowDays, { window: '30' }))}">${escapeHtml(t('30 天', '30 days'))}</a>
      </div>
    </div>
    ${personal !== undefined && personal.jobs === 0 ? `<p class="fine">${escapeHtml(t('还没有任务。先添加仓库并选择角色，然后运行一次。', 'No jobs yet. Add a repository, choose a role, and run one.'))} <a class="link" href="#add-repo">${escapeHtml(t('添加仓库', 'Add repository'))}</a></p>` : ''}
    <div class="cols">
      <div class="list">
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : personal.jobs}</strong><small>${escapeHtml(t('任务', 'Jobs'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined || personal.jobs === 0 ? '—' : `${Math.round((personal.succeeded / personal.jobs) * 1000) / 10}%`}</strong><small>${escapeHtml(t('成功率', 'Success rate'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : personal.prs}</strong><small>${escapeHtml(t('PR', 'Pull requests'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : personal.merged}</strong><small>${escapeHtml(t('已合并 PR', 'Merged PRs'))}</small></div></div>
      </div>
      <div class="list">
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : quotaMoney(personal.costUsd * config.quota.usdCny)}</strong><small>${escapeHtml(t('平台计费成本', 'Platform-billed cost'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : personal.openWorkItems}</strong><small>${escapeHtml(t('未完成工作项', 'Open work items'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined || personal.lastJobAt === null ? '—' : escapeHtml(humanTimeShort(personal.lastJobAt))}</strong><small>${escapeHtml(t('最近任务', 'Last job'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${personal === undefined ? '—' : personal.repos}</strong><small>${escapeHtml(t('仓库', 'Repositories'))}</small></div></div>
      </div>
    </div>
    ${personal === undefined || (personal.otherCurrencies ?? []).length === 0 ? '' : `<p class="fine" data-other-currencies>${escapeHtml(t(`另有按原币计费的调用，不按汇率折算：${otherCurrencyText(personal.otherCurrencies ?? [])}`, `Other currencies, not converted: ${otherCurrencyText(personal.otherCurrencies ?? [])}`))}</p>`}
  </section>

  <section class="card" id="repositories">
    <div class="row between repos-head">
      <h2>${escapeHtml(t('仓库', 'Repositories'))}</h2>
      <button class="btn" type="button" data-open-dialog="add-repo" aria-haspopup="dialog" aria-controls="add-repo">${escapeHtml(t('添加仓库', 'Add repository'))}</button>
    </div>
    <div class="table-scroll"><table class="table-cards"><thead><tr><th>${escapeHtml(t('仓库', 'Repository'))}</th><th>${escapeHtml(t('模式', 'Mode'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('上次运行', 'Last run'))}</th><th></th></tr></thead><tbody>${repoRows}</tbody></table></div>
    ${pager('/dashboard', 'reposPage', reposPage, reposTotal, 10, t, { ...dashboardStateParams(jobFilter, windowDays), jobsPage }, '#repositories')}
  </section>

  <section class="card" id="jobs">
    <div class="row between">
      <h2>${escapeHtml(t('最近任务', 'Recent jobs'))}</h2>
      <span class="fine">${escapeHtml(t(`共 ${jobsTotal} 个任务`, `${jobsTotal} job${jobsTotal === 1 ? '' : 's'}`))}</span>
    </div>
    ${jobFilterForm(locale, jobFilter, repoOptions, windowDays)}
    ${jobFilterIsActive(jobFilter) && jobs.length === 0
      ? renderState({
          kind: 'empty',
          title: t('没有任务符合这些筛选。', 'No jobs match these filters'),
          body: jobFilterLabels(jobFilter, repoOptions, t).join(t('、', ', ')),
          action: { href: dashboardHref(NO_JOB_FILTER, windowDays), label: t('清除筛选', 'Clear filters') },
        })
      : jobTable(locale, jobs, { body: t('添加仓库并选择角色后运行一次；每个任务只开一个 PR。', 'Add a repository, choose a role and run one job; each job opens at most one pull request.'), action: { href: '#add-repo', label: t('添加仓库', 'Add repository') } }, { id: 'dashboard-jobs-table', ranks })}
    ${pager('/dashboard', 'jobsPage', jobsPage, jobsTotal, 10, t, { reposPage, ...(windowDays === 30 ? { window: 30 } : {}), ...jobFilterParams(jobFilter) }, '#jobs')}
  </section>
    </div>
  </details>
  ${addRepoDialog}`
  // #472 slice 3: the only error this page receives is the add-repository form's
  // refusal, which stays in its dialog; passing it here as well printed it twice.
  return layout({ title: t('仓库', 'Repositories'), viewer, body, config, locale, path: '/dashboard', active: 'dashboard', notice, notifications: pageMessages })
}

// #697: one row per budget scope the repository page can set. The route reads
// the caps and the spend; the page only decides how they read.
export interface BudgetScopeView {
  kind: 'repository' | 'principal'
  label: string
  capCny: number
  spentCny: number
  action: string
  unknownCount: number
}

export function repoPage(input: { config: Config; locale: Locale; viewer: Viewer; recentAuthAt?: string | null; repo: RepoRow; instance?: RepoInstanceRow; jobs: JobRow[]; prJobs?: JobRow[]; workItems?: WorkItemRow[]; pendingPlan?: { jobId: string; deadline: string }; workState?: string; reviewTrend?: { week: ReviewTrendWindow; month: ReviewTrendWindow }; commands?: Record<string, { revision: number; idempotencyKey: string }>; models?: Array<ProviderModelRow & { provider_label: string }>; repoModelIds?: string[]; repoDefaultModelId?: string; repoBotModels?: Array<{ role: string; provider_model_id: string }>; repoSpendCny?: number; questions?: InboxQuestion[]; chiefMessages?: ChiefMessage[]; activeJob?: boolean; jobsPage?: number; jobsTotal?: number; queued?: JobRow[]; notice?: string; error?: string; errorField?: string; releases?: ReleaseRow[]; releaseRefused?: string; releaseTagged?: string; releaseRetagged?: string; releaseChecked?: string; postmortems?: PostmortemRow[]; recurrences?: PostmortemRecurrenceRow[];  providers?: ModelProviderRow[]; workflowFailures?: WorkflowFailureRow[]; usage?: { repos: number; reposCap: number; instances: number; instancesCap: number }; scheduledNext?: ScheduledNext; securityFindings?: SecurityFindingRow[]; budgetScopes?: BudgetScopeView[]; skillSources?: SkillBundleSourceRow[]; policy?: { userDefault: PolicyFieldValues; repository?: PolicyFieldValues; columns?: PolicyFieldValues; defaults: PolicyFieldValues }; canMaintain?: boolean; deliveryOutcomes?: DeliveryOutcomeRow[]; playbookTextHash?: string | null; clock?: ClockState }): string {
  const { config, locale, viewer, repo, instance, jobs, notice, error } = input
  const ranks = input.queued === undefined ? undefined : queueRanks(input.queued)
  const workItems = input.workItems ?? []
  const commands = input.commands ?? {}
  const workState = input.workState
  const prJobs = input.prJobs ?? []
  const models = input.models ?? []
  const providers = input.providers ?? []
  const providerPolicy = new Set((repo.provider_allowlist ?? '').split(',').map((id) => id.trim()).filter((id) => id !== ''))
  const repoModelIds = new Set(input.repoModelIds ?? [])
  const repoDefaultModelId = input.repoDefaultModelId ?? ''
  const botModelMap = new Map((input.repoBotModels ?? []).map((entry) => [entry.role, entry.provider_model_id]))
  const repoSpendCny = input.repoSpendCny ?? 0
  const budgetScopeRows = input.budgetScopes ?? []
  const repositoryScope: BudgetScopeView = budgetScopeRows.find((row) => row.kind === 'repository') ?? { kind: 'repository', label: '', capCny: 0, spentCny: 0, action: 'alert', unknownCount: 0 }
  const principalScope: BudgetScopeView = budgetScopeRows.find((row) => row.kind === 'principal') ?? { kind: 'principal', label: '', capCny: 0, spentCny: 0, action: 'alert', unknownCount: 0 }
  const budgetActionOptions = (selected: string): string => [['alert', t('只提醒（默认）', 'Alert only (default)')], ['pause', t('暂停任务，可从断点恢复', 'Pause the job; it can resume from its checkpoint')], ['cancel', t('取消任务', 'Cancel the job')]]
    .map(([value, label]) => `<option value="${value}"${selected === value ? ' selected' : ''}>${escapeHtml(label ?? '')}</option>`)
    .join('')
  const questions = input.questions ?? []
  const chiefMessages = input.chiefMessages ?? []
  const securityFindings = input.securityFindings ?? []
  const jobsPage = input.jobsPage ?? 1
  const jobsTotal = input.jobsTotal ?? jobs.length
  const t = translator(locale)
  // #472 slice 3: page-level messages join the one stack. The severity is decided
  // here, where the message is built; the layout only orders and labels it.
  const pageMessages: PageNotification[] = []
  // #361: a review trend is only honest if "no sample" is visible. Every number
  // below is `—` when the window has nothing behind it, a rate is `—` when no
  // review in the window recorded an outcome, and fewer than
  // REVIEW_TREND_SMALL_SAMPLE reviews is labelled rather than smoothed.
  const reviewTrend = input.reviewTrend
  const trendWindows: Array<{ key: string; zh: string; en: string; window: ReviewTrendWindow }> = reviewTrend === undefined
    ? []
    : [
        { key: 'week', zh: '7 天', en: '7 days', window: reviewTrend.week },
        { key: 'month', zh: '30 天', en: '30 days', window: reviewTrend.month },
      ]
  const trendRate = (window: ReviewTrendWindow): string =>
    window.changesRequestedRate === null ? '—' : `${window.changesRequestedRate}% (${window.changesRequested}/${window.outcomes})`
  const trendModels = (window: ReviewTrendWindow): string =>
    window.models.length === 0 ? '—' : window.models.map((model) => `${model.label} ×${model.reviews}`).join(', ')
  const trendSample = (window: ReviewTrendWindow): string =>
    window.smallSample ? ` <span class="badge" data-trend-small-sample="1">${escapeHtml(t(`小样本 n=${window.reviews}`, `Small sample n=${window.reviews}`))}</span>` : ''
  // #794: an override is not a bare count. The rate names its own denominator
  // and the row names the decision it went past — review job, model and tip —
  // or says that a row predates the identity rather than printing an empty one.
  const trendOverrides = (window: ReviewTrendWindow): string => {
    if (window.overrideRate === null) return '—'
    const rate = `${window.overrideRate}% (${window.overrides}/${window.blockingDecisions})`
    if (window.overrideDetails.length === 0) return rate
    const details = window.overrideDetails.map((entry) => `<span class="fine" data-trend-override>${entry.reviewJobId === null
      ? escapeHtml(t('审核未记录', 'review not recorded'))
      : `<code>${escapeHtml(entry.reviewJobId)}</code>`} · ${entry.model === null ? escapeHtml(t('模型未记录', 'model not recorded')) : escapeHtml(entry.model)} · ${entry.tip === null ? escapeHtml(t('修订未记录', 'revision not recorded')) : `<code>${escapeHtml(entry.tip.slice(0, 12))}</code>`}</span>`).join(' ')
    return `${rate}<div class="fine">${details}</div>`
  }
  const reviewTrendRows = trendWindows
    .map(({ key, zh, en, window }) => `<tr data-trend-window="${key}"><th scope="row">${escapeHtml(t(zh, en))}</th><td>${window.reviews === 0 ? '—' : `${window.reviews}${trendSample(window)}`}</td><td>${window.averageScore === null ? '—' : window.averageScore}</td><td>${escapeHtml(trendRate(window))}</td><td>${escapeHtml(durationText(window.medianPrOpenToReviewMs))}</td><td>${escapeHtml(durationText(window.medianPrOpenToMergeMs))}</td><td>${escapeHtml(trendModels(window))}</td><td data-trend-override-rate="${key}">${window.overrideRate === null ? '—' : trendOverrides(window)}</td></tr>`)
    .join('')
  const reviewTrendEmpty = trendWindows
    .filter(({ window }) => window.reviews === 0)
    .map(({ key, zh, en }) => `<small class="muted" data-trend-empty="${key}">${escapeHtml(t(`最近 ${zh}没有审核，所以显示 —，不是 0。`, `No review in the last ${en}, so the window shows — rather than 0.`))}</small>`)
    .join(' ')
  const openPostmortems = input.postmortems ?? []
  const recurrenceRows = input.recurrences ?? []
  const recurrenceByKey = new Map(recurrenceRows.map((row) => [row.recurrence_key, row]))
  const postmortemRows = openPostmortems.map((row) => {
    const recurrence = recurrenceByKey.get(row.recurrence_key)
    const count = recurrence?.count ?? 1
    const affected = recurrence === undefined ? [repo.id] : recurrenceRepositories(recurrence.repositories_json)
    return `<tr>
      <td data-label="${escapeHtml(t('任务', 'Job'))}"><a href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(row.job_id)}"><code>${escapeHtml(row.job_id)}</code></a><br /><small class="muted">${escapeHtml(humanTimeShort(row.last_seen_at))}</small></td>
      <td data-label="${escapeHtml(t('分类', 'Category'))}"><span class="badge">${escapeHtml(row.category)}</span><br /><small class="muted">${escapeHtml(row.evidence_state === 'verified' ? t('证据已记录', 'Evidence recorded') : t('未核实：没有证据，不猜原因', 'Unverified: no evidence, no guessed cause'))}</small></td>
      <td data-label="${escapeHtml(t('疑似原因', 'Suspected cause'))}">${escapeHtml(row.suspected_cause ?? t('未核实', 'Unverified'))}</td>
      <td data-label="${escapeHtml(t('复发', 'Recurrence'))}"><code>${escapeHtml(row.recurrence_key.slice(0, 12))}</code><br /><small class="muted">${escapeHtml(t(`已见 ${count}×`, `Seen ${count}×`))} · ${escapeHtml(t(`${affected.length} 个仓库`, `${affected.length} repository(ies)`))}</small></td>
      <td data-label="${escapeHtml(t('首次 / 最近', 'First / last'))}"><small class="muted">${escapeHtml(humanTimeShort(recurrence?.first_seen_at ?? row.first_seen_at))}<br />${escapeHtml(humanTimeShort(recurrence?.last_seen_at ?? row.last_seen_at))}</small></td>
      <td data-label="${escapeHtml(t('预防措施', 'Preventive action'))}">${preventiveActionHtml(row.preventive_action)}<br /><small class="muted">${escapeHtml(row.preventive_verified === 1 ? t('已核实', 'Verified') : t('待核实', 'Awaiting verification'))}</small></td>
    </tr>`
  }).join('')
  // #542: intake records the decision, so this card never prints a bare count.
  // Every row names the workflow, the branch/event, the attempt and — when
  // Fledge chose not to analyse — the reason it chose that.
  const workflowFailures = input.workflowFailures ?? []
  const workflowFailureStatus = (status: string): string =>
    status === 'queued' ? t('已记录，待分析', 'Recorded, queued for analysis') : t('已忽略', 'Ignored')
  const workflowFailureReason = (reason: string | null): string =>
    reason === 'pull_request'
      ? t('PR 运行：由 PR 跟进处理', 'Pull-request run: the PR follow-up owns it')
      : reason === 'not_default_branch'
        ? t('不在默认分支（标签或其它分支）', 'Not on the default branch (a tag or another branch)')
        : t('等待分析', 'Awaiting analysis')
  const workflowFailureLog = (row: WorkflowFailureRow): string => {
    if (row.log_error !== null && row.log_error !== '') return t(`日志不可用：${row.log_error}`, `Log unavailable: ${row.log_error}`)
    if (row.log_excerpt !== null && row.log_excerpt !== '') return t(`日志摘录已保存（已脱敏，${row.log_excerpt.length} 字符）`, `Log excerpt stored (redacted, ${row.log_excerpt.length} chars)`)
    return t('未读取日志', 'No log stored')
  }
  const workflowFailureRows = workflowFailures.map((row) => `<tr data-workflow-failure="${escapeHtml(row.status)}">
      <td data-label="${escapeHtml(t('工作流', 'Workflow'))}">${escapeHtml(row.workflow_name)}<br /><small class="muted"><a class="link" href="${escapeHtml(row.run_url)}" rel="noopener">#${row.run_id}</a> · <code>${escapeHtml(row.head_sha.slice(0, 7))}</code></small></td>
      <td data-label="${escapeHtml(t('分支 / 事件', 'Branch / event'))}"><code>${escapeHtml(row.head_branch === '' ? '—' : row.head_branch)}</code><br /><small class="muted">${escapeHtml(row.event === '' ? '—' : row.event)} · ${escapeHtml(t(`第 ${row.attempt} 次尝试`, `attempt ${row.attempt}`))}</small></td>
      <td data-label="${escapeHtml(t('状态', 'Status'))}">${escapeHtml(workflowFailureStatus(row.status))}</td>
      <td data-label="${escapeHtml(t('原因', 'Reason'))}">${escapeHtml(workflowFailureReason(row.reason))}</td>
      <td data-label="${escapeHtml(t('日志', 'Log'))}"><small class="muted">${escapeHtml(workflowFailureLog(row))}</small></td>
      <td data-label="${escapeHtml(t('记录时间', 'Recorded'))}"><small class="muted">${escapeHtml(humanTimeShort(row.created_at))}</small></td>
    </tr>`).join('')
  const workflowFailuresCard = `<section class="card" id="workflow-failures">
    <div class="row between"><div><div class="eyebrow">${escapeHtml(t('默认分支失败', 'Default-branch failures'))}</div><h2>${escapeHtml(t('失败的运行', 'Failed workflow runs'))}</h2><p class="muted">${escapeHtml(t('默认分支上失败的运行记录在这里；PR 运行仍由 PR 跟进处理。本版会读取失败 job 的日志，先脱敏再保存一个有长度上限的摘录；不重跑、不建 issue，日志读失败也会保留记录并写明原因。', 'Failed runs on the default branch are recorded here; pull-request runs stay with the PR follow-up. This slice reads the failed job log, redacts it before storing a bounded excerpt, and reruns nothing and opens no issue; a failed log read keeps the record and names the reason.'))}</p></div><span class="fine">${escapeHtml(t(`${workflowFailures.length} 条记录`, `${workflowFailures.length} recorded`))}</span></div>
    ${workflowFailures.length === 0
      ? `<p class="muted">${escapeHtml(t('还没有记录到默认分支失败。', 'No default-branch failure has been recorded yet.'))}</p>`
      : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('工作流', 'Workflow'))}</th><th>${escapeHtml(t('分支 / 事件', 'Branch / event'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('原因', 'Reason'))}</th><th>${escapeHtml(t('日志', 'Log'))}</th><th>${escapeHtml(t('记录时间', 'Recorded'))}</th></tr></thead><tbody>${workflowFailureRows}</tbody></table></div>`}
  </section>`
  const postmortemCard = `<section class="card" id="postmortems">
    <div class="row between"><div><div class="eyebrow">${escapeHtml(t('故障复盘', 'Incidents'))}</div><h2>${escapeHtml(t('未关闭的复盘', 'Open postmortems'))}</h2><p class="muted">${escapeHtml(t('每个失败、停滞或取消的任务有一条复盘；同一复发键只保留一个计数，并在第二次出现时升级一次。缺少证据时标记为未核实，不猜原因。', 'One postmortem per failed, stalled or cancelled job; one recurrence key counts the same cause and escalates once on its second sighting. Missing evidence is unverified, never a guessed cause.'))}</p></div><span class="fine">${escapeHtml(t(`${openPostmortems.length} 个未关闭`, `${openPostmortems.length} open`))}</span></div>
    ${openPostmortems.length === 0
      ? `<p class="muted">${escapeHtml(t('没有未关闭的复盘。', 'No open postmortems.'))}</p>`
      : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('任务', 'Job'))}</th><th>${escapeHtml(t('分类', 'Category'))}</th><th>${escapeHtml(t('疑似原因', 'Suspected cause'))}</th><th>${escapeHtml(t('复发', 'Recurrence'))}</th><th>${escapeHtml(t('首次 / 最近', 'First / last'))}</th><th>${escapeHtml(t('预防措施', 'Preventive action'))}</th></tr></thead><tbody>${postmortemRows}</tbody></table></div>`}
  </section>`
  // #371: the post-merge ledger, read as one window. Every number a row did not
  // record prints as — and a window with no delivery says so, because a
  // confident zero is a claim the ledger cannot make.
  const deliveryOutcomes = input.deliveryOutcomes ?? []
  const deliverySummary = summariseDeliveries(deliveryOutcomes)
  const deliveryRate = (part: number, total: number): string => (total === 0 ? '—' : `${Math.round((part / total) * 100)}%`)
  const deliveryCost = deliverySummary.costPerKeptChange === null ? '—' : quotaMoney(deliverySummary.costPerKeptChange * config.quota.usdCny)
  const deliveryOutcomeRows = deliveryOutcomes.slice(0, 20).map((row) => {
    const links = followUpLinks(row)
    return `<tr data-delivery-row="${escapeHtml(row.merge_commit.slice(0, 12))}">
      <td data-label="${escapeHtml(t('交付', 'Delivery'))}"><a href="${escapeHtml(row.pr_url)}" target="_blank" rel="noreferrer">${escapeHtml(row.title.slice(0, 60))}</a><br /><small class="muted"><code>${escapeHtml(row.merge_commit.slice(0, 12))}</code> · ${escapeHtml(humanTimeShort(row.merged_at))}</small></td>
      <td data-label="${escapeHtml(t('模型 / 角色', 'Model / role'))}"><small class="muted">${escapeHtml([row.model, row.playbook].filter((part) => part !== null && part !== '').join(' · ') || '—')}</small></td>
      <td data-label="${escapeHtml(t('回滚', 'Reverted'))}">${row.reverted_at === null ? '—' : `${escapeHtml(humanTimeShort(row.reverted_at))}<br /><small class="muted"><code>${escapeHtml((row.revert_commit ?? '').slice(0, 12))}</code></small>`}</td>
      <td data-label="${escapeHtml(t('跟进', 'Follow-ups'))}">${links.length === 0 ? '—' : links.length}</td>
      <td data-label="${escapeHtml(t('合并后失败', 'Post-merge failures'))}">${row.post_merge_failures === 0 ? '—' : row.post_merge_failures}</td>
      <td data-label="${escapeHtml(t('成本', 'Cost'))}">${row.cost_usd === null ? '—' : quotaMoney(row.cost_usd * config.quota.usdCny)}</td>
    </tr>`
  }).join('')
  const deliveryOutcomesCard = deliveryOutcomes.length === 0
    ? `<section class="card" id="delivery-outcomes" data-delivery-outcomes="0"><h2>${escapeHtml(t('交付结果', 'Delivered changes'))}</h2><p class="muted">${escapeHtml(t('这个仓库还没有已合并的交付，所以这里不显示 0，而是等你拿到第一行。', 'No delivery has merged in this repository yet, so this card waits for the first row instead of showing a 0.'))}</p></section>`
    : `<section class="card" id="delivery-outcomes" data-delivery-outcomes="${deliveryOutcomes.length}">
    <h2>${escapeHtml(t('交付结果', 'Delivered changes'))}</h2>
    <p class="muted">${escapeHtml(t('合并之后发生了什么：回滚、跟进、合并后的失败，以及每个留存改动的成本。', 'What happened after the merge: reverts, follow-ups, post-merge failures and the cost of each kept change.'))}</p>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('合并 / 回滚', 'Merged / reverted'))}</strong><small data-delivery-merged="${deliverySummary.merged}" data-delivery-reverted="${deliverySummary.reverted}">${deliverySummary.merged} / ${deliverySummary.reverted}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('回滚率 / 跟进率 / 合并后失败率', 'Revert / follow-up / post-merge failure rate'))}</strong><small data-delivery-revert-rate="${escapeHtml(deliveryRate(deliverySummary.reverted, deliverySummary.merged))}" data-delivery-follow-up-rate="${escapeHtml(deliveryRate(deliverySummary.withFollowUp, deliverySummary.merged))}" data-delivery-post-merge-failure-rate="${escapeHtml(deliveryRate(deliverySummary.withPostMergeFailure, deliverySummary.merged))}">${escapeHtml(`${deliveryRate(deliverySummary.reverted, deliverySummary.merged)} · ${deliveryRate(deliverySummary.withFollowUp, deliverySummary.merged)} · ${deliveryRate(deliverySummary.withPostMergeFailure, deliverySummary.merged)}`)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('每个留存改动的成本', 'Cost per kept change'))}</strong><small data-delivery-cost-per-kept="${escapeHtml(deliveryCost)}">${escapeHtml(deliveryCost)}${deliverySummary.merged < 2 ? ` · ${escapeHtml(t('样本太少，只是提示', 'Too few deliveries to be a rate, shown as a hint only'))}` : ''}</small></div></div>
    </div>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('交付', 'Delivery'))}</th><th>${escapeHtml(t('模型 / 角色', 'Model / role'))}</th><th>${escapeHtml(t('回滚', 'Reverted'))}</th><th>${escapeHtml(t('跟进', 'Follow-ups'))}</th><th>${escapeHtml(t('合并后失败', 'Post-merge failures'))}</th><th>${escapeHtml(t('成本', 'Cost'))}</th></tr></thead><tbody>${deliveryOutcomeRows}</tbody></table></div>
  </section>`
  const reviewTrendCard = reviewTrend === undefined ? '' : `<section class="card" id="review-trend">
    <div class="row between"><div><div class="eyebrow">${escapeHtml(t('审核质量', 'Review quality'))}</div><h2>${escapeHtml(t('审核趋势', 'Review trend'))}</h2><p class="muted">${escapeHtml(t('只统计这个仓库已完成的审核。空窗口显示 —；少于 5 个审核标注为小样本；要求修改率的分母是记录了结果的审核，不是全部审核。PR→首次决定每个工作项只取第一次审核；改判率的分母是窗口内记录了「要求修改」的决定，分子是这些决定之后仍然合并的次数。', 'Completed reviews for this repository only. An empty window shows —; fewer than 5 reviews is labelled a small sample; the changes-requested rate is over reviews that recorded an outcome, not all reviews. PR→first decision takes one sample per work item at its first review; the override rate is over recorded changes-requested decisions in the window, and its numerator is merges that went past one.'))}</p></div></div>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('窗口', 'Window'))}</th><th>${escapeHtml(t('审核数', 'Reviews'))}</th><th>${escapeHtml(t('平均分', 'Average score'))}</th><th>${escapeHtml(t('要求修改率', 'Changes requested'))}</th><th>${escapeHtml(t('PR→首次决定', 'PR→first decision'))}</th><th>${escapeHtml(t('PR→合并', 'PR→merge'))}</th><th>${escapeHtml(t('模型', 'Model'))}</th><th>${escapeHtml(t('改判率', 'Overrides'))}</th></tr></thead><tbody>${reviewTrendRows}</tbody></table></div>
    ${reviewTrendEmpty === '' ? '' : `<p class="fine">${reviewTrendEmpty}</p>`}
  </section>`
  const advanced = advancedViewer(viewer)
  // #1118: the 12-character hash of the playbook text the team is running. The
  // caller derives it from the text it sends; the page prints that value rather
  // than recomputing one, so the record and the page cannot disagree.
  const playbookText = (input.playbookTextHash ?? '').slice(0, 12)
  const upstreamOwner = repo.upstream_owner || repo.owner
  const upstreamName = repo.upstream_name || repo.name
  const forkOwner = repo.fork_owner || repo.owner
  const forkName = repo.fork_name || repo.name
  const upstreamUrl = repo.upstream_html_url ?? `https://github.com/${upstreamOwner}/${upstreamName}`
  const forkUrl = repo.fork_html_url ?? `https://github.com/${forkOwner}/${forkName}`
  const targetBranch = repo.target_branch !== '' ? repo.target_branch : (repo.upstream_default_branch || repo.default_branch)
  const appAttribution = config.githubApp.useUserToken && repo.installation_id !== null && !(viewer.user.github_token_scopes ?? '').split(/[ ,]+/).includes('repo')
  if (appAttribution) {
    pageMessages.push({
      level: 'info',
      key: 'app-attribution',
      html: `${escapeHtml(t('当前 GitHub App 操作的 issue / PR 会以 Fledge-Platform 身份创建。重新用 GitHub 登录并授予 repo 权限后，将以你的身份创建。', 'GitHub App issue/PR actions are currently attributed to Fledge-Platform. Re-authorize your GitHub account with repo access to create them as yourself.'))} <a class="link" href="/auth/github/reauthorize?next=${encodeURIComponent(`/repos/${repo.id}`)}">${escapeHtml(t('重新授权 GitHub', 'Re-authorize GitHub'))}</a>`,
    })
  }
  const defaultBranch = repo.upstream_default_branch || repo.default_branch
  const repoRole: RepoRole | null = repo.repo_role === 'maintainer' || repo.repo_role === 'developer' ? repo.repo_role : null
  const allowedRoles = allowedRepoRoles(repo.permission)
  const githubCanReview = repo.can_review === 1
  const canMaintain = repoRole === 'maintainer'
  const canReview = githubCanReview && canMaintain
  const reviewerEnabled = repo.reviewer_enabled === 1
  const reviewerLabel = repoRole !== 'maintainer'
    ? t('审核需要 maintainer 角色', 'Reviewer needs the maintainer role')
    : !githubCanReview
      ? t('审核不可用', 'Reviewer unavailable')
      : reviewerEnabled
        ? t('审核已启用', 'Reviewer on')
        : t('审核可用但未启用', 'Reviewer available')
  const roleMissing = repoRole === null
  const reviewStatus = repo.last_review_status === null ? '' : ` · ${badge(t, repo.last_review_status)}`
  const activeJob = input.activeJob ?? jobs.some((job) => job.status === 'queued' || job.status === 'running')
  const openWork = workItems.some((item) => item.state !== 'merged' && item.state !== 'closed')
  // #564: this is the legacy interval path, and it answers only for a repository
  // with no schedule row. A repository that has one is answered by the planner
  // (`src/schedules/next.ts`) through `input.scheduledNext`, so the page prints
  // that number instead of a second, weaker one (#544).
  const nextRunState = nextRun({
    lastRunAt: repo.last_run_at,
    intervalMinutes: repo.interval_minutes,
    workCooldownMinutes: config.runner.workCooldownMinutes,
    autoIterate: repo.auto_iterate === 1,
    hasOpenWork: openWork,
    hasActiveJob: activeJob,
    repoEnabled: repo.enabled === 1,
    instanceReady: config.flybot.instanceImage === '' ? true : instance?.status === 'ready',
  })
  const scheduledNext = input.scheduledNext
  const nextRunText = scheduledNext === undefined ? nextRunLine(nextRunState, t) : plannedNextLine(scheduledNext, t)
  // #802: the header called this interval "Auto every", which reads as the work
  // cadence. It is not: work starts from ready items after the short cooldown
  // (`workDue`), while discovery is gated on this interval and floors it at an
  // hour (`discoverDue`, `MIN_DISCOVERY_INTERVAL_MINUTES`). Printing the stored
  // number would let a legacy 30-minute row claim a cadence discovery never runs
  // at, so the pill prints the interval discovery actually uses.
  const discoveryIntervalMinutes = Math.max(MIN_DISCOVERY_INTERVAL_MINUTES, repo.interval_minutes)
  const instanceTeam = instance === undefined ? null : parseTeam(instance.team_json)
  const instanceReady = instance?.status === 'ready' && instanceTeam !== null
  const flybotAvailable = config.flybot.instanceImage !== ''
  const flybotReady = !flybotAvailable || instance?.status === 'ready'
  const repoEnabled = repo.enabled === 1
  const credentialOk = repo.credential_state !== 'invalid'
  const runnable = repoEnabled && flybotReady && credentialOk
  // The empty job list points at what this page can actually do: choose a role,
  // run this repository, or fix what blocks a run. Another page's action is wrong here.
  const emptyJobs: EmptyJobs = roleMissing
    ? { body: t('先选择你在这个仓库的角色，然后运行第一个任务。', 'Choose your role for this repository, then run the first job.'), action: { href: '#role', label: t('选择角色', 'Choose a role') } }
    : runnable
      ? { body: t('立即运行会创建这个仓库的第一个任务；每次运行只开一个 PR。', 'Run now creates the first job for this repository; each run opens at most one pull request.'), action: { formAction: `/repos/${repo.id}/run`, label: t('立即运行', 'Run now'), csrf: csrf(viewer) } }
      : { body: t('先修复工作区或 GitHub 凭据，然后再运行。', 'Fix the workspace or the GitHub credential first, then run.'), action: { label: t('实例与凭据在本页的连接卡片里。', 'The instance and the credential are on the connection card of this page.') } }
  const instanceHealthTone = config.flybot.instanceImage === ''
    ? 'busy'
    : instance === undefined
      ? 'busy'
      : instance.status === 'ready'
        ? 'good'
        : instance.status === 'failed' ? 'bad' : 'busy'
  const instanceHealthStatus = config.flybot.instanceImage === ''
    ? t('未启用', 'not enabled')
    : instance === undefined ? t('未创建', 'not created') : statusLabel(t, instance.status)
  const instanceHealthReason = config.flybot.instanceImage === ''
    ? t('这个部署没有启用每仓库工作区。', 'This deployment has no per-repository workspace.')
    : instance === undefined
      ? t('实例尚未创建。', 'The instance has not been created yet.')
      : instanceReason(t, instance.status, instance.last_error)
  const instanceLastHealth = instance === undefined || instance.last_health_at === null ? t('未知', 'unknown') : humanTimeShort(instance.last_health_at)
  // #472 slice 3: the instance state is a page-level message, not a banner in the
  // team card. `failed` is an error; any other non-ready state is informational.
  if (config.flybot.instanceImage === '') {
    pageMessages.push({ level: 'info', key: 'instance-disabled', text: t('这个部署没有启用每仓库工作区，任务由全局 mock/runner 处理。', 'This deployment has no per-repository workspace; jobs use the global mock/runner.') })
  } else if (instance === undefined) {
    pageMessages.push({ level: 'info', key: 'instance-missing', text: t('工作区尚未创建。保存仓库后会自动初始化；也可以手动启动。', 'The workspace has not been created yet. It starts automatically after the repository is saved, or you can start it manually.') })
  } else if (instance.status !== 'ready') {
    pageMessages.push({
      level: instance.status === 'failed' ? 'error' : 'warning',
      key: 'instance-status',
      text: `${t('工作区：', 'Workspace: ')}${instanceHealthStatus} · ${instanceHealthReason}`,
    })
  }
  const instanceActions = config.flybot.instanceImage === ''
    ? ''
    : instance === undefined || instance.status === 'failed' || instance.status === 'stopped'
      ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance">${csrf(viewer)}<button class="btn" type="submit">${escapeHtml(t('启动工作区', 'Start workspace'))}</button>${infoTip(t('工作区就绪后，团队才能开始工作。', 'The team can start work once the workspace is ready.'))}</form>`
      : instance.status === 'ready'
        ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance/stop" data-confirm="${escapeHtml(t('停止这个仓库的工作区？正在运行的工作会中断。', 'Stop the workspace for this repository? Running work will be interrupted.'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('停止工作区', 'Stop workspace'))}</button>${infoTip(t('停止会中断正在运行的工作。', 'Stopping interrupts running work.'))}</form>`
        : `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance" data-confirm="${escapeHtml(t('重新初始化工作区会重建实例，正在运行的工作可能中断。继续？', 'Reinitializing the workspace rebuilds the instance and may interrupt running work. Continue?'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('重新初始化工作区', 'Reinitialize workspace'))}</button>${infoTip(t('重新初始化会重建工作区。', 'Reinitializing rebuilds the workspace.'))}</form>`
  const permission = permissionLabel(t, repo.permission)
  const reviewerScopeText = instanceTeam === null ? '' : instanceTeam.reviewerScope === 'upstream'
    ? t('上游全部 PR', 'all upstream PRs')
    : instanceTeam.reviewerScope === 'self' ? t('仅自审', 'self-review') : t('未启用', 'off')
  const reviewerNote = reviewerEnabled
    ? `${t('已启用', 'Enabled')} · ${reviewerScopeText}`
    : canReview ? t('未启用（设置里开启）', 'Created but disabled (enable in settings)') : t('不可用', 'Unavailable')
  const teamRoles = instanceTeam === null ? [] : [
    { label: t('总控', 'Chief'), id: instanceTeam.chief, note: t('已创建', 'Created') },
    { label: t('负责人', 'Lead'), id: instanceTeam.lead, note: t('已创建', 'Created') },
    { label: t('产品', 'Product'), id: instanceTeam.product, note: t('已创建', 'Created') },
    { label: t('测试', 'Test'), id: instanceTeam.test, note: t('已创建', 'Created') },
    { label: t('安全', 'Security'), id: instanceTeam.security, note: t('已创建', 'Created') },
    { label: t('审核', 'Reviewer'), id: instanceTeam.reviewer ?? '—', note: reviewerNote },
    { label: t('开发 1', 'Dev-1'), id: instanceTeam.dev1, note: t('已创建', 'Created') },
    { label: t('开发 2', 'Dev-2'), id: instanceTeam.dev2, note: t('已创建', 'Created') },
  ]
  const teamGrid = teamRoles.length === 0 ? '' : `<div class="team-grid">${teamRoles.map((role) => `<div class="team-role"><b>${escapeHtml(role.label)}</b><span>${escapeHtml(role.note)}</span></div>`).join('')}</div>
    <details class="fine session-details"><summary>${escapeHtml(t('查看 session ID', 'View session IDs'))}</summary><div class="session-list">${teamRoles.map((role) => `<code>${escapeHtml(role.label)}: ${escapeHtml(role.id)}</code>`).join('')}</div></details>`
  const repoHeader = `<section class="card">
    <div class="row between repo-head">
      <div class="repo-head-main">
        <div class="eyebrow">${escapeHtml(t('仓库', 'Repository'))}</div>
        <h1>${escapeHtml(upstreamOwner)}/${escapeHtml(upstreamName)}</h1>
        <p class="fine">${escapeHtml(t('目标分支', 'Target branch'))} <code>${escapeHtml(targetBranch)}</code>${targetBranch === defaultBranch ? '' : ` · ${escapeHtml(t('默认分支', 'Default branch'))} <code>${escapeHtml(defaultBranch)}</code>`}</p>
        <div class="repo-status-strip">
          <span class="repo-status"><span class="fine">${escapeHtml(t('自动迭代', 'Automatic work'))}</span><b>${escapeHtml(repo.auto_iterate === 1 ? t('自动迭代已开启', 'Auto-iteration on') : t('仅手动运行', 'Manual runs only'))}</b></span>
          <span class="repo-status"><span class="fine">${escapeHtml(t('发现间隔', 'Discovery every'))}</span><b>${escapeHtml(intervalLabel(discoveryIntervalMinutes, t))}</b></span>
          <span class="repo-status"><span class="fine">${escapeHtml(t('下次约', 'Next'))}</span><span data-next-run data-next-source="${escapeHtml(scheduledNext === undefined ? 'interval' : 'schedule')}">${escapeHtml(nextRunText)}</span></span>
          <a class="repo-status" href="/repos/${escapeHtml(repo.id)}/schedule">${escapeHtml(t('排期控制台', 'Schedule console'))}</a>
          <span class="repo-status"><span class="fine">${escapeHtml(t('工作区', 'Workspace'))}</span>${flybotAvailable ? (instance === undefined ? escapeHtml(t('未创建', 'not created')) : badge(t, instance.status)) : escapeHtml(t('未启用', 'not enabled'))}</span>
          <span class="repo-status"><span class="fine">${escapeHtml(t('GitHub 凭据', 'GitHub credential'))}</span><span class="badge ${credentialOk ? 'good' : 'bad'}">${escapeHtml(credentialOk ? t('正常', 'ok') : t('失效', 'invalid'))}</span></span>
          ${badge(t, repo.last_status ?? 'idle')}
        </div>
        <p class="fine">${escapeHtml(t('上游', 'Upstream'))} <a href="${escapeHtml(upstreamUrl)}" target="_blank" rel="noreferrer">${escapeHtml(upstreamOwner)}/${escapeHtml(upstreamName)}</a> · ${repo.is_fork === 1 ? `${escapeHtml(t('Fork', 'Fork'))} <a href="${escapeHtml(forkUrl)}" target="_blank" rel="noreferrer">${escapeHtml(forkOwner)}/${escapeHtml(forkName)}</a>` : escapeHtml(t('自有仓库，无需 fork', 'Own repository, no fork'))} · ${escapeHtml(t('GitHub 权限', 'GitHub permission'))} <code>${escapeHtml(permission)}</code> · ${escapeHtml(t('你的角色', 'Your role'))} <code>${escapeHtml(repoRoleLabel(t, repoRole))}</code> · ${escapeHtml(reviewerLabel)}</p>
      </div>
      <div class="row">
        <a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/workspace">${escapeHtml(t('工作区', 'Workspace'))}</a>
        <a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/ci-gate">${escapeHtml(t('CI 门禁', 'CI gate'))}</a>
        ${advanced ? `<a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/team">${escapeHtml(t('团队工作台', 'Team console'))}</a>` : ''}
        ${roleMissing ? `<span class="badge busy">${escapeHtml(t('先选择角色', 'Choose a role first'))}</span>` : !runnable ? `<span class="badge busy">${escapeHtml(t('仓库不可运行', 'Not runnable'))}</span>` : `<form method="post" action="/repos/${escapeHtml(repo.id)}/run">${csrf(viewer)}${commandHidden(commands.run)}<button class="btn" type="submit">${escapeHtml(t('立即运行', 'Run now'))}</button></form>
        <form method="post" action="/repos/${escapeHtml(repo.id)}/plan">${csrf(viewer)}${commandHidden(commands.plan)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('只出计划', 'Plan only'))}</button></form>`}
        ${!roleMissing && runnable && canReview && reviewerEnabled ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/review">${csrf(viewer)}${commandHidden(commands.review)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('立即审核', 'Review now'))}</button></form>` : ''}
      </div>
    </div>
  </section>`
  // #523: triage is repository-scoped and read-only, so the start control sits
  // beside the run and review starts on the page the owner already controls. The
  // one input it accepts is an optional issue URL; the route refuses a link that
  // is not this repository's, so the field says so instead of letting the
  // callback discover it later.
  const triageFieldId = `triage-issue-${repo.id}`
  const triageForm = roleMissing
    ? `<p class="muted">${escapeHtml(t('先选择你的角色，然后才能开始分诊。', 'Choose your role first; triage opens after that.'))}</p>`
    : `<form method="post" action="/repos/${escapeHtml(repo.id)}/triage" class="form">
      ${csrf(viewer)}${commandHidden(commands.triage)}
      <label for="${escapeHtml(triageFieldId)}">${escapeHtml(t('Issue URL（可选）', 'Issue URL (optional)'))}
        <input id="${escapeHtml(triageFieldId)}" name="issueUrl" type="url" inputmode="url" autocomplete="off" placeholder="https://github.com/${escapeHtml(upstreamOwner)}/${escapeHtml(upstreamName)}/issues/1" aria-describedby="${escapeHtml(triageFieldId)}-hint"${activeJob ? ' disabled' : ''} />
      </label>
      <p class="fine" id="${escapeHtml(triageFieldId)}-hint">${escapeHtml(t('填一个这个仓库的 issue，看板就从它开始；留空则通读全部开着的 issue 和 PR。别的仓库或别的站点的链接会被拒绝，任务不会开始。', 'A link from this repository starts the board with that issue; leaving it empty reads every open issue and pull request. A link from another repository or host is refused and no job starts.'))}</p>
      <div class="row">
        <button class="btn" type="submit"${activeJob ? ' disabled' : ''}>${escapeHtml(t('开始分诊', 'Triage now'))}</button>
        ${activeJob ? `<span class="fine">${escapeHtml(t('已有任务在运行，结束后才能开始分诊。', 'A job is already running; triage starts once it finishes.'))}</span>` : ''}
      </div>
    </form>`
  const triageCard = `<section class="card" id="triage">
    <div class="eyebrow">${escapeHtml(t('分诊', 'Triage'))}</div>
    <h2>${escapeHtml(t('分诊这个仓库', 'Triage this repository'))}</h2>
    <p class="muted">${escapeHtml(t('读出开着的 issue 和 PR，按优先级排序、标出重复项，并点名下一项。只读：不开分支，也不开 PR。', 'Reads the open issues and pull requests, ranks them by priority, links duplicates and names the next item. Read-only: no branch and no pull request.'))}</p>
    ${triageForm}
  </section>`
  const instanceCard = `<section class="card" data-instance-health>
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('每仓库工作区', 'PER-REPOSITORY WORKSPACE'))}</div>
        <h2>${escapeHtml(advanced ? t('实例与团队', 'Instance & team') : t('工作区状态', 'Workspace status'))}</h2>
        <p class="muted"><span class="badge ${instanceHealthTone}">${escapeHtml(instanceHealthStatus)}</span> · ${escapeHtml(instanceHealthReason)}</p>
        <p class="fine">${escapeHtml(t('最近检查', 'Last health check'))} ${escapeHtml(instanceLastHealth)}${advanced && instance !== undefined ? ` · ${escapeHtml(instance.container)}` : ''}${instanceReady && advanced ? ` · ${escapeHtml(t('任务先发给总控，再由负责人执行', 'jobs go to the Chief, then the Lead'))}` : ''}</p>
        ${instance === undefined || instance.last_error === null ? '' : `<details class="advanced-help"><summary>${escapeHtml(t('技术详情', 'Technical detail'))}</summary><pre>${escapeHtml(instance.last_error)}</pre></details>`}
      </div>
      ${advanced ? instanceActions : ''}
    </div>
    ${advanced ? teamGrid : ''}
  </section>`
  const chiefThread = `<div class="chief-thread" id="chief-thread">${chiefMessages.length === 0
    ? `<p class="muted">${escapeHtml(t('还没有对话。给 Chief 发第一句。', 'No conversation yet. Send the Chief the first message.'))}</p>`
    : chiefMessages.map((message) => `<div class="chief-msg ${message.role}">
      <div class="chief-role">${escapeHtml(message.role === 'user' ? t('你', 'You') : 'Chief')}${message.at > 0 ? ` · ${escapeHtml(humanTimeShort(new Date(message.at).toISOString()))}` : ''}</div>
      <div class="chief-text">${escapeHtml(message.text)}</div>
    </div>`).join('')}</div>`
  const chiefCard = advanced ? '' : `<section class="card chief-card" id="chief" data-chief-api="${instanceReady ? `/api/repos/${escapeHtml(repo.id)}/chief/messages` : ''}" data-chief-events="${instanceReady ? `/api/repos/${escapeHtml(repo.id)}/chief/events` : ''}" data-chief-message="${instanceReady ? `/api/repos/${escapeHtml(repo.id)}/chief/message` : ''}" data-chief-csrf="${escapeHtml(viewer.csrfToken)}">
    <div class="row between">
      <div>
        <h2>${escapeHtml(t('和 Chief 沟通', 'Talk to the Chief'))}</h2>
        <p class="muted">${escapeHtml(t('你只需要和 Chief 沟通；团队内部由 Chief 分派。对话会写入审计。', 'You only need to talk to the Chief; the Chief routes work inside the team. The conversation is audited.'))}</p>
      </div>
      <div class="row"><a class="link" href="#inbox">${escapeHtml(t('待回答的问题', 'Open questions'))}</a><a class="link" href="/repos/${escapeHtml(repo.id)}#chief">${escapeHtml(t('刷新回复', 'Refresh replies'))}</a></div>
    </div>
    ${chiefThread}
    ${instanceReady ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/chief/message" class="form chief-form" data-chief-form>
      ${csrf(viewer)}
      <div class="chief-quick">
        <button type="button" class="chip" data-chief-prompt="${escapeHtml(t('请汇报当前进度和下一步。', 'Report the current progress and next step.'))}">${escapeHtml(t('汇报进度', 'Progress'))}</button>
        <button type="button" class="chip" data-chief-prompt="${escapeHtml(t('下一步你准备做什么？', 'What will you do next?'))}">${escapeHtml(t('下一步', 'Next step'))}</button>
        <button type="button" class="chip" data-chief-prompt="${escapeHtml(t('先不要改代码，说明当前风险。', 'Do not change code yet; explain the current risks.'))}">${escapeHtml(t('先别改代码', 'Do not change code'))}</button>
      </div>
      <label>${escapeHtml(t('留言', 'Message'))}<textarea class="chief-input" name="text" rows="3" maxlength="4000" required placeholder="${escapeHtml(t('例如：先汇报当前进度和风险，不要改代码。', 'For example: report current progress and risks first; do not change code.'))}"></textarea></label>
      <div class="chief-compose-row"><p class="chief-status" data-chief-status role="status" aria-live="polite"></p><button class="btn" type="submit">${escapeHtml(t('发送给 Chief', 'Send to Chief'))}</button></div>
    </form>` : `<p class="muted">${escapeHtml(t('工作区就绪后可以和 Chief 沟通。', 'You can talk to the Chief after the workspace is ready.'))}</p>`}
  </section>`
  const roleDescriptions: Record<RepoRole, string> = {
    maintainer: t('可以运行 review / triage / 维护类任务；需要 GitHub admin 或 maintain 权限。', 'Can run review/triage/maintenance jobs; requires GitHub admin or maintain permission.'),
    developer: t('只运行迭代和计划任务；不运行 review/triage，也不能启用自动合并。', 'Runs iterate and plan jobs only; no review/triage and no auto-merge.'),
  }
  const roleCard = roleMissing
    ? `<section class="card" id="role">
        <div class="eyebrow">${escapeHtml(t('你的角色', 'Your role'))}</div>
        <h2>${escapeHtml(t('选择你在这个仓库的角色', 'Choose your role for this repository'))}</h2>
        <p class="muted">${escapeHtml(t('角色来自你在这个 GitHub 仓库的权限，Fledge 不会自动替你选择。未选择前不会启动定时或手动任务。', 'The role comes from your permission on this GitHub repository; Fledge will not choose it for you. Scheduled and manual jobs stay paused until you choose.'))}</p>
        <form method="post" action="/repos/${escapeHtml(repo.id)}/role" class="form">
          ${csrf(viewer)}
          <div class="row">
            ${allowedRoles.map((role) => `<button class="btn" type="submit" name="role" value="${role}">${escapeHtml(repoRoleLabel(t, role))}</button>`).join('')}
          </div>
        </form>
        <div class="list">
          ${allowedRoles.map((role) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(repoRoleLabel(t, role))}</strong><small>${escapeHtml(roleDescriptions[role])}</small></div></div>`).join('')}
        </div>
        <p class="fine">${escapeHtml(t('GitHub 权限是 admin/maintain 时才能选 maintainer；其他权限只能选 developer。平台管理员不能替你改这个角色。', 'Maintainer is available only with GitHub admin/maintain permission; every other permission can only be developer. Platform admins cannot change this role for you.'))}</p>
      </section>`
    : ''
  const visibleWorkItems = workState === undefined ? workItems : workItems.filter((item) => item.state === workState)
  const workRows = visibleWorkItems.length === 0
    ? stateCell(6, { kind: 'empty', title: workState === undefined ? t('还没有工作项。', 'No work items yet.') : t(`没有状态为“${workItemStateLabel(t, workState)}”的工作项。`, `No work items are in “${workItemStateLabel(t, workState)}”.`), body: workState === undefined ? t('创建一个，或让任务自动生成。', 'Create one, or let a job create it.') : t('换一个状态筛选，或回到全部。', 'Switch the filter, or go back to all.'), action: workState === undefined ? { href: '/dashboard', label: t('回到仓库', 'Back to repositories') } : { href: `/repos/${escapeHtml(repo.id)}`, label: t('查看全部工作项', 'Show all work items') } })
    : visibleWorkItems.map((item) => {
        const nextStates = WORK_ITEM_TRANSITIONS[item.state as WorkItemState] ?? []
        const stateOptions = nextStates.map((state) => `<option value="${state}">${escapeHtml(workItemStateLabel(t, state))}</option>`).join('')
        return `<tr>
          <td data-label="${escapeHtml(t('工作项', 'Work item'))}"><strong>${escapeHtml(item.title)}</strong>${item.detail === '' ? '' : `<br /><small class="muted">${escapeHtml(item.detail.slice(0, 180))}</small>`}</td>
          <td data-label="${escapeHtml(t('状态', 'State'))}"><span class="badge kind">${escapeHtml(item.state === 'closed' && item.closed_reason === 'plan_expired' ? t('已关闭 · 计划过期', 'Closed — plan expired') : workItemStateLabel(t, item.state))}</span><br /><small class="muted">${escapeHtml(workItemStageLabel(t, item.state))}</small></td>
          <td data-label="${escapeHtml(t('优先级', 'Priority'))}">${item.priority}</td>
          <td data-label="Issue / PR">${item.issue_url === null ? '' : `<a href="${escapeHtml(item.issue_url)}" target="_blank" rel="noreferrer">Issue</a>`}${item.issue_url !== null && item.pr_url !== null ? ' · ' : ''}${item.pr_url === null ? '' : `<a href="${escapeHtml(item.pr_url)}" target="_blank" rel="noreferrer">PR</a>`}</td>
          <td data-label="${escapeHtml(t('任务', 'Job'))}">${item.job_id === null ? '—' : `<a href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(item.job_id)}"><code>${escapeHtml(item.job_id)}</code></a>`}</td>
          <td data-label="${escapeHtml(t('操作', 'Actions'))}"><details class="work-actions"><summary>${escapeHtml(t('操作', 'Actions'))}</summary><div class="row">
            ${item.state === 'merged' || item.state === 'closed' ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/work/${escapeHtml(item.id)}/run">${csrf(viewer)}${commandHidden(commands[`work-run:${item.id}`])}<button class="btn btn-small" type="submit">${escapeHtml(t('开始工作', 'Start work'))}</button></form>`}
            ${item.state === 'merged' || item.state === 'closed' ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/work/${escapeHtml(item.id)}/scope">${csrf(viewer)}${commandHidden(commands[`work-scope:${item.id}`])}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('Product 范围', 'Product scope'))}</button></form>`}
            ${item.pr_url === null ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/work/${escapeHtml(item.id)}/verify">${csrf(viewer)}${commandHidden(commands[`work-verify:${item.id}`])}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('Test 验证', 'Test verify'))}</button></form>`}
            ${stateOptions === '' ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/work/${escapeHtml(item.id)}/state" class="row">${csrf(viewer)}<select name="state" aria-label="${escapeHtml(t('新状态', 'New state'))}">${stateOptions}</select><button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('更新状态', 'Update state'))}</button></form>`}
          </div></details></td>
        </tr>`
      }).join('')
  const workCounts = new Map<string, number>()
  for (const item of workItems) workCounts.set(item.state, (workCounts.get(item.state) ?? 0) + 1)
  const workTotal = workItems.length
  const workSummary = `<div class="work-summary" id="board" data-work-summary>${WORK_ITEM_STATES.map((state) => {
    const count = workCounts.get(state) ?? 0
    // A share needs a denominator. With no work items at all every state would
    // otherwise read "0%", which is a confident zero the board cannot support.
    const share = workTotal === 0 ? null : Math.round((count / workTotal) * 100)
    const active = workState === state
    return `<a class="link${active ? ' is-active' : ''}" href="/repos/${escapeHtml(repo.id)}?workState=${state}#work" data-work-state="${state}"><strong>${count}</strong><span>${escapeHtml(workItemStateLabel(t, state))}</span><small>${share === null ? '—' : `${share}%`}</small></a>`
  }).join('')}</div>`
  const workQueueReason = !repoEnabled
    ? t('仓库已停用；工作项不会开始。', 'The repository is disabled; work items will not start.')
    : !credentialOk
      ? t('GitHub 凭据失效；工作项不会开始。', 'The GitHub credential is invalid; work items will not start.')
      : flybotAvailable && !flybotReady
        ? t('工作区未就绪；工作项不会开始。', 'The workspace is not ready; work items will not start.')
        : repo.auto_iterate !== 1
          ? t('自动工作已关闭；可以从操作里手动开始。', 'Automatic work is off; start an item manually from its actions.')
          : input.activeJob === true
            ? t('已有任务在运行；队列会在它结束后继续。', 'A job is already running; the queue continues when it finishes.')
            : t('工作项会在可运行时开始。', 'Work items start when they are runnable.')
  const workCard = `<section class="card">
    <div class="row between">
      <div>
        <h2>${escapeHtml(t('工作项', 'Work items'))}</h2>
        <p class="fine">${workState === undefined ? escapeHtml(t('按状态汇总；点击状态可筛选下面的列表。', 'Grouped by state; click a state to filter the list.')) : `<a class="link" href="/repos/${escapeHtml(repo.id)}#work">${escapeHtml(t('清除筛选', 'Clear filter'))}</a>`}</p>
      </div>
      <button class="btn" type="button" data-open-dialog="new-work-item" aria-haspopup="dialog" aria-controls="new-work-item">${escapeHtml(t('新建工作项', 'New work item'))}</button>
    </div>
    <div class="row between"><h3 class="mt-16">${escapeHtml(t('交付看板', 'Delivery board'))}</h3><span class="fine">${escapeHtml(t('按状态汇总', 'Grouped by state'))}</span></div>
    ${workSummary}
    <p class="fine" data-work-queue>${escapeHtml(workQueueReason)}</p>
    <dialog id="new-work-item" class="add-repo-dialog" aria-labelledby="new-work-item-title">
      <div class="row between"><h2 id="new-work-item-title">${escapeHtml(t('新建工作项', 'New work item'))}</h2><button class="link" type="button" data-close-dialog>${escapeHtml(t('关闭', 'Close'))}</button></div>
      <form method="post" action="/repos/${escapeHtml(repo.id)}/work" class="form">
        ${csrf(viewer)}
        <div class="row">
          <label class="grow">${escapeHtml(t('标题', 'Title'))} <input name="title" required maxlength="200" /></label>
          <label>${escapeHtml(t('优先级', 'Priority'))} <input name="priority" type="number" min="0" max="100" value="0" class="w-90" /></label>
        </div>
        <div class="row">
          <label class="grow">${escapeHtml(t('Issue URL（可选）', 'Issue URL (optional)'))} <input name="issueUrl" placeholder="https://github.com/owner/repo/issues/1" /></label>
        </div>
        <label>${escapeHtml(t('说明', 'Detail'))} <textarea name="detail" rows="3" placeholder="${escapeHtml(t('用户问题、现状、验收标准。', 'User problem, current state, acceptance criteria.'))}"></textarea></label>
        <button class="btn" type="submit">${escapeHtml(t('创建工作项', 'Create work item'))}</button>
      </form>
    </dialog>
    <noscript><style>#new-work-item{display:block;position:static;width:auto;max-width:none;max-height:none;margin:12px 0;padding:0;border:0;background:none;box-shadow:none} [data-open-dialog="new-work-item"]{display:none}</style></noscript>
    <div class="table-scroll mt-14"><table class="table-cards"><thead><tr><th>${escapeHtml(t('工作项', 'Work item'))}</th><th>${escapeHtml(t('状态', 'State'))}</th><th>${escapeHtml(t('优先级', 'Priority'))}</th><th>Issue / PR</th><th>${escapeHtml(t('任务', 'Job'))}</th><th>${escapeHtml(t('操作', 'Actions'))}</th></tr></thead><tbody>${workRows}</tbody></table></div>
  </section>`
  const prRows = prJobs.length === 0
    ? stateCell(7, { kind: 'empty', title: t('没有待处理的 PR。', 'No pull requests waiting.'), body: t('任务产出 PR 后会出现在这里；没有就是真的没有在等。', 'A pull request appears here once a job opens one; an empty list means nothing is waiting.'), action: { href: `/repos/${escapeHtml(repo.id)}`, label: t('回到仓库', 'Back to repository') } })
    : prJobs.map((job) => {
        const number = /\/pull\/(\d+)/.exec(job.pr_url ?? '')?.[1] ?? ''
        const readiness = mergeReadiness(job)
        const reasons = readiness.reasons.slice(0, 2).join(' · ')
        return `<tr><td data-label="PR"><a href="${escapeHtml(job.pr_url ?? '')}" target="_blank" rel="noreferrer">#${escapeHtml(number)}</a></td><td data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, job.status)}</td><td data-label="${escapeHtml(t('核实', 'Verified'))}">${readinessBadge(t, readiness.state)}${reasons === '' ? '' : `<br /><small class="muted">${escapeHtml(reasons)}</small>`}</td><td data-label="${escapeHtml(t('审核分', 'Review'))}">${job.review_score === null ? '—' : job.review_score}</td><td data-label="${escapeHtml(t('成本', 'Cost'))}">${escapeHtml(quotaMoney(job.cost_usd * config.quota.usdCny))}</td><td data-label="${escapeHtml(t('创建', 'Created'))}">${escapeHtml(humanTimeShort(job.created_at))}</td><td data-label="${escapeHtml(t('操作', 'Actions'))}"><div class="row"><form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/recheck">${csrf(viewer)}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('重新核实', 'Re-check'))}</button></form><a class="link" href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}#review-merge">${escapeHtml(t('审查并合并', 'Review and merge'))}</a></div></td></tr>`
      }).join('')
  if (repo.auto_merge === 0 && prJobs.length >= 3) {
    pageMessages.push({
      level: 'info',
      key: 'auto-merge-hint',
      html: `${escapeHtml(t(`有 ${prJobs.length} 个 PR 等待合并。如果检查一直全绿，可在仓库设置里开启自动合并。`, `${prJobs.length} pull requests are waiting. If checks stay green, enable auto-merge in repository settings.`))} <a class="link" href="#repo-settings">${escapeHtml(t('去设置', 'Open settings'))}</a>`,
    })
  }
  const deliveryCard = `<section class="card"><h2>${escapeHtml(t('待处理 PR', 'Pull requests to decide'))}</h2>
    <p class="muted">${escapeHtml(t('合并前会重新检查 PR 状态、checks、commit status、reviews 和 branch protection。每个 PR 的合并在它自己的任务页『审查 → 合并』卡片里，只有那一个合并控件。', 'Merging re-checks the PR state, checks, commit status, reviews and branch protection. Each pull request is merged from the one review → merge card on its own job page.'))}</p>
    ${prJobs.length === 0 ? '' : input.canMaintain === true ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/delivery/merge-clean" data-confirm="${escapeHtml(t('逐个重新检查并合并所有 clean PR？有阻塞的会跳过。', 'Re-check and merge all clean PRs? Blocked PRs are skipped.'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('合并所有 clean PR', 'Merge all clean PRs'))}</button></form>` : `<p class="fine" data-bulk-merge="not-maintainer">${escapeHtml(t('只有维护者可以批量合并 clean PR。', 'Only a maintainer can merge clean pull requests.'))}</p>`}
    <div class="table-scroll"><table class="table-cards"><thead><tr><th>PR</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('核实', 'Verified'))}</th><th>${escapeHtml(t('审核分', 'Review'))}</th><th>${escapeHtml(t('成本', 'Cost'))}</th><th>${escapeHtml(t('创建', 'Created'))}</th><th></th></tr></thead><tbody>${prRows}</tbody></table></div></section>`
  const lifecycleItems: string[] = []
  if (!repoEnabled) lifecycleItems.push(t('仓库已停用：不会自动或手动运行任务。', 'Repository disabled: no jobs run automatically or manually.'))
  if (flybotAvailable && instance?.status !== 'ready') lifecycleItems.push(t(`工作区${instance === undefined ? '未创建' : statusLabel(t, instance.status)}：任务不会运行。`, `Workspace is ${instance === undefined ? 'not created' : statusLabel(t, instance.status)}: jobs will not run.`))
  if (!credentialOk) lifecycleItems.push(t('GitHub 凭据失效：调度已暂停。', 'GitHub credentials are invalid: scheduling is paused.'))
  if (repo.auto_iterate === 1 && (!repoEnabled || !flybotReady)) lifecycleItems.push(t('自动工作已开启，但当前不会运行。', 'Auto work is on but cannot run right now.'))
  const lifecycleActions = [
    !repoEnabled ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/enable">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('启用仓库', 'Enable repository'))}</button></form>` : '',
    flybotAvailable && instance?.status !== 'ready' ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('启动工作区', 'Start workspace'))}</button>${infoTip(t('工作区就绪后，团队才能开始工作。', 'The team can start work once the workspace is ready.'))}</form>` : '',
    !credentialOk ? `<a class="btn btn-ghost" href="/auth/github/reauthorize?next=${encodeURIComponent(`/repos/${repo.id}`)}">${escapeHtml(t('重新授权 GitHub', 'Re-authorize GitHub'))}</a>` : '',
  ].join('')
  if (lifecycleItems.length > 0) {
    pageMessages.push({
      level: 'error',
      key: 'lifecycle',
      html: `<strong>${escapeHtml(t('当前状态', 'Current state'))}</strong><ul>${lifecycleItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>${lifecycleActions === '' ? '' : `<div class="row">${lifecycleActions}</div>`}`,
    })
  }
  // #359: an unapproved plan gets a deadline on the page it blocks, not only a
  // "waiting" badge on the job, with the three ways out named.
  if (input.pendingPlan !== undefined) {
    pageMessages.push({
      level: 'info',
      key: 'pending-plan',
      html: `<strong>${escapeHtml(t('计划待批准', 'Plan awaiting approval'))}</strong> ${escapeHtml(t(`计划 ${input.pendingPlan.jobId} 将在 ${input.pendingPlan.deadline} 过期。`, `Plan ${input.pendingPlan.jobId} expires on ${input.pendingPlan.deadline}.`))} ${escapeHtml(t('请在过期前批准、拒绝，或重新创建计划；过期后工作项会关闭，重新创建计划即可继续。', 'Approve it, reject it, or create a new plan before that date; after it the work item closes and a new plan is the way back.'))} <a class="link" href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(input.pendingPlan.jobId)}">${escapeHtml(t('查看计划并批准 / 拒绝', 'Open the plan to approve or reject'))}</a>`,
    })
  }
  // #786: this refusal belongs to the delete control it blocks, so it stays
  // inside the danger card rather than joining the page-level stack.
  const recentAuthAtMs = input.recentAuthAt === undefined || input.recentAuthAt === null ? Number.NaN : Date.parse(input.recentAuthAt)
  const recentAuthFresh = input.recentAuthAt === undefined || (!Number.isNaN(recentAuthAtMs) && Date.now() - recentAuthAtMs <= config.recentAuthMinutes * 60_000)
  const reauthNext = `/repos/${repo.id}#danger`
  const reauthHref = `/auth/github/reauthorize?next=${encodeURIComponent(reauthNext)}`
  const reauthBanner = recentAuthFresh
    ? ''
    : `<div class="banner bad"><strong>${escapeHtml(t('需要 GitHub 确认', 'GitHub confirmation needed'))}</strong> ${escapeHtml(t(`删除前需要最近 ${config.recentAuthMinutes} 分钟内用 GitHub 确认身份。`, `Deleting needs a GitHub confirmation within the last ${config.recentAuthMinutes} minutes.`))} <a class="link" href="${escapeHtml(reauthHref)}">${escapeHtml(t('先用 GitHub 确认', 'Confirm with GitHub'))}</a> ${escapeHtml(t('然后再次提交删除。', 'then submit the deletion again.'))}</div>`
  const dangerCard = `<section class="card">
    <h2>${escapeHtml(t('危险操作', 'Danger zone'))}</h2>
    <p class="muted">${escapeHtml(t('这里的操作只影响 Fledge 连接，不会删除 GitHub 仓库。停止调度会保留实例和历史；停止工作区会停止容器；删除会移除连接、实例、任务和 token。', 'These actions affect the Fledge connection only; the GitHub repository is not deleted. Stop scheduling keeps the instance and history; stopping the workspace stops the container; Delete removes the connection, instance, jobs and tokens.'))}</p>
    ${reauthBanner}
    <div class="row">
      ${repoEnabled ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/disable">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('停止调度', 'Stop scheduling'))}</button></form>` : `<form method="post" action="/repos/${escapeHtml(repo.id)}/enable">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('恢复调度', 'Resume scheduling'))}</button></form>`}
      ${flybotAvailable ? (instance?.status === 'ready' ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance/stop" data-confirm="${escapeHtml(t('停止这个仓库的工作区？正在运行的工作会中断。', 'Stop the workspace for this repository? Running work will be interrupted.'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('停止工作区', 'Stop workspace'))}</button>${infoTip(t('停止会中断正在运行的工作。', 'Stopping interrupts running work.'))}</form>` : `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('启动工作区', 'Start workspace'))}</button>${infoTip(t('工作区就绪后，团队才能开始工作。', 'The team can start work once the workspace is ready.'))}</form>`) : ''}
    </div>
    <form method="post" action="/repos/${escapeHtml(repo.id)}/delete" class="form">
      ${csrf(viewer)}
      <label>${escapeHtml(t('输入仓库名', 'Type the repository name'))} <code>${escapeHtml(repo.name)}</code> ${escapeHtml(t('确认删除', 'to confirm deletion'))} <input name="confirmName" autocomplete="off" required /></label>
      <button class="btn btn-danger" type="submit">${escapeHtml(t('删除仓库连接', 'Delete repository connection'))}</button>
    </form>
  </section>`
  // #539 review: the memory page existed but nothing linked to it, so it was
  // reachable only by typing the URL. It is a page, not a section of this one,
  // so the entry point is a card rather than a tab that would only scroll.
  const memoryCard = `<section class="card" id="repo-memory">
    <h2>${escapeHtml(t('项目记忆', 'Project memory'))}</h2>
    <p class="muted">${escapeHtml(t('这个仓库的版本化记忆：决策、约定和踩过的坑，按角色可见，每次读到的是确定的版本而不是摘要。', "This repository's versioned memory: decisions, conventions and hard-won lessons, scoped by role, and always read as an exact revision rather than a summary."))}</p>
    <p><a class="link" href="/repos/${escapeHtml(repo.id)}/memory">${escapeHtml(t('打开项目记忆', 'Open project memory'))}</a></p>
  </section>`
  // #543: the gate page is a page, not a section of this one: a plan is
  // proposed through the API and confirmed by a maintainer there.
  const gateCard = `<section class="card" id="repo-gate">
    <h2>${escapeHtml(t('仓库门禁', 'Repository gate'))}</h2>
    <p class="muted">${escapeHtml(t('查看已提出的门禁计划和确认状态。确认只记录决定，不会写入仓库。', 'Read the proposed gate plans and their confirmation state. Confirming records the decision only; it writes nothing to the repository.'))}</p>
    <p><a class="link" href="/repos/${escapeHtml(repo.id)}/gate">${escapeHtml(t('打开仓库门禁', 'Open repository gate'))}</a></p>
  </section>`
  // #538: console overrides sit between the repository file and the built-in
  // behaviour. The page is maintainer-only, so the entry point is too.
  const rulesCard = repo.repo_role !== 'maintainer' ? '' : `<section class="card" id="repo-rules">
    <h2>${escapeHtml(t('仓库规则覆盖', 'Repository rule overrides'))}</h2>
    <p class="muted">${escapeHtml(t('仓库文件优先；没有仓库文件时，可以用控制台覆盖三个规则文件。', 'A repository file wins; when there is none, a console override can supply the three rule files.'))}</p>
    <p><a class="link" href="/repos/${escapeHtml(repo.id)}/rules">${escapeHtml(t('打开规则覆盖', 'Open rule overrides'))}</a></p>
  </section>`
  // #380: the record a job actually ran with, read from the job row rather than
  // recomputed here, so the page shows the attested set instead of today's.
  const skillStateLabel = (state: string): string => {
    const labels: Record<string, [string, string]> = {
      accepted: ['已认证', 'accepted'],
      held: ['待批准', 'held'],
      refused: ['已拒绝', 'refused'],
      revoked: ['已撤销', 'revoked'],
    }
    const entry = labels[state] ?? ['未知', 'unknown']
    return t(entry[0], entry[1])
  }
  const skillJob = jobs.find((job) => job.skill_bundle_json !== null && job.skill_bundle_json !== '')
  const skillRecord = skillJob === undefined ? null : parseSkillBundleRecord(skillJob.skill_bundle_json ?? null)
  const skillsCard = `<section class="card" id="repo-skill-bundles">
    <h2>${escapeHtml(t('技能包', 'Skill bundles'))}</h2>
    <p class="muted">${escapeHtml(t('任务启动前由本实例签名并核对来源白名单；来源被撤销后，已加载它的任务不能自动合并。', 'Signed by this instance before a job starts and checked against the source allowlist; once a source is revoked, a job that loaded it cannot auto-merge.'))}</p>
    ${skillRecord === null
      ? `<p class="muted">${escapeHtml(t('没有已认证的技能包。', 'No attested bundles: the latest job recorded none.'))}</p>`
      : `<p class="fine">${escapeHtml(t('集合哈希', 'Set hash'))}: <code>${escapeHtml(skillRecord.hash.slice(0, 12))}</code> · ${escapeHtml(skillStateLabel(skillRecord.decision))}${skillJob?.skill_state === 'skill-revoked' ? ` · <strong>${escapeHtml(t('技能已撤销', 'skill-revoked'))}</strong>` : ''}</p>
      <ul class="list">${skillRecord.bundles.map((bundle) => `<li><code>${escapeHtml(bundle.name)}</code> · ${escapeHtml(bundle.source)} · <code>${escapeHtml(bundle.contentHash.slice(0, 12))}</code> · ${escapeHtml(skillStateLabel(bundle.state))}</li>`).join('')}</ul>`}
    ${input.skillSources === undefined || input.skillSources.length === 0 || input.canMaintain !== true ? '' : `<h3>${escapeHtml(t('来源白名单', 'Source allowlist'))}</h3>
    <p class="muted">${escapeHtml(t('撤销一个来源会立即阻止它已加载的任务自动合并；允许回去只对之后的任务生效。', 'Revoking a source immediately stops its loaded jobs from auto-merging; allowing it again applies to later jobs.'))}</p>
    <ul class="list">${input.skillSources.map((source) => `<li class="row between"><span><code>${escapeHtml(source.source)}</code> · ${escapeHtml(skillStateLabel(source.state === 'allowed' ? 'accepted' : 'revoked'))}</span><form method="post" action="/repos/${escapeHtml(repo.id)}/skill-source" class="inline">${csrf(viewer)}<input type="hidden" name="source" value="${escapeHtml(source.source)}" /><input type="hidden" name="state" value="${source.state === 'allowed' ? 'revoked' : 'allowed'}" /><button class="btn ${source.state === 'allowed' ? 'btn-danger' : 'btn-ghost'}" type="submit">${escapeHtml(source.state === 'allowed' ? t('撤销这个来源', 'Revoke this source') : t('重新允许', 'Allow again'))}</button></form></li>`).join('')}</ul>`}
  </section>`
  // #234: the page was one long column of sixteen cards, so the things a user
  // acts on sat under configuration. The six sections below are a regroup of
  // cards that already render here - nothing new is computed - and #overview is
  // the section a bare /repos/:id opens. public/repoTabs.js follows the hash,
  // including the inner anchors that existed before the tabs.
  const repoTabs = `<nav class="repo-subnav" id="repo-tabs" aria-label="${escapeHtml(t('仓库分区', 'Repository sections'))}">${([['overview', '概览', 'Overview'], ['delivery', '交付', 'Delivery'], ['work', '工作', 'Work'], ['team', '团队', 'Team'], ['settings', '设置', 'Settings'], ['danger', '危险操作', 'Danger']] as const).map(([id, zh, en]) => `<a class="repo-tab" id="repo-tab-${id}" href="#${id}"${id === 'overview' ? ' aria-current="page"' : ''}>${escapeHtml(t(zh, en))}</a>`).join('')}</nav>`
  const repoSection = (id: string, content: string): string => `<section class="repo-section" id="${id}" data-repo-section="${id}" aria-labelledby="repo-tab-${id}">${content}</section>`
  const jobsCard = `  <section class="card" id="jobs">
    <h2>${escapeHtml(t('任务', 'Jobs'))}</h2>
    ${jobTable(locale, jobs, emptyJobs, { id: 'repo-jobs-table', ranks })}
    ${pager(`/repos/${repo.id}`, 'jobsPage', jobsPage, jobsTotal, 10, t, {}, '#jobs')}
  </section>`
  const usage = input.usage
  const usageLine = usage === undefined ? '' : `<p class="muted" data-usage-line>${escapeHtml(t(
    `已用仓库 ${usage.repos}/${usage.reposCap === 0 ? '∞' : usage.reposCap}，工作区 ${usage.instances}/${usage.instancesCap === 0 ? '∞' : usage.instancesCap}`,
    `Repositories used ${usage.repos}/${usage.reposCap === 0 ? '∞' : usage.reposCap}, workspaces ${usage.instances}/${usage.instancesCap === 0 ? '∞' : usage.instancesCap}`,
  ))}</p>`
  // #471: a settings refusal names the field it refused (`?field=interval`). The
  // detail belongs beside that control and the banner keeps only the summary, so
  // the sentence a reader needs appears once. The key rides the existing redirect
  // and is not read by any other page.
  const settingsField = (field: 'interval' | 'reviewInterval'): FieldError | undefined =>
    input.errorField !== field
      ? undefined
      : { id: `repo-settings-${field}-error`, text: t('请选择列表中提供的间隔。', 'Choose one of the listed intervals.') }
  const intervalFieldError = settingsField('interval')
  const reviewFieldError = settingsField('reviewInterval')
  // A control the settings script disables cannot take focus: `public/app.js`
  // disables the interval select while auto-iterate is off and the review select
  // unless the reviewer is on and permitted. The focus request goes to the first
  // invalid control that is actually reachable, never to a disabled one.
  const intervalFocus = intervalFieldError !== undefined && repo.auto_iterate === 1
  const reviewFocus = reviewFieldError !== undefined && reviewerEnabled && canReview && !intervalFocus
  // #1393: the two documents this page may override. Inheritance is rendered as
  // a state, not by pre-filling the inherited value: an operator who cannot tell
  // "inherited" from "set here" duplicates the policy on every repository, which
  // is the duplication #389 exists to remove.
  const policyUser = input.policy?.userDefault ?? { allowPaths: null, denyPaths: null }
  const repoPolicy = input.policy?.repository ?? { allowPaths: null, denyPaths: null }
  const policyColumns = input.policy?.columns ?? { allowPaths: repo.allow_paths, denyPaths: repo.deny_paths }
  const policyDefaults = input.policy?.defaults ?? { allowPaths: null, denyPaths: null }
  const policyOff = config.policyDocuments !== 'on'
  // #1392: the repository half is decided by the helper the job guard also
  // calls, so this page and the guard cannot disagree (#1428, Security). A
  // repository that has saved no document keeps the operator columns as its
  // repository values; with the documents off the columns come back unchanged.
  const policyRepository = repositoryPolicy(policyOff ? 'off' : 'on', input.policy?.repository, policyColumns)
  const policyState = (own: string | null, fallback: string | null): 'overriding' | 'inherited' | 'default' =>
    own !== null && own.trim() !== '' ? 'overriding' : fallback !== null && fallback.trim() !== '' ? 'inherited' : 'default'
  const policyMark = (state: 'overriding' | 'inherited' | 'default', fallback: string | null): string =>
    state === 'overriding'
      ? t('覆盖用户默认', 'Overrides the user default')
      : state === 'inherited'
        ? t(`继承用户默认（${fallback ?? ''}）`, `Inherited from the user default (${fallback ?? ''})`)
        : t('编译默认（不限制）', 'Compiled default (no restriction)')
  const policyResolved = resolvePolicy({
    mode: policyOff ? 'off' : 'on',
    repository: policyRepository,
    user: policyUser,
    defaults: policyDefaults,
  })
  // #1393 review / #1392: the line that says what is in force has to print what
  // the job guard reads. Since #1392 the guard resolves through
  // `resolvePolicy`, so with the switch on the line prints the resolved pair —
  // the same values `src/jobs/service.ts` hands `checkPathGuard`, less any
  // per-plan narrowing the card cannot know. With the switch off the resolver
  // returns the repository columns and the line keeps printing them.
  const enforced = (value: string): string => (value.trim() === '' ? t('不限制', 'no restriction') : value)
  const enforcedPair = policyOff ? { allowPaths: repo.allow_paths, denyPaths: repo.deny_paths } : policyResolved
  const policyField = (name: 'allowPaths' | 'denyPaths', label: string, own: string | null): string => {
    const state = policyState(own, policyUser[name])
    const column = policyColumns[name]
    // With the documents on and no saved card, the operator column is the
    // repository value the guard reads, so the mark names that fallback instead
    // of calling the field unreservedly "compiled default".
    const mark = !policyOff && input.policy?.repository === undefined && column !== null && column.trim() !== ''
      ? t(`回退到高级设置的列（${column}）`, `Falls back to the operator column (${column})`)
      : policyMark(state, policyUser[name])
    return `<label>${escapeHtml(label)} <input name="${name}" value="${escapeHtml(own ?? '')}" maxlength="2000"${policyOff ? ' disabled' : ''} /></label>
        <p class="fine" data-policy-field="${name}" data-policy-state="${state}">${escapeHtml(mark)}</p>`
  }
  const policyCard = `    <div class="card" id="repo-policy"${policyOff ? ' data-policy-disabled="1"' : ''}>
      <h2>${escapeHtml(t('策略文档', 'Policy documents'))}</h2>
      <p class="muted">${escapeHtml(t('这里只写这个仓库自己的值；留空表示继承你的用户默认，再往下才是编译默认。开启后由解析器合并这些值，任务守卫按合并后的结果执行。', 'Only this repository\'s own values live here; empty inherits your user default, and below that the compiled default applies. Once enabled the resolver merges these values, and the job guard enforces the merged pair.'))}</p>
      <form method="post" action="/repos/${escapeHtml(repo.id)}/policy" class="form">
        ${csrf(viewer)}
        ${policyField('allowPaths', t('允许修改路径（可选）', 'Allowed paths (optional)'), repoPolicy.allowPaths)}
        ${policyField('denyPaths', t('禁止修改路径（可选）', 'Forbidden paths (optional)'), repoPolicy.denyPaths)}
        <p class="fine" data-policy-enforced-line="repo">${escapeHtml(t('任务守卫此刻生效', 'In force for the job guard right now'))} <code data-policy-enforced="allowPaths">${escapeHtml(enforced(enforcedPair.allowPaths ?? ''))}</code> · <code data-policy-enforced="denyPaths">${escapeHtml(enforced(enforcedPair.denyPaths ?? ''))}</code>${escapeHtml(policyOff
          ? t('（取自下面“高级：运维设置”的两个路径字段；策略文档未启用）', ' (from the two path fields under “Advanced: operator settings” below; the policy documents are off)')
          : t('（此仓库解析后的策略；任务自己的计划还能再收窄）', ' (the pair resolved for this repository; a job\'s own plan can narrow it further)'))}</p>
        ${policyOff
          ? `<p class="fine">${escapeHtml(t('策略文档功能未启用（POLICY_DOCUMENTS=off）；管理员开启后才能编辑，本页目前不会写入任何行。', 'Policy documents are off (POLICY_DOCUMENTS=off); an administrator enables them, and this page writes no row meanwhile.'))}</p>`
          : `<p class="fine" data-policy-resolved-line="1">${escapeHtml(t('策略文档解析值（任务守卫按此执行）', 'Policy documents resolve to (the job guard enforces this)'))} <code data-policy-resolved="allowPaths">${escapeHtml(policyResolved.allowPaths ?? t('不限制', 'no restriction'))}</code> · <code data-policy-resolved="denyPaths">${escapeHtml(policyResolved.denyPaths ?? t('不限制', 'no restriction'))}</code></p>
          <div class="row">${input.canMaintain === true
            ? `<button class="btn" type="submit">${escapeHtml(t('保存仓库策略', 'Save repository policy'))}</button>`
            : `<button class="btn" type="submit" disabled data-policy-save-denied="1">${escapeHtml(t('保存仓库策略', 'Save repository policy'))}</button>`}</div>${input.canMaintain === true
            ? ''
            : `<p class="fine" data-policy-save-denied="note">${escapeHtml(t('只有 maintainer 可以保存仓库策略；developer 与 viewer 只读。', 'Only a maintainer can save the repository policy; a developer or viewer reads it.'))}</p>`}`}
      </form>
    </div>`
  const settingsCards = `  <section class="cols">
    <div class="card" id="repo-settings">
      <h2>${escapeHtml(t('迭代目标', 'Iteration goal'))}</h2>
      ${usageLine}
      <form method="post" action="/repos/${escapeHtml(repo.id)}/settings" class="form">
        ${csrf(viewer)}
        ${commandHidden(commands.settings)}
        ${goalTemplateSelect(t, 'goal-settings')}
        <textarea id="goal-settings" name="goal" rows="5" placeholder="${escapeHtml(t('这个仓库每次迭代应该关注什么？', 'What should each iteration focus on for this repository?'))}">${escapeHtml(repo.goal)}</textarea>
        <label>${escapeHtml(t('目标分支', 'Target branch'))}${infoTip(t('PR 合入这个分支，Fledge 仍新建工作分支而不直接 push，留空用默认分支。', 'Pull requests target this branch, Fledge still works on its own branch, and blank means the default.'))} <input name="targetBranch" value="${escapeHtml(targetBranch)}" placeholder="main / develop / release/2.x" autocomplete="off" /></label>
        <label>${escapeHtml(t('你的角色', 'Your role'))}${infoTip(t('角色来自你在这个仓库的 GitHub 权限：admin/maintain 可选 maintainer 或 developer，其他只能是 developer。', 'Your role follows your GitHub permission here: admin/maintain pick maintainer or developer, everyone else developer.'))} <select name="repoRole" required>${repoRole === null ? `<option value="" selected disabled>${escapeHtml(t('请选择…', 'Choose…'))}</option>` : ''}${allowedRoles.map((role) => `<option value="${role}"${repoRole === role ? ' selected' : ''}>${escapeHtml(repoRoleLabel(t, role))}</option>`).join('')}</select></label>
        <div class="row" data-auto-group>
          <label class="check"><input type="checkbox" name="auto" value="1" ${repo.auto_iterate === 1 ? 'checked' : ''} /> ${escapeHtml(t('自动迭代', 'Auto-iterate'))}</label>
          <label class="check"><input type="checkbox" name="enabled" value="1" ${repo.enabled === 1 ? 'checked' : ''} /> ${escapeHtml(t('启用', 'Enabled'))}</label>
          <label>${escapeHtml(t('发现间隔', 'Discovery interval'))}${infoTip(t('没有工作项时按此间隔做一次发现（最少 60 分钟、最多开一个 issue），有工作项时按全局最短间隔推进。', 'With no open work one discovery runs per interval (60 min minimum, one issue at most), otherwise the global cooldown.'))} <select name="interval" id="repo-settings-interval"${fieldErrorAttrs(intervalFieldError, intervalFocus)}>${intervalOptions(t, Math.max(60, repo.interval_minutes), DISCOVERY_INTERVALS)}</select></label>${fieldErrorHtml(intervalFieldError)}
        </div>
        <div class="row" data-review-group>
          <label class="check"><input type="checkbox" name="review" value="1" ${reviewerEnabled ? 'checked' : ''} ${canReview ? '' : 'disabled'} data-role-can-review="${githubCanReview ? '1' : '0'}" /> ${escapeHtml(t('启用 PR 审核', 'Enable PR reviewer'))}</label>
          <label>${escapeHtml(t('审核间隔', 'Review interval'))} <select name="reviewInterval" id="repo-settings-review-interval" ${canReview ? '' : 'disabled'}${fieldErrorAttrs(reviewFieldError, reviewFocus)}>${reviewIntervalOptions(t, repo.review_interval_minutes)}</select></label>${fieldErrorHtml(reviewFieldError)}
        </div>
        <div class="row" data-merge-group>
          <label class="check"><input type="checkbox" name="autoMerge" value="1" ${canMaintain && repo.auto_merge === 1 ? 'checked' : ''} ${canMaintain ? '' : 'disabled'} /> ${escapeHtml(t('允许 maintainer 自动合并 PR', 'Allow maintainer auto-merge'))}${infoTip(t('只有 maintainer 能开启，开启后 Fledge 在检查通过且无 changes requested 时 squash merge。', 'Only a maintainer can enable it, and Fledge then squash-merges once checks pass with no changes requested.'))}</label>
        </div>
        <label class="check"><input type="checkbox" name="planRequired" value="1" ${repo.plan_required === 1 ? 'checked' : ''} /> ${escapeHtml(t('先出计划，批准后执行', 'Plan first; execute only after approval'))}${infoTip(t('开启后“立即运行”先生成计划，maintainer 批准后才写代码。', 'When on, Run now writes a plan and code follows only after a maintainer approves it.'))}</label>
        <details class="advanced-help" data-advanced="repo-settings">
          <summary>${escapeHtml(t('高级：运维设置（路径、阶段门禁、预算、模型）', 'Advanced: operator settings (paths, stage gate, budgets, models)'))}</summary>
        <div class="row">
          <label class="grow">${escapeHtml(policyOff ? t('允许修改路径（当前生效，任务守卫读取）', 'Allowed paths (in force today; the job guard reads these)') : t('允许修改路径（策略文档开启时：仓库未保存文档才回退到这里）', 'Allowed paths (documents on: fallback only while this repository has saved none)'))}${infoTip(t('逗号或换行分隔，批准计划时填入执行 prompt，不是硬性沙箱。', 'Comma or newline separated, filled into the execution prompt at plan approval, and not a hard sandbox.'))} <input name="allowPaths" value="${escapeHtml(repo.allow_paths)}" placeholder="src/, docs/" /></label>
          <label class="grow">${escapeHtml(policyOff ? t('禁止修改路径（当前生效，任务守卫读取）', 'Forbidden paths (in force today; the job guard reads these)') : t('禁止修改路径（策略文档开启时：仓库未保存文档才回退到这里）', 'Forbidden paths (documents on: fallback only while this repository has saved none)'))} <input name="denyPaths" value="${escapeHtml(repo.deny_paths)}" placeholder=".github/, deploy/" /></label>
        </div>
        <p class="fine" data-policy-enforced-line="settings">${escapeHtml(config.policyDocuments !== 'on'
          ? t('任务守卫读的是这两个字段；上面“策略文档”卡片保存的行在策略文档未启用时不参与判断。', 'These two fields are what the job guard reads; with the policy documents off, the rows the card above saves take no part.')
          : t('策略文档已启用：上面卡片保存的仓库文档优先，守卫读的是它和你用户默认合并后的结果；只有该仓库还没保存过文档时，这两个字段才作为仓库值回退。', 'The policy documents are on: the repository document saved in the card above wins, and the guard reads it merged with your user default; these two fields are a fallback only while this repository has saved no document.'))}</p>
        <div class="row">
          <label>${escapeHtml(t('合并方式', 'Merge method'))} <select name="mergeMethod">${['squash', 'merge', 'rebase'].map((method) => `<option value="${method}"${(repo.merge_method || 'squash') === method ? ' selected' : ''}>${method}</option>`).join('')}</select></label>
          <label>${escapeHtml(t('团队阶段门禁', 'Team stage gate'))} <select name="stageMode">${STAGE_MODES.map((mode) => `<option value="${mode}"${(repo.stage_mode || 'off') === mode ? ' selected' : ''}>${escapeHtml(mode === 'enforced' ? t('强制', 'Enforced') : mode === 'shadow' ? t('观察', 'Shadow') : t('关闭', 'Off'))}</option>`).join('')}</select></label>
        </div>
        <p class="fine">${escapeHtml(t('强制模式下，实现任务必须带范围、验收标准、失败/通过测试证据和 Dev/Test 分工，审核任务必须带 Reviewer 和评分；否则任务失败且不会自动合并。观察模式只记录不阻断。', 'In enforced mode an implement job needs scope, acceptance criteria, red/green test evidence and Dev/Test roles; a review job needs a Reviewer and a score. Shadow mode records without blocking.'))}</p>
        <div class="row">
          <label class="check"><input type="checkbox" name="requireProtection" value="1" ${repo.require_protection === 1 ? 'checked' : ''} /> ${escapeHtml(t('自动合并前要求 branch protection', 'Require branch protection before auto-merge'))}${infoTip(t('开启后，自动合并前必须先读到 branch protection。', 'When on, auto-merge needs a readable branch protection rule.'))}</label>
        </div>
        <p class="fine">${escapeHtml(t('自动合并要求 branch protection：Fledge 会检查保护规则、required checks 和 required approvals；读不到保护规则时不会自动合并。', 'Auto-merge requires branch protection: Fledge checks the protection rule, required checks and required approvals; if the rule cannot be read, it will not auto-merge.'))}</p>
        <p class="fine">${escapeHtml(t('分支保护', 'Branch protection'))}: <code>${escapeHtml(repo.protection_state ?? 'unknown')}</code>${repo.protection_checked_at === null ? '' : ` · ${escapeHtml(humanTimeShort(repo.protection_checked_at))}`}</p>
        <div class="row">
          <label>${escapeHtml(t('仓库月度预算（元）', 'Monthly repository budget (CNY)'))} <input name="monthlyBudget" type="number" min="0" max="10000" step="0.01" value="${repo.monthly_budget_cny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('单任务预算（元）', 'Per-job budget (CNY)'))} <input name="jobBudget" type="number" min="0" max="10000" step="0.01" value="${repo.job_budget_cny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出单任务预算时', 'When the per-job budget is exceeded'))}${infoTip(t('在任务的下一个检查点生效：此时已经记录了花费，不需要再调用一次模型。', 'Takes effect at the job\'s next checkpoint, where the spend is already recorded and no extra model call is needed.'))}
            <select name="jobBudgetAction">
              <option value="alert" ${repo.job_budget_action === 'alert' ? 'selected' : ''}>${escapeHtml(t('只提醒（默认）', 'Alert only (default)'))}</option>
              <option value="pause" ${repo.job_budget_action === 'pause' ? 'selected' : ''}>${escapeHtml(t('暂停任务，可从断点恢复', 'Pause the job; it can resume from its checkpoint'))}</option>
              <option value="cancel" ${repo.job_budget_action === 'cancel' ? 'selected' : ''}>${escapeHtml(t('取消任务', 'Cancel the job'))}</option>
            </select>
          </label>
        </div>
        <p class="fine">${escapeHtml(t('本月已用', 'Spent this month'))} ${escapeHtml(quotaMoney(repoSpendCny))}${repo.monthly_budget_cny > 0 ? ` / ${escapeHtml(quotaMoney(repo.monthly_budget_cny))}` : ''}</p>
        <div class="row">
          <label>${escapeHtml(t('仓库预算（元）', 'Repository budget (CNY)'))}${infoTip(t('这个仓库最近 30 天所有任务的成本上限，为空或 0 表示不设上限。', 'A cap on this repository\'s spend over the last 30 days, and empty or 0 means no cap.'))} <input name="repoBudget" type="number" min="0" max="10000" step="0.01" value="${repositoryScope.capCny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出仓库预算时', 'When the repository budget is exceeded'))}
            <select name="repoBudgetAction">${budgetActionOptions(repositoryScope.action)}</select>
          </label>
        </div>
        <div class="row">
          <label>${escapeHtml(t('用户预算（元）', 'User budget (CNY)'))}${infoTip(t('这个仓库的发起人最近 30 天在所有仓库的成本上限，为空或 0 表示不设上限。', 'A cap on what this repository\'s starter spends across all repositories in 30 days, where empty or 0 means no cap.'))} <input name="principalBudget" type="number" min="0" max="10000" step="0.01" value="${principalScope.capCny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出用户预算时', 'When the user budget is exceeded'))}
            <select name="principalBudgetAction">${budgetActionOptions(principalScope.action)}</select>
          </label>
        </div>
        ${budgetScopeRows.length === 0 ? '' : `<div class="table-scroll"><table class="list budget-scopes">
          <caption class="fine">${escapeHtml(t('预算作用域（最近 30 天）', 'Budget scopes (last 30 days)'))}</caption>
          <thead><tr><th>${escapeHtml(t('作用域', 'Scope'))}</th><th>${escapeHtml(t('预算', 'Cap'))}</th><th>${escapeHtml(t('30 天已用', 'Spent (30 days)'))}</th></tr></thead>
          <tbody>${budgetScopeRows.map((row) => `<tr><td>${escapeHtml(row.kind === 'repository' ? t('仓库', 'Repository') : t('用户', 'User'))} ${escapeHtml(row.label)}</td><td>${row.capCny > 0 ? escapeHtml(quotaMoney(row.capCny)) : escapeHtml(t('未设置', 'no cap'))}</td><td>${escapeHtml(quotaMoney(row.spentCny))}</td></tr>`).join('')}</tbody>
        </table></div>`}
        ${budgetScopeRows.filter((row) => row.unknownCount > 0).map((row) => `<p class="fine">${escapeHtml(`${row.label}: ${t(`有 ${row.unknownCount} 次调用无法计价，因此这里的已用金额是下界。`, `${row.unknownCount} calls could not be priced, so this spend is a lower bound.`)}`)}</p>`).join('')}
        <div class="row">
          <label class="grow">${escapeHtml(t('可用模型', 'Available models'))}${infoTip(t('提供方和模型在 Settings 里管理，这里只选这个仓库允许使用的模型。', 'Providers and models live in Settings, and here you only choose the ones this repository may use.'))}
            ${models.length === 0
              ? `<span class="muted">${escapeHtml(t('还没有模型。先到 Settings 添加提供方和模型。', 'No models yet. Add a provider and models in Settings.'))}</span>`
              : `<span class="list">${[...new Set(models.map((model) => model.provider_label))].map((provider) => `<div class="mb-6"><strong>${escapeHtml(provider)}</strong><br />${models.filter((model) => model.provider_label === provider).map((model) => `<label class="check"${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}><input type="checkbox" name="modelIds" value="${escapeHtml(model.id)}" ${repoModelIds.has(model.id) ? 'checked' : ''} /> ${escapeHtml(model.label)}${retiredMark(model, t)} <small class="muted">${escapeHtml(model.model)}</small></label>`).join('')}</div>`).join('')}</span>`}
          </label>
        </div>
        <div class="row">
          <label class="grow">${escapeHtml(t('允许的提供方（可选）', 'Allowed providers (optional)'))}${infoTip(t('只允许这个仓库使用勾选的提供方，不勾表示不限制，提供方在 Settings 里添加。', 'Restrict this repository to the checked providers, none checked means no allowlist, and providers are added in Settings.'))}
            ${providers.length === 0
              ? `<span class="muted">${escapeHtml(t('还没有提供方。先到 Settings 添加。', 'No providers yet. Add one in Settings.'))}</span>`
              : `<span class="list">${providers.map((provider) => `<label class="check"><input type="checkbox" name="allowedProviderIds" value="${escapeHtml(provider.id)}" ${provider.allowed === 1 ? (providerPolicy.has(provider.id) ? 'checked' : '') : 'disabled'} /> ${escapeHtml(provider.label)} <small class="muted">${escapeHtml(provider.region === '' ? t('未标注区域', 'no region') : provider.region)}${provider.allowed === 1 ? '' : ` · ${escapeHtml(t('已停用', 'disabled'))}`}</small>${provider.data_policy_url === '' ? '' : ` · <a class="link" href="${escapeHtml(provider.data_policy_url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(t('数据政策', 'Data policy'))}</a>`}</label>`).join('')}</span>`}
          </label>
          <label>${escapeHtml(t('区域约束（可选）', 'Region constraint (optional)'))} <input name="providerRegion" value="${escapeHtml(repo.required_region ?? '')}" maxlength="80" placeholder="eu" /></label>
        </div>
        <p class="fine">${escapeHtml(t('区域约束比较提供方标注的区域（不区分大小写）；留空表示不限区域。这个策略只作用于当前仓库。', 'The region constraint compares the provider region label case-insensitively; empty allows any region. This policy applies to this repository only.'))}</p>
        <label>${escapeHtml(t('默认模型', 'Default model'))} <select name="defaultModelId"><option value="">${escapeHtml(t('平台默认', 'Platform default'))}</option>${models.map((model) => `<option value="${escapeHtml(model.id)}"${repoDefaultModelId === model.id ? ' selected' : ''}${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}>${escapeHtml(model.provider_label)} · ${escapeHtml(model.label)}${retiredMark(model, t)}${repoModelIds.has(model.id) ? '' : ' *'}</option>`).join('')}</select></label>
        ${models.length === 0 ? '' : `<div class="row bot-models">${([['chief', 'Chief'], ['lead', 'Lead'], ['product', 'Product'], ['test', 'Test'], ['security', 'Security'], ['reviewer', 'Reviewer'], ['dev1', 'Dev-1'], ['dev2', 'Dev-2']] as const).map(([role, label]) => `<label>${escapeHtml(label)} <select name="botModel_${role}"><option value="">${escapeHtml(t('跟随默认', 'Follow default'))}</option>${models.filter((model) => repoModelIds.has(model.id)).map((model) => `<option value="${escapeHtml(model.id)}"${botModelMap.get(role) === model.id ? ' selected' : ''}${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}>${escapeHtml(model.provider_label)} · ${escapeHtml(model.label)}${retiredMark(model, t)}</option>`).join('')}</select></label>`).join('')}</div>
        <p class="fine">${escapeHtml(t('每个 bot 可以单独选择模型；不选则跟随默认。保存选择后，空闲时点击“应用模型并重启工作区”才会生效，Fledge 会通过 DSH 把模型分配给对应 bot。', 'Each bot can choose a model; empty follows the default. After saving, use "Apply models and restart workspace" while idle; Fledge assigns the model through DSH.'))}</p>`}
        </details>
        ${roleMissing ? `<p class="fine">${escapeHtml(t('先选择你的角色，审核和自动合并才会生效。', 'Choose your role before review or auto-merge can take effect.'))}</p>` : !githubCanReview ? `<p class="fine">${escapeHtml(t('你在这个上游没有 admin/maintain 权限，审核角色不可用。', 'You do not have admin/maintain permission on this upstream, so the reviewer role is unavailable.'))}</p>` : !canMaintain ? `<p class="fine">${escapeHtml(t('developer 不能启用 PR 审核或自动合并；切换为 maintainer 后才可用。', 'A developer cannot enable PR review or auto-merge; switch to maintainer first.'))}</p>` : ''}
        ${advanced ? `<details class="fine advanced-help"><summary>${escapeHtml(t('团队与调度规则', 'Team and scheduling rules'))}</summary>
          <p>${escapeHtml(t('保存目标后，团队 playbook 会按新目标更新：总控 → 负责人 → 产品/测试/安全/审核/开发。审核角色只有勾选“启用 PR 审核”后才会参与。', 'Saving the goal updates the team playbook: Chief -> Lead -> Product/Test/Security/Reviewer/Dev. The Reviewer takes part only when "Enable PR reviewer" is checked.'))}</p>
          <p>${escapeHtml(t('间隔是最小运行间隔；上一轮未结束时本轮会跳过。手动运行会重置迭代倒计时，审核任务不会。平台全局同时最多 2 个任务。', 'The interval is a minimum gap; a run is skipped while the previous one is active. A manual run resets the countdown; a review does not. The platform runs at most two jobs at a time.'))}</p>
        </details>` : ''}
        ${playbookText === '' ? '' : `<p class="fine" id="repo-playbook-text">${escapeHtml(t('团队 playbook 文本哈希', 'Team playbook text hash'))} <code>${escapeHtml(playbookText)}</code> <span class="muted">${escapeHtml(t('协议或角色文本一改，下一次渲染就会变；版本号看不出这个差别。', 'An edit to the protocol or a role text moves it on the next render, which a version number cannot show.'))}</span></p>`}
        <button class="btn" type="submit">${escapeHtml(t('保存', 'Save'))}</button>
      </form>
      ${repo.models_dirty === 1 ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/models/apply" class="mt-12">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('应用模型并重启工作区', 'Apply models and restart workspace'))}</button><p class="fine">${escapeHtml(t('有运行中的任务时会拒绝重启。', 'Restart is refused while a job is running.'))}</p></form>` : ''}
    </div>
    <div class="card" id="connection">
      <h2>${escapeHtml(t('连接', 'Connection'))}</h2>
      <p class="muted">${escapeHtml(t('GitHub token 已加密保存；页面不会显示明文。如果仓库或 token 变了，删除后重新添加。', 'The GitHub token is encrypted and never rendered in plain text. If the repository or token changes, delete and add it again.'))}</p>
      <p class="fine">${escapeHtml(t('审核最近运行', 'Last review'))} ${escapeHtml(repo.last_review_at === null ? t('尚未运行', 'Not run yet') : humanTimeShort(repo.last_review_at))}${reviewStatus}</p>
      <div class="row mb-12">
        <form method="post" action="/repos/${escapeHtml(repo.id)}/refresh">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('重新检测上游 / fork', 'Refresh upstream / fork'))}</button></form>
      </div>
      <p class="fine">${escapeHtml(t('平台只通过 GitHub API 读取元数据、创建 fork 和分支/PR；不会 clone 到公共磁盘。', 'The platform only uses the GitHub API to read metadata, create forks and open branches/PRs; it never clones to public disk.'))}</p>
    </div>
    ${policyCard}
  </section>`
  const releases = input.releases ?? []
  const releaseCard = `<section class="card" id="release">
    <div class="eyebrow">${escapeHtml(t('发布', 'Release'))}</div>
    <h2>${escapeHtml(t('给这个仓库打版本标签', 'Tag a release'))}</h2>
    <p class="muted">${escapeHtml(t('版本由你输入，Fledge 只做校验：没有新提交、版本不高于上一个标签、标签已存在、缺门禁或不是标签触发的 release.yml，都会拒绝。标签只会新建，永不移动或删除。', 'You enter the version; Fledge only checks it: nothing new to release, not higher than the previous tag, an existing tag, a missing gate or a release.yml not triggered by tags are all refused. A tag is only created — never moved or deleted.'))}</p>
    <p class="muted"><a class="link" href="/repos/${escapeHtml(repo.id)}/release-readiness">${escapeHtml(t('先看发布就绪状态（只读）', 'Check release readiness first (read-only)'))}</a> · ${escapeHtml(t('上一个标签、自那以来的提交与合并 PR、待发布片段，以及不能发布的原因。', 'The previous tag, the commits and merged pull requests since it, the pending fragments, and the reason a release would not go ahead.'))}</p>
    ${input.releaseRefused === undefined ? '' : `<p class="banner bad" id="release-refused">${escapeHtml(t('没有打标签', 'No tag was created'))} / ${escapeHtml(t('No tag was created', '没有打标签'))}: ${escapeHtml(input.releaseRefused)}</p>`}
    ${input.releaseRetagged !== undefined
      ? `<p class="banner ok" id="release-retagged">${escapeHtml(t('标签已存在，记录已更新', 'Tag already existed; the recorded row was updated'))} / ${escapeHtml(t('Tag already existed; the recorded row was updated', '标签已存在，记录已更新'))}: <code>${escapeHtml(input.releaseTagged ?? '')}</code> · ${escapeHtml(t('没有新建或移动标签。', 'Nothing was moved or deleted.'))}</p>`
      : input.releaseTagged === undefined ? '' : `<p class="banner ok" id="release-tagged">${escapeHtml(t('已创建标签', 'Created tag'))} / ${escapeHtml(t('Created tag', '已创建标签'))}: <code>${escapeHtml(input.releaseTagged)}</code> · ${escapeHtml(t('仓库自己的 release.yml 负责发布。', "The repository's own release.yml does the release."))}</p>`}
    ${input.releaseChecked === undefined ? '' : `<p class="banner ok" id="release-checked">${escapeHtml(t('已检查工作流', 'Workflow checked'))} / ${escapeHtml(t('Workflow checked', '已检查工作流'))}: ${escapeHtml(input.releaseChecked)}</p>`}
    <form method="post" action="/repos/${escapeHtml(repo.id)}/release" class="form">
      ${csrf(viewer)}
      <label for="release-version-${escapeHtml(repo.id)}">${escapeHtml(t('版本（SemVer）', 'Version (SemVer)'))}
        <input id="release-version-${escapeHtml(repo.id)}" name="version" type="text" autocomplete="off" placeholder="v1.2.3" required />
      </label>
      <label for="release-sha-${escapeHtml(repo.id)}">${escapeHtml(t('确认完整提交 SHA', 'Confirm the full commit SHA'))}
        <input id="release-sha-${escapeHtml(repo.id)}" name="sha" type="text" autocomplete="off" spellcheck="false" pattern="[0-9a-fA-F]{40}" placeholder="40-character SHA" required />
      </label>
      <label class="row"><input type="checkbox" name="confirm" value="1" required /> ${escapeHtml(t('我确认版本和提交，标签创建后不会移动', 'I confirm the version and commit; the tag will not be moved'))}</label>
      <div class="row"><button class="btn" type="submit">${escapeHtml(t('校验并打标签', 'Preflight and tag'))}</button></div>
    </form>
    ${releases.length === 0 ? `<p class="fine">${escapeHtml(t('还没有由 Fledge 创建的版本标签。', 'No release tag created by Fledge yet.'))}</p>` : `<ul class="list">${releases.map((release) => {
      const draft = release.draft_url === null || !/^https?:\/\//.test(release.draft_url)
        ? ''
        : ` · <a class="link" href="${escapeHtml(release.draft_url)}" target="_blank" rel="noreferrer">${escapeHtml(release.status === 'draft_published' ? t('已发布的 Release', 'published Release') : t('草稿 Release', 'draft Release'))}</a>`
      const external = release.external_release_id === null ? '' : ` · ${escapeHtml(t('外部 Release', 'external Release'))}`
      const run = release.run_id === null
        ? ''
        : ` · run ${escapeHtml(release.run_id)}${release.conclusion === null ? '' : ` / ${escapeHtml(release.conclusion)}`}`
      // #546 slice 3: the exact sources the draft body was built from. The page
      // keeps them so a maintainer can check the release against what merged,
      // with the same links the body carries, without opening GitHub.
      const sources = readReleaseNotesSources(release.notes_source_json)
      // #546 slice 5: which path produced the body, and the pinned commit the
      // skill was read at. The row's own target_sha is the pin, so the line can
      // always name it instead of pointing at a branch that has moved since.
      const provenance = readReleaseNotesProvenance(release.notes_source_json)
      const organised = provenance === null
        ? ''
        : provenance.kind === 'skill'
          ? ` <span class="fine" data-release-notes-skill>${escapeHtml(t(`发布说明由 ${provenance.skillPath ?? '.agents/skills/release-notes/SKILL.md'} 在 ${(provenance.commit ?? release.target_sha).slice(0, 12)} 组织`, `notes organised by ${provenance.skillPath ?? '.agents/skills/release-notes/SKILL.md'} at ${(provenance.commit ?? release.target_sha).slice(0, 12)}`))}</span>`
          : ` <span class="fine" data-release-notes-builtin>${escapeHtml(t('发布说明使用内置来源列表', 'notes built from the built-in source list'))}${provenance.reason === undefined || provenance.reason === 'no_skill' ? '' : ` (${escapeHtml(provenance.reason)})`}${provenance.detail === undefined ? '' : ` · ${escapeHtml(provenance.detail)}`}</span>`
      const sourceList = sources.length === 0
        ? ''
        : ` <details class="advanced-help"><summary>${escapeHtml(t(`发布说明来源 ${sources.length} 项`, `${sources.length} note source${sources.length === 1 ? '' : 's'}`))}</summary><ul class="list">${sources.map((source) => `<li><code>${escapeHtml(source.ref)}</code> <a class="link" href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.title)}</a></li>`).join('')}</ul></details>`
      // #546 slice 4: the redacted excerpt and the exact log lines it came from.
      // The link is the job page the excerpt was read from, so a maintainer can
      // open the same window in GitHub instead of trusting the copy.
      const analysis = readReleaseAnalysis(release.analysis_json)
      const analysisBlock = analysis === null
        ? ''
        : ` <details class="advanced-help" data-release-analysis><summary>${escapeHtml(t(`失败运行分析 · run ${analysis.runId}`, `Failed run analysis · run ${analysis.runId}`))}${analysis.tokenRevoked ? '' : ` · ${escapeHtml(t('只读令牌未能撤销，已记录', 'the read-only token could not be revoked, recorded'))}`}</summary>${analysis.jobs.map((job) => `<div><p class="fine"><a class="link" href="${escapeHtml(job.url)}" target="_blank" rel="noreferrer">${escapeHtml(job.name)}</a> · ${escapeHtml(job.conclusion ?? 'failed')} · ${escapeHtml(t(`日志第 ${job.lineStart}–${job.lineEnd} 行，共 ${job.totalLines} 行`, `log lines ${job.lineStart}–${job.lineEnd} of ${job.totalLines}`))}</p><pre>${escapeHtml(job.excerpt)}</pre></div>`).join('')}</details>`
      const analyze = release.status !== 'run_failed' || release.run_id === null
        ? ''
        : ` <form method="post" action="/repos/${escapeHtml(repo.id)}/releases/${escapeHtml(release.id)}/analyze" class="inline">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('分析失败运行（只读）', 'Analyse failed run (read-only)'))}</button></form>`
      return `<li><code>${escapeHtml(release.tag_name)}</code> <span class="fine">${escapeHtml(release.target_sha.slice(0, 12))} · ${escapeHtml(release.status)}${run}${external}${draft}${organised}</span>${sourceList}${analysisBlock} <form method="post" action="/repos/${escapeHtml(repo.id)}/releases/${escapeHtml(release.id)}/check" class="inline">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('检查工作流', 'Check run'))}</button></form>${analyze}</li>`
    }).join('')}</ul>`}
  </section>`
  // #1255: the page that offers Run now carries the verdict that refuses it,
  // above the tabs so it is visible without expanding anything.
  const clockBanner = clockFailBanner(input.clock, t)
  const body = `<div class="repo-page">${clockBanner}${repoHeader}${repoTabs}${repoSection('overview', `${triageCard}${inboxSection(locale, viewer, questions, `/repos/${repo.id}`)}${chiefCard}${memoryCard}${gateCard}${rulesCard}${skillsCard}${securityFindingsCard(t, viewer, repo, securityFindings)}`)}${repoSection('delivery', `${releaseCard}${workflowFailuresCard}${postmortemCard}${reviewTrendCard}${deliveryOutcomesCard}${deliveryCard}${jobsCard}`)}${repoSection('work', `${workCard}`)}${repoSection('team', `${roleCard}${instanceCard}`)}${repoSection('settings', settingsCards)}${repoSection('danger', dangerCard)}</div>`
  return layout({ title: `${upstreamOwner}/${upstreamName}`, viewer, body: `${body}${advanced ? '' : `<script src="${assetUrl('/assets/chief.js')}" defer></script>`}<script src="${assetUrl('/assets/repoTabs.js')}" defer></script>`, config, locale, path: `/repos/${repo.id}`, active: 'dashboard', notice, error, notifications: pageMessages })
}

function workItemStageLabel(t: Translate, state: string): string {
  const map: Record<string, [string, string]> = {
    proposed: ['范围', 'Scope'],
    triaged: ['范围', 'Scope'],
    assigned: ['范围', 'Scope'],
    in_progress: ['实现', 'Implement'],
    pr_ready: ['验证', 'Verify'],
    in_review: ['审核', 'Review'],
    changes_requested: ['修改', 'Fix'],
    approved: ['合并', 'Merge'],
    merged: ['完成', 'Done'],
    closed: ['关闭', 'Closed'],
  }
  const entry = map[state] ?? ['—', '—']
  return t(entry[0], entry[1])
}

function teamRoleLabel(t: Translate, role: string): string {
  const labels: Record<string, [string, string]> = {
    chief: ['总控', 'Chief'],
    lead: ['负责人', 'Lead'],
    product: ['产品', 'Product'],
    test: ['测试', 'Test'],
    security: ['安全', 'Security'],
    reviewer: ['审核', 'Reviewer'],
    dev1: ['开发 1', 'Dev-1'],
    dev2: ['开发 2', 'Dev-2'],
  }
  const value = labels[role]
  return value === undefined ? role : t(value[0], value[1])
}

function activityLabel(t: Translate, activity: string): string {
  if (activity === 'thinking') return t('思考中', 'Thinking')
  if (activity === 'working') return t('工作中', 'Working')
  if (activity === 'idle') return t('空闲', 'Idle')
  if (activity === 'unknown') return t('未知', 'Unknown')
  return activity
}

function teamSession(team: ReturnType<typeof parseTeam>, role: string): string {
  if (team === null) return ''
  if (role === 'chief') return team.chief
  if (role === 'lead') return team.lead
  if (role === 'product') return team.product
  if (role === 'test') return team.test
  if (role === 'security') return team.security
  if (role === 'reviewer') return team.reviewer ?? ''
  if (role === 'dev1') return team.dev1
  if (role === 'dev2') return team.dev2
  return ''
}

function teamTimeline(t: Translate, timeline: Array<{ role: string; label: string; at: number; calls: number; kind: string; activity: string; tool: string; step: string }> | undefined): string {
  if (timeline === undefined || timeline.length === 0) return `<p class="muted">${escapeHtml(t('还没有活动记录。', 'No activity yet.'))}</p>`
  return `<div class="list">${timeline.map((entry) => {
    const what = entry.kind === 'active'
      ? `${activityLabel(t, entry.activity)}${entry.tool === '' ? '' : ` · ${entry.tool}${entry.step === '' ? '' : ` · ${entry.step}`}`}`
      : t('刚结束', 'ended')
    return `<div class="list-row"><div class="list-main"><strong>${escapeHtml(teamRoleLabel(t, entry.role))}</strong><small>${escapeHtml(what)} · ${entry.calls} ${escapeHtml(t('次调用', 'calls'))} · ${escapeHtml(humanTimeShort(new Date(entry.at).toISOString()))}</small></div></div>`
  }).join('')}</div>`
}

export function teamPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repo: RepoRow
  instance?: RepoInstanceRow
  state?: TeamLiveState
  stateError?: string
  jobs: JobRow[]
  jobsPage?: number
  jobsTotal?: number
  queued?: JobRow[]
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repo, instance, state, stateError, jobs, notice, error } = input
  const jobsPage = input.jobsPage ?? 1
  const jobsTotal = input.jobsTotal ?? jobs.length
  const ranks = input.queued === undefined ? undefined : queueRanks(input.queued)
  const t = translator(locale)
  const team = instance === undefined ? null : parseTeam(instance.team_json)
  const ready = instance?.status === 'ready' && team !== null
  const roleKeys = ['chief', 'lead', 'product', 'test', 'security', 'reviewer', 'dev1', 'dev2']
  const roles = roleKeys.map((role) => {
    const live = state?.bots.find((bot) => bot.role === role)
    return {
      role,
      label: teamRoleLabel(t, role),
      sessionId: live?.sessionId ?? teamSession(team, role),
      activity: live?.activity ?? 'unknown',
      calls: live?.calls ?? 0,
      tool: live?.tool ?? '',
      step: live?.step ?? '',
      since: live?.since ?? null,
      disabled: live?.disabled ?? (role === 'reviewer' && repo.reviewer_enabled !== 1),
    }
  })
  const roleCards = roles
    .map(
      (role) => `<div class="team-role${role.activity === 'thinking' || role.activity === 'working' ? ' is-thinking' : ''}${role.disabled ? ' is-disabled' : ''}" data-role="${escapeHtml(role.role)}">
        <b>${escapeHtml(role.label)}</b>
        <span class="team-activity">${escapeHtml(role.disabled ? t('未启用', 'Disabled') : activityLabel(t, role.activity))}</span>
        <small class="team-tool" data-team-tool>${escapeHtml(role.disabled ? '' : `${role.tool}${role.step === '' ? '' : ` · ${role.step}`}`)}</small>
        <small class="team-elapsed" data-team-since="${role.since === null ? '' : role.since}"></small>
        <small class="team-calls">${!role.disabled && role.calls > 0 ? `${role.calls} ${escapeHtml(t('次调用', 'calls'))}` : ''}</small>
      </div>`,
    )
    .join('')
  const sessionDetails = roles.some((role) => role.sessionId !== '')
    ? `<details class="fine session-details"><summary>${escapeHtml(t('查看 session ID', 'View session IDs'))}</summary><div class="session-list">${roles.filter((role) => role.sessionId !== '').map((role) => `<code>${escapeHtml(role.label)}: ${escapeHtml(role.sessionId)}</code>`).join('')}</div></details>`
    : ''
  const questions = state?.questions ?? []
  const questionHtml = questions.length === 0
    ? `<p class="muted">${escapeHtml(t('没有待回答的问题。', 'No open questions.'))}</p>`
    : `<div class="list">${questions.map((question) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(question.question || t('团队提问', 'Team question'))}</strong>${question.options.length === 0 ? '' : `<small>${question.options.map((option) => escapeHtml(option)).join(' · ')}</small>`}</div></div>`).join('')}</div>`
  const stateErrorHtml = stateError === undefined ? '' : renderState({ kind: 'error', title: t('读取团队状态失败。', 'Could not read the team state.'), body: stateError, action: { href: `/repos/${escapeHtml(repo.id)}/team`, label: t('重试', 'Try again') } })
  const instanceActions = config.flybot.instanceImage === ''
    ? ''
    : instance === undefined || instance.status === 'failed' || instance.status === 'stopped'
      ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance">${csrf(viewer)}<button class="btn" type="submit">${escapeHtml(t('启动 FlyBot', 'Start FlyBot'))}</button></form>`
      : instance.status === 'ready'
        ? ''
        : `<form method="post" action="/repos/${escapeHtml(repo.id)}/instance" data-confirm="${escapeHtml(t('重新初始化 FlyBot 会重建实例，正在运行的工作可能中断。继续？', 'Reinitializing FlyBot rebuilds the instance and may interrupt running work. Continue?'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('重新初始化 FlyBot', 'Reinitialize FlyBot'))}</button></form>`
  const guidanceForm = ready
    ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/team/guidance" class="form">
        ${csrf(viewer)}
        <label>${escapeHtml(t('发送给', 'Send to'))}
          <select name="target">
            ${roles.filter((role) => !role.disabled).map((role) => `<option value="${escapeHtml(role.role)}"${role.role === 'lead' ? ' selected' : ''}>${escapeHtml(role.label)}</option>`).join('')}
          </select>
        </label>
        <label>${escapeHtml(t('新的指导意见', 'New guidance'))}<textarea name="text" rows="4" required placeholder="${escapeHtml(t('例如：先不要改代码，汇报当前实现和风险。', 'For example: do not change code yet; report the current implementation and risks.'))}"></textarea></label>
        <button class="btn" type="submit">${escapeHtml(t('发送给团队', 'Send to team'))}</button>
      </form>`
    : `<p class="muted">${escapeHtml(t('实例就绪后可以给团队发送指导意见。', 'Guidance can be sent after the instance is ready.'))}</p>`
  const body = `<section class="card">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('团队', 'Team'))}</div>
        <h1>${escapeHtml(repo.owner)}/${escapeHtml(repo.name)}</h1>
        <p class="muted">${instance === undefined ? escapeHtml(t('未创建实例', 'No instance')) : `${badge(t, instance.status)} <span class="muted">${escapeHtml(instance.container)}</span>`} · <a href="/repos/${escapeHtml(repo.id)}">${escapeHtml(t('返回仓库', 'Back to repository'))}</a></p>
      </div>
      <div class="row">
        ${instanceActions}
        ${ready ? `<button class="btn btn-ghost" type="button" data-team-stop>${escapeHtml(t('请求暂停', 'Request stop'))}</button>` : ''}
        <button class="btn btn-ghost" type="button" data-reload>${escapeHtml(t('刷新', 'Refresh'))}</button>
      </div>
    </div>
  </section>
  ${stateErrorHtml}
  <p class="fine" data-team-control role="status" aria-live="polite"></p>
  <div class="banner bad" data-team-stale role="alert" hidden></div>
  <section class="card" id="team-live" data-team-api="${ready ? `/api/repos/${escapeHtml(repo.id)}/team` : ''}" data-team-events="${ready ? `/api/repos/${escapeHtml(repo.id)}/team/events` : ''}" data-team-answer="/api/repos/${escapeHtml(repo.id)}/team/answer" data-team-stop-url="/api/repos/${escapeHtml(repo.id)}/team/stop" data-team-csrf="${escapeHtml(viewer.csrfToken)}" data-team-locale="${escapeHtml(locale)}">
    <div class="row between"><h2>${escapeHtml(t('团队状态', 'Team status'))}</h2><span class="fine">${escapeHtml(t('实时更新', 'Live'))} · <span data-team-updated>—</span></span></div>
    <div class="team-grid">${roleCards}</div>
    ${sessionDetails}
  </section>
  <section class="card">
    <h2>${escapeHtml(t('最近活动', 'Recent activity'))}</h2>
    <div data-team-timeline>${teamTimeline(t, state?.timeline)}</div>
  </section>
  <section class="cols">
    <div class="card"><h2>${escapeHtml(t('待回答的问题', 'Open questions'))}</h2><div id="team-questions">${questionHtml}</div></div>
    <div class="card"><h2>${escapeHtml(t('发送指导意见', 'Send guidance'))}</h2>${guidanceForm}</div>
  </section>
  <section class="card" id="jobs">
    <h2>${escapeHtml(t('最近任务', 'Recent jobs'))}</h2>
    ${jobTable(locale, jobs, { body: t('去这个仓库的页面运行第一个任务；每次运行最多开一个 PR。', 'Run the first job from this repository page; each run opens at most one pull request.'), action: { href: `/repos/${escapeHtml(repo.id)}`, label: t('去仓库运行', 'Run from the repository') } }, { id: 'team-jobs-table', ranks })}
    ${pager(`/repos/${repo.id}`, 'jobsPage', jobsPage, jobsTotal, 10, t, {}, '#jobs')}
  </section>
  <script src="${assetUrl('/assets/team.js')}" defer></script>`
  return layout({ title: t('团队工作台', 'Team console'), viewer, body, config, locale, path: `/repos/${repo.id}/team`, active: 'dashboard', notice, error })
}

function feedbackStatusLabel(t: Translate, status: string): string {
  const labels: Record<string, [string, string]> = {
    new: ['已收到', 'Received'],
    user_error: ['使用问题', 'User error'],
    duplicate: ['重复', 'Duplicate'],
    needs_info: ['需要补充信息', 'Needs info'],
    confirmed: ['已确认', 'Confirmed'],
    issue_opened: ['已建 issue', 'Issue opened'],
    pr_opened: ['修复中', 'Fix in review'],
    fixed: ['已修复', 'Fixed'],
    released: ['已上线', 'Released'],
    wontfix: ['不修复', 'Won\'t fix'],
  }
  const label = labels[status]
  return label === undefined ? status : t(label[0], label[1])
}

export function settingsPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  tokens: ApiTokenRow[]
  sessions: SessionRow[]
  currentSessionHash: string
  providers: Array<ModelProviderRow & { models: ProviderModelRow[] }>
  feedback?: FeedbackTriageRow[]
  discoveredProvider?: string
  discovered?: string[]
  policy?: { userDefault: PolicyFieldValues }
  newToken?: string
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, tokens, sessions, currentSessionHash, providers, feedback = [], discoveredProvider, discovered = [], newToken, notice, error } = input
  const t = translator(locale)
  const user = viewer.user
  const quota = quotaView(user, config)
  const canPrivate = config.allowPrivateModelUrls || viewer.user.allow_private_models === 1 || viewer.user.role === 'superadmin'
  const customEmail = (user.notify_email ?? '').trim()
  const resolvedEmail = customEmail !== '' ? customEmail : (user.email ?? '')
  const maskedEmail = resolvedEmail === '' ? '' : maskEmail(resolvedEmail)
  const hasEmail = resolvedEmail !== ''
  // #1393: the user half of the policy surface. The marker is the deliverable —
  // an empty box alone cannot say whether nothing is set or a compiled default
  // is already in force, and an operator who cannot tell duplicates the value.
  const policyOff = config.policyDocuments !== 'on'
  const userPolicy = input.policy?.userDefault ?? { allowPaths: null, denyPaths: null }
  const userPolicyMark = (value: string | null): string =>
    value !== null && value.trim() !== ''
      ? t('已设置：没有单独设置的仓库继承这个值', 'Set: repositories without their own value inherit this')
      : t('未设置：使用编译默认（不限制）', 'Unset: the compiled default applies (no restriction)')
  const userPolicyField = (name: 'allowPaths' | 'denyPaths', label: string): string => {
    const own = userPolicy[name]
    const state = own !== null && own.trim() !== '' ? 'set' : 'unset'
    return `<label>${escapeHtml(label)} <input name="${name}" value="${escapeHtml(own ?? '')}" maxlength="2000"${policyOff ? ' disabled' : ''} /></label>
      <p class="fine" data-policy-field="${name}" data-policy-state="${state}">${escapeHtml(userPolicyMark(own))}</p>`
  }
  const userPolicySection = `  <section class="sub" id="user-policy"${policyOff ? ' data-policy-disabled="1"' : ''}>
    <h2>${escapeHtml(t('默认策略文档', 'Default policy documents'))}</h2>
    <p class="muted">${escapeHtml(t('这是你的默认值；仓库没有自己的值时继承它，再往下才是编译默认。任务守卫要等 #1392 合并后才会读取这些值。', 'These are your defaults; a repository without its own value inherits them, and below that the compiled default applies. The job guard reads these values only after #1392 merges.'))}</p>
    <form method="post" action="/settings/policy" class="form">
      ${csrf(viewer)}
      ${userPolicyField('allowPaths', t('允许修改路径（可选）', 'Allowed paths (optional)'))}
      ${userPolicyField('denyPaths', t('禁止修改路径（可选）', 'Forbidden paths (optional)'))}
      ${policyOff
        ? `<p class="fine">${escapeHtml(t('策略文档功能未启用（POLICY_DOCUMENTS=off）；管理员开启后才能编辑，本页目前不会写入任何行。', 'Policy documents are off (POLICY_DOCUMENTS=off); an administrator enables them, and this page writes no row meanwhile.'))}</p>`
        : `<div class="row"><button class="btn" type="submit">${escapeHtml(t('保存默认策略', 'Save default policy'))}</button></div>`}
    </form>
  </section>`
  const tokenRows = tokens.length === 0
    ? stateCell(6, { kind: 'empty', title: t('还没有 API token。', 'No API tokens yet.'), body: t('外部控制室读取指标需要一枚 token；在同一页下面创建一个。', 'An external control room needs one token to read metrics; create one lower on this page.'), action: { href: '#tokens', label: t('创建 token', 'Create a token') } })
    : tokens
        .map((token) => {
          // #355: the expiry is visible as a date, and an expired row says so
          // instead of looking live; the scope is shown because it decides what
          // the token may reach.
          const expired = token.expires_at !== null && Date.parse(token.expires_at) <= Date.now()
          const expires = token.expires_at === null
            ? t('永不过期', 'Never')
            : `${token.expires_at.slice(0, 10)}${expired ? ` · ${t('已过期', 'expired')}` : ''}`
          return `<tr><td><code>${escapeHtml(token.prefix)}…</code></td><td>${escapeHtml(token.name)}</td><td><code>${escapeHtml(token.scope)}</code></td><td>${escapeHtml(expires)}</td><td>${escapeHtml(humanTimeShort(token.last_used_at))}</td><td><form method="post" action="/settings/tokens/${escapeHtml(token.id)}/revoke">${csrf(viewer)}<button class="link" type="submit">${escapeHtml(t('撤销', 'Revoke'))}</button></form></td></tr>`
        })
        .join('')
  const sessionRows = sessions.length === 0
    ? stateCell(4, { kind: 'empty', title: t('只有当前这一个会话。', 'Only this session.'), body: t('在另一台设备登录后会在这里出现。', 'Another device appears here after it signs in.'), action: { href: '/settings', label: t('刷新', 'Refresh') } })
    : sessions
        .map((session) => {
          const current = session.id_hash === currentSessionHash
          const agent = (session.user_agent ?? '').trim()
          const agentLabel = agent === '' ? t('未知客户端', 'Unknown client') : agent.length > 60 ? `${agent.slice(0, 60)}…` : agent
          const marker = current ? `<span class="badge good">${escapeHtml(t('当前', 'Current'))}</span>` : ''
          const action = current
            ? marker
            : `<form method="post" action="/settings/sessions/${escapeHtml(session.id_hash)}/revoke">${csrf(viewer)}<button class="link bad" type="submit">${escapeHtml(t('撤销', 'Revoke'))}</button></form>`
          return `<tr><td>${escapeHtml(maskIp(session.ip))}</td><td>${escapeHtml(agentLabel)}</td><td>${escapeHtml(humanTimeShort(session.created_at))}</td><td>${marker}${current ? '' : action}</td></tr>`
        })
        .join('')

  // The chips are a horizontal strip that scrolls under the thumb on a phone, so
  // at 360px the last chip sits past the viewport edge on purpose: the document
  // itself still never scrolls sideways (the matrix's document rule), and the
  // strip is the scroller the reader swipes. `data-allow-overflow` says so to the
  // matrix, which otherwise reads a deliberate scroller as clipped content.
  const body = `<div class="settings-shell">
  <nav class="section-nav" aria-label="${escapeHtml(t('页面导航', 'Section navigation'))}">
    <a href="#account-access" data-allow-overflow>${escapeHtml(t('账户与访问', 'Account & access'))}</a>
    <a href="#model-providers" data-allow-overflow>${escapeHtml(t('模型', 'Models'))}</a>
    <a href="#notifications" data-allow-overflow>${escapeHtml(t('通知', 'Notifications'))}</a>
    <a href="#user-policy" data-allow-overflow>${escapeHtml(t('策略', 'Policy'))}</a>
    <a href="#feedback" data-allow-overflow>${escapeHtml(t('反馈', 'Feedback'))}</a>
  </nav>
  <section class="card" id="account-access">
    <h2>${escapeHtml(t('账户与访问', 'Account & access'))}</h2>
    <div class="sub" id="account">
    <div class="eyebrow">${escapeHtml(t('账户', 'Account'))}</div>
    <h1>@${escapeHtml(user.login)}</h1>
    <p class="muted">${escapeHtml(user.email === null || user.email === '' ? t('未公开邮箱', 'No public email') : maskEmail(user.email))} · ${escapeHtml(t('加入于', 'Joined'))} ${escapeHtml(humanTimeShort(user.created_at))} · ${escapeHtml(t('平台额度', 'Platform quota'))} ${quota.unlimited ? escapeHtml(t('不限额', 'Unlimited')) : `${quotaMoney(quota.remainingCny)} / ${money(quota.initialCny)}`}</p>
    ${user.github_token_enc !== null ? `<p class="fine">${escapeHtml(t('登录时保存了一个默认 GitHub token；添加仓库时仍以仓库表单里的 token 为准。', 'A default GitHub token was saved at sign-in; the token in the repository form still takes precedence.'))}</p>` : ''}
    </div>

    <div class="sub" id="sessions">
    <h2>${escapeHtml(t('登录设备', 'Sessions'))}</h2>
    <p class="muted">${escapeHtml(t('这些是当前有效的登录会话。撤销后那个 cookie 立即失效；退出其他会话不会退出当前这个。', 'These are the live sign-ins. Revoking one ends that cookie immediately; signing out the others keeps this one.'))}</p>
    <div class="table-scroll"><table><thead><tr><th>IP</th><th>${escapeHtml(t('客户端', 'Client'))}</th><th>${escapeHtml(t('登录时间', 'Signed in'))}</th><th></th></tr></thead><tbody>${sessionRows}</tbody></table></div>
    <div class="row">
      <form method="post" action="/settings/sessions/revoke-others">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('退出其他会话', 'Sign out other sessions'))}</button></form>
      <form method="post" action="/settings/sessions/rotate">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('轮换当前会话', 'Rotate this session'))}</button></form>
    </div>
    </div>

    <div class="sub" id="tokens">
    <h2>${escapeHtml(t('API token', 'API tokens'))}</h2>
    <p class="muted">${escapeHtml(t('给脚本或工作区调用的网关 token（flg_…）。它不是你的 GitHub token，也不是模型 key。', 'Gateway tokens (flg_…) for scripts or the workspace. They are neither your GitHub token nor a model key.'))}</p>
    ${newToken === undefined ? '' : `<div class="banner ok">${escapeHtml(t('新 token（只显示一次）：', 'New token (shown once):'))}<code class="token" id="new-token">${escapeHtml(newToken)}</code> <button class="link" type="button" data-copy="#new-token">${escapeHtml(t('复制', 'Copy'))}</button></div>`}
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('前缀', 'Prefix'))}</th><th>${escapeHtml(t('名称', 'Name'))}</th><th>${escapeHtml(t('范围', 'Scope'))}</th><th>${escapeHtml(t('有效期', 'Expires'))}</th><th>${escapeHtml(t('最近使用', 'Last used'))}</th><th></th></tr></thead><tbody>${tokenRows}</tbody></table></div>
    <form method="post" action="/settings/tokens" class="row">${csrf(viewer)}<input name="name" placeholder="${escapeHtml(t('用途，例如 laptop-cli', 'Purpose, e.g. laptop-cli'))}" required />
      <label>${escapeHtml(t('范围', 'Scope'))}
        <select name="scope">
          <option value="gateway">${escapeHtml(t('网关：调用模型接口', 'Gateway: call the model endpoints'))}</option>
          <option value="jobs:read">${escapeHtml(t('任务读取：只读 /api/v1/jobs', 'Jobs: read /api/v1/jobs only'))}</option>
        </select>
      </label>
      <label>${escapeHtml(t('有效期', 'Expires'))}${infoTip(t('个人 token 到期后网关直接拒绝。', 'The gateway refuses an expired personal token.'))}
        <select name="expiryDays">
          ${PAT_EXPIRY_CHOICES.map((days) => `<option value="${days}"${days === config.tokens.patExpiryDays ? ' selected' : ''}>${escapeHtml(t(`${days} 天`, `${days} days`))}</option>`).join('')}
          ${viewer.user.role === 'admin' || viewer.user.role === 'superadmin' ? `<option value="never">${escapeHtml(t('永不过期（运维）', 'Never (operator)'))}</option>` : ''}
        </select>
      </label>
      <p class="fine">${escapeHtml(t('个人 token 必须有期限，到期后网关直接拒绝；永不过期只对管理员创建的运维 token 开放。', 'A personal token must expire and the gateway refuses it afterwards; a token without an expiry is only for an operator token created by an admin.'))}</p>
      <button class="btn" type="submit">${escapeHtml(t('创建 token', 'Create token'))}</button></form>
    <p class="fine">${escapeHtml(t('范围就是能力边界：gateway 只能调用 /v1 模型接口，jobs:read 只能读 /api/v1/jobs，两者不通用。', 'The scope is the capability boundary: gateway may call /v1 only, jobs:read may read /api/v1/jobs only, and neither substitutes for the other.'))}</p>
    </div>
${appearanceCard({ locale, user, csrfField: csrf(viewer) })}

  <section class="sub" id="notifications">
    <h2>${escapeHtml(t('邮件通知', 'Email notifications'))}</h2>
    <p class="muted">${escapeHtml(t(`任务需要你回答、完成或失败时，发送到 ${maskedEmail || '（未配置）'}；发件人是 ${config.mail.from}。`, `Send to ${maskedEmail || '(not configured)'} when a job needs an answer, finishes or fails; the sender is ${config.mail.from}.`))}</p>
    ${hasEmail ? '' : `<div class="banner bad">${escapeHtml(t('还没有可用的通知邮箱，请填写一个邮箱后再开启通知。', 'There is no notification email yet; add one before enabling notifications.'))}</div>`}
    <form method="post" action="/settings/notifications" class="form">
      ${csrf(viewer)}
      <label>${escapeHtml(t('通知邮箱', 'Notification email'))} <input name="email" type="email" value="" placeholder="${escapeHtml(maskedEmail || 'you@example.com')}" autocomplete="email" /></label>
      <p class="fine">${escapeHtml(t('留空保持不变；勾选下方“清除”则改回 GitHub 邮箱（界面只显示掩码）。', 'Leave blank to keep the current address; tick "Clear" to use the GitHub email (the UI shows a mask only).'))}</p>
      ${customEmail === '' ? '' : `<label class="check"><input type="checkbox" name="clear" value="1" /> ${escapeHtml(t('清除自定义邮箱，使用 GitHub 邮箱', 'Clear the custom email and use the GitHub email'))}</label>`}
      <label class="check"><input type="checkbox" name="jobUpdates" value="1" ${user.email_job_updates === 1 ? 'checked' : ''} /> ${escapeHtml(t('任务需要回答、完成或失败时发邮件', 'Email me when a job needs an answer, finishes or fails'))}</label>
      <label class="check"><input type="checkbox" name="dailyDigest" value="1" ${user.email_daily_digest === 1 ? 'checked' : ''} /> ${escapeHtml(t('每天发送一封今日摘要', 'Send a daily summary email'))}</label>
      <label class="check"><input type="checkbox" name="jobSuccess" value="1" ${user.email_job_success === 1 ? 'checked' : ''} /> ${escapeHtml(t('计划任务成功时也单独发邮件（默认关闭，成功会汇总进每日摘要）', 'Also email me when a scheduled job succeeds (off by default; successes are summarized in the daily summary)'))}</label>
      <div class="row">
        <label>${escapeHtml(t('安静时段开始', 'Quiet hours start'))} <input type="time" name="quietStart" value="${escapeHtml(user.quiet_hours_start ?? '')}" /></label>
        <label>${escapeHtml(t('安静时段结束', 'Quiet hours end'))} <input type="time" name="quietEnd" value="${escapeHtml(user.quiet_hours_end ?? '')}" /></label>
      </div>
      <p class="fine">${escapeHtml(t(`安静时段按 ${config.digest.timeZone} 计算，只延迟计划任务的邮件：窗口内完成的计划任务会等到窗口结束再发一封，手动运行的任务从不延迟。两端都留空表示不启用。`, `Quiet hours are read in ${config.digest.timeZone} and hold only scheduled job mail: a run that finishes inside the window queues one mail for the window's end, and a run you started by hand is never held. Leave both blank to turn the window off.`))}</p>
      <p class="fine">${escapeHtml(t(`计划任务成功不再单独发邮件，而是汇总进每日摘要；失败按仓库合并，同一仓库 ${config.mail.jobEmailCooldownMinutes} 分钟内最多一封。你手动运行的任务，结果总是发邮件。`, `A scheduled success is summarized in the daily summary instead of its own mail; failures are coalesced so one repository sends at most one mail per ${config.mail.jobEmailCooldownMinutes} minutes. A run you started by hand always mails its result.`))}</p>
      <div class="row">
        <button class="btn" name="action" value="save" type="submit">${escapeHtml(t('保存通知设置', 'Save notification settings'))}</button>
        <button class="btn btn-ghost" name="action" value="test" type="submit">${escapeHtml(t('发送测试邮件', 'Send test email'))}</button>
      </div>
    </form>
    <p class="fine">${escapeHtml(t(`审批和额度邮件不受这个开关影响。每日摘要默认在 ${config.digest.hour}:00（${config.digest.timeZone}）发送。`, `Approval and quota mail are not affected by these switches. The daily summary is sent at ${config.digest.hour}:00 (${config.digest.timeZone}).`))}</p>
  </section>

  ${userPolicySection}

  </section>

  <section class="card" id="model-providers">
    <h2>${escapeHtml(t('模型提供方', 'Model providers'))}</h2>
    <p class="muted">${escapeHtml(t('先添加提供方（Base URL + API Key），再在它下面添加模型。添加模型时 Fledge 会发起 1-token 测试；测试失败不会保存。', 'Add a provider (Base URL + API key), then add models under it. Adding a model sends a 1-token test from Fledge; a failed test is not saved.'))}</p>
    ${providers.length === 0
      ? `${renderState({ kind: 'empty', title: t('还没有模型提供方。', 'No model providers yet.'), body: t('添加提供方（Base URL + API Key）后，任务才能用你自己的模型。', 'Add a provider (Base URL and API key) so jobs can use your own model.'), action: { href: '#add-provider', label: t('添加提供方', 'Add provider') } })}
      <span id="add-provider"></span>`
      : providers.map((provider) => {
          const pending = (discoveredProvider === provider.id ? discovered : []).filter((id) => !provider.models.some((model) => model.model === id))
          return `<div class="card provider-card">
          <div class="row between">
            <div><strong>${escapeHtml(provider.label)}</strong>${provider.allow_private === 1 ? ' · private' : ''} · ${escapeHtml(provider.region === '' ? t('区域未标注', 'no region') : provider.region)} · ${provider.allowed === 1 ? escapeHtml(t('允许', 'allowed')) : escapeHtml(t('已停用', 'disabled'))}<br /><code>${escapeHtml(provider.base_url)}</code>${provider.data_policy_url === '' ? '' : `<br /><a class="link" href="${escapeHtml(provider.data_policy_url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(t('数据政策', 'Data policy'))}</a>`}</div>
            <form method="post" action="/settings/providers/${escapeHtml(provider.id)}/delete">${csrf(viewer)}<button class="link bad" type="submit">${escapeHtml(t('删除提供方', 'Delete provider'))}</button></form>
          </div>
          ${provider.models.length === 0
            ? `<p class="muted">${escapeHtml(t('还没有模型。', 'No models yet.'))}</p>`
            : `<ul>${provider.models.map((model) => `<li><strong>${escapeHtml(model.label)}</strong> <code>${escapeHtml(model.model)}</code>${retiredOn(model) === '' ? '' : ` <span class="badge bad" data-retired="${escapeHtml(retiredOn(model))}">${escapeHtml(t(`提供方已于 ${retiredOn(model)} 下架`, `retired by the provider on ${retiredOn(model)}`))}</span>`} <form method="post" action="/settings/providers/${escapeHtml(provider.id)}/models/${escapeHtml(model.id)}/delete">${csrf(viewer)}<button class="link bad" type="submit">${escapeHtml(t('删除', 'Delete'))}</button></form></li>`).join('')}</ul>`}
          <form method="post" action="/settings/providers/${escapeHtml(provider.id)}/models" class="form">
            ${csrf(viewer)}
            <div class="row">
              <label class="grow">Model ID <input name="model" required maxlength="120" placeholder="deepseek-chat" /></label>
              <label class="grow">${escapeHtml(t('显示名', 'Label'))} <input name="label" maxlength="120" placeholder="${escapeHtml(t('可选', 'optional'))}" /></label>
            </div>
            <button class="btn" type="submit">${escapeHtml(t('添加模型并测试', 'Add model and test'))}</button>
          </form>
          <div class="row">
            <form method="post" action="/settings/providers/${escapeHtml(provider.id)}/discover">${csrf(viewer)}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('读取模型列表', 'Discover models'))}</button></form>
          </div>
          ${discoveredProvider === provider.id && discovered.length > 0 ? `<div class="banner">${escapeHtml(t(`发现 ${discovered.length} 个模型。`, `${discovered.length} models found.`))}</div>${pending.length === 0 ? `<p class="fine">${escapeHtml(t('这些模型已经全部添加。', 'All of these models are already added.'))}</p>` : `<form method="post" action="/settings/providers/${escapeHtml(provider.id)}/models/bulk" class="form">${csrf(viewer)}${pending.map((id) => `<label class="check"><input type="checkbox" name="models" value="${escapeHtml(id)}" checked /> ${escapeHtml(id)}</label>`).join('')}<button class="btn" type="submit">${escapeHtml(t('添加选中并测试', 'Add selected and test'))}</button></form>`}` : ''}
          <details class="fine"><summary>${escapeHtml(t('编辑提供方', 'Edit provider'))}</summary>
            <form method="post" action="/settings/providers/${escapeHtml(provider.id)}/update" class="form">
              ${csrf(viewer)}
              <div class="row">
                <label class="grow">${escapeHtml(t('名称', 'Label'))} <input name="label" value="${escapeHtml(provider.label)}" maxlength="80" /></label>
                <label class="grow">Base URL <input name="baseUrl" value="${escapeHtml(provider.base_url)}" /></label>
              </div>
              <label>API Key <input name="apiKey" type="password" placeholder="${escapeHtml(t('留空不修改', 'Leave blank to keep'))}" autocomplete="off" /></label>
              <label>${escapeHtml(t('提供方状态', 'Provider status'))} <select name="allowed"><option value="1"${provider.allowed === 1 ? ' selected' : ''}>${escapeHtml(t('允许使用', 'Allowed'))}</option><option value="0"${provider.allowed === 0 ? ' selected' : ''}>${escapeHtml(t('停用', 'Disabled'))}</option></select></label>
              <details class="advanced-help"><summary>${escapeHtml(t('高级：区域与数据政策（可选）', 'Advanced: region and data policy (optional)'))}</summary>
                <div class="row">
                  <label class="grow">${escapeHtml(t('区域标签（可选）', 'Provider region (optional)'))} <input name="region" value="${escapeHtml(provider.region)}" maxlength="80" placeholder="eu" /></label>
                  <label class="grow">${escapeHtml(t('数据政策链接（可选）', 'Data-policy link (optional)'))} <input name="dataPolicyUrl" value="${escapeHtml(provider.data_policy_url)}" maxlength="2048" placeholder="https://…" /></label>
                </div>
                <p class="fine">${escapeHtml(t('区域只是你给这个服务商打的标签（例如 eu、us、cn），只有仓库设置了区域约束时才参与匹配；留空表示不声明。数据政策链接是服务商的隐私/数据处理条款，只用于记录和审核，Fledge 不会抓取它。', 'Region is a label you give this provider (for example eu, us or cn). It only participates when a repository sets a region constraint; empty means not declared. The data-policy link is the provider’s privacy/data-processing terms, recorded for review and audit only; Fledge does not fetch it.'))}</p>
              </details>
              ${canPrivate ? `<label class="check"><input type="checkbox" name="allowPrivate" value="1"${provider.allow_private === 1 ? ' checked' : ''} /> ${escapeHtml(t('允许 HTTP / 内网地址', 'Allow HTTP / private address'))}</label>` : ''}
              <button class="btn btn-ghost" type="submit">${escapeHtml(t('保存提供方', 'Save provider'))}</button>
            </form>
          </details>
        </div>`
        }).join('')}
    <form method="post" action="/settings/providers" class="form">
      ${csrf(viewer)}
      <div class="row">
        <label class="grow">${escapeHtml(t('名称', 'Label'))} <input name="label" required maxlength="80" placeholder="DeepSeek / local" /></label>
        <label class="grow">Base URL <input name="baseUrl" required placeholder="https://api.example.com/v1" autocomplete="off" /></label>
      </div>
      <label>API Key <input name="apiKey" required type="password" placeholder="sk-…" autocomplete="off" /></label>
      <label>${escapeHtml(t('提供方状态', 'Provider status'))} <select name="allowed"><option value="1">${escapeHtml(t('允许使用', 'Allowed'))}</option><option value="0">${escapeHtml(t('停用', 'Disabled'))}</option></select></label>
      <details class="advanced-help"><summary>${escapeHtml(t('高级：区域与数据政策（可选）', 'Advanced: region and data policy (optional)'))}</summary>
        <div class="row">
          <label class="grow">${escapeHtml(t('区域标签（可选）', 'Provider region (optional)'))} <input name="region" maxlength="80" placeholder="eu" /></label>
          <label class="grow">${escapeHtml(t('数据政策链接（可选）', 'Data-policy link (optional)'))} <input name="dataPolicyUrl" maxlength="2048" placeholder="https://…" /></label>
        </div>
        <p class="fine">${escapeHtml(t('区域只是你给这个服务商打的标签（例如 eu、us、cn），只有仓库设置了区域约束时才参与匹配；留空表示不声明。数据政策链接是服务商的隐私/数据处理条款，只用于记录和审核，Fledge 不会抓取它。', 'Region is a label you give this provider (for example eu, us or cn). It only participates when a repository sets a region constraint; empty means not declared. The data-policy link is the provider’s privacy/data-processing terms, recorded for review and audit only; Fledge does not fetch it.'))}</p>
      </details>
      ${config.allowPrivateModelUrls || viewer.user.allow_private_models === 1 || viewer.user.role === 'superadmin' ? `<label class="check"><input type="checkbox" name="allowPrivate" value="1" /> ${escapeHtml(t('允许 HTTP / 内网地址（Fledge 必须能访问）', 'Allow HTTP / private address (Fledge must be able to reach it)'))}</label>` : `<p class="fine">${escapeHtml(t('需要管理员在 Admin 中为你的账号开启“内网模型”权限，或由运维设置 ALLOW_PRIVATE_MODEL_URLS=true。', 'An admin must enable private models for your account in Admin, or the operator must set ALLOW_PRIVATE_MODEL_URLS=true.'))}</p>`}
      <button class="btn" type="submit">${escapeHtml(t('添加提供方', 'Add provider'))}</button>
    </form>
  </section>

  <section class="card" id="feedback">
    <div class="eyebrow">${escapeHtml(t('反馈', 'Feedback'))}</div>
    <h2>${escapeHtml(t('反馈给开发者', 'Send feedback'))}</h2>
    <p class="muted">${escapeHtml(t('遇到问题、想要一个功能，或者发现异常？这里会保存一条记录并邮件通知开发者。', 'Found a problem, want a feature, or saw something unexpected? This stores a record and mails the maintainer.'))}</p>
    <form method="post" action="/feedback" class="form">
      ${csrf(viewer)}
      <input type="hidden" name="returnTo" value="/settings" />
      <div class="row">
        <label>${escapeHtml(t('类型', 'Kind'))}
          <select name="kind">
            <option value="feedback">${escapeHtml(t('建议 / 一般反馈', 'Suggestion / feedback'))}</option>
            <option value="bug">${escapeHtml(t('Bug', 'Bug'))}</option>
            <option value="other">${escapeHtml(t('其他', 'Other'))}</option>
          </select>
        </label>
        <label class="grow">${escapeHtml(t('相关页面（可选）', 'Related page (optional)'))} <input name="page" maxlength="200" placeholder="/settings 或 /dashboard" /></label>
      </div>
      <label>${escapeHtml(t('内容', 'Message'))}<textarea name="message" rows="4" maxlength="2000" required placeholder="${escapeHtml(t('发生了什么？你期望什么？', 'What happened, and what did you expect?'))}"></textarea></label>
      <label class="check"><input type="checkbox" name="publishConsent" value="1" /> ${escapeHtml(t('我同意 Fledge 在公开 GitHub issue 中 @ 我的账号，并引用脱敏后的反馈摘要。', 'I agree Fledge may @ my GitHub account in a public issue, citing a sanitized summary of this feedback.'))}</label>
      <p class="fine">${escapeHtml(t('不要粘贴 token、密码或他人的隐私信息。反馈会保存并邮件通知开发者。', 'Do not paste tokens, passwords or another person’s private data. The note is stored and mailed to the maintainer.'))}</p>
      <button class="btn" type="submit">${escapeHtml(t('发送反馈', 'Send feedback'))}</button>
    </form>
    ${feedback.length === 0 ? '' : `<div class="list" data-feedback-history>
      ${feedback.map((row) => {
        const links = [
          row.issue_url === null ? '' : `<a class="link" href="${escapeHtml(row.issue_url)}" target="_blank" rel="noreferrer">Issue</a>`,
          row.pr_url === null ? '' : `<a class="link" href="${escapeHtml(row.pr_url)}" target="_blank" rel="noreferrer">PR</a>`,
        ].filter((value) => value !== '').join(' · ')
        const version = row.released_version ?? row.fixed_version
        return `<div class="list-row"><div class="list-main"><strong>#${escapeHtml(row.ref)} · ${escapeHtml(feedbackStatusLabel(t, row.status))}</strong><small>${escapeHtml(row.kind)}${links === '' ? '' : ` · ${links}`}${version === null ? '' : ` · v${escapeHtml(version)}`} · ${escapeHtml(humanTimeShort(row.updated_at))}</small></div></div>`
      }).join('')}
    </div>`}
  </section>
  </div>
`
  return layout({ title: t('设置', 'Settings'), viewer, body, config, locale, path: '/settings', active: 'settings', notice, error })
}

const AUDIT_ACTIONS: Record<string, [string, string]> = {
  'login.github': ['GitHub 登录', 'GitHub sign-in'],
  'login.github-token': ['GitHub token 登录', 'GitHub token sign-in'],
  'login.dev': ['Dev 登录', 'Dev sign-in'],
  logout: ['退出登录', 'Sign out'],
  'application.submitted': ['提交申请', 'Application submitted'],
  'approval.requested': ['发送审批邮件', 'Approval mail sent'],
  'admin.approved': ['批准用户', 'User approved'],
  'admin.rejected': ['拒绝用户', 'User rejected'],
  'admin.quota': ['调整额度', 'Quota changed'],
  'repo.added': ['添加仓库', 'Repository added'],
  'repo.settings': ['仓库设置', 'Repository settings'],
  'repo.deleted': ['删除仓库', 'Repository deleted'],
  'repo.refreshed': ['刷新仓库', 'Repository refreshed'],
  'schedule.saved': ['保存排期', 'Schedule saved'],
  'schedule.removed': ['删除排期', 'Schedule deleted'],
  'schedule.pause': ['暂停排期', 'Schedule paused'],
  'schedule.resume': ['恢复排期', 'Schedule resumed'],
  'notification.resend': ['重发通知', 'Notification resent'],
  'job.enqueued': ['任务入队', 'Job queued'],
  'job.succeeded': ['任务成功', 'Job succeeded'],
  'job.failed': ['任务失败', 'Job failed'],
  'job.retried': ['重试任务', 'Job retried'],
  'review.enqueued': ['审核入队', 'Review queued'],
  'team.guidance': ['发送团队指导', 'Team guidance'],
  'team.answer': ['回答团队问题', 'Team question answered'],
  'team.stop': ['暂停团队', 'Team stop requested'],
  'flybot.instance.ready': ['FlyBot 实例就绪', 'FlyBot instance ready'],
  'flybot.instance.failed': ['FlyBot 实例失败', 'FlyBot instance failed'],
  'flybot.instance.stopped': ['FlyBot 实例停止', 'FlyBot instance stopped'],
  'flybot.instance.auto_restarted': ['自动重启实例', 'Instance auto-restarted'],
  'flybot.instance.recovered': ['实例已恢复', 'Instance recovered'],
  'session.revoked': ['撤销会话', 'Session revoked'],
  'admin.support_view': ['查看支持详情', 'Support view'],
  'job.cancelled': ['任务取消', 'Job cancelled'],
  'token.created': ['创建 token', 'Token created'],
  'token.revoked': ['撤销 token', 'Token revoked'],
  'model.saved': ['保存模型', 'Model saved'],
  'model.cleared': ['清除模型', 'Model cleared'],
  'settings.email': ['邮件通知设置', 'Email notification settings'],
  'settings.email.test': ['测试通知邮件', 'Test notification email'],
  'admin.role': ['调整平台角色', 'Platform role changed'],
  'approval.approved': ['批准申请', 'Application approved'],
  'approval.rejected': ['拒绝申请', 'Application rejected'],
  'repo.role': ['调整仓库角色', 'Repository role changed'],
  'repo.goal_updated': ['更新仓库目标', 'Repository goal updated'],
  // Only rows written before #540 carry this name: the plan route now queues
  // through `task.create`, so the running code cannot produce it.
  'plan.enqueued': ['计划入队', 'Plan queued'],
  'job.executed': ['执行计划', 'Plan executed'],
  'job.quota_exhausted': ['任务额度用完', 'Job quota exhausted'],
  'job.auto_merged': ['自动合并', 'Auto-merged'],
  'job.auto_merge_skipped': ['跳过自动合并', 'Auto-merge skipped'],
  'job.auto_merge_failed': ['自动合并失败', 'Auto-merge failed'],
  'team.chief_message': ['发送 Chief 消息', 'Chief message'],
  'team.email_reply': ['邮件回复', 'Email reply'],
  'github_app.installed': ['安装 GitHub App', 'GitHub App installed'],
  'flybot.bridge.restarted': ['重启 bridge', 'Bridge restarted'],
}

function auditLabel(t: Translate, action: string): string {
  const label = AUDIT_ACTIONS[action]
  return label === undefined ? action : t(label[0], label[1])
}

function auditTone(action: string): string {
  if (/failed|rejected|revoked|deleted/.test(action)) return 'bad'
  if (/approved|succeeded|created|added|saved/.test(action)) return 'good'
  if (/enqueued|quota|settings|refreshed/.test(action)) return 'busy'
  return ''
}

function auditLinkify(text: string): string {
  const parts = text.split(/(\b(?:job|repo|usr)_[A-Za-z0-9_-]+\b)/g)
  return parts.map((part) => {
    if (!/^(?:job|repo|usr)_/.test(part)) return escapeHtml(part)
    const href = part.startsWith('job_') ? `/admin/jobs/${part}` : part.startsWith('repo_') ? `/repos/${part}` : `/admin/users/${part}`
    return `<a href="${escapeHtml(href)}">${escapeHtml(part)}</a>`
  }).join('')
}

function auditDetailHtml(t: Translate, detail: string): string {
  if (detail === '') return '—'
  const chips: string[] = []
  const rest = detail.replace(/\b([A-Za-z][\w.-]*)=("[^"]*"|[^\s]+)/g, (_match, key: string, value: string) => {
    chips.push(`<span class="kv"><b>${escapeHtml(key)}</b>${escapeHtml(value.replace(/^"|"$/g, ''))}</span>`)
    return ' '
  }).replace(/\s+/g, ' ').trim()
  const restHtml = rest === ''
    ? ''
    : rest.length > 160
      ? `<span>${auditLinkify(rest.slice(0, 120))}…</span><details class="audit-more"><summary>${escapeHtml(t('展开详情', 'Show details'))}</summary><pre>${escapeHtml(rest)}</pre></details>`
      : `<span>${auditLinkify(rest)}</span>`
  return `<div class="audit-detail" title="${escapeHtml(detail)}">${chips.join('')}${restHtml}</div>`
}

function auditRows(locale: Locale, audit: AuditRow[], usersById: Map<string, string>, hideActor = false): string {
  const t = translator(locale)
  if (audit.length === 0) return stateCell(4, { kind: 'empty', title: t('暂无记录。', 'No records yet.'), body: t('审批、任务和设置变更都会写进审计；现在还没有任何一条。', 'Approvals, jobs and setting changes are audited; there is nothing yet.'), action: { href: '/dashboard', label: t('回到仓库', 'Back to repositories') } })
  return audit
    .map((row) => {
      const rawDetail = row.detail ?? ''
      const by = hideActor ? undefined : /\bby @([A-Za-z0-9-]+)\b/.exec(rawDetail)?.[1]
      const targetLogin = row.user_id === null ? undefined : usersById.get(row.user_id)
      const actor = by ?? targetLogin
      const target = by !== undefined && targetLogin !== undefined && by.toLowerCase() !== targetLogin.toLowerCase() ? targetLogin : undefined
      let detail = rawDetail.replace(/^by @[A-Za-z0-9-]+\s*/, '').trim()
      if (detail === `@${actor}`) detail = ''
      if (hideActor) detail = detail.replace(/\bby @[A-Za-z0-9-]+\b/g, t('由管理员操作', 'by an administrator'))
      const tone = auditTone(row.action)
      const actorHtml = hideActor
        ? escapeHtml(t('管理员 / 系统', 'Admin / System'))
        : actor === undefined
          ? escapeHtml(t('系统', 'System'))
          : `@${escapeHtml(actor)}${target === undefined ? '' : ` <span class="muted">→ @${escapeHtml(target)}</span>`}`
      const detailHtml = auditDetailHtml(t, detail)
      return `<tr>
        <td class="nowrap" data-label="${escapeHtml(t('时间', 'Time'))}"><span title="${escapeHtml(row.at)}">${escapeHtml(humanTimeShort(row.at))}</span></td>
        <td data-label="${escapeHtml(t('动作', 'Action'))}"><span class="badge ${tone}" title="${escapeHtml(row.action)}">${escapeHtml(auditLabel(t, row.action))}</span></td>
        <td class="nowrap" data-label="${escapeHtml(t('操作者', 'Actor'))}">${actorHtml}</td>
        <td data-priority="low" data-label="${escapeHtml(t('详情', 'Detail'))}">${detailHtml}</td>
      </tr>`
    })
    .join('')
}

function pager(path: string, pageParam: string, page: number, total: number, perPage: number, t: Translate, other: Record<string, string | number> = {}, hash = ''): string {
  const pages = Math.max(1, Math.ceil(total / perPage))
  if (pages <= 1) return ''
  const href = (target: number): string => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(other)) if (String(value) !== '') params.set(key, String(value))
    params.set(pageParam, String(target))
    return `${path}?${params.toString()}${hash}`
  }
  const prev = page > 1
    ? `<a class="btn btn-ghost btn-small" href="${escapeHtml(href(page - 1))}">${escapeHtml(t('上一页', 'Previous'))}</a>`
    : `<span class="btn btn-ghost btn-small disabled" aria-disabled="true">${escapeHtml(t('上一页', 'Previous'))}</span>`
  const next = page < pages
    ? `<a class="btn btn-ghost btn-small" href="${escapeHtml(href(page + 1))}">${escapeHtml(t('下一页', 'Next'))}</a>`
    : `<span class="btn btn-ghost btn-small disabled" aria-disabled="true">${escapeHtml(t('下一页', 'Next'))}</span>`
  return `<div class="pager">${prev}<span class="pager-info">${page} / ${pages} · ${total}</span>${next}</div>`
}

/**
 * #692: the errno code behind a failed retention scan, for the one row the admin
 * card prints. A throw without a code still has to read as a failure, never blank.
 */
function scanErrorCode(error: unknown): string {
  const code = error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && code !== '' ? code : 'unknown'
}

/** One row of the admin retention card: an age window and what it would delete now. */
export interface RetentionRow {
  id: RetentionId | 'settingsMarkers' | 'sessions' | 'api_tokens'
  /** Null for a table with no age window; `state` says why. */
  days: number | null
  configured: boolean
  count: number | null
  state?: string
}

export function adminPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  users: UserRow[]
  jobs: JobRow[]
  jobsPage: number
  jobsTotal: number
  audit: AuditRow[]
  auditPage: number
  auditTotal: number
  perPage: number
  /** #281: the effective window per retention class and its current count. */
  retention?: RetentionRow[]
  activity?: Map<string, { repos: number; jobs: number; lastJobAt: string | null }>
  mailFailedUsers?: Set<string>
  superadmin?: boolean
  preview?: boolean
  showAudit?: boolean
  hideActor?: boolean
  notice?: string
  error?: string
  /** Defaults to the running process's surface; a test passes a fixture root. */
  release?: ReleaseSurface
  /** The release chain recorded by `node scripts/verify-release.mjs`; null when none is recorded. */
  releaseStatus?: ReleaseStatusSnapshot | null
  /** #897: the live GitHub preview for the superadmin release action. */
  releaseDispatch?: ReleaseDispatchPreview | null
  /** A readable reason when the live preview could not be fetched. */
  releaseDispatchError?: string
  /** Defaults to reading `config.backup.dir`; a test passes a fixture directory. */
  backup?: BackupStatus
  /**
   * #692: the retention scan for the configured keep counts. Defaults to
   * scanning `config.backup.dir`; a test may pass the same plan it checks.
   */
  expiry?: BackupExpiryPlan
  /** Defaults to reading `<dataDir>/backup-drill.json`; a test passes a fixture record. */
  drill?: RestoreDrillStatus | null
  /**
   * `jobs.platformStop()` read fresh for this request. Null means the platform is
   * running; `{at:'', by:'', reason:''}` means the row exists but cannot be parsed,
   * which is still a stop.
   */
  platformStop?: PlatformStopRecord | null
}): string {
  const { config, locale, viewer, users, jobs, jobsPage, jobsTotal, audit, auditPage, auditTotal, perPage, activity, notice, error } = input
  const release = input.release ?? releaseSurface()
  const backup = input.backup ?? readBackupStatus({ dir: config.backup.dir, expectedHours: config.backup.expectedIntervalHours })
  // #692: an unreadable backup directory is exactly when an operator needs this
  // card, so a failed scan is one row on the page instead of a 500. The CLI
  // keeps the strict throw; only this read-only surface renders the failure.
  let expiry: BackupExpiryPlan | null = input.expiry ?? null
  let expiryError: string | null = null
  if (input.expiry === undefined) {
    try {
      expiry = planBackupExpiry({
        dir: config.backup.dir,
        keepPlaintext: config.backup.keepPlaintext,
        keepEncrypted: config.backup.keepEncrypted,
      })
    } catch (error) {
      expiryError = scanErrorCode(error)
    }
  }
  const drill = input.drill === undefined ? readRestoreDrill(`${config.dataDir}/backup-drill.json`) : input.drill
  const mailFailedUsers = input.mailFailedUsers ?? new Set<string>()
  const superadmin = input.superadmin === true
  const preview = input.preview === true
  const showAudit = input.showAudit !== false
  const hideActor = input.hideActor === true
  const t = translator(locale)
  const usersById = new Map(users.map((user) => [user.id, user.login]))
  const pending = users
    .filter((user) => user.status === 'pending')
    .sort((a, b) => String(a.application_submitted_at ?? a.created_at).localeCompare(String(b.application_submitted_at ?? b.created_at)))
  const pendingRows = pending.length === 0
    ? stateCell(4, { kind: 'empty', title: t('没有待审批申请。', 'No pending applications.'), body: t('新申请会出现在这里；审批会发邮件并写审计。', 'New applications land here; approving one sends mail and writes an audit entry.'), action: { href: '/admin#users', label: t('查看用户', 'View users') } })
    : pending
        .map(
          (user, index) => `<tr>
            <td>@${escapeHtml(user.login)}<br /><small class="muted">${escapeHtml(user.email ?? '')}</small></td>
            <td><b>#${index + 1}</b><br /><small class="muted">${escapeHtml(humanTimeShort(user.application_submitted_at ?? user.created_at))}</small></td>
            <td>${badge(t, user.status)}<br /><small class="muted">${escapeHtml(t('签署：', 'Signed: '))}${escapeHtml(user.disclaimer_name ?? '—')}<br />${escapeHtml(t('免责', 'Disclaimer'))} ${escapeHtml(humanTimeShort(user.disclaimer_accepted_at))}<br />${escapeHtml(t('信息安全', 'Security'))} ${escapeHtml(humanTimeShort(user.security_accepted_at))}<br />IP ${escapeHtml(user.application_ip ?? '—')}</small></td>
            <td class="row">
              ${mailFailedUsers.has(user.id) ? `<span class="badge bad">${escapeHtml(t('审批邮件发送失败', 'Approval mail not delivered'))}</span><form method="post" action="/admin/users/${escapeHtml(user.id)}/resend-approval">${csrf(viewer)}<button class="link" type="submit">${escapeHtml(t('重新发送审批邮件', 'Resend approval mail'))}</button></form>` : ''}
              <form method="post" action="/admin/users/${escapeHtml(user.id)}/approve">${csrf(viewer)}<button class="link good" type="submit">${escapeHtml(t('批准', 'Approve'))}</button></form>
              <form method="post" action="/admin/users/${escapeHtml(user.id)}/reject">${csrf(viewer)}<button class="link bad" type="submit">${escapeHtml(t('拒绝', 'Reject'))}</button></form>
            </td>
          </tr>`,
        )
        .join('')
  const userRows = users
    .map(
      (user) => `<tr>
        <td data-label="${escapeHtml(t('登录名', 'Login'))}">@${escapeHtml(user.login)}<br /><small class="muted">${escapeHtml(user.email ?? '')}</small><br /><a class="link" href="/admin/users/${escapeHtml(user.id)}">${escapeHtml(t('支持视图', 'Support view'))}</a></td>
        <td data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, user.status)}</td>
        <td data-label="${escapeHtml(t('角色', 'Role'))}">${escapeHtml(roleLabel(t, user.role))}</td>
        <td data-label="${escapeHtml(t('额度', 'Quota'))}">${user.quota_unlimited === 1 ? escapeHtml(t('不限额', 'Unlimited')) : money(user.quota_cny)}</td>
        <td data-priority="low" data-label="${escapeHtml(t('已用', 'Used'))}">${quotaMoney(quotaView(user, config).usedCny)}</td>
        <td data-priority="low" data-label="${escapeHtml(t('活动', 'Activity'))}"><small class="muted">${escapeHtml(t('最近登录', 'Last sign-in'))} ${escapeHtml(humanTimeShort(user.last_login_at))}<br />${escapeHtml(t('仓库', 'Repos'))} ${activity?.get(user.id)?.repos ?? 0} · ${escapeHtml(t('任务', 'Jobs'))} ${activity?.get(user.id)?.jobs ?? 0}<br />${escapeHtml(t('最近任务', 'Last job'))} ${escapeHtml(humanTimeShort(activity?.get(user.id)?.lastJobAt))}</small></td>
        <td class="admin-adjust" data-label="${escapeHtml(t('调整', 'Adjust'))}">
          <details class="admin-adjust-details">
            <summary>${escapeHtml(t('管理', 'Manage'))} · ${user.quota_unlimited === 1 ? '∞' : money(user.quota_cny)} · ${escapeHtml(roleLabel(t, user.role))}</summary>
          <div class="admin-control-row">
            <form method="post" action="/admin/users/${escapeHtml(user.id)}/quota" class="admin-inline-form">${csrf(viewer)}<input class="admin-quota" name="quota" type="number" step="0.1" min="0" value="${user.quota_cny}" aria-label="${escapeHtml(t('额度', 'Quota'))}" />${superadmin ? `<label class="check admin-check"><input type="checkbox" name="unlimited" value="1"${user.quota_unlimited === 1 ? ' checked' : ''} /> ${escapeHtml(t('不限额', 'Unlimited'))}</label>` : ''}<button class="link" type="submit">${escapeHtml(t('改额度', 'Set quota'))}</button></form>
          </div>
          ${superadmin && user.role !== 'superadmin' && user.id !== viewer.user.id ? `<div class="admin-control-row"><form method="post" action="/admin/users/${escapeHtml(user.id)}/role" class="admin-inline-form">${csrf(viewer)}<select class="admin-role" name="role" aria-label="${escapeHtml(t('角色', 'Role'))}"><option value="user"${user.role === 'user' ? ' selected' : ''}>${escapeHtml(t('用户', 'User'))}</option><option value="admin"${user.role === 'admin' ? ' selected' : ''}>${escapeHtml(t('管理员', 'Admin'))}</option></select><button class="link" type="submit">${escapeHtml(t('改角色', 'Set role'))}</button></form></div>` : ''}
          ${superadmin && user.role !== 'superadmin' ? `<div class="admin-control-row"><form method="post" action="/admin/users/${escapeHtml(user.id)}/private-models" class="admin-inline-form">${csrf(viewer)}<input type="hidden" name="allow" value="${user.allow_private_models === 1 ? '0' : '1'}" /><button class="link" type="submit">${escapeHtml(user.allow_private_models === 1 ? t('禁止内网模型', 'Disable private models') : t('允许内网模型', 'Allow private models'))}</button><span class="fine">${escapeHtml(user.allow_private_models === 1 ? t('内网模型：允许', 'Private models: allowed') : t('内网模型：禁止', 'Private models: disabled'))}</span></form></div>` : ''}
          <div class="admin-control-row admin-actions">
            ${user.role !== 'superadmin' && user.id !== viewer.user.id && user.status === 'rejected' ? `<form method="post" action="/admin/users/${escapeHtml(user.id)}/approve">${csrf(viewer)}<button class="link good" type="submit">${escapeHtml(t('重新批准', 'Re-approve'))}</button></form>` : ''}
            ${user.role !== 'superadmin' && user.id !== viewer.user.id && user.status === 'approved' ? `<form method="post" action="/admin/users/${escapeHtml(user.id)}/reject" data-confirm="${escapeHtml(t('停用这个用户并停止其所有 FlyBot 实例？', 'Disable this user and stop all their FlyBot instances?'))}">${csrf(viewer)}<button class="link bad" type="submit">${escapeHtml(t('停用', 'Disable'))}</button></form>` : ''}
          </div>
          </details>
        </td>
      </tr>`,
    )
    .join('')
  // Local files only: package.json is what the release routine keeps in step, so
  // the card names it as the running version and never claims a commit. A file
  // that is not in this build says so; a zero fragment count is a real fact.
  const absent = t('此构建中不可用', 'not available in this build')
  const releaseFactsLine = `<p class="muted">${release.version === null ? escapeHtml(absent) : `v${escapeHtml(release.version)}`}${release.changelogVersion === null || release.releasedAt === null ? ` · ${escapeHtml(absent)}` : ` · CHANGELOG ${escapeHtml(release.changelogVersion)} · ${escapeHtml(release.releasedAt)}`}${release.fragments === null ? ` · ${escapeHtml(absent)}` : ` · ${release.fragments === 0 ? escapeHtml(t('没有待发布片段', 'nothing pending')) : escapeHtml(t(`${release.fragments} 个待发布片段`, `${release.fragments} pending fragment${release.fragments === 1 ? '' : 's'}`))}`}</p>`
  // Issue #280: the chain is assembled by `node scripts/verify-release.mjs` and
  // read from `${DATA_DIR}/release-status.json`; the page renders what that run
  // recorded and never calls GitHub itself. The running row is the only live
  // fact — this process knows the version and the commit stamp it booted with.
  const releaseStatus = input.releaseStatus ?? null
  const releaseDispatch = input.releaseDispatch ?? null
  const releaseDispatchError = input.releaseDispatchError ?? ''
  const stateBadge = (state: string) => {
    if (state === 'ok') return `<span class="badge good">${escapeHtml(t('正常', 'ok'))}</span>`
    if (state === 'missing') return `<span class="badge bad">${escapeHtml(t('缺失', 'missing'))}</span>`
    if (state === 'mismatch') return `<span class="badge bad">${escapeHtml(t('不一致', 'mismatch'))}</span>`
    return `<span class="badge busy">${escapeHtml(t('跳过', 'skipped'))}</span>`
  }
  const linkLabel = (id: string) => {
    const labels: Record<string, [string, string]> = {
      version: ['版本', 'Version'],
      plan: ['发布计划', 'Plan'],
      branch: ['发布分支', 'Release branch'],
      pull: ['发布 PR', 'Release PR'],
      tag: ['标签', 'Tag'],
      image: ['镜像', 'Image'],
      sbom: ['SBOM', 'SBOM'],
      attestation: ['来源证明', 'Provenance'],
      release: ['GitHub Release', 'GitHub Release'],
      healthz: ['运行实例', 'Running instance'],
    }
    const pair = labels[id] ?? [id, id]
    return t(pair[0]!, pair[1]!)
  }
  const running = releaseStatus === null
    ? null
    : compareRunning(releaseStatus, { version: release.version ?? '', commit: config.build.commit })
  const visibleLinks = releaseStatus === null
    ? []
    : releaseStatus.links.filter((entry) => entry.id !== 'healthz' && entry.state !== 'skipped')
  const releaseArtifactsOk = releaseStatus !== null
    && releaseStatus.links.filter((entry) => entry.id !== 'healthz').every((entry) => entry.state !== 'missing' && entry.state !== 'mismatch')
  const chainLabel = releaseStatus === null
    ? ''
    : !releaseArtifactsOk
      ? t('发布链未完成', 'chain incomplete')
      : running?.state === 'ok'
        ? t('已发布并运行', 'released and running')
        : t('已发布，运行实例不一致', 'published; running differs')
  const linkRow = (entry: { id: string; state: string; detail: string }): string =>
    `<div class="list-row"><div class="list-main"><strong>${escapeHtml(linkLabel(entry.id))}</strong><small>${escapeHtml(entry.detail)}</small></div><div class="row">${stateBadge(entry.state)}</div></div>`
  const problemLinks = visibleLinks.filter((entry) => entry.state === 'missing' || entry.state === 'mismatch')
  const releaseProblemRows = problemLinks.map(linkRow).join('')
  const fullRows = visibleLinks.map(linkRow).join('')
  const releaseTone = releaseStatus !== null && releaseArtifactsOk && running?.state === 'ok' ? 'good' : 'bad'
  const releaseTimeline = releaseStatus === null
    ? ''
    : [
        (releaseStatus.planPlannedAt ?? '') === '' ? '' : `${t('计划', 'plan')} ${humanTimeShort(releaseStatus.planPlannedAt ?? '')}`,
        (releaseStatus.mergedAt ?? '') === '' ? '' : `${t('合并', 'merge')} ${humanTimeShort(releaseStatus.mergedAt ?? '')}`,
        (releaseStatus.publishedAt ?? '') === '' ? '' : `${t('发布', 'publish')} ${humanTimeShort(releaseStatus.publishedAt ?? '')}`,
      ].filter((part): part is string => part !== '').join(' → ')
  const releaseDetails = releaseStatus === null
    ? `<div class="list"><div class="list-row"><div class="list-main"><strong>${escapeHtml(t('还没有记录发布链', 'No release chain is recorded'))}</strong><small>${escapeHtml(t('这不是错误：发布链只有在管理员于主机上记录过一次校验后才会出现。', 'This is expected, not an error: the chain appears only after an operator records a verification on the host.'))}</small></div></div></div>
      <details class="advanced-help"><summary>${escapeHtml(t('在主机上记录发布链', 'Record it on the host'))}</summary><p class="fine">${escapeHtml(t('运行', 'Run'))} <code>node scripts/verify-release.mjs --version X.Y.Z --write &lt;DATA_DIR&gt;/release-status.json</code> ${escapeHtml(t('然后刷新此页。', 'then reload this page.'))}</p></details>`
    : `<div class="list">
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('运行实例', 'Running instance'))}</strong><small>${escapeHtml(running?.detail ?? '')}</small></div><div class="row">${stateBadge(running?.state ?? 'unknown')}</div></div>
        ${releaseProblemRows}
        ${problemLinks.length === 0 ? `<div class="list-row"><div class="list-main"><strong>${escapeHtml(t('发布链', 'Release chain'))}</strong><small>${escapeHtml(t('所有发布产物一致；完整证据可展开。', 'All release artifacts agree; open the evidence for the full chain.'))}</small></div><div class="row">${stateBadge('ok')}</div></div>` : ''}
      </div>
      <details class="advanced-help"><summary>${escapeHtml(t('发布链证据', 'Release chain evidence'))}${releaseStatus.checkedAt === '' ? '' : ` · ${escapeHtml(t(`检查于 ${releaseStatus.checkedAt}`, `checked ${releaseStatus.checkedAt}`))}`}</summary><div class="list">${fullRows}</div></details>`
  const releaseDispatchBlock = (() => {
    if (!superadmin) return ''
    if (releaseDispatchError !== '') {
      return `<div class="banner bad" data-release-dispatch-error><strong>${escapeHtml(t('一键发布暂不可用', 'One-click release is unavailable'))}</strong> ${escapeHtml(releaseDispatchError)}</div>`
    }
    if (releaseDispatch === null) {
      return `<p class="fine" data-release-dispatch>${escapeHtml(t('一键发布未配置：设置 RELEASE_DISPATCH_TOKEN 后可用。', 'One-click release is not configured: set RELEASE_DISPATCH_TOKEN to enable it.'))}</p>`
    }
    const preview = releaseDispatch
    // The rule's own numbers, in the rule's own words: merged pull requests and
    // feature merges since the last tag, never a count of commit messages.
    const counts = `${escapeHtml(t('合并 PR', 'merged PRs'))} ${preview.aheadMerges} · ${escapeHtml(t('功能', 'feat'))} ${preview.features} · ${escapeHtml(t('片段', 'fragments'))} ${preview.fragments}`
    const facts = `<p class="fine" data-release-dispatch-facts>${escapeHtml(t('当前', 'current'))} <code>${escapeHtml(preview.mainSha.slice(0, 12))}</code> · ${escapeHtml(t('最新标签', 'latest tag'))} <code>${escapeHtml(preview.latestTag || '—')}</code> · ${counts} · <code>ci-ok ${escapeHtml(preview.ciOk)}</code></p>`
    if (!preview.eligible) {
      return `<div class="list-row" data-release-dispatch><div class="list-main"><strong>${escapeHtml(t('一键发布当前不可用', 'One-click release is not available'))}</strong><small>${facts}</small><small>${escapeHtml(preview.reason)}</small></div><div class="row"><span class="badge busy">${escapeHtml(t('不可用', 'blocked'))}</span></div></div>`
    }
    const confirm = `RELEASE ${preview.nextVersion}`
    return `<div class="list-row" data-release-dispatch><div class="list-main"><strong>${escapeHtml(t(`发布 v${preview.nextVersion}`, `Release v${preview.nextVersion}`))}</strong><small>${facts}</small><small>${escapeHtml(t('只创建发布 PR；tag 与 publish 仍走现有门禁。不会部署或重启服务。', 'Creates the release pull request only; tagging and publishing stay on the existing gates. It does not deploy or restart the service.'))}</small><form method="post" action="/admin/release" class="row" data-release-dispatch-form>${csrf(viewer)}<label class="fine">${escapeHtml(t('输入确认', 'Type to confirm'))} <code>${escapeHtml(confirm)}</code> <input name="confirm" type="text" autocomplete="off" required /></label><button class="btn" type="submit">${escapeHtml(t('创建发布 PR', 'Create release PR'))}</button></form></div><div class="row"><span class="badge good">${escapeHtml(t('可用', 'ready'))}</span></div></div>`
  })()
  const releaseCard = `<section class="sub" id="release">
    <div class="row between">
      <div>
        <h2>${escapeHtml(t('发布与部署', 'Release & deployment'))}</h2>
        ${releaseFactsLine}
        ${releaseTimeline === '' ? '' : `<p class="fine" data-release-timeline>${escapeHtml(releaseTimeline)}</p>`}
      </div>
      <div class="row">
        ${releaseStatus === null ? '' : `<span class="badge ${releaseTone}">${escapeHtml(chainLabel)}</span>`}
        ${releaseStatus === null || releaseStatus.releaseUrl === '' ? '' : `<a class="link" href="${escapeHtml(releaseStatus.releaseUrl)}" target="_blank" rel="noreferrer">${escapeHtml(t('GitHub Release', 'GitHub Release'))}</a>`}
      </div>
    </div>
    ${releaseDetails}
    ${releaseDispatchBlock}
  </section>`

  // The console can only show what the writer leaves on disk: a copy and its
  // manifest. A run that fails writes nothing, so "the night was good" is never
  // claimed here - the card reports staleness and a manifest that no longer
  // matches instead (the drill records no verdict yet, so that row says so).
  const backupSize = (bytes: number): string => {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
    return `${bytes} B`
  }
  const backupHours = (hours: number): string => `${Math.round(hours)} ${t('小时', 'hours')}`
  const manifestText = (copy: BackupCopyStatus): string => {
    switch (copy.manifest) {
      case 'matches':
        return t('相符（大小与 sha256 一致）', 'matches (size and sha256)')
      case 'differs':
        return copy.manifestDetail === 'size' ? t('不符（大小）', 'differs (size)') : t('不符（sha256）', 'differs (sha256)')
      case 'not-checked':
        return t(`未检查（副本大于 ${Math.round(SHA256_MAX_BYTES / (1024 * 1024))} MiB）`, `not checked (copy above ${Math.round(SHA256_MAX_BYTES / (1024 * 1024))} MiB)`)
      case 'size-only':
        return t('大小相符，未核对 sha256（只核对最新副本）', 'size matches, sha256 not checked (only the newest copy is hashed)')
      case 'missing':
        return t('缺失', 'missing')
      default:
        return t('无法读取', 'unreadable')
    }
  }
  const newest = backup.newest
  const freshness = newest === null || newest.ageHours === null
    ? t('无从判断', 'nothing to judge')
    : backup.stale
      ? t(`${backupHours(newest.ageHours)}，超过预期的 ${backup.expectedHours} 小时`, `${backupHours(newest.ageHours)}, older than the expected ${backup.expectedHours} hours`)
      : t(`${backupHours(newest.ageHours)}，在预期的 ${backup.expectedHours} 小时以内`, `${backupHours(newest.ageHours)}, within the expected ${backup.expectedHours} hours`)
  const copyCount = backup.copies.length === 1 ? t('1 个副本', '1 copy') : t(`${backup.copies.length} 个副本`, `${backup.copies.length} copies`)
  const encryptedCount = backup.encrypted === 0
    ? null
    : backup.encrypted === 1
      ? t('1 个加密副本', '1 encrypted copy')
      : t(`${backup.encrypted} 个加密副本`, `${backup.encrypted} encrypted copies`)
  // One sentence per kind of fact, so a copy that was never compared is never
  // summed into "does not match": only `differs` counts a contradiction. A
  // missing manifest is a fact worth a clause, not a row per legacy copy;
  // sha256 is only read on the newest copy, so it is not a warning for the rest.
  const differingText = backup.differing === 1
    ? t('1 个与清单不符', '1 differs from its manifest')
    : t(`${backup.differing} 个与清单不符`, `${backup.differing} differ from their manifest`)
  const unmanifested = backup.copies.filter((copy) => copy.manifest === 'missing').length
  const copyAgreement = backup.copies.length === 0
    ? t('没有副本可核对', 'nothing to check')
    : [
        backup.differing === 0 ? t('没有副本与清单不符', 'no copy differs from its manifest') : differingText,
        unmanifested === 0 ? null : t(`${unmanifested} 个没有清单`, `${unmanifested} without a manifest`),
      ].filter((part): part is string => part !== null).join(' · ')
  // Only a copy a manifest contradicts, or one whose manifest cannot be read,
  // is a row. Size-only and legacy copies are summarised above: listing every
  // one of them buried the two states an operator can act on.
  const problemRows = backup.copies
    .filter((copy) => copy.manifest === 'differs' || copy.manifest === 'unreadable')
    .map((copy) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(copy.name)}</strong><small>${escapeHtml(manifestText(copy))} · ${escapeHtml(backupSize(copy.sizeBytes))} · ${escapeHtml(humanTimeShort(copy.createdAt))}</small></div></div>`)
    .join('')
  const copiesLine = [copyCount, encryptedCount, copyAgreement]
    .filter((part): part is string => part !== null)
    .join(' · ')
  // #692: the same scan the dry run prints, read-only. The number is what the
  // next run with the configured counts would take, never a record of a delete:
  // this tip has no `--apply`, so the card says "dry run" beside it. A scan that
  // failed says so and keeps the configured counts, so the operator still sees
  // the policy on the page that reports the broken directory.
  const keep = expiry?.keep ?? { plaintext: config.backup.keepPlaintext, encrypted: config.backup.keepEncrypted }
  const keepText = t(`保留 ${keep.plaintext} 明文 / ${keep.encrypted} 加密`, `keep ${keep.plaintext} plaintext / ${keep.encrypted} encrypted`)
  const expiredText = expiry === null
    ? `${t(`扫描失败：${expiryError ?? 'unknown'}`, `scan failed: ${expiryError ?? 'unknown'}`)} · ${keepText}`
    : `${expiry.expiredCopies === 1 ? t('1 (试运行)', '1 (dry run)') : t(`${expiry.expiredCopies} (试运行)`, `${expiry.expiredCopies} (dry run)`)} · ${keepText}`
  // #463: a drill that did not prove the copy's encrypted columns may not read
  // as an unqualified success. The `ok` word carries the qualification and the
  // next row names the check as its own state, so the green and the skipped
  // cannot share one reading. A `fail` or `not-reached` renders as a failure
  // even beside a malformed or older `ok: true`: the card trusts the field it
  // renders, and only a check that ran and passed earns a bare `ok`.
  const drillOkText = (): string => {
    if (drill === null) return ''
    if (!drill.ok) return t('失败', 'failed')
    if (drill.columnCheck === 'pass') return t('成功', 'ok')
    if (drill.columnCheck === 'skipped') return t('成功（列检查未运行）', 'ok (column check not run)')
    if (drill.columnCheck === 'fail') return t('失败（列检查失败）', 'failed (column check failed)')
    if (drill.columnCheck === 'not-reached') return t('失败（列检查未到达）', 'failed (column check not reached)')
    return t('成功（列检查未记录）', 'ok (column check not recorded)')
  }
  const drillColumnText = (): string => {
    if (drill === null) return ''
    const zh = drill.columnErrors.length === 0 ? '' : `（${drill.columnErrors.join('；')}）`
    const en = drill.columnErrors.length === 0 ? '' : ` (${drill.columnErrors.join('; ')})`
    if (drill.columnCheck === 'pass') return t('列检查：通过', 'column check: passed')
    if (drill.columnCheck === 'skipped') return t('列检查：未运行（未提供密钥）', 'column check: not run (no key given)')
    if (drill.columnCheck === 'not-reached') return t('列检查：未到达（本次运行在检查前失败）', 'column check: not reached (the run failed before it)')
    if (drill.columnCheck === 'fail') return t(`列检查：失败${zh}`, `column check: failed${en}`)
    return t('列检查：未记录', 'column check: not recorded')
  }
  const drillText = drill === null
    ? t('没有记录', 'none recorded')
    : `${humanTimeShort(drill.at)} · ${drillOkText()}${drill.detail === null ? '' : ` · ${drill.detail}`}`
  const backupCard = `<section class="sub" id="backups">
    <h2>${escapeHtml(t('备份', 'Backups'))}</h2>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('最新副本', 'Newest copy'))}</strong><small>${newest === null ? escapeHtml(t('还没有记录备份副本', 'No backup copy recorded yet')) : `${escapeHtml(newest.name)} · ${escapeHtml(backupSize(newest.sizeBytes))} · ${escapeHtml(humanTimeShort(newest.createdAt))}`}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('新鲜度', 'Freshness'))}</strong><small>${escapeHtml(freshness)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('副本数', 'Copies'))}</strong><small>${escapeHtml(copiesLine)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('过期副本', 'Expired copies'))}</strong><small>${escapeHtml(expiredText)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('最新副本的清单', 'Newest manifest'))}</strong><small>${newest === null ? escapeHtml('—') : escapeHtml(manifestText(newest))}</small></div></div>
      ${problemRows}
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('恢复演练', 'Restore drill'))}</strong><small>${escapeHtml(drillText)}</small></div></div>
      ${drill === null ? '' : `<div class="list-row"><div class="list-main"><strong>${escapeHtml(t('列检查', 'Column check'))}</strong><small>${escapeHtml(drillColumnText())}</small></div></div>`}
    </div>
    <p class="muted">${escapeHtml(t('只读：本卡片列出备份目录并核对清单，不会打开正在备份的数据库，也没有备份、恢复或删除按钮。', 'Read-only: this card lists the backup directory and checks the manifests. It never opens the database being backed up, and carries no backup, restore or delete control.'))} ${escapeHtml(t('只列出真正不符或无法读取的副本；旧副本只按大小核对，sha256 只核对最新副本。', 'Only copies that differ or cannot be read are listed; older copies are compared by size, and sha256 only on the newest.'))}${newest === null ? ` ${escapeHtml(t('在主机上运行', 'Run'))} <code>npm run db:backup</code> ${escapeHtml(t('后，下一份副本会出现在这里。', 'on the host; the next copy appears here.'))}` : ''}</p>
  </section>`
  // #281: the operator surface for the windows `pruneOldData` enforces. The
  // count is what the configured window would delete right now, read through the
  // same predicate the scheduler runs; the card is read-only and names a
  // fallback window as `default` so a configured number cannot be mistaken for
  // the built-in one.
  const retentionRows = input.retention ?? []
  const retentionLabel = (id: string): string => {
    const timed = RETENTION_CLASSES.find((entry) => entry.id === id)
    if (timed !== undefined) return locale === 'zh' ? timed.label[0] : timed.label[1]
    if (id === RETENTION_SETTINGS_CLASS.id) return locale === 'zh' ? RETENTION_SETTINGS_CLASS.label[0] : RETENTION_SETTINGS_CLASS.label[1]
    const idle = RETENTION_IDLE_TABLES.find((entry) => entry.id === id)
    return idle === undefined ? id : locale === 'zh' ? idle.label[0] : idle.label[1]
  }
  const retentionCard = `<section class="sub" id="retention">
    <div class="row between">
      <h2>${escapeHtml(t('数据保留', 'Data retention'))}</h2>
      <span class="fine">${escapeHtml(t('只读预览', 'read-only preview'))}</span>
    </div>
    <div class="list">
      ${retentionRows.map((row) => {
        const window = row.days === null
          ? escapeHtml(row.state ?? t('每个前缀各自窗口', 'one window per prefix'))
          : `${escapeHtml(t(`${row.days} 天`, `${row.days} days`))}${row.configured ? '' : ` <span class="badge">${escapeHtml(t('默认', 'default'))}</span>`}`
        const count = row.count === null ? `<span class="muted">${escapeHtml(t('不适用', 'not applicable'))}</span>` : `<strong>${escapeHtml(String(row.count))}</strong>`
        return `<div class="list-row"><div class="list-main"><strong>${escapeHtml(retentionLabel(row.id))}</strong><small>${window}</small></div><div class="row">${count}</div></div>`
      }).join('')}
    </div>
    <p class="muted">${escapeHtml(t('只读：窗口来自配置，未配置时是内置默认值（标为 default）。在主机的数据库副本上运行 node scripts/retention.mjs --dry-run --days N，可以在改动窗口前预览任意 N 天会删除多少行。', 'Read-only: the windows come from config, and an unset one is the built-in default (marked default). Run node scripts/retention.mjs --dry-run --days N against a host database to preview any N before changing a window.'))}</p>
  </section>`
  // #317: the stop route reports its result once in a redirect notice, and a
  // reload drops that line.
  // The record is read fresh per request, so the banner states who stopped the
  // platform, when and why on every render. A corrupt row parses to three empty
  // strings: it is still a stop, so it says so and never shows a blank operator
  // as if it were a fact.
  const stop = input.platformStop ?? null
  const stopBanner = stop === null
    ? ''
    : (() => {
        const unreadable = stop.at === '' && stop.by === '' && stop.reason === ''
        const facts = unreadable
          ? `<li>${escapeHtml(t('停机记录无法读取，平台仍按停止处理。', 'The stop record cannot be read; the platform stays stopped.'))}</li>`
          : [
              `<li>${escapeHtml(t('操作者：', 'Operator: '))}<b>@${escapeHtml(stop.by === '' ? '—' : stop.by)}</b></li>`,
              `<li>${escapeHtml(t('时间：', 'Time: '))}${stop.at === '' ? escapeHtml('—') : `<time datetime="${escapeHtml(stop.at)}">${escapeHtml(humanTimeShort(stop.at))}</time>`}</li>`,
              `<li>${escapeHtml(t('原因：', 'Reason: '))}${stop.reason === '' ? escapeHtml(t('未给出原因', 'no reason given')) : escapeHtml(stop.reason)}</li>`,
            ].join('')
        return `<div class="banner bad" data-platform-stopped role="status">
    <strong>${escapeHtml(t('平台已停止。', 'Platform is stopped.'))}</strong>
    <ul>${facts}</ul>
    <form method="post" action="/admin/platform/resume" class="row">${csrf(viewer)}<button class="btn btn-danger" type="submit">${escapeHtml(t('恢复平台', 'Resume platform'))}</button></form>
  </div>`
      })()
  const releaseShort = releaseStatus === null
    ? t('未记录', 'not recorded')
    : !releaseArtifactsOk
      ? t('未完成', 'incomplete')
      : running?.state === 'ok' ? t('正常', 'ok') : t('不一致', 'differs')
  const backupShort = newest === null ? t('无副本', 'none') : backup.stale ? t('过期', 'stale') : t('正常', 'fresh')
  const adminSummary = `<div class="admin-summary">
    <a href="#pending"><strong>${pending.length}</strong><span>${escapeHtml(t('待审批', 'Pending'))}</span></a>
    <a href="#users"><strong>${users.length}</strong><span>${escapeHtml(t('用户', 'Users'))}</span></a>
    <a href="#jobs"><strong>${jobsTotal}</strong><span>${escapeHtml(t('任务', 'Jobs'))}</span></a>
    ${showAudit ? `<a href="#audit"><strong>${auditTotal}</strong><span>${escapeHtml(t('审计', 'Audit'))}</span></a>` : ''}
    <a href="#release"><strong>${escapeHtml(releaseShort)}</strong><span>${escapeHtml(t('发布', 'Release'))}</span></a>
    <a href="#backups"><strong>${escapeHtml(backupShort)}</strong><span>${escapeHtml(t('备份', 'Backups'))}</span></a>
  </div>`
  const body = `${stopBanner}<header class="page-head">
    <div class="eyebrow">${escapeHtml(t('管理', 'Admin'))}</div>
    <h1>${escapeHtml(t('管理控制台', 'Admin console'))}</h1>
    <p class="muted">${escapeHtml(t(`申请邮件发往 ${config.mail.adminEmail}；这里的操作会写审计日志。`, `Applications are mailed to ${config.mail.adminEmail}; actions here are written to the audit log.`))} · ${escapeHtml(t('当前身份：', 'Role: '))}${escapeHtml(roleLabel(t, viewer.user.role))}</p>
    ${superadmin ? `<form method="post" action="/admin/simulation" class="row">${csrf(viewer)}<input type="hidden" name="enable" value="${preview ? '0' : '1'}" /><input type="hidden" name="returnTo" value="/admin" /><button class="link" type="submit">${escapeHtml(preview ? t('退出用户视图预览', 'Exit user preview') : t('预览用户视图', 'Preview the user view'))}</button></form>` : ''}
    ${adminSummary}
  </header>
  <nav class="section-nav" aria-label="${escapeHtml(t('页面导航', 'Section navigation'))}">
    <a href="#pending" data-allow-overflow>${escapeHtml(t('待审批', 'Pending'))}</a>
    <a href="#users" data-allow-overflow>${escapeHtml(t('用户', 'Users'))}</a>
    <a href="#jobs" data-allow-overflow>${escapeHtml(t('任务', 'Jobs'))}</a>
    ${showAudit ? `<a href="#audit" data-allow-overflow>${escapeHtml(t('审计', 'Audit'))}</a>` : ''}
    <a href="#maintenance" data-allow-overflow>${escapeHtml(t('维护', 'Maintenance'))}</a>
    <a href="#release" data-allow-overflow>${escapeHtml(t('发布', 'Release'))}</a>
    <a href="#backups" data-allow-overflow>${escapeHtml(t('备份', 'Backups'))}</a>
    <a href="#retention" data-allow-overflow>${escapeHtml(t('数据保留', 'Retention'))}</a>
    <a href="#operations" data-allow-overflow>${escapeHtml(t('运维', 'Operations'))}</a>
  </nav>
  <section class="card" id="users">
    <section class="sub" id="pending">
    <h2>${escapeHtml(t('待审批', 'Pending'))} <small class="count">${pending.length}</small></h2>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('用户', 'User'))}</th><th>${escapeHtml(t('申请时间', 'Applied'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th></th></tr></thead><tbody>${pendingRows}</tbody></table></div>
    </section>
    <h2>${escapeHtml(t('用户', 'Users'))} <small class="count">${users.length}</small></h2>
    <div class="table-scroll"><table class="admin-users-table table-cards table-priority" id="admin-users-table" aria-label="${escapeHtml(t('用户', 'Users'))}"><thead><tr><th>${escapeHtml(t('登录名', 'Login'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('角色', 'Role'))}</th><th>${escapeHtml(t('额度', 'Quota'))}</th><th data-priority="low">${escapeHtml(t('已用', 'Used'))}</th><th data-priority="low">${escapeHtml(t('活动', 'Activity'))}</th><th>${escapeHtml(t('调整', 'Adjust'))}</th></tr></thead><tbody>${userRows}</tbody></table></div>
  </section>
  <section class="card" id="jobs">
    <div class="row between"><h2>${escapeHtml(t('最近任务', 'Recent jobs'))} <small class="count">${jobsTotal}</small></h2><span class="fine">${escapeHtml(t('每页 10 条', '10 per page'))}</span></div>
    ${jobTable(locale, jobs, { body: t('这里汇总所有用户的任务；还没有任何一条。', 'Jobs from every user are collected here; there are none yet.'), action: { href: '/admin#users', label: t('查看用户', 'View users') } }, { id: 'admin-jobs-table', name: t('最近任务', 'Recent jobs') })}
    ${pager('/admin', 'jobsPage', jobsPage, jobsTotal, perPage, t, showAudit ? { auditPage } : {})}
  </section>
  ${showAudit ? `<section class="card" id="audit">
    <div class="row between"><h2>${escapeHtml(t('审计', 'Audit'))} <small class="count">${auditTotal}</small></h2><span class="fine">${escapeHtml(t('每页 10 条', '10 per page'))}</span></div>
    <div class="table-scroll"><table class="table-cards table-priority" id="audit-table" aria-label="${escapeHtml(t('审计', 'Audit'))}"><thead><tr><th>${escapeHtml(t('时间', 'Time'))}</th><th>${escapeHtml(t('动作', 'Action'))}</th><th>${escapeHtml(t('操作者', 'Actor'))}</th><th data-priority="low">${escapeHtml(t('详情', 'Detail'))}</th></tr></thead><tbody>${auditRows(locale, audit, usersById, hideActor)}</tbody></table></div>
    ${pager('/admin', 'auditPage', auditPage, auditTotal, perPage, t, { jobsPage })}
  </section>` : ''}
  <section class="card" id="maintenance">
  ${releaseCard}
  ${backupCard}
  ${retentionCard}
  </section>
  <section class="card" id="operations">
    <div class="row between"><h2>${escapeHtml(t('运维工具', 'Operations'))}</h2><span class="fine">${escapeHtml(t('独立运维页面', 'separate operator pages'))}</span></div>
    <div class="admin-modules">
      ${superadmin ? `<a class="admin-module" href="/admin/metrics"><strong>${escapeHtml(t('产品指标', 'Product metrics'))}</strong><small>${escapeHtml(t('用户、任务、成本、失败分类和告警。', 'Users, jobs, cost, failure breakdown and alerts.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
      <a class="admin-module" href="/admin/product"><strong>${escapeHtml(t('产品回路', 'Product loop'))}</strong><small>${escapeHtml(t('漏斗、耗时、人工救援、回流和证据完整度，全部是聚合值。', 'Funnel, durations, human rescues, returning repositories and evidence completeness, all aggregate.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
      <a class="admin-module" href="/admin/webhooks"><strong>${escapeHtml(t('入站 Webhook 投递', 'Inbound webhook deliveries'))}</strong><small>${escapeHtml(t('GitHub 推送事件的处理记录、失败重试和详情。', 'Inbound GitHub webhook deliveries: records, retries and detail.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
      <a class="admin-module" href="/admin/notifications"><strong>${escapeHtml(t('通知发件箱', 'Notification outbox'))}</strong><small>${escapeHtml(t('待发送、已送达、重试、结果未知和受阻的通知。', 'Queued, delivered, retrying, unknown and blocked notifications.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>` : ''}
      <a class="admin-module" href="/admin/deployments"><strong>${escapeHtml(t('部署与漂移', 'Deployments and drift'))}</strong><small>${escapeHtml(t('已记录的部署、漂移、canary 和回滚计划。', 'Recorded deployments, drift, canary and rollback plans.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
      <a class="admin-module" href="/admin/search"><strong>${escapeHtml(t('审计与任务', 'Audit and jobs'))}</strong><small>${escapeHtml(t('按用户、状态、类型和时间筛选并导出任务/审计。', 'Filter and export jobs/audit by user, status, kind and time.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
      <a class="admin-module" href="/admin/trials"><strong>${escapeHtml(t('试用预览', 'Preview trials'))}</strong><small>${escapeHtml(t('试用到期状态、可转化账号和清理记录。', 'Trial expiry state, eligible accounts and purge records.'))}</small><span class="admin-module-go">${escapeHtml(t('打开', 'Open'))} →</span></a>
    </div>
  </section>`
  return layout({ title: t('管理', 'Admin'), viewer, body, config, locale, path: '/admin', active: 'admin', notice, error, release })
}

export function approvalPage(input: { config: Config; locale: Locale; user: UserRow; action: 'approve' | 'reject'; token: string; error?: string }): string {
  const { config, locale, user, action, token, error } = input
  const t = translator(locale)
  const verb = action === 'approve' ? t('批准', 'Approve') : t('拒绝', 'Reject')
  // #1088: the approver reads the instant the queue orders by. An account is
  // created at the first sign-in and can apply days later, so the creation time
  // is only the fallback for rows that predate `application_submitted_at`.
  const appliedAt = user.application_submitted_at ?? user.created_at
  const body = `<section class="card narrow">
    <div class="eyebrow">${escapeHtml(t('申请审批', 'Application review'))}</div>
    <h1>${escapeHtml(t(`${verb} @${user.login} 的申请？`, `${verb} @${user.login}'s application?`))}</h1>
    <p>${escapeHtml(user.name ?? '')} · ${escapeHtml(user.email ?? t('未公开邮箱', 'No public email'))} · <a href="https://github.com/${escapeHtml(user.login)}" target="_blank" rel="noreferrer">GitHub</a></p>
    <p class="muted">${escapeHtml(t(`申请时间 ${humanTimeShort(appliedAt)}。这个链接只能使用一次。`, `Applied ${humanTimeShort(appliedAt)}. This link can be used once.`))}</p>
    <form method="post" action="/approve/${escapeHtml(token)}">
      <button class="btn ${action === 'reject' ? 'btn-danger' : ''}" type="submit">${escapeHtml(verb)}</button>
      <a class="btn btn-ghost" href="/admin">${escapeHtml(t('去 Admin', 'Open Admin'))}</a>
    </form>
  </section>`
  return layout({ title: `${verb}`, body, config, locale, path: `/approve/${token}`, error })
}

// #469: an error page answers two questions it used to leave out — what the reply
// actually was, and what this viewer can do about it. The status is the one the
// route already replied with; the recovery follows the viewer, so a signed-in
// person returns to the console instead of the landing page. A 429 or a 5xx gets
// no derived action: signing in cannot change that answer, and a 5xx keeps its
// report form instead.
export function errorPage(
  config: Config,
  viewer: Viewer | null,
  status: number,
  title: string,
  message: string,
  locale: Locale = 'zh',
  action?: { href: string; label: string },
  report?: { ref: string },
): string {
  const t = translator(locale)
  const localizedTitle = localizeMessage(locale, title) ?? title
  const localizedMessage = localizeMessage(locale, message) ?? message
  const viewerRemedy = status === 401 || status === 403 || status === 404
  const recovery = action ?? (viewerRemedy
    ? viewer === null
      ? { href: '/auth/github', label: t('使用 GitHub 登录', 'Sign in with GitHub') }
      : { href: '/dashboard', label: t('回到控制台', 'Back to dashboard') }
    : undefined)
  const actionHtml = recovery === undefined ? '' : `<a class="btn" href="${escapeHtml(recovery.href)}">${escapeHtml(recovery.label)}</a>`
  // The page doubles as the "report sent" confirmation on a 2xx, so the code is
  // only shown when there is an error to name.
  const statusHtml = status < 400 ? '' : `<div class="eyebrow">${escapeHtml(t(`错误 ${status}`, `Error ${status}`))}</div>`
  // #786: only an unexpected 5xx carries a ref. One click posts the ref; the
  // report contains no request body, query, cookie or token.
  const reportHtml = report === undefined ? '' : `<form method="post" action="/errors/${escapeHtml(report.ref)}/report" class="form">
      <p class="fine">${escapeHtml(t('报告只包含错误类型、消息、脱敏后的堆栈、页面、版本和时间；不包含请求体、query、cookie、token 或完整邮箱。', 'The report includes only the error type, message, redacted stack, page, version and time; not the request body, query, cookies, tokens or a full email address.'))}</p>
      <label class="check"><input type="checkbox" name="consent" value="1" required /> ${escapeHtml(t('我已知晓并授权 Fledge 平台读取这些失败数据用于定位问题。', 'I understand and authorize Fledge to read this failure data to diagnose the problem.'))}</label>
      ${viewer === null ? '' : `<label class="check"><input type="checkbox" name="publish" value="1" /> ${escapeHtml(t('我同意 Fledge 在公开 GitHub issue 中 @ 我的账号，并引用脱敏后的摘要。', 'I agree Fledge may @ my GitHub account in a public issue with a sanitized summary.'))}</label>`}
      <button class="btn" type="submit">${escapeHtml(t('报告给开发者', 'Report to the maintainer'))}</button>
    </form>`
  return layout({
    title: status < 400 ? localizedTitle : `${status} · ${localizedTitle}`,
    viewer,
    config,
    locale,
    path: '/',
    body: `<section class="card narrow" data-status="${status}">${statusHtml}<h1>${escapeHtml(localizedTitle)}</h1><p>${escapeHtml(localizedMessage)}</p><div class="actions">${actionHtml}<a class="btn btn-ghost" href="/">${escapeHtml(t('回首页', 'Back home'))}</a></div>${reportHtml}</section>`,
  })
}

export function applyPage(input: { config: Config; locale: Locale; viewer: Viewer; notice?: string; error?: string }): string {
  const { config, locale, viewer, notice, error } = input
  const t = translator(locale)
  const agreements = agreementContent(locale)
  const body = `<section class="card narrow">
    <div class="eyebrow">${escapeHtml(t('访问申请', 'Access request'))}</div>
    <h1>${escapeHtml(t('申请访问', 'Request access'))}</h1>
    <p>${escapeHtml(t(`@${viewer.user.login}，你的 GitHub 身份已确认。提交前请阅读并签署下面的两份文件；提交后不能重复提交，可以在状态页查看排队位置和审批结果。`, `@${viewer.user.login}, your GitHub identity is confirmed. Read and sign the two documents below before submitting. After submitting you cannot apply again; the status page shows your queue position and the decision.`))}</p>
    <p class="fine">${escapeHtml(t('此申请只覆盖 Fledge；FlyBot、Bot Social 和 ScienceDiscovery 需要各自授权。', 'This application covers Fledge only; FlyBot, Bot Social and ScienceDiscovery each require their own authorization.'))}</p>
    <div class="flow">
      <div class="flow-step"><span>01 / GitHub</span><b>${escapeHtml(t('登录', 'Sign in'))}</b><small>${escapeHtml(t('已完成', 'Done'))}</small></div>
      <div class="flow-step"><span>02 / Agreements</span><b>${escapeHtml(t('签署', 'Sign'))}</b><small>${escapeHtml(t('免责声明 + 信息安全', 'Disclaimer + security'))}</small></div>
      <div class="flow-step"><span>03 / Queue</span><b>${escapeHtml(t('排队', 'Queue'))}</b><small>${escapeHtml(t('管理员审批', 'Admin review'))}</small></div>
      <div class="flow-step"><span>04 / Service</span><b>${escapeHtml(t('进入', 'Enter'))}</b><small>${escapeHtml(t('获得访问', 'Access granted'))}</small></div>
    </div>
    <div class="agreement">
      <h2>${escapeHtml(agreements.disclaimerTitle)}</h2>
      ${agreementHtml(agreements.disclaimerText)}
      <h2>${escapeHtml(agreements.securityTitle)}</h2>
      ${agreementHtml(agreements.securityText)}
    </div>
    <form method="post" action="/apply" class="form">
      ${csrf(viewer)}
      <label>${escapeHtml(t('签署：输入你的 GitHub 登录名', 'Signature: enter your GitHub username'))} <code>${escapeHtml(viewer.user.login)}</code>
        <input name="signature" placeholder="${escapeHtml(viewer.user.login)}" required autocomplete="off" />
      </label>
      <label class="check"><input type="checkbox" name="disclaimer" value="1" required /> ${escapeHtml(t(`我已阅读并同意《${agreements.disclaimerTitle}》`, `I have read and agree to the ${agreements.disclaimerTitle}.`))}</label>
      <label class="check"><input type="checkbox" name="security" value="1" required /> ${escapeHtml(t(`我已阅读并同意《${agreements.securityTitle}》`, `I have read and agree to the ${agreements.securityTitle}.`))}</label>
      <button class="btn" type="submit">${escapeHtml(t('签署并提交申请', 'Sign and submit'))}</button>
      <p class="fine">${escapeHtml(t('提交即表示以上签名与勾选对应当前 GitHub 身份；平台会记录签署时间、IP 和 User-Agent。', 'Submitting confirms that the signature and checkboxes apply to this GitHub identity; the platform records the signing time, IP and User-Agent.'))}</p>
    </form>
  </section>`
  return layout({ title: t('申请访问', 'Request access'), viewer, body, config, locale, path: '/apply', notice, error })
}

export function applicationStatusPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  position: number | null
  total: number
  notice?: string
  error?: string
  mailFailed?: boolean
}): string {
  const { config, locale, viewer, position, total, notice, error } = input
  const t = translator(locale)
  const rejected = viewer.user.status === 'rejected'
  const submitted = viewer.user.application_submitted_at
  const queue = position === null ? '—' : `#${position}`
  // #472 slice 3: the mail failure is a page-level message; the stack owns its
  // severity, region and dismiss control.
  const pageMessages: PageNotification[] = []
  if (input.mailFailed === true && !rejected) {
    pageMessages.push({
      level: 'error',
      key: 'approval-mail-failed',
      text: t('审批邮件未送达管理员：SMTP 发送失败。管理员可以在 /admin 的待审批列表里重新发送，你的排队位置不受影响。', 'The approval mail did not reach the administrator: the SMTP send failed. An admin can resend it from the pending list on /admin; your queue position is unchanged.'),
    })
  }
  const body = `<section class="card narrow">
    <div class="eyebrow">${escapeHtml(rejected ? t('申请已结束', 'Application closed') : t('等待审批', 'Waiting for approval'))}</div>
    <h1>${escapeHtml(rejected ? t('申请未通过', 'Application not approved') : t('申请已提交，正在排队', 'Application submitted; you are in the queue'))}</h1>
    <p>${escapeHtml(t(`@${viewer.user.login}，${rejected ? '这次申请没有通过。如果情况有变化，请联系管理员；不要重复提交。' : '管理员审批后会发邮件通知，本页每 10 秒自动刷新。不要重复提交申请。'}`, `@${viewer.user.login}, ${rejected ? 'this application was not approved. If your situation changes, contact the administrator; do not submit again.' : 'you will receive email after the administrator reviews it. This page refreshes every 10 seconds. Do not submit again.'}`))}</p>
    <p class="fine">${escapeHtml(t('Fledge 的审批只覆盖 Fledge；FlyBot、Bot Social 和 ScienceDiscovery 需要各自的授权。', 'Fledge approval covers Fledge only; FlyBot, Bot Social and ScienceDiscovery each require their own authorization.'))}</p>
    <div class="flow">
      <div class="flow-step"><span>01 / GitHub</span><b>${escapeHtml(t('登录', 'Sign in'))}</b><small>${escapeHtml(t('已完成', 'Done'))}</small></div>
      <div class="flow-step"><span>02 / Agreements</span><b>${escapeHtml(t('签署', 'Sign'))}</b><small>${escapeHtml(viewer.user.disclaimer_name ?? t('已签署', 'Signed'))}</small></div>
      <div class="flow-step"><span>03 / Queue</span><b>${escapeHtml(rejected ? t('已结束', 'Closed') : t('排队中', 'In queue'))}</b><small>${escapeHtml(rejected ? t('未通过', 'Not approved') : t(`位置 ${queue} / ${total}`, `Position ${queue} / ${total}`))}</small></div>
      <div class="flow-step"><span>04 / Service</span><b>${escapeHtml(t('进入', 'Enter'))}</b><small>${escapeHtml(rejected ? t('需要管理员重新开启', 'The administrator must reopen it') : t('审批通过后', 'After approval'))}</small></div>
    </div>
    <div class="quota-card card">
      <div>
        <div class="eyebrow">${escapeHtml(t('排队位置', 'Queue position'))}</div>
        <div class="quota-big"><span data-queue-position>${escapeHtml(queue)}</span><small> / ${total} ${escapeHtml(t('待审批', 'pending'))}</small></div>
        <p class="muted">${escapeHtml(t('提交时间', 'Submitted'))} ${escapeHtml(humanTimeShort(submitted))} · ${escapeHtml(t('签署', 'Signed'))} ${escapeHtml(viewer.user.disclaimer_name ?? '—')}</p>
      </div>
    </div>
    ${rejected ? '' : `<p class="fine">${escapeHtml(t('管理员通常在一个工作日内处理。邮件可能进入垃圾箱；也可以回到本页查看状态。', 'The administrator usually reviews within one business day. Check your spam folder or return to this page for the status.'))}</p>`}
    <form method="post" action="/auth/logout">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('退出登录', 'Sign out'))}</button></form>
  </section>
  <script src="${assetUrl('/assets/application.js')}" defer></script>`
  return layout({ title: rejected ? t('申请未通过', 'Application not approved') : t('申请状态', 'Application status'), viewer, body, config, locale, path: '/apply/status', notice, error, notifications: pageMessages })
}

export function workspacePage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repos: RepoRow[]
  jobs: JobRow[]
  jobsTotal?: number
  activeJobs?: number
  questions?: InboxQuestion[]
  // #1104 review: the console reads the same per-repository fact the dashboard
  // does, so the quota banner does not tell an own-model account that its jobs
  // stopped and does not hide the pause from a mixed account. Absent means the
  // caller did not read the fact — the message that was there before it existed.
  platformFunded?: boolean
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repos, jobs, notice } = input
  const jobsTotal = input.jobsTotal ?? jobs.length
  const questions = input.questions ?? []
  const t = translator(locale)
  const quota = quotaView(viewer.user, config)
  // #472 slice 3: page-level messages are entries, not hand-written banners.
  // The stack owns their order, region and dismiss control.
  const pageMessages: PageNotification[] = []
  if (quota.exhausted && input.platformFunded !== false) {
    pageMessages.push(quotaExhaustedNotice(t))
  }
  const active = input.activeJobs ?? jobs.filter((job) => job.status === 'queued' || job.status === 'running').length
  const recent = jobs.slice(0, 10)
  const reposById = new Map(repos.map((repo) => [repo.id, `${repo.upstream_owner || repo.owner}/${repo.upstream_name || repo.name}`]))
  const repoBlock = repos.length === 0
    ? `<div class="empty">
        <p><strong>${escapeHtml(t('还没有仓库。', 'No repositories yet.'))}</strong> ${escapeHtml(t('添加第一个仓库后，工作区才会开始迭代。', 'Add your first repository and the workspace can start iterating.'))}</p>
        <a class="btn" href="/dashboard#add-repo">${escapeHtml(t('添加仓库', 'Add repository'))}</a>
      </div>`
    : `<div class="list">${repos
        .slice(0, 4)
        .map(
          (repo) => `<a class="list-row" href="/repos/${escapeHtml(repo.id)}">
            <div class="list-main">
              <strong>${escapeHtml(repo.upstream_owner || repo.owner)}/${escapeHtml(repo.upstream_name || repo.name)}</strong>
              <small>${repo.auto_iterate === 1 ? `${escapeHtml(t('自动工作', 'Auto work'))}` : escapeHtml(t('手动', 'Manual'))} · ${escapeHtml(t('上次运行', 'Last run'))} ${escapeHtml(humanTimeShort(repo.last_run_at))}${repo.is_fork === 1 ? ` · ${escapeHtml(t('fork', 'fork'))} ${escapeHtml(repo.fork_owner)}/${escapeHtml(repo.fork_name)}` : ''}</small>
            </div>
            <div class="list-meta">${badge(t, repo.last_status ?? 'idle')}${repo.reviewer_enabled === 1 ? ` <span class="badge">${escapeHtml(t('审核者', 'Reviewer'))}</span>` : ''}</div>
          </a>`,
        )
        .join('')}</div>
      ${repos.length > 4 ? `<p class="fine more-note"><a class="link fine-link" href="/dashboard">${escapeHtml(t(`查看其余 ${repos.length - 4} 个仓库`, `View the other ${repos.length - 4} repositories`))}</a></p>` : ''}`
  const initial = viewer.user.login.slice(0, 1).toUpperCase()
  const avatar = viewer.user.avatar_url === null || viewer.user.avatar_url === ''
    ? `<span class="workspace-avatar workspace-avatar-fallback" aria-hidden="true">${escapeHtml(initial)}</span>`
    : `<img class="workspace-avatar" src="${escapeHtml(viewer.user.avatar_url)}" alt="" width="56" height="56" />`
  const body = `<section class="workspace-hero">
    <div class="workspace-intro">
      <div class="workspace-user">
        ${avatar}
        <div>
          <div class="eyebrow">${escapeHtml(t('工作区', 'Workspace'))}</div>
          <h1>@${escapeHtml(viewer.user.login)}</h1>
          <p class="workspace-meta">${badge(t, viewer.user.status)} <span class="dot-sep">·</span> ${escapeHtml(t('加入于', 'Joined'))} ${escapeHtml(humanTimeShort(viewer.user.created_at))}</p>
        </div>
      </div>
      <p class="muted">${escapeHtml(t('管理仓库、任务和模型额度；需要完整列表时进入仓库页。', 'Manage repositories, jobs and model quota; open Repositories for the full list.'))}</p>
    </div>
    <div class="workspace-actions">
      <a class="btn" href="/dashboard#add-repo">${escapeHtml(t('添加仓库', 'Add repository'))}</a>
      <a class="btn btn-ghost" href="/search">${escapeHtml(t('搜索', 'Search'))}</a>
      <a class="btn btn-ghost" href="/settings">${escapeHtml(t('设置', 'Settings'))}</a>
      <a class="btn btn-ghost" href="${escapeHtml(config.services.docs)}" target="_blank" rel="noreferrer">${escapeHtml(t('文档', 'Docs'))}</a>
    </div>
  </section>
  ${inboxSection(locale, viewer, questions, '/console')}
  <section class="stats">
    <a class="stat" href="/dashboard"><span>${escapeHtml(t('仓库', 'Repositories'))}</span><strong>${repos.length}</strong><small>${escapeHtml(t('已接入', 'Connected'))}</small></a>
    <a class="stat" href="/dashboard"><span>${escapeHtml(t('进行中', 'In progress'))}</span><strong>${active}</strong><small>${escapeHtml(t('排队或运行', 'Queued or running'))}</small></a>
    <a class="stat" href="${questions.length === 0 ? '/dashboard' : '#inbox'}"><span>${escapeHtml(t('需要你处理', 'Needs your input'))}</span><strong>${questions.length}</strong><small>${escapeHtml(questions.length === 0 ? t('没有待回答问题', 'No open questions') : t('工作区正在等你', 'Workspace is waiting'))}</small></a>
    <a class="stat" href="/settings#model-providers"><span>${escapeHtml(t('平台额度', 'Platform quota'))}</span><strong>${quota.unlimited ? escapeHtml(t('不限额', 'Unlimited')) : quotaMoney(quota.remainingCny)}</strong><small>${escapeHtml(quota.unlimited ? t('用量仍会记录', 'usage is still recorded') : t(`剩余 / ${money(quota.initialCny)}`, `left of ${money(quota.initialCny)}`))}</small></a>
  </section>
  <section class="card">
    <div class="row between"><h2>${escapeHtml(t('仓库', 'Repositories'))}</h2><a class="link" href="/dashboard">${escapeHtml(t('管理全部', 'Manage all'))}</a></div>
    ${repoBlock}
  </section>
  <section class="card">
    <div class="row between"><h2>${escapeHtml(t('最近任务', 'Recent jobs'))}</h2><a class="link" href="/dashboard">${escapeHtml(t('查看全部', 'View all'))}</a></div>
    ${jobList(locale, recent, reposById, { body: t('在仓库页点“立即运行”创建第一个任务；每个任务只开一个 PR。', 'Run the first job from a repository page; each job opens at most one pull request.'), action: { href: '/dashboard', label: t('打开仓库', 'Open a repository') } })}
    ${jobsTotal > recent.length ? `<p class="fine more-note"><a class="link fine-link" href="/dashboard#jobs">${escapeHtml(t(`查看其余 ${jobsTotal - recent.length} 个任务`, `View the other ${jobsTotal - recent.length} jobs`))}</a></p>` : ''}
  </section>`
  return layout({ title: t('工作区', 'Workspace'), viewer, body, config, locale, path: '/console', active: 'console', notice, notifications: pageMessages })
}

export function messagePage(config: Config, title: string, message: string, viewer?: Viewer | null, locale: Locale = 'zh'): string {
  const t = translator(locale)
  const localizedTitle = localizeMessage(locale, title) ?? title
  const localizedMessage = localizeMessage(locale, message) ?? message
  return layout({
    title: localizedTitle,
    viewer,
    config,
    locale,
    path: '/',
    body: `<section class="card narrow"><h1>${escapeHtml(localizedTitle)}</h1><p>${escapeHtml(localizedMessage)}</p><a class="btn btn-ghost" href="/">${escapeHtml(t('回首页', 'Back home'))}</a></section>`,
  })
}

function priorityLevelLabel(t: Translate, level: string): string {
  if (level === 'P0') return t('持续损害、凭证泄露或故障', 'ongoing damage, credential exposure or an outage')
  if (level === 'P1') return t('核心目标被阻塞', 'the core goal is blocked')
  if (level === 'P2') return t('普通工作（默认）', 'ordinary work (default)')
  return t('非核心打磨', 'non-core polish')
}

// #373: the facts the block names, in the reader's language. The values
// themselves come from the pull request and are never translated. #793 adds the
// three body sections the decision needs and the model/role row from the job.
function changeStoryLabel(t: Translate, key: ChangeStoryFact['key']): string {
  if (key === 'whatChanged') return t('改动了什么', 'What changed')
  if (key === 'risks') return t('风险', 'Risks')
  if (key === 'ran') return t('运行了什么', 'Ran')
  if (key === 'alternatives') return t('考虑过的其他方案', 'Alternatives considered')
  if (key === 'uncertainty') return t('不确定性与残余风险', 'Uncertainty and residual risk')
  if (key === 'notVerified') return t('未验证', 'Not verified')
  if (key === 'attribution') return t('模型与角色', 'Model and role')
  return t('改动规模', 'Diff')
}

// #366 slice 1: the stored delta is data, so a row written by an older build or a
// hand-edited value renders nothing instead of failing the page.
function temporalLine(job: JobRow): string {
  if (typeof job.temporal_json !== 'string' || job.temporal_json === '') return ''
  try {
    const delta = JSON.parse(job.temporal_json) as TemporalDelta
    // A row can parse and still be unusable: the page only renders a delta whose
    // every field is the shape the summariser reads, so a hand-edited or older
    // row shows nothing instead of `undefined commits ahead`.
    if (typeof delta !== 'object' || delta === null) return ''
    if (delta.sinceSha !== null && typeof delta.sinceSha !== 'string') return ''
    if (!isTemporalStatus(delta.status)) return ''
    if (typeof delta.aheadBy !== 'number' || !Number.isFinite(delta.aheadBy)) return ''
    if (!Array.isArray(delta.mergedPrs) || !delta.mergedPrs.every((number) => typeof number === 'number')) return ''
    if (typeof delta.complete !== 'boolean') return ''
    return summariseDelta(delta)
  } catch {
    return ''
  }
}

export function jobPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repo: RepoRow
  job: JobRow
  // #369: the previous job of this repository that recorded a context bundle, so the page can say what changed since the policy the reader last saw.
  previousJob?: JobRow | null
  // #565: position and total are instance-wide counts, so the route hands over
  // the queue rather than a bare index. The ahead-list is the viewer's own
  // queued jobs only; a job owned by anybody else stays a count.
  queued?: JobRow[]
  viewerActive?: JobRow[]
  repoLabels?: Map<string, string>
  events?: JobEventRow[]
  postmortem?: PostmortemRow | null
  // #639: relations are explicit; the page lists them and offers one write.
  relations?: TaskRelationRow[]
  //: #379: the findings whose last report was this job, plus the job page line
  //: that names where a dismissed finding was dismissed.
  findings?: SecurityFindingRow[]
  // #373 slice 1: the "Why this change" block, read from the pull request; absent on a surface with no pull request to read.
  changeStory?: ChangeStory
  // #433 slice 2: the strategy this job recorded, plus the previous job's when the two hashes differ; absent on a caller that does not compute it.
  strategy?: JobStrategyView
  routing?: ReviewRoutingRow | null // #1397: read by the route; `null` = no row (explained), `undefined` = caller has no block (drawn as nothing)
  // #540: the revision this render saw and the key a double submit replays; absent on surfaces that cannot write (the admin support view).
  // #264: the merge command the review/merge card sends; absent on a read-only surface, which then renders the state without a control.
  merge?: { revision: number; idempotencyKey: string }
  // #264: the pull request's current tip, from the same cached read the change
  // story uses. Without it the card says it could not read the tip instead of
  // assuming the stored verdict still covers it.
  pullTip?: PullTip | null
  cancel?: { revision: number; idempotencyKey: string }
  pause?: { revision: number; idempotencyKey: string }
  execute?: { revision: number; idempotencyKey: string }
  resume?: { revision: number; idempotencyKey: string }
  retry?: { revision: number; idempotencyKey: string }
  supportMode?: boolean
  // #1040: the actor's role on this repository (`ownedRepo`'s own answer), not
  // `repo.repo_role`: that column declares Fledge's upstream access and stays
  // NULL on a connected repository. Absent on a surface that cannot write, which
  // draws no control.
  viewerRole?: 'maintainer' | 'developer' | 'viewer'
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repo, job, notice, error } = input
  const cancel = input.cancel
  const cancelHidden = cancel === undefined
    ? ''
    : `<input type="hidden" name="expected_revision" value="${cancel.revision}" /><input type="hidden" name="idempotency_key" value="${escapeHtml(cancel.idempotencyKey)}" />`
  const pause = input.pause
  const pauseHidden = pause === undefined
    ? ''
    : `<input type="hidden" name="expected_revision" value="${pause.revision}" /><input type="hidden" name="idempotency_key" value="${escapeHtml(pause.idempotencyKey)}" />`
  const executeHidden = commandHidden(input.execute)
  const resumeHidden = commandHidden(input.resume)
  const retryHidden = commandHidden(input.retry)
  const events = input.events ?? []
  const postmortem = input.postmortem ?? null
  const relations = input.relations ?? []
  const findings = input.findings ?? []
  const supportMode = input.supportMode === true
  const t = translator(locale)
  const advanced = advancedViewer(viewer)
  const evidence = parseEvidenceJson(job.evidence_json)
  const failure = classifyFailure(job)
  const failureLink = failure === null ? '' : failureHref(failure.action, repo.id)
  const verification = parseVerification(job.verification_json)
  const pathGuard = parsePathGuard(job.path_guard_json)
  // #382: the independent pass records one event per attempt. The page shows what
  // it decided, including the case where its answer was not a review at all.
  // Callers hand over `Store.listJobEvents`, which is newest-first (`ORDER BY id
  // DESC`), so the first adversarial event is the newest verdict. Reversing the
  // list would show the first tip's answer forever: a job whose later tip cleared
  // the risk would keep claiming its merge was blocked.
  // #370 slice 2: the job records the label, the body hash and the rule ids the
  // firewall matched. The page states the count and the ids — never the text.
  const untrustedInput = parseUntrustedMeta(events.find((event) => event.kind === UNTRUSTED_EVENT_KIND)?.meta)
  const untrustedLine = untrustedInput === null
    ? ''
    : `<p class="fine" data-untrusted-input><strong>${escapeHtml(t('不受信任输入', 'Untrusted input'))}:</strong> ${escapeHtml(untrustedInput.label)} · sha256 ${escapeHtml(untrustedInput.hash)} · ${escapeHtml(untrustedInput.blocked.length === 0
      ? t('没有指令式文本', 'no instruction-like text')
      : t(`按数据处理，拦截 ${untrustedInput.blocked.length} 条指令式文本（${untrustedInput.blocked.join('、')}）`, `${untrustedInput.blocked.length} instruction-like directive${untrustedInput.blocked.length === 1 ? '' : 's'} blocked and treated as data (${untrustedInput.blocked.join(', ')})`))}</p>`

  const adversarial = parseAdversarialRecord(events.find((event) => event.kind === 'job.adversarial')?.meta)
  const adversarialText = (record: AdversarialRecord): string => record.status === 'risk'
    ? t(`具体风险 ${record.target ?? ''} — 自动合并已阻止`, `concrete risk ${record.target ?? ''} — the automatic merge was blocked`)
    : record.status === 'incomplete'
      ? t(`审核未能读完整改动，自动合并已阻止：${record.reason ?? ''}`, `the review could not read the whole change, so the automatic merge was blocked: ${record.reason ?? ''}`)
      : record.status === 'none'
        ? t(`未发现具体风险${record.checks.length === 0 ? '' : `（检查：${record.checks.join('、')}）`}`, `no concrete risk${record.checks.length === 0 ? '' : ` (checks: ${record.checks.join(', ')})`}`)
        : record.status === 'invalid'
          ? t(`回答被拒绝，不算一次审核：${record.reason ?? ''}`, `answer rejected as not a review: ${record.reason ?? ''}`)
          : t(`未运行：${record.reason ?? ''}`, `not run: ${record.reason ?? ''}`)
  const readiness = mergeReadiness(job)
  // The badge above combines the path guard with the PR evidence; the evidence
  // row used to read verification.ok alone, so a PR the guard blocked still
  // claimed its evidence had passed. The row carries the combined verdict now:
  // it lowers its own claim only when the guard is what blocks the merge.
  const guardBlocks = pathGuard !== null && !pathGuard.ok
  const evidenceVerdict = verification === null
    ? ''
    : verification.ok
      ? guardBlocks
        ? t('证据已核实，合并被路径守卫阻止', 'Evidence verified; the merge is blocked by the path guard')
        : t('证据通过', 'Evidence passed')
      : t('证据未通过', 'Evidence failed')
  // #378: what the change was expected to run, and what was quarantined. Both
  // are claims with a reason attached, so the page prints the reason beside the
  // path instead of a bare list a reader cannot check.
  const testImpact = verification?.testImpact
  const impactLine = testImpact === undefined
    ? ''
    : testImpact.state === 'no impact map'
      ? t('未映射影响：没有测试命中，回退到完整套件', 'No impact map: nothing matched, so the full suite is the fallback')
      : t(
        `选中 ${testImpact.selected.length} 个测试：${testImpact.selected.slice(0, 6).map((entry) => `${entry.path} (${entry.reason})`).join(', ')}${testImpact.selected.length > 6 ? ' …' : ''}${testImpact.truncated ? `（已截断，上限 ${testImpact.limit}）` : ''}`,
        `Selected ${testImpact.selected.length} test(s): ${testImpact.selected.slice(0, 6).map((entry) => `${entry.path} (${entry.reason})`).join(', ')}${testImpact.selected.length > 6 ? ' …' : ''}${testImpact.truncated ? ` (truncated at ${testImpact.limit})` : ''}`,
      )
  const quarantinedLine = verification === null || verification.testEvidence.quarantinedChecks.length === 0
    ? ''
    : t(
      ` · 隔离 ${verification.testEvidence.quarantinedChecks.length} 个：${verification.testEvidence.quarantinedChecks.join(', ')}`,
      ` · quarantined ${verification.testEvidence.quarantinedChecks.length}: ${verification.testEvidence.quarantinedChecks.join(', ')}`,
    )

  // #251: a follow-up stores the reviewer's words in the goal (one field, no
  // column), so the console reads that same line back. Without this row the
  // maintainer cannot tell what the agent was told, which was the second half of
  // the defect: the fixed reason was not visible as a reason either.
  const reviewerInstruction = job.trigger === 'followup' ? reviewInstructionFromGoal(job.goal) : ''
  // #357: a budget stop is not a failure category — the job stopped on purpose
  // and the only useful next step is the budget. The reason string carries the
  // observed cost, so the page says both without a second lookup.
  // #409: the sentence is written by the job service in Chinese; localise it
  // before the code prefix is stripped, so the banner body follows the reader.
  const budgetStop = (job.error ?? '').startsWith('JOB_BUDGET_')
    ? redact((localizeMessage(locale, job.error ?? '') ?? '').replace(/^JOB_BUDGET_(PAUSED|CANCELLED):\s*/, ''))
    : ''
  const attribution = jobAttribution(t, job)
  // #358: which model actually answered, and what it fell through. A job whose
  // primary was rate-limited finished on another model, so the page must name the
  // one that replied instead of the one the instance was configured with.
  const modelRun = parseModelRun(job.model_json)
  // #852: a retired attempt says why, not only that it failed: the status alone
  // cannot tell a wrong URL from a model its provider stopped serving.
  const triedText = (run: typeof modelRun): string => (run === null ? '' : run.attempts.map((entry) => `${entry.label} (${entry.status}${entry.retired === true ? `, ${t('已下架', 'retired')}` : ''})`).join(', '))
  // #407: a fallback an earlier call made is its own clause. The rule: it is stated
  // unless the `tried` clause of this same line already names the model it ended
  // on — only then would two clauses repeat one model. So the skip needs the tried
  // clause to exist (`attempts` non-empty) and a model to compare against; a last
  // call with no attempt or no winner keeps the pair visible. A row whose status is
  // not a real HTTP code states the pair without inventing a number for it.
  const retiredAttempt = modelRun === null ? null : modelRun.attempts.find((entry) => entry.retired === true) ?? null
  const fellBackText = (run: typeof modelRun): string => {
    if (run === null || run.fallback === null) return ''
    if (run.attempts.length > 0 && run.model !== null && run.fallback.to.label === run.model.label) return ''
    const status = Number.isInteger(run.fallback.status) && run.fallback.status > 0 ? run.fallback.status : null
    return ` · ${status === null
      ? t(`此前调用回退至 ${run.fallback.to.label}`, `earlier call fell back to ${run.fallback.to.label}`)
      : t(`此前调用回退（${status}）至 ${run.fallback.to.label}`, `earlier call fell back (${status}) to ${run.fallback.to.label}`)}`
  }
  const modelLine = modelRun === null
    ? ''
    : `<p class="fine" data-model${retiredAttempt === null ? '' : ` data-retired-attempt="${escapeHtml(retiredAttempt.modelId)}"`}><strong>${escapeHtml(t('模型', 'Model'))}:</strong> ${escapeHtml(modelRun.model === null ? t('没有完成的调用', 'no completed call') : modelRun.model.label)}${modelRun.attempts.length === 0 ? '' : escapeHtml(` · ${t(`此前尝试 ${triedText(modelRun)}`, `tried ${triedText(modelRun)}`)}`)}${escapeHtml(fellBackText(modelRun))}</p>`
  const providerParts = [
    job.provider_label === null ? '' : job.provider_label,
    job.provider_region === null ? '' : job.provider_region,
    job.provider_model === null ? '' : job.provider_model,
  ].filter((part) => part !== '')
  const providerLine = providerParts.length === 0
    ? ''
    : `<p class="fine" data-provider><strong>${escapeHtml(t('提供方', 'Provider'))}:</strong> ${escapeHtml(providerParts.join(' · '))}</p>`
  // #365: a job that continued earlier work states what that block actually
  // carried. The line is read back from the stored goal, so the page and the
  // prompt cannot spell the same counts two ways, and a job with no block (or a
  // pre-#365 row) shows nothing.
  // #788: the observation is stored with the row, so the page reads it back
  // instead of re-deriving it. A row that predates the column, or a stored value
  // that no longer parses, says the observation was not recorded rather than
  // borrowing a time from somewhere else.
  const carryOverReport = job.continuity_used === 1 ? parseCarryOverReport(job.carry_over_json) : null
  const carryOverHeader = job.continuity_used !== 1
    ? ''
    : carryOverReport === null
      ? carryOverHeaderFromBlock(job.goal)
      : carryOverHeaderText(carryOverReport)
  const carryOverLine = carryOverHeader === ''
    ? ''
    : `<p class="fine" data-carry-over>${escapeHtml(carryOverHeader)}</p>`
  // #791: the header counts, the rows name. Each dropped item carries its link
  // and why it went, each unverified one the class of the failure, all read from
  // the stored report so the list cannot spell a count the header does not.
  const carryOverItems = carryOverReport === null || carryOverHeader === '' ? [] : carryOverReport.items
  const carryOverItemRows = carryOverItems.length === 0
    ? ''
    : `<div class="list" data-carry-over-items>${carryOverItems.map((entry) => {
      const reason = entry.reason === 'closed' ? t('已关闭的 issue', 'Closed issue')
        : entry.reason === 'merged' ? t('已合并的 PR', 'Merged pull request')
          : entry.reason === 'failed read' ? t('读取失败', 'Read failed')
            : entry.reason === 'budget spent' ? t('读取额度已用完', 'Read budget spent')
              : entry.kind === 'dropped'
                ? t('已丢弃（原因未记录）', 'Dropped (reason not recorded)')
                : t('未验证（原因未记录）', 'Unverified (reason not recorded)')
      return `<div class="list-row" data-carry-over-item data-kind="${escapeHtml(entry.kind)}" data-reason="${escapeHtml(entry.reason ?? '')}"><div class="list-main"><strong>${escapeHtml(reason)}</strong><small><code>${escapeHtml(entry.link)}</code></small></div></div>`
    }).join('')}</div>`
  // Nothing to attach an observation to when the page shows no carry-over line
  // at all (a pre-#365 row, or a goal that lost the block), so nothing is claimed.
  const carryOverObservations = job.continuity_used !== 1 || carryOverHeader === ''
    ? ''
    : carryOverReport === null
      ? `<p class="fine" data-carry-over-observation>${escapeHtml(t('观测时间未记录：此行早于该字段。', 'Observation not recorded — this run predates the recorded observation.'))}</p>`
      : carryOverReport.observations.length === 0
        ? `<p class="fine" data-carry-over-observation>${escapeHtml(t('本次运行没有需要观测的链接。', 'This run carried no link to observe.'))}</p>`
        : `<div data-carry-over-observation>${carryOverReport.observations.map((entry) => {
          // The page outlives the run, so it states the day as well as the time;
          // the prompt line keeps the short `07:12Z` shape.
          const when = entry.observedAt === null ? t('未观测', 'not observed') : `${entry.observedAt.slice(0, 16).replace('T', ' ')}Z`
          const state = entry.state === 'unverified' ? t('未验证', 'unverified') : entry.state
          return `<p class="fine" data-observation data-state="${escapeHtml(entry.state)}">${escapeHtml(t('观测于', 'Observed'))} ${escapeHtml(`${when} ${state}`)} — ${escapeHtml(entry.link)}</p>`
        }).join('')}</div>`
  // #1040: the red-test record is a claim with two readers. The badge says what
  // the base run was; the control lets a maintainer answer it; the answer is
  // read back from the row, so the page states who decided and when instead of
  // letting a badge look self-certified.
  const redTest = evidence?.redTest ?? null
  const redTestDecision = evidence?.redTestDecision ?? null
  const redTestVerdictLabel = redTest === null
    ? ''
    : redTest.verdict === 'red'
      ? t('红', 'red')
      : redTest.verdict === 'passed'
        ? t('已通过', 'passed')
        : t('未验证', 'unverified')
  const redTestBadge = redTest === null
    ? ''
    : `<small class="fine" data-red-test-verdict="${escapeHtml(redTest.verdict)}" data-red-test-signature="${escapeHtml(redTest.signature)}" data-red-test-flaky="${redTest.flaky ? 'true' : 'false'}">${escapeHtml(`${redTestVerdictLabel} (${redTest.signature}) · ${redTest.reason} · ${t('基线', 'base')} ${redTest.baseSha.slice(0, 12)} · ${t('摘要', 'digest')} ${redTest.outputSha256.slice(0, 12)}`)}</small>`
  const redTestDecisionLine = redTestDecision === null
    ? ''
    : `<small class="fine" data-red-test-decision="${escapeHtml(redTestDecision.decision)}">${escapeHtml(`${redTestDecision.decision === 'confirmed' ? t('维护者已确认这次红测。', 'A maintainer confirmed this red run.') : t('维护者已质疑这次红测。', 'A maintainer challenged this red run.')}${redTestDecision.note === '' ? '' : ` ${redTestDecision.note}`} · ${redTestDecision.by} · ${redTestDecision.at.slice(0, 16).replace('T', ' ')}Z`)}</small>`
  // The control exists only where the operation can succeed: a maintainer, a
  // stored record to answer, and a writable surface. A press is refused by the
  // route as well, so a bypassed form decides nothing.
  const redTestForm = redTest === null || supportMode || input.viewerRole !== 'maintainer'
    ? ''
    : `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/red-test" class="row" data-red-test-form>${csrf(viewer)}<input type="text" name="note" maxlength="300" placeholder="${escapeHtml(t('质疑时写理由（至少 8 字）', 'Reason when you challenge (8+ characters)'))}" aria-label="${escapeHtml(t('红测决定理由', 'Red-run decision reason'))}" /><button class="btn btn-ghost btn-small" type="submit" name="decision" value="confirm">${escapeHtml(t('确认这是预期的红', 'Confirm the intended red'))}</button><button class="btn btn-ghost btn-small" type="submit" name="decision" value="challenge">${escapeHtml(t('质疑这次红测', 'Challenge this red run'))}</button></form>`

  const cost = jobCostText(t, job, events, config)
  const riskLabel = evidence?.risk === 'low' ? t('低', 'Low') : evidence?.risk === 'high' ? t('高', 'High') : evidence?.risk === 'medium' ? t('中', 'Medium') : '—'
  const teamStats = jobTeamStats(job)
  const teamRows = teamStats === null
    ? `<p class="muted">${escapeHtml(t('还没有团队调用统计。', 'No team call stats yet.'))}</p>`
    : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('角色', 'Role'))}</th><th>${escapeHtml(t('调用', 'Calls'))}</th><th>${escapeHtml(t('当前/最后工具', 'Current/last tool'))}</th><th>${escapeHtml(t('最后活动', 'Last activity'))}</th></tr></thead><tbody>${teamStats.map((entry) => `<tr><td>${escapeHtml(teamRoleLabel(t, entry.role) === entry.role ? entry.label : teamRoleLabel(t, entry.role))}</td><td>${entry.calls}</td><td>${escapeHtml([entry.tool, entry.step].filter(Boolean).join(' · ') || '—')}</td><td>${escapeHtml(entry.lastActivityAt === null ? '—' : humanTimeShort(new Date(entry.lastActivityAt).toISOString()))}</td></tr>`).join('')}</tbody></table></div>`
  const evidenceRows = evidence === null
    ? `<p class="muted">${escapeHtml(t('团队还没有回报结构化证据。', 'The team has not reported structured evidence yet.'))}</p>`
    : `<div class="list">
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('范围', 'Scope'))}</strong><small>${escapeHtml(evidence.scope ?? '—')}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('验收标准', 'Acceptance'))}</strong><small>${escapeHtml(evidence.acceptance ?? '—')}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('测试计划', 'Test plan'))}</strong><small>${escapeHtml(evidence.testPlan ?? '—')}</small></div></div>
        <div class="list-row" data-red-test-row><div class="list-main"><strong>${escapeHtml(t('失败测试', 'Red test'))}</strong><small>${escapeHtml(evidence.testRed ?? '—')}</small>${redTestBadge}${redTestDecisionLine}${redTestForm}</div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('通过测试', 'Green test'))}</strong><small>${escapeHtml(evidence.testGreen ?? '—')}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('测试', 'Tests'))}</strong><small>${escapeHtml(evidence.tests ?? '—')}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('CI / 检查', 'CI / checks'))}</strong><small>${escapeHtml(evidence.checks ?? '—')}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('改动文件', 'Files changed'))}</strong><small>${evidence.files ?? '—'}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('风险', 'Risk'))}</strong><small>${escapeHtml(riskLabel)}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('回滚', 'Rollback'))}</strong><small>${escapeHtml(evidence.rollback ?? '—')}</small></div></div>
      </div>`
  // #373 slice 1: what the agent said it changed, what it said could go wrong,
  // what it ran, and how large the diff is — above the evidence block, because
  // it is the question a maintainer asks before reading the checks. Every value
  // is data from the pull request: escaped, never markup.
  const changeStoryCard = input.changeStory === undefined
    ? ''
    : `<details class="job-detail"><summary>${escapeHtml(t('为什么有这个改动', 'Why this change'))}</summary><section class="card" data-change-story>
      <h2>${escapeHtml(t('为什么有这个改动', 'Why this change'))}</h2>
      <div class="list">
        ${changeStoryFacts(input.changeStory, {
          notStated: t('未说明', 'not stated'),
          unavailable: t('读不到', 'not available'),
          capped: t('读不到：改动文件超过读取上限', 'not available: the file list exceeded the read cap'),
          duplicate: t('标题重复，显示最后一处', 'a repeated heading; the last one is shown'),
          files: (count) => t(`${count} 个文件`, `${count} files`),
          claimedNotObserved: t('声称，未观察', 'claimed, not observed'),
          claimedNotVerified: t('声称，未核实', 'claimed, not verified'),
        }).map((fact) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(changeStoryLabel(t, fact.key))}</strong><small class="job-report">${escapeHtml(fact.value)}</small>${fact.note === '' ? '' : `<small class="muted">${escapeHtml(fact.note)}</small>`}</div></div>`).join('')}
      </div>
    </section></details>`
  // #865: the header used to render four independent primaries, so a failed job
  // whose verification recorded a rule change showed Retry and Acknowledge side by
  // side and nothing said which came first. One action is primary now, chosen by
  // what a reader must do first; every other action keeps its form and action URL
  // and becomes a ghost inside one More actions disclosure.
  const ruleChange = verification?.ruleChange ?? null
  const rulePaths = ruleChange === null ? [] : ruleChange.paths
  const retryAvailable = job.status === 'failed'
  const resumeAvailable = job.status === 'paused'
  const executeAvailable = job.kind === 'plan' && job.status === 'succeeded' && job.plan_approved_at !== null
  const ackAvailable = ruleChange !== null && !ruleChange.acknowledged && repo.repo_role === 'maintainer'
  const primaryAction = ackAvailable
    ? 'ack-rule-change'
    : executeAvailable
      ? 'execute'
      : resumeAvailable
        ? 'resume'
        : retryAvailable
          ? 'retry'
          : ''
  const commandForm = (action: string, label: string, hidden: string, primary: boolean): string =>
    `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/${action}">${csrf(viewer)}${hidden}<button class="${primary ? 'btn' : 'btn btn-ghost'}" type="submit">${escapeHtml(label)}</button></form>`
  const retry = retryAvailable
    ? commandForm('retry', job.checkpoint === null || job.checkpoint === '' ? t('重试这个任务', 'Retry this job') : t('从断点继续', 'Resume from checkpoint'), retryHidden, primaryAction === 'retry')
    : ''
  const recheck = job.pr_url === null || supportMode ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/recheck">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('重新核实 PR', 'Re-check PR'))}</button></form>`
  const ackRuleChange = ackAvailable
    ? commandForm('ack-rule-change', t(`确认规则变更（${rulePaths.length} 个文件）`, `Acknowledge rule change (${rulePaths.length} files)`), '', primaryAction === 'ack-rule-change')
    : ''
  const ackRuleChangeGhost = ackRuleChange === '' ? '' : commandForm('ack-rule-change', t(`确认规则变更（${rulePaths.length} 个文件）`, `Acknowledge rule change (${rulePaths.length} files)`), '', false)
  const execute = executeAvailable
    ? commandForm('execute', t('执行这个计划', 'Execute this plan'), executeHidden, primaryAction === 'execute')
    : ''
  const resume = resumeAvailable
    ? commandForm('resume', t('恢复', 'Resume'), resumeHidden, primaryAction === 'resume')
    : ''
  const control = job.status === 'queued' || job.status === 'running'
    ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/pause">${csrf(viewer)}${pauseHidden}<button class="btn btn-ghost" type="submit">${escapeHtml(t('暂停', 'Pause'))}</button></form><form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/cancel" data-confirm="${escapeHtml(t('取消这个任务？', 'Cancel this job?'))}">${csrf(viewer)}${cancelHidden}<button class="btn btn-danger" type="submit">${escapeHtml(t('取消', 'Cancel'))}</button></form>`
    : ''
  const primaryHtml = primaryAction === 'ack-rule-change'
    ? ackRuleChange
    : primaryAction === 'execute'
      ? execute
      : primaryAction === 'resume'
        ? resume
        : primaryAction === 'retry'
          ? retry
          : ''
  // Retry, execute, resume and re-check keep their order in the disclosure; the
  // primary is removed from it, and acknowledge is primary whenever it exists.
  const secondaryHtml = [retry, execute, resume, recheck].filter((html) => html !== '' && html !== primaryHtml).join('')
  // #634: the decision is the page's subject, so it says which plan is being
  // decided (the same packet hash the form posts back), offers exactly one primary
  // action, and turns into the record once somebody decided. Missing evidence is
  // an incomplete state with the primary disabled and the reason beside it: a
  // plan nobody can evaluate must not be approvable by pressing the button anyway.
  const planState = job.kind !== 'plan' || job.status !== 'succeeded'
    ? 'none'
    : job.plan_approved_at !== null
      ? 'approved'
      : job.plan_rejected_at !== null
        ? 'rejected'
        : evidence === null
          ? 'incomplete'
          : 'pending'
  const planHash = planState === 'none'
    ? ''
    : planPacketHash({ summary: job.summary, evidenceJson: job.evidence_json, baseSha: job.base_sha })
  const planWhen = (value: string | null): string => value === null ? '—' : humanTimeShort(value)
  // #634: a revision is a rejection plus a new plan queued on the same work item
  // (see the revise-plan route), so a plan row with no work item — every row
  // written before the link existed — cannot carry that control: the press only
  // redirects with an error and decides nothing. Rejecting still applies to the
  // row itself, so that button stays.
  const reviseButton = job.work_item_id === null
    ? ''
    : `<button class="btn btn-ghost" type="submit" formaction="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/revise-plan">${escapeHtml(t('要求修改计划', 'Ask for a revised plan'))}</button>`
  const reviseMissingNote = job.work_item_id === null
    ? `<p class="fine" id="plan-revise-unavailable">${escapeHtml(t('这个计划没有关联工作项，无法要求修改；请用 /fledge plan 生成一份新计划。', 'This plan is not linked to a work item, so it cannot be revised; generate a new plan with /fledge plan.'))}</p>`
    : ''
  const planRecord = planState === 'approved'
    ? `<p class="fine" data-plan-record>${escapeHtml(t('决策人', 'Decided by'))} ${escapeHtml(job.plan_approved_by ?? '—')} · ${escapeHtml(planWhen(job.plan_approved_at))} · ${escapeHtml(t('计划指纹', 'Plan hash'))} <code>${escapeHtml(planHash.slice(0, 12))}</code> · ${escapeHtml(t('允许路径', 'Allowed'))} ${escapeHtml(job.plan_allow_paths ?? '—')} · ${escapeHtml(t('禁止路径', 'Forbidden'))} ${escapeHtml(job.plan_deny_paths ?? '—')}</p>`
    : planState === 'rejected'
      ? `<p class="fine" data-plan-record>${escapeHtml(t('决策人', 'Decided by'))} ${escapeHtml(job.plan_approved_by ?? '—')} · ${escapeHtml(planWhen(job.plan_rejected_at))} · ${escapeHtml(t('拒绝理由', 'Reason'))} ${escapeHtml(job.plan_reject_reason ?? '—')}</p>`
      : ''
  const planDecisionBody = planState === 'pending' && repo.repo_role === 'maintainer'
    ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/approve-plan" class="form">${csrf(viewer)}<input type="hidden" name="planHash" value="${escapeHtml(planHash)}" />
        <div class="row"><label class="grow">${escapeHtml(t('允许修改路径', 'Allowed paths'))} <input name="allowPaths" value="${escapeHtml(job.plan_allow_paths ?? repo.allow_paths)}" placeholder="src/, docs/" /></label><label class="grow">${escapeHtml(t('禁止修改路径', 'Forbidden paths'))} <input name="denyPaths" value="${escapeHtml(job.plan_deny_paths ?? repo.deny_paths)}" placeholder=".github/, deploy/" /></label></div>
        <label class="grow">${escapeHtml(t('理由（拒绝或要求修改计划时必填）', 'Reason (required to reject or ask for a revision)'))} <textarea name="reason" rows="2" maxlength="500"></textarea></label>
        <div class="row"><button class="btn" type="submit" data-plan-primary>${escapeHtml(t('批准并运行', 'Approve and run'))}</button><button class="btn btn-ghost" type="submit" formaction="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/reject-plan">${escapeHtml(t('说明理由后拒绝', 'Reject with a reason'))}</button>${reviseButton}</div>${reviseMissingNote}
      </form>`
    : planState === 'pending'
      ? `<p class="fine">${escapeHtml(t('等待 maintainer 决定这个计划。', 'Waiting for a maintainer to decide this plan.'))}</p>`
      : planState === 'incomplete'
        // Missing evidence disables the approval only. Rejecting the plan and
        // asking for a revised one are the two decisions that still make sense on
        // a packet nobody can evaluate, and the legacy pending card offered both,
        // so they stay: "cannot approve" is not a reason to strand a maintainer
        // with one greyed-out button. Both still post the hash they read; a row
        // with no work item keeps reject and says why it cannot revise.
        ? repo.repo_role === 'maintainer'
          ? `<p class="muted" id="plan-incomplete-reason">${escapeHtml(t('这个计划没有结构化证据（范围、验收、测试计划、回滚），不能批准；仍然可以拒绝，或要求一份完整的计划。', 'This plan carries no structured evidence (scope, acceptance, test plan, rollback), so it cannot be approved; you can still reject it or ask for a complete plan.'))}</p>
        <form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/approve-plan" class="form">${csrf(viewer)}<input type="hidden" name="planHash" value="${escapeHtml(planHash)}" />
        <label class="grow">${escapeHtml(t('理由（拒绝或要求修改计划时必填）', 'Reason (required to reject or ask for a revision)'))} <textarea name="reason" rows="2" maxlength="500"></textarea></label>
        <div class="row"><button class="btn" type="button" data-plan-primary disabled aria-describedby="plan-incomplete-reason">${escapeHtml(t('批准并运行', 'Approve and run'))}</button><button class="btn btn-ghost" type="submit" formaction="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/reject-plan">${escapeHtml(t('说明理由后拒绝', 'Reject with a reason'))}</button>${reviseButton}</div>${reviseMissingNote}
      </form>`
          : `<p class="muted" id="plan-incomplete-reason">${escapeHtml(t('这个计划没有结构化证据（范围、验收、测试计划、回滚），不能批准。', 'This plan carries no structured evidence (scope, acceptance, test plan, rollback), so it cannot be approved.'))}</p>
           <p class="fine">${escapeHtml(t('等待 maintainer 拒绝这个计划或要求一份完整的计划。', 'Waiting for a maintainer to reject this plan or ask for a complete one.'))}</p>`
        : planRecord
  const planBadge = planState === 'approved'
    ? `<span class="badge good">${escapeHtml(t('已批准', 'Approved'))}</span>`
    : planState === 'rejected'
      ? `<span class="badge bad">${escapeHtml(t('已拒绝', 'Rejected'))}</span>`
      : planState === 'incomplete'
        ? `<span class="badge busy">${escapeHtml(t('证据不完整', 'Evidence missing'))}</span>`
        : `<span class="badge busy">${escapeHtml(t('待决定', 'Awaiting a decision'))}</span>`
  const planCard = planState === 'none'
    ? ''
    : `<section class="card" data-plan-decision="${planState}">
        <div class="row between"><div><h2>${escapeHtml(t('计划决定', 'Plan decision'))}</h2><p class="muted">${planState === 'approved' ? escapeHtml(t('这个计划已批准；执行它现在写在页头的主操作里。', 'This plan is approved; running it is the header action now.')) : planState === 'rejected' ? escapeHtml(t('这个计划已被拒绝；新计划是新任务，不在原计划上改写。', 'This plan was rejected; a new plan is a new job, never an edit of this one.')) : planState === 'incomplete' ? escapeHtml(t('这个计划缺少证据，先要一份完整的计划。', 'This plan has no evidence; ask for a complete one first.')) : escapeHtml(t('读计划，然后决定：批准并运行、说明理由后拒绝，或要求一份修改后的计划。', 'Read the plan, then decide: approve and run, reject with a reason, or ask for a revised plan.'))}</p></div>${planBadge}</div>
        ${planDecisionBody}
      </section>`
  // #390: the work type is data, so the page reads it back from the registry
  // instead of restating it. An unknown or missing type renders as iterate, which
  // is what every row written before the column means.
  const workType = resolveWorkType(job.work_type) ?? contractOf('iterate')
  // #865: the four read-back cards are reference material, not operating state,
  // so each keeps its own section untouched inside a collapsed disclosure named
  // after the card.
  const workTypeCard = `<details class="job-detail"><summary>${escapeHtml(t('工作类型', 'Work type'))}</summary><section class="card" data-work-type="${escapeHtml(workType.type)}">
    <h2>${escapeHtml(t('工作类型', 'Work type'))}</h2>
    <p><strong>${escapeHtml(workTypeLabel(t, workType.type))}</strong> — ${escapeHtml(workTypePurpose(t, workType.type))}</p>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('可用阶段', 'Stages'))}</strong><small>${escapeHtml(workType.stages.length === 0 ? t('无（只读）', 'none (read-only)') : workType.stages.join(', '))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('必需证据', 'Required evidence'))}</strong><small>${escapeHtml(workType.evidence.length === 0 ? t('无', 'none') : workType.evidence.map((key) => `evidence.${key}`).join(', '))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('风险等级', 'Risk tier'))}</strong><small>${escapeHtml(workType.risk)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('可创建分支/PR', 'May open a branch/PR'))}</strong><small>${escapeHtml(workType.branch ? t('是', 'yes') : t('否', 'no'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('可自动合并', 'May auto-merge'))}</strong><small>${escapeHtml(workType.autoMerge ? t('是', 'yes') : t('否', 'no'))}</small></div></div>
    </div>
  </section></details>`
  const triageReport = parseTriageJson(job.triage_json)
  const triageRows = triageReport === null
    ? ''
    : triageReport.items.length === 0
      ? `<p class="muted">${escapeHtml(t('看板上没有待办 issue。', 'No open issue is waiting on the board.'))}</p>`
      : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('排名', 'Rank'))}</th><th>issue</th><th>${escapeHtml(t('优先级', 'Priority'))}</th><th>${escapeHtml(t('重复于', 'Duplicate of'))}</th></tr></thead><tbody>${triageReport.items.map((item, index) => `<tr><td>${index + 1}</td><td><a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">#${item.issue}</a> ${escapeHtml(item.title)}${triageReport.next !== null && triageReport.next.issue === item.issue ? ` · <strong>${escapeHtml(t('下一项', 'next'))}</strong>` : ''}</td><td>${item.priority}</td><td>${item.duplicateOf === null ? '—' : `#${item.duplicateOf}`}</td></tr>`).join('')}</tbody></table></div>`
  const triageCard = job.kind !== 'triage'
    ? ''
    : `<section class="card" data-triage>
    <h2>${escapeHtml(t('分诊结果', 'Triage result'))}</h2>
    ${triageReport === null
      ? `<p class="muted">${escapeHtml(t('还没有分诊结果。', 'No triage result yet.'))}</p>`
      : `<p class="fine">${escapeHtml(triageSummaryLine(triageReport))}</p>${triageRows}`}
  </section>`
  const jobLoading = job.status === 'queued' || job.status === 'running'
    ? renderState({ kind: 'loading', title: job.status === 'queued' ? t('任务已排队。', 'This job is queued.') : t('任务正在运行。', 'This job is running.'), body: job.status === 'queued' ? t('前面的任务结束后自动开始；这个页面会自己更新。', 'It starts as soon as the jobs ahead finish; this page updates by itself.') : t('团队进度会写进下面的时间线，不需要手动刷新。', 'Team progress lands in the timeline below; no manual refresh needed.'), skeletonLines: 2 })
    : ''
  const postmortemCard = postmortem === null ? '' : `<details class="job-detail"><summary>${escapeHtml(t('复盘', 'Postmortem'))}</summary><section class="card" id="postmortem">
    <div class="row between">
      <div><div class="eyebrow">${escapeHtml(t('故障复盘', 'Incident'))}</div><h2>${escapeHtml(t('复盘', 'Postmortem'))}</h2><p class="muted">${escapeHtml(postmortem.evidence_state === 'verified' ? t('证据来自这个任务的错误、心跳、阶段和实例状态。', 'Evidence comes from this job’s error, heartbeat, stage and instance state.') : t('没有可用的证据：原因保持未核实，不做猜测。', 'No usable evidence: the cause stays unverified and is not guessed.'))}</p></div>
      <span class="badge ${postmortem.status === 'closed' ? 'good' : 'busy'}">${escapeHtml(postmortem.status === 'closed' ? t('已关闭', 'Closed') : t('未关闭', 'Open'))}</span>
    </div>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('分类', 'Category'))}</strong><small>${escapeHtml(postmortem.category)} · ${escapeHtml(postmortem.evidence_state)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('疑似原因', 'Suspected cause'))}</strong><small>${escapeHtml(postmortem.suspected_cause ?? t('未核实', 'Unverified'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('复发键', 'Recurrence key'))}</strong><small><code>${escapeHtml(postmortem.recurrence_key)}</code></small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('负责人', 'Owner'))}</strong><small>${escapeHtml(postmortem.owner)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('预防措施', 'Preventive action'))}</strong><small>${preventiveActionHtml(postmortem.preventive_action)}${postmortem.preventive_action === null ? '' : ` · ${escapeHtml(postmortem.preventive_verified === 1 ? t('已核实', 'Verified') : t('待核实', 'Awaiting verification'))}`}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('首次 / 最近', 'First / last'))}</strong><small>${escapeHtml(humanTimeShort(postmortem.first_seen_at))} / ${escapeHtml(humanTimeShort(postmortem.last_seen_at))}</small></div></div>
    </div>
    <p class="fine"><a class="link" href="/repos/${escapeHtml(repo.id)}#postmortems">${escapeHtml(postmortem.status === 'closed' ? t('查看已关闭的复盘', 'View the closed postmortem') : t('打开复盘记录', 'Open postmortem'))}</a></p>
  </section></details>`
  // #565: a queued job shows its place in the real (instance-wide) line as a
  // count, the priority it competes on, the viewer's own jobs ahead of it, and —
  // when other accounts are ahead — only how many. No identifier of another
  // tenant's job is interpolated here; the order is the claimer's two keys.
  const rank = job.status === 'queued' ? rankQueued(input.queued ?? [], job.id) : null
  const queueBlock = rank === null ? '' : (() => {
    const ahead = aheadOfViewer({ queued: input.queued ?? [], viewerActive: input.viewerActive ?? [], viewerId: viewer.user.id, jobId: job.id })
    const labels = input.repoLabels ?? new Map<string, string>()
    const ownedRows = ahead.owned.map((entry) => `<div class="list-row" data-queue-owned-job="${escapeHtml(entry.id)}">
        <div class="list-main"><a href="/repos/${escapeHtml(entry.repo_id)}/jobs/${escapeHtml(entry.id)}">${escapeHtml(labels.get(entry.repo_id) ?? entry.repo_id)}</a>
          <small>${escapeHtml(t(`优先级 ${levelFromRank(entry.priority)}（${triggerLabel(t, entry.trigger)}）`, `priority ${levelFromRank(entry.priority)} (${triggerLabel(t, entry.trigger).toLowerCase()})`))} · ${escapeHtml(humanTimeShort(entry.created_at))}</small></div>
      </div>`).join('')
    const others = ahead.othersAhead === 0
      ? ''
      : `<p class="fine" data-queue-others>${escapeHtml(ahead.othersAhead === 1
        ? t('另有 1 个排队任务在前，不显示详情。', '1 other queued job is ahead; its details are not shown.')
        : t(`另有 ${ahead.othersAhead} 个排队任务在前，不显示详情。`, `${ahead.othersAhead} other queued jobs are ahead; their details are not shown.`))}</p>`
    return `<div data-queue>
      <p class="fine" data-job-queue-position>${escapeHtml(t(`队列位置 ${rank.position} / 共 ${rank.total} · 优先级 ${levelFromRank(job.priority)}（${triggerLabel(t, job.trigger)}）`, `Queue position ${rank.position} of ${rank.total} · priority ${levelFromRank(job.priority)} (${triggerLabel(t, job.trigger).toLowerCase()})`))}</p>
      <p class="fine" data-queue-rule>${escapeHtml(t('按优先级、再按进入顺序排队；同一位置可能有多个任务。仓库里已有运行中或更早的排队任务时，这个位置不会立即开始。', 'Position is by priority, then arrival; jobs equal on both share a position. A repository with a running or earlier queued job delays its own next job, so this is the order, not a promise that it starts next.'))}</p>
      ${ahead.owned.length === 0 ? '' : `<p class="fine">${escapeHtml(t('你的排队任务，按优先级、再按进入顺序：', 'Your queued jobs, by priority, then arrival:'))}</p><div class="list" data-queue-owned>${ownedRows}</div>`}
      ${others}
    </div>`
  })()
  const priorityNow = levelFromRank(job.priority)
  const priorityCard = supportMode
    ? ''
    : `<section class="card" id="priority">
    <div class="row between"><h2>${escapeHtml(t('优先级', 'Priority'))}</h2><span class="fine" data-priority-level>${escapeHtml(priorityNow)}</span></div>
    <p class="fine">${escapeHtml(t('P0 持续损害、凭证泄露或故障；P1 核心目标被阻塞；P2 普通工作；P3 非核心打磨。P0/P1 需要理由和可核对的证据，形容词不算证据。改级会排到新级别的队尾；运行中的任务不会被打断。', 'P0 ongoing damage, credential exposure or an outage; P1 the core goal is blocked; P2 ordinary work; P3 non-core polish. P0/P1 need a reason and checkable evidence — adjectives are not evidence. A change moves the job to the tail of its new level; a running job is not interrupted.'))}</p>
    <form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/priority" class="form">
      ${csrf(viewer)}
      <div class="row">
        <label>${escapeHtml(t('级别', 'Level'))}
          <select name="level" aria-label="${escapeHtml(t('优先级 P0-P3', 'Priority P0-P3'))}">
            ${PRIORITY_LEVELS.map((level) => `<option value="${level}"${level === priorityNow ? ' selected' : ''}>${level} — ${escapeHtml(priorityLevelLabel(t, level))}</option>`).join('')}
          </select>
        </label>
        <label class="grow">${escapeHtml(t('理由', 'Reason'))} <input name="reason" maxlength="200" placeholder="${escapeHtml(t('为什么是这个级别', 'Why this level'))}" /></label>
      </div>
      <label>${escapeHtml(t('证据（链接、提交/工单 sha，或带单位的测量值）', 'Evidence (a link, a commit/issue sha, or a measurement with a unit)'))} <input name="evidence" maxlength="300" /></label>
      <button class="btn" type="submit">${escapeHtml(t('保存优先级', 'Save priority'))}</button>
    </form>
  </section>`
  const relationRows = relations.map((relation) => {
    const otherId = relation.source_job_id === job.id ? relation.target_job_id : relation.source_job_id
    return `<div class="list-row" data-job-relation="${escapeHtml(relation.id)}">
        <div class="list-main"><span class="badge">${escapeHtml(relationKindLabel(relation.kind as RelationKind, t))}</span> <a href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(otherId)}"><code>${escapeHtml(otherId)}</code></a>
          <small>${escapeHtml(relation.reason)} · <code>${escapeHtml(relation.evidence)}</code></small></div>
      </div>`
  }).join('')
  const relationForm = supportMode
    ? ''
    : `<form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/relations" class="form">
      ${csrf(viewer)}
      <div class="row">
        <label>${escapeHtml(t('目标任务', 'Target task'))} <input name="target_job_id" required maxlength="80" placeholder="${escapeHtml(t('同一仓库里的任务 id', 'a task id in this repository'))}" /></label>
        <label>${escapeHtml(t('关系', 'Relation'))} <select name="kind">${RELATION_KINDS.map((kind) => `<option value="${kind}">${escapeHtml(relationKindLabel(kind, t))}</option>`).join('')}</select></label>
      </div>
      <label>${escapeHtml(t('理由', 'Reason'))} <input name="reason" maxlength="200" placeholder="${escapeHtml(t('为什么是同一个问题', 'Why they belong together'))}" /></label>
      <label>${escapeHtml(t('证据（链接、提交/工单 sha，或带单位的测量值）', 'Evidence (a link, a commit/issue sha, or a measurement with a unit)'))} <input name="evidence" maxlength="300" /></label>
      <button class="btn" type="submit">${escapeHtml(t('保存关联', 'Save relation'))}</button>
    </form>`
  // #639: a verify or review run ends in one bounded decision, so the page
  // offers it where that run ends and already selects the framework default —
  // a separate P2 task — for the case where nobody decides.
  const postQa = (job.kind === 'verify' || job.kind === 'review') && (job.status === 'succeeded' || job.status === 'failed')
  // #1081: the control exists only where the write can succeed. The decision
  // route accepts a maintainer or a developer, so any other role is told which
  // one the decision needs instead of being handed a form that can only come
  // back as a refusal. `viewerRole` is #1040's read of the actor's role on this
  // repository; `repo.repo_role` is Fledge's upstream access and stays NULL on a
  // connected repository, so it is not the source for who may press.
  const canDecide = input.viewerRole === 'maintainer' || input.viewerRole === 'developer'
  const decisionCard = supportMode || !postQa
    ? ''
    : canDecide
      ? `<section class="card" id="decision">
    <div class="row between"><h2>${escapeHtml(t('下一步', 'What comes next'))}</h2><span class="fine" data-decision-default>${escapeHtml(`${DEFAULT_DECISION.kind} · ${DEFAULT_DECISION.level}`)}</span></div>
    <p class="fine">${escapeHtml(t('验证结束后只做一个有界决定：另开新任务、补充已有任务、标为相关或复发。理由至少 8 字，并给出可核对的证据。没有人做决定时，框架按 P2 另开一个任务，不猜。', 'A verify run ends in one bounded decision: a separate new task, a supplement to an existing one, related, or a recurrence. It needs a reason of at least 8 characters and checkable evidence. When nobody decides, the framework opens a separate P2 task instead of guessing.'))}</p>
    <form method="post" action="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/decision" class="form">
      ${csrf(viewer)}
      <div class="row">
        <label>${escapeHtml(t('决定', 'Decision'))}<select name="kind" aria-label="${escapeHtml(t('下一步决定', 'Next-step decision'))}">${DECISION_KINDS.map((kind) => `<option value="${kind}"${kind === DEFAULT_DECISION.kind ? ' selected' : ''}>${escapeHtml(decisionKindLabel(kind, t))}</option>`).join('')}</select></label>
        <label>${escapeHtml(t('级别', 'Level'))}<select name="level" aria-label="${escapeHtml(t('新任务的级别 P0-P3', 'Level of the new task, P0-P3'))}">${PRIORITY_LEVELS.map((level) => `<option value="${level}"${level === DEFAULT_DECISION.level ? ' selected' : ''}>${level} — ${escapeHtml(priorityLevelLabel(t, level))}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label class="grow">${escapeHtml(t('新任务标题', 'New task title'))} <input name="title" maxlength="200" placeholder="${escapeHtml(t('一句话说清要做什么', 'One line on what the task is'))}" /></label>
        <label>${escapeHtml(t('已有任务 id（补充、相关、复发时必填）', 'Existing task id (required to supplement, relate or recur)'))} <input name="existing_task_id" maxlength="80" /></label>
      </div>
      <label>${escapeHtml(t('理由', 'Reason'))} <input name="reason" maxlength="200" placeholder="${escapeHtml(t('为什么是这个决定', 'Why this is the next step'))}" /></label>
      <label>${escapeHtml(t('证据（链接、提交/工单 sha，或带单位的测量值）', 'Evidence (a link, a commit/issue sha, or a measurement with a unit)'))} <input name="evidence" maxlength="300" /></label>
      <button class="btn" type="submit">${escapeHtml(t('记下这一步', 'Record this step'))}</button>
    </form>
  </section>`
      : `<section class="card" id="decision">
    <h2>${escapeHtml(t('下一步', 'What comes next'))}</h2>
    <p class="fine" data-decision-role-required="viewer">${escapeHtml(t('只有维护者或开发者可以决定下一步。', 'Only a maintainer or a developer can decide what comes next.'))}</p>
  </section>`
  const relationsCard = supportMode
    ? ''
    : `<section class="card" id="relations">
    <div class="row between"><h2>${escapeHtml(t('关联任务', 'Related tasks'))}</h2><span class="fine" data-relation-count>${relations.length}</span></div>
    <p class="fine">${escapeHtml(t('关联只有一个来源：人明确写下理由和证据。标题相似不会自动合并，也不会压制任何任务。', 'A relation has one source: a person writes the reason and the evidence. A similar title never merges tasks and never suppresses one.'))}</p>
    ${relationRows === '' ? `<p class="muted">${escapeHtml(t('还没有关联任务。', 'No related tasks yet.'))}</p>` : `<div class="list">${relationRows}</div>`}
    ${relationForm}
  </section>`

  // #264: one card answers review -> merge at the top of the page, before the
  // evidence cards, so the action is reachable without scrolling past them.
  const mergeState = reviewMergeState({
    job,
    // #1132: the card states the actor's role, which is the role the merge
    // route now decides with; `repo_role` is the connection's, not theirs.
    role: input.viewerRole ?? '',
    verification,
    guard: pathGuard,
    adversarial,
    tip: supportMode ? null : input.pullTip ?? null,
  })
  const reviewMerge = supportMode || mergeState.kind === 'none'
    ? ''
    : reviewMergeCard({
        t,
        viewer,
        repoId: repo.id,
        jobId: job.id,
        prUrl: job.pr_url,
        state: mergeState,
        ...(input.merge === undefined ? {} : { merge: input.merge }),
      })

// #364: the stored adherence record is read back through a shape check, not cast:
// a clause list that is half-written must print as "not evaluated" instead of
// rendering statuses that were never recorded.
function readAdherence(json: string | null): AdherenceRecord | null {
  if (json === null || json === '') return null
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object') return null
  const record = value as Partial<AdherenceRecord>
  const statuses: AdherenceStatus[] = ['pass', 'violation', 'unverifiable']
  // #1175: a clause has a fourth outcome, and the allowlist has to carry it or
  // the shape check rejects the record and the whole card falls back to "not
  // recorded yet" — an audit that silently disappears instead of getting more
  // honest. The record's own verdict keeps the three-value list: `not-asked` is
  // clause-level and stays out of the fold.
  const clauseStatuses: ClauseStatus[] = ['pass', 'violation', 'unverifiable', 'not-asked']
  if (record.status === undefined || !statuses.includes(record.status) || typeof record.hashVerified !== 'boolean') return null
  if (!Array.isArray(record.clauses)) return null
  const clauses: ClauseResult[] = []
  for (const entry of record.clauses) {
    if (entry === null || typeof entry !== 'object') return null
    const clause = entry as Partial<ClauseResult>
    if (typeof clause.id !== 'string' || typeof clause.detail !== 'string') return null
    if (clause.status === undefined || !clauseStatuses.includes(clause.status)) return null
    clauses.push({ id: clause.id, status: clause.status, detail: clause.detail })
  }
  return { status: record.status, hashVerified: record.hashVerified, clauses }
}

  // #369: the bundle card is built from the stored bytes, never from the hash the
  // row reports. `verifyContextBundle` re-hashes what was stored, so a row whose
  // hash belongs to a different bundle prints as a mismatch instead of a badge.
  const contextBundle = readContextBundle(job.context_bundle_json)
  const contextBundleVerdict = verifyContextBundle(job.context_bundle_json, job.context_bundle_hash)
  const previousBundle = input.previousJob === undefined || input.previousJob === null
    ? null
    : readContextBundle(input.previousJob.context_bundle_json)
  const contextBundleChanges = contextBundle === null ? [] : diffContextBundles(previousBundle, contextBundle)
  // #1129: `context_bundle_state` is the callback's claim, while the verdict
  // above is this page's own check of the stored bytes. The echo sentence may
  // only read as a confirmation when both agree; beside a failed byte verdict it
  // has to say whose claim it is instead of confirming a run this page refuses.
  const contextBundleVerified = contextBundleVerdict.state === 'verified'
  const contextBundleEcho = job.context_bundle_state === 'verified'
    ? contextBundleVerified
      ? t('回调回传了同一个哈希。', 'The callback echoed the same hash.')
      : t('回调报告了与记录相同的哈希；存储的字节未能通过校验，所以这项报告不能作为证据。', 'The callback reported the same hash as the record; the stored bytes do not verify, so this report is not evidence about them.')
    : job.context_bundle_state === 'mismatch'
      ? t('回调回传的是另一个包的哈希，这次运行与记录的政策不一致。', 'The callback echoed a different bundle hash; this run and the recorded policy disagree.')
      : job.context_bundle_state === 'missing'
        ? t('回调没有回传包哈希，无法确认运行读到的是这份政策。', 'The callback echoed no bundle hash, so the policy the run read cannot be confirmed.')
        : t('还没有回调回传哈希。', 'No callback has echoed a hash yet.')
  const contextBundleCard = job.context_bundle_hash === null
    ? `<section class="card" id="job-context-bundle">
    <h2>${escapeHtml(t('上下文包', 'Context bundle'))}</h2>
    <p class="muted">${escapeHtml(t('这个任务没有记录上下文包（例如规则不可读，或任务早于这项记录），所以没有可核验的哈希。', 'This job recorded no context bundle (the rules were unreadable, or the job predates the record), so there is no hash to verify.'))}</p>
  </section>`
    : `<section class="card" id="job-context-bundle">
    <h2>${escapeHtml(t('上下文包', 'Context bundle'))}</h2>
    ${contextBundleVerdict.state === 'verified'
      ? `<p class="fine">${escapeHtml(t('已按存储字节重算，与任务记录的哈希一致。', 'Recomputed from the stored bytes and it matches the hash the job records.'))}</p>`
      : `<p class="fine" data-context-bundle-mismatch><strong>${escapeHtml(t('记录与字节不一致，不能当作已验证。', 'The record and the bytes disagree, so this is not verified.'))}</strong> ${escapeHtml(contextBundleVerdict.detail)}</p>`}
    <p class="fine">${escapeHtml(t('包哈希', 'Bundle hash'))}: <code>${escapeHtml(job.context_bundle_hash)}</code></p>
    <p class="fine">${escapeHtml(contextBundleEcho)}</p>
    ${contextBundle === null
      ? `<p class="fine">${escapeHtml(t('无法从存储的字节中读出上下文包，因此没有可比较的内容。', 'No bundle could be read from the stored bytes, so there is nothing to compare.'))}</p>`
      : contextBundleChanges.length === 0
        ? `<p class="fine">${escapeHtml(previousBundle === null
          ? t('这是这个仓库记录的第一个上下文包。', 'This is the first bundle recorded for the repository.')
          : t('与上一个任务记录的包相同。', 'Identical to the previous job’s bundle.'))}</p>`
        : `<h3 class="mt-16">${escapeHtml(contextBundleVerified
          ? t('与上一个任务的包相比', 'Changed since the previous bundle')
          : t('与上一个任务的包相比（读自未能通过校验的存储字节）', 'Changed since the previous bundle, read from the stored bytes that did not verify'))}</h3>
        <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('字段', 'Field'))}</th><th>${escapeHtml(t('之前', 'Before'))}</th><th>${escapeHtml(t('之后', 'After'))}</th></tr></thead><tbody>${contextBundleChanges.map((change) => `<tr><td><code>${escapeHtml(change.field)}</code></td><td>${escapeHtml(change.before)}</td><td>${escapeHtml(change.after)}</td></tr>`).join('')}</tbody></table></div>`}
  </section>`

  // #364: the clause audit. The status word is the whole point: `unverifiable`
  // is rendered as its own outcome so a clause nobody could check is never read
  // as a pass, and a row with no record says so instead of showing an empty table.
  const adherence = readAdherence(job.adherence_json)
  const adherenceStatusLabel = (status: ClauseStatus): string =>
    status === 'pass'
      ? t('通过', 'pass')
      : status === 'violation'
        ? t('违反', 'violation')
        : status === 'unverifiable'
          ? t('无法核对', 'unverifiable')
          : t('— 无须核对', '— not asked')
  // #1175: a contract that asks for none of evidence, sections or forbidden
  // actions is still a record-level pass, and "every clause passed" would then
  // claim three checks nobody performed. The sentence names the families the
  // contract did not ask for, built from the record so it states only what is
  // true — a contract that named them keeps the plain sentence.
  const adherenceSummary = (clauses: ClauseResult[]): string => {
    const notAsked = clauses.filter((clause) => clause.status === 'not-asked').map((clause) => clause.id)
    const families = [
      { id: 'evidence.required', zh: '没有要求证据', en: 'required no evidence' },
      { id: 'sections.required', zh: '没有指定章节', en: 'named no sections' },
      { id: 'actions.forbidden', zh: '没有禁止任何动作', en: 'forbade no action' },
    ].filter((family) => notAsked.includes(family.id))
    if (families.length === 0) return t('所有可机检的条款都通过了。', 'Every machine-checkable clause passed.')
    const zh = families.map((family) => family.zh).join('、')
    const english = families.map((family) => family.en)
    const joined = english.length === 1
      ? `${english[0] ?? ''}`
      : `${english.slice(0, -1).join(', ')} and ${english[english.length - 1] ?? ''}`
    return t(`所有可机检的条款都通过了；这份契约${zh}。`, `Every machine-checkable clause passed; this contract ${joined}.`)
  }
  const adherenceCard = `<section class="card" id="job-adherence">
    <h2>${escapeHtml(t('指令契约审计', 'Instruction contract audit'))}</h2>
    ${adherence === null
      ? `<p class="muted">${escapeHtml(t('这个任务还没有记录条款审计：合并检查运行后才会写入，没有上下文包的任务也不会有记录。', 'This job has no clause audit recorded yet: it is written when the merge gate runs, and a job with no context bundle never gets one.'))}</p>`
      : `${adherence.status === 'violation'
        ? `<p class="fine" data-adherence-violation><strong>${escapeHtml(t('违反了它运行的指令契约，合并请求已被阻止。', 'It violated the instruction contract it ran under, so the merge request was blocked.'))}</strong></p>`
        : adherence.status === 'unverifiable'
          ? `<p class="fine">${escapeHtml(t('有些条款无法核对，不能当作通过。', 'Some clauses could not be checked, so this is not a pass.'))}</p>`
          : `<p class="fine">${escapeHtml(adherenceSummary(adherence.clauses))}</p>`}
      <p class="fine">${escapeHtml(t('条款审计结论', 'Audit verdict'))}: <code data-adherence-status>${escapeHtml(adherence.status)}</code> · ${escapeHtml(t('回调哈希一致', 'callback hash matched'))}: <code>${adherence.hashVerified ? 'true' : 'false'}</code></p>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('条款', 'Clause'))}</th><th>${escapeHtml(t('结论', 'Verdict'))}</th><th>${escapeHtml(t('依据', 'Detail'))}</th></tr></thead><tbody>${adherence.clauses.map((clause) => `<tr data-adherence-clause="${escapeHtml(clause.id)}"><td><code>${escapeHtml(clause.id)}</code></td><td>${escapeHtml(adherenceStatusLabel(clause.status))}</td><td>${escapeHtml(clause.detail)}</td></tr>`).join('')}</tbody></table></div>`}
  </section>`

  // #475: the timeline is evidence, not the first thing a reader needs, so it
  // sits behind one disclosure. The count is in the summary so a collapsed page
  // still says whether anything was recorded.
  const timelineCount = events.length === 0
    ? t('暂无事件', 'no events yet')
    : t(`${events.length} 条事件`, `${events.length} ${events.length === 1 ? 'event' : 'events'}`)
  const body = `<section class="card">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('任务', 'Job'))}</div>
        <h1><code>${escapeHtml(job.id)}</code></h1>
        <p class="muted">${escapeHtml(repo.upstream_owner || repo.owner)}/${escapeHtml(repo.upstream_name || repo.name)} · ${badge(t, job.status)} · ${escapeHtml(jobKindLabel(t, job))} · ${escapeHtml(triggerLabel(t, job.trigger))} · ${escapeHtml(t('目标分支', 'Base branch'))} <code>${escapeHtml(job.base_branch ?? (repo.target_branch !== '' ? repo.target_branch : (repo.upstream_default_branch || repo.default_branch)))}</code>${job.base_sha === null ? '' : ` · ${escapeHtml(t('基于', 'Based on'))} <code>${escapeHtml(job.base_sha.slice(0, 12))}</code>`} · ${escapeHtml(t('成本', 'Cost'))} <span data-header-cost>${escapeHtml(cost)}</span>${job.last_callback_at === null ? '' : ` · ${escapeHtml(t('最后心跳', 'Last heartbeat'))} ${escapeHtml(humanTimeShort(job.last_callback_at))}`}${temporalLine(job) === '' ? '' : ` · <span class="muted" data-temporal>${escapeHtml(temporalLine(job))}</span>`}</p>
      </div>
      <div class="row">
        <a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}">${escapeHtml(t('返回仓库', 'Back to repository'))}</a>
        ${supportMode ? '' : `<a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/workspace">${escapeHtml(t('工作区', 'Workspace'))}</a>`}
        ${advanced && !supportMode ? `<a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/team">${escapeHtml(t('团队工作台', 'Team console'))}</a>` : ''}
        ${supportMode ? '' : primaryHtml}
        ${supportMode ? '' : control}
        ${supportMode || secondaryHtml === '' ? '' : `<details class="job-more"><summary>${escapeHtml(t('更多操作', 'More actions'))}</summary><div class="row">${secondaryHtml}</div></details>`}
      </div>
    </div>
    ${queueBlock}
  </section>
  ${reviewMerge}
  ${priorityCard}
  ${relationsCard}
  ${decisionCard}
  ${jobLoading}
  ${supportMode ? '' : planCard}
  ${postmortemCard}
  ${supportMode ? '' : workTypeCard}
  ${supportMode ? '' : triageCard}
  ${changeStoryCard}
  ${contextBundleCard}
  ${adherenceCard}
  ${input.strategy === undefined ? '' : jobStrategyBlock({ locale, repoId: repo.id, strategy: input.strategy })}
  ${input.routing === undefined ? '' : reviewRoutingCard({ locale, routing: input.routing })}
  ${jobSecurityFindingsCard(t, findings)}
  <section class="cols">
    <div class="card">
      <h2>${escapeHtml(t('结果', 'Result'))}</h2>
      <p class="${job.kind === 'research' ? 'job-report' : ''}">${escapeHtml(jobSummary(locale, t, job))}</p>
      ${reviewerInstruction === '' ? '' : `<p class="fine" data-reviewer-instruction><strong>${escapeHtml(t('审核者要求', REVIEW_INSTRUCTION_LABEL))}:</strong> ${escapeHtml(reviewerInstruction)}</p>`}
      ${failure === null ? '' : renderState({ kind: 'error', title: failureLabel(t, failure.kind), body: t(failure.hint[0], failure.hint[1]), action: failureLink === '' ? { label: t('按上面的动作处理后再重试。', 'Fix the cause above, then retry.') } : { href: failureLink, label: failureActionLabel(t, failure.action) } })}
      ${budgetStop === '' ? '' : renderState({ kind: 'error', title: t('已达单任务预算', 'Per-job budget reached'), body: budgetStop, action: { href: `/repos/${repo.id}#repo-settings`, label: t('提高单任务预算', 'Raise the per-job budget') } })}
      ${job.error === null || job.error === '' ? '' : `<details class="fine"><summary>${escapeHtml(t('技术详情', 'Technical detail'))}</summary><p>${escapeHtml(redact(job.error))}</p></details>`}
      <p class="fine">${escapeHtml(t('成本', 'Cost'))} ${escapeHtml(cost)} · ${escapeHtml(t('创建', 'Created'))} ${escapeHtml(humanTimeShort(job.created_at))} · ${escapeHtml(t('结束', 'Finished'))} ${escapeHtml(humanTimeShort(job.finished_at))}</p>
      ${attribution === '' ? '' : `<p class="fine" data-attribution>${escapeHtml(attribution)}</p>`}
      ${modelLine}
      ${untrustedLine}
      ${providerLine}
      ${carryOverLine}
      ${carryOverItemRows}
      ${carryOverObservations}
      ${job.checkpoint === null || job.checkpoint === '' ? '' : `<p class="fine"><strong>${escapeHtml(t('断点', 'Checkpoint'))}:</strong> ${escapeHtml(job.checkpoint)}</p>`}
      <p class="fine">${jobLinks(job)}</p>
    </div>
    <div class="card">
      <h2>${escapeHtml(t('证据', 'Evidence'))}</h2>
      ${evidenceRows}
    </div>
  </section>
  ${supportMode ? '' : `<section class="card">
    <h2>${escapeHtml(t('PR 核实', 'PR verification'))}</h2>
    <div class="row between">
      <div>${readinessBadge(t, readiness.state)}${readiness.reasons.length === 0 ? '' : `<p class="fine">${escapeHtml(readiness.reasons.slice(0, 6).join(' · '))}</p>`}</div>
      ${recheck}
      ${ackRuleChangeGhost}
    </div>
    ${verification === null
      ? `<p class="muted">${escapeHtml(t('还没有核实记录。任务回调后会自动核实；也可以现在重新检查。', 'No verification yet. It runs after a job callback; you can also re-check now.'))}</p>`
      : `<div class="list">
          <div class="list-row"><div class="list-main"><strong>${escapeHtml(evidenceVerdict)}</strong><small>${escapeHtml(t('核实时间', 'Checked'))} ${escapeHtml(humanTimeShort(verification.checkedAt))} · ${escapeHtml(t('基于', 'At'))} <code>${escapeHtml(verification.sha.slice(0, 12))}</code></small></div></div>
          <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('检查', 'Checks'))}</strong><small>${verification.checks.green}/${verification.checks.total} ${escapeHtml(t('通过', 'green'))}${verification.checks.failing.length === 0 ? '' : ` · ${escapeHtml(t('失败', 'failing'))}: ${escapeHtml(verification.checks.failing.join(', '))}`}${verification.checks.pending.length === 0 ? '' : ` · ${escapeHtml(t('等待', 'pending'))}: ${escapeHtml(verification.checks.pending.join(', '))}`}</small></div></div>
          <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('测试证据', 'Test evidence'))}</strong><small>${escapeHtml(verification.testEvidence.state === 'verified' ? t('已核实', 'Verified') : verification.testEvidence.state === 'contradicted' ? t('与 checks 不一致', 'Contradicted by checks') : t('未核实', 'Unverified'))}${verification.testEvidence.greenChecks.length === 0 ? '' : ` · ${escapeHtml(t('通过', 'green'))}: ${escapeHtml(verification.testEvidence.greenChecks.join(', '))}`}${verification.testEvidence.failingChecks.length === 0 ? '' : ` · ${escapeHtml(t('失败', 'failing'))}: ${escapeHtml(verification.testEvidence.failingChecks.join(', '))}`}${escapeHtml(quarantinedLine)}</small></div></div>
          ${impactLine === '' ? '' : `<div class="list-row"><div class="list-main"><strong>${escapeHtml(t('测试选择', 'Test selection'))}</strong><small>${escapeHtml(impactLine)}</small></div></div>`}
          <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('审核', 'Reviews'))}</strong><small>${escapeHtml(t(`批准 ${verification.reviews.approvals} 个`, `${verification.reviews.approvals} approval(s)`))}${verification.reviews.changesRequested ? ` · ${escapeHtml(t('有 changes requested', 'changes requested'))}` : ''}</small></div></div>
          <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('PR 状态', 'PR state'))}</strong><small>${escapeHtml(verification.prState)} · ${escapeHtml(verification.mergeableState)} · ${escapeHtml(verification.combinedStatus)}</small></div></div>
        </div>`}
    ${pathGuard === null
      ? ''
      : `<h3 class="mt-16">${escapeHtml(t('路径守卫', 'Path guard'))}</h3>
        <p class="fine">${pathGuard.ok
          ? escapeHtml(t('改动文件都在允许范围内。', 'All changed files are within the allowed paths.'))
          : pathGuard.truncated === true
            ? escapeHtml(t(`已检查 ${formatCount(pathGuard.checkedFiles)} / 报告 ${formatCount(pathGuard.reportedFiles)} 个文件`, `Checked ${formatCount(pathGuard.checkedFiles)} / ${formatCount(pathGuard.reportedFiles)} reported files`))
            : escapeHtml(t(`${pathGuard.violations.length} 个文件违反路径约束。`, `${pathGuard.violations.length} file(s) violate the path constraints.`))}${pathGuard.allow.length === 0 && pathGuard.deny.length === 0 ? ` · ${escapeHtml(t('未设置约束', 'no constraints set'))}` : ''}</p>
        ${pathGuard.violations.length === 0 ? '' : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('文件', 'File'))}</th><th>${escapeHtml(t('原因', 'Reason'))}</th></tr></thead><tbody>${pathGuard.violations.map((violation) => `<tr><td><code>${escapeHtml(violation.file)}</code></td><td>${escapeHtml(violation.reason === 'denied' ? t('命中禁止路径', 'Denied path') : t('不在允许路径', 'Not allowed'))}</td></tr>`).join('')}</tbody></table></div>`}`}
    ${adversarial === null ? '' : `<h3 class="mt-16">${escapeHtml(t('独立对抗式审核', 'Independent adversarial review'))}</h3>
      <p class="fine" data-adversarial>${escapeHtml(adversarialText(adversarial))}${adversarial.model === null ? '' : ` · ${escapeHtml(t('模型', 'Model'))} ${escapeHtml(adversarial.model)}`}${adversarial.promptHash === null ? '' : ` · ${escapeHtml(t('提示哈希', 'Prompt hash'))} <code>${escapeHtml(adversarial.promptHash.slice(0, 12))}</code>`}${adversarial.tipSha === null
        ? (adversarial.promptHash === null ? '' : ` · ${escapeHtml(t('修订未记录', 'revision not recorded'))}`)
        : ` · <span data-adversarial-tip="${escapeHtml(adversarial.tipSha)}">${escapeHtml(t('修订', 'Revision'))} <code>${escapeHtml(adversarial.tipSha.slice(0, 12))}</code></span>`}</p>`}
  </section>`}
  ${isTerminalStatus(job.status) ? `<p class="fine"><a data-replay-link href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(job.id)}/replay.json">${escapeHtml(t('导出回放 (JSON)', 'Export replay (JSON)'))}</a></p>` : ''}
  <details class="job-detail" data-timeline id="timeline">
    <summary>${escapeHtml(t('展开时间线', 'Show timeline'))} <span class="muted">${escapeHtml(timelineCount)}</span></summary>
  <section class="card">
    <h2>${escapeHtml(t('时间线', 'Timeline'))}</h2>
    <p class="fine" data-trace-token="${escapeHtml(job.id)}">${escapeHtml(t('日志检索令牌', 'Log search token'))}: <code>${escapeHtml(job.id)}</code> — ${escapeHtml(t('这个任务的每条日志都用 trace 记着它；在日志里检索这个值，就能一次拿到整个任务的全部行。', 'every line this job writes carries it under trace; search the logs for it and the whole job comes back in one pass.'))}</p>${jobTraceLink(t, config, job)}
    ${events.length === 0
      ? renderState({ kind: 'empty', title: t('还没有任务事件。', 'No job events yet.'), body: t('任务开始后，每一次状态变化都会记录在这里。', 'Every state change is recorded here once the job starts.'), action: job.status === 'failed' ? { formAction: `/repos/${repo.id}/jobs/${job.id}/retry`, label: t('重试这个任务', 'Retry this job'), csrf: csrf(viewer), fields: input.retry === undefined ? undefined : [{ name: 'expected_revision', value: String(input.retry.revision) }, { name: 'idempotency_key', value: input.retry.idempotencyKey }] } : { href: `/repos/${repo.id}`, label: t('返回仓库', 'Back to repository') } })
      : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('时间', 'Time'))}</th><th>${escapeHtml(t('事件', 'Event'))}</th><th>${escapeHtml(t('角色/步骤', 'Role/step'))}</th><th>${escapeHtml(t('详情', 'Detail'))}</th></tr></thead><tbody>${events.map((entry) => `<tr><td>${escapeHtml(humanTimeShort(entry.at))}</td><td><code>${escapeHtml(entry.kind)}</code></td><td>${escapeHtml([entry.role, entry.step].filter((value) => value !== null && value !== '').join(' · ') || '—')}</td><td>${escapeHtml(jobEventDetail(t, entry))}</td></tr>`).join('')}</tbody></table></div>`}
  </section>
  </details>
  ${advanced ? `<details class="job-detail"><summary>${escapeHtml(t('团队参与', 'Team participation'))}</summary><section class="card">
    <h2>${escapeHtml(t('团队参与', 'Team participation'))}</h2>
    ${teamRows}
  </section></details>` : ''}`
  return layout({ title: `${t('任务', 'Job')} ${job.id}`, viewer, body, config, locale, path: `/repos/${repo.id}/jobs/${job.id}`, active: 'dashboard', notice, error })
}

// #1171: the page must not print a figure it never measured. A job that has not
// finished has no priced call yet; a finished job whose events carry
// `request.cost_unknown` had a call the price table could not price, and the
// store already counts that as unknown rather than free (`unknownCost`). A
// finished job that recorded a real zero keeps `¥0.00`.
function jobCostText(t: Translate, job: JobRow, events: JobEventRow[], config: Config): string {
  if (job.cost_usd > 0) return quotaMoney(job.cost_usd * config.quota.usdCny)
  if (job.status === 'queued' || job.status === 'running' || job.status === 'paused') return '—'
  if (events.some((event) => event.kind === 'request.cost_unknown')) return `— ${t('未知', 'unknown')}`
  return quotaMoney(0)
}

// #636: a foreign bucket has no CNY conversion — show the amount with its code.
function currencyAmount(amount: number, currency: string): string {
  const digits = amount !== 0 && Math.abs(amount) < 0.01 ? 6 : 4
  return `${amount.toFixed(digits)} ${currency}`
}

// #957: the dashboard tile multiplies its USD figure by `USD_CNY_RATE`, so the
// buckets in another currency are named beside it in their own currency.
function otherCurrencyText(buckets: Array<{ currency: string; amount: number }>): string {
  return buckets.map((row) => currencyAmount(row.amount, row.currency)).join(' · ')
}

import { automationHealthCard } from './automationHealthCard.js'

export { automationHealthCard }

function dbBytesText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : value >= 10 ? 0 : 1)} ${units[unit]}`
}

function dbMsText(ms: number): string {
  return ms < 1_000 ? `${ms.toFixed(1)} ms` : `${(ms / 1_000).toFixed(1)} s`
}

// #1231: the database side of the automation card. The table counts are read
// from the file; the slow statements are the bounded in-process ring. Nothing
// here reads SQL text, a parameter or a row body.
export function sqliteHealthCard(locale: Locale, input: { counters: DatabaseHealth; queries: QueryHealthSummary }, thresholdMs: number): string {
  const t = translator(locale)
  const { counters, queries } = input
  const freePercent = counters.pageCount === 0 ? 0 : (counters.freelistCount / counters.pageCount) * 100
  const tableRows = counters.tables.slice(0, 3).map((row) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(String(row.rows))}</strong><small>${escapeHtml(row.name)}</small></div></div>`).join('')
  const slowRows = queries.slowest.slice(0, 3).map((row) => `<div class="list-row"><div class="list-main"><strong>${escapeHtml(dbMsText(row.maxMs))}</strong><small>${escapeHtml(t(`${row.statement} · 平均 ${dbMsText(row.meanMs)} · ${row.count} 次`, `${row.statement} · mean ${dbMsText(row.meanMs)} · ${row.count} calls`))}</small></div></div>`).join('')
  const last = queries.slow[0]
  const lastBody = last === undefined
    ? t('本进程启动后还没有超过阈值的查询。', 'No query above the threshold since this process started.')
    : t(`最近：${last.statement}，${dbMsText(last.ms)}，${last.rows} 行，${humanTimeShort(last.at)}`, `Last: ${last.statement}, ${dbMsText(last.ms)}, ${last.rows} row(s), ${humanTimeShort(last.at)}`)
  return `<section class="card" id="sqlite-health">
    <h2>${escapeHtml(t('SQLite 健康', 'SQLite health'))}</h2>
    <p class="muted">${escapeHtml(t('只读：文件大小、freelist、最大的表和最慢的语句；慢查询来自本进程启动后的有界记录。', 'Read-only: file size, freelist, the largest tables and the slowest statements; slow queries come from a bounded in-process record.'))}</p>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(dbBytesText(counters.bytes))}</strong><small>${escapeHtml(t(`${counters.pageCount} 页 × ${counters.pageSize} B`, `${counters.pageCount} pages × ${counters.pageSize} B`))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${counters.freelistCount}</strong><small>${escapeHtml(t(`freelist 页，占 ${freePercent.toFixed(1)}%`, `free pages, ${freePercent.toFixed(1)}% of the file`))}</small></div></div>
      ${tableRows === '' ? `<div class="list-row"><div class="list-main"><strong>—</strong><small>${escapeHtml(t('没有用户表。', 'No user tables.'))}</small></div></div>` : tableRows}
      ${slowRows === '' ? `<div class="list-row"><div class="list-main"><strong>—</strong><small>${escapeHtml(t('还没有语句被测量。', 'No statement measured yet.'))}</small></div></div>` : slowRows}
      <div class="list-row"><div class="list-main"><strong>${last === undefined ? '—' : escapeHtml(dbMsText(last.ms))}</strong><small>${escapeHtml(lastBody)}</small></div></div>
    </div>
    <p class="fine">${escapeHtml(t(`语句名只保留动词和表名（例如 select:jobs），不记录 SQL、参数、token 或行内容；超过 ${dbMsText(thresholdMs)} 的语句进入慢查询记录。`, `A statement name keeps only the verb and table (for example select:jobs); no SQL, parameter, token or row body is recorded. Statements at or above ${dbMsText(thresholdMs)} enter the slow-query record.`))}</p>
  </section>`
}

// #470: one daily series as an inline SVG. The svg carries no width or height,
// only a viewBox, so it scales to whatever the card gives it at 360 instead of
// forcing a scroll; the figure is repeated as text and in the aria-label because
// shape and colour are not the only signal. A series that recorded nothing in the
// window draws a flat baseline, never a trend line, so a quiet week cannot read
// as movement.
function dailySparkline(input: {
  t: Translate
  series: 'jobs' | 'succeeded' | 'failed' | 'merged'
  name: string
  label: string
  values: number[]
  days: string[]
  windowDays: number
}): string {
  const { t, series, name, label, values, days, windowDays } = input
  const total = values.reduce((sum, value) => sum + value, 0)
  const peak = values.length === 0 ? 0 : Math.max(...values)
  const peakIndex = values.indexOf(peak)
  const peakDay = days[peakIndex] ?? ''
  const recorded = days.length
  const accessible = peak === 0
    ? t(
        `${label}：${windowDays} 天窗口里记录了 ${recorded} 天，共 ${total}，没有活动。`,
        `${label}: ${recorded} recorded ${recorded === 1 ? 'day' : 'days'} of ${windowDays}, ${total} in total, no activity.`,
      )
    : t(
        `${label}：${windowDays} 天窗口里记录了 ${recorded} 天，共 ${total}，最高 ${peak}（${peakDay}）。`,
        `${label}: ${recorded} recorded ${recorded === 1 ? 'day' : 'days'} of ${windowDays}, ${total} in total, peak ${peak} on ${peakDay}.`,
      )
  const width = 100
  const top = 2
  const baseline = 26
  const x = (index: number): number => (values.length <= 1 ? width / 2 : (index / (values.length - 1)) * width)
  const y = (value: number): number => (peak === 0 ? baseline : baseline - (value / peak) * (baseline - top))
  const points = values.map((value, index) => `${x(index).toFixed(2)},${y(value).toFixed(2)}`).join(' ')
  const chart = peak === 0
    ? `<line class="spark-axis" x1="0" y1="${String(baseline)}" x2="${String(width)}" y2="${String(baseline)}" />`
    : values.length === 1
      ? `<line class="spark-path" x1="${(x(0) - 6).toFixed(2)}" y1="${y(values[0] ?? 0).toFixed(2)}" x2="${(x(0) + 6).toFixed(2)}" y2="${y(values[0] ?? 0).toFixed(2)}" />`
      : `<polyline class="spark-path" points="${points}" />`
  const caption = peak === 0
    ? t('窗口内没有活动。', 'No activity in the window.')
    : t(`最高 ${peak}（${peakDay}）`, `Peak ${peak} on ${peakDay}`)
  return `<div class="spark" data-series="${series}">
      <div class="spark-head"><span class="spark-name">${escapeHtml(name)}</span><strong class="spark-total">${total}</strong></div>
      <svg class="spark-line${peak === 0 ? ' spark-quiet' : ''}" role="img" aria-label="${escapeHtml(accessible)}" viewBox="0 0 100 28" preserveAspectRatio="none" focusable="false">${chart}</svg>
      <p class="fine">${escapeHtml(caption)}</p>
    </div>`
}

export function metricsPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  metrics: {
    users: number
    approved: number
    repos: number
    jobs: number
    succeeded: number
    failed: number
    usersWithJobs: number
    usersWithPr: number
    costUsd: number
    events: Array<{ name: string; n: number }>
    // #635 slice: the two durations the counts above cannot answer, with the
    // sample count beside each so an empty window reads as `n/a`.
    firstMerge: { repositories: number; samples: number; medianMs: number | null }
    readyWait: { samples: number; medianMs: number | null }
  }
  team: { jobs: number; avgRoles: number; leadOnly: number; roles: Array<{ role: string; calls: number; jobs: number }> }
  workItems: { total: number; open: number; merged: number; closed: number }
  attribution: { unattributedCount: number; unattributedUsd: number; attributedUsd: number }
  stages: { scope: number; verify: number; iterate: number; review: number; leadOnly: number; grounded: number }
  delivery: {
    jobs: number
    succeeded: number
    failed: number
    successRate: number
    prs: number
    merged: number
    mergeRate: number
    changesRequested: number
    reviewAverage: number | null
    reviewCount: number
    medianJobMs: number | null
    medianMergeMs: number | null
    medianReviewMs: number | null
  }
  daily: Array<{ day: string; jobs: number; succeeded: number; failed: number; merged: number }>
  repoCosts: Array<{ repoId: string; label: string; costUsd: number; calls: number }>
  modelCosts: Array<{ model: string; costUsd: number; calls: number }>
  currency: CostReport
  alerts: AlertView[]
  windowDays?: number
  failures: Array<{ kind: FailureKind; count: number }>
  since: string
  /** #807: the numbers the dispatcher publishes right now, not a window. */
  automation: AutomationHealthSummary
  /** #1231: the database's own counters and the in-process slow-query ring. */
  dbHealth: { counters: DatabaseHealth; queries: QueryHealthSummary }
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, metrics, team, workItems, attribution, stages, delivery, daily, repoCosts, modelCosts, currency, alerts, failures, since, notice, error, automation, dbHealth } = input
  const windowDays = input.windowDays ?? 30
  const t = translator(locale)
  const successRate = metrics.jobs === 0 ? null : Math.round((metrics.succeeded / metrics.jobs) * 1000) / 10
  const cost = quotaMoney(metrics.costUsd * config.quota.usdCny)
  const eventRows = metrics.events.length === 0
    ? stateCell(2, { kind: 'empty', title: t('还没有事件。', 'No events yet.'), body: t('任务开始后会记录每一次状态变化。', 'Every state change is recorded once the job starts.'), action: { href: '#', label: t('等第一个任务运行后回来看。', 'Come back after the first job runs.') } })
    : metrics.events.map((event) => `<tr><td><code>${escapeHtml(event.name)}</code></td><td>${event.n}</td></tr>`).join('')
  // #1170: `Store.dailyMetrics` returns the window newest-first (`ORDER BY day
  // DESC`), which is also the order the table below keeps. The chart runs left to
  // right in time, so it takes the same rows reversed and the newest day lands on
  // the last point, not the first.
  const trend = [...daily].reverse()
  const sparkDays = trend.map((row) => row.day)
  const trendSparks = trend.length === 0 ? '' : `<div class="spark-grid" data-spark-window="${String(windowDays)}">${[
    dailySparkline({ t, series: 'jobs', name: t('任务', 'Jobs'), label: t('每日任务数', 'Jobs per day'), values: trend.map((row) => row.jobs), days: sparkDays, windowDays }),
    dailySparkline({ t, series: 'succeeded', name: t('成功', 'Succeeded'), label: t('每日成功数', 'Succeeded per day'), values: trend.map((row) => row.succeeded), days: sparkDays, windowDays }),
    dailySparkline({ t, series: 'failed', name: t('失败', 'Failed'), label: t('每日失败数', 'Failed per day'), values: trend.map((row) => row.failed), days: sparkDays, windowDays }),
    dailySparkline({ t, series: 'merged', name: t('已合并 PR', 'Merged PRs'), label: t('每日合并 PR 数', 'Merged PRs per day'), values: trend.map((row) => row.merged), days: sparkDays, windowDays }),
  ].join('')}</div>`
  const body = `<section class="card">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('产品指标', 'Product metrics'))}</div>
        <h1>${escapeHtml(t('漏斗与留存', 'Funnel & retention'))}</h1>
        <p class="muted">${escapeHtml(t(`最近 ${windowDays} 天，从 ${since} 开始；只读，不会修改数据。`, `Last ${windowDays} days starting ${since}; read-only.`))}</p>
      </div>
      <div class="row">
        <a class="btn ${windowDays === 7 ? '' : 'btn-ghost'}" href="/admin/metrics?window=7">${escapeHtml(t('7 天', '7 days'))}</a>
        <a class="btn ${windowDays === 30 ? '' : 'btn-ghost'}" href="/admin/metrics?window=30">${escapeHtml(t('30 天', '30 days'))}</a>
        <a class="btn btn-ghost" href="/admin">${escapeHtml(t('返回管理', 'Back to admin'))}</a>
      </div>
    </div>
  </section>
  ${automationHealthCard(locale, automation, config.ops.automationIdleAlertMinutes)}
  ${sqliteHealthCard(locale, dbHealth, config.metrics.slowQueryMs ?? DEFAULT_SLOW_QUERY_MS)}
  <section class="cols">
    <div class="card">
      <h2>${escapeHtml(t('漏斗', 'Funnel'))}</h2>
      <div class="list">
        <div class="list-row"><div class="list-main"><strong>${metrics.users}</strong><small>${escapeHtml(t('注册用户', 'Users'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${metrics.approved}</strong><small>${escapeHtml(t('已批准', 'Approved'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${metrics.repos}</strong><small>${escapeHtml(t('已接入仓库', 'Repositories'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${metrics.usersWithJobs}</strong><small>${escapeHtml(t('跑过任务的用户', 'Users with jobs'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${metrics.usersWithPr}</strong><small>${escapeHtml(t('产出过 PR 的用户', 'Users with a PR'))}</small></div></div>
      </div>
    </div>
    <div class="card">
      <h2>${escapeHtml(t('质量与成本', 'Quality & cost'))}</h2>
      <div class="list">
        <div class="list-row"><div class="list-main"><strong>${metrics.jobs}</strong><small>${escapeHtml(t('任务总数', 'Jobs'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${successRate === null ? '—' : `${successRate}%`}</strong><small>${escapeHtml(t('成功率', 'Success rate'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${metrics.failed}</strong><small>${escapeHtml(t('失败任务', 'Failed jobs'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${escapeHtml(cost)}</strong><small>${escapeHtml(t('窗口内任务成本', 'Job cost in window'))}</small></div></div>
      </div>
    </div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('团队参与', 'Team participation'))}</h2>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${team.jobs}</strong><small>${escapeHtml(t('有统计的任务', 'Jobs with stats'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${team.avgRoles}</strong><small>${escapeHtml(t('平均参与角色数', 'Average roles per job'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${team.leadOnly}</strong><small>${escapeHtml(t('只有 Lead 干活的任务', 'Lead-only jobs'))}</small></div></div>
    </div>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('角色', 'Role'))}</th><th>${escapeHtml(t('调用', 'Calls'))}</th><th>${escapeHtml(t('参与任务', 'Jobs'))}</th></tr></thead><tbody>${team.roles.length === 0 ? stateCell(3, { kind: 'empty', title: t('还没有团队统计。', 'No team stats yet.'), body: t('团队跑过一个任务后这里才有调用数。', 'Calls appear once the team has run a job.'), action: { href: '/dashboard#jobs', label: t('查看任务', 'View jobs') } }) : team.roles.map((entry) => `<tr><td>${escapeHtml(teamRoleLabel(t, entry.role))}</td><td>${entry.calls}</td><td>${entry.jobs}</td></tr>`).join('')}</tbody></table></div>
  </section>
  <section class="cols">
    <div class="card">
      <h2>${escapeHtml(t('交付效率', 'Delivery efficiency'))}</h2>
      <div class="list">
        <div class="list-row"><div class="list-main"><strong>${delivery.jobs === 0 ? '—' : `${delivery.successRate}%`}</strong><small>${escapeHtml(t(`成功率（${delivery.jobs} 个任务）`, `Success rate (${delivery.jobs} jobs)`))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${delivery.prs === 0 ? '—' : `${delivery.mergeRate}%`}</strong><small>${escapeHtml(t(`PR 合并率（${delivery.merged}/${delivery.prs}）`, `PR merge rate (${delivery.merged}/${delivery.prs})`))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${durationText(delivery.medianJobMs)}</strong><small>${escapeHtml(t('任务耗时中位数', 'Median job duration'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${durationText(delivery.medianMergeMs)}</strong><small>${escapeHtml(t('工作项创建到合并', 'Work item created to merged'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${durationText(delivery.medianReviewMs)}</strong><small>${escapeHtml(t('审核耗时中位数', 'Median review duration'))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong data-loop-metric="first-merge" data-loop-samples="${metrics.firstMerge.samples}">${metrics.firstMerge.medianMs === null ? 'n/a' : durationText(metrics.firstMerge.medianMs)}</strong><small>${escapeHtml(t(`仓库接入到首次合并（${metrics.firstMerge.repositories} 个仓库）`, `Repository connected to first merge (${metrics.firstMerge.repositories} repositories)`))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong data-loop-metric="ready-wait" data-loop-samples="${metrics.readyWait.samples}">${metrics.readyWait.medianMs === null ? 'n/a' : durationText(metrics.readyWait.medianMs)}</strong><small>${escapeHtml(t(`PR 就绪到合并（${metrics.readyWait.samples} 个 PR）`, `Ready PR to merge (${metrics.readyWait.samples} PRs)`))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${delivery.reviewAverage === null ? '—' : delivery.reviewAverage}</strong><small>${escapeHtml(t(`平均审核分（${delivery.reviewCount} 次）`, `Average review score (${delivery.reviewCount})`))}</small></div></div>
        <div class="list-row"><div class="list-main"><strong>${delivery.changesRequested}</strong><small>${escapeHtml(t('被要求修改', 'Changes requested'))}</small></div></div>
      </div>
    </div>
    <div class="card">
      <h2>${escapeHtml(t('告警', 'Alerts'))}</h2>
      ${alerts.length === 0
        ? `<p class="muted">${escapeHtml(t('当前没有需要处理的告警。', 'No alerts need attention.'))}</p>`
        : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('级别', 'Level'))}</th><th>${escapeHtml(t('类型', 'Kind'))}</th><th>${escapeHtml(t('详情', 'Detail'))}</th><th></th></tr></thead><tbody>${alertRows(t, alerts)}</tbody></table></div>`}
    </div>
  </section>
  <section class="cols">
    <div class="card">
      <h2>${escapeHtml(t('仓库成本', 'Cost by repository'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('仓库', 'Repository'))}</th><th>${escapeHtml(t('调用', 'Calls'))}</th><th>${escapeHtml(t('成本', 'Cost'))}</th></tr></thead><tbody>${repoCosts.length === 0 ? stateCell(3, { kind: 'empty', title: t('还没有仓库成本数据。', 'No repository cost data yet.'), body: t('窗口内没有产生计费调用。', 'No billed calls in this window.'), action: { href: '/dashboard', label: t('回到仓库', 'Back to repositories') } }) : repoCosts.map((row) => `<tr><td>${escapeHtml(row.label)}</td><td>${row.calls}</td><td>${escapeHtml(quotaMoney(row.costUsd * config.quota.usdCny))}</td></tr>`).join('')}</tbody></table></div>
    </div>
    <div class="card">
      <h2>${escapeHtml(t('按币种成本', 'Cost by currency'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('币种', 'Currency'))}</th><th>${escapeHtml(t('调用', 'Calls'))}</th><th>${escapeHtml(t('成本', 'Cost'))}</th></tr></thead><tbody>${currency.buckets.length === 0 && currency.unknownRequests === 0 ? stateCell(3, { kind: 'empty', title: t('还没有计费调用。', 'No billed calls yet.'), body: t('窗口内没有产生计费请求。', 'No priced requests in this window.'), action: { href: '/dashboard', label: t('回到仓库', 'Back to repositories') } }) : `${currency.buckets.map((row) => `<tr><td><code>${escapeHtml(row.currency)}</code></td><td>${row.requests}</td><td>${escapeHtml(currencyAmount(row.amount, row.currency))}</td></tr>`).join('')}${currency.unknownRequests === 0 ? '' : `<tr><td><code>${escapeHtml(t('未知', 'Unknown'))}</code></td><td>${currency.unknownRequests}</td><td>${escapeHtml(t('未计价', 'Not priced'))}</td></tr>`}`}</tbody></table></div>
      ${currency.semantics === 'lower_bound' ? `<p class="fine">${escapeHtml(t('有请求未能计价，这里的金额是下限，不是全部花费。', 'Some requests could not be priced, so these totals are a lower bound, not the whole spend.'))}</p>` : ''}
      <h2>${escapeHtml(t('模型成本', 'Cost by model'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('模型', 'Model'))}</th><th>${escapeHtml(t('调用', 'Calls'))}</th><th>${escapeHtml(t('成本', 'Cost'))}</th></tr></thead><tbody>${modelCosts.length === 0 ? stateCell(3, { kind: 'empty', title: t('还没有模型成本数据。', 'No model cost data yet.'), body: t('窗口内没有模型调用。', 'No model calls in this window.'), action: { href: '/settings', label: t('检查模型配置', 'Check the model setup') } }) : modelCosts.map((row) => `<tr><td><code>${escapeHtml(row.model)}</code></td><td>${row.calls}</td><td>${escapeHtml(quotaMoney(row.costUsd * config.quota.usdCny))}</td></tr>`).join('')}</tbody></table></div>
    </div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('每日趋势', 'Daily trend'))}</h2>
    ${trendSparks}
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('日期', 'Day'))}</th><th>${escapeHtml(t('任务', 'Jobs'))}</th><th>${escapeHtml(t('成功', 'Succeeded'))}</th><th>${escapeHtml(t('失败', 'Failed'))}</th><th>${escapeHtml(t('已合并 PR', 'Merged PRs'))}</th></tr></thead><tbody>${daily.length === 0 ? stateCell(5, { kind: 'empty', title: t('还没有每日数据。', 'No daily data yet.'), body: t('窗口内没有任务。', 'No jobs in this window.'), action: { href: '/dashboard#jobs', label: t('查看任务', 'View jobs') } }) : daily.map((row) => `<tr><td>${escapeHtml(row.day)}</td><td>${row.jobs}</td><td>${row.succeeded}</td><td>${row.failed}</td><td>${row.merged}</td></tr>`).join('')}</tbody></table></div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('失败分类', 'Failure breakdown'))}</h2>
    ${failures.length === 0
      ? `<p class="muted">${escapeHtml(t('这个窗口没有失败任务。', 'No failed jobs in this window.'))}</p>`
      : `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('类型', 'Kind'))}</th><th>${escapeHtml(t('次数', 'Count'))}</th></tr></thead><tbody>${failures.map((row) => `<tr><td>${escapeHtml(failureLabel(t, row.kind))}</td><td>${row.count}</td></tr>`).join('')}</tbody></table></div>`}
  </section>
  <section class="card">
    <h2>${escapeHtml(t('工作项结果', 'Work item outcomes'))}</h2>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${workItems.total}</strong><small>${escapeHtml(t('工作项总数', 'Work items'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${workItems.open}</strong><small>${escapeHtml(t('仍在进行', 'Still open'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${workItems.merged}</strong><small>${escapeHtml(t('已合并', 'Merged'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${workItems.closed}</strong><small>${escapeHtml(t('已关闭未合并', 'Closed unmerged'))}</small></div></div>
    </div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('归因与阶段', 'Attribution & stages'))}</h2>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(quotaMoney(attribution.unattributedUsd * config.quota.usdCny))}</strong><small>${escapeHtml(t(`未归因成本（${attribution.unattributedCount} 行）`, `Unattributed cost (${attribution.unattributedCount} rows)`))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(quotaMoney(attribution.attributedUsd * config.quota.usdCny))}</strong><small>${escapeHtml(t('已归因成本', 'Attributed cost'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${stages.scope} / ${stages.verify} / ${stages.iterate} / ${stages.review}</strong><small>${escapeHtml(t('Scope / Verify / Iterate / Review 任务', 'Scope / Verify / Iterate / Review jobs'))}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${stages.leadOnly} / ${stages.grounded}</strong><small>${escapeHtml(t('Lead-only / 已落地归因事件', 'Lead-only / grounded attribution events'))}</small></div></div>
    </div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('事件', 'Events'))}</h2>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('事件', 'Event'))}</th><th>${escapeHtml(t('次数', 'Count'))}</th></tr></thead><tbody>${eventRows}</tbody></table></div>
  </section>`
  return layout({ title: t('产品指标', 'Product metrics'), viewer, body, config, locale, path: '/admin/metrics', active: 'admin', notice, error })
}

export function appReposPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  installations: Array<{ installation_id: number; account_login: string; account_type: string }>
  installationId?: number
  repos?: InstallationRepo[]
  /** #1099: repository key (`owner/name`, lower case) to its id, for the rows this workspace already holds. */
  connected?: Map<string, string>
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, installations, installationId, repos, connected, notice, error } = input
  const t = translator(locale)
  const installUrl = config.githubApp.slug === '' ? '' : `https://github.com/apps/${encodeURIComponent(config.githubApp.slug)}/installations/new`
  const installationList = installations.length === 0
    ? `<p class="muted">${escapeHtml(t('还没有安装 GitHub App。安装并选择仓库后，可以直接在这里接入。', 'The GitHub App is not installed yet. Install it, choose repositories, then connect them here.'))}</p>`
    : `<div class="list">${installations.map((installation) => `<div class="list-row"><div class="list-main"><strong>@${escapeHtml(installation.account_login)}</strong><small>${escapeHtml(installation.account_type)} · installation ${installation.installation_id}</small></div><a class="link" href="/repos/new?installation=${installation.installation_id}">${escapeHtml(t('选择仓库', 'Choose repositories'))}</a></div>`).join('')}</div>`
  const commonFields = `
    <div class="card"><h3>${escapeHtml(t('仓库设置', 'Repository settings'))}</h3>
      ${goalTemplateSelect(t, 'goal-app')}
      <label>${escapeHtml(t('迭代目标（可选）', 'Iteration goal (optional)'))}${infoTip(t('目标越具体，产出越稳定，模板会填入一个可执行的目标。', 'The more concrete the goal, the steadier the output, and a template fills in a ready prompt.'))} <textarea id="goal-app" name="goal" rows="3" placeholder="${escapeHtml(t('例如：持续修复 issue 里的可复现 bug，只改最小范围。', 'For example: fix reproducible bugs from issues with the smallest safe change.'))}"></textarea></label>
      <div class="row">
        <label class="check"><input type="checkbox" name="auto" value="1" /> ${escapeHtml(t('自动迭代', 'Auto-iterate'))}</label>
        <label>${escapeHtml(t('发现间隔', 'Discovery interval'))}${infoTip(t('没有工作项时按此间隔做一次发现（最少 60 分钟、最多开一个 issue），有工作项时按全局最短间隔推进。', 'With no open work one discovery runs per interval (60 min minimum, one issue at most), otherwise the global cooldown.'))} <select name="interval">${intervalOptions(t, 1440, DISCOVERY_INTERVALS)}</select></label>
      </div>
      <div class="row">
        <label class="check"><input type="checkbox" name="review" value="1" /> ${escapeHtml(t('启用 PR 审核角色', 'Enable PR reviewer role'))}${infoTip(t('只有 maintainer 角色且 GitHub admin/maintain 权限时才可启用。', 'Available only with the maintainer role and GitHub admin/maintain permission.'))}</label>
        <label>${escapeHtml(t('审核间隔', 'Review interval'))} <select name="reviewInterval">${reviewIntervalOptions(t)}</select></label>
      </div>
      <p class="fine">${escapeHtml(t('添加后请为每个仓库选择 maintainer 或 developer；角色来自你的 GitHub 权限，Fledge 不会自动选择。', 'After adding, choose maintainer or developer for each repository. The role comes from your GitHub permission; Fledge will not choose it for you.'))}</p>
    </div>`
  const repoRows = (repos ?? []).map((repo) => {
    const connectedId = connected?.get(repo.fullName.toLowerCase())
    const control = connectedId === undefined
      ? `<input type="checkbox" name="repo" value="${escapeHtml(repo.fullName)}" />`
      : `<input type="checkbox" name="repo" value="${escapeHtml(repo.fullName)}" disabled />`
    const state = connectedId === undefined
      ? ''
      : ` <span class="badge">${escapeHtml(t('已接入', 'Already connected'))}</span> <a class="link" href="/repos/${escapeHtml(connectedId)}">${escapeHtml(t('打开', 'Open'))}</a>`
    return `<tr>
    <td><label class="check">${control} <strong>${escapeHtml(repo.fullName)}</strong></label>${state}</td>
    <td>${repo.private ? escapeHtml(t('私有', 'Private')) : escapeHtml(t('公开', 'Public'))}</td>
    <td><code>${escapeHtml(repo.defaultBranch)}</code></td>
  </tr>`
  }).join('')
  // #1102: "not read" and "read and empty" are two answers, and the page used to
  // print the empty one for both. A failed listing keeps GitHub's reason and
  // offers the same URL again, since nothing was selected yet. A genuinely empty
  // installation keeps its sentence and gains the manage-installation link, which
  // is only drawn when the App has a slug to point at.
  const retryUrl = `/repos/new?installation=${installationId ?? ''}`
  const pickerBody = repos === undefined
    ? `<p class="muted">${escapeHtml(t('无法读取这个安装的仓库列表。', "This installation's repository list could not be read."))}</p>
        ${error === undefined || error === '' ? '' : `<p class="muted">${escapeHtml(error)}</p>`}
        <p><a class="btn btn-ghost" href="${escapeHtml(retryUrl)}">${escapeHtml(t('重试', 'Retry'))}</a></p>`
    : repoRows === ''
      ? `<p class="muted">${escapeHtml(t('这个安装没有可访问的仓库。', 'This installation has no accessible repositories.'))}</p>
        ${installUrl === '' ? '' : `<p><a class="btn" href="${escapeHtml(installUrl)}" target="_blank" rel="noreferrer">${escapeHtml(t('授权更多仓库', 'Grant more repositories'))}</a></p>`}`
      : `<form method="post" action="/repos/app" class="form">${csrf(viewer)}<input type="hidden" name="installation" value="${installationId}" /><div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('仓库', 'Repository'))}</th><th>${escapeHtml(t('可见性', 'Visibility'))}</th><th>${escapeHtml(t('默认分支', 'Default branch'))}</th></tr></thead><tbody>${repoRows}</tbody></table></div>${commonFields}<button class="btn" type="submit">${escapeHtml(t('接入选中的仓库', 'Connect selected repositories'))}</button></form>`
  const picker = installationId === undefined
    ? ''
    : `<section class="card">
        <h2>${escapeHtml(t('选择要接入的仓库', 'Choose repositories'))}</h2>
        ${pickerBody}
      </section>`
  const body = `<section class="card">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('GITHUB APP', 'GITHUB APP'))}</div>
        <h1>${escapeHtml(t('通过 GitHub App 接入', 'Connect with GitHub App'))}</h1>
        <p class="muted">${escapeHtml(t('安装 App、选择仓库后，Fledge 使用短时 installation token，不需要你创建 PAT。', 'After installing the App and choosing repositories, Fledge uses short-lived installation tokens instead of a PAT.'))}</p>
      </div>
      <a class="btn btn-ghost" href="/dashboard">${escapeHtml(t('返回工作区', 'Back to dashboard'))}</a>
    </div>
  </section>
  <section class="card">
    <h2>${escapeHtml(t('已安装', 'Installed'))}</h2>
    ${installationList}
    ${installUrl === '' ? '' : `<p><a class="btn" href="${escapeHtml(installUrl)}" target="_blank" rel="noreferrer">${escapeHtml(t('安装 / 调整 GitHub App', 'Install / manage GitHub App'))}</a></p>`}
  </section>
  ${picker}`
  return layout({ title: t('GitHub App 接入', 'GitHub App'), viewer, body, config, locale, path: '/repos/new', active: 'dashboard', notice, error })
}

export function agentWorkspacePage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repo: RepoRow
  instance?: RepoInstanceRow
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repo, instance, notice, error } = input
  const t = translator(locale)
  const advanced = advancedViewer(viewer)
  const ready = instance?.status === 'ready'
  const body = `<section class="card">
    <div class="row between">
      <div>
        <div class="eyebrow">${escapeHtml(t('工作区', 'Workspace'))}</div>
        <h1>${escapeHtml(repo.upstream_owner || repo.owner)}/${escapeHtml(repo.upstream_name || repo.name)}</h1>
        <p class="muted">${instance === undefined ? escapeHtml(t('实例未创建', 'Instance not created')) : `${badge(t, instance.status)} · ${escapeHtml(instance.container)}`} · <a href="/repos/${escapeHtml(repo.id)}">${escapeHtml(t('返回仓库', 'Back to repository'))}</a>${advanced ? ` · <a href="/repos/${escapeHtml(repo.id)}/team">${escapeHtml(t('团队工作台', 'Team console'))}</a>` : ''}</p>
      </div>
      <div class="row workspace-toolbar">
        ${ready ? `<a class="btn btn-ghost" href="/repos/${escapeHtml(repo.id)}/workspace/app/" target="_blank" rel="noreferrer">${escapeHtml(t('新窗口打开', 'Open in new window'))}</a>` : ''}
        <button class="btn btn-ghost" type="button" data-reload>${escapeHtml(t('刷新', 'Refresh'))}</button>
        ${ready && advanced ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/team/stop">${csrf(viewer)}<input type="hidden" name="returnTo" value="/repos/${escapeHtml(repo.id)}/workspace" /><button class="btn btn-ghost" type="submit">${escapeHtml(t('请求暂停', 'Request stop'))}</button></form>` : ''}
      </div>
    </div>
  </section>
  ${ready
    ? `<section class="card">
        <p class="fine">${escapeHtml(t('这是你的仓库工作区。Fledge 负责认证、隔离和审计；底层界面由 FlyBot 提供。', 'This is your repository workspace. Fledge handles auth, isolation and audit; the underlying UI is provided by FlyBot.'))}</p>
        <iframe class="workspace-frame" src="/repos/${escapeHtml(repo.id)}/workspace/app/" title="${escapeHtml(t('Fledge 工作区', 'Fledge workspace'))}" allow="clipboard-read; clipboard-write"></iframe>
      </section>`
    : `<section class="card"><p class="muted">${escapeHtml(t('实例就绪后才能打开工作区。', 'The workspace opens after the instance is ready.'))}</p></section>`}
  <p class="fine text-right">Fledge · powered by FlyBot</p>`
  return layout({ title: `${t('工作区', 'Workspace')} · ${repo.upstream_name || repo.name}`, viewer, body, config, locale, path: `/repos/${repo.id}/workspace`, active: 'dashboard', notice, error })
}

// #279: read-only. An operator can see who is approaching expiry, who is exempt
// and who the sweep revoked, without an email address on screen and without a
// control that could mail or change a status - #265 owns both. #690 adds the
// purge records: an erased account or one kept because it used the platform,
// both read from the audit rows the sweep writes.
export function adminTrialsPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  rows: TrialCandidateSource[]
  filter: TrialFilter
  purges?: AuditRow[]
  /** #690: the configured grace window, so the page states the real one. */
  purgesGraceHours?: number
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, rows, filter, notice, error } = input
  const purges = input.purges ?? []
  const t = translator(locale)
  const now = Date.now()
  const views = rows.map((row) => trialStateOf(row, now))
  const counts = trialCounts(views)
  const visible = filterTrials(views, filter)
  const filterLabels: Array<[TrialFilter, string, string]> = [
    ['all', '全部', 'All'],
    ['eligible', '可到期', 'For expiry'],
    ['expiring', '即将到期', 'Expiring soon'],
    ['expired', '已过期', 'Expired'],
  ]
  const stateLabel = (state: string): string => {
    switch (state) {
      case 'eligible': return t('可到期', 'For expiry')
      case 'expiring': return t('即将到期', 'Expiring soon')
      case 'expired': return t('已过期', 'Expired')
      case 'exempt_used': return t('豁免：已用', 'Exempt: used')
      case 'exempt_admin': return t('豁免：管理员', 'Exempt: admin')
      case 'inactive': return t('不适用', 'Not in flight')
      default: return t('试用中', 'Running')
    }
  }
  const stateBadge = (state: string): string => {
    if (state === 'eligible') return `<span class="badge busy">${escapeHtml(stateLabel(state))}</span>`
    if (state === 'expiring') return `<span class="badge busy">${escapeHtml(stateLabel(state))}</span>`
    if (state === 'expired') return `<span class="badge bad">${escapeHtml(stateLabel(state))}</span>`
    if (state === 'exempt_used' || state === 'exempt_admin') return `<span class="badge good">${escapeHtml(stateLabel(state))}</span>`
    return `<span class="badge">${escapeHtml(stateLabel(state))}</span>`
  }
  const rowsHtml = visible.length === 0
    ? stateCell(8, { kind: 'empty', title: t('这个筛选下没有用户。', 'No users in this filter.'), body: t('换一个筛选，或查看全部。', 'Switch the filter, or view all.'), action: { href: '/admin/trials', label: t('查看全部', 'View all') } })
    : visible
        .map(
          (row) => `<tr data-trial-user="${escapeHtml(row.id)}">
            <td><a href="/admin/users/${escapeHtml(row.id)}">@${escapeHtml(row.login)}</a></td>
            <td><small class="muted">${escapeHtml(humanTimeShort(row.registeredAt))}</small></td>
            <td>${row.days}</td>
            <td><small class="muted">${escapeHtml(humanTimeShort(row.lastLoginAt))}</small></td>
            <td>${badge(t, row.status)}</td>
            <td>${row.repos === 0 ? '0' : row.repos}</td>
            <td>${stateBadge(row.state)}</td>
            <td><small class="muted">${row.expiredAt === null ? '—' : escapeHtml(humanTimeShort(row.expiredAt))}</small></td>
          </tr>`,
        )
        .join('')
  const filters = filterLabels
    .map(([value, zh, en]) => `<a class="btn ${filter === value ? '' : 'btn-ghost'}" href="/admin/trials?trial=${value}">${escapeHtml(t(zh, en))} <span class="fine">${counts[value]}</span></a>`)
    .join(' ')

  // #690: the purge record detail is a small JSON object written by the sweep. It
  // carries no login, email or token by construction, so the page can read it —
  // the money is shown per currency because the aggregate never folds buckets.
  const purgeText = (row: AuditRow): string => {
    const raw = row.detail ?? ''
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return raw
    }
    if (typeof parsed !== 'object' || parsed === null) return raw
    const detail = parsed as { reason?: unknown; operator?: unknown; rows?: unknown; spend?: unknown }
    const parts: string[] = []
    if (typeof detail.reason === 'string' && detail.reason !== '') parts.push(detail.reason)
    if (typeof detail.operator === 'string' && detail.operator !== '') parts.push(detail.operator)
    if (typeof detail.rows === 'object' && detail.rows !== null) {
      const total = Object.values(detail.rows as Record<string, unknown>)
        .filter((n): n is number => typeof n === 'number')
        .reduce((sum, n) => sum + n, 0)
      parts.push(t(`${total} 行`, `${total} rows`))
    }
    const spend = detail.spend as { buckets?: unknown; unknownRequests?: unknown } | undefined
    if (spend !== undefined && Array.isArray(spend.buckets)) {
      const buckets = (spend.buckets as Array<{ currency?: unknown; amount?: unknown; requests?: unknown }>)
        .map((bucket) => `${String(bucket.currency ?? '')} ${Number(bucket.amount ?? 0).toFixed(4)} (${String(bucket.requests ?? 0)})`)
        .join(', ')
      if (buckets !== '') parts.push(buckets)
      if (typeof spend.unknownRequests === 'number' && spend.unknownRequests > 0) {
        parts.push(t(`${spend.unknownRequests} 条未计价`, `${spend.unknownRequests} unpriced`))
      }
    }
    return parts.join(' · ')
  }
  const purgeRows = purges
    .map((row) => {
      const label = row.action === 'trial.purged' ? t('已清理', 'Purged') : t('已保留', 'Kept')
      const badgeClass = row.action === 'trial.purged' ? 'badge bad' : 'badge'
      return `<tr data-purge-audit="${row.id}">
        <td><small class="muted">${escapeHtml(humanTimeShort(row.at))}</small></td>
        <td><span class="${badgeClass}">${escapeHtml(label)}</span></td>
        <td><small class="muted">${escapeHtml(purgeText(row))}</small></td>
      </tr>`
    })
    .join('')
  const purgeHtml = purges.length === 0
    ? stateCell(3, {
        kind: 'empty',
        title: t('还没有清理记录。', 'No purge records yet.'),
        body: t('清扫会在账号到期超过宽限期后写入一条。', 'The sweep writes one once an account is past the grace window.'),
      })
    : `<div class="table-scroll"><table><thead><tr>
        <th>${escapeHtml(t('时间', 'At'))}</th>
        <th>${escapeHtml(t('结果', 'Result'))}</th>
        <th>${escapeHtml(t('明细', 'Detail'))}</th>
      </tr></thead><tbody>${purgeRows}</tbody></table></div>`

  const body = `<section class="workspace-hero">
    <div class="workspace-intro">
      <div class="eyebrow">${escapeHtml(t('预览试用', 'Preview trials'))}</div>
      <h1>${escapeHtml(t('预览试用', 'Preview trials'))}</h1>
      <p class="muted">${escapeHtml(t('只读：显示注册天数、是否已用、豁免和到期。发信和停用由 #265 的清扫负责。', 'Read-only: registration age, use, exemptions and expiry. The sweep in #265 owns mail and revoking.'))}</p>
    </div>
    <div class="workspace-actions"><a class="btn btn-ghost" href="/admin">${escapeHtml(t('返回管理', 'Back to admin'))}</a></div>
  </section>
  <div class="row mb-12">${filters}</div>
  <section class="card">
    <div class="row between"><h2>${escapeHtml(t('试用概览', 'Trial overview'))}</h2><span class="fine">${escapeHtml(t(`共 ${counts.all} 个账号；第 ${TRIAL_DAYS - 2} 天起提醒。`, `${counts.all} accounts; reminders start on day ${TRIAL_DAYS - 2}.`))}</span></div>
    <div class="table-scroll"><table><thead><tr>
      <th>${escapeHtml(t('用户', 'User'))}</th>
      <th>${escapeHtml(t('注册', 'Registered'))}</th>
      <th>${escapeHtml(t('天数', 'Days'))}</th>
      <th>${escapeHtml(t('最近登录', 'Last sign-in'))}</th>
      <th>${escapeHtml(t('状态', 'Status'))}</th>
      <th>${escapeHtml(t('仓库', 'Repos'))}</th>
      <th>${escapeHtml(t('判定', 'Verdict'))}</th>
      <th>${escapeHtml(t('试用到期审计', 'Trial expired at'))}</th>
    </tr></thead><tbody>${rowsHtml}</tbody></table></div>
    <p class="fine">${escapeHtml(t('用户列只显示登录名；账号操作在支持视图里。', 'The user column shows the login only; account actions live in the support view.'))}</p>
  </section>
  <section class="card">
    <div class="row between"><h2>${escapeHtml(t('清理记录', 'Purge records'))}</h2><span class="fine">${escapeHtml(t(`宽限期 ${input.purgesGraceHours ?? 72} 小时；最近 ${purges.length} 条。`, `Grace window ${input.purgesGraceHours ?? 72}h; latest ${purges.length}.`))}</span></div>
    ${purgeHtml}
    <p class="fine">${escapeHtml(t('清理保留一行非个人信息：时间、原因、操作者、行数和按币种的消费汇总；不含登录名、邮箱或令牌。', 'A purge keeps one non-personal row: time, reason, operator, row counts and the spend per currency; no login, email or token.'))}</p>
  </section>`
  return layout({ title: t('预览试用', 'Preview trials'), viewer, body, config, locale, path: '/admin/trials', active: 'admin', notice, error })
}

export function adminDeploymentsPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  release: ReleaseSnapshot | null
  environments: Array<{ environment: string; latest: DeploymentRow | null; current: EnvironmentCurrent; drift: DriftAssessment }>
  deployments: DeploymentRow[]
  rollbacks: DeploymentRollbackRow[]
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, release, environments, deployments, rollbacks, notice, error } = input
  const t = translator(locale)
  const stateBadge = (state: string): string => {
    if (state === 'ok') return `<span class="badge good">${escapeHtml(t('正常', 'ok'))}</span>`
    if (state === 'behind') return `<span class="badge bad">${escapeHtml(t('落后', 'behind'))}</span>`
    if (state === 'mismatch') return `<span class="badge bad">${escapeHtml(t('不一致', 'mismatch'))}</span>`
    return `<span class="badge busy">${escapeHtml(t('未知', 'unknown'))}</span>`
  }
  const external = (url: string | null | undefined, label: string): string => {
    const value = String(url ?? '')
    if (!/^https?:\/\//.test(value)) return escapeHtml('—')
    return `<a class="link" href="${escapeHtml(value)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`
  }
  const commit = (sha: string): string => escapeHtml(sha.slice(0, 12))
  const alerts = environments.filter((entry) => entry.drift.alert)
  // #472 slice 3: drift is a page-level failure with a list, so it is one stack
  // entry that carries its own structure.
  const pageMessages: PageNotification[] = []
  if (alerts.length > 0) {
    pageMessages.push({
      level: 'error',
      key: 'deployment-drift',
      html: `<strong>${escapeHtml(t('部署漂移', 'Deployment drift'))}</strong><ul>${alerts.map((entry) => `<li><b>${escapeHtml(entry.environment)}</b> · ${escapeHtml(entry.drift.summary)}</li>`).join('')}</ul>`,
    })
  }
  const releaseLine = release === null
    ? `<p class="muted">${escapeHtml(t('这台实例还没有发布链快照，因此漂移只能按已记录的部署判断。', 'No release snapshot is recorded on this instance, so drift cannot name a released version.'))}</p>`
    : `<p class="muted">${escapeHtml(t('最新发布', 'Latest release'))}: <b>v${escapeHtml(String(release.version ?? ''))}</b>${String(release.commit ?? '') === '' ? '' : ` · ${escapeHtml(t('标签提交', 'tag commit'))} <code>${commit(String(release.commit ?? ''))}</code>`}${String(release.url ?? '') === '' ? '' : ` · ${external(release.url, t('GitHub Release', 'GitHub Release'))}`}</p>`
  const environmentRows = environments.length === 0
    ? stateCell(4, { kind: 'empty', title: t('还没有部署记录。', 'No deployment is recorded.'), body: t('在下方记录一次通过 canary 的部署后，漂移视图会开始比较。', 'Record a deployment after its canary gate passes; drift compares from then on.'), action: { href: '/admin', label: t('返回管理', 'Back to admin') } })
    : environments.map((entry) => {
        const row = entry.latest
        const current = entry.current
        const healthzBadge = current.healthz === null
          ? escapeHtml('—')
          : `<span class="badge ${current.healthz ? 'good' : 'bad'}">/healthz ${current.healthz ? 'ok' : 'fail'}</span>`
        const readyzBadge = current.readyz === null
          ? ''
          : `<br /><span class="badge ${current.readyz ? 'good' : 'bad'}">/readyz ${current.readyz ? 'ok' : 'fail'}</span>`
        return `<tr data-deployment-source="${escapeHtml(current.source)}">
          <td data-label="${escapeHtml(t('环境', 'Environment'))}"><strong>${escapeHtml(entry.environment)}</strong><br /><small class="muted">${escapeHtml(entry.drift.summary)}</small></td>
          <td data-label="${escapeHtml(t('版本', 'Version'))}">${current.source === 'none' ? escapeHtml('—') : `${current.version === null ? escapeHtml(t('未知版本', 'version unknown')) : `v${escapeHtml(current.version)}`}<br /><code>${commit(current.commit)}</code>${current.source === 'rollback' ? `<br /><small class="muted">${escapeHtml(t('回滚后', 'after a rollback'))}</small>` : ''}`}</td>
          <td data-label="${escapeHtml(t('镜像', 'Image'))}">${current.source === 'none' ? escapeHtml('—') : `<code>${escapeHtml(current.digest)}</code>`}</td>
          <td data-label="${escapeHtml(t('记录', 'Recorded'))}">${current.source === 'none' ? escapeHtml('—') : `${escapeHtml(humanTimeShort(current.recordedAt))}<br /><small class="muted">@${escapeHtml(current.operator)}</small>`}</td>
          <td data-label="${escapeHtml(t('健康', 'Health'))}">${healthzBadge}${readyzBadge}</td>
          <td data-label="${escapeHtml(t('漂移', 'Drift'))}">${stateBadge(entry.drift.state)}</td>
          <td data-label="${escapeHtml(t('发布', 'Release'))}">${row === null ? escapeHtml('—') : external(row.release_url, t('发布链接', 'release'))}</td>
        </tr>`
      }).join('')
  const deploymentRows = deployments.length === 0
    ? stateCell(7, { kind: 'empty', title: t('没有部署记录。', 'No deployment records.'), body: t('一条记录包含版本、提交、镜像摘要、时间和操作者。', 'A record carries the version, commit, image digest, time and operator.'), action: { href: '/admin', label: t('返回管理', 'Back to admin') } })
    : deployments.map((row) => `<tr>
        <td>${escapeHtml(humanTimeShort(row.created_at))}</td>
        <td>${escapeHtml(row.environment)}</td>
        <td>v${escapeHtml(row.version)}<br /><code>${commit(row.commit_sha)}</code></td>
        <td><code>${escapeHtml(row.image_digest)}</code></td>
        <td>@${escapeHtml(row.operator)}</td>
        <td><span class="badge ${row.healthz_ok === 1 ? 'good' : 'bad'}">/healthz</span> <span class="badge ${row.readyz_ok === 1 ? 'good' : 'bad'}">/readyz</span></td>
        <td>${external(row.release_url, t('链接', 'link'))}</td>
      </tr>`).join('')
  const rollbackRows = rollbacks.length === 0
    ? stateCell(6, { kind: 'empty', title: t('没有回滚记录。', 'No rollback records.'), body: t('回滚计划记录之前的摘要、提交、负责人和命令；Fledge 不会执行它。', 'A rollback plan records the previous digest, commit, owner and command; Fledge never runs it.'), action: { href: '/admin', label: t('返回管理', 'Back to admin') } })
    : rollbacks.map((row) => `<tr>
        <td>${escapeHtml(humanTimeShort(row.created_at))}</td>
        <td>${escapeHtml(row.environment)}<br /><small class="muted">${escapeHtml(row.decision)}</small></td>
        <td><code>${escapeHtml(row.previous_digest)}</code><br /><code>${commit(row.previous_commit)}</code></td>
        <td>@${escapeHtml(row.owner)}</td>
        <td><code>${escapeHtml(redactCommand(row.command))}</code></td>
        <td><span class="badge ${row.verified === 1 ? 'good' : 'busy'}">${escapeHtml(row.verified === 1 ? t('/healthz 已验证', '/healthz verified') : t('待验证', 'unverified'))}</span></td>
      </tr>`).join('')
  const body = `<a class="back" href="/admin">← ${escapeHtml(t('返回管理', 'Back to admin'))}</a>
    <section class="card">
      <div class="eyebrow">${escapeHtml(t('部署', 'Deployments'))}</div>
      <h1>${escapeHtml(t('部署与漂移', 'Deployments and drift'))}</h1>
      <p class="muted">${escapeHtml(t('只读记录：Fledge 比较已记录的部署与发布标签，记录 canary 结果和回滚决定，但从不执行主机部署、回滚或 SSH。', 'Records only: Fledge compares recorded deployments with the released tag and records canary results and rollback decisions, but never runs a host deploy, rollback or SSH.'))}</p>
      ${releaseLine}
    </section>
    <section class="card">
      <h2>${escapeHtml(t('环境', 'Environments'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('环境', 'Environment'))}</th><th>${escapeHtml(t('版本', 'Version'))}</th><th>${escapeHtml(t('镜像', 'Image'))}</th><th>${escapeHtml(t('记录', 'Recorded'))}</th><th>${escapeHtml(t('健康', 'Health'))}</th><th>${escapeHtml(t('漂移', 'Drift'))}</th><th>${escapeHtml(t('发布', 'Release'))}</th></tr></thead><tbody>${environmentRows}</tbody></table></div>
    </section>
    <section class="card">
      <h2>${escapeHtml(t('记录一次通过 canary 的部署', 'Record a deployment after the canary gate'))}</h2>
      <p class="muted">${escapeHtml(t('所有项都必须通过；缺一项就阻止写入部署记录。两个窗口都填上限，只填数字无法判定，同样阻止写入。', 'Every canary item must pass; a missing item blocks the deployment record. Both windows need the limit they are judged against: a number with no limit cannot be judged and blocks it too.'))}</p>
      <form method="post" action="/admin/deployments/promote" class="form">
        ${csrf(viewer)}
        <div class="row">
          <label>${escapeHtml(t('环境', 'Environment'))} <input name="environment" value="production" required pattern="[a-z0-9][a-z0-9-]{0,31}" /></label>
          <label>${escapeHtml(t('版本', 'Version'))} <input name="version" placeholder="0.3.2" required /></label>
          <label>${escapeHtml(t('提交', 'Commit'))} <input name="commit" placeholder="40-hex sha" required /></label>
          <label>${escapeHtml(t('镜像摘要', 'Image digest'))} <input name="image_digest" placeholder="sha256:..." required /></label>
        </div>
        <div class="row">
          <label>${escapeHtml(t('部署时间', 'Deployed at'))} <input name="deployed_at" placeholder="2026-11-13T10:00:00Z" required /></label>
          <label>${escapeHtml(t('操作者', 'Operator'))} <input name="operator" value="${escapeHtml(viewer.user.login)}" required /></label>
          <label>${escapeHtml(t('发布链接', 'Release URL'))} <input name="release_url" placeholder="https://github.com/.../releases/tag/v0.3.2" /></label>
        </div>
        <div class="row">
          <label class="check"><input type="checkbox" name="healthz_ok" value="1" /> /healthz</label>
          <label>${escapeHtml(t('状态码', 'Status'))} <input name="healthz_status" value="200" /></label>
          <label>${escapeHtml(t('健康版本', 'Health version'))} <input name="healthz_version" placeholder="0.3.2" /></label>
          <label>${escapeHtml(t('健康提交', 'Health commit'))} <input name="healthz_commit" placeholder="sha" /></label>
          <label class="check"><input type="checkbox" name="readyz_ok" value="1" /> /readyz</label>
          <label>${escapeHtml(t('状态码', 'Status'))} <input name="readyz_status" value="200" /></label>
        </div>
        <div class="row">
          <label class="check"><input type="checkbox" name="smoke_ok" value="1" /> ${escapeHtml(t('冒烟任务', 'Smoke job'))}</label>
          <label>${escapeHtml(t('任务 ID', 'Job ID'))} <input name="smoke_job" placeholder="job_..." /></label>
          <label class="check"><input type="checkbox" name="error_ok" value="1" /> ${escapeHtml(t('错误窗口', 'Error window'))}</label>
          <label>${escapeHtml(t('分钟', 'Minutes'))} <input name="error_window_minutes" placeholder="30" /></label>
          <label>${escapeHtml(t('错误数', 'Errors'))} <input name="error_count" placeholder="0" /></label>
          <label>${escapeHtml(t('错误上限', 'Error limit'))} <input name="error_threshold" placeholder="5" /></label>
        </div>
        <div class="row">
          <label class="check"><input type="checkbox" name="latency_ok" value="1" /> ${escapeHtml(t('延迟窗口', 'Latency window'))}</label>
          <label>${escapeHtml(t('分钟', 'Minutes'))} <input name="latency_window_minutes" placeholder="30" /></label>
          <label>${escapeHtml(t('p95 毫秒', 'p95 ms'))} <input name="latency_p95_ms" placeholder="120" /></label>
          <label>${escapeHtml(t('p95 上限（毫秒）', 'p95 limit (ms)'))} <input name="latency_threshold_ms" placeholder="300" /></label>
          <button class="btn" type="submit">${escapeHtml(t('记录部署', 'Record deployment'))}</button>
        </div>
      </form>
    </section>
    <section class="card">
      <h2>${escapeHtml(t('最近部署', 'Recent deployments'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('记录时间', 'Recorded'))}</th><th>${escapeHtml(t('环境', 'Environment'))}</th><th>${escapeHtml(t('版本 / 提交', 'Version / commit'))}</th><th>${escapeHtml(t('镜像', 'Image'))}</th><th>${escapeHtml(t('操作者', 'Operator'))}</th><th>${escapeHtml(t('健康', 'Health'))}</th><th>${escapeHtml(t('发布', 'Release'))}</th></tr></thead><tbody>${deploymentRows}</tbody></table></div>
    </section>
    <section class="card">
      <h2>${escapeHtml(t('记录回滚计划', 'Record a rollback plan'))}</h2>
      <p class="muted">${escapeHtml(t('计划必须命名已记录的上一份摘要和提交、负责人和命令。Fledge 只记录决定并核对 /healthz；命令由主机负责人执行，页面不运行它，也不暴露主机路径或令牌。', 'The plan must name a recorded previous digest and commit, an owner and a command. Fledge records the decision and checks /healthz; the host owner runs the command, and this page never runs it or exposes host paths or tokens.'))}</p>
      <form method="post" action="/admin/deployments/rollback" class="form">
        ${csrf(viewer)}
        <div class="row">
          <label>${escapeHtml(t('环境', 'Environment'))} <input name="environment" value="production" required pattern="[a-z0-9][a-z0-9-]{0,31}" /></label>
          <label>${escapeHtml(t('上一份摘要', 'Previous digest'))} <input name="previous_digest" placeholder="sha256:..." required /></label>
          <label>${escapeHtml(t('上一份提交', 'Previous commit'))} <input name="previous_commit" placeholder="sha" required /></label>
          <label>${escapeHtml(t('负责人', 'Owner'))} <input name="owner" value="${escapeHtml(viewer.user.login)}" required /></label>
        </div>
        <div class="row">
          <label>${escapeHtml(t('决定', 'Decision'))} <input name="decision" value="rollback" /></label>
          <label>${escapeHtml(t('命令', 'Command'))} <input name="command" placeholder="docker pull ghcr.io/...@sha256:..." required /></label>
          <label class="check"><input type="checkbox" name="healthz_ok" value="1" /> ${escapeHtml(t('/healthz 已验证', '/healthz verified'))}</label>
          <label>${escapeHtml(t('状态码', 'Status'))} <input name="healthz_status" value="200" /></label>
          <label>${escapeHtml(t('健康提交', 'Health commit'))} <input name="healthz_commit" placeholder="sha" /></label>
          <button class="btn" type="submit">${escapeHtml(t('记录决定', 'Record decision'))}</button>
        </div>
      </form>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('记录时间', 'Recorded'))}</th><th>${escapeHtml(t('环境 / 决定', 'Environment / decision'))}</th><th>${escapeHtml(t('上一份摘要 / 提交', 'Previous digest / commit'))}</th><th>${escapeHtml(t('负责人', 'Owner'))}</th><th>${escapeHtml(t('命令', 'Command'))}</th><th>${escapeHtml(t('核对', 'Check'))}</th></tr></thead><tbody>${rollbackRows}</tbody></table></div>
    </section>`
  return layout({ title: t('部署与漂移', 'Deployments and drift'), viewer, body, config, locale, path: '/admin/deployments', active: 'admin', notice, error, notifications: pageMessages })
}

export function adminWebhooksPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  deliveries: Array<{ delivery_id: string; event: string; action: string | null; received_at: string; processed_at: string | null; status: string; error: string | null; repository_full_name: string | null }>
  filters: { status: string; event: string }
  page: number
  pages: number
  total: number
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, deliveries, filters, page, pages, total, notice, error } = input
  const t = translator(locale)
  const query = (extra: Record<string, string | number>): string => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries({ ...filters, ...extra })) if (String(value) !== '') params.set(key, String(value))
    return params.toString()
  }
  const statusBadge = (status: string): string => {
    const cls = status === 'processed' ? 'good' : status === 'failed' ? 'bad' : 'busy'
    return `<span class="badge ${cls}">${escapeHtml(deliveryStatusLabel(t, status))}</span>`
  }
  const rows = deliveries.length === 0
    ? stateCell(6, { kind: 'empty', title: t('没有 webhook delivery。', 'No webhook deliveries.'), body: t('GitHub 推送事件后会出现在这里。', 'GitHub events appear here after delivery.'), action: { href: '/admin', label: t('返回管理', 'Back to admin') } })
    : deliveries.map((delivery) => `<tr>
        <td>${escapeHtml(humanTimeShort(delivery.received_at))}</td>
        <td><code>${escapeHtml(delivery.event)}</code>${delivery.action === null || delivery.action === '' ? '' : `<br /><small class="muted">${escapeHtml(delivery.action)}</small>`}</td>
        <td>${escapeHtml(delivery.repository_full_name ?? '—')}</td>
        <td>${statusBadge(delivery.status)}</td>
        <td>${delivery.error === null ? '—' : `<span title="${escapeHtml(delivery.error)}">${escapeHtml(delivery.error.slice(0, 160))}</span>`}</td>
        <td>${delivery.status !== 'failed' ? '' : `<form method="post" action="/admin/webhooks/${escapeHtml(delivery.delivery_id)}/retry">${csrf(viewer)}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('重试', 'Retry'))}</button></form>`}</td>
      </tr>`).join('')
  const body = `<a class="back" href="/admin">← ${escapeHtml(t('返回管理', 'Back to admin'))}</a>
  <section class="card">
    <div class="row between"><div><div class="eyebrow">${escapeHtml(t('WEBHOOK', 'WEBHOOK'))}</div><h1>${escapeHtml(t('Webhook 投递', 'Webhook deliveries'))}</h1><p class="muted">${escapeHtml(t(`最近 ${total} 条；只显示元数据，不显示 payload。`, `Latest ${total}; metadata only, payload is not shown.`))}</p></div></div>
    <form method="get" action="/admin/webhooks" class="form">
      <div class="row">
        <label>${escapeHtml(t('状态', 'Status'))} <select name="status"><option value="">${escapeHtml(t('全部', 'All'))}</option>${['processing', 'processed', 'failed'].map((value) => `<option value="${value}"${filters.status === value ? ' selected' : ''}>${escapeHtml(deliveryStatusLabel(t, value))}</option>`).join('')}</select></label>
        <label>${escapeHtml(t('事件', 'Event'))} <input name="event" value="${escapeHtml(filters.event)}" placeholder="check_suite" /></label>
        <button class="btn" type="submit">${escapeHtml(t('筛选', 'Filter'))}</button>
      </div>
    </form>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('收到', 'Received'))}</th><th>${escapeHtml(t('事件', 'Event'))}</th><th>${escapeHtml(t('仓库', 'Repository'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('错误', 'Error'))}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    ${pages <= 1 ? '' : `<div class="row between mt-12"><span class="fine">${escapeHtml(t(`第 ${page} / ${pages} 页`, `Page ${page} of ${pages}`))}</span><div class="row"><a class="btn btn-ghost btn-small" href="/admin/webhooks?${query({ page: Math.max(1, page - 1) })}">${escapeHtml(t('上一页', 'Previous'))}</a><a class="btn btn-ghost btn-small" href="/admin/webhooks?${query({ page: Math.min(pages, page + 1) })}">${escapeHtml(t('下一页', 'Next'))}</a></div></div>`}
  </section>`
  return layout({ title: t('Webhook 投递', 'Webhook deliveries'), viewer, body, config, locale, path: '/admin/webhooks', active: 'admin', notice, error })
}

// #544 slice 7: the outbox's operator surface. It answers the one question a
// log line could not: did this notification arrive, may it have arrived, or is
// it waiting for someone? `unknown` never reads as zero or as failure — it is
// named, because only a person can decide to risk a duplicate.
function outboxStateLabel(t: Translate, state: string): string {
  const labels: Record<string, [string, string]> = {
    pending: ['待发送', 'Queued'],
    sending: ['发送中', 'Sending'],
    sent: ['已送达', 'Delivered'],
    retry: ['待重试', 'Retrying'],
    unknown: ['结果未知', 'Unknown'],
    dead: ['永久失败', 'Failed'],
    blocked: ['受阻', 'Blocked'],
  }
  const found = labels[state]
  return found === undefined ? state : t(found[0], found[1])
}

export function adminNotificationsPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  rows: NotificationOutboxRow[]
  counts: Array<{ state: string; count: number }>
  filters: { state: string; transport: string }
  page: number
  pages: number
  total: number
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, rows, counts, filters, page, pages, total, notice, error } = input
  const t = translator(locale)
  const query = (extra: Record<string, string | number>): string => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries({ ...filters, ...extra })) if (String(value) !== '') params.set(key, String(value))
    return params.toString()
  }
  const badge = (state: string): string => {
    const cls = state === 'sent' ? 'good' : state === 'dead' || state === 'blocked' ? 'bad' : 'busy'
    return `<span class="badge ${cls}">${escapeHtml(outboxStateLabel(t, state))}</span>`
  }
  const resentable = (state: string): boolean => state === 'retry' || state === 'unknown' || state === 'dead' || state === 'blocked'
  const transportLabel = (transport: string): string => transport === 'email' ? t('邮件', 'Email') : t('Webhook', 'Webhook')
  const destinationText = (row: NotificationOutboxRow): string => {
    if (row.transport === 'webhook') return 'webhook'
    return row.destination === '' ? '—' : maskEmail(row.destination)
  }
  const summary = counts.length === 0
    ? `<span class="fine">${escapeHtml(t('还没有通知。', 'No notifications yet.'))}</span>`
    : `<div class="row">${counts.map((entry) => `<span class="badge ${entry.state === 'sent' ? 'good' : entry.state === 'dead' || entry.state === 'blocked' ? 'bad' : 'busy'}">${escapeHtml(outboxStateLabel(t, entry.state))} ${entry.count}</span>`).join(' ')}</div>`
  const bodyRows = rows.length === 0
    ? stateCell(7, { kind: 'empty', title: t('没有匹配的通知。', 'No matching notifications.'), body: t('发送任务、摘要或提问后，投递状态会出现在这里。', 'Delivery state appears here after a job, digest or question notification.'), action: { href: '/admin', label: t('返回管理', 'Back to admin') } })
    : rows.map((row) => `<tr>
        <td>${escapeHtml(humanTimeShort(row.created_at))}</td>
        <td>${escapeHtml(transportLabel(row.transport))}<br /><small class="muted">${escapeHtml(destinationText(row))}</small></td>
        <td>${badge(row.state)}</td>
        <td>${row.attempts}</td>
        <td>${row.last_error === null ? '—' : `<span title="${escapeHtml(row.last_error)}">${escapeHtml(row.last_error.slice(0, 160))}</span>`}</td>
        <td>${row.sent_at === null ? '—' : escapeHtml(humanTimeShort(row.sent_at))}</td>
        <td>${resentable(row.state) ? `<form method="post" action="/admin/notifications/${escapeHtml(row.id)}/resend">${csrf(viewer)}<button class="btn btn-ghost btn-small" type="submit">${escapeHtml(t('重发', 'Resend'))}</button></form>` : ''}</td>
      </tr>`).join('')
  const body = `<a class="back" href="/admin">← ${escapeHtml(t('返回管理', 'Back to admin'))}</a>
  <section class="card">
    <div class="row between"><div><div class="eyebrow">${escapeHtml(t('发件箱', 'OUTBOX'))}</div><h1>${escapeHtml(t('通知发件箱', 'Notification outbox'))}</h1><p class="muted">${escapeHtml(t(`最近 ${total} 条；只显示元数据和错误，不显示邮件或 webhook 正文。`, `Latest ${total}; metadata and errors only, the body is not shown.`))}</p></div>${summary}</div>
    <form method="get" action="/admin/notifications" class="form">
      <div class="row">
        <label>${escapeHtml(t('状态', 'State'))} <select name="state"><option value="">${escapeHtml(t('全部', 'All'))}</option>${['pending', 'sending', 'sent', 'retry', 'unknown', 'dead', 'blocked'].map((value) => `<option value="${value}"${filters.state === value ? ' selected' : ''}>${escapeHtml(outboxStateLabel(t, value))}</option>`).join('')}</select></label>
        <label>${escapeHtml(t('通道', 'Transport'))} <select name="transport"><option value="">${escapeHtml(t('全部', 'All'))}</option><option value="email"${filters.transport === 'email' ? ' selected' : ''}>${escapeHtml(t('邮件', 'Email'))}</option><option value="webhook"${filters.transport === 'webhook' ? ' selected' : ''}>${escapeHtml(t('Webhook', 'Webhook'))}</option></select></label>
        <button class="btn" type="submit">${escapeHtml(t('筛选', 'Filter'))}</button>
      </div>
    </form>
    <p class="fine">${escapeHtml(t('“结果未知”表示请求可能已经送达，系统不会自动重发；重发会使用同一个幂等键，可能产生重复。', 'Unknown means the request may have arrived; it is not resent automatically. A resend reuses the same idempotency key and may duplicate.'))}</p>
    <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('创建', 'Created'))}</th><th>${escapeHtml(t('通道', 'Transport'))}</th><th>${escapeHtml(t('状态', 'State'))}</th><th>${escapeHtml(t('尝试', 'Attempts'))}</th><th>${escapeHtml(t('错误', 'Error'))}</th><th>${escapeHtml(t('送达', 'Delivered'))}</th><th></th></tr></thead><tbody>${bodyRows}</tbody></table></div>
    ${pages <= 1 ? '' : `<div class="row between mt-12"><span class="fine">${escapeHtml(t(`第 ${page} / ${pages} 页`, `Page ${page} of ${pages}`))}</span><div class="row"><a class="btn btn-ghost btn-small" href="/admin/notifications?${query({ page: Math.max(1, page - 1) })}">${escapeHtml(t('上一页', 'Previous'))}</a><a class="btn btn-ghost btn-small" href="/admin/notifications?${query({ page: Math.min(pages, page + 1) })}">${escapeHtml(t('下一页', 'Next'))}</a></div></div>`}
  </section>`
  return layout({ title: t('通知发件箱', 'Notification outbox'), viewer, body, config, locale, path: '/admin/notifications', active: 'admin', notice, error })
}

export function adminSupportPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  user: UserRow
  repos: RepoRow[]
  jobs: JobRow[]
  audit: AuditRow[]
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, user, repos, jobs, audit, notice, error } = input
  const t = translator(locale)
  const usersById = new Map([[user.id, user.login]])
  // #691: the account's danger zone is a link, not an inline form — the preview
  // names the blast radius before the confirm asks for the exact login.
  const danger = viewer.user.role === 'superadmin'
    ? `<section class="card" id="danger"><h2>${escapeHtml(t('危险操作', 'Danger zone'))}</h2><p class="muted">${escapeHtml(t('删除账号会取消其任务、停止并移除实例、撤销 token、删除仓库与全部关联数据，并写入一条不含登录名、邮箱、token 或用户 ID 的删除记录；备份仍会在保留窗口内保留该账号。这里只删除 Fledge 自己的记录：不会卸载 GitHub App，GitHub 上已有的安装仍然保持、保留仓库访问权限并继续发送 webhook——如需移除，请在 GitHub 的 Settings → Applications → Installed GitHub Apps 中操作。', 'Deleting the account cancels its jobs, stops and removes its instances, revokes its tokens, erases its repositories and related rows, and writes one record with no login, email, token or user id; backups keep the account until their retention window ends. It deletes Fledge\'s own records only: it does not uninstall the GitHub App, so an installation that exists on GitHub stays installed with its repository access and keeps sending webhooks — remove it on GitHub under Settings → Applications → Installed GitHub Apps.'))}</p>${user.id === viewer.user.id ? `<p class="fine">${escapeHtml(t('不能删除自己的账号。', 'You cannot delete your own account.'))}</p>` : `<a class="btn btn-danger" href="/admin/users/${escapeHtml(user.id)}/delete">${escapeHtml(t('删除账号…', 'Delete account…'))}</a>`}</section>`
    : ''
  const repoRows = repos.length === 0
    ? stateCell(4, { kind: 'empty', title: t('没有仓库。', 'No repositories.'), body: t('这个用户还没有接入仓库。', 'This user has not connected a repository.'), action: { href: '/admin#users', label: t('查看用户', 'View users') } })
    : repos.map((repo) => `<tr><td data-label="${escapeHtml(t('仓库', 'Repository'))}"><strong>${escapeHtml(repo.upstream_owner || repo.owner)}/${escapeHtml(repo.upstream_name || repo.name)}</strong></td><td data-label="${escapeHtml(t('角色', 'Role'))}"><span class="badge kind">${escapeHtml(repoRoleLabel(t, repo.repo_role))}</span></td><td data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, repo.last_status ?? 'idle')}</td><td data-label="${escapeHtml(t('上次运行', 'Last run'))}">${escapeHtml(humanTimeShort(repo.last_run_at))}</td></tr>`).join('')
  const jobRows = jobs.length === 0
    ? stateCell(4, { kind: 'empty', title: t('没有任务。', 'No jobs.'), body: t('这个仓库还没有跑过任务。', 'This repository has not run a job yet.'), action: { href: '/dashboard#jobs', label: t('查看任务', 'View jobs') } })
    : jobs.map((job) => `<tr><td data-label="${escapeHtml(t('任务', 'Job'))}"><a href="/admin/jobs/${escapeHtml(job.id)}"><code>${escapeHtml(job.id)}</code></a></td><td data-label="${escapeHtml(t('状态', 'Status'))}">${badge(t, job.status)} <span class="badge kind">${escapeHtml(jobKindLabel(t, job))}</span></td><td data-label="PR">${escapeHtml(job.pr_url ?? '—')}</td><td data-label="${escapeHtml(t('创建', 'Created'))}">${escapeHtml(humanTimeShort(job.created_at))}</td></tr>`).join('')
  const body = `<a class="back" href="/admin">← ${escapeHtml(t('返回管理', 'Back to admin'))}</a>
    <section class="card"><div class="eyebrow">${escapeHtml(t('支持视图', 'SUPPORT VIEW'))}</div><h1>@${escapeHtml(user.login)}</h1><p class="muted">${badge(t, user.status)} · ${escapeHtml(roleLabel(t, user.role))} · ${escapeHtml(t('加入于', 'Joined'))} ${escapeHtml(humanTimeShort(user.created_at))}</p><p class="fine">${escapeHtml(t('只读；不会修改用户数据或触发任务。', 'Read-only; no user data or jobs are changed.'))}</p></section>
    <section class="card"><h2>${escapeHtml(t('仓库', 'Repositories'))}</h2><div class="table-scroll"><table class="table-cards"><thead><tr><th>${escapeHtml(t('仓库', 'Repository'))}</th><th>${escapeHtml(t('角色', 'Role'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>${escapeHtml(t('上次运行', 'Last run'))}</th></tr></thead><tbody>${repoRows}</tbody></table></div></section>
    <section class="card"><h2>${escapeHtml(t('最近任务', 'Recent jobs'))}</h2><div class="table-scroll"><table class="table-cards"><thead><tr><th>${escapeHtml(t('任务', 'Job'))}</th><th>${escapeHtml(t('状态', 'Status'))}</th><th>PR</th><th>${escapeHtml(t('创建', 'Created'))}</th></tr></thead><tbody>${jobRows}</tbody></table></div></section>
    <section class="card"><h2>${escapeHtml(t('审计', 'Audit'))}</h2>${auditRows(locale, audit, usersById, true)}</section>${danger}`
  return layout({ title: `${t('支持视图', 'Support view')} @${user.login}`, viewer, body, config, locale, path: `/admin/users/${user.id}`, active: 'admin', notice, error })
}

// #691: the read-only preview of an account deletion. It names exactly what the
// confirm removes, why the route may refuse, and what a backup keeps; the form
// carries the exact-login check the route enforces. Nothing here writes.
export function adminDeleteUserPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  user: UserRow
  counts: { repos: number; jobs: number; running: number; queued: number; instances: number; tokens: number; installations: number; errorReports: number; feedbackTriage: number }
  blocked: 'self' | 'last_superadmin' | null
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, user, counts, blocked, notice, error } = input
  const t = translator(locale)
  const blockedText = blocked === 'self'
    ? t('不能删除自己的账号。请让另一个超级管理员操作。', 'You cannot delete your own account. Ask another superadmin to do it.')
    : blocked === 'last_superadmin'
      ? t('这是最后一个超级管理员账号；删除后平台将无人可以管理。', 'This is the last superadmin account; deleting it would leave the platform unmanaged.')
      : ''
  const countRow = (label: string, value: number): string => `<tr><td data-label="${escapeHtml(t('项目', 'Item'))}">${escapeHtml(label)}</td><td data-label="${escapeHtml(t('数量', 'Count'))}"><strong>${value}</strong></td></tr>`
  const rows = [
    countRow(t('仓库', 'Repositories'), counts.repos),
    countRow(t('任务（全部）', 'Jobs (all)'), counts.jobs),
    countRow(t('运行中的任务', 'Running jobs'), counts.running),
    countRow(t('排队中的任务', 'Queued jobs'), counts.queued),
    countRow(t('FlyBot 实例', 'FlyBot instances'), counts.instances),
    countRow(t('API token', 'API tokens'), counts.tokens),
    // #841: the row is Fledge's own record; the confirm makes no GitHub call.
    countRow(t('GitHub 安装记录', 'GitHub installation records'), counts.installations),
    // #846: these two rows outlive the account on their own — the foreign key
    // clears their `user_id` instead of deleting them — so the preview names them
    // rather than promising a teardown it does not perform.
    countRow(t('错误报告', 'Error reports'), counts.errorReports),
    countRow(t('反馈分诊记录', 'Feedback triage records'), counts.feedbackTriage),
  ].join('')
  const empty = counts.repos + counts.jobs + counts.instances + counts.tokens + counts.installations + counts.errorReports + counts.feedbackTriage === 0
  const form = blocked === null
    ? `<form method="post" action="/admin/users/${escapeHtml(user.id)}/delete" class="form">
        ${csrf(viewer)}
        <label>${escapeHtml(t('输入完整的 GitHub 登录名确认', 'Type the exact GitHub login to confirm'))} <code>@${escapeHtml(user.login)}</code> <input name="confirmLogin" autocomplete="off" required aria-required="true" /></label>
        <p class="fine">${escapeHtml(t(`这个操作需要 ${config.recentAuthMinutes} 分钟内的 GitHub 确认；如果会话已过期，会先跳转到重新授权，确认后请再次提交。`, `This action needs a GitHub confirmation within ${config.recentAuthMinutes} minutes; a stale session is sent to re-authorize first, then the form must be submitted again.`))}</p>
        <div class="row"><button class="btn btn-danger" type="submit" data-confirm="${escapeHtml(t('删除这个账号及其全部关联数据？此操作不能撤销。', 'Delete this account and everything linked to it? This cannot be undone.'))}">${escapeHtml(t('永久删除账号', 'Delete account permanently'))}</button><a class="btn btn-ghost" href="/admin/users/${escapeHtml(user.id)}">${escapeHtml(t('取消', 'Cancel'))}</a></div>
      </form>`
    : `<div class="banner bad" role="alert">${escapeHtml(blockedText)}</div>`
  const body = `<a class="back" href="/admin/users/${escapeHtml(user.id)}">← ${escapeHtml(t('返回支持视图', 'Back to support view'))}</a>
    <section class="card">
      <div class="eyebrow">${escapeHtml(t('账号删除', 'Account deletion'))}</div>
      <h1>${escapeHtml(t('删除账号', 'Delete account'))} @${escapeHtml(user.login)}</h1>
      <p class="muted">${badge(t, user.status)} · ${escapeHtml(roleLabel(t, user.role))} · ${escapeHtml(t('加入于', 'Joined'))} ${escapeHtml(humanTimeShort(user.created_at))}</p>
      <div class="banner warn" id="backup-window">${escapeHtml(t(`备份会保留这个账号最近的 ${config.backup.keepEncrypted} 份本地加密副本（份数由 BACKUP_KEEP_ENCRYPTED 决定）；本次删除不会擦除备份。`, `Backups keep the most recent ${config.backup.keepEncrypted} local encrypted copies of this account (the count is set by BACKUP_KEEP_ENCRYPTED); this deletion does not erase backups.`))}</div>
      <h2>${escapeHtml(t('将要移除的内容', 'What will be removed'))}</h2>
      <div class="table-scroll"><table class="table-cards"><thead><tr><th>${escapeHtml(t('项目', 'Item'))}</th><th>${escapeHtml(t('数量', 'Count'))}</th></tr></thead><tbody>${rows}</tbody></table></div>
      ${counts.installations === 0 ? '' : `<p class="muted">${escapeHtml(t('上表中的 GitHub 安装记录只是 Fledge 自己的行。这里不会卸载 GitHub App：安装在账号或组织上仍然保持，保留仓库访问权限，并继续向本部署发送 webhook。如需移除，请在 GitHub 的 Settings → Applications → Installed GitHub Apps 中操作。', 'The GitHub installation records above are Fledge\'s own rows. This does not uninstall the GitHub App: the installation stays installed on the account or organization, keeps its repository access and keeps sending its webhooks to this deployment. Remove it on GitHub under Settings → Applications → Installed GitHub Apps.'))}</p>`}
      ${empty ? `<p class="fine">${escapeHtml(t('这个账号没有仓库、任务、实例、token、安装记录、错误报告或反馈分诊记录；确认只会删除账号行和凭据。', 'This account has no repositories, jobs, instances, tokens, installation records, error reports or feedback triage records; confirming removes only the account row and its credentials.'))}</p>` : ''}
      <p class="muted">${escapeHtml(t('确认会先取消任务、停止并移除实例、撤销 token，然后用与试用清理相同的事务删除账号行和关联数据，最后写入一条不含登录名、邮箱、token 或用户 ID 的记录，其中包含花费汇总。任何步骤失败都会记录失败的步骤名，账号保持可见，再次提交同一确认即可重试。', 'Confirm first cancels jobs, stops and removes instances and revokes tokens, then erases the account row and its related data with the same transaction the trial purge uses, and finally writes one record with no login, email, token or user id that carries the spend aggregate. A failed step is recorded by name, the account stays visible, and submitting the same confirmation again retries it.'))}</p>
      ${form}
    </section>`
  return layout({ title: `${t('删除账号', 'Delete account')} @${user.login}`, viewer, body, config, locale, path: `/admin/users/${user.id}/delete`, active: 'admin', notice, error })
}

// #362: the owner's own search. The route has already scoped the query to
// `viewer.user.id` and validated every filter, so this only renders; a section
// that matches nothing says so and offers the next step instead of going blank.
export function searchPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repos: RepoRow[]
  filters: { q: string; repo: string; status: string; kind: string; from: string; to: string }
  results: OwnedSearch | null
  cap: number
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repos, filters, results, cap, notice, error } = input
  const t = translator(locale)
  // A goal or an audit detail can quote a support conversation, so a full address
  // is masked on the way out even when the row itself carries one.
  const text = (value: string | null | undefined): string => escapeHtml(String(value ?? '').replace(/[\w.+-]+@[\w.-]+/g, '***@***'))
  const labels = new Map(repos.map((repo) => [repo.id, `${repo.upstream_owner || repo.owner}/${repo.upstream_name || repo.name}`]))
  // #1010: this renderer drew the Repositories, Jobs, Work items and Audit cards
  // on the person's search page with a bare `<th>`, so a screen reader read the
  // value and dropped the column it belongs to. The filtered-result card on
  // /admin/search already declared the scope; the four cards this one draws did not.
  const table = (title: string, heads: string[], rows: string[], note: boolean, badgeText = ''): string => rows.length === 0 ? '' : `<section class="card"><h2>${escapeHtml(title)}${badgeText === '' ? '' : ` <span class="badge">${escapeHtml(badgeText)}</span>`}</h2><div class="table-scroll"><table><thead><tr>${heads.map((head) => `<th scope="col">${escapeHtml(head)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>${note ? `<p class="fine">${escapeHtml(t('还有更多结果，缩小关键词或加筛选。', 'More results — narrow the keyword or add a filter.'))}</p>` : ''}</section>`
  const open = (url: string | null): string => url === null ? '—' : `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(t('打开', 'Open'))}</a>`
  // The empty state goes through the shared renderer like the other four kinds:
  // a hand-built copy carried a literal '0' where the SVG set belongs, so this
  // page was the one place the icon contract did not hold.
  const empty = (title: string, body: string): string => renderState({ kind: 'empty', title, body, action: { href: '/console', label: t('回到工作区', 'Back to workspace') } })
  const [reposOut, jobsOut, itemsOut, auditOut] = [results?.repos.rows ?? [], results?.jobs.rows ?? [], results?.workItems.rows ?? [], results?.audit.rows ?? []]
  const sections = [
    table(t('仓库', 'Repositories'), [t('仓库', 'Repository'), t('状态', 'Status')], reposOut.map((row) => `<tr><td><a href="/repos/${escapeHtml(row.id)}">${text(`${row.owner}/${row.name}`)}</a></td><td>${escapeHtml(row.enabled === 1 ? t('已启用', 'enabled') : t('已暂停', 'paused'))}</td></tr>`), results?.repos.capped === true),
    table(t('任务', 'Jobs'), [t('任务', 'Job'), t('状态', 'Status'), t('摘要', 'Summary'), 'PR / Issue'], jobsOut.map((job) => `<tr><td><a href="/repos/${escapeHtml(job.repo_id)}/jobs/${escapeHtml(job.id)}"><code>${text(job.id)}</code></a><br /><span class="fine">${text(labels.get(job.repo_id) ?? job.repo_id)}</span></td><td>${badge(t, job.status)} <span class="badge kind">${text(jobKindLabel(t, job))}</span></td><td>${text(redact(job.summary ?? job.error ?? job.goal))}</td><td>${open(job.pr_url ?? job.issue_url)}</td></tr>`), results?.jobs.capped === true),
    table(t('工作项', 'Work items'), [t('工作项', 'Work item'), t('状态', 'Status'), 'PR / Issue'], itemsOut.map((item) => `<tr><td><a href="/repos/${escapeHtml(item.repo_id)}/workspace">${text(item.title)}</a><br /><span class="fine">${text(labels.get(item.repo_id) ?? item.repo_id)} · ${text(item.id)}</span></td><td>${text(workItemStateLabel(t, item.state))}</td><td>${open(item.pr_url ?? item.issue_url)}</td></tr>`), results?.workItems.capped === true),
    // Audit rows carry no repository, so that filter does not narrow them and the
    // section says so rather than quietly returning another repository's trail.
    table(t('审计', 'Audit'), [t('时间', 'When'), t('动作', 'Action'), t('说明', 'Detail')], auditOut.map((row) => `<tr><td>${escapeHtml(humanTimeShort(row.at))}</td><td><code>${text(row.action)}</code></td><td>${text(row.detail ?? '—')}</td></tr>`), results?.audit.capped === true, filters.repo === '' ? '' : t('不限仓库', 'not scoped by repository')),
  ].join('')
  const option = (value: string, label: string, selected: string): string => `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`
  const all = t('全部', 'All')
  const statusOptions = ['', ...JOB_FILTER_STATUSES].map((value) => option(value, value === '' ? all : statusFilterLabel(t, value), filters.status)).join('')
  // #568: `/search` applies the `kind` it is given, so an applied kind the form
  // does not offer — `discover`, or a token no job can have — is still the
  // selected option: visible, named and clearable, never hidden behind 全部类型 /
  // All kinds while the WHERE clause narrows by something else. The value is
  // clipped but never validated, so it is built by `option()`, which escapes it.
  const kindValues = filters.kind !== '' && !(JOB_FILTER_KINDS as string[]).includes(filters.kind) ? [...JOB_FILTER_KINDS, filters.kind] : [...JOB_FILTER_KINDS]
  const kindOptions = ['', ...kindValues].map((value) => option(value, value === '' ? all : kindFilterLabel(t, value), filters.kind)).join('')
  const body = `<a class="back" href="/console">← ${escapeHtml(t('返回工作区', 'Back to workspace'))}</a>
    <section class="card"><div class="eyebrow">${escapeHtml(t('搜索', 'Search'))}</div><h1>${escapeHtml(t('在你的数据里查找', 'Search your own data'))}</h1><p class="muted">${escapeHtml(t(`只查你自己：仓库、任务、工作项和审计。每类最多显示前 ${cap} 条。`, `Your own data only: repositories, jobs, work items and audit. First ${cap} results per section.`))}</p>
      <form method="get" action="/search" class="form"><div class="row"><label>${escapeHtml(t('关键词', 'Query'))} <input name="q" value="${escapeHtml(filters.q)}" placeholder="${escapeHtml(t('任务 id、PR 链接、摘要…', 'job id, PR link, summary…'))}" /></label><label>${escapeHtml(t('仓库', 'Repository'))} <select name="repo">${[option('', t('全部仓库', 'All repositories'), filters.repo), ...repos.map((repo) => option(repo.id, labels.get(repo.id) ?? repo.id, filters.repo))].join('')}</select></label><label>${escapeHtml(t('状态', 'Status'))} <select name="status">${statusOptions}</select></label><label>${escapeHtml(t('类型', 'Kind'))} <select name="kind">${kindOptions}</select></label><label>${escapeHtml(t('从', 'From'))} <input name="from" value="${escapeHtml(filters.from)}" placeholder="YYYY-MM-DD" /></label><label>${escapeHtml(t('到', 'To'))} <input name="to" value="${escapeHtml(filters.to)}" placeholder="YYYY-MM-DD" /></label><button class="btn" type="submit">${escapeHtml(t('搜索', 'Search'))}</button></div></form></section>
    ${results === null ? empty(t('输入关键词开始搜索。', 'Type a keyword to search.'), t('搜索范围只有你自己：仓库、任务、工作项和审计。', 'The scope is your own data only: repositories, jobs, work items and audit.')) : sections === '' ? empty(t('没有匹配的结果。', 'No matches.'), t('换一个关键词、缩短它，或增加一项筛选来缩小范围；清空筛选会扩大范围。', 'Try another keyword, shorten it, or add a filter to narrow the search; clearing a filter widens it.') + (filters.kind === '' ? '' : ' ' + t(`当前类型：${kindFilterLabel(t, filters.kind)}。`, `Kind: ${kindFilterLabel(t, filters.kind)}.`))) : sections}`
  return layout({ title: t('搜索', 'Search'), viewer, body, config, locale, path: '/search', active: 'console', notice, error })
}

// #459: the newest export a viewer's scope produced, as the trail recorded it.
export type LastExport = { at: string; rows: number; scope: string; sha256: string }

export function adminSearchPage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  jobs: JobRow[]
  audit: AuditRow[]
  usersById: Map<string, string>
  filters: { q: string; status: string; kind: string; priority: string; action: string; from: string; to: string; view: 'jobs' | 'audit' }
  jobsPage: number
  jobsTotal: number
  auditPage: number
  auditTotal: number
  perPage: number
  lastJobsExport: LastExport | null
  lastAuditExport: LastExport | null
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, jobs, audit, usersById, filters, jobsPage, jobsTotal, auditPage, auditTotal, perPage, lastJobsExport, lastAuditExport, notice, error } = input
  const t = translator(locale)
  // #459: the newest export for this viewer's scope, so the page does not send
  // them paging the audit table by hand to learn what the last file was.
  const lastExportLine = (row: LastExport | null): string => row === null ? '' : `<p class="fine" data-last-export>${escapeHtml(t('上次导出', 'Last export'))} ${escapeHtml(humanTimeShort(row.at))} · ${escapeHtml(t('行数', 'rows'))} ${row.rows} · ${escapeHtml(t('范围', 'scope'))} ${escapeHtml(row.scope)} · sha256 ${escapeHtml(row.sha256.slice(0, 8))}</p>`
  const query = (values: Record<string, string | number>): string => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (String(value) !== '') params.set(key, String(value))
    return params.toString()
  }
  const jobRows = jobs.length === 0
    ? stateCell(4, { kind: 'empty', title: t('没有匹配的任务。', 'No matching jobs.'), body: t('换一个关键词，或清空筛选。', 'Try another keyword, or clear the filter.'), action: { href: '/admin', label: t('回到管理', 'Back to admin') } })
    : jobs.map((job) => `<tr><td><a href="/admin/jobs/${escapeHtml(job.id)}"><code>${escapeHtml(job.id)}</code></a></td><td>${badge(t, job.status)} <span class="badge kind">${escapeHtml(jobKindLabel(t, job))}</span></td><td>${escapeHtml(usersById.get(job.user_id) ?? job.user_id)}</td><td>${escapeHtml(job.pr_url ?? job.issue_url ?? '—')}</td></tr>`).join('')
  const auditTable = auditRows(locale, audit, usersById, false)
  const jobQuery = query({ q: filters.q, status: filters.status, kind: filters.kind, priority: filters.priority })
  const auditQuery = query({ q: filters.q, action: filters.action, from: filters.from, to: filters.to })
  const view = filters.view
  const isAudit = view === 'audit'
  const hasFilter = [filters.q, filters.status, filters.kind, filters.priority, filters.action, filters.from, filters.to].some((value) => value !== '')
  const tabHref = (target: 'jobs' | 'audit'): string => `/admin/search?${query({ view: target, q: filters.q })}`
  const tab = (target: 'jobs' | 'audit', label: string, total: number): string =>
    `<a class="search-tab${view === target ? ' is-active' : ''}" href="${escapeHtml(tabHref(target))}"${view === target ? ' aria-current="page"' : ''}>${escapeHtml(label)} <span class="count">${total}</span></a>`
  const queryField = `<label class="filter-query">${escapeHtml(t('关键词', 'Query'))}<input type="search" name="q" value="${escapeHtml(filters.q)}" placeholder="${escapeHtml(t('搜索任务、仓库、用户或审计详情', 'Search jobs, repositories, users or audit detail'))}" autocomplete="off" /></label>`
  const statusField = `<label>${escapeHtml(t('状态', 'Status'))}<select name="status"><option value="">${escapeHtml(t('全部状态', 'All statuses'))}</option>${JOB_FILTER_STATUSES.map((status) => `<option value="${status}"${filters.status === status ? ' selected' : ''}>${escapeHtml(statusFilterLabel(t, status))}</option>`).join('')}</select></label>`
  const kindField = `<label>${escapeHtml(t('类型', 'Kind'))}<select name="kind"><option value="">${escapeHtml(t('全部类型', 'All kinds'))}</option>${JOB_FILTER_KINDS.map((kind) => `<option value="${kind}"${filters.kind === kind ? ' selected' : ''}>${escapeHtml(kindFilterLabel(t, kind))}</option>`).join('')}</select></label>`
  const priorityField = `<label>${escapeHtml(t('优先级', 'Priority'))}<select name="priority"><option value="">${escapeHtml(t('全部级别', 'All levels'))}</option>${PRIORITY_LEVELS.map((level) => `<option value="${level}"${filters.priority === level ? ' selected' : ''}>${escapeHtml(level)} — ${escapeHtml(priorityLevelLabel(t, level))}</option>`).join('')}</select></label>`
  const actionField = `<label>${escapeHtml(t('动作', 'Action'))}<input type="search" name="action" value="${escapeHtml(filters.action)}" placeholder="repo.settings" autocomplete="off" /></label>`
  const fromField = `<label>${escapeHtml(t('从', 'From'))}<input type="date" name="from" value="${escapeHtml(filters.from.slice(0, 10))}" /></label>`
  const toField = `<label>${escapeHtml(t('到', 'To'))}<input type="date" name="to" value="${escapeHtml(filters.to.slice(0, 10))}" /></label>`
  const activeTotal = isAudit ? auditTotal : jobsTotal
  const activePage = isAudit ? auditPage : jobsPage
  const activeQuery = isAudit ? auditQuery : jobQuery
  const filterForm = `<form method="get" action="/admin/search" class="search-filters" role="search">
    <input type="hidden" name="view" value="${view}" />
    <div class="filter-grid">${queryField}${isAudit ? actionField + fromField + toField : statusField + kindField + priorityField}</div>
    <div class="filter-actions">
      <button class="btn" type="submit">${escapeHtml(t('搜索', 'Search'))}</button>
      ${hasFilter ? `<a class="link" href="/admin/search?view=${view}">${escapeHtml(t('清除筛选', 'Clear filters'))}</a>` : ''}
      <a class="btn btn-ghost filter-export" href="/admin/export/${isAudit ? 'audit' : 'jobs'}.csv?${escapeHtml(activeQuery)}" title="${escapeHtml(t('导出当前筛选结果', 'Export the current filtered result'))}">${escapeHtml(t('导出 CSV', 'Export CSV'))} (${activeTotal})</a>
    </div>
  </form>`
  const table = isAudit
    ? `<div class="table-scroll"><table class="table-cards table-priority" id="search-audit-table" aria-label="${escapeHtml(t('审计', 'Audit'))}"><thead><tr><th scope="col">${escapeHtml(t('时间', 'Time'))}</th><th scope="col">${escapeHtml(t('动作', 'Action'))}</th><th scope="col">${escapeHtml(t('操作者', 'Actor'))}</th><th scope="col" data-priority="low">${escapeHtml(t('详情', 'Detail'))}</th></tr></thead><tbody>${auditTable}</tbody></table></div>`
    : `<div class="table-scroll"><table><thead><tr><th scope="col">${escapeHtml(t('任务', 'Job'))}</th><th scope="col">${escapeHtml(t('状态', 'Status'))}</th><th scope="col">${escapeHtml(t('用户', 'User'))}</th><th scope="col">PR / Issue</th></tr></thead><tbody>${jobRows}</tbody></table></div>`
  const activePager = isAudit
    ? pager('/admin/search', 'auditPage', auditPage, auditTotal, perPage, t, { view: 'audit', q: filters.q, action: filters.action, from: filters.from, to: filters.to })
    : pager('/admin/search', 'jobsPage', jobsPage, jobsTotal, perPage, t, { view: 'jobs', q: filters.q, status: filters.status, kind: filters.kind, priority: filters.priority })
  const body = `<a class="back" href="/admin">← ${escapeHtml(t('返回管理', 'Back to admin'))}</a>
    <section class="card">
      <div class="row between search-head">
        <div>
          <div class="eyebrow">${escapeHtml(t('搜索与导出', 'Search & export'))}</div>
          <h1>${escapeHtml(t('审计与任务', 'Audit and jobs'))}</h1>
          <p class="muted">${escapeHtml(t('按用户范围过滤；切换任务或审计，只显示当前筛选。', 'Scoped by the same user visibility as the admin page; switch between jobs and audit, and only the active filter is applied.'))}</p>
        </div>
        <nav class="search-tabs" aria-label="${escapeHtml(t('任务或审计', 'Jobs or audit'))}">${tab('jobs', t('任务', 'Jobs'), jobsTotal)}${tab('audit', t('审计', 'Audit'), auditTotal)}</nav>
      </div>
      ${filterForm}
      ${lastExportLine(isAudit ? lastAuditExport : lastJobsExport)}
    </section>
    <section class="card" id="${isAudit ? 'audit' : 'jobs'}">
      <div class="row between"><h2>${escapeHtml(isAudit ? t('审计', 'Audit') : t('最近任务', 'Recent jobs'))} <small class="count">${activeTotal}</small></h2><span class="fine">${escapeHtml(t('每页 20 条', '20 per page'))}</span></div>
      ${table}
      <p class="fine">${escapeHtml(t('共', 'Total'))} ${activeTotal} · ${escapeHtml(t('第', 'Page'))} ${activePage}</p>
      ${activePager}
    </section>`
  return layout({ title: t('审计与任务', 'Audit and jobs'), viewer, body, config, locale, path: '/admin/search', active: 'admin', notice, error })
}

// #544, second slice: the first surface where a person can see what the planner
// answers. The form and the JSON preview read the same query names and call the
// same planner, so the page cannot drift from the API.
export function schedulePage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  form: {
    mode: string
    cron: string
    everyAmount: string
    everyUnit: string
    time: string
    weekday: string
    monthDay: string
    timezone: string
    startAt: string
    endAt: string
    from: string
    count: string
  }
  preview: Extract<PreviewResult, { ok: true }> | null
  error?: string
}): string {
  const { config, locale, viewer, form, preview, error } = input
  const t = translator(locale)
  const field = (name: string, label: string, value: string, placeholder: string, hint = ''): string =>
    `<label>${escapeHtml(label)} <input name="${escapeHtml(name)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" />${hint === '' ? '' : ` <span class="fine">${escapeHtml(hint)}</span>`}</label>`
  // #677: one clock input per mode, each under its own name. All four panels are
  // in the form at once (the script only hides them, and a browser still submits
  // a hidden input), so a shared `time` name arrived as an array and the server
  // dropped it, previewing 09:00 for every pick. Only the panel the mode selects
  // is required, so an empty hidden field cannot block the submit.
  const timeField = (mode: string): string =>
    `<label>${escapeHtml(t('时间', 'Time'))} <input type="time" name="${mode}_time" value="${escapeHtml(form.time === '' ? '09:00' : form.time)}" step="60"${form.mode === mode ? ' required' : ''} /></label>`
  const zoneOptions = ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/London', 'Europe/Berlin', 'Europe/Paris', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Australia/Sydney', 'UTC']
  if (form.timezone !== '' && !zoneOptions.includes(form.timezone)) zoneOptions.push(form.timezone)
  const timezoneSelect = `<select name="timezone" data-schedule-timezone data-auto="${form.timezone === '' ? '1' : '0'}">${zoneOptions.map((zone) => `<option value="${escapeHtml(zone)}"${form.timezone === zone || (form.timezone === '' && zone === 'Asia/Shanghai') ? ' selected' : ''}>${escapeHtml(zone)}</option>`).join('')}</select>`
  const weekdayOptions: Array<[string, string, string]> = [['1', '周一', 'Monday'], ['2', '周二', 'Tuesday'], ['3', '周三', 'Wednesday'], ['4', '周四', 'Thursday'], ['5', '周五', 'Friday'], ['6', '周六', 'Saturday'], ['0', '周日', 'Sunday']]
  const weekdaySelect = `<select name="weekday">${weekdayOptions.map(([value, zh, en]) => `<option value="${value}"${form.weekday === value ? ' selected' : ''}>${escapeHtml(t(zh, en))}</option>`).join('')}</select>`
  const monthDaySelect = `<select name="month_day">${Array.from({ length: 31 }, (_, index) => index + 1).map((day) => `<option value="${String(day)}"${form.monthDay === String(day) ? ' selected' : ''}>${day}</option>`).join('')}</select>`
  const modeOptions: Array<[string, string, string]> = [
    ['interval', '固定间隔', 'Every N minutes/hours'],
    ['daily', '每天', 'Every day'],
    ['weekdays', '工作日', 'Weekdays'],
    ['weekly', '每周', 'Weekly'],
    ['monthly', '每月', 'Monthly'],
    ['custom', '高级 cron', 'Advanced cron'],
  ]
  const modeSelect = `<label>${escapeHtml(t('什么时候运行', 'When should it run'))} <select name="mode" data-schedule-mode>${modeOptions.map(([value, zh, en]) => `<option value="${value}"${form.mode === value ? ' selected' : ''}>${escapeHtml(t(zh, en))}</option>`).join('')}</select></label>`
  const scheduleLine = preview === null ? '' : preview.schedule.kind === 'cron'
    ? t('cron', 'cron') + ` <code>${escapeHtml(preview.schedule.expression)}</code> · ${escapeHtml(preview.schedule.timezone)}`
    : (() => {
      const everyMs = preview.schedule.everyMs
      // #1054: a whole number of minutes has an exact friendly label, and
      // anything else is echoed verbatim. Rounding 90s to "2 minutes" printed a
      // cadence the planner never produced, directly above rows 90 seconds apart.
      const minutes = everyMs / 60_000
      const label = everyMs % 60_000 !== 0
        ? t(`每 ${intervalFieldText(everyMs)}`, `every ${intervalFieldText(everyMs)}`)
        : minutes % 1440 === 0
          ? t(`每 ${minutes / 1440} 天`, `every ${minutes / 1440} day(s)`)
          : minutes % 60 === 0
            ? t(`每 ${minutes / 60} 小时`, `every ${minutes / 60} hour(s)`)
            : t(`每 ${minutes} 分钟`, `every ${minutes} minute(s)`)
      return `${label} <span class="fine">(${String(everyMs)} ms)</span>`
    })()
  const rows = preview === null ? [] : preview.times.map((time, index) => {
    const when = time.local === null
      ? `<code>${escapeHtml(time.at)}</code>`
      : `${escapeHtml(time.local)} <span class="fine">${escapeHtml(time.timezone ?? '')}</span>`
    const skipped = time.skipped.length === 0 ? '—' : time.skipped.map((wall) => `<code>${escapeHtml(wall)}</code>`).join('<br />')
    return `<tr><td>${index + 1}</td><td>${when}</td><td><code>${escapeHtml(time.at)}</code></td><td>${escapeHtml(time.offset ?? '—')}</td><td>${skipped}</td></tr>`
  }).join('')
  const skipNote = preview === null || !preview.times.some((time) => time.skipped.length > 0)
    ? ''
    : `<p class="muted">${escapeHtml(t(
      '标记为“已跳过”的本地时间在那一刻不存在（夏令时前拨），预览没有把它平移到别的时刻，下一次运行按计划顺延。',
      'A local time in the Skipped column does not exist in that zone at that moment (spring forward). The preview did not shift it; the next run falls on the next scheduled wall time.',
    ))}</p>`
  const truncatedNote = preview !== null && preview.truncated
    ? `<p class="muted">${escapeHtml(t('窗口在 end_at 之前结束，因此只列到这些。', 'The window ended before the requested count, so this is all of it.'))}</p>`
    : ''
  const intervalNote = preview !== null && preview.schedule.kind === 'interval'
    ? `<p class="muted">${escapeHtml(t('间隔形式没有时区：这些是绝对时间，UTC 列就是它的时刻。', 'The interval form has no timezone: these are absolute instants, and the UTC column is the instant itself.'))}</p>`
    : ''
  const panel = (mode: string, content: string): string =>
    `<div class="row schedule-panel" data-schedule-panel="${mode}">${content}</div>`
  const body = `<a class="back" href="/console">← ${escapeHtml(t('返回工作区', 'Back to workspace'))}</a>
    <section class="card"><div class="eyebrow">${escapeHtml(t('排期', 'Schedule'))}</div><h1>${escapeHtml(t('下一次什么时候运行？', 'When does it run next?'))}</h1>
      <p class="muted">${escapeHtml(t(
        '选一个常用节奏就能看到接下来几次运行。预览和将来的 worker 使用同一个规划器；它不保存任何东西，也不会创建任务。',
        'Pick a common rhythm and see the next runs. The preview uses the same planner the worker will use; it saves nothing and creates no job.',
      ))}</p>
      <form method="get" action="/schedule" class="form" data-schedule-form>
        <div class="row">${modeSelect}<label data-schedule-timezone-wrap>${escapeHtml(t('时区', 'Timezone'))} ${timezoneSelect}</label><label>${escapeHtml(t('预览条数', 'Runs to show'))} <input type="number" name="count" min="1" max="20" value="${escapeHtml(form.count === '' ? '5' : form.count)}" inputmode="numeric" /></label></div>
        ${panel('interval', `<label>${escapeHtml(t('每', 'Every'))} <input type="number" name="every_amount" min="1" max="10080" value="${escapeHtml(form.everyAmount === '' ? '15' : form.everyAmount)}" inputmode="numeric" /> <select name="every_unit"><option value="m"${form.everyUnit !== 'h' && form.everyUnit !== 'd' ? ' selected' : ''}>${escapeHtml(t('分钟', 'minutes'))}</option><option value="h"${form.everyUnit === 'h' ? ' selected' : ''}>${escapeHtml(t('小时', 'hours'))}</option><option value="d"${form.everyUnit === 'd' ? ' selected' : ''}>${escapeHtml(t('天', 'days'))}</option></select></label>`)}
        ${panel('daily', timeField('daily'))}
        ${panel('weekdays', `${timeField('weekdays')}<p class="fine">${escapeHtml(t('周一到周五，按上面的时区。', 'Monday through Friday in the timezone above.'))}</p>`)}
        ${panel('weekly', `${weekdaySelect}${timeField('weekly')}`)}
        ${panel('monthly', `${monthDaySelect}${timeField('monthly')}<p class="fine">${escapeHtml(t('每月这一天；不存在的日期会按规划器规则处理。', 'This day of the month; a missing date follows the planner rules.'))}</p>`)}
        ${panel('custom', `<label class="grow">${escapeHtml(t('cron 表达式', 'cron expression'))} <input name="cron" value="${escapeHtml(form.cron)}" placeholder="0 9 * * 1-5" /></label><p class="fine">${escapeHtml(t('五个字段：分 时 日 月 周。给熟悉 cron 的人使用。', 'Five fields: minute hour day month weekday. For people who already know cron.'))}</p>`)}
        <details class="advanced-help"><summary>${escapeHtml(t('高级：起止时间 / 从哪个时刻开始预览', 'Advanced: start, end and preview from'))}</summary>
          <div class="row">${field('from', t('从', 'From'), form.from, '2026-11-16T00:00:00Z', t('留空=现在', 'empty = now'))}${field('start_at', t('生效时间', 'Start at'), form.startAt, '2026-11-16T00:00:00Z', '')}${field('end_at', t('结束时间', 'End at'), form.endAt, '', '')}</div>
          <p class="fine">${escapeHtml(t('时间必须带偏移，例如 2026-11-16T09:00:00+08:00。', 'An instant needs an offset, such as 2026-11-16T09:00:00+08:00.'))}</p>
        </details>
        <button class="btn" type="submit">${escapeHtml(t('预览接下来的运行', 'Preview the next runs'))}</button>
      </form>
    </section>
    ${preview === null ? '' : `<section class="card"><h2>${escapeHtml(t('接下来的运行', 'Next runs'))}</h2><p class="muted">${scheduleLine}</p><div class="table-scroll"><table><thead><tr><th>#</th><th>${escapeHtml(t('本地时间', 'Local time'))}</th><th>UTC</th><th>${escapeHtml(t('偏移', 'Offset'))}</th><th>${escapeHtml(t('已跳过', 'Skipped'))}</th></tr></thead><tbody>${rows}</tbody></table></div>${intervalNote}${skipNote}${truncatedNote}</section>`}`
  return layout({ title: t('排期预览', 'Schedule preview'), viewer, body, config, locale, path: '/schedule', active: 'schedule', error })
}

// #544 slice 3A/3B: the schedule console. It reads the stored row through the
// planner rather than restating it, so the page cannot disagree with the worker
// about the next run. A value nobody recorded prints `unknown`; a zero would be a
// claim the platform cannot make.
export function scheduleConsolePage(input: {
  config: Config
  locale: Locale
  viewer: Viewer
  repo: RepoRow
  state: ScheduleConsoleState
  // #903: the role `ownedRepo` resolved for the viewer. The console renders the
  // controls that role can actually use, so a viewer is never shown a button
  // whose only answer is a refusal.
  role: string
  form: { cron: string; every: string; timezone: string; startAt: string; endAt: string; misfire: string; grace: string; dailyRuns: string }
  runNowKey: string
  notice?: string
  error?: string
}): string {
  const { config, locale, viewer, repo, state, role, form, runNowKey, notice, error } = input
  const t = translator(locale)
  // #1052: the routes are the rule and the console repeats it. `ownedRepo` refuses
  // every mutating schedule route for a viewer, and pause/resume additionally
  // require a maintainer; a control the viewer cannot use is a refusal rendered as
  // a button, so each one is replaced by the sentence that names the role.
  const canWrite = role !== 'viewer'
  const canMaintain = role === 'maintainer'
  const iso = (at: number | null): string => (at === null ? 'unknown' : new Date(at).toISOString())
  const shown = (at: number | null): string => (at === null ? t('未知', 'unknown') : humanTimeShort(new Date(at).toISOString()))
  const scheduleLine = state.schedule === null
    ? t('未知', 'unknown')
    : state.schedule.kind === 'cron'
      ? `cron <code>${escapeHtml(state.schedule.expression)}</code> · ${escapeHtml(state.schedule.timezone)}`
      : `${escapeHtml(t('间隔', 'interval'))} <code>${escapeHtml(intervalFieldText(state.schedule.everyMs))}</code>`
  const window = state.schedule === null
    ? t('未知', 'unknown')
    : `${state.schedule.startAt === null ? t('不限', 'open') : escapeHtml(new Date(state.schedule.startAt).toISOString())} → ${state.schedule.endAt === null ? t('不限', 'open') : escapeHtml(new Date(state.schedule.endAt).toISOString())}`
  const last = state.last
  const lastLine = last === null
    ? t('未知', 'unknown')
    : `${escapeHtml(last.state)}${last.reason === null ? '' : ` · ${escapeHtml(last.reason)}`}${last.missed === 0 ? '' : ` · ${escapeHtml(t(`跨过 ${last.missed} 次`, `${last.missed} passed over`))}`}`
  const leaseLine = last === null
    ? t('未知', 'unknown')
    : last.leaseHeld
      ? t(`持有中，至 ${shown(last.leaseExpiresAt)}`, `held until ${shown(last.leaseExpiresAt)}`)
      : t(`未被持有（尝试 ${last.attempts} 次）`, `not held (${last.attempts} attempt${last.attempts === 1 ? '' : 's'})`)
  // #544: the delivery is the state of the notification the newest run's job
  // queued. `unknown` means nothing was read, nothing has run, or the run's job
  // has not finished (a job queues its notifications only when it ends); the
  // outbox's own unknown is `unconfirmed`, because a send that may have crossed
  // the boundary is a different fact from a page that did not look.
  const deliveryLine = ((): string => {
    switch (state.delivery) {
      case 'none': return t('未排队（这次运行没有外部通知）', 'not queued (this run queued no external notification)')
      case 'sent': return t('已发送', 'sent')
      case 'pending': return t('排队中', 'queued')
      case 'sending': return t('发送中', 'sending')
      case 'retry': return t('等待重试', 'retry scheduled')
      case 'dead': return t('发送失败', 'failed')
      case 'blocked': return t('被阻止（需要人处理）', 'blocked (a person must fix it)')
      case 'unconfirmed': return t('未确认（不会自动重发）', 'unconfirmed (never resent automatically)')
      default: return t('未知（没有读取、还没有运行，或运行未结束）', 'unknown (nothing read, nothing has run, or the run has not finished)')
    }
  })()
  const occurrenceRows = state.occurrences.length === 0
    ? `<tr><td colspan="6" class="muted">${escapeHtml(t('还没有决定过任何时刻。', 'No instant has been decided yet.'))}</td></tr>`
    : state.occurrences.map((occurrence) => `<tr>
        <td>${escapeHtml(shown(occurrence.logicalTime))}</td>
        <td>${escapeHtml(occurrence.state)}</td>
        <td>${occurrence.reason === null ? '—' : escapeHtml(occurrence.reason)}</td>
        <td>${escapeHtml(String(occurrence.attempts))}</td>
        <td>${occurrence.leaseHeld ? escapeHtml(t(`至 ${shown(occurrence.leaseExpiresAt)}`, `until ${shown(occurrence.leaseExpiresAt)}`)) : '—'}</td>
        <td>${occurrence.jobId === null ? '—' : `<a href="/repos/${escapeHtml(repo.id)}/jobs/${escapeHtml(occurrence.jobId)}">${escapeHtml(occurrence.jobId)}</a>`}</td>
      </tr>`).join('')
  const field = (name: string, label: string, value: string, placeholder: string): string =>
    `<label>${escapeHtml(label)} <input name="${escapeHtml(name)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" /></label>`
  // #544 slice 8: run-now is only offered when a schedule exists and can be read;
  // a repository without one has no cadence to run out of turn.
  // #903: and only to a role that may run it. A viewer reads the console but is
  // told which role starts work instead of being handed a control that refuses.
  // #1003: a repository whose own `repo_role` was never chosen has no scheduled
  // runs. The tick's `enqueue` is refused `ROLE_REQUIRED` for want of an actor
  // role and settles each due instant as a skipped occurrence, while Run now
  // works because the route hands the service the role it resolved. The owner
  // resolves as `maintainer` here, so the note must read the repository's role,
  // not the viewer's — keying it on the viewer left exactly this surface silent.
  const scheduledPaused = repo.repo_role !== null
    ? ''
    : `<p class="banner warn" data-scheduled-paused="role-missing">${escapeHtml(t(
      '这个仓库还没有选择角色，定时运行保持暂停：每个到期的时刻都会被跳过。立即运行仍然可用。',
      'No role has been chosen for this repository, so scheduled runs stay paused: every due instant is skipped. Run now still works.',
    ))}</p>`
  const runNow = state.kind === 'none' || state.kind === 'unreadable'
    ? ''
    : role === 'viewer'
    ? `<p class="fine" data-run-now-role="viewer">${escapeHtml(t('只读成员可以查看排期；立即运行需要 developer 或 maintainer 角色。', 'A viewer reads the schedule; Run now needs a developer or maintainer role.'))}</p>`
    : `<form method="post" action="/repos/${escapeHtml(repo.id)}/schedule/run-now" class="run-now">${csrf(viewer)}<input type="hidden" name="command_key" value="${escapeHtml(runNowKey)}" /><button type="submit">${escapeHtml(t('立即运行', 'Run now'))}</button><span class="fine">${escapeHtml(t('从当前时刻开始一次，不改动下次运行。', 'One run from now; the next scheduled run does not move.'))}</span></form>`
  // #544 slice 9: the only new control. Pause and Resume are separate forms with
  // their own action, so a browser retry of one cannot become the other, and the
  // state the page printed is re-read from the row rather than trusted from the
  // form.
  const stateLine = state.kind === 'none'
    ? t('未知', 'unknown')
    : state.status === 'paused'
      ? `${t('已暂停', 'paused')}${state.pausedAt === null ? '' : ` · ${t('自 ', 'since ')}${escapeHtml(new Date(state.pausedAt).toISOString())}`}`
      : t('运行中', 'active')
  const pauseControls = state.kind === 'none'
    ? ''
    : !canMaintain
      ? `<p class="fine" data-pause-role="${escapeHtml(role)}">${escapeHtml(t('暂停和恢复排期需要 maintainer 角色。', 'Pausing and resuming the schedule needs a maintainer role.'))}</p>`
    : state.status === 'paused'
      ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/schedule/resume" class="schedule-state">${csrf(viewer)}<button class="btn" type="submit">${escapeHtml(t('恢复排期', 'Resume schedule'))}</button><span class="fine">${escapeHtml(t('恢复后从下一个时刻开始，暂停期间不补跑。', 'After resuming it runs from the next instant; the paused window is not made up.'))}</span></form>`
      : `<form method="post" action="/repos/${escapeHtml(repo.id)}/schedule/pause" class="schedule-state">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('暂停排期', 'Pause schedule'))}</button><span class="fine">${escapeHtml(t('暂停期间走过的时刻记为 skipped，原因为 paused。', 'Instants that pass while paused are recorded as skipped with reason paused.'))}</span></form>`
  const kindNote = state.kind === 'none'
    ? `<p class="muted">${escapeHtml(t('这个仓库还没有排期；它仍按旧的自动间隔运行。保存一个排期后，由排期决定何时运行。', 'This repository has no schedule yet and still runs on the legacy interval. Once a schedule is saved, the schedule decides when it runs.'))}</p>`
    : state.kind === 'unreadable'
      ? `<p class="banner bad">${escapeHtml(t('这个排期读不出来（cron 行缺少表达式或时区），worker 会跳过它。请重新保存。', 'This schedule cannot be read (a cron row is missing its expression or zone), so the worker skips it. Save it again.'))}</p>`
      : ''
  // #544: what the newest decided instant was frozen under. The frozen value
  // wins over today's rows, and a row that recorded nothing prints unknown
  // rather than borrowing the live schedule — that substitution is the defect
  // this card closes, so it must never be the fallback for a missing snapshot.
  const frozenLabels: Record<FrozenSnapshotField, [string, string]> = {
    kind: ['类型', 'Kind'],
    expression: ['表达式', 'Expression'],
    everyMs: ['间隔', 'Interval'],
    timezone: ['时区', 'Timezone'],
    startAt: ['开始', 'Start'],
    endAt: ['结束', 'End'],
    owner: ['所有者', 'Owner'],
    installation: ['安装', 'Installation'],
    permission: ['权限', 'Permission'],
    role: ['角色', 'Role'],
    revision: ['时序版本', 'Revision'],
  }
  const frozenCard = state.last === null ? '' : (() => {
    const snapshot = state.frozen.snapshot
    const unknownText = t('未知', 'unknown')
    const cell = (attr: string, label: string, value: string | null): string => {
      const machine = snapshot === null ? 'unknown' : (value ?? '—')
      const display = snapshot === null ? unknownText : (value ?? '—')
      return `<dt>${escapeHtml(label)}</dt><dd data-snapshot-${attr}="${escapeHtml(machine)}">${escapeHtml(display)}</dd>`
    }
    const instant = (at: number | null): string => (at === null ? t('不限', 'open') : new Date(at).toISOString())
    const interval = snapshot === null || snapshot.config.everyMs === null ? null : intervalFieldText(snapshot.config.everyMs)
    const window = snapshot === null ? null : `${instant(snapshot.config.startAt)} → ${instant(snapshot.config.endAt)}`
    const installation = snapshot === null
      ? null
      : snapshot.authorization.installationId === null ? t('无', 'none') : String(snapshot.authorization.installationId)
    const role = snapshot === null ? null : snapshot.authorization.repoRole ?? t('无', 'none')
    const differs = state.frozen.differs
    const names = differs.map((field) => t(frozenLabels[field][0], frozenLabels[field][1])).join(t('、', ', '))
    // A snapshot whose own revision is not this row's cannot be proven to belong
    // to the instant it is printed beside, so it gets its own sentence rather
    // than the ordinary drift note.
    const revisionNote = state.frozen.revisionMismatch
      ? `<p class="banner bad" data-snapshot-revision-mismatch="${escapeHtml(t('不匹配', 'mismatch'))}">${escapeHtml(t(
        `记录里的时序版本是 ${String(snapshot!.config.timingRevision)}，而这一行属于版本 ${String(state.last!.timingRevision)}。这些值仍是当时写下的，但无法证明属于这个时刻。`,
        `The record carries timing revision ${String(snapshot!.config.timingRevision)}, while this row belongs to revision ${String(state.last!.timingRevision)}. The values are what was written, but they cannot be proven to belong to this instant.`,
      ))}</p>`
      : ''
    const diffNote = differs.length === 0
      ? ''
      : `<p class="banner warn" data-snapshot-differs="${escapeHtml(differs.join(','))}">${escapeHtml(t(
        `冻结的记录与现在的值不同：${names}。上面的信息是现在的值，本卡片是这次运行当时使用的值，以它为准。`,
        `The frozen record differs from today's values: ${names}. The facts above are today's; this card is what the run used, and it wins.`,
      ))}</p>`
    return `<section class="card" data-snapshot="${snapshot === null ? 'unknown' : 'frozen'}"><h2>${escapeHtml(t('认领时冻结的记录', 'Frozen at claim'))}${snapshot === null ? '' : ` · ${escapeHtml(t('时序版本', 'revision'))} ${escapeHtml(String(snapshot.config.timingRevision))}`}</h2>
      <p class="muted">${escapeHtml(t(
        `这次时刻（${new Date(state.last!.logicalTime).toISOString()}）被认领时记录的配置与授权。它们不随后来的排期修改或仓库变更而变化。`,
        `The configuration and authorization recorded when this instant (${new Date(state.last!.logicalTime).toISOString()}) was claimed. They do not follow later edits to the schedule or the repository.`,
      ))}</p>
      ${revisionNote}
      ${diffNote}
      <dl class="schedule-facts">
        ${cell('kind', t('类型', 'Kind'), snapshot === null ? null : snapshot.config.kind)}
        ${cell('expression', t('表达式', 'Expression'), snapshot === null ? null : snapshot.config.expression)}
        ${cell('interval', t('间隔', 'Interval'), interval)}
        ${cell('timezone', t('时区', 'Timezone'), snapshot === null ? null : snapshot.config.timezone)}
        ${cell('window', t('有效期', 'Window'), window)}
        ${cell('owner', t('所有者', 'Owner'), snapshot === null ? null : snapshot.authorization.userId)}
        ${cell('installation', t('安装', 'Installation'), installation)}
        ${cell('permission', t('权限', 'Permission'), snapshot === null ? null : snapshot.authorization.permission)}
        ${cell('role', t('角色', 'Role'), role)}
        ${cell('revision', t('时序版本', 'Revision'), snapshot === null ? null : String(snapshot.config.timingRevision))}
      </dl>
    </section>`
  })()
  const body = `<a class="back" href="/repos/${escapeHtml(repo.id)}">← ${escapeHtml(t('返回仓库', 'Back to repository'))}</a>
    <section class="card"><div class="eyebrow">${escapeHtml(t('排期控制台', 'Schedule console'))}</div><h1>${escapeHtml(`${repo.upstream_owner || repo.owner}/${repo.upstream_name || repo.name}`)}</h1>
      ${kindNote}
      <dl class="schedule-facts">
        <dt>${escapeHtml(t('排期', 'Schedule'))}</dt><dd data-schedule-kind="${escapeHtml(state.kind)}">${scheduleLine}</dd>
        <dt>${escapeHtml(t('状态', 'State'))}</dt><dd data-schedule-status="${escapeHtml(state.status)}">${stateLine}</dd>
        <dt>${escapeHtml(t('下次运行', 'Next run'))}</dt><dd data-schedule-next="${escapeHtml(iso(state.nextAt))}">${escapeHtml(shown(state.nextAt))}</dd>
        <dt>${escapeHtml(t('上次成功', 'Last success'))}</dt><dd data-last-success="${escapeHtml(iso(state.lastSuccess?.logicalTime ?? null))}">${escapeHtml(shown(state.lastSuccess?.logicalTime ?? null))}</dd>
        <dt>${escapeHtml(t('最后决定', 'Last decision'))}</dt><dd>${lastLine}</dd>
        <dt>${escapeHtml(t('租约', 'Lease'))}</dt><dd>${leaseLine}</dd>
        <dt>${escapeHtml(t('投递结果', 'Delivery'))}</dt><dd data-delivery="${escapeHtml(state.delivery)}">${escapeHtml(deliveryLine)}</dd>
        <dt>${escapeHtml(t('有效期', 'Window'))}</dt><dd>${window}</dd>
        <dt>${escapeHtml(t('时序版本', 'Timing revision'))}</dt><dd>${escapeHtml(state.timingRevision === null ? t('未知', 'unknown') : String(state.timingRevision))} · ${escapeHtml(state.misfire === null ? t('未知', 'unknown') : state.misfire)}</dd>
        <dt>${escapeHtml(t('宽限', 'Grace'))}</dt><dd data-schedule-grace="${escapeHtml(state.graceMs === null ? 'none' : String(state.graceMs))}">${escapeHtml(state.graceMs === null ? t('不限（默认）', 'unbounded (default)') : t(`${Math.round(state.graceMs / 60_000)} 分钟`, `${Math.round(state.graceMs / 60_000)} minutes`))}</dd>
        <dt>${escapeHtml(t('每日运行上限', 'Daily run limit'))}</dt><dd data-schedule-daily-runs="${escapeHtml(state.budget.dailyRuns === null ? 'none' : String(state.budget.dailyRuns))}">${escapeHtml(state.budget.dailyRuns === null ? t('不限（默认）', 'unbounded (default)') : t(`${state.budget.dailyRuns} 次`, `${state.budget.dailyRuns} runs`))} · ${escapeHtml(state.budget.runsToday === null ? t('今天已运行 unknown', 'today unknown') : t(`今天已运行 ${state.budget.runsToday} 次`, `${state.budget.runsToday} today`))}${state.budget.remaining === null ? '' : ` · ${escapeHtml(t(`今天还剩 ${state.budget.remaining} 次`, `${state.budget.remaining} left today`))}`}</dd>
      </dl>
      ${scheduledPaused}
      ${runNow}
      ${pauseControls}
    </section>
    ${frozenCard}
    <section class="card"><h2>${escapeHtml(t('编辑排期', 'Edit the schedule'))}</h2>
      <p class="muted">${escapeHtml(t('排期是五字段 cron 或固定间隔，二选一；cron 需要 IANA 时区。开始/结束时间要带偏移。', 'A schedule is a five-field cron or a fixed interval, one of the two; cron needs an IANA zone. The start/end instants need an offset.'))}</p>
      ${canWrite ? '' : `<p class="fine" data-schedule-write-role="${escapeHtml(role)}">${escapeHtml(t('只读成员可以查看排期；保存和删除需要 developer 或 maintainer 角色。', 'A viewer reads the schedule; saving and deleting need a developer or maintainer role.'))}</p>`}
      ${canWrite ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/schedule" class="form">${csrf(viewer)}<div class="row">
        ${field('cron', t('cron 表达式', 'cron expression'), form.cron, '0 9 * * 1-5')}
        ${field('every', t('或固定间隔', 'or interval'), form.every, '15m')}
        ${field('timezone', t('时区（仅 cron）', 'timezone (cron only)'), form.timezone, 'Asia/Shanghai')}
        ${field('start_at', t('开始 start_at', 'start_at'), form.startAt, '2026-11-16T00:00:00Z')}
        ${field('end_at', t('结束 end_at', 'end_at'), form.endAt, '')}
        <label>${escapeHtml(t('错过时', 'When an instant is missed'))} <select name="misfire"><option value="skip"${form.misfire === 'once' ? '' : ' selected'}>${escapeHtml(t('跳过（默认）', 'skip (default)'))}</option><option value="once"${form.misfire === 'once' ? ' selected' : ''}>${escapeHtml(t('补一次', 'catch up once'))}</option></select></label>
        ${field('grace', t('宽限（分钟，留空=不限）', 'grace (minutes, empty = unbounded)'), form.grace, '30')}
        ${field('daily_runs', t('每日运行上限（留空=不限）', 'daily run limit (empty = unbounded)'), form.dailyRuns, '3')}
        <button class="btn" type="submit">${escapeHtml(t('保存排期', 'Save schedule'))}</button>
      </div></form>` : ''}
      ${!canWrite || state.kind === 'none' ? '' : `<form method="post" action="/repos/${escapeHtml(repo.id)}/schedule/remove" data-confirm="${escapeHtml(t('删除这个排期？仓库将回到旧的自动间隔。', 'Delete this schedule? The repository returns to the legacy interval.'))}">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('删除排期', 'Delete schedule'))}</button></form>`}
      <p class="fine">${escapeHtml(t('改动运行时字段（表达式、间隔、时区、窗口）会让时序版本加一；已经决定过的时刻保留在原版本下可读。', 'Changing a field that decides when it fires (expression, interval, zone, window) moves the timing revision; instants already decided stay readable under the old revision.'))}</p>
    </section>
    <section class="card"><h2>${escapeHtml(t('最近的时刻', 'Recent instants'))}</h2>
      <div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('逻辑时间', 'Logical time'))}</th><th>${escapeHtml(t('状态', 'State'))}</th><th>${escapeHtml(t('原因', 'Reason'))}</th><th>${escapeHtml(t('尝试', 'Attempts'))}</th><th>${escapeHtml(t('租约', 'Lease'))}</th><th>${escapeHtml(t('任务', 'Job'))}</th></tr></thead><tbody>${occurrenceRows}</tbody></table></div>
    </section>`
  return layout({ title: t('排期控制台', 'Schedule console'), viewer, body, config, locale, path: `/repos/${repo.id}/schedule`, active: 'schedule', notice, error })
}
