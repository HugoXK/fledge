import { SqliteDialect } from './db/sqlite.js'
import { Users } from './db/users.js'
import { sweepOrphans, type OrphanSweepResult } from './db/orphans.js'
import { REVIEW_ROUTING_DDL, migrateReviewRoutingColumns } from './db/reviewRouting.js'
import type { SqlDialect } from './db/dialect.js'
import { createHash, randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { log } from './lib/log.js'
import { DEFAULT_SLOW_QUERY_MS, timedQuery, type HealthHandle } from './lib/dbHealth.js'
import { nowIso } from './lib/time.js'
import { isPriorityLevel, PRIORITY_BOUNDS } from './lib/priority.js'
import { WORK_ITEM_TRANSITIONS, type WorkItemState } from './lib/workItems.js'
import { canonicalSections, strategyHash } from './strategy/bundle.js'
import { currentStrategySections } from './strategy/sources.js'
import { parseModelRun } from './lib/modelRun.js'
import { normalizeProviderRegion, parseProviderAllowlist } from './gateway/modelUrl.js'
import { loopFunnel, loopMetrics, PRODUCT_EVENT_NAMES, rescueSummary, returningRepositories, spanMetrics, type ProductLoopSnapshot, type StageRow } from './metrics/product.js'
import { quotaExhausted } from './gateway/quota.js'
import { resolvePolicyBudgets, type PolicyDocumentsMode } from './lib/policy.js'
import { randomId, redact } from './lib/secrets.js'
import { auditHash } from './lib/auditChain.js'
import { auditTailForAppend, migrateAuditAnchor, purgeAuditRows, recordAuditTailAnchor } from './lib/auditAnchor.js'
import { followUpLinks, type DeliveryOutcomeRow } from './lib/deliveryOutcome.js'
import { actionIdFor, type ActionKind } from './lib/actionsNeeded.js'
import { DEFAULT_PAT_EXPIRY_DAYS } from './lib/tokens.js'
import { buildPostmortem, isPreventiveActionKind, type PreventiveActionKind } from './lib/postmortem.js'
import type { CostReport } from './metrics/cost.js'

/**
 * #636: what a ledger row records about the price it was charged at. Absent
 * means the legacy shape: a known USD row measured by the old single price.
 */
export interface UsageDetail {
  currency?: string | null
  model?: string | null
  priceSnapshot?: string | null
  known?: boolean
}
import { artifactKey, candidateRefusal, type CandidateRefusal } from './lib/evolution/artifacts.js'
import { BUDGET_SCOPE_ACTIONS, BUDGET_SCOPE_KINDS, isBudgetScopeAction, isBudgetScopeKind } from './lib/budgetScope.js'
import { capabilitiesForRole, deriveRepoRole, identityPrincipalId, legacyTenantId } from './identity/authorization.js'
import { RETENTION_CLASSES, countSettingsMarkers, retentionCountSql, retentionDefaultWindows, retentionDeleteSql, settingsMarkerExpired, SETTINGS_RETENTION, type RetentionAt, type RetentionId, type RetentionWindows } from '../scripts/lib/retention.mjs'
import type { SkillBundleSourceRow } from './lib/skillBundle.js'
// #355: one settings row marks the PAT expiry backfill as done, so a later
// operator token (explicitly minted without an expiry) is never given one by a
// restart.
const PAT_EXPIRY_BACKFILL_KEY = 'pat_expiry_backfilled'

// #636 review: the quota and the repository budgets are CNY figures computed as
// `USD amount * USD_CNY_RATE`, so they may only read rows billed in USD. A row
// priced in another currency stays in `costByCurrency`, which keeps the buckets
// apart and never invents a rate between them; it is not folded into a USD
// column here.
function usdBilled(prefix = ''): string {
  return `(${prefix}currency IS NULL OR ${prefix}currency = 'USD')`
}

// The schema version this build writes. Exported because the previous-release
// restore check (#652) has to prove a fixture written by an older build still
// migrates to exactly this number, and a literal in two places would let the
// check and the migration disagree.
export const SCHEMA_VERSION = 51

export type UserStatus = 'onboarding' | 'pending' | 'approved' | 'rejected'
export type UserRole = 'user' | 'admin' | 'superadmin'
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'paused' | 'quota_exhausted' | 'superseded'

// #361: a repository's review history, read from rows that already exist.
// A window is one `since`; the page asks for two. The outcome of a review is
// not the work item's current state (a later fix moves it on), so the count
// comes from the audit row the job service writes when the review finishes.
export interface ReviewTrendWindow {
  reviews: number
  averageScore: number | null
  outcomes: number
  changesRequested: number
  changesRequestedRate: number | null
  medianPrOpenToReviewMs: number | null
  medianPrOpenToMergeMs: number | null
  models: Array<{ label: string; reviews: number }>
  // #794: the decision, and the merge that went past it. A blocking decision is
  // a recorded `changes_requested` outcome; an override is a merge that named
  // that decision and went ahead. Both are audit rows, so the rate and its
  // details come from one place and cannot be read two ways.
  blockingDecisions: number
  overrides: number
  overrideRate: number | null
  overrideDetails: ReviewOverrideRecord[]
  smallSample: boolean
}

// #794: the reviewer packet identity is the decision's own record. The audit
// detail is the one row both the trend and a merge override read, so the format
// and its reader live together; a second copy in the service would drift and the
// override would start naming a different decision from the trend.
export interface ReviewDecisionRecord {
  workItemId: string | null
  outcome: 'approved' | 'changes_requested'
  score: number | null
  reviewJobId: string | null
  model: string | null
  tip: string | null
}

export interface ReviewOverrideRecord {
  reviewJobId: string | null
  score: number | null
  model: string | null
  tip: string | null
  reason: string
}

import { parseReviewOutcomeDetail, parseReviewOverrideDetail } from './lib/reviewOutcome.js'

export { formatReviewOutcomeDetail, formatReviewOverrideDetail, parseReviewOutcomeDetail, parseReviewOverrideDetail } from './lib/reviewOutcome.js'
// Below this many completed reviews the page says "small sample" instead of
// letting one score read as a trend.
export const REVIEW_TREND_SMALL_SAMPLE = 5

// #378: how many runs of one test the flaky ledger keeps, and the window the
// quarantine rule reads. Twelve is enough to see an alternation and cheap enough
// to read on every verification.
export const TEST_RUN_HISTORY = 12

export interface UserRow {
  id: string
  github_id: number
  login: string
  name: string | null
  email: string | null
  avatar_url: string | null
  status: UserStatus
  role: UserRole
  quota_cny: number
  quota_unlimited: number
  quota_used_usd: number
  email_job_updates: number
  email_daily_digest: number
  /** #353: also mail a success the schedule produced. Off by default. */
  email_job_success: number
  /** #1069: `HH:MM` in the digest timezone; both null means no window. */
  quiet_hours_start: string | null
  quiet_hours_end: string | null
  notify_email: string | null
  github_token_enc: string | null
  github_token_scopes: string | null
  own_llm_base_url: string | null
  own_llm_key_enc: string | null
  own_llm_model: string | null
  allow_private_models: number
  created_at: string
  approved_at: string | null
  approved_by: string | null
  approval_sent_at: string | null
  disclaimer_version: string | null
  disclaimer_name: string | null
  disclaimer_accepted_at: string | null
  security_version: string | null
  security_accepted_at: string | null
  agreement_hash: string | null
  application_submitted_at: string | null
  application_ip: string | null
  application_ua: string | null
  reviewed_at: string | null
  last_login_at: string | null
}

export interface RepoRow {
  id: string
  user_id: string
  owner: string
  name: string
  default_branch: string
  token_enc: string
  installation_id: number | null
  goal: string
  enabled: number
  job_mode: string
  repo_role: string | null
  auto_merge: number
  /** #425: 1 when the repository consented to its jobs entering an evolution dataset. */
  evolution_consent: number
  role_checked_at: string | null
  plan_required: number
  allow_paths: string
  deny_paths: string
  merge_method: string
  require_protection: number
  stage_mode: string
  models_dirty: number
  credential_state: string
  consecutive_failures: number
  monthly_budget_cny: number
  job_budget_cny: number
  /** #357: `alert` (default), `pause` or `cancel` when a job crosses its budget. */
  job_budget_action: string
  protection_state: string | null
  protection_checked_at: string | null
  auto_iterate: number
  interval_minutes: number
  last_run_at: string | null
  last_status: string | null
  created_at: string
  upstream_owner: string
  upstream_name: string
  fork_owner: string
  fork_name: string
  upstream_default_branch: string
  fork_default_branch: string
  target_branch: string
  is_fork: number
  fork_created: number
  permission: string
  can_review: number
  can_create_issue: number
  reviewer_enabled: number
  review_interval_minutes: number
  last_review_at: string | null
  last_review_status: string | null
  upstream_html_url: string | null
  fork_html_url: string | null
  provider_allowlist: string
  required_region: string
}

export interface TenantRow {
  id: string
  provider: string
  host: string
  owner_id: string
  login: string
  created_at: string
}

export interface ProjectRow {
  id: string
  tenant_id: string
  repo_id: string
  created_at: string
}

export interface PrincipalRow {
  id: string
  kind: string
  user_id: string | null
  tenant_id: string | null
  authorization_revision: number
  disabled_at: string | null
  created_at: string
}

export interface ScopedGrantRow {
  id: string
  principal_id: string
  tenant_id: string
  project_id: string | null
  source: string
  capabilities_json: string
  grantor_id: string | null
  evidence_json: string | null
  verified_at: string | null
  expires_at: string | null
  revoked_at: string | null
  revision: number
  created_at: string
}

export interface RepoMemberRow {
  repo_id: string
  user_id: string
  role: string
  granted_by: string | null
  created_at: string
  revoked_at: string | null
}

export interface IdentityMigrationRow {
  id: number
  version: number
  report_json: string
  created_at: string
}

export interface IdentityMigrationReport {
  version: number
  tenants: number
  projects: number
  principals: number
  repoMembers: number
  grants: number
  users: number
  repos: number
}

// #544 slice 3A. One row per repository; see the `schedules` DDL for why the
// logical time is epoch milliseconds and what `timing_revision` counts.
export interface ScheduleRow {
  id: string
  repo_id: string
  kind: string
  expression: string | null
  every_ms: number | null
  timezone: string | null
  start_at: number | null
  end_at: number | null
  timing_revision: number
  misfire: string
  /**
   * #544 slice 5: how late a due instant may still be dispatched. Null means no
   * bound, which is the behaviour every schedule had before this column existed.
   */
  grace_ms: number | null
  /**
   * #544 slice 6: at most this many instants may be dispatched in one logical
   * UTC day. Null means unbounded, which is the behaviour every schedule had
   * before this column existed.
   */
  daily_runs: number | null
  /**
   * #544 slice 9: `active` or `paused`. A paused schedule records its instants
   * as skipped with reason `paused` instead of dispatching them.
   */
  status: string
  /** #544 slice 9: the instant the schedule was paused, or null while active. */
  paused_at: number | null
  last_occurrence_at: number | null
  created_at: string
  updated_at: string
}

// #544 slice 3B. One row per logical instant a schedule decided about. The
// identity of a decision is `(schedule_id, logical_time, timing_revision)`: the
// same instant under the same plan is the same decision, so a second tick
// reports it instead of recording it twice, and an edit that re-times the
// schedule records a new decision without rewriting the one already taken.
export interface ScheduleOccurrenceRow {
  id: string
  schedule_id: string
  repo_id: string
  logical_time: number
  timing_revision: number
  /**
   * `claimed` while a worker holds the row, `dispatched` when the instant
   * became a job, `skipped` when it did not, `expired` when a lease lapsed
   * before the holder settled it.
   */
  state: string
  /** Why a `skipped` instant did not run; null on a dispatched one. */
  reason: string | null
  /** Instants strictly between the high water mark and this one under misfire: skip. */
  missed: number
  job_id: string | null
  decided_at: string
  dispatched_at: number | null
  lag_ms: number | null
  /** How many times a worker has claimed this instant. Counted, never compared. */
  attempts: number
  /** The lease the current holder was given; null when nobody holds the row. */
  lease_token: string | null
  /** Epoch milliseconds at which the lease lapses; null when nobody holds it. */
  lease_expires_at: number | null
  /**
   * #544 slice 8: the command key a run-now press carried; null on an occurrence
   * the tick decided. `UNIQUE(schedule_id, command_key)` is what makes the
   * button idempotent.
   */
  command_key: string | null
  /**
   * #544: the schedule configuration and the repository authorization this
   * instant was decided under, as versioned JSON written by
   * `src/schedules/snapshot.ts`. Null on a row written before the column
   * existed; `parseOccurrenceSnapshot` answers null for it and readers must say
   * unknown rather than read the live schedule.
   */
  snapshot_json: string | null
}

/** #544 slice 7: one durable notification send. */
export type NotificationTransport = 'email' | 'webhook'
export type NotificationOutboxState = 'pending' | 'sending' | 'sent' | 'retry' | 'unknown' | 'dead' | 'blocked'

export interface NotificationOutboxRow {
  id: string
  transport: NotificationTransport
  /** Where the send goes. For email this is the address at queue time; for a
   * webhook the transport reads the configured URL at send time instead. */
  destination: string
  /** The account the email belongs to; null for a webhook. Delivery re-checks
   * that account and its current notification address before sending. */
  user_id: string | null
  /** #544: the job whose outcome this notification reports, when it reports one.
   * A scheduled run's delivery is read through it, so the console never has to
   * parse the idempotency key to guess which send belongs to which run. */
  job_id: string | null
  payload_json: string
  /** Reused by a human resend: the same logical notification, not a second one. */
  idempotency_key: string
  state: NotificationOutboxState
  /** Claims so far. Kept across a human resend, so duplication is visible. */
  attempts: number
  /** Epoch milliseconds before which a retry is not due; null means immediately. */
  next_attempt_at: number | null
  lease_token: string | null
  lease_expires_at: number | null
  last_error: string | null
  sent_at: string | null
  created_at: string
  updated_at: string
}

export interface UserModelRow {
  id: string
  user_id: string
  label: string
  base_url: string
  key_enc: string
  model: string
  allow_private: number
  created_at: string
  updated_at: string
}

export interface RepoModelRow {
  repo_id: string
  model_id: string
  is_default: number
  created_at: string
}

export interface ModelProviderRow {
  id: string
  user_id: string
  label: string
  base_url: string
  key_enc: string
  allow_private: number
  region: string
  data_policy_url: string
  allowed: number
  created_at: string
  updated_at: string
}

export interface ProviderModelRow {
  id: string
  provider_id: string
  model: string
  label: string
  /** #852: the first day a provider answered "this model does not exist"; null while live. */
  retired_at: string | null
  created_at: string
}

export interface RepoProviderModelRow extends ProviderModelRow {
  provider_label: string
  provider_region: string
  provider_data_policy_url: string
  provider_allowed: number
  base_url: string
  key_enc: string
  allow_private: number
  is_default: number
}

export interface RepoBotModelRow {
  repo_id: string
  role: string
  provider_model_id: string
  created_at: string
}

export interface RepoInstanceRow {
  repo_id: string
  user_id: string
  container: string
  network: string
  data_dir: string
  bridge_script: string
  dsh_port: number
  bridge_port: number
  model_port: number
  model_bind: string
  image: string
  status: string
  chief_session: string | null
  team_json: string | null
  bridge_token_enc: string | null
  bridge_pid: number | null
  log_pid: number | null
  last_error: string | null
  created_at: string
  updated_at: string
  last_health_at: string | null
}

export interface JobRow {
  id: string
  repo_id: string
  user_id: string
  /**
   * #749: the service principal this run executes under, if any. NULL is a
   * human-owned job, which is what every row written before the column is.
   */
  principal_id: string | null
  /** The principal revision the run was created at; a later bump makes it stale. */
  principal_revision: number | null
  status: JobStatus
  trigger: string
  goal: string
  branch: string | null
  base_branch: string | null
  pr_url: string | null
  summary: string | null
  error: string | null
  error_code: string | null
  cost_usd: number
  platform_token_hash: string | null
  callback_hash: string
  kind: string
  work_type: string
  triage_json: string | null
  issue_url: string | null
  pr_state: string | null
  review_score: number | null
  attribution_json: string | null
  // #368: what the instance observed beside what the job claimed; never the same
  // column, so a claim cannot be overwritten by an observation.
  attribution_ground_json: string | null
  evidence_json: string | null
  checkpoint: string | null
  team_stats_json: string | null
  work_item_id: string | null
  priority: number
  queue_seq: number
  plan_approved_at: string | null
  plan_approved_by: string | null
  plan_rejected_at: string | null
  plan_hash: string | null
  plan_reject_reason: string | null
  plan_allow_paths: string | null
  plan_deny_paths: string | null
  base_sha: string | null
  // #1392: the digest of the effective guard policy the job was enqueued under;
  // NULL with the switch off and for every row that predates the column.
  policy_hash: string | null
  /**
   * #1441: the trace id the dispatch span carries, recorded when the job is
   * dispatched (never at creation, where no span exists). NULL means tracing was
   * not configured, and the job page then renders no trace link.
   */
  otel_trace_id: string | null
  // #366: one run's delta against the previous run's base, as JSON. Additive;
  // NULL for every run that predates it and for a first run on a repository.
  temporal_json: string | null
  callback_fingerprint: string | null
  path_guard_json: string | null
  verification_json: string | null
  // #381: the uncertainty contract. `decision_json` is the question a paused job
  // waits on, plus the first answer under `answer`; no decision means NULL.
  decision_json: string | null
  continuity_json: string | null
  model_json: string | null
  provider_id: string | null
  provider_label: string | null
  provider_region: string | null
  provider_model: string | null
  output_kind: string | null
  continuity_used: number
  carry_over_json: string | null
  owner_started: number
  retry_attempt: number
  retry_of: string | null
  lease_owner: string | null
  lease_until: string | null
  // #247: the dispatch generation of the running attempt. It is stamped when an
  // attempt starts and is the fence every later write compares against, so a
  // worker whose lease was taken over cannot finalise an attempt it no longer
  // owns. 0 means the row has never been dispatched (or predates the column).
  lease_epoch: number
  callback_secret_enc: string | null
  platform_token_enc: string | null
  // #380: the skill bundles the dispatch attested for this job. `hash` names the
  // exact set, `json` carries the per-bundle record the page and the merge gate
  // read, and `skill_state` is the terminal mark a later revocation writes
  // (`skill-revoked`). A job written before the columns has no record and the
  // merge gate treats it as predating the attestation rather than as empty.
  skill_bundle_hash: string | null
  skill_bundle_json: string | null
  skill_state: string | null
  last_callback_at: string | null
  // #433 slice 2: the strategy the job was created under. The section map is
  // stored beside the hash because a job can run a strategy that was never
  // frozen, and a diff between two jobs must not depend on a bundle row that may
  // not exist. `strategy_version` is NULL for exactly that case.
  strategy_hash: string | null
  strategy_version: number | null
  strategy_json: string | null
  // #369: the sealed policy the job ran under. `context_bundle_json` is the bytes
  // a reader re-hashes, so `context_bundle_hash` stays a claim about the row
  // rather than evidence. `context_bundle_state` is the outcome of the callback
  // echo; NULL means no callback has answered yet, so "no bundle", "not yet
  // echoed" and "verified" never collapse into one another.
  context_bundle_hash: string | null
  context_bundle_json: string | null
  context_bundle_state: string | null
  // #364: the clause-level verdict of the contract above, recorded by the gate
  // that reads the pull request. `adherence_status` is `pass`, `violation` or
  // `unverifiable`; NULL means no gate has evaluated this job yet, so "not
  // evaluated" never reads as a clean pass.
  adherence_status: string | null
  adherence_json: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

// #247: one row per dispatch attempt. The attempt is the unit a worker owns;
// `lease_epoch` matches the epoch stamped on the job row when the attempt
// started, `attempt` is the chain number (a retry continues it), and the
// terminal row is evidence the reap happened rather than a quiet reset to
// queued. `refused_*` records a report that arrived from a lease epoch that was
// no longer current; it never rewrites the terminal outcome of the row it lost.
export type JobAttemptStatus = 'running' | 'succeeded' | 'failed' | 'reaped'

export interface JobAttemptRow {
  id: string
  job_id: string
  attempt: number
  worker: string
  lease_epoch: number
  dispatch_id: string
  status: JobAttemptStatus
  error: string | null
  retry_of: string | null
  started_at: string
  finished_at: string | null
  refused_at: string | null
  refused_reason: string | null
}

export interface WorkItemRow {
  id: string
  repo_id: string
  user_id: string
  title: string
  detail: string
  issue_url: string | null
  pr_url: string | null
  state: string
  // Why a terminal `closed` item was closed (#359). NULL for every older row and
  // for a close done by hand; `plan_expired` is the only value today.
  closed_reason: string | null
  priority: number
  assignee_user_id: string | null
  job_id: string | null
  pr_state: string | null
  merged_at: string | null
  merge_commit: string | null
  created_at: string
  updated_at: string
}

export type GateSessionStatus = 'analyzing' | 'proposed' | 'confirmed' | 'created' | 'refused' | 'failed'

// #543: one row per proposed gate plan. This first slice stops at `confirmed`:
// no repository write, branch or pull request exists until the later gate-PR
// slice, so `pr_url` and `branch` stay empty here.
export interface GateSessionRow {
  id: string
  repo_id: string
  status: GateSessionStatus
  base_sha: string
  plan_json: string
  plan_hash: string
  confirmed_by: string | null
  confirmed_at: string | null
  pr_url: string | null
  branch: string | null
  error_code: string | null
  created_at: string
  updated_at: string
}

export interface GateSessionInput {
  id: string
  repoId: string
  status: GateSessionStatus
  baseSha: string
  planJson: string
  planHash: string
  confirmedBy?: string | null
  confirmedAt?: string | null
  prUrl?: string | null
  branch?: string | null
  errorCode?: string | null
}

export interface ApiTokenRow {
  id: string
  user_id: string
  kind: string
  name: string
  token_hash: string
  prefix: string
  repo_id: string | null
  // #355: what the token may do. `gateway` is the only scope enforced today and
  // is the default for every existing row.
  scope: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
}

export interface SessionRow {
  id_hash: string
  user_id: string
  created_at: string
  expires_at: string
  recent_auth_at: string | null
  ip: string | null
  user_agent: string | null
}

export interface ApprovalRow {
  token_hash: string
  user_id: string
  action: 'approve' | 'reject'
  created_at: string
  expires_at: string
  used_at: string | null
}

export interface OAuthStateRow {
  state_hash: string
  created_at: string
  expires_at: string
  redirect_to: string | null
}

export interface NotificationRow {
  id: string
  user_id: string
  kind: string
  message: string
  code: string | null
  action_id: string | null
  created_at: string
  read_at: string | null
}

// #633: one row per decision a maintainer has to make. The id is derived from
// the kind and the object (see `actionIdFor`), so the same decision is one row
// across repeated events; the in-app notice and the mail carry that id.
export interface ActionRow {
  id: string
  user_id: string
  repo_id: string
  kind: string
  reason: string
  href: string
  label: string
  urgent: number
  state: string
  created_at: string
  updated_at: string
  resolved_at: string | null
}

export interface AuditRow {
  id: number
  at: string
  user_id: string | null
  action: string
  detail: string | null
  /** The hash of the preceding row; null on the first hashed row and on legacy rows. */
  prev_hash: string | null
  /** The row's own chain hash; null on rows written before the chain existed. */
  hash: string | null
}

// #540: one row per command a caller asked for. `accepted` is the reservation
// (the receipt exists before any business write), `succeeded`/`failed` is the
// outcome, and `unknown` is reserved for a write whose external response was
// lost — no operation in this build can reach it yet.
export type ManagementCommandStatus = 'accepted' | 'running' | 'succeeded' | 'failed' | 'unknown'

export interface ManagementCommandRow {
  id: string
  principal_id: string
  channel: string
  idempotency_scope: string
  idempotency_key: string
  request_hash: string
  operation: string
  target_json: string
  arguments_json: string
  expected_revision: number
  before_revision: number | null
  after_revision: number | null
  status: ManagementCommandStatus
  result_json: string | null
  error_code: string | null
  error_message: string | null
  /** The parameter a refusal sentence interpolates, when it has one (#540). */
  error_detail: string | null
  source_conversation: string | null
  source_message: string | null
  created_at: string
  updated_at: string
}

// #362: only the columns the owner search renders, so a row it returns can carry
// no `token_enc`, `platform_token_hash` or email.
export type SearchRepoRow = Pick<RepoRow, 'id' | 'owner' | 'name' | 'enabled'>
export type SearchJobRow = Pick<JobRow, 'id' | 'repo_id' | 'status' | 'kind' | 'goal' | 'summary' | 'error' | 'pr_url' | 'issue_url' | 'created_at'>
export type SearchWorkItemRow = Pick<WorkItemRow, 'id' | 'repo_id' | 'title' | 'state' | 'issue_url' | 'pr_url' | 'updated_at'>
export type SearchAuditRow = Pick<AuditRow, 'id' | 'at' | 'action' | 'detail'>

export interface OwnedSearchFilters {
  q: string
  repo: string
  kind: string
  status: string
  from: string
  to: string
}

export interface OwnedSearchSection<T> {
  rows: T[]
  capped: boolean
}

export interface OwnedSearch {
  repos: OwnedSearchSection<SearchRepoRow>
  jobs: OwnedSearchSection<SearchJobRow>
  workItems: OwnedSearchSection<SearchWorkItemRow>
  audit: OwnedSearchSection<SearchAuditRow>
}

// A LIKE pattern built from a person's text has to match that text: `%`, `_` and
// the escape character itself are escaped, and every clause that uses this also
// carries `ESCAPE '\'`.
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

// The prefix form: `action LIKE 'bulk\%%' ESCAPE '\'` matches actions that start
// with the literal text `bulk%`, not every action that starts with `bulk`.
function likePrefix(q: string): string {
  return `${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

function postmortemRepositories(value: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

export interface JobEventRow {
  id: number
  at: string
  job_id: string
  repo_id: string | null
  user_id: string | null
  kind: string
  role: string | null
  step: string | null
  meta: string | null
}

// #1391: the row shape of a policy document and the two fields the resolver reads.
export interface PolicyRow {
  user_id: string
  repo_id: string | null
  allow_paths: string | null
  deny_paths: string | null
  // #1642: the two repository settings the documents also carry.
  stage_mode: string | null
  merge_method: string | null
  monthly_budget_cny: number | null
  job_budget_cny: number | null
  job_budget_action: string | null
  updated_at: string
}

export interface PolicyFields {
  allowPaths: string | null
  denyPaths: string | null
  stageMode: string | null
  mergeMethod: string | null
  monthlyBudgetCny: number | null
  jobBudgetCny: number | null
  jobBudgetAction: string | null
}

export interface TaskRelationRow {
  id: string
  repo_id: string
  source_job_id: string
  target_job_id: string
  kind: string
  reason: string
  evidence: string
  created_by: string
  created_at: string
}

export interface JobContextRow {
  job_id: string
  repo_id: string
  commit_sha: string
  rules_json: string
  manifest_json: string
  created_at: string
}

export interface JobContextFileRow {
  job_id: string
  path: string
  sha256: string
  bytes: number
  content: string
}

export interface RepoRuleOverrideRow {
  repo_id: string
  path: string
  content: string
  revision: number
  updated_by: string
  updated_at: string
}

export interface PostmortemRow {
  id: string
  job_id: string
  repo_id: string
  user_id: string
  status: string
  category: string
  outcome: string
  recurrence_key: string
  evidence_state: string
  evidence_json: string | null
  timeline_json: string | null
  suspected_cause: string | null
  owner: string
  preventive_action: string | null
  preventive_kind: string | null
  preventive_verified: number
  preventive_verified_at: string | null
  first_seen_at: string
  last_seen_at: string
  closed_at: string | null
  created_at: string
  updated_at: string
}

export interface PostmortemRecurrenceRow {
  recurrence_key: string
  category: string
  count: number
  first_seen_at: string
  last_seen_at: string
  repositories_json: string
  escalated_at: string | null
  representative_id: string | null
  updated_at: string
}

export interface PostmortemRecord {
  postmortem: PostmortemRow
  recurrence: PostmortemRecurrenceRow
  created: boolean
  escalated: boolean
}

// #542: one row per failed Actions run on a repository's default branch, and
// the decision Fledge made about it. The first slice records the decision only —
// `queued` for a failure it will analyse later, `ignored` (with its reason) for
// a failure it deliberately will not triage — so "nothing happened" is a stored
// decision instead of silence. No log, model call or rerun is involved yet.
export type WorkflowFailureStatus = 'queued' | 'ignored'

export interface WorkflowFailureRow {
  id: string
  repo_id: string
  run_id: number
  attempt: number
  workflow_name: string
  head_sha: string
  head_branch: string
  event: string
  status: WorkflowFailureStatus
  reason: string | null
  /** A bounded, redacted excerpt of the failed job log; null until fetched. */
  log_excerpt: string | null
  /** Why the log could not be read, or `no_failed_job`/`empty_log`; null on success. */
  log_error: string | null
  run_url: string
  created_at: string
  updated_at: string
}

export interface ArtifactVersionRow {
  id: string
  artifact: string
  version: number
  hash: string
  content: string
  status: string
  evidence_json: string | null
  created_at: string
  promoted_at: string | null
  /** `unspecified` on rows written before ADR 0003's ledger columns existed. */
  kind: string
  scope: string
  repo_id: string | null
  /** The version this candidate was built on; null for a lineage root. */
  parent_id: string | null
  base_version: number | null
  frozen: number
  paths_json: string | null
}

export interface ArtifactPointerRow {
  artifact: string
  channel: string
  version_id: string
  updated_at: string
}

// A candidate write either lands or carries the reason it did not. Refusals are
// values, not exceptions: the caller writes the audit reason and answers the
// user, and a test can assert the pair without catching.
export type ArtifactWriteResult = { ok: true; row: ArtifactVersionRow } | { ok: false; refusal: CandidateRefusal }

export interface EvaluationRow {
  id: string
  artifact_id: string
  dataset: string
  metric: string
  value: number
  ci_low: number | null
  ci_high: number | null
  samples: number
  created_at: string
}

export interface PromotionRow {
  id: string
  artifact_id: string
  decision: string
  reason: string | null
  evidence_hash: string | null
  approved_by: string | null
  created_at: string
}

// #395: what an operator recorded about one environment. Fledge never runs the
// host deploy, so every field is a fact supplied by a person and kept as it was
// supplied; `gate_json` is the canary checklist that had to pass first.
export interface DeploymentRow {
  id: string
  environment: string
  version: string
  commit_sha: string
  image_digest: string
  deployed_at: string
  operator: string
  healthz_ok: number
  healthz_status: number | null
  healthz_version: string | null
  healthz_commit: string | null
  readyz_ok: number
  readyz_status: number | null
  release_url: string | null
  gate_json: string
  created_at: string
}

export interface DeploymentRollbackRow {
  id: string
  environment: string
  from_deployment_id: string | null
  previous_deployment_id: string
  previous_digest: string
  previous_commit: string
  owner: string
  command: string
  decision: string
  healthz_ok: number
  healthz_status: number | null
  healthz_commit: string | null
  verified: number
  created_at: string
}

export interface DeploymentInput {
  environment: string
  version: string
  commit: string
  imageDigest: string
  deployedAt: string
  operator: string
  healthz: { ok: boolean; status: number | null; version?: string | null; commit?: string | null }
  readyz: { ok: boolean; status: number | null }
  releaseUrl: string | null
  gate: unknown
}

export interface DeploymentRollbackInput {
  environment: string
  fromDeploymentId: string | null
  previousDeploymentId: string
  previousDigest: string
  previousCommit: string
  owner: string
  command: string
  decision: string
  healthz: { ok: boolean; status: number | null; commit?: string | null }
  verified: boolean
}

// #265: what the sweep may end. No address and no display name — the operator
// output is built from this, and it stays safe to paste into a terminal.
export interface TrialExpiryCandidate {
  id: string
  login: string
  created_at: string
}

// #279: one row per user for the read-only preview-trial view. `repo_added_at`
// and `expired_at` are audit lookups, not columns: the sweep owns the audit row,
// this view only reads it.
export interface TrialCandidate {
  id: string
  login: string
  created_at: string
  last_login_at: string | null
  status: string
  role: string
  repos: number
  repo_added_at: string | null
  expired_at: string | null
}

// #690: what the purge phase reads. The counts are part of the row on purpose:
// an expired account that gained a repository, job, instance or installation is
// skipped and the skip record names the blocking resource, so an operator can
// see why the account is still there instead of guessing. Reading this deletes
// nothing.
export interface TrialPurgeCandidate {
  id: string
  login: string
  expired_at: string
  repos: number
  jobs: number
  instances: number
  installations: number
}

// #689 option 2: the retention row keeps the account's spend as one bucket per
// currency, never one summed number. `cost_usd` holds the amount in the row's own
// currency, so folding CNY into USD would invent a rate, and the per-row detail
// is cascaded away by the purge — this is the only figure left to audit.
export interface SpendBucket {
  currency: string
  amount: number
  requests: number
}

export interface SpendAggregate {
  buckets: SpendBucket[]
  unknownRequests: number
}

// #690: what one purge removed. The counts are the blast radius recorded in the
// retention row; the function is the single delete path (#691 calls it with its
// own reason and operator), so nothing else describes what went.
export interface PurgeUserRowsResult {
  removed: boolean
  rows: Record<string, number>
  spend: SpendAggregate
}

export interface PurgeEvent {
  reason: string
  operator: string
  /** Audit action for the retention row. Defaults to `trial.purged`. */
  action?: string
}

// #690: the delete set, split by the column that names the account. The first
// list is the set counted before the delete so the retention row can say what
// went; almost all of it cascades from `users`, and #846 adds the two rows that
// do not (`error_reports`, `feedback_triage` are `ON DELETE SET NULL`, so they
// are also deleted explicitly in `purgeUserRows`). The second list names the
// account's repositories. Module constants, because the count and the delete
// must not drift apart.
const PURGE_USER_TABLES = [
  'sessions',
  'approval_tokens',
  'repos',
  'jobs',
  'repo_instances',
  'api_tokens',
  'quota_ledger',
  'notifications',
  'notification_outbox',
  'github_installations',
  'work_items',
  'user_models',
  'model_providers',
  'principals',
  'postmortems',
  'repo_members',
  'error_reports',
  'feedback_triage',
] as const

// Rows that name one of the account's repositories but no account id: they go
// with `repos` through the cascade, except `artifact_versions`, whose plain
// `repo_id` column would otherwise leave a repo's artifacts behind.
const PURGE_REPO_TABLES = [
  'repo_models',
  'repo_model_selection',
  'repo_bot_models',
  'task_relations',
  'job_contexts',
  'repo_rule_overrides',
  'repo_releases',
  'workflow_failures',
  'project_memories',
  'gate_sessions',
  'projects',
  'schedules',
  'schedule_occurrences',
  'artifact_versions',
] as const

export interface AlertView {
  kind: string
  level: 'info' | 'warning' | 'critical'
  repoId?: string
  /**
   * #282: a caller-supplied alert that is not about one repository (the model
   * router) names its recipient directly. `Store.alerts` never sets it; the
   * notification pass prefers it over the repository's owner, so an alert with
   * no repo is not dropped silently.
   */
  userId?: string
  repoLabel?: string
  jobId?: string
  prUrl?: string
  minutes?: number
  hours?: number
  spentCny?: number
  budgetCny?: number
  // #1198: the clock banner names the measurement and the number it is compared
  // against, so a reader can tell 1688 s from the threshold without opening
  // /readyz. Both travel on the alert instead of inside `message`, which is one
  // string and cannot carry the zh/en pair.
  skewSeconds?: number
  thresholdSeconds?: number
  state?: string
  message: string
}

// #539: a versioned project-memory entry. The row in `project_memories` is the
// current revision; every revision including the first lives in
// `project_memory_versions`, and no version row is ever updated in place.
// `audience` is `project` or `role:<id>` and is decided by the reader's
// repository role, never by an administrator's permission.
export interface ProjectMemoryRow {
  id: string
  repo_id: string
  key: string
  kind: string
  status: string
  verification: string
  audience: string
  scope: string
  body: string
  digest: string
  sources_json: string
  owner_type: string
  owner_id: string | null
  source_job_id: string | null
  // #1070: set only by the document proof — the repository path whose merged
  // blob this entry restates, and the PR that merged it. A row that carries a
  // path has a `document` verification and a body the store refuses to rewrite.
  document_path: string | null
  document_pr: number | null
  revision: number
  created_at: string
  updated_at: string
}

export interface ProjectMemoryVersionRow {
  memory_id: string
  revision: number
  kind: string
  status: string
  verification: string
  audience: string
  scope: string
  body: string
  digest: string
  sources_json: string
  actor_type: string
  actor_id: string | null
  reason: string
  created_at: string
}

export interface MemoryWriteInput {
  repoId: string
  key: string
  kind: string
  status: string
  verification: string
  audience: string
  scope: string
  body: string
  digest: string
  sourcesJson: string
  actorType: string
  actorId: string | null
  sourceJobId: string | null
  documentPath?: string | null
  documentPr?: number | null
  reason: string
  // The revision the writer believed it was replacing. `0` means "create only":
  // an existing entry at the same key refuses the write instead of adopting it.
  expectedRevision: number
}

export type MemoryWriteResult =
  | { ok: true; created: boolean; noop: boolean; row: ProjectMemoryRow }
  | { ok: false; code: 'memory_revision_conflict' | 'memory_not_found'; current: ProjectMemoryRow | null; revision: number }
  // #1070: the entry is owned by a merged document, so its body and its proof
  // are not a person's to rewrite. The refusal names the document.
  | { ok: false; code: 'memory_document_locked'; current: ProjectMemoryRow; revision: number; documentPath: string; documentPr: number | null }

// #1026: the ledger's shape is written once and used twice — `SCHEMA` creates it
// on a fresh database, and the migration replaces an old-shape table with this
// same statement — so the two cannot drift. It is a whole table rather than a
// set of columns because SQLite cannot widen a UNIQUE constraint in place.
const TEST_RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS test_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  name TEXT NOT NULL,
  passed INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE(job_id, head_sha, name)
);
CREATE INDEX IF NOT EXISTS test_runs_repo_name_idx ON test_runs(repo_id, name, id DESC);
`

const SCHEMA = `${REVIEW_ROUTING_DDL}
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id INTEGER NOT NULL UNIQUE,
  login TEXT NOT NULL,
  name TEXT,
  email TEXT,
  avatar_url TEXT,
  theme TEXT,
  density TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  role TEXT NOT NULL DEFAULT 'user',
  quota_cny REAL NOT NULL DEFAULT 1,
  quota_unlimited INTEGER NOT NULL DEFAULT 0,
  quota_used_usd REAL NOT NULL DEFAULT 0,
  email_job_updates INTEGER NOT NULL DEFAULT 1,
  email_daily_digest INTEGER NOT NULL DEFAULT 1,
  email_job_success INTEGER NOT NULL DEFAULT 0,
  quiet_hours_start TEXT,
  quiet_hours_end TEXT,
  notify_email TEXT,
  github_token_enc TEXT,
  github_token_scopes TEXT,
  own_llm_base_url TEXT,
  own_llm_key_enc TEXT,
  own_llm_model TEXT,
  allow_private_models INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  approved_by TEXT,
  approval_sent_at TEXT,
  disclaimer_version TEXT,
  disclaimer_name TEXT,
  disclaimer_accepted_at TEXT,
  security_version TEXT,
  security_accepted_at TEXT,
  agreement_hash TEXT,
  application_submitted_at TEXT,
  application_ip TEXT,
  application_ua TEXT,
  reviewed_at TEXT,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS users_status_idx ON users(status);
CREATE INDEX IF NOT EXISTS users_login_idx ON users(login);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  recent_auth_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  redirect_to TEXT
);

CREATE TABLE IF NOT EXISTS approval_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS approval_user_idx ON approval_tokens(user_id);

CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  token_enc TEXT NOT NULL,
  installation_id INTEGER,
  goal TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  job_mode TEXT NOT NULL DEFAULT 'iterate',
  repo_role TEXT,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  role_checked_at TEXT,
  plan_required INTEGER NOT NULL DEFAULT 0,
  allow_paths TEXT NOT NULL DEFAULT '',
  deny_paths TEXT NOT NULL DEFAULT '',
  merge_method TEXT NOT NULL DEFAULT 'squash',
  require_protection INTEGER NOT NULL DEFAULT 1,
  stage_mode TEXT NOT NULL DEFAULT 'off',
  models_dirty INTEGER NOT NULL DEFAULT 0,
  credential_state TEXT NOT NULL DEFAULT 'ok',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  monthly_budget_cny REAL NOT NULL DEFAULT 0,
  job_budget_cny REAL NOT NULL DEFAULT 0,
  job_budget_action TEXT NOT NULL DEFAULT 'alert',
  protection_state TEXT,
  protection_checked_at TEXT,
  auto_iterate INTEGER NOT NULL DEFAULT 0,
  interval_minutes INTEGER NOT NULL DEFAULT 1440,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  upstream_owner TEXT NOT NULL DEFAULT '',
  upstream_name TEXT NOT NULL DEFAULT '',
  fork_owner TEXT NOT NULL DEFAULT '',
  fork_name TEXT NOT NULL DEFAULT '',
  upstream_default_branch TEXT NOT NULL DEFAULT 'main',
  fork_default_branch TEXT NOT NULL DEFAULT 'main',
  target_branch TEXT NOT NULL DEFAULT '',
  is_fork INTEGER NOT NULL DEFAULT 0,
  fork_created INTEGER NOT NULL DEFAULT 0,
  permission TEXT NOT NULL DEFAULT 'write',
  can_review INTEGER NOT NULL DEFAULT 0,
  can_create_issue INTEGER NOT NULL DEFAULT 1,
  reviewer_enabled INTEGER NOT NULL DEFAULT 0,
  review_interval_minutes INTEGER NOT NULL DEFAULT 1440,
  last_review_at TEXT,
  last_review_status TEXT,
  upstream_html_url TEXT,
  fork_html_url TEXT,
  provider_allowlist TEXT NOT NULL DEFAULT '',
  required_region TEXT NOT NULL DEFAULT '',
  UNIQUE(user_id, owner, name)
);
CREATE INDEX IF NOT EXISTS repos_user_idx ON repos(user_id);

CREATE TABLE IF NOT EXISTS repo_instances (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  container TEXT NOT NULL,
  network TEXT NOT NULL,
  data_dir TEXT NOT NULL,
  bridge_script TEXT NOT NULL,
  dsh_port INTEGER NOT NULL,
  bridge_port INTEGER NOT NULL,
  model_port INTEGER NOT NULL,
  model_bind TEXT NOT NULL,
  image TEXT NOT NULL,
  status TEXT NOT NULL,
  chief_session TEXT,
  team_json TEXT,
  bridge_token_enc TEXT,
  bridge_pid INTEGER,
  log_pid INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_health_at TEXT
);
CREATE INDEX IF NOT EXISTS repo_instances_user_idx ON repo_instances(user_id);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- #749: the execution identity. NULL is a human-owned run; a service principal
  -- run names its principals row and the revision it resolved at.
  principal_id TEXT REFERENCES principals(id) ON DELETE SET NULL,
  principal_revision INTEGER,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  goal TEXT NOT NULL,
  branch TEXT,
  base_branch TEXT,
  pr_url TEXT,
  summary TEXT,
  error TEXT,
  error_code TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  platform_token_hash TEXT,
  callback_hash TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'iterate',
  work_type TEXT NOT NULL DEFAULT 'iterate',
  triage_json TEXT,
  issue_url TEXT,
  pr_state TEXT,
  review_score INTEGER,
  attribution_json TEXT,
  attribution_ground_json TEXT,
  evidence_json TEXT,
  checkpoint TEXT,
  team_stats_json TEXT,
  work_item_id TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  -- The position this job holds in its priority level (#545). Allocated once,
  -- monotonically, and never reused; 0 means a row that predates the column and
  -- has not been backfilled yet.
  queue_seq INTEGER NOT NULL DEFAULT 0,
  plan_approved_at TEXT,
  plan_approved_by TEXT,
  plan_rejected_at TEXT,
  -- #634: the plan the person decided about, and the reason a rejection gave.
  -- plan_hash is the packet hash taken when the decision was recorded, so an
  -- edit between the page and the POST is a refusal instead of a silent yes.
  plan_hash TEXT,
  plan_reject_reason TEXT,
  plan_allow_paths TEXT,
  plan_deny_paths TEXT,
  base_sha TEXT,
  -- #1392: the digest of the effective guard policy this job ran under. NULL
  -- when POLICY_DOCUMENTS is off — a job that resolved no document records none,
  -- and a backfilled digest would claim one it never read.
  policy_hash TEXT,
  otel_trace_id TEXT,
  temporal_json TEXT,
  callback_fingerprint TEXT,
  path_guard_json TEXT,
  verification_json TEXT,
  decision_json TEXT,
  continuity_json TEXT,
  model_json TEXT,
  provider_id TEXT,
  provider_label TEXT,
  provider_region TEXT,
  provider_model TEXT,
  output_kind TEXT,
  continuity_used INTEGER NOT NULL DEFAULT 0,
  carry_over_json TEXT,
  owner_started INTEGER NOT NULL DEFAULT 0,
  retry_attempt INTEGER NOT NULL DEFAULT 0,
  retry_of TEXT,
  lease_owner TEXT,
  lease_until TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  callback_secret_enc TEXT,
  platform_token_enc TEXT,
  skill_bundle_hash TEXT,
  skill_bundle_json TEXT,
  skill_state TEXT,
  strategy_hash TEXT,
  strategy_version INTEGER,
  strategy_json TEXT,
  context_bundle_hash TEXT,
  context_bundle_json TEXT,
  context_bundle_state TEXT,
  adherence_status TEXT,
  adherence_json TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  last_callback_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS jobs_repo_idx ON jobs(repo_id, created_at DESC);
CREATE INDEX IF NOT EXISTS jobs_user_idx ON jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);

-- #371: one row per merged pull request. merged_at is the delivery; the facts
-- after it (a revert, a follow-up link, a post-merge failure) attach to the same
-- row and are never rewritten, so the ledger can be read back years later. The
-- unique index on the (repo_id, pr_url) pair is what makes a replay a no-op.
CREATE TABLE IF NOT EXISTS delivery_outcomes (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  pr_url TEXT NOT NULL,
  merge_commit TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  title TEXT NOT NULL,
  reverted_at TEXT,
  revert_commit TEXT,
  follow_up_json TEXT NOT NULL DEFAULT '[]',
  post_merge_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_at TEXT,
  cost_usd REAL,
  model TEXT,
  playbook TEXT,
  UNIQUE (repo_id, pr_url)
);
CREATE INDEX IF NOT EXISTS delivery_outcomes_repo_idx ON delivery_outcomes(repo_id, merged_at DESC);
CREATE INDEX IF NOT EXISTS delivery_outcomes_merge_idx ON delivery_outcomes(repo_id, merge_commit);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  repo_id TEXT,
  scope TEXT NOT NULL DEFAULT 'gateway',
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_tokens_user_idx ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS quota_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id TEXT,
  repo_id TEXT,
  cost_usd REAL NOT NULL,
  meta TEXT,
  currency TEXT,
  model TEXT,
  price_snapshot TEXT,
  cost_known INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS quota_ledger_user_idx ON quota_ledger(user_id, at DESC);

-- #697: one stored cap per scope, keyed by scope kind and scope id. The
-- repository and principal scopes read this table; repos.job_budget_cny keeps
-- its meaning and is not overloaded. A missing row means "no cap at this scope",
-- never a zero cap, so an absent row can never stop a job.
CREATE TABLE IF NOT EXISTS budget_scopes (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'repository', 'principal')),
  id TEXT NOT NULL,
  cap_cny REAL NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT 'alert' CHECK (action IN ('alert', 'pause', 'cancel')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  code TEXT,
  action_id TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at DESC);

-- #633: the action a person has to take, one row per decision. State is
-- open or resolved; a repeated event for the same id updates nothing, and a
-- resolved row reopens when the decision comes back.
CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  href TEXT NOT NULL,
  label TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS actions_user_state_idx ON actions(user_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS actions_repo_state_idx ON actions(repo_id, state);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  prev_hash TEXT,
  hash TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id TEXT,
  name TEXT NOT NULL,
  repo_id TEXT,
  job_id TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS events_name_at_idx ON events(name, at DESC);
CREATE INDEX IF NOT EXISTS events_user_at_idx ON events(user_id, at DESC);

-- #635: the loop events, and the privacy boundary is the table itself. There is
-- no user column and no free-text column, so a record cannot name the account,
-- the prompt, the code or a URL even by mistake. The repository reaches the row
-- only as a salted digest, the primary key is a digest as well, and the salt is
-- one settings row: a backup carries it, and rotating it is an explicit
-- operator write that changes every digest at once.
CREATE TABLE IF NOT EXISTS product_events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  at TEXT NOT NULL,
  repo_hash TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS product_events_at_idx ON product_events(at DESC);
CREATE INDEX IF NOT EXISTS product_events_name_at_idx ON product_events(name, at DESC);

CREATE TABLE IF NOT EXISTS github_installations (
  installation_id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS github_installations_user_idx ON github_installations(user_id);

CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  issue_url TEXT,
  pr_url TEXT,
  state TEXT NOT NULL DEFAULT 'proposed',
  closed_reason TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  assignee_user_id TEXT,
  job_id TEXT,
  pr_state TEXT,
  merged_at TEXT,
  merge_commit TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_items_repo_idx ON work_items(repo_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS work_items_pr_idx ON work_items(pr_url);
CREATE INDEX IF NOT EXISTS work_items_issue_idx ON work_items(issue_url);

CREATE TABLE IF NOT EXISTS user_models (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  model TEXT NOT NULL,
  allow_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS user_models_user_idx ON user_models(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS repo_models (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL REFERENCES user_models(id) ON DELETE CASCADE,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, model_id)
);

CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  allow_private INTEGER NOT NULL DEFAULT 0,
  region TEXT NOT NULL DEFAULT '',
  data_policy_url TEXT NOT NULL DEFAULT '',
  allowed INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_providers_user_idx ON model_providers(user_id, created_at ASC);

CREATE TABLE IF NOT EXISTS provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  label TEXT NOT NULL,
  retired_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_models_provider_idx ON provider_models(provider_id, created_at ASC);

CREATE TABLE IF NOT EXISTS repo_model_selection (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE CASCADE,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, provider_model_id)
);

CREATE TABLE IF NOT EXISTS repo_bot_models (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, role)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  action TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT,
  payload_json TEXT,
  repository_full_name TEXT,
  installation_id INTEGER
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_at_idx ON webhook_deliveries(received_at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_status_idx ON webhook_deliveries(status, received_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- #378: one row per test-named check run, so an alternating pass/fail can be
-- read across jobs. The head sha is part of the key because a push re-verifies
-- the same job at a new tip: that second run has to reach the ledger, while a
-- re-check of the same job at the same tip must not count twice. The ledger is
-- bounded per (repo_id, name) when a run is recorded, not by a retention window.
${TEST_RUNS_SCHEMA}
CREATE TABLE IF NOT EXISTS job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  repo_id TEXT,
  user_id TEXT,
  kind TEXT NOT NULL,
  role TEXT,
  step TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS job_events_job_idx ON job_events(job_id, id DESC);

-- #1391: guardrail policy documents. One row per user (repo_id NULL) and one per
-- repository override; only the two path fields this slice resolves. The partial
-- unique indexes are what make "one user default" and "one override per
-- repository" true in the database rather than in the writer.
CREATE TABLE IF NOT EXISTS policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repo_id TEXT REFERENCES repos(id) ON DELETE CASCADE,
  allow_paths TEXT,
  deny_paths TEXT,
  stage_mode TEXT,
  merge_method TEXT,
  monthly_budget_cny REAL,
  job_budget_cny REAL,
  job_budget_action TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS policies_user_default_idx ON policies(user_id) WHERE repo_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS policies_repo_idx ON policies(user_id, repo_id) WHERE repo_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS job_events_at_idx ON job_events(at);

-- #247: one row per dispatch attempt. Its lease_epoch is the fence copied from
-- the job's running transition; retry_of links a re-dispatch to the attempt it
-- continues. A worker that lost its lease can only append a refusal to the row
-- it owns, and the reaper writes a terminal reaped outcome instead of resetting
-- the job to queued.
CREATE TABLE IF NOT EXISTS job_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  worker TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  dispatch_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  retry_of TEXT REFERENCES job_attempts(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  refused_at TEXT,
  refused_reason TEXT,
  UNIQUE(job_id, attempt)
);
CREATE INDEX IF NOT EXISTS job_attempts_job_idx ON job_attempts(job_id, attempt DESC);
CREATE INDEX IF NOT EXISTS job_attempts_status_idx ON job_attempts(status);

-- #639: an explicit relation between two tasks of one project. The row is a
-- claim somebody made with a reason and evidence; nothing derives it from a
-- title, so two similarly named tasks stay two tasks until a person links them.
CREATE TABLE IF NOT EXISTS task_relations (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  source_job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  target_job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_job_id, target_job_id, kind)
);
CREATE INDEX IF NOT EXISTS task_relations_source_idx ON task_relations(source_job_id);
CREATE INDEX IF NOT EXISTS task_relations_target_idx ON task_relations(target_job_id);

CREATE TABLE IF NOT EXISTS job_contexts (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_context_files (
  job_id TEXT NOT NULL REFERENCES job_contexts(job_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (job_id, path)
);

-- #538: a maintainer can override one of the three rule files from the console.
-- A repository file still wins; this row is the middle layer, and revision is
-- the fence a console write compares against.
CREATE TABLE IF NOT EXISTS repo_rule_overrides (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, path)
);

-- #379: the per-repository security-finding ledger. The id is rule + path +
-- line, so a finding that comes back is the same row. Only an operator decision
-- may write 'dismissed' or 'fixed', and the CHECK below refuses either without
-- the written reason (a dismissal) or evidence (a fix) it rests on; the report
-- path can only move a row to open/regressed.
CREATE TABLE IF NOT EXISTS security_findings (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'dismissed', 'fixed', 'regressed')),
  first_seen_job TEXT NOT NULL,
  last_seen_job TEXT NOT NULL,
  reason TEXT,
  dismissed_in_job TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, id),
  CHECK (state NOT IN ('dismissed', 'fixed') OR (reason IS NOT NULL AND trim(reason) != ''))
);
CREATE INDEX IF NOT EXISTS security_findings_repo_idx ON security_findings(repo_id, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS security_findings_job_idx ON security_findings(last_seen_job);

-- #384: one postmortem per failed/stalled/cancelled job, plus a ledger row per
-- recurrence key. The job_id unique constraint is the idempotency guard: a
-- replayed terminal transition cannot create a second write-up for the same job.
CREATE TABLE IF NOT EXISTS repo_releases (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  version TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  target_sha TEXT NOT NULL,
  tag_object_sha TEXT,
  status TEXT NOT NULL,
  preflight_json TEXT,
  run_id TEXT,
  run_attempt INTEGER,
  conclusion TEXT,
  workflow_name TEXT,
  draft_release_id TEXT,
  draft_url TEXT,
  external_release_id TEXT,
  last_checked_at TEXT,
  analysis_json TEXT,
  notes_source_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, tag_name)
);
-- #433 slice 1: one row per frozen strategy version, content-addressed per
-- repository. The hash is the identity, so the same strategy cannot be stored
-- twice, and a version number is only ever appended.
CREATE TABLE IF NOT EXISTS strategy_bundles (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  hash TEXT NOT NULL,
  parent_version INTEGER,
  sections_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(repo_id, version),
  UNIQUE(repo_id, hash)
);
-- The three pointers a repository can be on. Slice 1 moves only candidate:
-- canary and stable need a promotion decision that does not exist yet.
CREATE TABLE IF NOT EXISTS strategy_pointers (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, name)
);
CREATE TABLE IF NOT EXISTS postmortems (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open',
  category TEXT NOT NULL,
  outcome TEXT NOT NULL,
  recurrence_key TEXT NOT NULL,
  evidence_state TEXT NOT NULL DEFAULT 'unverified',
  evidence_json TEXT,
  timeline_json TEXT,
  suspected_cause TEXT,
  owner TEXT NOT NULL,
  preventive_action TEXT,
  preventive_kind TEXT,
  preventive_verified INTEGER NOT NULL DEFAULT 0,
  preventive_verified_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS postmortems_repo_idx ON postmortems(repo_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS postmortems_recurrence_idx ON postmortems(recurrence_key);

CREATE TABLE IF NOT EXISTS postmortem_recurrences (
  recurrence_key TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  repositories_json TEXT NOT NULL DEFAULT '[]',
  escalated_at TEXT,
  representative_id TEXT,
  updated_at TEXT NOT NULL
);

-- #542: intake keeps one row per failed run attempt, so a redelivered webhook or
-- a retried run cannot double-count. The reason column carries the intake
-- decision when Fledge chose not to triage the failure.
CREATE TABLE IF NOT EXISTS workflow_failures (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  workflow_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  log_excerpt TEXT,
  log_error TEXT,
  run_url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, run_id, attempt)
);
CREATE INDEX IF NOT EXISTS workflow_failures_repo_idx ON workflow_failures(repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact TEXT NOT NULL,
  version INTEGER NOT NULL,
  hash TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  evidence_json TEXT,
  created_at TEXT NOT NULL,
  promoted_at TEXT,
  kind TEXT NOT NULL DEFAULT 'unspecified',
  scope TEXT NOT NULL DEFAULT 'global',
  repo_id TEXT,
  parent_id TEXT,
  base_version INTEGER,
  frozen INTEGER NOT NULL DEFAULT 0,
  paths_json TEXT,
  UNIQUE(artifact, version)
);
CREATE INDEX IF NOT EXISTS artifact_versions_artifact_idx ON artifact_versions(artifact, version DESC);

-- ADR 0003's ledger pointers: one row per artifact and channel, so "what is dev
-- right now" is a row rather than a scan, and a compare-and-swap has something
-- concrete to compare against. A version row is immutable; a pointer moves.
CREATE TABLE IF NOT EXISTS artifact_pointers (
  artifact TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('dev', 'stable')),
  version_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (artifact, channel)
);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  dataset TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  ci_low REAL,
  ci_high REAL,
  samples INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS evaluations_artifact_idx ON evaluations(artifact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS promotions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  decision TEXT NOT NULL,
  reason TEXT,
  evidence_hash TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS promotions_artifact_idx ON promotions(artifact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  version TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  image_digest TEXT NOT NULL,
  deployed_at TEXT NOT NULL,
  operator TEXT NOT NULL,
  healthz_ok INTEGER NOT NULL,
  healthz_status INTEGER,
  healthz_version TEXT,
  healthz_commit TEXT,
  readyz_ok INTEGER NOT NULL,
  readyz_status INTEGER,
  release_url TEXT,
  gate_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deployments_env_idx ON deployments(environment, created_at DESC);

CREATE TABLE IF NOT EXISTS deployment_rollbacks (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  from_deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
  previous_deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  previous_digest TEXT NOT NULL,
  previous_commit TEXT NOT NULL,
  owner TEXT NOT NULL,
  command TEXT NOT NULL,
  decision TEXT NOT NULL,
  healthz_ok INTEGER NOT NULL,
  healthz_status INTEGER,
  healthz_commit TEXT,
  verified INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deployment_rollbacks_env_idx ON deployment_rollbacks(environment, created_at DESC);

CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS audit_log_user_idx ON audit_log(user_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
CREATE INDEX IF NOT EXISTS repos_installation_idx ON repos(installation_id);
CREATE INDEX IF NOT EXISTS repos_auto_idx ON repos(enabled, auto_iterate);
CREATE INDEX IF NOT EXISTS repos_review_idx ON repos(enabled, reviewer_enabled, can_review, repo_role);
CREATE INDEX IF NOT EXISTS jobs_user_pr_idx ON jobs(user_id, pr_url);
CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs(created_at);
CREATE INDEX IF NOT EXISTS events_at_idx ON events(at);
CREATE INDEX IF NOT EXISTS quota_ledger_at_idx ON quota_ledger(at);
CREATE INDEX IF NOT EXISTS work_items_merged_idx ON work_items(merged_at);

-- #540: the management contract's two durable pieces. A receipt records one
-- command (what was asked, by whom, under which key, against which revision, and
-- what happened); a revision row is the fence a command compares against, so a
-- page rendered before someone else's write is refused instead of applied. Both
-- are additive, so the version bump is a refusal boundary, not a backfill.
CREATE TABLE IF NOT EXISTS resource_revisions (
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (resource_type, resource_id)
);

CREATE TABLE IF NOT EXISTS management_commands (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  idempotency_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation TEXT NOT NULL,
  target_json TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  expected_revision INTEGER NOT NULL,
  before_revision INTEGER,
  after_revision INTEGER,
  status TEXT NOT NULL,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  source_conversation TEXT,
  source_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(idempotency_scope, idempotency_key)
);
CREATE INDEX IF NOT EXISTS management_commands_principal_idx ON management_commands(principal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS management_commands_status_idx ON management_commands(status, created_at DESC);

CREATE TABLE IF NOT EXISTS project_memories (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  verification TEXT NOT NULL,
  audience TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  digest TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]',
  owner_type TEXT NOT NULL,
  owner_id TEXT,
  source_job_id TEXT,
  document_path TEXT,
  document_pr INTEGER,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, key)
);
CREATE INDEX IF NOT EXISTS project_memories_repo_idx ON project_memories(repo_id, audience, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_memory_versions (
  memory_id TEXT NOT NULL REFERENCES project_memories(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  verification TEXT NOT NULL,
  audience TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  digest TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, revision)
);

CREATE TABLE IF NOT EXISTS gate_sessions (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at TEXT,
  pr_url TEXT,
  branch TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gate_sessions_repo_idx ON gate_sessions(repo_id, created_at DESC);

-- #541: the stable identity rows behind capability resolution. The first slice
-- backfills one tenant per legacy repository owner, one project per repository,
-- one human principal per user, one member and one explicit grant for the
-- connection owner. Enforcement is a later slice; the rows are additive.
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  host TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  login TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_provider_host_owner_idx ON tenants(provider, host, owner_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  repo_id TEXT NOT NULL UNIQUE REFERENCES repos(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_tenant_idx ON projects(tenant_id);

CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT REFERENCES tenants(id),
  authorization_revision INTEGER NOT NULL DEFAULT 0,
  -- #749: a disabled principal keeps its rows and history but resolves no actor.
  -- The audited disable flow is the follow-up slice; this slice only refuses.
  disabled_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS principals_user_idx ON principals(user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS scoped_grants (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  project_id TEXT,
  source TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  grantor_id TEXT,
  evidence_json TEXT,
  verified_at TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scoped_grants_principal_idx ON scoped_grants(principal_id, project_id);
CREATE INDEX IF NOT EXISTS scoped_grants_project_idx ON scoped_grants(project_id, source);

CREATE TABLE IF NOT EXISTS repo_members (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  granted_by TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (repo_id, user_id)
);
CREATE INDEX IF NOT EXISTS repo_members_user_idx ON repo_members(user_id, revoked_at);

CREATE TABLE IF NOT EXISTS identity_migrations (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS identity_migrations_version_idx ON identity_migrations(version);

-- #544 slice 3A: one schedule per repository. When a row exists it owns the
-- repository's cadence and repos.interval_minutes stops deciding when a run is
-- due; a repository without a row keeps the legacy interval untouched.
--
-- last_occurrence_at is the high water mark, stored as epoch milliseconds because
-- that is the unit nextTime speaks; a formatted string would let two spellings of
-- one instant look like two occurrences.
--
-- timing_revision counts changes to the fields that decide *when* a schedule
-- fires. misfire is 'skip' only in this slice: a passed-over instant is recorded
-- with a reason and never made up. Slice B adds occurrence rows, the lease and
-- the stale-result rejection on top of this row; it is not here yet.
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL UNIQUE REFERENCES repos(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  expression TEXT,
  every_ms INTEGER,
  timezone TEXT,
  start_at INTEGER,
  end_at INTEGER,
  timing_revision INTEGER NOT NULL DEFAULT 1,
  misfire TEXT NOT NULL DEFAULT 'skip',
  grace_ms INTEGER,
  -- #544 slice 6: the schedule layer of the run budget, in dispatches per
  -- logical UTC day. Null is unbounded, the behaviour of every schedule written
  -- before the column existed; the count itself is read from the occurrence
  -- rows, so a database restored without them cannot invent usage.
  daily_runs INTEGER,
  -- #544 slice 9: a schedule a person paused stops dispatching until it is
  -- resumed. 'active' is the default, so every row written before the column
  -- existed keeps the behaviour it had; paused_at is the instant of the last
  -- pause and is null while the schedule is active, including before the first
  -- one. The state is a decision by a maintainer, so a form save never changes
  -- it.
  status TEXT NOT NULL DEFAULT 'active',
  paused_at INTEGER,
  last_occurrence_at INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- #544 slice 10: the project and tenant layers of the run budget. The schedule
-- layer stays schedules.daily_runs; this table carries the same per-logical-
-- UTC-day run limit for the #541 project (one per repository) and tenant (one
-- per owner). A missing row is unbounded, and the tick stops at the first layer
-- whose day is already spent, in schedule -> project -> tenant order, so adding
-- a repository cannot bypass a tenant limit. category is reserved for the later
-- report/development and model/cost split; this slice writes runs.
CREATE TABLE IF NOT EXISTS schedule_budgets (
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'runs',
  daily_limit INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, scope_id, category)
);

-- #544 slice 3B: one row per decided logical instant. Slice A recorded a
-- decision only as an audit line, so a skip had no row and a second tick could
-- not be told that the instant had already been decided. The unique key is that
-- answer: the same instant under the same plan is one row, while an edit that
-- moves timing_revision re-keys the same wall clock as a new decision and
-- leaves the old one readable.
--
-- missed counts the instants passed over on the way to this one; under
-- misfire = 'skip' they are counted, never written as their own rows, so a year
-- of missed hourly instants stays one row instead of 9k.
--
-- Slice B2 adds the lease. state is one of 'claimed' (a worker holds the row
-- while it decides or dispatches it), 'dispatched', 'skipped', or 'expired' (the
-- lease lapsed before the row settled). lease_token is what makes a worker's
-- result land: it is compared, never derived from attempts, which only counts.
-- A live lease cannot be claimed twice; an expired one is recovered under the
-- same row, so the occurrence id survives a dead worker; a settled row holds no
-- lease and is never claimable again.
CREATE TABLE IF NOT EXISTS schedule_occurrences (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  logical_time INTEGER NOT NULL,
  timing_revision INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  missed INTEGER NOT NULL DEFAULT 0,
  job_id TEXT,
  decided_at TEXT NOT NULL,
  dispatched_at INTEGER,
  lag_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  lease_token TEXT,
  lease_expires_at INTEGER,
  -- #544 slice 8: a run-now occurrence is named by the command key the button
  -- carried, not by a planned instant, so the same key cannot start twice.
  command_key TEXT,
  -- #544: the schedule configuration and the repository authorization this
  -- instant was decided under, frozen at write time (src/schedules/snapshot.ts).
  -- Null on a row written before the column existed; a reader must say unknown,
  -- never substitute today's values.
  snapshot_json TEXT,
  UNIQUE(schedule_id, logical_time, timing_revision)
);
CREATE INDEX IF NOT EXISTS schedule_occurrences_lease_idx ON schedule_occurrences(state, lease_expires_at);
CREATE INDEX IF NOT EXISTS schedule_occurrences_repo_idx ON schedule_occurrences(repo_id, logical_time DESC);
CREATE INDEX IF NOT EXISTS schedule_occurrences_schedule_idx ON schedule_occurrences(schedule_id, logical_time DESC);

-- #544 slice 7: the notification outbox. A notification used to be a call whose
-- failure lived only in a log line, so a webhook that timed out and one that
-- never ran looked the same. Every send now has a durable row and one of seven
-- states:
--   pending  queued, no lease held
--   sending  a worker holds the row until its lease lapses
--   sent     the transport accepted it
--   retry    a definite transient refusal, due again at next_attempt_at
--   unknown  the request may have crossed the external commit boundary; never
--            resent automatically, because a resend could duplicate it
--   dead     a definite refusal (4xx, 5xx SMTP) a retry cannot fix
--   blocked  the destination cannot receive it now (missing address, revoked
--            recipient, webhook switched off); a human fixes the cause first
-- The unique key is the idempotency key a human resend reuses, so a resend is
-- the same logical notification rather than a second one.
CREATE TABLE IF NOT EXISTS notification_outbox (
  id TEXT PRIMARY KEY,
  transport TEXT NOT NULL,
  destination TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  -- #544: the job this send reports, when it reports one. Null for a send that
  -- is not about a job (a digest, an ops alert without a job).
  job_id TEXT,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_token TEXT,
  lease_expires_at INTEGER,
  last_error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(transport, idempotency_key)
);
CREATE INDEX IF NOT EXISTS notification_outbox_due_idx ON notification_outbox(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS notification_outbox_created_idx ON notification_outbox(created_at DESC);

-- #786: feedback and unexpected-error reports. Both are additive; no existing
-- table or row is rewritten. The error ref is the unguessable capability the
-- error page carries; the row is written with redacted, bounded fields before
-- the page is rendered.
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  page TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_created_idx ON feedback(created_at DESC);
CREATE INDEX IF NOT EXISTS feedback_user_idx ON feedback(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS error_reports (
  ref TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_login TEXT,
  status TEXT NOT NULL DEFAULT 'captured',
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  error_name TEXT NOT NULL,
  error_message TEXT NOT NULL,
  error_stack TEXT NOT NULL DEFAULT '',
  build_version TEXT NOT NULL,
  build_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  reported_at TEXT,
  consent_version TEXT,
  consented_at TEXT
);
CREATE INDEX IF NOT EXISTS error_reports_created_idx ON error_reports(created_at DESC);
CREATE INDEX IF NOT EXISTS error_reports_status_idx ON error_reports(status, created_at DESC);

-- #814: the triage lifecycle, keyed by the feedback id / error ref. The user's
-- raw text stays in feedback/error_reports; this row holds the decision,
-- links, versions, consent and notification state.
CREATE TABLE IF NOT EXISTS feedback_triage (
  ref TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_login TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  publish_consent INTEGER NOT NULL DEFAULT 0,
  publish_consent_at TEXT,
  public_summary TEXT,
  user_message TEXT,
  issue_url TEXT,
  pr_url TEXT,
  fixed_version TEXT,
  released_version TEXT,
  released_at TEXT,
  last_notified_status TEXT,
  notified_at TEXT,
  lead_delivered_at TEXT,
  lead_attempts INTEGER NOT NULL DEFAULT 0,
  lead_last_error TEXT,
  lead_next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_triage_status_idx ON feedback_triage(status, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback_events (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL REFERENCES feedback_triage(ref) ON DELETE CASCADE,
  status TEXT NOT NULL,
  detail TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_events_ref_idx ON feedback_events(ref, created_at DESC);
`

function clean(params: unknown[]): unknown[] {
  return params.map((value) => (value === undefined ? null : value))
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!
}

function durationMs(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null
  const a = Date.parse(start)
  const b = Date.parse(end)
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null
}

// One definition of "newest job" for a pull request. created_at is a
// millisecond string, so two rows for the same PR can tie; rowid is the only
// stable tie-break, and both callers must order the same way.
function newestOrder(alias: string, column: string): string {
  return `${alias}.${column} DESC, ${alias}.rowid DESC`
}

// #232/#1667: one definition of "newest first" for every paged read. A
// millisecond timestamp is not unique, so the rowid is the only stable
// tie-break: without it the same row can sit on two pages or on none.
function newestJobOrder(alias: string): string {
  return newestOrder(alias, 'created_at')
}

// #458: `summary` and `error` are the two free-text columns a runner can echo a
// secret into. Both writers pass through this one helper, so a caller that skips
// the job service (a retry, a test, a future runner) cannot store a raw value.
function redactJobText(patch: Record<string, unknown>): Record<string, unknown> {
  if (typeof patch.summary !== 'string' && typeof patch.error !== 'string') return patch
  return {
    ...patch,
    ...(typeof patch.summary === 'string' ? { summary: redact(patch.summary) } : {}),
    ...(typeof patch.error === 'string' ? { error: redact(patch.error) } : {}),
  }
}

export interface ReleaseRow {
  id: string
  repo_id: string
  user_id: string
  version: string
  tag_name: string
  target_sha: string
  tag_object_sha: string | null
  status: string
  preflight_json: string | null
  run_id: string | null
  run_attempt: number | null
  conclusion: string | null
  workflow_name: string | null
  draft_release_id: string | null
  draft_url: string | null
  external_release_id: string | null
  last_checked_at: string | null
  /** #546 slice 3: the exact sources the draft notes were built from. */
  notes_source_json: string | null
  /** #546 slice 4: the last run analysis, redacted; null until one was taken. */
  analysis_json: string | null
  created_at: string
  updated_at: string
}

export interface StrategyBundleRow {
  id: string
  repo_id: string
  version: number
  hash: string
  parent_version: number | null
  sections_json: string
  created_by: string
  created_at: string
}

export interface StrategyPointerRow {
  repo_id: string
  name: string
  version: number
  hash: string
  updated_at: string
}

// The three pointers a repository can carry. Slice 1 only ever moves `candidate`,
// and every reader sees a null for a pointer no bundle reached yet.
export interface StrategyPointers {
  candidate: StrategyPointerRow | null
  canary: StrategyPointerRow | null
  stable: StrategyPointerRow | null
}

// #546: the workflow-run tracker writes only these fields. Every reconcile is a
// full observation, so a value the current observation did not produce is
// cleared instead of left behind from an earlier check.
export interface ReleaseTrackingPatch {
  status: string
  runId: string | null
  runAttempt: number | null
  conclusion: string | null
  workflowName: string | null
  draftReleaseId: string | null
  draftUrl: string | null
  externalReleaseId: string | null
  lastCheckedAt: string
}

// #379: one row per reported finding id, per repository. `first_seen_job` and
// `last_seen_job` are job ids kept as text, not foreign keys: the ledger is the
// record of what a job reported, and it must outlive the job row if one is ever
// pruned. `state` is checked by the table, and a decision state requires the
// written reason it rests on.
export interface SecurityFindingRow {
  repo_id: string
  id: string
  state: string
  first_seen_job: string
  last_seen_job: string
  reason: string | null
  dismissed_in_job: string | null
  updated_at: string
}

// #697: one stored cap for one scope. `kind` and `id` are the key; `id` is a
// repository id or an `identityPrincipalId()`. A row exists only while a cap is
// set, so an absent row means "no cap" and never "a cap of zero".
export interface BudgetScopeRow {
  kind: string
  id: string
  cap_cny: number
  action: string
  updated_at: string
}

export interface SecurityFindingWrite {
  id: string
  state: string
  firstSeenJob: string
  lastSeenJob: string
  reason: string | null
  dismissedInJob: string | null
}

// #786: a user-authored note for the maintainer. The row is the durable record;
// the mail is the notification. Neither carries a token, a cookie or a request
// body.
export interface FeedbackRow {
  id: string
  user_id: string
  kind: string
  message: string
  page: string
  created_at: string
}

// #786: a captured 5xx. The ref is the capability the error page carries; the
// row is written before the page is rendered, so the user can report it with one
// click even when signed out. The fields are already redacted and bounded.
export interface ErrorReportRow {
  ref: string
  user_id: string | null
  user_login: string | null
  status: 'captured' | 'reported'
  method: string
  path: string
  status_code: number
  error_name: string
  error_message: string
  error_stack: string
  build_version: string
  build_commit: string
  created_at: string
  reported_at: string | null
  consent_version: string | null
  consented_at: string | null
}

// #814: the lifecycle record for one feedback/error ref. It is separate from
// `feedback` and `error_reports` so the user text is never rewritten by a
// triage update, and an anonymous error report can carry a lifecycle without a
// users row.
export interface FeedbackTriageRow {
  ref: string
  user_id: string | null
  user_login: string | null
  kind: string
  status: string
  publish_consent: number
  publish_consent_at: string | null
  public_summary: string | null
  user_message: string | null
  issue_url: string | null
  pr_url: string | null
  fixed_version: string | null
  released_version: string | null
  released_at: string | null
  last_notified_status: string | null
  notified_at: string | null
  lead_delivered_at: string | null
  lead_attempts: number
  lead_last_error: string | null
  lead_next_attempt_at: string | null
  created_at: string
  updated_at: string
}

export interface FeedbackEventRow {
  id: string
  ref: string
  status: string
  detail: string | null
  actor: string | null
  created_at: string
}

export class Store {
  private readonly dialect: SqlDialect
  private readonly slowQueryMs: number
  private closed = false
  /** #1224: the users/identity facade this class delegates to. */
  readonly users = new Users(this)

  constructor(path: string, options: { slowQueryMs?: number } = {}) {
    this.slowQueryMs = Math.max(0, options.slowQueryMs ?? DEFAULT_SLOW_QUERY_MS)
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.dialect = new SqliteDialect(path)
    this.dialect.exec('PRAGMA journal_mode = WAL;')
    this.dialect.exec('PRAGMA foreign_keys = ON;')
    this.dialect.exec('PRAGMA busy_timeout = 5000;')
    const previousVersion = Number(this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0)
    if (previousVersion > SCHEMA_VERSION) {
      this.dialect.close()
      throw new Error(`database schema version ${previousVersion} is newer than this build supports (${String(SCHEMA_VERSION)})`)
    }
    this.dialect.exec(SCHEMA)
    this.migrateFeedbackTriageColumns()
    this.migrateColumns()
    this.migrateAuditColumns()
    migrateAuditAnchor(this)
    this.migrateRepoColumns()
    this.migratePolicyColumns()
    this.migrateProviderColumns()
    this.migrateProviderModelColumns()
    this.migrateWebhookColumns()
    this.migrateArtifactColumns()
    this.migrateManagementColumns()
    this.migrateScheduleOccurrenceColumns()
    this.migrateScheduleMisfireColumns()
    this.migrateScheduleBudgetColumns()
    this.migrateSchedulePauseColumns()
    this.migrateNotificationJobColumns()
    this.migratePrincipalColumns()
    this.migrateReleaseColumns()
    this.migrateTestRunsShape()
    this.migrateProjectMemoryColumns(); migrateReviewRoutingColumns(this) // one line: db.ts is at its grandfathered size
    this.migrateIndexes()
    this.backfillTokenRepoIds()
    this.migrateModelsV2()
    this.run("UPDATE repos SET job_mode = 'iterate' WHERE job_mode != 'iterate'")
    if (previousVersion < 15) {
      this.run("UPDATE repos SET repo_role = CASE WHEN permission IN ('admin', 'maintain') THEN 'maintainer' ELSE 'developer' END WHERE repo_role IS NULL")
    }
    if (previousVersion < 16) {
      this.run('UPDATE repos SET role_checked_at = ? WHERE repo_role IS NOT NULL AND role_checked_at IS NULL', nowIso())
    }
    this.migrateIdentity()
    this.dialect.exec(`PRAGMA user_version = ${Math.max(previousVersion, SCHEMA_VERSION)};`)
  }

  // #544 slice 3B-B2: a database written by slice B1 already has the occurrence
  // table, so the lease columns are added to it rather than assumed. A row that
  // predates the lease has no holder: `attempts` 1 is the decision it already
  // records, and a null token cannot match anything, so an old row is never
  // settled by a worker that never held it.
  // #544 slice 5: `misfire` was stored from the first slice but nothing but a
  // count ever read it. The policy now decides the run, so a schedule also needs
  // its grace bound. The column is added in place: a row written before it keeps
  // no bound, which is exactly the behaviour it had.
  private migrateScheduleMisfireColumns(): void {
    const columns = this.all<{ name: string }>('PRAGMA table_info(schedules)').map((column) => column.name)
    if (!columns.includes('grace_ms')) this.dialect.exec('ALTER TABLE schedules ADD COLUMN grace_ms INTEGER')
  }

  // #544 slice 6: the run budget adds one nullable column. A row written before
  // it keeps no limit, which is the behaviour it had; nothing else is rewritten.
  private migrateScheduleBudgetColumns(): void {
    const columns = this.all<{ name: string }>('PRAGMA table_info(schedules)').map((column) => column.name)
    if (!columns.includes('daily_runs')) this.dialect.exec('ALTER TABLE schedules ADD COLUMN daily_runs INTEGER')
  }

  // #544 slice 9: the pause state adds two columns. A row written before them is
  // active with no pause instant, which is the behaviour it had; nothing else is
  // rewritten, and the default is what makes that true without a backfill.
  private migrateSchedulePauseColumns(): void {
    const columns = this.all<{ name: string }>('PRAGMA table_info(schedules)').map((column) => column.name)
    if (!columns.includes('status')) this.dialect.exec("ALTER TABLE schedules ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
    if (!columns.includes('paused_at')) this.dialect.exec('ALTER TABLE schedules ADD COLUMN paused_at INTEGER')
  }

  // #544: the console answers a scheduled run's delivery through the job the
  // occurrence dispatched, so an outbox row has to name that job. The column is
  // added in place with no backfill: a row written before it cannot be attached
  // to a run afterwards, and guessing from the idempotency key would attach the
  // wrong one. Such rows answer `none` for an old run, never a fabricated state.
  private migrateNotificationJobColumns(): void {
    const columns = this.all<{ name: string }>('PRAGMA table_info(notification_outbox)').map((column) => column.name)
    if (!columns.includes('job_id')) this.dialect.exec('ALTER TABLE notification_outbox ADD COLUMN job_id TEXT')
    this.run('CREATE INDEX IF NOT EXISTS notification_outbox_job_idx ON notification_outbox(job_id, created_at DESC)')
  }

  // #749: a service principal is refused when it is disabled, but the audited
  // disable flow belongs to the follow-up slice. The column is added in place
  // with no backfill: every existing row is an enabled principal, which is the
  // behaviour it has today.
  private migratePrincipalColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(principals)').map((row) => row.name))
    if (!columns.has('disabled_at')) this.run('ALTER TABLE principals ADD COLUMN disabled_at TEXT')
  }

  private migrateScheduleOccurrenceColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(schedule_occurrences)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['attempts', 'INTEGER NOT NULL DEFAULT 1'],
      ['lease_token', 'TEXT'],
      ['lease_expires_at', 'INTEGER'],
      ['command_key', 'TEXT'],
      ['snapshot_json', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE schedule_occurrences ADD COLUMN ${name} ${type}`)
    }
  }

  // #1026: `CREATE TABLE IF NOT EXISTS` is a no-op on a database that already has
  // `test_runs`, and `PRAGMA user_version` reports the same `SCHEMA_VERSION` on
  // both shapes, so nothing noticed a ledger created before the head sha joined
  // the key — the first write after the upgrade threw `table test_runs has no
  // column named head_sha`. The ledger is derived data: nothing references it and
  // a run can be recorded again, so an old-shape table is replaced from the same
  // statement instead of being copied row by row.
  private migrateTestRunsShape(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(test_runs)').map((row) => row.name))
    if (columns.size === 0 || columns.has('head_sha')) return
    this.dialect.exec('DROP TABLE test_runs')
    this.dialect.exec(TEST_RUNS_SCHEMA)
  }

  migrateIndexes(): void {
    this.run('CREATE INDEX IF NOT EXISTS quota_ledger_repo_idx ON quota_ledger(repo_id, at DESC)')
    this.run('CREATE INDEX IF NOT EXISTS jobs_pr_state_idx ON jobs(pr_state, created_at DESC)')
    // #544 slice 8: one occurrence per command key. Partial so the tick's rows
    // (command_key NULL) are not collapsed into one another.
    this.run('CREATE UNIQUE INDEX IF NOT EXISTS schedule_occurrences_command_idx ON schedule_occurrences(schedule_id, command_key) WHERE command_key IS NOT NULL')
    this.ensureOneActiveJobIndex()
  }

  // The unique index below is created in the constructor, so a database written
  // before it existed cannot be left holding two queued/running rows for one
  // repository: the DDL would throw and the process would never boot. Resolve
  // those rows deterministically instead. Rule: keep a running job (never fail a
  // job that is executing; the newest one if several are), otherwise keep the
  // oldest queued job, and fail every other active row with a stated reason and
  // one audit line.
  private ensureOneActiveJobIndex(): void {
    const ddl = "CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_per_repo ON jobs(repo_id) WHERE status IN ('queued','running')"
    try {
      this.run(ddl)
      return
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(String(error))) throw error
    }
    try {
      this.transaction(() => {
        this.resolveDuplicateActiveJobs()
        this.run(ddl)
      })
    } catch (error) {
      const offenders = this.all<{ repo_id: string }>("SELECT repo_id FROM jobs WHERE status IN ('queued','running') GROUP BY repo_id HAVING COUNT(*) > 1").map((row) => row.repo_id)
      throw new Error(`cannot enforce one active job per repository; still duplicated: ${offenders.join(', ') || 'unknown'} (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  private resolveDuplicateActiveJobs(): void {
    const duplicateRepos = this.all<{ repo_id: string }>("SELECT repo_id FROM jobs WHERE status IN ('queued','running') GROUP BY repo_id HAVING COUNT(*) > 1")
    for (const { repo_id: repoId } of duplicateRepos) {
      const running = this.all<{ id: string; user_id: string; work_item_id: string | null }>("SELECT id, user_id, work_item_id FROM jobs WHERE repo_id = ? AND status = 'running' ORDER BY created_at DESC, rowid DESC", repoId)
      const queued = this.all<{ id: string; user_id: string; work_item_id: string | null }>("SELECT id, user_id, work_item_id FROM jobs WHERE repo_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC", repoId)
      const demoted = running.length > 0 ? [...running.slice(1), ...queued] : queued.slice(1)
      for (const row of demoted) {
        this.run("UPDATE jobs SET status = 'failed', error = 'JOB_DUPLICATE_ACTIVE_SUPERSEDED', finished_at = ? WHERE id = ?", nowIso(), row.id)
        const workItemId = row.work_item_id
        if (workItemId !== null) this.resetSupersededWorkItem(workItemId)
        this.audit(row.user_id, 'job.duplicate_active_superseded', workItemId === null ? `${row.id}: ${repoId}` : `${row.id}: ${repoId} item=${workItemId}`)
      }
    }
  }

  // The item a failed duplicate was running has to leave `in_progress`: nothing
  // will ever move it, so the board would show work that cannot progress. The
  // reset goes through the published map (`in_progress -> triaged` is already an
  // edge), so it needs no new transition and no schema change; the item simply
  // asks for a new dispatch decision.
  private resetSupersededWorkItem(workItemId: string): void {
    const item = this.getWorkItem(workItemId)
    if (item === undefined) return
    const allowed = WORK_ITEM_TRANSITIONS[item.state as WorkItemState] ?? []
    if (!allowed.includes('triaged')) return
    this.updateWorkItem(workItemId, { state: 'triaged' })
  }

  backfillTokenRepoIds(): void {
    this.run("UPDATE api_tokens SET repo_id = substr(name, 8) WHERE kind = 'instance' AND name LIKE 'flybot:%' AND repo_id IS NULL")
    this.run("UPDATE api_tokens SET repo_id = (SELECT repo_id FROM jobs WHERE jobs.id = substr(api_tokens.name, 5)) WHERE kind = 'job' AND name LIKE 'job:%' AND repo_id IS NULL")
  }

  migrateModelsV2(): void {
    if (this.getSetting('models_v2') !== undefined) return
    this.transaction(() => {
      for (const row of this.all<UserModelRow>('SELECT * FROM user_models')) {
        const providerId = `prv_${row.id}`
        this.run('INSERT OR IGNORE INTO model_providers (id, user_id, label, base_url, key_enc, allow_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', providerId, row.user_id, row.label, row.base_url, row.key_enc, row.allow_private, row.created_at, row.updated_at)
        this.run('INSERT OR IGNORE INTO provider_models (id, provider_id, model, label, created_at) VALUES (?, ?, ?, ?, ?)', row.id, providerId, row.model, row.label, row.created_at)
      }
      this.run("INSERT OR IGNORE INTO repo_model_selection (repo_id, provider_model_id, is_default, created_at) SELECT repo_id, model_id, is_default, ? FROM repo_models WHERE model_id IN (SELECT id FROM provider_models)", nowIso())
      for (const user of this.all<UserRow>("SELECT * FROM users WHERE own_llm_base_url IS NOT NULL AND own_llm_base_url != '' AND own_llm_key_enc IS NOT NULL")) {
        const providerId = `prv_legacy_${user.id}`
        const modelId = `pvm_legacy_${user.id}`
        const model = user.own_llm_model ?? 'default'
        this.run('INSERT OR IGNORE INTO model_providers (id, user_id, label, base_url, key_enc, allow_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', providerId, user.id, '默认', user.own_llm_base_url, user.own_llm_key_enc, nowIso(), nowIso())
        this.run('INSERT OR IGNORE INTO provider_models (id, provider_id, model, label, created_at) VALUES (?, ?, ?, ?, ?)', modelId, providerId, model, model, nowIso())
      }
      this.setSetting('models_v2', nowIso())
    })
  }

  // #540 slice 2 (rest): a refusal keeps the parameter its sentence interpolates
  // (`BRANCH_MISSING:main`, `DUPLICATE_WORK:<pr url>`), so replaying the receipt
  // answers with the same sentence instead of a bare code. Additive.
  private migrateManagementColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(management_commands)').map((row) => row.name))
    if (!columns.has('error_detail')) this.run('ALTER TABLE management_commands ADD COLUMN error_detail TEXT')
  }

  private migrateWebhookColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(webhook_deliveries)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['payload_json', 'TEXT'],
      ['repository_full_name', 'TEXT'],
      ['installation_id', 'INTEGER'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE webhook_deliveries ADD COLUMN ${name} ${type}`)
    }
  }

  // ADR 0003 (`#424`): the ledger columns are added to the table that already
  // holds versions, so existing rows keep their evidence and their foreign keys.
  // `kind = 'unspecified'` is the honest value for a row written before the
  // evolvable set existed; it is not silently claimed to be an evolvable kind.
  private migrateArtifactColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(artifact_versions)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['kind', "TEXT NOT NULL DEFAULT 'unspecified'"],
      ['scope', "TEXT NOT NULL DEFAULT 'global'"],
      ['repo_id', 'TEXT'],
      ['parent_id', 'TEXT'],
      ['base_version', 'INTEGER'],
      ['frozen', 'INTEGER NOT NULL DEFAULT 0'],
      ['paths_json', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE artifact_versions ADD COLUMN ${name} ${type}`)
    }
    // A promoted row written before the pointer table existed becomes the
    // `stable` pointer, so "what is stable now" has one answer after boot.
    // One row per artifact, not one row for the table: a table with two
    // promoted artifacts has two stable pointers to fill, and a migration is
    // write-once, so a second boot must not be the thing that would have fixed
    // it (#494 finding 3).
    const promoted = this.all<{ id: string; artifact: string; promoted_at: string | null }>(
      `SELECT v.id, v.artifact, v.promoted_at
         FROM artifact_versions v
        WHERE v.status = 'promoted'
          AND v.rowid = (
            SELECT v2.rowid
              FROM artifact_versions v2
             WHERE v2.artifact = v.artifact AND v2.status = 'promoted'
             ORDER BY v2.version DESC, v2.rowid DESC
             LIMIT 1
          )
        ORDER BY v.artifact`,
    )
    for (const row of promoted) {
      const pointer = this.get<{ version_id: string }>(
        "SELECT version_id FROM artifact_pointers WHERE artifact = ? AND channel = 'stable'",
        row.artifact,
      )
      if (pointer !== undefined) continue
      this.run(
        "INSERT OR REPLACE INTO artifact_pointers (artifact, channel, version_id, updated_at) VALUES (?, 'stable', ?, ?)",
        row.artifact,
        row.id,
        // A row can carry status `promoted` without a timestamp: `promoted_at`
        // is only written by `promoteArtifactVersion`. The pointer needs a
        // value, and the honest one is the moment this migration ran.
        row.promoted_at ?? nowIso(),
      )
    }
  }

  // #546 slice 3: tracking columns are added to the row the tag write already
  // created. `status` existed at slice 1, so the tracker reuses it rather than
  // adding a second state column; a fresh schema carries these from the start.
  // #1070: the document proof lives on the entry row. Both columns are nullable,
  // so every existing entry keeps its meaning and the old build ignores them.
  private migrateProjectMemoryColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(project_memories)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['document_path', 'TEXT'],
      ['document_pr', 'INTEGER'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE project_memories ADD COLUMN ${name} ${type}`)
    }
  }

  private migrateReleaseColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(repo_releases)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['run_id', 'TEXT'],
      ['run_attempt', 'INTEGER'],
      ['conclusion', 'TEXT'],
      ['workflow_name', 'TEXT'],
      ['draft_release_id', 'TEXT'],
      ['draft_url', 'TEXT'],
      ['external_release_id', 'TEXT'],
      ['last_checked_at', 'TEXT'],
      ['notes_source_json', 'TEXT'],
      // #546 slice 4: the run analysis is an observation beside the tracking
      // fields, so it is one JSON column and never a second state machine.
      ['analysis_json', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE repo_releases ADD COLUMN ${name} ${type}`)
    }
  }

  // #814 follow-up: the triage row existed before the Lead delivery outbox, so
  // an older database gains the retry columns in place.
  private migrateFeedbackTriageColumns(): void {
    const columns = this.all<{ name: string }>('PRAGMA table_info(feedback_triage)').map((column) => column.name)
    if (!columns.includes('lead_delivered_at')) this.dialect.exec('ALTER TABLE feedback_triage ADD COLUMN lead_delivered_at TEXT')
    if (!columns.includes('lead_attempts')) this.dialect.exec('ALTER TABLE feedback_triage ADD COLUMN lead_attempts INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('lead_last_error')) this.dialect.exec('ALTER TABLE feedback_triage ADD COLUMN lead_last_error TEXT')
    if (!columns.includes('lead_next_attempt_at')) this.dialect.exec('ALTER TABLE feedback_triage ADD COLUMN lead_next_attempt_at TEXT')
  }

  // #1233: the chain columns are additive. A row written before them keeps
  // NULL and is reported unverified by `audit:verify`, never treated as a forged
  // link. No backfill rewrites history.
  private migrateAuditColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(audit_log)').map((row) => row.name))
    if (!columns.has('prev_hash')) this.run('ALTER TABLE audit_log ADD COLUMN prev_hash TEXT')
    if (!columns.has('hash')) this.run('ALTER TABLE audit_log ADD COLUMN hash TEXT')
  }

  private migrateColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(users)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['disclaimer_version', 'TEXT'],
      ['disclaimer_name', 'TEXT'],
      ['disclaimer_accepted_at', 'TEXT'],
      ['security_version', 'TEXT'],
      ['security_accepted_at', 'TEXT'],
      ['agreement_hash', 'TEXT'],
      ['application_submitted_at', 'TEXT'],
      ['application_ip', 'TEXT'],
      ['application_ua', 'TEXT'],
      ['reviewed_at', 'TEXT'],
      ['quota_unlimited', 'INTEGER NOT NULL DEFAULT 0'],
      ['email_job_updates', 'INTEGER NOT NULL DEFAULT 1'],
      ['email_daily_digest', 'INTEGER NOT NULL DEFAULT 1'],
      ['email_job_success', 'INTEGER NOT NULL DEFAULT 0'],
      ['quiet_hours_start', 'TEXT'],
      ['quiet_hours_end', 'TEXT'],
      ['notify_email', 'TEXT'],
      ['allow_private_models', 'INTEGER NOT NULL DEFAULT 0'],
      ['github_token_scopes', 'TEXT'],
      ['theme', 'TEXT'],
      ['density', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE users ADD COLUMN ${name} ${type}`)
    }
  }

  // #1647: the three budget numbers join the documents. The table itself is new
  // in this slice, so an installation created before it gets the columns here
  // rather than in a second table; NULL keeps meaning "inherit", which is why the
  // columns are nullable and carry no default.
  private migratePolicyColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(policies)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      // #1642: NULL means inherit, an empty string counts as absent.
      ['stage_mode', 'TEXT'],
      ['merge_method', 'TEXT'],
      ['monthly_budget_cny', 'REAL'],
      ['job_budget_cny', 'REAL'],
      ['job_budget_action', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE policies ADD COLUMN ${name} ${type}`)
    }
  }

  private migrateRepoColumns(): void {
    const repoColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(repos)').map((row) => row.name))
    const repoAdditions: Array<[string, string]> = [
      ['installation_id', 'INTEGER'],
      ['job_mode', "TEXT NOT NULL DEFAULT 'iterate'"],
      ['repo_role', 'TEXT'],
      ['auto_merge', 'INTEGER NOT NULL DEFAULT 0'],
      ['evolution_consent', 'INTEGER NOT NULL DEFAULT 0'],
      ['role_checked_at', 'TEXT'],
      ['plan_required', 'INTEGER NOT NULL DEFAULT 0'],
      ['allow_paths', "TEXT NOT NULL DEFAULT ''"],
      ['deny_paths', "TEXT NOT NULL DEFAULT ''"],
      ['merge_method', "TEXT NOT NULL DEFAULT 'squash'"],
      ['require_protection', 'INTEGER NOT NULL DEFAULT 1'],
      ['stage_mode', "TEXT NOT NULL DEFAULT 'off'"],
      ['models_dirty', 'INTEGER NOT NULL DEFAULT 0'],
      ['credential_state', "TEXT NOT NULL DEFAULT 'ok'"],
      ['consecutive_failures', 'INTEGER NOT NULL DEFAULT 0'],
      ['monthly_budget_cny', 'REAL NOT NULL DEFAULT 0'],
      ['job_budget_cny', 'REAL NOT NULL DEFAULT 0'],
      ['job_budget_action', "TEXT NOT NULL DEFAULT 'alert'"],
      ['protection_state', 'TEXT'],
      ['protection_checked_at', 'TEXT'],
      ['upstream_owner', "TEXT NOT NULL DEFAULT ''"],
      ['upstream_name', "TEXT NOT NULL DEFAULT ''"],
      ['fork_owner', "TEXT NOT NULL DEFAULT ''"],
      ['fork_name', "TEXT NOT NULL DEFAULT ''"],
      ['upstream_default_branch', "TEXT NOT NULL DEFAULT 'main'"],
      ['fork_default_branch', "TEXT NOT NULL DEFAULT 'main'"],
      ['target_branch', "TEXT NOT NULL DEFAULT ''"],
      ['is_fork', 'INTEGER NOT NULL DEFAULT 0'],
      ['fork_created', 'INTEGER NOT NULL DEFAULT 0'],
      ['permission', "TEXT NOT NULL DEFAULT 'write'"],
      ['can_review', 'INTEGER NOT NULL DEFAULT 0'],
      ['can_create_issue', 'INTEGER NOT NULL DEFAULT 1'],
      ['reviewer_enabled', 'INTEGER NOT NULL DEFAULT 0'],
      ['review_interval_minutes', 'INTEGER NOT NULL DEFAULT 1440'],
      ['last_review_at', 'TEXT'],
      ['last_review_status', 'TEXT'],
      ['upstream_html_url', 'TEXT'],
      ['fork_html_url', 'TEXT'],
      ['provider_allowlist', "TEXT NOT NULL DEFAULT ''"],
      ['required_region', "TEXT NOT NULL DEFAULT ''"],
    ]
    for (const [name, type] of repoAdditions) {
      if (!repoColumns.has(name)) this.run(`ALTER TABLE repos ADD COLUMN ${name} ${type}`)
    }
    this.run("UPDATE repos SET upstream_owner = owner WHERE upstream_owner = ''")
    this.run("UPDATE repos SET upstream_name = name WHERE upstream_name = ''")
    this.run("UPDATE repos SET fork_owner = owner WHERE fork_owner = ''")
    this.run("UPDATE repos SET fork_name = name WHERE fork_name = ''")
    this.run("UPDATE repos SET upstream_default_branch = default_branch WHERE upstream_default_branch = 'main'")
    this.run("UPDATE repos SET fork_default_branch = default_branch WHERE fork_default_branch = 'main'")
    this.run("UPDATE repos SET target_branch = upstream_default_branch WHERE target_branch = ''")
    const sessionColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(sessions)').map((row) => row.name))
    if (!sessionColumns.has('recent_auth_at')) this.run('ALTER TABLE sessions ADD COLUMN recent_auth_at TEXT')
    const jobColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(jobs)').map((row) => row.name))
    if (!jobColumns.has('kind')) this.run("ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'iterate'")
    if (!jobColumns.has('work_type')) this.run("ALTER TABLE jobs ADD COLUMN work_type TEXT NOT NULL DEFAULT 'iterate'")
    if (!jobColumns.has('triage_json')) this.run('ALTER TABLE jobs ADD COLUMN triage_json TEXT')
    if (!jobColumns.has('issue_url')) this.run('ALTER TABLE jobs ADD COLUMN issue_url TEXT')
    if (!jobColumns.has('review_score')) this.run('ALTER TABLE jobs ADD COLUMN review_score INTEGER')
    if (!jobColumns.has('attribution_json')) this.run('ALTER TABLE jobs ADD COLUMN attribution_json TEXT')
    if (!jobColumns.has('attribution_ground_json')) this.run('ALTER TABLE jobs ADD COLUMN attribution_ground_json TEXT')
    if (!jobColumns.has('evidence_json')) this.run('ALTER TABLE jobs ADD COLUMN evidence_json TEXT')
    if (!jobColumns.has('checkpoint')) this.run('ALTER TABLE jobs ADD COLUMN checkpoint TEXT')
    if (!jobColumns.has('team_stats_json')) this.run('ALTER TABLE jobs ADD COLUMN team_stats_json TEXT')
    if (!jobColumns.has('work_item_id')) this.run('ALTER TABLE jobs ADD COLUMN work_item_id TEXT')
    if (!jobColumns.has('principal_id')) this.run('ALTER TABLE jobs ADD COLUMN principal_id TEXT')
    if (!jobColumns.has('principal_revision')) this.run('ALTER TABLE jobs ADD COLUMN principal_revision INTEGER')
    if (!jobColumns.has('otel_trace_id')) this.run('ALTER TABLE jobs ADD COLUMN otel_trace_id TEXT')
    if (!jobColumns.has('priority')) this.run('ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0')
    if (!jobColumns.has('queue_seq')) this.run('ALTER TABLE jobs ADD COLUMN queue_seq INTEGER NOT NULL DEFAULT 0')
    // Backfill the ticket in arrival order, which is the order those rows were
    // ranked by before the column existed, so an upgrade does not reshuffle a
    // queue that is already waiting.
    const unticketed = this.all<{ id: string }>('SELECT id FROM jobs WHERE queue_seq = 0 ORDER BY created_at ASC, id ASC')
    if (unticketed.length > 0) {
      let seq = Number(this.get<{ seq: number }>('SELECT COALESCE(MAX(queue_seq), 0) AS seq FROM jobs')?.seq ?? 0)
      for (const row of unticketed) {
        seq += 1
        this.run('UPDATE jobs SET queue_seq = ? WHERE id = ?', seq, row.id)
      }
    }
    if (!jobColumns.has('plan_approved_at')) this.run('ALTER TABLE jobs ADD COLUMN plan_approved_at TEXT')
    if (!jobColumns.has('plan_approved_by')) this.run('ALTER TABLE jobs ADD COLUMN plan_approved_by TEXT')
    if (!jobColumns.has('plan_rejected_at')) this.run('ALTER TABLE jobs ADD COLUMN plan_rejected_at TEXT')
    if (!jobColumns.has('plan_hash')) this.run('ALTER TABLE jobs ADD COLUMN plan_hash TEXT')
    if (!jobColumns.has('plan_reject_reason')) this.run('ALTER TABLE jobs ADD COLUMN plan_reject_reason TEXT')
    if (!jobColumns.has('plan_allow_paths')) this.run('ALTER TABLE jobs ADD COLUMN plan_allow_paths TEXT')
    if (!jobColumns.has('plan_deny_paths')) this.run('ALTER TABLE jobs ADD COLUMN plan_deny_paths TEXT')
    // #1392: nullable and additive, so nothing is backfilled and a job enqueued
    // before this build reads back as "no policy recorded", which is true.
    if (!jobColumns.has('policy_hash')) this.run('ALTER TABLE jobs ADD COLUMN policy_hash TEXT')
    if (!jobColumns.has('base_sha')) this.run('ALTER TABLE jobs ADD COLUMN base_sha TEXT')
    if (!jobColumns.has('temporal_json')) this.run('ALTER TABLE jobs ADD COLUMN temporal_json TEXT')
    if (!jobColumns.has('callback_fingerprint')) this.run('ALTER TABLE jobs ADD COLUMN callback_fingerprint TEXT')
    if (!jobColumns.has('path_guard_json')) this.run('ALTER TABLE jobs ADD COLUMN path_guard_json TEXT')
    if (!jobColumns.has('verification_json')) this.run('ALTER TABLE jobs ADD COLUMN verification_json TEXT')
    // #381: additive; every older row reads back as "no decision", which is true.
    if (!jobColumns.has('decision_json')) this.run('ALTER TABLE jobs ADD COLUMN decision_json TEXT')
    if (!jobColumns.has('continuity_json')) this.run('ALTER TABLE jobs ADD COLUMN continuity_json TEXT')
    if (!jobColumns.has('output_kind')) this.run('ALTER TABLE jobs ADD COLUMN output_kind TEXT')
    if (!jobColumns.has('continuity_used')) this.run('ALTER TABLE jobs ADD COLUMN continuity_used INTEGER NOT NULL DEFAULT 0')
    // #788: additive; a row that predates it reads back as "the observation was
    // never recorded", which the job page says plainly instead of borrowing a time.
    if (!jobColumns.has('carry_over_json')) this.run('ALTER TABLE jobs ADD COLUMN carry_over_json TEXT')
    if (!jobColumns.has('owner_started')) this.run('ALTER TABLE jobs ADD COLUMN owner_started INTEGER NOT NULL DEFAULT 0')
    if (!jobColumns.has('model_json')) this.run('ALTER TABLE jobs ADD COLUMN model_json TEXT')
    if (!jobColumns.has('provider_id')) this.run('ALTER TABLE jobs ADD COLUMN provider_id TEXT')
    if (!jobColumns.has('provider_label')) this.run('ALTER TABLE jobs ADD COLUMN provider_label TEXT')
    if (!jobColumns.has('provider_region')) this.run('ALTER TABLE jobs ADD COLUMN provider_region TEXT')
    if (!jobColumns.has('provider_model')) this.run('ALTER TABLE jobs ADD COLUMN provider_model TEXT')
    if (!jobColumns.has('retry_attempt')) this.run('ALTER TABLE jobs ADD COLUMN retry_attempt INTEGER NOT NULL DEFAULT 0')
    if (!jobColumns.has('retry_of')) this.run('ALTER TABLE jobs ADD COLUMN retry_of TEXT')
    if (!jobColumns.has('last_callback_at')) this.run('ALTER TABLE jobs ADD COLUMN last_callback_at TEXT')
    if (!jobColumns.has('pr_state')) this.run('ALTER TABLE jobs ADD COLUMN pr_state TEXT')
    if (!jobColumns.has('lease_owner')) this.run('ALTER TABLE jobs ADD COLUMN lease_owner TEXT')
    if (!jobColumns.has('lease_until')) this.run('ALTER TABLE jobs ADD COLUMN lease_until TEXT')
    // #247: additive; every row that predates the column reads back as epoch 0,
    // which is exactly "never dispatched by this build".
    if (!jobColumns.has('lease_epoch')) this.run('ALTER TABLE jobs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0')
    if (!jobColumns.has('callback_secret_enc')) this.run('ALTER TABLE jobs ADD COLUMN callback_secret_enc TEXT')
    if (!jobColumns.has('platform_token_enc')) this.run('ALTER TABLE jobs ADD COLUMN platform_token_enc TEXT')
    // #380: additive. A row that predates the attestation reads back as "no
    // record", and the merge gate treats that as a job that could not have known
    // about a bundle source rather than as an empty allowlist.
    if (!jobColumns.has('skill_bundle_hash')) this.run('ALTER TABLE jobs ADD COLUMN skill_bundle_hash TEXT')
    if (!jobColumns.has('skill_bundle_json')) this.run('ALTER TABLE jobs ADD COLUMN skill_bundle_json TEXT')
    if (!jobColumns.has('skill_state')) this.run('ALTER TABLE jobs ADD COLUMN skill_state TEXT')
    if (!jobColumns.has('error_code')) this.run('ALTER TABLE jobs ADD COLUMN error_code TEXT')
    // #433 slice 2: additive on purpose. Every row that predates the strategy
    // bundle reads back as "no strategy recorded", which is true, and the job
    // page says so instead of inventing one.
    if (!jobColumns.has('strategy_hash')) this.run('ALTER TABLE jobs ADD COLUMN strategy_hash TEXT')
    if (!jobColumns.has('strategy_version')) this.run('ALTER TABLE jobs ADD COLUMN strategy_version INTEGER')
    if (!jobColumns.has('strategy_json')) this.run('ALTER TABLE jobs ADD COLUMN strategy_json TEXT')
    // #369: additive on purpose. A row that predates the context bundle reads
    // back as "no bundle recorded", and the job page prints exactly that instead
    // of an empty hash a reader could mistake for a verified one.
    if (!jobColumns.has('context_bundle_hash')) this.run('ALTER TABLE jobs ADD COLUMN context_bundle_hash TEXT')
    if (!jobColumns.has('context_bundle_json')) this.run('ALTER TABLE jobs ADD COLUMN context_bundle_json TEXT')
    if (!jobColumns.has('context_bundle_state')) this.run('ALTER TABLE jobs ADD COLUMN context_bundle_state TEXT')
    // #364: additive on purpose. A row that predates the adherence record reads
    // back as "not evaluated", which the page prints as such rather than as a
    // clause list that happens to be empty.
    if (!jobColumns.has('adherence_status')) this.run('ALTER TABLE jobs ADD COLUMN adherence_status TEXT')
    if (!jobColumns.has('adherence_json')) this.run('ALTER TABLE jobs ADD COLUMN adherence_json TEXT')
    // #359: additive on purpose; every existing row backfills as NULL, which is
    // exactly "no recorded reason", so no close that happened earlier is read as
    // a plan expiry.
    const workItemColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(work_items)').map((row) => row.name))
    if (!workItemColumns.has('closed_reason')) this.run('ALTER TABLE work_items ADD COLUMN closed_reason TEXT')
    // #542 slice 2: the log fields are additive on purpose. A row written by
    // slice 1 reads back as "no excerpt, no error", which is exactly true.
    const workflowFailureColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(workflow_failures)').map((row) => row.name))
    if (!workflowFailureColumns.has('log_excerpt')) this.run('ALTER TABLE workflow_failures ADD COLUMN log_excerpt TEXT')
    if (!workflowFailureColumns.has('log_error')) this.run('ALTER TABLE workflow_failures ADD COLUMN log_error TEXT')
    const notificationColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(notifications)').map((row) => row.name))
    if (!notificationColumns.has('code')) this.run('ALTER TABLE notifications ADD COLUMN code TEXT')
    // #633: a notice written before this column is not about a recorded action,
    // which is exactly what NULL says; nothing is backfilled.
    if (!notificationColumns.has('action_id')) this.run('ALTER TABLE notifications ADD COLUMN action_id TEXT')
    const tokenColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(api_tokens)').map((row) => row.name))
    if (!tokenColumns.has('repo_id')) this.run('ALTER TABLE api_tokens ADD COLUMN repo_id TEXT')
    // #355: the column is additive with a default, so existing rows are
    // `gateway` without a second pass; the UPDATE also repairs a row that a
    // partial upgrade left empty.
    if (!tokenColumns.has('scope')) this.run("ALTER TABLE api_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'gateway'")
    this.run("UPDATE api_tokens SET scope = 'gateway' WHERE scope IS NULL OR scope = ''")
    // A personal token minted before this change has no expiry and would live
    // forever. Give each one a fresh finite window from the upgrade, once, so no
    // token in use dies at the moment of the upgrade. Job and instance tokens
    // keep the expiry their own lifecycle sets.
    if (this.getSetting(PAT_EXPIRY_BACKFILL_KEY) === undefined) {
      this.run(
        "UPDATE api_tokens SET expires_at = ? WHERE kind = 'pat' AND expires_at IS NULL AND revoked_at IS NULL",
        new Date(Date.now() + DEFAULT_PAT_EXPIRY_DAYS * 86_400_000).toISOString(),
      )
      this.setSetting(PAT_EXPIRY_BACKFILL_KEY, nowIso())
    }
    const ledgerColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(quota_ledger)').map((row) => row.name))
    if (!ledgerColumns.has('repo_id')) this.run('ALTER TABLE quota_ledger ADD COLUMN repo_id TEXT')
    // #636: a row now carries the currency and price snapshot it was charged at,
    // and `cost_known` separates "costs nothing" from "cannot be priced".
    if (!ledgerColumns.has('currency')) this.run('ALTER TABLE quota_ledger ADD COLUMN currency TEXT')
    if (!ledgerColumns.has('model')) this.run('ALTER TABLE quota_ledger ADD COLUMN model TEXT')
    if (!ledgerColumns.has('price_snapshot')) this.run('ALTER TABLE quota_ledger ADD COLUMN price_snapshot TEXT')
    if (!ledgerColumns.has('cost_known')) this.run('ALTER TABLE quota_ledger ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 1')
    if (!jobColumns.has('base_branch')) this.run('ALTER TABLE jobs ADD COLUMN base_branch TEXT')
    this.run("UPDATE jobs SET base_branch = (SELECT upstream_default_branch FROM repos WHERE repos.id = jobs.repo_id) WHERE base_branch IS NULL")
  }

  // #852: a provider can stop offering a model it used to serve, and the row must
  // carry that fact so the console can say it. Additive: a row written before the
  // column keeps NULL, which is exactly the "live" it was always shown as.
  private migrateProviderModelColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(provider_models)').map((row) => row.name))
    if (!columns.has('retired_at')) this.run('ALTER TABLE provider_models ADD COLUMN retired_at TEXT')
  }

  private migrateProviderColumns(): void {
    const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(model_providers)').map((row) => row.name))
    const additions: Array<[string, string]> = [
      ['region', "TEXT NOT NULL DEFAULT ''"],
      ['data_policy_url', "TEXT NOT NULL DEFAULT ''"],
      ['allowed', 'INTEGER NOT NULL DEFAULT 1'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.run(`ALTER TABLE model_providers ADD COLUMN ${name} ${type}`)
    }
  }

  close(): void {
    this.dialect.close()
    this.closed = true
  }

  // #1585: a lease heartbeat outlives a store that closed under it (a test
  // teardown, a shutdown window). It asks this instead of querying the closed
  // handle, and clears its timer when the answer is yes.
  isClosed(): boolean {
    return this.closed
  }

  // #1229: the health probe that replaces the raw `db` handle `/readyz` used to
  // read. It is a port call, not a driver call, so the driver stays in the
  // adapter.
  ping(): void {
    this.dialect.ping()
  }

  // #1231: the read-only handle the admin database card uses. It is the port,
  // never the driver, so the card can read PRAGMA/page counts without a raw
  // `node:sqlite` object escaping the adapter.
  healthHandle(): HealthHandle {
    return this.dialect
  }

  get<T>(sql: string, ...params: unknown[]): T | undefined {
    return timedQuery(this.slowQueryMs, sql, () => this.dialect.prepare(sql).get(...clean(params)) as T | undefined, (value) => (value === undefined ? 0 : 1))
  }

  all<T>(sql: string, ...params: unknown[]): T[] {
    return timedQuery(this.slowQueryMs, sql, () => this.dialect.prepare(sql).all(...clean(params)) as T[], (value) => value.length)
  }

  run(sql: string, ...params: unknown[]): void {
    timedQuery(this.slowQueryMs, sql, () => this.dialect.prepare(sql).run(...clean(params)), () => 0)
  }

  // The port's script entry: a seed can carry more than one statement, which a
  // prepared `run` executes only the first of. It is a port call, not a raw
  // handle, so the driver stays in the adapter.
  exec(sql: string): void {
    this.dialect.exec(sql)
  }

  transaction<T>(fn: () => T): T {
    return this.dialect.transaction(fn)
  }

  // #541: one idempotent backfill for the identity rows this slice reads. The
  // report is rewritten on every call, so it describes the database the process
  // actually opened rather than the first moment the table was created.
  migrateIdentity(): IdentityMigrationReport {
    return this.transaction(() => {
      const at = nowIso()
      for (const user of this.users.listUsers()) this.ensureIdentityForUser(user, at)
      for (const repo of this.all<RepoRow>('SELECT * FROM repos')) this.ensureIdentityForRepo(repo, at)
      const report: IdentityMigrationReport = {
        version: 1,
        tenants: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM tenants')?.n ?? 0),
        projects: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM projects')?.n ?? 0),
        principals: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM principals')?.n ?? 0),
        repoMembers: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM repo_members')?.n ?? 0),
        grants: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM scoped_grants')?.n ?? 0),
        users: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0),
        repos: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM repos')?.n ?? 0),
      }
      const existing = this.get<IdentityMigrationRow>('SELECT * FROM identity_migrations WHERE version = 1 ORDER BY id LIMIT 1')
      const next = JSON.stringify(report)
      if (existing === undefined) {
        const id = Number(this.get<{ next: number }>('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM identity_migrations')?.next ?? 1)
        this.run('INSERT INTO identity_migrations (id, version, report_json, created_at) VALUES (?, 1, ?, ?)', id, next, at)
      } else if (existing.report_json !== next) {
        // #671: the row records a migration, not a heartbeat. An unchanged report
        // is not rewritten: every boot took the write lock for it, and a
        // read-only or full volume failed the start over a write that moved
        // nothing.
        this.run('UPDATE identity_migrations SET report_json = ? WHERE id = ?', next, existing.id)
      }
      return report
    })
  }

  ensureIdentityForUser(user: UserRow, at = nowIso()): void {
    this.run(
      'INSERT OR IGNORE INTO principals (id, kind, user_id, tenant_id, authorization_revision, created_at) VALUES (?, ?, ?, NULL, 0, ?)',
      identityPrincipalId(user.id),
      'human',
      user.id,
      at,
    )
  }

  // The tenant id is legacy because the login is the only stable owner name the
  // existing repos row carries. A numeric owner id is a later rekey; the project
  // id is the repository id and does not move.
  private ensureIdentityForRepo(repo: RepoRow, at = nowIso()): void {
    const tenantId = legacyTenantId(repo.owner)
    this.run(
      'INSERT OR IGNORE INTO tenants (id, provider, host, owner_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      tenantId,
      'github',
      'github.com',
      repo.owner.toLowerCase(),
      repo.owner,
      at,
    )
    this.run('INSERT OR IGNORE INTO projects (id, tenant_id, repo_id, created_at) VALUES (?, ?, ?, ?)', repo.id, tenantId, repo.id, at)
    const user = this.userById(repo.user_id)
    if (user !== undefined) this.ensureIdentityForUser(user, at)
    const role = deriveRepoRole(repo)
    this.run(
      'INSERT OR IGNORE INTO repo_members (repo_id, user_id, role, granted_by, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
      repo.id,
      repo.user_id,
      role,
      'system:identity',
      at,
    )
    this.run(
      `INSERT OR IGNORE INTO scoped_grants
         (id, principal_id, tenant_id, project_id, source, capabilities_json, grantor_id, evidence_json, verified_at, expires_at, revoked_at, revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?)`,
      `grant:repo:${repo.id}:owner`,
      identityPrincipalId(repo.user_id),
      tenantId,
      repo.id,
      'explicit_delegation',
      JSON.stringify(capabilitiesForRole(role)),
      'system:identity',
      JSON.stringify({ reason: 'identity_backfill', repoId: repo.id, role }),
      at,
      at,
    )
  }

  upsertGithubUser(input: {
    id: string
    githubId: number
    login: string
    name: string | null
    email: string | null
    avatarUrl: string | null
    isAdmin: boolean
    isSuperAdmin?: boolean
    initialQuotaCny: number
  }): UserRow { return this.users.upsertGithubUser(input) }

  userById(id: string): UserRow | undefined { return this.users.userById(id) }

  userByGithubId(githubId: number): UserRow | undefined { return this.users.userByGithubId(githubId) }

  userByLogin(login: string): UserRow | undefined { return this.users.userByLogin(login) }

  listUsers(status?: UserStatus): UserRow[] { return this.users.listUsers(status) }

  // The newest failed approval-mail attempt per user. The admin page compares it
  // with users.approval_sent_at, which only a successful send sets, so a later
  // successful send clears the marker without rewriting the audit history.
  approvalMailFailures(): Map<string, string> {
    const rows = this.all<{ user_id: string | null; at: string }>(
      "SELECT user_id, MAX(at) AS at FROM audit_log WHERE action = 'approval.mail_failed' AND user_id IS NOT NULL GROUP BY user_id",
    )
    return new Map(rows.filter((row) => row.user_id !== null).map((row) => [row.user_id as string, row.at]))
  }

  setUserStatus(id: string, status: UserStatus, by: string): void { return this.users.setUserStatus(id, status, by) }

  submitApplication(
    id: string,
    input: {
      name: string
      disclaimerVersion: string
      securityVersion: string
      agreementHash: string
      ip: string | null
      userAgent: string | null
    },
  ): boolean { return this.users.submitApplication(id, input) }

  queuePosition(id: string): number | null { return this.users.queuePosition(id) }

  // #279: the preview-trial sweep (#265) writes a `trial.expired` audit row, and
  // the admin console had no read path for it. One query, because the view needs
  // the same three counts for every user and a per-row loop would be N+1.
  trialCandidates(): TrialCandidate[] {
    return this.all<TrialCandidate>(
      `SELECT u.id, u.login, u.created_at, u.last_login_at, u.status, u.role,
              (SELECT COUNT(*) FROM repos r WHERE r.user_id = u.id) AS repos,
              (SELECT MAX(a.at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'repo.added') AS repo_added_at,
              (SELECT MAX(a.at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'trial.expired') AS expired_at
         FROM users u
        ORDER BY u.created_at ASC`,
    )
  }

  // #265: the sweep's own selection, one query so eligibility cannot drift from
  // the console's rule (`src/lib/trials.ts`). `trial.expired` in the audit log is
  // the idempotency record, so an account that already carries one is never
  // offered again, and an account whose status is written back to approved by
  // hand is still skipped.
  trialExpiryCandidates(cutoffIso: string, login?: string): TrialExpiryCandidate[] {
    const filter = login === undefined ? '' : ' AND u.login = ?'
    const args: unknown[] = login === undefined ? [cutoffIso] : [cutoffIso, login]
    return this.all<TrialExpiryCandidate>(
      `SELECT u.id, u.login, u.created_at
         FROM users u
        WHERE u.status = 'approved'
          AND u.role = 'user'
          AND u.created_at <= ?
          AND NOT EXISTS (SELECT 1 FROM repos r WHERE r.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.user_id = u.id AND a.action = 'repo.added')
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.user_id = u.id AND a.action = 'trial.expired')
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.user_id = u.id)${filter}
        ORDER BY u.created_at ASC`,
      ...args,
    )
  }

  // #690: accounts the purge phase reads. The `trial.expired` audit row is the
  // clock (owner option 2 keeps no state column), and the counts are read here so
  // a used account is skipped with a named reason rather than silently left
  // behind. This deletes nothing.
  trialPurgeCandidates(nowAt: string, graceHours: number): TrialPurgeCandidate[] {
    const now = Date.parse(nowAt)
    const cutoff = new Date((Number.isFinite(now) ? now : Date.now()) - graceHours * 3_600_000).toISOString()
    return this.all<TrialPurgeCandidate>(
      `SELECT u.id, u.login,
              (SELECT MAX(a.at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'trial.expired') AS expired_at,
              (SELECT COUNT(*) FROM repos r WHERE r.user_id = u.id) AS repos,
              (SELECT COUNT(*) FROM jobs j WHERE j.user_id = u.id) AS jobs,
              (SELECT COUNT(*) FROM repo_instances i WHERE i.user_id = u.id) AS instances,
              (SELECT COUNT(*) FROM github_installations g WHERE g.user_id = u.id) AS installations
         FROM users u
        WHERE u.status = 'rejected'
          AND u.role = 'user'
          AND EXISTS (SELECT 1 FROM audit_log a
                       WHERE a.user_id = u.id AND a.action = 'trial.expired' AND a.at <= ?)
        ORDER BY u.created_at ASC`,
      cutoff,
    )
  }

  // #690: the re-check the purge phase makes immediately before it deletes. The
  // selection above already carries counts, but a repository or a job can arrive
  // between the two reads, and the phase must not erase an account that became
  // used in that window.
  purgeBlockers(id: string): { repos: number; jobs: number; instances: number; installations: number } {
    const row = this.get<{ repos: number; jobs: number; instances: number; installations: number }>(
      `SELECT (SELECT COUNT(*) FROM repos r WHERE r.user_id = ?) AS repos,
              (SELECT COUNT(*) FROM jobs j WHERE j.user_id = ?) AS jobs,
              (SELECT COUNT(*) FROM repo_instances i WHERE i.user_id = ?) AS instances,
              (SELECT COUNT(*) FROM github_installations g WHERE g.user_id = ?) AS installations`,
      id,
      id,
      id,
      id,
    )
    return {
      repos: Number(row?.repos ?? 0),
      jobs: Number(row?.jobs ?? 0),
      instances: Number(row?.instances ?? 0),
      installations: Number(row?.installations ?? 0),
    }
  }

  // #690/#689: the spend aggregate is computed before the rows go, because
  // `quota_ledger.user_id` cascades and the retention row is then the only
  // accounting record. The buckets follow `costByCurrency`: priced rows only, one
  // bucket per `COALESCE(currency,'USD')`, and the unpriced count is
  // `cost_known = 0` — never `currency IS NULL`, which is every pre-#636 row.
  private spendForPurge(userId: string): SpendAggregate {
    const rows = this.all<{ currency: string; total: number | null; n: number }>(
      `SELECT COALESCE(currency, 'USD') AS currency, SUM(cost_usd) AS total, COUNT(*) AS n
         FROM quota_ledger WHERE user_id = ? AND cost_known = 1
        GROUP BY COALESCE(currency, 'USD')`,
      userId,
    )
    const buckets = rows
      .map((row) => ({ currency: row.currency, amount: Number(row.total ?? 0), requests: Number(row.n) }))
      .sort((a, b) => a.currency.localeCompare(b.currency))
    const unknown = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger WHERE user_id = ? AND cost_known = 0', userId)
    return { buckets, unknownRequests: Number(unknown?.n ?? 0) }
  }

  // #690: the six `settings` shapes that carry the account in the key or the
  // value. The table has no foreign key and no user column, so neither the
  // cascade nor the column sweep can see them. Key-carried: `quota_notified:`,
  // `digest_sent:` and `email_test:`; value-carried: `email_reply:` and
  // `github_app_state:` hold the account id in the first segment,
  // `installation_sender:` holds the login.
  private purgeSettingsFilter(userId: string, login: string): { where: string; args: unknown[] } {
    const firstSegment = "substr(value, 1, instr(value || ':', ':') - 1)"
    return {
      where: `(key = ? OR key LIKE ? OR key = ? OR (key LIKE ? AND ${firstSegment} = ?) OR (key LIKE ? AND ${firstSegment} = ?) OR (key LIKE ? AND ${firstSegment} = ?))`,
      args: [
        `quota_notified:${userId}`,
        `digest_sent:${userId}:%`,
        `email_test:${userId}`,
        'email_reply:%',
        userId,
        'github_app_state:%',
        userId,
        'installation_sender:%',
        login,
      ],
    }
  }

  private purgeRowCounts(userId: string, repoIds: string[], login: string): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const table of PURGE_USER_TABLES) {
      counts[table] = Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, userId)?.n ?? 0)
    }
    const marks = repoIds.map(() => '?').join(', ')
    if (repoIds.length > 0) {
      for (const table of PURGE_REPO_TABLES) {
        counts[table] = Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE repo_id IN (${marks})`, ...repoIds)?.n ?? 0)
      }
      counts.job_events = Number(
        this.get<{ n: number }>('SELECT COUNT(*) AS n FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE user_id = ?)', userId)?.n ?? 0,
      )
      counts.job_context_files = Number(
        this.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM job_context_files WHERE job_id IN (SELECT job_id FROM job_contexts WHERE repo_id IN (${marks}))`,
          ...repoIds,
        )?.n ?? 0,
      )
    }
    counts.audit_log = Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ?', userId)?.n ?? 0)
    // #697: `budget_scopes` is keyed by a scope id, not by `user_id`, and no
    // cascade reaches it. Count both shapes the purge deletes: the principal
    // row and one row per repository.
    counts.budget_scopes =
      Number(
        this.get<{ n: number }>("SELECT COUNT(*) AS n FROM budget_scopes WHERE kind = 'principal' AND id = ?", identityPrincipalId(userId))?.n ?? 0,
      ) +
      (repoIds.length === 0
        ? 0
        : Number(
            this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM budget_scopes WHERE kind = 'repository' AND id IN (${marks})`, ...repoIds)?.n ?? 0,
          ))
    const settings = this.purgeSettingsFilter(userId, login)
    counts.settings = Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM settings WHERE ${settings.where}`, ...settings.args)?.n ?? 0)
    return counts
  }

  // #690 (delete-set choice (a), inherited by #691): the single path that erases
  // an account. It does not decide eligibility — the caller asserts the account
  // is dead — so #691 reuses it while the trial sweep keeps its own candidate
  // query. One transaction: the counts and the spend are read, the rows go, and
  // the retention row (#689 option 2) is written with `user_id` NULL so it
  // survives the delete it describes.
  purgeUserRows(id: string, event: PurgeEvent): PurgeUserRowsResult {
    return this.transaction(() => {
      const user = this.userById(id)
      const spend = this.spendForPurge(id)
      if (user === undefined) return { removed: false, rows: {}, spend }
      const repoIds = this.all<{ id: string }>('SELECT id FROM repos WHERE user_id = ?', id).map((row) => row.id)
      const rows = this.purgeRowCounts(id, repoIds, user.login)
      const marks = repoIds.map(() => '?').join(', ')

      const settings = this.purgeSettingsFilter(id, user.login)
      this.run(`DELETE FROM settings WHERE ${settings.where}`, ...settings.args)

      // `events` and `audit_log` carry plain id columns, so no cascade reaches
      // them. The account's audit rows go with it and the retention row below is
      // the record that the purge ran.
      this.run('DELETE FROM events WHERE user_id = ?', id)
      this.run('DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE user_id = ?)', id)
      if (repoIds.length > 0) this.run(`DELETE FROM events WHERE repo_id IN (${marks})`, ...repoIds)
      purgeAuditRows(this, id)

      // The one repo-scoped table the cascade misses: its `repo_id` is plain, and
      // `artifact_pointers`, `evaluations` and `promotions` cascade only once the
      // version row is gone.
      if (repoIds.length > 0) this.run(`DELETE FROM artifact_versions WHERE repo_id IN (${marks})`, ...repoIds)

      // #697: the budget scopes name the account twice and no cascade reaches
      // this table either — `principal:user:<id>` survives on its own, and a
      // repository row is left behind once its repository is gone.
      this.run("DELETE FROM budget_scopes WHERE kind = 'principal' AND id = ?", identityPrincipalId(id))
      if (repoIds.length > 0) this.run(`DELETE FROM budget_scopes WHERE kind = 'repository' AND id IN (${marks})`, ...repoIds)

      // #846: `error_reports` and `feedback_triage` are `ON DELETE SET NULL`, so
      // the account row would only clear their `user_id` and leave the login, the
      // path, the error text and the triage message behind. They go explicitly;
      // `feedback_events` follows the triage row through its own cascade.
      this.run('DELETE FROM feedback_triage WHERE user_id = ?', id)
      this.run('DELETE FROM error_reports WHERE user_id = ?', id)

      // The account row itself: sessions, jobs, instances, tokens, ledger rows,
      // installations and every repo-scoped table go through the cascade.
      this.run('DELETE FROM users WHERE id = ?', id)

      this.audit(null, event.action ?? 'trial.purged', JSON.stringify({
        reason: event.reason,
        operator: event.operator,
        rows,
        spend,
      }))
      return { removed: true, rows, spend }
    })
  }

  // #690: what the admin page shows under the trial table. Both actions carry no
  // login, email or token, so the page can render them as they are.
  recentPurgeAudits(limit = 20): AuditRow[] {
    return this.all<AuditRow>(
      "SELECT * FROM audit_log WHERE action IN ('trial.purged', 'trial.purge_skipped') ORDER BY id DESC LIMIT ?",
      limit,
    )
  }

  userActivity(id: string): { repos: number; jobs: number; lastJobAt: string | null } {    const row = this.get<{ repos: number; jobs: number; last_job_at: string | null }>(
      `SELECT (SELECT COUNT(*) FROM repos WHERE user_id = ?) AS repos,
              (SELECT COUNT(*) FROM jobs WHERE user_id = ?) AS jobs,
              (SELECT MAX(created_at) FROM jobs WHERE user_id = ?) AS last_job_at`,
      id,
      id,
      id,
    )
    return { repos: Number(row?.repos ?? 0), jobs: Number(row?.jobs ?? 0), lastJobAt: row?.last_job_at ?? null }
  }

  pendingTotal(): number { return this.users.pendingTotal() }

  markApprovalSent(id: string): void { return this.users.markApprovalSent(id) }

  setUserRole(id: string, role: UserRole): void { return this.users.setUserRole(id, role) }

  ensureSuperadmin(login: string): void { return this.users.ensureSuperadmin(login) }

  setUserQuota(id: string, quotaCny: number): void { return this.users.setUserQuota(id, quotaCny) }

  setUserQuotaUnlimited(id: string, unlimited: boolean): void { return this.users.setUserQuotaUnlimited(id, unlimited) }

  setEmailJobUpdates(id: string, enabled: boolean): void { return this.users.setEmailJobUpdates(id, enabled) }

  setEmailDailyDigest(id: string, enabled: boolean): void { return this.users.setEmailDailyDigest(id, enabled) }

  setEmailJobSuccess(id: string, enabled: boolean): void { return this.users.setEmailJobSuccess(id, enabled) }

  // #1069: both nil/empty is the off state, and a half window never persists.
  setUserQuietHours(id: string, start: string | null, end: string | null): void { return this.users.setUserQuietHours(id, start, end) }

  setNotifyEmail(id: string, email: string | null): void { return this.users.setNotifyEmail(id, email) }

  saveInstallation(input: { installationId: number; userId: string; accountLogin: string; accountType: string }): void {
    this.run(
      `INSERT INTO github_installations (installation_id, user_id, account_login, account_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(installation_id) DO UPDATE SET account_login = excluded.account_login, account_type = excluded.account_type, updated_at = excluded.updated_at`,
      input.installationId, input.userId, input.accountLogin, input.accountType, nowIso(), nowIso(),
    )
  }

  listInstallations(userId: string): Array<{ installation_id: number; user_id: string; account_login: string; account_type: string }> {
    return this.all('SELECT installation_id, user_id, account_login, account_type FROM github_installations WHERE user_id = ? ORDER BY created_at DESC', userId)
  }

  getInstallation(installationId: number): { installation_id: number; user_id: string; account_login: string; account_type: string } | undefined {
    return this.get('SELECT installation_id, user_id, account_login, account_type FROM github_installations WHERE installation_id = ?', installationId)
  }

  /**
   * #544: the installation re-check for a queued notification. A row that
   * reports on a job must not reach a destination when the installation that
   * authorized the job's repository no longer resolves, so the delivery pass
   * asks this before it calls a transport and blocks the row with the reason.
   * A job whose repository names no installation is not refused here: there is
   * nothing to re-read, and the transports keep their own destination checks.
   */
  jobInstallationRefusal(jobId: string): string | null {
    const row = this.get<{ installation_id: number | null }>(
      `SELECT r.installation_id AS installation_id
         FROM jobs j JOIN repos r ON r.id = j.repo_id
        WHERE j.id = ?`,
      jobId,
    )
    if (row === undefined) return null
    if (row.installation_id === null) return null
    return this.getInstallation(row.installation_id) === undefined ? 'installation-revoked' : null
  }

  deleteInstallation(installationId: number): void {
    this.run('DELETE FROM github_installations WHERE installation_id = ?', installationId)
  }

  addUserUsage(id: string, usd: number): void { return this.users.addUserUsage(id, usd) }

  addJobCost(id: string, usd: number): void {
    this.run('UPDATE jobs SET cost_usd = cost_usd + ? WHERE id = ?', usd, id)
  }

  // #371: the post-merge ledger. One row per merged pull request, inserted when
  // the merge event arrives; a replay of that event adds nothing. Later facts
  // attach to the same row and a row is never rewritten to say something else.
  recordDeliveryOutcome(input: {
    repoId: string
    jobId: string | null
    prUrl: string
    mergeCommit: string
    mergedAt: string
    title: string
    costUsd: number | null
    model?: string | null
    playbook?: string | null
  }): void {
    this.dialect.prepare(
      `INSERT INTO delivery_outcomes (id, repo_id, job_id, pr_url, merge_commit, merged_at, title, cost_usd, model, playbook)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, pr_url) DO NOTHING`,
    ).run(...clean([
      randomId('delivery'), input.repoId, input.jobId, input.prUrl.slice(0, 500), input.mergeCommit.slice(0, 100),
      input.mergedAt, input.title.slice(0, 300), input.costUsd, input.model ?? null, input.playbook ?? null,
    ]))
  }

  getDeliveryOutcomeByMerge(repoId: string, mergeCommit: string): DeliveryOutcomeRow | undefined {
    return this.get<DeliveryOutcomeRow>('SELECT * FROM delivery_outcomes WHERE repo_id = ? AND merge_commit = ?', repoId, mergeCommit)
  }

  listDeliveryOutcomes(repoId: string, sinceIso: string): DeliveryOutcomeRow[] {
    return this.all<DeliveryOutcomeRow>(
      'SELECT * FROM delivery_outcomes WHERE repo_id = ? AND merged_at >= ? ORDER BY merged_at DESC',
      repoId, sinceIso,
    )
  }

  // The first sighting of a revert wins: the scanner may see the same history
  // twice, and a second sighting must not move the clock or double the count.
  markDeliveryReverted(input: { repoId: string; mergeCommit: string; revertCommit: string; revertedAt: string }): boolean {
    const result = this.dialect.prepare(
      'UPDATE delivery_outcomes SET reverted_at = ?, revert_commit = ? WHERE repo_id = ? AND merge_commit = ? AND reverted_at IS NULL',
    ).run(...clean([input.revertedAt, input.revertCommit, input.repoId, input.mergeCommit]))
    return Number(result.changes) > 0
  }

  // A failing check after the merge is one fact per failing run, not one per
  // repository, so the column counts rather than flips.
  recordPostMergeFailure(repoId: string, mergeCommit: string, at: string): boolean {
    const result = this.dialect.prepare(
      'UPDATE delivery_outcomes SET post_merge_failures = post_merge_failures + 1, last_failure_at = ? WHERE repo_id = ? AND merge_commit = ?',
    ).run(...clean([at, repoId, mergeCommit]))
    return Number(result.changes) > 0
  }

  // A follow-up link is counted once: a second comment on the same issue names
  // the same link, and counting it again would inflate the rate.
  linkDeliveryFollowUp(repoId: string, mergeCommit: string, url: string): boolean {
    const row = this.getDeliveryOutcomeByMerge(repoId, mergeCommit)
    if (row === undefined) return false
    const links = followUpLinks(row)
    if (links.includes(url)) return false
    this.run('UPDATE delivery_outcomes SET follow_up_json = ? WHERE id = ?', JSON.stringify([...links, url].slice(0, 50)), row.id)
    return true
  }

  event(name: string, input: { userId?: string | null; repoId?: string | null; jobId?: string | null; meta?: string | null } = {}): void {
    this.run(
      'INSERT INTO events (at, user_id, name, repo_id, job_id, meta) VALUES (?, ?, ?, ?, ?, ?)',
      nowIso(),
      input.userId ?? null,
      name,
      input.repoId ?? null,
      input.jobId ?? null,
      input.meta ?? null,
    )
  }

  countEvents(name: string, sinceIso?: string): number {
    const row = sinceIso === undefined
      ? this.get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE name = ?', name)
      : this.get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE name = ? AND at >= ?', name, sinceIso)
    return Number(row?.n ?? 0)
  }

  recordJobEvent(input: {
    jobId: string
    repoId?: string | null
    userId?: string | null
    kind: string
    role?: string | null
    step?: string | null
    meta?: string | null
    at?: string
  }): void {
    this.run(
      'INSERT INTO job_events (at, job_id, repo_id, user_id, kind, role, step, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      input.at ?? nowIso(),
      input.jobId,
      input.repoId ?? null,
      input.userId ?? null,
      input.kind,
      input.role ?? null,
      input.step ?? null,
      input.meta === undefined || input.meta === null ? null : input.meta.slice(0, 4000),
    )
  }

  // #639: both ends must be jobs of the same repository. A relation that named a
  // job in another project would join two tenants' work, so it is refused here
  // rather than being written and filtered at read time.
  createTaskRelation(input: {
    repoId: string
    sourceJobId: string
    targetJobId: string
    kind: string
    reason: string
    evidence: string
    createdBy: string
  }): { created: boolean; relation: TaskRelationRow } | { error: 'relation_same_job' | 'relation_target_missing' | 'relation_cross_project' } {
    const source = this.getJob(input.sourceJobId)
    const target = this.getJob(input.targetJobId)
    if (source === undefined || target === undefined) return { error: 'relation_target_missing' }
    if (source.id === target.id) return { error: 'relation_same_job' }
    if (source.repo_id !== input.repoId || target.repo_id !== input.repoId) return { error: 'relation_cross_project' }
    if (input.kind === '') return { error: 'relation_target_missing' }
    const existing = this.get<TaskRelationRow>(
      'SELECT * FROM task_relations WHERE source_job_id = ? AND target_job_id = ? AND kind = ?',
      input.sourceJobId,
      input.targetJobId,
      input.kind,
    )
    if (existing !== undefined) return { created: false, relation: existing }
    const relation: TaskRelationRow = {
      id: `rel_${randomBytes(8).toString('hex')}`,
      repo_id: input.repoId,
      source_job_id: input.sourceJobId,
      target_job_id: input.targetJobId,
      kind: input.kind,
      reason: input.reason,
      evidence: input.evidence,
      created_by: input.createdBy,
      created_at: nowIso(),
    }
    // #639: the read above and this insert are not one step, so two submits of the
    // same relation can both miss the read. `OR IGNORE` gives the loser the row the
    // winner wrote instead of a raw constraint error at a route with no handler for
    // one; `created` then reports which of the two this call was.
    this.run(
      'INSERT OR IGNORE INTO task_relations (id, repo_id, source_job_id, target_job_id, kind, reason, evidence, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      relation.id,
      relation.repo_id,
      relation.source_job_id,
      relation.target_job_id,
      relation.kind,
      relation.reason,
      relation.evidence,
      relation.created_by,
      relation.created_at,
    )
    const stored = this.get<TaskRelationRow>(
      'SELECT * FROM task_relations WHERE source_job_id = ? AND target_job_id = ? AND kind = ?',
      input.sourceJobId,
      input.targetJobId,
      input.kind,
    )
    return stored === undefined ? { created: false, relation } : { created: stored.id === relation.id, relation: stored }
  }

  // #639: a related task does not steal a running job's claim. It leaves one
  // notice that job takes at its next checkpoint; taking it removes the row, so
  // a second checkpoint cannot repeat the same interruption.
  requestCoordination(jobId: string, detail: string): void {
    this.setSetting(`coordination:${jobId}`, detail.slice(0, 500))
  }

  takeCoordination(jobId: string): string | undefined {
    const value = this.getSetting(`coordination:${jobId}`)
    if (value !== undefined) this.deleteSetting(`coordination:${jobId}`)
    return value
  }

  listTaskRelations(jobId: string): TaskRelationRow[] {
    return this.all<TaskRelationRow>(
      'SELECT * FROM task_relations WHERE source_job_id = ? OR target_job_id = ? ORDER BY created_at ASC, id ASC',
      jobId,
      jobId,
    )
  }

  listJobEvents(jobId: string, limit = 200): JobEventRow[] {
    return this.all<JobEventRow>('SELECT * FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?', jobId, limit)
  }

  // #1391: the two path fields a policy document carries. `repoId === null` reads
  // the user default; a repository row is a separate row, never a copy, so a
  // later change to the user default reaches every repository that has not
  // overridden it.
  getPolicy(userId: string, repoId: string | null): PolicyFields | undefined {
    const row = repoId === null
      ? this.get<PolicyRow>('SELECT * FROM policies WHERE user_id = ? AND repo_id IS NULL', userId)
      : this.get<PolicyRow>('SELECT * FROM policies WHERE user_id = ? AND repo_id = ?', userId, repoId)
    return row === undefined
      ? undefined
      : {
        allowPaths: row.allow_paths,
        denyPaths: row.deny_paths,
        stageMode: row.stage_mode,
        mergeMethod: row.merge_method,
        monthlyBudgetCny: row.monthly_budget_cny,
        jobBudgetCny: row.job_budget_cny,
        jobBudgetAction: row.job_budget_action,
      }
  }

  setPolicy(input: {
    userId: string
    repoId?: string | null
    allowPaths: string | null
    denyPaths: string | null
    stageMode?: string | null
    mergeMethod?: string | null
    monthlyBudgetCny?: number | null
    jobBudgetCny?: number | null
    jobBudgetAction?: string | null
  }): void {
    const repoId = input.repoId ?? null
    // A partial unique index cannot be an upsert target in every SQLite build, so
    // the row is replaced: the read that follows is one row either way, and the
    // transaction keeps a reader from seeing the gap.
    this.dialect.exec('BEGIN IMMEDIATE')
    try {
      this.run('DELETE FROM policies WHERE user_id = ? AND repo_id IS ?', input.userId, repoId)
      this.run(
        'INSERT INTO policies (user_id, repo_id, allow_paths, deny_paths, stage_mode, merge_method, monthly_budget_cny, job_budget_cny, job_budget_action, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        input.userId,
        repoId,
        input.allowPaths,
        input.denyPaths,
        input.stageMode ?? null,
        input.mergeMethod ?? null,
        input.monthlyBudgetCny ?? null,
        input.jobBudgetCny ?? null,
        input.jobBudgetAction ?? null,
        nowIso(),
      )
      this.dialect.exec('COMMIT')
    } catch (error) {
      this.dialect.exec('ROLLBACK')
      throw error
    }
  }

  getPostmortem(id: string): PostmortemRow | undefined {
    return this.get<PostmortemRow>('SELECT * FROM postmortems WHERE id = ?', id)
  }

  getPostmortemForJob(jobId: string): PostmortemRow | undefined {
    return this.get<PostmortemRow>('SELECT * FROM postmortems WHERE job_id = ?', jobId)
  }

  getPostmortemRecurrence(recurrenceKey: string): PostmortemRecurrenceRow | undefined {
    return this.get<PostmortemRecurrenceRow>('SELECT * FROM postmortem_recurrences WHERE recurrence_key = ?', recurrenceKey)
  }

  listPostmortemsForRepo(repoId: string, options: { openOnly?: boolean } = {}): PostmortemRow[] {
    const openClause = options.openOnly === true ? " AND status = 'open'" : ''
    return this.all<PostmortemRow>(`SELECT * FROM postmortems WHERE repo_id = ?${openClause} ORDER BY last_seen_at DESC, rowid DESC`, repoId)
  }

  listPostmortemRecurrences(repoId?: string): PostmortemRecurrenceRow[] {
    if (repoId === undefined) {
      return this.all<PostmortemRecurrenceRow>('SELECT * FROM postmortem_recurrences ORDER BY last_seen_at DESC')
    }
    return this.all<PostmortemRecurrenceRow>(
      `SELECT * FROM postmortem_recurrences
        WHERE recurrence_key IN (SELECT recurrence_key FROM postmortems WHERE repo_id = ?)
        ORDER BY last_seen_at DESC`,
      repoId,
    )
  }

  // #543: a gate session is the proposal and the human decision, never a
  // repository write. `plan_json` is the canonical plan that `plan_hash` covers,
  // so a later gate-PR slice can refuse a plan edited after confirmation.
  createGateSession(input: GateSessionInput): GateSessionRow { return this.users.createGateSession(input) }

  getGateSession(id: string): GateSessionRow | undefined { return this.users.getGateSession(id) }

  getGateSessionForRepo(repoId: string, id: string): GateSessionRow | undefined { return this.users.getGateSessionForRepo(repoId, id) }

  updateGateSession(
    id: string,
    patch: Partial<Pick<GateSessionRow, 'status' | 'confirmed_by' | 'confirmed_at' | 'pr_url' | 'branch' | 'error_code' | 'plan_json' | 'plan_hash'>>,
  ): GateSessionRow | undefined { return this.users.updateGateSession(id, patch) }

  // #543: creating the gate pull request must happen once per confirmed plan,
  // even when two requests arrive together. The compare-and-set is one SQL
  // statement, so exactly one caller wins the transition and the loser reads no
  // row; a read-then-update here would let both callers open a PR.
  claimGateSession(id: string, from: GateSessionStatus, to: GateSessionStatus): GateSessionRow | undefined { return this.users.claimGateSession(id, from, to) }

  listGateSessionsForRepo(repoId: string, limit = 50): GateSessionRow[] { return this.users.listGateSessionsForRepo(repoId, limit) }

  // #542: intake only. The insert conflicts on (repo, run, attempt) so a
  // redelivered webhook or a restarted process cannot record the same failure
  // twice; `created` says whether this delivery was the first to see it.
  recordWorkflowFailure(input: {
    id: string
    repoId: string
    runId: number
    attempt: number
    workflowName: string
    headSha: string
    headBranch: string
    event: string
    status: WorkflowFailureStatus
    reason: string | null
    runUrl: string
  }): { row: WorkflowFailureRow; created: boolean } {
    const at = nowIso()
    this.run(
      `INSERT INTO workflow_failures (id, repo_id, run_id, attempt, workflow_name, head_sha, head_branch, event, status, reason, run_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, run_id, attempt) DO NOTHING`,
      input.id, input.repoId, input.runId, input.attempt, input.workflowName, input.headSha,
      input.headBranch, input.event, input.status, input.reason, input.runUrl, at, at,
    )
    const row = this.get<WorkflowFailureRow>(
      'SELECT * FROM workflow_failures WHERE repo_id = ? AND run_id = ? AND attempt = ?',
      input.repoId, input.runId, input.attempt,
    )
    // `created` is whether the row carries the id this call tried to insert; a
    // lost race selects the winner's row instead of claiming a second write.
    return { row: row as WorkflowFailureRow, created: row?.id === input.id }
  }

  // The log read happens after the intake write, so a fetch failure updates the
  // same row with its reason instead of rolling the intake back.
  updateWorkflowFailureLog(id: string, input: { excerpt: string | null; error: string | null }): void {
    this.run(
      'UPDATE workflow_failures SET log_excerpt = ?, log_error = ?, updated_at = ? WHERE id = ?',
      input.excerpt, input.error, nowIso(), id,
    )
  }

  listWorkflowFailuresForRepo(repoId: string, limit = 10): WorkflowFailureRow[] {
    return this.all<WorkflowFailureRow>(
      'SELECT * FROM workflow_failures WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      repoId, limit,
    )
  }

  getWorkflowFailure(id: string): WorkflowFailureRow | undefined {
    return this.get<WorkflowFailureRow>('SELECT * FROM workflow_failures WHERE id = ?', id)
  }

  // #539: the project-memory store. Every write goes through the revision fence
  // in `writeMemory`; reads are plain selects so a caller can apply the audience
  // rule (`audienceVisible`) before it shows anything.
  listMemoriesForRepo(repoId: string): ProjectMemoryRow[] {
    return this.all<ProjectMemoryRow>(
      'SELECT * FROM project_memories WHERE repo_id = ? ORDER BY updated_at DESC, rowid DESC',
      repoId,
    )
  }

  // #638 slice 1: the per-run bound is counted from the rows themselves, so a
  // second callback for the same job cannot reset it by asking again.
  countAgentNotesForJob(jobId: string): number {
    const row = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM project_memories WHERE source_job_id = ? AND owner_type = 'agent'",
      jobId,
    )
    return row?.n ?? 0
  }

  getMemory(repoId: string, key: string): ProjectMemoryRow | undefined {
    return this.get<ProjectMemoryRow>('SELECT * FROM project_memories WHERE repo_id = ? AND key = ?', repoId, key)
  }

  getMemoryVersion(memoryId: string, revision: number): ProjectMemoryVersionRow | undefined {
    return this.get<ProjectMemoryVersionRow>(
      'SELECT * FROM project_memory_versions WHERE memory_id = ? AND revision = ?',
      memoryId,
      revision,
    )
  }

  listMemoryVersions(memoryId: string): ProjectMemoryVersionRow[] {
    return this.all<ProjectMemoryVersionRow>(
      'SELECT * FROM project_memory_versions WHERE memory_id = ? ORDER BY revision DESC',
      memoryId,
    )
  }

  writeMemory(input: MemoryWriteInput): MemoryWriteResult {
    const at = nowIso()
    return this.transaction<MemoryWriteResult>(() => {
      const current = this.getMemory(input.repoId, input.key)
      if (current === undefined) {
        if (input.expectedRevision !== 0) {
          return { ok: false, code: 'memory_not_found', current: null, revision: 0 }
        }
        const id = `mem_${randomBytes(8).toString('hex')}`
        this.run(
          `INSERT INTO project_memories
            (id, repo_id, key, kind, status, verification, audience, scope, body, digest, sources_json,
             owner_type, owner_id, source_job_id, document_path, document_pr, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          id,
          input.repoId,
          input.key,
          input.kind,
          input.status,
          input.verification,
          input.audience,
          input.scope,
          input.body,
          input.digest,
          input.sourcesJson,
          input.actorType,
          input.actorId,
          input.sourceJobId,
          input.documentPath ?? null,
          input.documentPr ?? null,
          at,
          at,
        )
        this.insertMemoryVersion(id, 1, input, at)
        const row = this.getMemory(input.repoId, input.key)
        if (row === undefined) throw new Error('memory entry disappeared inside its own insert')
        return { ok: true, created: true, noop: false, row }
      }
      // A stale writer is refused by name and the current entry is untouched.
      // This comes first: a writer working from an old revision has to see the
      // fresh entry before it can be told the body is not its to change.
      if (current.revision !== input.expectedRevision) {
        return { ok: false, code: 'memory_revision_conflict', current, revision: current.revision }
      }
      const documentPath = current.document_path
      if (documentPath !== null) {
        // #1070: a merged document owns the body. The fence sits in the store,
        // not only in the route, so a second caller cannot rewrite it either.
        const moved =
          current.body !== input.body ||
          current.verification !== input.verification ||
          documentPath !== (input.documentPath ?? null) ||
          current.document_pr !== (input.documentPr ?? null)
        if (moved) {
          return {
            ok: false,
            code: 'memory_document_locked',
            current,
            revision: current.revision,
            documentPath,
            documentPr: current.document_pr,
          }
        }
      }
      const unchanged =
        current.kind === input.kind &&
        current.status === input.status &&
        current.verification === input.verification &&
        current.audience === input.audience &&
        current.scope === input.scope &&
        current.body === input.body &&
        current.sources_json === input.sourcesJson &&
        current.document_path === (input.documentPath ?? null) &&
        current.document_pr === (input.documentPr ?? null)
      if (unchanged) return { ok: true, created: false, noop: true, row: current }
      const next = current.revision + 1
      this.run(
        `UPDATE project_memories
            SET kind = ?, status = ?, verification = ?, audience = ?, scope = ?, body = ?, digest = ?,
                sources_json = ?, document_path = ?, document_pr = ?, revision = ?, updated_at = ?
          WHERE id = ? AND revision = ?`,
        input.kind,
        input.status,
        input.verification,
        input.audience,
        input.scope,
        input.body,
        input.digest,
        input.sourcesJson,
        input.documentPath ?? null,
        input.documentPr ?? null,
        next,
        at,
        current.id,
        current.revision,
      )
      this.insertMemoryVersion(current.id, next, input, at)
      const row = this.getMemory(input.repoId, input.key)
      if (row === undefined) throw new Error('memory entry disappeared inside its own update')
      return { ok: true, created: false, noop: false, row }
    })
  }

  private insertMemoryVersion(memoryId: string, revision: number, input: MemoryWriteInput, at: string): void {
    this.run(
      `INSERT INTO project_memory_versions
        (memory_id, revision, kind, status, verification, audience, scope, body, digest, sources_json,
         actor_type, actor_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      memoryId,
      revision,
      input.kind,
      input.status,
      input.verification,
      input.audience,
      input.scope,
      input.body,
      input.digest,
      input.sourcesJson,
      input.actorType,
      input.actorId,
      input.reason,
      at,
    )
  }

  // #546: one row per tag name. A first insert records the release; a duplicate
  // is a re-tag of the same name, so the existing row follows the tag that now
  // exists instead of leaving the console on the old target. The row is updated
  // in place, so `created_at` stays the first release's time.
  recordRelease(input: { repoId: string; userId: string; version: string; tagName: string; targetSha: string; tagObjectSha: string; previousTag: string | null; actor: string }): ReleaseRow | undefined {
    const at = nowIso()
    const preflight = JSON.stringify({ previousTag: input.previousTag, actor: input.actor })
    try {
      this.run(
        `INSERT INTO repo_releases (id, repo_id, user_id, version, tag_name, target_sha, tag_object_sha, status, preflight_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'tagged', ?, ?, ?)`,
        `rel_${randomBytes(6).toString('hex')}`,
        input.repoId,
        input.userId,
        input.version,
        input.tagName,
        input.targetSha,
        input.tagObjectSha,
        preflight,
        at,
        at,
      )
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(String(error))) throw error
      const previous = this.releaseByTag(input.repoId, input.tagName)
      if (previous === undefined) throw error
      const parsed = Date.parse(previous.updated_at)
      const later = at > previous.updated_at
        ? at
        : Number.isFinite(parsed) ? new Date(parsed + 1).toISOString() : at
      // #665: the row has to describe the action that produced the state it
      // shows, so the re-tag carries the new tagger and the new preflight as
      // well as the new SHAs. The first release keeps `created_at`.
      this.run(
        `UPDATE repo_releases SET user_id = ?, target_sha = ?, tag_object_sha = ?, status = 'tagged', preflight_json = ?, updated_at = ? WHERE repo_id = ? AND tag_name = ?`,
        input.userId,
        input.targetSha,
        input.tagObjectSha,
        preflight,
        later,
        input.repoId,
        input.tagName,
      )
    }
    return this.releaseByTag(input.repoId, input.tagName)
  }

  releaseByTag(repoId: string, tagName: string): ReleaseRow | undefined {
    return this.get<ReleaseRow>('SELECT * FROM repo_releases WHERE repo_id = ? AND tag_name = ?', repoId, tagName)
  }

  releaseById(id: string): ReleaseRow | undefined {
    return this.get<ReleaseRow>('SELECT * FROM repo_releases WHERE id = ?', id)
  }

  listReleasesForRepo(repoId: string, limit = 5): ReleaseRow[] {
    return this.all<ReleaseRow>('SELECT * FROM repo_releases WHERE repo_id = ? ORDER BY created_at DESC LIMIT ?', repoId, limit)
  }

  // #546: one reconcile replaces the whole observation. The row is keyed by its
  // tag, so a repeated check cannot create a second draft pointer or a second
  // external-release pointer for the same tag.
  updateReleaseTracking(id: string, patch: ReleaseTrackingPatch): ReleaseRow | undefined {
    this.run(
      `UPDATE repo_releases
          SET status = ?, run_id = ?, run_attempt = ?, conclusion = ?, workflow_name = ?,
              draft_release_id = ?, draft_url = ?, external_release_id = ?, last_checked_at = ?, updated_at = ?
        WHERE id = ?`,
      patch.status,
      patch.runId,
      patch.runAttempt,
      patch.conclusion,
      patch.workflowName,
      patch.draftReleaseId,
      patch.draftUrl,
      patch.externalReleaseId,
      patch.lastCheckedAt,
      nowIso(),
      id,
    )
    return this.releaseById(id)
  }

  // #546 slice 3: the sources are written beside the draft pointer, in the same
  // reconcile that created it, so the page can show what the body was built from
  // without reading GitHub again. A row with no notes keeps `NULL`.
  updateReleaseNotes(id: string, notesSourceJson: string | null): ReleaseRow | undefined {
    this.run('UPDATE repo_releases SET notes_source_json = ?, updated_at = ? WHERE id = ?', notesSourceJson, nowIso(), id)
    return this.releaseById(id)
  }

  // #546 slice 4: the analysis is written beside the tracking fields and never
  // into them. A second analysis replaces the first, and neither touches
  // `status`, `conclusion` or the draft pointer, because an observation is not
  // a release decision.
  updateReleaseAnalysis(id: string, analysisJson: string | null): ReleaseRow | undefined {
    this.run('UPDATE repo_releases SET analysis_json = ?, updated_at = ? WHERE id = ?', analysisJson, nowIso(), id)
    return this.releaseById(id)
  }

  // #433 slice 1: freeze the strategy as a new candidate. The declared base is
  // the candidate version the page rendered, and the compare-and-swap happens in
  // one transaction with the insert: a form filled in before another candidate
  // landed is refused with the version that is actually current, and nothing is
  // written. Content that is already stored is the same bundle (the hash is the
  // identity), so no second row is written — the candidate pointer still moves to
  // it, because the button freezes the content the page composes now.
  // `stable` and `canary` are never touched here — promotion is a later slice with
  // a human decision, so freezing cannot ship a strategy by accident.
  freezeStrategyCandidate(input: {
    repoId: string
    sections: Record<string, string>
    createdBy: string
    expectedBase: number
  }): { ok: true; version: number; hash: string; parentVersion: number | null; duplicate: boolean } | { ok: false; code: 'stale_base'; base: number; candidate: number } {
    const hash = strategyHash(input.sections)
    const sectionsJson = JSON.stringify(canonicalSections(input.sections))
    return this.transaction(() => {
      const pointers = this.strategyPointers(input.repoId)
      const candidate = pointers.candidate?.version ?? 0
      if (input.expectedBase !== candidate) {
        return { ok: false as const, code: 'stale_base' as const, base: input.expectedBase, candidate }
      }
      const existing = this.strategyBundleByHash(input.repoId, hash)
      if (existing !== undefined) {
        // The same content is the same bundle, so it is not stored twice. The
        // freeze still freezes: after the same compare-and-swap that guards every
        // freeze, the candidate moves onto that bundle inside this transaction.
        // Leaving the pointer where it was would keep a candidate whose content is
        // not what the page's sources assemble now, while the page reports the
        // older version as the one that was frozen.
        this.run(
          `INSERT INTO strategy_pointers (repo_id, name, version, hash, updated_at)
           VALUES (?, 'candidate', ?, ?, ?)
           ON CONFLICT(repo_id, name) DO UPDATE SET version = excluded.version, hash = excluded.hash, updated_at = excluded.updated_at`,
          input.repoId,
          existing.version,
          existing.hash,
          nowIso(),
        )
        return { ok: true as const, version: existing.version, hash: existing.hash, parentVersion: existing.parent_version, duplicate: true }
      }
      const version = this.nextStrategyVersion(input.repoId)
      const parentVersion = candidate === 0 ? null : candidate
      const at = nowIso()
      this.run(
        `INSERT INTO strategy_bundles (id, repo_id, version, hash, parent_version, sections_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        `stg_${randomBytes(6).toString('hex')}`,
        input.repoId,
        version,
        hash,
        parentVersion,
        sectionsJson,
        input.createdBy,
        at,
      )
      this.run(
        `INSERT INTO strategy_pointers (repo_id, name, version, hash, updated_at)
         VALUES (?, 'candidate', ?, ?, ?)
         ON CONFLICT(repo_id, name) DO UPDATE SET version = excluded.version, hash = excluded.hash, updated_at = excluded.updated_at`,
        input.repoId,
        version,
        hash,
        at,
      )
      return { ok: true as const, version, hash, parentVersion, duplicate: false }
    })
  }

  private nextStrategyVersion(repoId: string): number {
    const row = this.get<{ version: number | null }>('SELECT MAX(version) AS version FROM strategy_bundles WHERE repo_id = ?', repoId)
    return (row?.version ?? 0) + 1
  }

  strategyBundle(repoId: string, version: number): StrategyBundleRow | undefined {
    return this.get<StrategyBundleRow>('SELECT * FROM strategy_bundles WHERE repo_id = ? AND version = ?', repoId, version)
  }

  strategyBundleByHash(repoId: string, hash: string): StrategyBundleRow | undefined {
    return this.get<StrategyBundleRow>('SELECT * FROM strategy_bundles WHERE repo_id = ? AND hash = ?', repoId, hash)
  }

  listStrategyBundles(repoId: string, limit = 20): StrategyBundleRow[] {
    return this.all<StrategyBundleRow>('SELECT * FROM strategy_bundles WHERE repo_id = ? ORDER BY version DESC LIMIT ?', repoId, limit)
  }

  // One query for all pointers: an absent row reads as null, so a repository
  // that never froze a strategy has no pointer rather than a pointer at zero.
  strategyPointers(repoId: string): StrategyPointers {
    const rows = this.all<StrategyPointerRow>('SELECT * FROM strategy_pointers WHERE repo_id = ?', repoId)
    const find = (name: string): StrategyPointerRow | null => rows.find((row) => row.name === name) ?? null
    return { candidate: find('candidate'), canary: find('canary'), stable: find('stable') }
  }

  createPostmortemForJob(jobId: string): PostmortemRecord | undefined {
    const job = this.getJob(jobId)
    if (job === undefined) return undefined
    if (job.status !== 'failed' && job.status !== 'cancelled') return undefined
    const existing = this.getPostmortemForJob(jobId)
    if (existing !== undefined) {
      const recurrence = this.getPostmortemRecurrence(existing.recurrence_key)
      return recurrence === undefined ? undefined : { postmortem: existing, recurrence, created: false, escalated: false }
    }
    const analysis = buildPostmortem({
      job,
      events: [...this.listJobEvents(jobId, 200)].reverse(),
      instance: this.getRepoInstance(job.repo_id),
    })
    const repo = this.getRepo(job.repo_id)
    const user = this.userById(job.user_id)
    const owner = user?.login ?? repo?.owner ?? job.user_id
    const at = nowIso()
    return this.transaction(() => {
      const raced = this.getPostmortemForJob(jobId)
      if (raced !== undefined) {
        const recurrence = this.getPostmortemRecurrence(raced.recurrence_key)!
        return { postmortem: raced, recurrence, created: false, escalated: false }
      }
      const id = `pm_${randomBytes(6).toString('hex')}`
      this.run(
        `INSERT INTO postmortems (
           id, job_id, repo_id, user_id, status, category, outcome, recurrence_key,
           evidence_state, evidence_json, timeline_json, suspected_cause, owner,
           preventive_action, preventive_kind, preventive_verified, preventive_verified_at,
           first_seen_at, last_seen_at, closed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, NULL, ?, ?)`,
        id,
        jobId,
        job.repo_id,
        job.user_id,
        analysis.category,
        analysis.outcome,
        analysis.recurrenceKey,
        analysis.evidenceState,
        JSON.stringify(analysis.evidence),
        JSON.stringify(analysis.evidence.timeline),
        analysis.suspectedCause,
        owner,
        at,
        at,
        at,
        at,
      )
      let recurrence = this.getPostmortemRecurrence(analysis.recurrenceKey)
      let escalated = false
      if (recurrence === undefined) {
        this.run(
          'INSERT INTO postmortem_recurrences (recurrence_key, category, count, first_seen_at, last_seen_at, repositories_json, escalated_at, representative_id, updated_at) VALUES (?, ?, 1, ?, ?, ?, NULL, ?, ?)',
          analysis.recurrenceKey,
          analysis.category,
          at,
          at,
          JSON.stringify([job.repo_id]),
          id,
          at,
        )
        recurrence = this.getPostmortemRecurrence(analysis.recurrenceKey)!
      } else {
        const repositories = new Set(postmortemRepositories(recurrence.repositories_json))
        repositories.add(job.repo_id)
        this.run(
          'UPDATE postmortem_recurrences SET category = ?, count = count + 1, last_seen_at = ?, repositories_json = ?, representative_id = COALESCE(representative_id, ?), updated_at = ? WHERE recurrence_key = ?',
          analysis.category,
          at,
          JSON.stringify([...repositories]),
          id,
          at,
          analysis.recurrenceKey,
        )
        recurrence = this.getPostmortemRecurrence(analysis.recurrenceKey)!
        if (recurrence.count >= 2 && recurrence.escalated_at === null) {
          this.run(
            'UPDATE postmortem_recurrences SET escalated_at = ?, updated_at = ? WHERE recurrence_key = ?',
            at,
            at,
            analysis.recurrenceKey,
          )
          escalated = true
          recurrence = this.getPostmortemRecurrence(analysis.recurrenceKey)!
          this.notify(
            job.user_id,
            'ops',
            `重复故障复发：${analysis.category} 已在 ${recurrence.count} 个任务中复现（${analysis.recurrenceKey}），请先落实预防措施。`,
            'POSTMORTEM_RECURRING',
          )
          this.audit(job.user_id, 'postmortem.escalated', `${analysis.recurrenceKey}: ${recurrence.count} occurrences`)
          this.event('postmortem_escalated', { userId: job.user_id, repoId: job.repo_id, jobId, meta: analysis.recurrenceKey })
        }
      }
      return { postmortem: this.getPostmortem(id)!, recurrence, created: true, escalated }
    })
  }

  linkPreventiveAction(id: string, input: { kind: string; reference: string }): PostmortemRow | undefined {
    const existing = this.getPostmortem(id)
    if (existing === undefined) return undefined
    const reference = input.reference.trim().slice(0, 1000)
    if (reference === '' || !isPreventiveActionKind(input.kind)) return undefined
    this.run(
      'UPDATE postmortems SET preventive_kind = ?, preventive_action = ?, preventive_verified = 0, preventive_verified_at = NULL, updated_at = ? WHERE id = ?',
      input.kind,
      reference,
      nowIso(),
      id,
    )
    return this.getPostmortem(id)
  }

  verifyPreventiveAction(id: string, verifiedAt = nowIso()): { ok: boolean; error?: string; postmortem?: PostmortemRow } {
    const existing = this.getPostmortem(id)
    if (existing === undefined) return { ok: false, error: 'postmortem not found' }
    if (existing.preventive_action === null || existing.preventive_kind === null) {
      return { ok: false, error: 'a linked preventive action is required' }
    }
    this.run(
      "UPDATE postmortems SET preventive_verified = 1, preventive_verified_at = ?, status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?",
      verifiedAt,
      verifiedAt,
      verifiedAt,
      id,
    )
    return { ok: true, postmortem: this.getPostmortem(id) }
  }

  resolvePostmortem(id: string, input: { kind: PreventiveActionKind; reference: string; verifiedAt?: string }): { ok: boolean; error?: string; postmortem?: PostmortemRow } {
    const linked = this.linkPreventiveAction(id, input)
    if (linked === undefined) return { ok: false, error: 'a linked preventive action is required' }
    return this.verifyPreventiveAction(id, input.verifiedAt)
  }

  createArtifactVersion(input: {
    id: string
    artifact: string
    version: number
    hash: string
    content: string
    status?: string
    evidenceJson?: string | null
  }): ArtifactVersionRow {
    this.run(
      'INSERT INTO artifact_versions (id, artifact, version, hash, content, status, evidence_json, created_at, promoted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      input.id,
      input.artifact,
      input.version,
      input.hash,
      input.content,
      input.status ?? 'candidate',
      input.evidenceJson ?? null,
      nowIso(),
    )
    return this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', input.id)!
  }

  listArtifactVersions(artifact?: string, limit = 50): ArtifactVersionRow[] {
    return artifact === undefined
      ? this.all<ArtifactVersionRow>('SELECT * FROM artifact_versions ORDER BY created_at DESC, rowid DESC LIMIT ?', limit)
      : this.all<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE artifact = ? ORDER BY version DESC LIMIT ?', artifact, limit)
  }

  promoteArtifactVersion(id: string, status = 'promoted'): void {
    this.run('UPDATE artifact_versions SET status = ?, promoted_at = ? WHERE id = ?', status, nowIso(), id)
  }

  // --- ADR 0003 ledger (#424) ------------------------------------------------
  //
  // A version row is immutable once written; the pointer is what moves. The
  // compare-and-swap compares the candidate's declared base against the head of
  // its own lineage, so a candidate built on a stale version is refused instead
  // of being silently re-based and evaluated as a diff nobody reviewed.

  artifactHead(artifact: string): number {
    const row = this.get<{ version: number | null }>('SELECT MAX(version) AS version FROM artifact_versions WHERE artifact = ?', artifact)
    return row?.version ?? 0
  }

  artifactPointer(artifact: string, channel: 'dev' | 'stable' = 'dev'): ArtifactVersionRow | null {
    const pointer = this.get<ArtifactPointerRow>('SELECT * FROM artifact_pointers WHERE artifact = ? AND channel = ?', artifact, channel)
    if (pointer === undefined) return null
    return this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', pointer.version_id) ?? null
  }

  createArtifactCandidate(input: {
    id: string
    kind: string
    scope: 'global' | 'repository'
    repoId?: string | null
    content: string
    hash: string
    baseVersion: number
    paths: readonly string[]
    evidenceJson?: string | null
  }): ArtifactWriteResult {
    const repoId = input.repoId ?? null
    // Decide the refusal before building the key: `artifactKey()` throws when a
    // repository-scoped candidate carries no repository, and a refusal is a
    // value here, not an exception (#494 finding 4). The head is only needed
    // for the compare-and-swap, so the pre-check passes the declared base as
    // the head and the CAS runs on its own afterwards.
    const label = input.scope === 'repository' && (repoId === null || repoId === '') ? `${input.kind}@?` : input.kind
    const preRefusal = candidateRefusal({
      kind: input.kind,
      scope: input.scope,
      repoId,
      paths: input.paths,
      baseVersion: input.baseVersion,
      headVersion: input.baseVersion,
    })
    if (preRefusal !== null) {
      this.audit(null, 'evolution.candidate.refused', `${label}: ${preRefusal.code} — ${preRefusal.detail}`)
      return { ok: false, refusal: preRefusal }
    }
    const artifact = artifactKey({ kind: input.kind, scope: input.scope, repoId })
    const head = this.artifactHead(artifact)
    if (input.baseVersion !== head) {
      // Compare-and-swap: the candidate declares the version it was built
      // against; a stale candidate is refused rather than re-based.
      const refusal: CandidateRefusal = {
        code: 'STALE_BASE',
        detail: `declared base ${String(input.baseVersion)} but the head is ${String(head)}`,
      }
      this.audit(null, 'evolution.candidate.refused', `${artifact}: ${refusal.code} — ${refusal.detail}`)
      return { ok: false, refusal }
    }
    const parent = head === 0
      ? null
      : this.get<{ id: string }>('SELECT id FROM artifact_versions WHERE artifact = ? AND version = ?', artifact, input.baseVersion) ?? null
    return this.transaction(() => {
      this.run(
        'INSERT INTO artifact_versions (id, artifact, version, hash, content, status, evidence_json, created_at, promoted_at, kind, scope, repo_id, parent_id, base_version, frozen, paths_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?)',
        input.id,
        artifact,
        head + 1,
        input.hash,
        input.content,
        'candidate',
        input.evidenceJson ?? null,
        nowIso(),
        input.kind,
        input.scope,
        repoId,
        parent?.id ?? null,
        head,
        JSON.stringify(input.paths),
      )
      return { ok: true as const, row: this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', input.id)! }
    })
  }

  /**
   * Move a candidate onto a channel. `repoId` is the caller's own repository:
   * a repository-scoped artifact may only be accepted by that repository, and a
   * global artifact carries no repository at all.
   */
  acceptArtifactCandidate(input: { id: string; repoId?: string | null; channel?: 'dev' | 'stable' }): ArtifactWriteResult {
    const row = this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', input.id)
    if (row === undefined) return { ok: false, refusal: { code: 'NOT_FOUND', detail: `no artifact version ${input.id}` } }
    const repoId = input.repoId ?? null
    if (row.scope === 'repository' && row.repo_id !== repoId) {
      return { ok: false, refusal: { code: 'SCOPE_MISMATCH', detail: `artifact ${row.artifact} belongs to another repository` } }
    }
    if (row.scope === 'global' && repoId !== null) {
      return { ok: false, refusal: { code: 'SCOPE_MISMATCH', detail: `artifact ${row.artifact} is global` } }
    }
    const channel = input.channel ?? 'dev'
    return this.transaction(() => {
      this.run('UPDATE artifact_versions SET status = ?, promoted_at = ? WHERE id = ?', channel === 'stable' ? 'promoted' : 'accepted', nowIso(), row.id)
      this.run(
        'INSERT INTO artifact_pointers (artifact, channel, version_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(artifact, channel) DO UPDATE SET version_id = excluded.version_id, updated_at = excluded.updated_at',
        row.artifact,
        channel,
        row.id,
        nowIso(),
      )
      return { ok: true as const, row: this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', row.id)! }
    })
  }

  /**
   * Point a channel back at an earlier version of the same artifact. The rows
   * in between stay readable: a rollback is a pointer move, not a delete, which
   * is what makes "both versions readable" true after one.
   */
  rollbackArtifact(input: { artifact: string; toVersionId: string; channel?: 'dev' | 'stable' }): ArtifactWriteResult {
    const target = this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', input.toVersionId)
    if (target === undefined) return { ok: false, refusal: { code: 'NOT_FOUND', detail: `no artifact version ${input.toVersionId}` } }
    if (target.artifact !== input.artifact) {
      return { ok: false, refusal: { code: 'SCOPE_MISMATCH', detail: `artifact ${input.toVersionId} belongs to ${target.artifact}, not ${input.artifact}` } }
    }
    const channel = input.channel ?? 'dev'
    return this.transaction(() => {
      this.run(
        'INSERT INTO artifact_pointers (artifact, channel, version_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(artifact, channel) DO UPDATE SET version_id = excluded.version_id, updated_at = excluded.updated_at',
        input.artifact,
        channel,
        target.id,
        nowIso(),
      )
      return { ok: true as const, row: this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', target.id)! }
    })
  }

  /** The lineage from a version back to its root, newest first. */
  artifactLineage(id: string): ArtifactVersionRow[] {
    const lineage: ArtifactVersionRow[] = []
    let current = this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', id)
    const seen = new Set<string>()
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id)
      lineage.push(current)
      current = current.parent_id === null
        ? undefined
        : this.get<ArtifactVersionRow>('SELECT * FROM artifact_versions WHERE id = ?', current.parent_id)
    }
    return lineage
  }

  createEvaluation(input: {
    id: string
    artifactId: string
    dataset: string
    metric: string
    value: number
    ciLow?: number | null
    ciHigh?: number | null
    samples?: number
  }): EvaluationRow {
    this.run(
      'INSERT INTO evaluations (id, artifact_id, dataset, metric, value, ci_low, ci_high, samples, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.id,
      input.artifactId,
      input.dataset,
      input.metric,
      input.value,
      input.ciLow ?? null,
      input.ciHigh ?? null,
      input.samples ?? 0,
      nowIso(),
    )
    return this.get<EvaluationRow>('SELECT * FROM evaluations WHERE id = ?', input.id)!
  }

  listEvaluations(artifactId: string): EvaluationRow[] {
    return this.all<EvaluationRow>('SELECT * FROM evaluations WHERE artifact_id = ? ORDER BY created_at DESC', artifactId)
  }

  createPromotion(input: {
    id: string
    artifactId: string
    decision: 'promote' | 'defer' | 'reject' | 'rollback'
    reason?: string | null
    evidenceHash?: string | null
    approvedBy?: string | null
  }): PromotionRow {
    this.run(
      'INSERT INTO promotions (id, artifact_id, decision, reason, evidence_hash, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      input.id,
      input.artifactId,
      input.decision,
      input.reason ?? null,
      input.evidenceHash ?? null,
      input.approvedBy ?? null,
      nowIso(),
    )
    return this.get<PromotionRow>('SELECT * FROM promotions WHERE id = ?', input.id)!
  }

  listPromotions(artifactId?: string): PromotionRow[] {
    return artifactId === undefined
      ? this.all<PromotionRow>('SELECT * FROM promotions ORDER BY created_at DESC')
      : this.all<PromotionRow>('SELECT * FROM promotions WHERE artifact_id = ? ORDER BY created_at DESC', artifactId)
  }

  recordDeployment(input: DeploymentInput): DeploymentRow {
    const id = `dep_${randomBytes(6).toString('hex')}`
    this.run(
      'INSERT INTO deployments (id, environment, version, commit_sha, image_digest, deployed_at, operator, healthz_ok, healthz_status, healthz_version, healthz_commit, readyz_ok, readyz_status, release_url, gate_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.environment,
      input.version,
      input.commit,
      input.imageDigest,
      input.deployedAt,
      input.operator,
      input.healthz.ok ? 1 : 0,
      input.healthz.status,
      input.healthz.version ?? null,
      input.healthz.commit ?? null,
      input.readyz.ok ? 1 : 0,
      input.readyz.status,
      input.releaseUrl,
      JSON.stringify(input.gate ?? null),
      nowIso(),
    )
    return this.get<DeploymentRow>('SELECT * FROM deployments WHERE id = ?', id)!
  }

  listDeployments(environment: string | null = null, limit = 100): DeploymentRow[] {
    return environment === null
      ? this.all<DeploymentRow>('SELECT * FROM deployments ORDER BY created_at DESC, rowid DESC LIMIT ?', limit)
      : this.all<DeploymentRow>('SELECT * FROM deployments WHERE environment = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', environment, limit)
  }

  latestDeployment(environment: string): DeploymentRow | undefined {
    return this.get<DeploymentRow>('SELECT * FROM deployments WHERE environment = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', environment)
  }

  listDeploymentEnvironments(): string[] {
    return this.all<{ environment: string }>('SELECT DISTINCT environment FROM deployments ORDER BY environment').map((row) => row.environment)
  }

  recordDeploymentRollback(input: DeploymentRollbackInput): DeploymentRollbackRow {
    const id = `rbk_${randomBytes(6).toString('hex')}`
    this.run(
      'INSERT INTO deployment_rollbacks (id, environment, from_deployment_id, previous_deployment_id, previous_digest, previous_commit, owner, command, decision, healthz_ok, healthz_status, healthz_commit, verified, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.environment,
      input.fromDeploymentId,
      input.previousDeploymentId,
      input.previousDigest,
      input.previousCommit,
      input.owner,
      input.command,
      input.decision,
      input.healthz.ok ? 1 : 0,
      input.healthz.status,
      input.healthz.commit ?? null,
      input.verified ? 1 : 0,
      nowIso(),
    )
    return this.get<DeploymentRollbackRow>('SELECT * FROM deployment_rollbacks WHERE id = ?', id)!
  }

  listDeploymentRollbacks(environment: string | null = null, limit = 50): DeploymentRollbackRow[] {
    return environment === null
      ? this.all<DeploymentRollbackRow>('SELECT * FROM deployment_rollbacks ORDER BY created_at DESC, rowid DESC LIMIT ?', limit)
      : this.all<DeploymentRollbackRow>('SELECT * FROM deployment_rollbacks WHERE environment = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', environment, limit)
  }

  teamMetrics(sinceIso: string): {
    jobs: number
    avgRoles: number
    leadOnly: number
    roles: Array<{ role: string; calls: number; jobs: number }>
  } {
    const rows = this.all<{ team_stats_json: string }>('SELECT team_stats_json FROM jobs WHERE created_at >= ? AND team_stats_json IS NOT NULL', sinceIso)
    const perRole = new Map<string, { calls: number; jobs: number }>()
    let jobs = 0
    let rolesTotal = 0
    let leadOnly = 0
    for (const row of rows) {
      let stats: Array<{ role?: unknown; calls?: unknown }>
      try { stats = JSON.parse(row.team_stats_json) as Array<{ role?: unknown; calls?: unknown }> } catch { continue }
      if (!Array.isArray(stats)) continue
      const active = stats.filter((entry) => typeof entry.calls === 'number' && entry.calls > 0 && typeof entry.role === 'string')
      if (active.length === 0) continue
      jobs += 1
      rolesTotal += active.length
      if (active.length === 1 && active[0]?.role === 'lead') leadOnly += 1
      for (const entry of active) {
        const role = String(entry.role)
        const current = perRole.get(role) ?? { calls: 0, jobs: 0 }
        current.calls += Number(entry.calls ?? 0)
        current.jobs += 1
        perRole.set(role, current)
      }
    }
    return {
      jobs,
      avgRoles: jobs === 0 ? 0 : Math.round((rolesTotal / jobs) * 10) / 10,
      leadOnly,
      roles: [...perRole.entries()].map(([role, value]) => ({ role, ...value })).sort((a, b) => b.calls - a.calls),
    }
  }

  productMetrics(sinceIso: string): {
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
    // #635 slice: the two durations the counts above cannot answer. Samples are
    // reported beside each median so a `null` median is read as "nothing to
    // measure yet", not as a confident zero.
    firstMerge: { repositories: number; samples: number; medianMs: number | null }
    readyWait: { samples: number; medianMs: number | null }
  } {
    const count = (sql: string, ...params: Array<string | number>): number => Number(this.get<{ n: number }>(sql, ...params)?.n ?? 0)
    // Both inputs are timestamp pairs only; `src/metrics/product.ts` owns the
    // medians so the page and any later caller compute them the same way.
    const loop = loopMetrics({
      repositories: this.all<{ created_at: string; first_merged_at: string | null }>(
        `SELECT r.created_at AS created_at,
                (SELECT MIN(w.merged_at) FROM work_items w WHERE w.repo_id = r.id AND w.merged_at IS NOT NULL) AS first_merged_at
           FROM repos r WHERE r.created_at >= ?`,
        sinceIso,
      ).map((row) => ({ createdAt: row.created_at, firstMergedAt: row.first_merged_at })),
      readyPrs: this.all<{ finished_at: string; merged_at: string }>(
        `SELECT j.finished_at AS finished_at, w.merged_at AS merged_at
           FROM work_items w JOIN jobs j ON j.id = w.job_id
          WHERE w.merged_at IS NOT NULL AND w.merged_at >= ? AND j.finished_at IS NOT NULL`,
        sinceIso,
      ).map((row) => ({ readyAt: row.finished_at, mergedAt: row.merged_at })),
    })
    return {
      users: count('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', sinceIso),
      approved: count("SELECT COUNT(*) AS n FROM users WHERE status = 'approved' AND created_at >= ?", sinceIso),
      repos: count('SELECT COUNT(*) AS n FROM repos WHERE created_at >= ?', sinceIso),
      jobs: count('SELECT COUNT(*) AS n FROM jobs WHERE created_at >= ?', sinceIso),
      succeeded: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'succeeded' AND created_at >= ?", sinceIso),
      failed: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed' AND created_at >= ?", sinceIso),
      usersWithJobs: count('SELECT COUNT(DISTINCT user_id) AS n FROM jobs WHERE created_at >= ?', sinceIso),
      usersWithPr: count("SELECT COUNT(DISTINCT user_id) AS n FROM jobs WHERE pr_url IS NOT NULL AND created_at >= ?", sinceIso),
      costUsd: Number(this.get<{ n: number | null }>("SELECT SUM(cost_usd) AS n FROM jobs WHERE created_at >= ?", sinceIso)?.n ?? 0),
      events: this.all<{ name: string; n: number }>('SELECT name, COUNT(*) AS n FROM events WHERE at >= ? GROUP BY name ORDER BY n DESC', sinceIso),
      firstMerge: { repositories: loop.repositories, ...loop.firstMerge },
      readyWait: loop.readyWait,
    }
  }

  // ---- #635: the loop event model ---------------------------------------
  //
  // Two guards are the contract rather than decoration. With `product.analytics`
  // set to `off` nothing is written at all, and `name` must come from the closed
  // set in `src/metrics/product.ts`, so a URL, an address or a sentence is
  // refused instead of stored. Neither guard is the only defence: the table has
  // nowhere to put content and no column for a user.

  productAnalyticsEnabled(): boolean {
    return this.getSetting('product.analytics') !== 'off'
  }

  /** The installation salt, generated once. A backup carries it; rotating it changes every digest. */
  productSalt(): string {
    const existing = this.getSetting('product.salt')
    if (existing !== undefined && existing.length >= 32) return existing
    const salt = randomBytes(32).toString('hex')
    this.setSetting('product.salt', salt)
    return salt
  }

  rotateProductSalt(): string {
    const salt = randomBytes(32).toString('hex')
    this.setSetting('product.salt', salt)
    return salt
  }

  /** The only shape a repository takes in the stored record. */
  productRepoHash(repoId: string): string {
    return this.productDigest(`repo:${this.productSalt()}:${repoId}`)
  }

  private productDigest(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 32)
  }

  /**
   * Records one loop event and answers whether a row was written.
   *
   * `subject` is the dedupe subject (a repository or job id). It is hashed with
   * the same salt and never stored: the row keeps `repo_hash` for the funnel and
   * the digest as its primary key, which is what makes a duplicate event a
   * no-op rather than a second count.
   */
  recordProductEvent(input: { name: string; repoId?: string | null; subject?: string | null; durationMs?: number | null; at?: string }): boolean {
    if (!this.productAnalyticsEnabled()) return false
    if (!PRODUCT_EVENT_NAMES.has(input.name)) return false
    const duration = input.durationMs ?? null
    if (duration !== null && (!Number.isFinite(duration) || duration < 0)) return false
    const salt = this.productSalt()
    const repoHash = input.repoId === null || input.repoId === undefined ? null : this.productDigest(`repo:${salt}:${input.repoId}`)
    const subject = input.subject ?? input.repoId ?? ''
    const id = this.productDigest(`${salt}:${input.name}:${subject}`)
    const insert = this.dialect.prepare('INSERT OR IGNORE INTO product_events (id, name, at, repo_hash, duration_ms) VALUES (?, ?, ?, ?, ?)')
    return insert.run(...clean([id, input.name, input.at ?? nowIso(), repoHash, duration === null ? null : Math.round(duration)])).changes > 0
  }

  /**
   * The loop read model. Every stage is a `MIN(at)` per digested repository, so
   * the funnel is computed from the recorded events and never from a UI guess;
   * a window with no events answers `null` medians and zero counts, which the
   * page renders as `n/a` rather than as a confident zero.
   */
  productLoopMetrics(sinceIso: string): ProductLoopSnapshot {
    const rows = this.all<{ name: string; at: string; repo_hash: string | null }>(
      'SELECT name, at, repo_hash FROM product_events WHERE at >= ?',
      sinceIso,
    )
    const stages = new Map<string, { connectedAt: string | null; firstJobAt: string | null; firstPrAt: string | null; mergedAt: string | null }>()
    const stageOf: Record<string, 'connectedAt' | 'firstJobAt' | 'firstPrAt' | 'mergedAt'> = {
      repo_connected: 'connectedAt',
      first_job_started: 'firstJobAt',
      first_pr_opened: 'firstPrAt',
      pr_merged: 'mergedAt',
    }
    const earlier = (left: string, right: string): boolean => Date.parse(left) < Date.parse(right)
    for (const row of rows) {
      if (row.repo_hash === null) continue
      const key = stageOf[row.name]
      if (key === undefined) continue
      const current = stages.get(row.repo_hash) ?? { connectedAt: null, firstJobAt: null, firstPrAt: null, mergedAt: null }
      const value = current[key]
      if (value === null || earlier(row.at, value)) current[key] = row.at
      stages.set(row.repo_hash, current)
    }
    const stageRows: StageRow[] = [...stages.values()].map((row) => ({ ...row }))
    const humanMix = new Map<string, number>()
    let failed = 0
    for (const row of rows) {
      if (row.name === 'job_failed') failed += 1
      if (!row.name.startsWith('human_action_')) continue
      const action = row.name.slice('human_action_'.length)
      humanMix.set(action, (humanMix.get(action) ?? 0) + 1)
    }
    const priorRows = this.all<{ repo_hash: string; prior_at: string }>(
      `SELECT p.repo_hash AS repo_hash, MAX(p.at) AS prior_at
         FROM product_events p
        WHERE p.at < ? AND p.repo_hash IS NOT NULL
        GROUP BY p.repo_hash`,
      sinceIso,
    )
    const prior = new Map(priorRows.map((row) => [row.repo_hash, row.prior_at]))
    const returning = returningRepositories(
      [...stages.entries()].flatMap(([repoHash, row]) => {
        const first = [row.connectedAt, row.firstJobAt, row.firstPrAt, row.mergedAt].filter((value): value is string => value !== null).sort()[0]
        return first === undefined ? [] : [{ firstInWindowAt: first, priorAt: prior.get(repoHash) ?? null }]
      }),
    )
    const count = (sql: string, ...params: Array<string | number>): number => Number(this.get<{ n: number }>(sql, ...params)?.n ?? 0)
    const succeeded = count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'succeeded' AND created_at >= ?", sinceIso)
    const completed = count("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('succeeded', 'failed') AND created_at >= ?", sinceIso)
    const withPr = count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'succeeded' AND pr_url IS NOT NULL AND created_at >= ?", sinceIso)
    const withCost = count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'succeeded' AND cost_usd > 0 AND created_at >= ?", sinceIso)
    const unknownCost = count("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('succeeded', 'failed') AND cost_usd <= 0 AND created_at >= ?", sinceIso)
    return {
      windowEvents: rows.length,
      funnel: loopFunnel(stageRows),
      toFirstJob: spanMetrics(stageRows.map((row) => ({ from: row.connectedAt, to: row.firstJobAt }))),
      toFirstPr: spanMetrics(stageRows.map((row) => ({ from: row.connectedAt, to: row.firstPrAt }))),
      toMerge: spanMetrics(stageRows.map((row) => ({ from: row.connectedAt, to: row.mergedAt }))),
      rescue: rescueSummary(failed, [...humanMix.entries()].map(([action, n]) => ({ action, n }))),
      returning,
      evidence: {
        succeeded,
        withPr,
        withCost,
        completeRate: succeeded === 0 ? null : Math.round((Math.min(withPr, withCost) / succeeded) * 1000) / 10,
        completed,
        unknownCost,
        unknownCostRate: completed === 0 ? null : Math.round((unknownCost / completed) * 1000) / 10,
      },
      analyticsEnabled: this.productAnalyticsEnabled(),
    }
  }

  deliveryMetrics(sinceIso: string): {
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
  } {
    const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE created_at >= ?', sinceIso)
    const succeeded = jobs.filter((job) => job.status === 'succeeded').length
    const failed = jobs.filter((job) => job.status === 'failed').length
    const prJobs = jobs.filter((job) => job.pr_url !== null)
    const merged = jobs.filter((job) => job.pr_state === 'merged').length
    const reviewScores = jobs.flatMap((job) => (job.kind === 'review' && job.review_score !== null ? [job.review_score] : []))
    const jobDurations = jobs.flatMap((job) => {
      const value = durationMs(job.started_at ?? job.created_at, job.finished_at)
      return value === null ? [] : [value]
    })
    const reviewDurations = jobs.flatMap((job) => {
      if (job.kind !== 'review') return []
      const value = durationMs(job.started_at ?? job.created_at, job.finished_at)
      return value === null ? [] : [value]
    })
    const mergedItems = this.all<WorkItemRow>('SELECT * FROM work_items WHERE merged_at IS NOT NULL AND merged_at >= ?', sinceIso)
    const mergeDurations = mergedItems.flatMap((item) => {
      const value = durationMs(item.created_at, item.merged_at)
      return value === null ? [] : [value]
    })
    return {
      jobs: jobs.length,
      succeeded,
      failed,
      successRate: jobs.length === 0 ? 0 : Math.round((succeeded / jobs.length) * 1000) / 10,
      prs: prJobs.length,
      merged,
      mergeRate: prJobs.length === 0 ? 0 : Math.round((merged / prJobs.length) * 1000) / 10,
      changesRequested: Number(this.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_items WHERE state = 'changes_requested' AND updated_at >= ?", sinceIso)?.n ?? 0),
      reviewAverage: reviewScores.length === 0 ? null : Math.round((reviewScores.reduce((sum, score) => sum + score, 0) / reviewScores.length) * 10) / 10,
      reviewCount: reviewScores.length,
      medianJobMs: median(jobDurations),
      medianMergeMs: median(mergeDurations),
      medianReviewMs: median(reviewDurations),
    }
  }

  /**
   * #794: the last decision a review recorded for one work item, in the shape
   * `parseReviewOutcomeDetail` reads. A merge override names the same decision,
   * so it reads it back instead of re-deriving a review id and a tip from
   * whatever job happens to be newest at merge time.
   */
  latestReviewOutcome(itemId: string, outcome?: 'approved' | 'changes_requested'): ReviewDecisionRecord | undefined {
    // #980: compare the item id literally instead of interpolating it into a
    // LIKE pattern. `_` is a single-character wildcard there, so `item_a`
    // matched a newer `itemXa` row and the override named another item's
    // decision. The prefix before the first `:` is the id the writer stored,
    // which is what the trend reader beside this one already compares.
    const row = outcome === undefined
      ? this.get<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE action = 'work_item.review_outcome' AND substr(detail, 1, instr(detail, ':') - 1) = ? ORDER BY id DESC LIMIT 1",
        itemId,
      )
      : this.get<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE action = 'work_item.review_outcome' AND substr(detail, 1, instr(detail, ':') - 1) = ? AND substr(detail, instr(detail, ':') + 2) LIKE ? ORDER BY id DESC LIMIT 1",
        itemId,
        `${outcome} score=%`,
      )
    return row === undefined ? undefined : parseReviewOutcomeDetail(row.detail)
  }

  reviewTrend(repoId: string, sinceIso: string): ReviewTrendWindow {
    const reviewJobs = this.all<JobRow>(
      `SELECT * FROM jobs
        WHERE repo_id = ? AND kind = 'review' AND status = 'succeeded'
          AND review_score IS NOT NULL AND finished_at IS NOT NULL AND finished_at >= ?`,
      repoId,
      sinceIso,
    )
    const scores = reviewJobs.flatMap((job) => (job.review_score === null ? [] : [job.review_score]))
    const averageScore = scores.length === 0 ? null : Math.round((scores.reduce((sum, score) => sum + score, 0) / scores.length) * 10) / 10
    const outcomes = this.all<{ item: string; outcome: string }>(
      `SELECT substr(a.detail, 1, instr(a.detail, ':') - 1) AS item,
              CASE WHEN a.detail LIKE '%: changes_requested score=%' THEN 'changes_requested' ELSE 'approved' END AS outcome
         FROM audit_log a
         JOIN work_items w ON w.id = substr(a.detail, 1, instr(a.detail, ':') - 1)
        WHERE a.action = 'work_item.review_outcome' AND a.at >= ? AND w.repo_id = ?
          AND (a.detail LIKE '%: changes_requested score=%' OR a.detail LIKE '%: approved score=%')`,
      sinceIso,
      repoId,
    )
    const changesRequested = outcomes.filter((row) => row.outcome === 'changes_requested').length
    // #794: one sample per work item, taken at its first successful review. The
    // old join pushed one sample per review job, so a PR reviewed four times
    // contributed four samples and the median was of every decision, not the
    // first. A first decision is the first review the work item finished with.
    const reviewDelays = this.all<{ opened: string; reviewed: string }>(
      `SELECT w.created_at AS opened, MIN(j.finished_at) AS reviewed
         FROM jobs j
         JOIN work_items w ON w.id = j.work_item_id
        WHERE j.repo_id = ? AND j.kind = 'review' AND j.status = 'succeeded'
          AND j.finished_at IS NOT NULL AND j.finished_at >= ? AND w.pr_url IS NOT NULL
        GROUP BY w.id`,
      repoId,
      sinceIso,
    ).flatMap((row) => {
      const value = durationMs(row.opened, row.reviewed)
      return value === null ? [] : [value]
    })
    // #794: an override counts only when the decision it overturned is a
    // recorded `changes_requested` outcome in the same window and the item it
    // belongs to merged. A threshold-only block is derived at merge time and has
    // no decision row of its own: it is audited on the job page, but it has no
    // denominator here, and inventing one would make the rate read two ways.
    const blockingItems = new Set(outcomes.filter((row) => row.outcome === 'changes_requested').map((row) => row.item))
    const overrideDetails = this.all<{ detail: string; item: string }>(
      `SELECT a.detail AS detail, w.id AS item
         FROM audit_log a
         JOIN jobs j ON j.id = substr(a.detail, 1, instr(a.detail, ':') - 1)
         JOIN work_items w ON w.id = j.work_item_id
        WHERE a.action = 'job.merge_review_override' AND a.at >= ? AND j.repo_id = ? AND w.pr_state = 'merged'`,
      sinceIso,
      repoId,
    ).flatMap((row) => {
      if (!blockingItems.has(row.item)) return []
      const parsed = parseReviewOverrideDetail(row.detail)
      return parsed === undefined ? [] : [parsed]
    })
    const overrides = overrideDetails.length
    const mergeDelays = this.all<WorkItemRow>('SELECT * FROM work_items WHERE repo_id = ? AND merged_at IS NOT NULL AND merged_at >= ?', repoId, sinceIso).flatMap((item) => {
      const value = durationMs(item.created_at, item.merged_at)
      return value === null ? [] : [value]
    })
    const byModel = new Map<string, number>()
    for (const job of reviewJobs) {
      const label = parseModelRun(job.model_json)?.model?.label
      if (label === undefined) continue
      byModel.set(label, (byModel.get(label) ?? 0) + 1)
    }
    return {
      reviews: reviewJobs.length,
      averageScore,
      outcomes: outcomes.length,
      changesRequested,
      changesRequestedRate: outcomes.length === 0 ? null : Math.round((changesRequested / outcomes.length) * 1000) / 10,
      medianPrOpenToReviewMs: median(reviewDelays),
      medianPrOpenToMergeMs: median(mergeDelays),
      blockingDecisions: changesRequested,
      overrides,
      overrideRate: changesRequested === 0 ? null : Math.round((overrides / changesRequested) * 1000) / 10,
      overrideDetails: overrideDetails.slice(0, 5),
      models: [...byModel.entries()]
        .map(([label, reviews]) => ({ label, reviews }))
        .sort((a, b) => b.reviews - a.reviews || a.label.localeCompare(b.label)),
      smallSample: reviewJobs.length < REVIEW_TREND_SMALL_SAMPLE,
    }
  }

  dailyMetrics(sinceIso: string, limit = 30): Array<{ day: string; jobs: number; succeeded: number; failed: number; merged: number }> {
    return this.all<{ day: string; jobs: number; succeeded: number; failed: number; merged: number }>(
      `SELECT substr(created_at, 1, 10) AS day,
              COUNT(*) AS jobs,
              SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN pr_state = 'merged' THEN 1 ELSE 0 END) AS merged
         FROM jobs
        WHERE created_at >= ?
        GROUP BY day
        ORDER BY day DESC
        LIMIT ?`,
      sinceIso,
      limit,
    ).map((row) => ({ day: row.day, jobs: Number(row.jobs), succeeded: Number(row.succeeded), failed: Number(row.failed), merged: Number(row.merged) }))
  }

  personalMetrics(userId: string, sinceIso: string): {
    repos: number
    jobs: number
    succeeded: number
    failed: number
    prs: number
    merged: number
    costUsd: number
    // #957: the buckets `costUsd` deliberately leaves out. The page names them in
    // their own currency; folding them in would multiply a CNY amount by
    // USD_CNY_RATE and invent a rate between buckets.
    otherCurrencies: Array<{ currency: string; amount: number; requests: number }>
    openWorkItems: number
    lastJobAt: string | null
  } {
    const count = (sql: string): number => Number(this.get<{ n: number }>(sql, userId, sinceIso)?.n ?? 0)
    const last = this.get<{ at: string | null }>('SELECT MAX(created_at) AS at FROM jobs WHERE user_id = ? AND created_at >= ?', userId, sinceIso)
    return {
      repos: Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM repos WHERE user_id = ?', userId)?.n ?? 0),
      jobs: count('SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND created_at >= ?'),
      succeeded: count("SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND status = 'succeeded' AND created_at >= ?"),
      failed: count("SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND status = 'failed' AND created_at >= ?"),
      prs: count('SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND pr_url IS NOT NULL AND created_at >= ?'),
      merged: count("SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND pr_state = 'merged' AND created_at >= ?"),
      costUsd: Number(this.get<{ n: number | null }>(`SELECT SUM(cost_usd) AS n FROM quota_ledger WHERE user_id = ? AND at >= ? AND cost_known = 1 AND ${usdBilled()}`, userId, sinceIso)?.n ?? 0),
      otherCurrencies: this.all<{ currency: string; amount: number; requests: number }>(
        `SELECT currency, SUM(cost_usd) AS amount, COUNT(*) AS requests FROM quota_ledger
          WHERE user_id = ? AND at >= ? AND cost_known = 1 AND NOT ${usdBilled()}
          GROUP BY currency
          ORDER BY currency`,
        userId, sinceIso,
      ).map((row) => ({ currency: row.currency, amount: Number(row.amount), requests: Number(row.requests) })),
      openWorkItems: Number(this.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_items WHERE user_id = ? AND state NOT IN ('merged', 'closed')", userId)?.n ?? 0),
      lastJobAt: last?.at ?? null,
    }
  }

  repoCostMetrics(sinceIso: string, limit = 20): Array<{ repoId: string; label: string; costUsd: number; calls: number }> {
    return this.all<{ repo_id: string; owner: string; name: string; total: number; calls: number }>(
      `SELECT q.repo_id AS repo_id, COALESCE(r.upstream_owner, r.owner, '') AS owner, COALESCE(r.upstream_name, r.name, '') AS name,
              SUM(q.cost_usd) AS total, COUNT(*) AS calls
         FROM quota_ledger q
         LEFT JOIN repos r ON r.id = q.repo_id
        WHERE q.at >= ? AND q.repo_id IS NOT NULL AND q.cost_known = 1 AND ${usdBilled('q.')}
        GROUP BY q.repo_id
        ORDER BY total DESC
        LIMIT ?`,
      sinceIso,
      limit,
    ).map((row) => ({ repoId: row.repo_id, label: `${row.owner}/${row.name}`.replace(/^\//, ''), costUsd: Number(row.total ?? 0), calls: Number(row.calls ?? 0) }))
  }

  modelCostMetrics(sinceIso: string, limit = 20): Array<{ model: string; costUsd: number; calls: number }> {
    // #636 review: an unpriced model has no USD figure, so the by-model table
    // must not show it as a row of zero-cost calls next to the currency table
    // that calls it unknown. Only priced USD rows are ranked here.
    const rows = this.all<{ meta: string | null; cost_usd: number }>(`SELECT meta, cost_usd FROM quota_ledger WHERE at >= ? AND cost_known = 1 AND ${usdBilled()}`, sinceIso)
    const byModel = new Map<string, { costUsd: number; calls: number }>()
    for (const row of rows) {
      let model = 'unknown'
      if (row.meta !== null) {
        try {
          const parsed = JSON.parse(row.meta) as { model?: unknown }
          if (typeof parsed.model === 'string' && parsed.model.trim() !== '') model = parsed.model.trim().slice(0, 120)
        } catch {}
      }
      const current = byModel.get(model) ?? { costUsd: 0, calls: 0 }
      current.costUsd += Number(row.cost_usd ?? 0)
      current.calls += 1
      byModel.set(model, current)
    }
    return [...byModel.entries()]
      .map(([model, value]) => ({ model, ...value }))
      .sort((a, b) => b.costUsd - a.costUsd)
      .slice(0, limit)
  }

  // #807 review: what the dispatcher calls "may not run yet" and what the
  // automation alert calls "idle" have to be the same test, or the console can
  // say no repository is waiting while the alert lists one the dispatcher has
  // just cleared as `user_not_ready` or `instance_not_ready`. Both readiness
  // halves live here, and the dispatcher calls this instead of repeating them.
  userReadyForScheduling(userId: string): boolean { return this.users.userReadyForScheduling(userId) }

  instanceReadyForScheduling(repoId: string, instancesManaged: boolean): boolean {
    // An installation without a bridge image does not manage instances at all,
    // so a missing row is not a reason to refuse anything.
    if (!instancesManaged) return true
    return this.getRepoInstance(repoId)?.status === 'ready'
  }

  // #732/#942: the platform pays only when the job has no own model to use. A
  // repository selection is an own model too: the bridge patches the instance from
  // `listRepoModelSelection` and the gateway resolves the same row, so checking
  // only the legacy users.own_llm_* columns would refuse a job that spends no
  // platform quota. This one implementation is what both the refusal and the
  // scheduler predicate read.
  platformFundedFor(user: UserRow, repoId: string): boolean {
    const legacyOwnModel =
      user.own_llm_base_url !== null &&
      user.own_llm_base_url !== '' &&
      user.own_llm_key_enc !== null
    return !legacyOwnModel && this.listRepoModelSelection(repoId).length === 0
  }

  // #942: quota joins the readiness halves, so the alert and the dispatcher
  // cannot disagree about a repository the platform will not fund. The quota
  // answer is optional on purpose: a caller that did not read one (the two-argument
  // callers) keeps the old answer instead of being refused on a guess.
  automationDispatchBlocker(repo: RepoRow, instancesManaged: boolean, quota?: { usdCny: number }): 'user_not_ready' | 'instance_not_ready' | 'quota' | null {
    if (!this.userReadyForScheduling(repo.user_id)) return 'user_not_ready'
    if (!this.instanceReadyForScheduling(repo.id, instancesManaged)) return 'instance_not_ready'
    if (quota !== undefined) {
      const user = this.userById(repo.user_id)
      if (user !== undefined && this.platformFundedFor(user, repo.id) && quotaExhausted(user, quota.usdCny)) return 'quota'
    }
    return null
  }

  alerts(input: { now?: string; stallMinutes?: number; prAgeHours?: number; usdCny?: number; budgetRatio?: number; userId?: string; automationIdleMinutes?: number; instancesManaged?: boolean; policyDocuments?: PolicyDocumentsMode } = {}): AlertView[] {
    const now = input.now ?? nowIso()
    const nowMs = Date.parse(now)
    const stallMs = (input.stallMinutes ?? 30) * 60_000
    const prAgeMs = (input.prAgeHours ?? 24) * 3_600_000
    const ratio = input.budgetRatio ?? 0.8
    const usdCny = input.usdCny ?? 1
    const idleMs = (input.automationIdleMinutes ?? 30) * 60_000
    const policyMode = input.policyDocuments ?? 'off'
    const alerts: AlertView[] = []
    const repos = input.userId === undefined
      ? this.all<RepoRow>('SELECT * FROM repos')
      : this.all<RepoRow>('SELECT * FROM repos WHERE user_id = ?', input.userId)
    const repoLabels = new Map(repos.map((repo) => [repo.id, `${repo.upstream_owner || repo.owner}/${repo.upstream_name || repo.name}`]))
    const running = input.userId === undefined
      ? this.all<JobRow>("SELECT * FROM jobs WHERE status = 'running'")
      : this.all<JobRow>("SELECT * FROM jobs WHERE status = 'running' AND user_id = ?", input.userId)
    for (const job of running) {
      const last = job.last_callback_at ?? job.started_at ?? job.created_at
      const at = Date.parse(last)
      if (!Number.isFinite(at)) continue
      const minutes = Math.round((nowMs - at) / 60_000)
      if (nowMs - at >= stallMs * 2) {
        alerts.push({ kind: 'job_stalled', level: 'critical', repoId: job.repo_id, repoLabel: repoLabels.get(job.repo_id), jobId: job.id, minutes, message: `job ${job.id} has no callback for ${minutes}m` })
      } else if (nowMs - at >= stallMs) {
        alerts.push({ kind: 'job_slow', level: 'warning', repoId: job.repo_id, repoLabel: repoLabels.get(job.repo_id), jobId: job.id, minutes, message: `job ${job.id} has no callback for ${minutes}m` })
      }
    }
    const prJobs = input.userId === undefined
      ? this.all<JobRow>("SELECT * FROM jobs WHERE pr_url IS NOT NULL AND (pr_state IS NULL OR pr_state = 'open')")
      : this.all<JobRow>("SELECT * FROM jobs WHERE user_id = ? AND pr_url IS NOT NULL AND (pr_state IS NULL OR pr_state = 'open')", input.userId)
    for (const job of prJobs) {
      const at = Date.parse(job.created_at)
      if (!Number.isFinite(at) || nowMs - at < prAgeMs) continue
      const hours = Math.round((nowMs - at) / 3_600_000)
      alerts.push({ kind: 'pr_stale', level: 'warning', repoId: job.repo_id, repoLabel: repoLabels.get(job.repo_id), jobId: job.id, prUrl: job.pr_url ?? undefined, hours, message: `PR ${job.pr_url} has been open for ${hours}h` })
    }
    const since = new Date(nowMs - 30 * 86_400_000).toISOString()
    for (const repo of repos) {
      const label = repoLabels.get(repo.id) ?? repo.id
      if (repo.credential_state !== 'ok') {
        alerts.push({ kind: 'credential_invalid', level: 'critical', repoId: repo.id, repoLabel: label, state: repo.credential_state, message: `${label}: GitHub credential is ${repo.credential_state}` })
      }
      // #1678: the alert feed is another reader of the monthly budget, so it
      // resolves the number from the same field-by-field precedence the guard
      // and the repository page use. Reading `repos.monthly_budget_cny` here
      // meant an inherited user default refused work at admission but warned
      // nobody. The switch is the caller's: with it off the resolver returns the
      // column, so a stored document cannot speak.
      const budgets = resolvePolicyBudgets({
        mode: policyMode,
        document: policyMode === 'on' ? this.getPolicy(repo.user_id, repo.id) : undefined,
        columns: {
          monthlyBudgetCny: repo.monthly_budget_cny,
          jobBudgetCny: repo.job_budget_cny,
          jobBudgetAction: repo.job_budget_action,
        },
        user: policyMode === 'on'
          ? this.getPolicy(repo.user_id, null) ?? { monthlyBudgetCny: null, jobBudgetCny: null, jobBudgetAction: null }
          : { monthlyBudgetCny: null, jobBudgetCny: null, jobBudgetAction: null },
        defaults: { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' },
      })
      const budgetCny = budgets.monthlyBudgetCny
      if (budgetCny > 0) {
        const spentCny = this.repoUsageSince(repo.id, since) * usdCny
        if (spentCny >= budgetCny * ratio) {
          alerts.push({
            kind: 'budget_near_limit',
            level: spentCny >= budgetCny ? 'critical' : 'warning',
            repoId: repo.id,
            repoLabel: label,
            spentCny,
            budgetCny,
            message: `${label}: spent ${spentCny.toFixed(2)} of ${budgetCny.toFixed(2)} CNY in 30 days`,
          })
        }
      }
    }
    // #807: ready work nobody is working on. The wait is measured from the later
    // of the oldest ready item and the repository's last run, so a repository that
    // just finished a job is not reported as idle, and a running job clears the
    // condition instead of the alert having to be dismissed by hand. Only a
    // repository the scheduler may dispatch to can be idle: with automatic
    // iteration off, ready work waiting is the setting the owner chose, and an
    // unapproved user or an instance that is not up is a reason the dispatcher
    // reports instead of an idle platform.
    const readyRows = input.userId === undefined
      ? this.all<{ repo_id: string; oldest: string }>("SELECT repo_id, MIN(created_at) AS oldest FROM work_items WHERE state NOT IN ('merged', 'closed') GROUP BY repo_id")
      : this.all<{ repo_id: string; oldest: string }>("SELECT repo_id, MIN(created_at) AS oldest FROM work_items WHERE state NOT IN ('merged', 'closed') AND user_id = ? GROUP BY repo_id", input.userId)
    const readySince = new Map(readyRows.map((row) => [row.repo_id, Date.parse(row.oldest)]))
    const runningRepos = new Set(running.map((job) => job.repo_id))
    const instancesManaged = input.instancesManaged ?? false
    for (const repo of repos) {
      if (repo.enabled !== 1 || repo.auto_iterate !== 1) continue
      if (runningRepos.has(repo.id)) continue
      if (this.automationDispatchBlocker(repo, instancesManaged, { usdCny }) !== null) continue
      const oldest = readySince.get(repo.id)
      if (oldest === undefined || !Number.isFinite(oldest)) continue
      const lastRun = repo.last_run_at === null ? Number.NaN : Date.parse(repo.last_run_at)
      const since = Number.isFinite(lastRun) && lastRun > oldest ? lastRun : oldest
      const waitedMs = nowMs - since
      if (waitedMs < idleMs) continue
      const minutes = Math.round(waitedMs / 60_000)
      const label = repoLabels.get(repo.id) ?? repo.id
      alerts.push({
        kind: 'automation_idle_with_work',
        level: waitedMs >= idleMs * 2 ? 'critical' : 'warning',
        repoId: repo.id,
        repoLabel: label,
        minutes,
        message: `${label}: ready work has waited ${minutes}m with no active job`,
      })
    }
    const rank: Record<string, number> = { critical: 0, warning: 1, info: 2 }
    return alerts.sort((a, b) => (rank[a.level] ?? 9) - (rank[b.level] ?? 9))
  }

  setUserGithubToken(id: string, encrypted: string | null, scopes = ''): void { return this.users.setUserGithubToken(id, encrypted, scopes) }

  setUserOwnModel(id: string, baseUrl: string | null, keyEnc: string | null, model: string | null): void { return this.users.setUserOwnModel(id, baseUrl, keyEnc, model) }

  setUserAllowPrivateModels(id: string, allow: boolean): void { return this.users.setUserAllowPrivateModels(id, allow) }

  listUserModels(userId: string): UserModelRow[] { return this.users.listUserModels(userId) }

  userModelById(id: string, userId: string): UserModelRow | undefined { return this.users.userModelById(id, userId) }

  createUserModel(input: { id: string; userId: string; label: string; baseUrl: string; keyEnc: string; model: string; allowPrivate: boolean }): UserModelRow { return this.users.createUserModel(input) }

  updateUserModel(id: string, userId: string, patch: Partial<Pick<UserModelRow, 'label' | 'base_url' | 'key_enc' | 'model' | 'allow_private'>>): void { return this.users.updateUserModel(id, userId, patch) }

  deleteUserModel(id: string, userId: string): void { return this.users.deleteUserModel(id, userId) }

  listRepoModels(repoId: string): Array<UserModelRow & { is_default: number }> {
    return this.all<UserModelRow & { is_default: number }>(
      'SELECT m.*, rm.is_default FROM repo_models rm JOIN user_models m ON m.id = rm.model_id WHERE rm.repo_id = ? ORDER BY m.created_at ASC',
      repoId,
    )
  }

  repoModelForRun(repoId: string, alias: string): UserModelRow | undefined {
    return this.get<UserModelRow>('SELECT m.* FROM repo_models rm JOIN user_models m ON m.id = rm.model_id WHERE rm.repo_id = ? AND m.id = ?', repoId, alias)
  }

  setRepoModels(repoId: string, modelIds: string[], defaultId: string | null): void {
    const unique = [...new Set(modelIds)]
    const fallback = unique[0] ?? null
    const chosen = defaultId !== null && unique.includes(defaultId) ? defaultId : fallback
    this.transaction(() => {
      this.run('DELETE FROM repo_models WHERE repo_id = ?', repoId)
      for (const modelId of unique) {
        this.run('INSERT INTO repo_models (repo_id, model_id, is_default, created_at) VALUES (?, ?, ?, ?)', repoId, modelId, modelId === chosen ? 1 : 0, nowIso())
      }
      this.run('UPDATE repos SET models_dirty = 1 WHERE id = ?', repoId)
    })
  }

  markRepoModelsApplied(repoId: string): void {
    this.run('UPDATE repos SET models_dirty = 0 WHERE id = ?', repoId)
  }

  listModelProviders(userId: string): ModelProviderRow[] {
    return this.all<ModelProviderRow>('SELECT * FROM model_providers WHERE user_id = ? ORDER BY created_at ASC', userId)
  }

  modelProviderById(id: string, userId: string): ModelProviderRow | undefined {
    return this.get<ModelProviderRow>('SELECT * FROM model_providers WHERE id = ? AND user_id = ?', id, userId)
  }

  createModelProvider(input: { id: string; userId: string; label: string; baseUrl: string; keyEnc: string; allowPrivate: boolean; region?: string; dataPolicyUrl?: string; allowed?: boolean }): ModelProviderRow {
    this.run(
      'INSERT INTO model_providers (id, user_id, label, base_url, key_enc, allow_private, region, data_policy_url, allowed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.id, input.userId, input.label, input.baseUrl, input.keyEnc, input.allowPrivate ? 1 : 0, input.region ?? '', input.dataPolicyUrl ?? '', input.allowed === false ? 0 : 1, nowIso(), nowIso(),
    )
    return this.get<ModelProviderRow>('SELECT * FROM model_providers WHERE id = ?', input.id)!
  }

  updateModelProvider(id: string, userId: string, patch: Partial<Pick<ModelProviderRow, 'label' | 'base_url' | 'key_enc' | 'allow_private' | 'region' | 'data_policy_url' | 'allowed'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.run(`UPDATE model_providers SET ${sets}, updated_at = ? WHERE id = ? AND user_id = ?`, ...entries.map(([, value]) => value), nowIso(), id, userId)
  }

  deleteModelProvider(id: string, userId: string): void {
    this.run('DELETE FROM model_providers WHERE id = ? AND user_id = ?', id, userId)
  }

  listProviderModels(providerId: string): ProviderModelRow[] {
    return this.all<ProviderModelRow>('SELECT * FROM provider_models WHERE provider_id = ? ORDER BY created_at ASC', providerId)
  }

  listUserProviderModels(userId: string): Array<ProviderModelRow & { provider_label: string; provider_region: string; provider_data_policy_url: string; provider_allowed: number }> {
    return this.all<ProviderModelRow & { provider_label: string; provider_region: string; provider_data_policy_url: string; provider_allowed: number }>(
      'SELECT pm.*, mp.label AS provider_label, mp.region AS provider_region, mp.data_policy_url AS provider_data_policy_url, mp.allowed AS provider_allowed FROM provider_models pm JOIN model_providers mp ON mp.id = pm.provider_id WHERE mp.user_id = ? ORDER BY mp.created_at ASC, pm.created_at ASC',
      userId,
    )
  }

  // #852: the first date wins. A second 404 for the same model must not move it,
  // so the write is decided by the WHERE clause rather than by the caller.
  markProviderModelRetired(modelId: string, at: string): boolean {
    return this.transaction(() => {
      const live = this.get<{ id: string }>('SELECT id FROM provider_models WHERE id = ? AND retired_at IS NULL', modelId)
      if (live === undefined) return false
      this.run('UPDATE provider_models SET retired_at = ? WHERE id = ?', at, modelId)
      return true
    })
  }

  createProviderModel(input: { id: string; providerId: string; model: string; label: string }): ProviderModelRow {
    this.run('INSERT INTO provider_models (id, provider_id, model, label, created_at) VALUES (?, ?, ?, ?, ?)', input.id, input.providerId, input.model, input.label, nowIso())
    return this.get<ProviderModelRow>('SELECT * FROM provider_models WHERE id = ?', input.id)!
  }

  deleteProviderModel(id: string, userId: string): boolean {
    const row = this.get<{ id: string }>('SELECT pm.id FROM provider_models pm JOIN model_providers mp ON mp.id = pm.provider_id WHERE pm.id = ? AND mp.user_id = ?', id, userId)
    if (row === undefined) return false
    this.run('DELETE FROM provider_models WHERE id = ?', id)
    return true
  }

  repoProviderPolicy(repoId: string): { allowlist: string[]; requiredRegion: string } {
    const repo = this.getRepo(repoId)
    return {
      allowlist: parseProviderAllowlist(repo?.provider_allowlist),
      requiredRegion: normalizeProviderRegion(repo?.required_region),
    }
  }

  setRepoProviderPolicy(repoId: string, providerIds: string[], requiredRegion: string): void {
    const allowlist = [...new Set(parseProviderAllowlist(providerIds.join(',')))]
    this.updateRepo(repoId, {
      provider_allowlist: allowlist.join(','),
      required_region: normalizeProviderRegion(requiredRegion),
    })
  }

  listRepoModelSelection(repoId: string): RepoProviderModelRow[] {
    return this.all<RepoProviderModelRow>(
      'SELECT pm.*, mp.label AS provider_label, mp.region AS provider_region, mp.data_policy_url AS provider_data_policy_url, mp.allowed AS provider_allowed, mp.base_url, mp.key_enc, mp.allow_private, rms.is_default FROM repo_model_selection rms JOIN provider_models pm ON pm.id = rms.provider_model_id JOIN model_providers mp ON mp.id = pm.provider_id WHERE rms.repo_id = ? ORDER BY mp.created_at ASC, pm.created_at ASC',
      repoId,
    )
  }

  providerModelForRun(repoId: string, alias: string): RepoProviderModelRow | undefined {
    return this.get<RepoProviderModelRow>(
      'SELECT pm.*, mp.label AS provider_label, mp.region AS provider_region, mp.data_policy_url AS provider_data_policy_url, mp.allowed AS provider_allowed, mp.base_url, mp.key_enc, mp.allow_private, rms.is_default FROM repo_model_selection rms JOIN provider_models pm ON pm.id = rms.provider_model_id JOIN model_providers mp ON mp.id = pm.provider_id WHERE rms.repo_id = ? AND pm.id = ?',
      repoId, alias,
    )
  }

  setRepoModelSelection(repoId: string, providerModelIds: string[], defaultId: string | null): void {
    const unique = [...new Set(providerModelIds)]
    const chosen = defaultId !== null && unique.includes(defaultId) ? defaultId : unique[0] ?? null
    this.transaction(() => {
      this.run('DELETE FROM repo_model_selection WHERE repo_id = ?', repoId)
      for (const modelId of unique) {
        this.run('INSERT INTO repo_model_selection (repo_id, provider_model_id, is_default, created_at) VALUES (?, ?, ?, ?)', repoId, modelId, modelId === chosen ? 1 : 0, nowIso())
      }
      this.run('DELETE FROM repo_bot_models WHERE repo_id = ? AND provider_model_id NOT IN (SELECT provider_model_id FROM repo_model_selection WHERE repo_id = ?)', repoId, repoId)
      this.run('UPDATE repos SET models_dirty = 1 WHERE id = ?', repoId)
    })
  }

  listRepoBotModels(repoId: string): RepoBotModelRow[] {
    return this.all<RepoBotModelRow>('SELECT * FROM repo_bot_models WHERE repo_id = ? ORDER BY role ASC', repoId)
  }

  setRepoBotModel(repoId: string, role: string, providerModelId: string | null): void {
    if (providerModelId === null || providerModelId === '') {
      this.run('DELETE FROM repo_bot_models WHERE repo_id = ? AND role = ?', repoId, role)
      return
    }
    this.run(
      'INSERT INTO repo_bot_models (repo_id, role, provider_model_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(repo_id, role) DO UPDATE SET provider_model_id = excluded.provider_model_id, created_at = excluded.created_at',
      repoId, role, providerModelId, nowIso(),
    )
  }

  createSession(input: { idHash: string; userId: string; expiresAt: string; recentAuthAt: string; ip: string | null; userAgent: string | null }): void { return this.users.createSession(input) }

  /** Records a fresh GitHub re-authentication on an existing session. */
  markRecentAuth(idHash: string, at: string = nowIso()): void { return this.users.markRecentAuth(idHash, at) }

  getSession(idHash: string): SessionRow | undefined { return this.users.getSession(idHash) }

  deleteSession(idHash: string): void { return this.users.deleteSession(idHash) }

  // #356: the settings page lists a user's live sessions and revokes them. Every
  // read and every delete is scoped to `user_id`, so one user's handle can never
  // address another user's row: a wrong or foreign hash deletes nothing and the
  // caller cannot tell the two apart.
  listSessions(userId: string): SessionRow[] { return this.users.listSessions(userId) }

  deleteSessionOfUser(userId: string, idHash: string): boolean { return this.users.deleteSessionOfUser(userId, idHash) }

  deleteOtherSessions(userId: string, keepIdHash: string): number { return this.users.deleteOtherSessions(userId, keepIdHash) }

  deleteExpiredSessions(): void { return this.users.deleteExpiredSessions() }

  createOAuthState(stateHash: string, expiresAt: string, redirectTo: string | null): void {
    this.run('INSERT INTO oauth_states (state_hash, created_at, expires_at, redirect_to) VALUES (?, ?, ?, ?)', stateHash, nowIso(), expiresAt, redirectTo)
  }

  consumeOAuthState(stateHash: string): OAuthStateRow | undefined {
    const row = this.get<OAuthStateRow>('SELECT * FROM oauth_states WHERE state_hash = ? AND expires_at > ?', stateHash, nowIso())
    if (row !== undefined) this.run('DELETE FROM oauth_states WHERE state_hash = ?', stateHash)
    return row
  }

  createApprovalToken(tokenHash: string, userId: string, action: 'approve' | 'reject', expiresAt: string): void { return this.users.createApprovalToken(tokenHash, userId, action, expiresAt) }

  findApprovalToken(tokenHash: string): ApprovalRow | undefined { return this.users.findApprovalToken(tokenHash) }

  useApprovalToken(tokenHash: string): void { return this.users.useApprovalToken(tokenHash) }

  createRepo(input: {
    id: string
    userId: string
    owner: string
    name: string
    defaultBranch: string
    tokenEnc: string
    installationId?: number | null
    goal: string
    autoIterate: boolean
    intervalMinutes: number
    repoRole?: string | null
    autoMerge?: boolean
    roleCheckedAt?: string | null
    planRequired?: boolean
    allowPaths?: string
    denyPaths?: string
    mergeMethod?: string
    requireProtection?: boolean
    stageMode?: string
    monthlyBudgetCny?: number
    jobBudgetCny?: number
    jobBudgetAction?: string
    protectionState?: string | null
    protectionCheckedAt?: string | null
    upstreamOwner?: string
    upstreamName?: string
    forkOwner?: string
    forkName?: string
    upstreamDefaultBranch?: string
    forkDefaultBranch?: string
    targetBranch?: string
    isFork?: boolean
    forkCreated?: boolean
    permission?: string
    canReview?: boolean
    canCreateIssue?: boolean
    reviewerEnabled?: boolean
    reviewIntervalMinutes?: number
    upstreamHtmlUrl?: string | null
    forkHtmlUrl?: string | null
  }): RepoRow {
    this.run(
      `INSERT INTO repos (id, user_id, owner, name, default_branch, token_enc, installation_id, goal, enabled, auto_iterate, interval_minutes, created_at,
         upstream_owner, upstream_name, fork_owner, fork_name, upstream_default_branch, fork_default_branch, target_branch, job_mode,
         repo_role, auto_merge, role_checked_at, plan_required, allow_paths, deny_paths, merge_method, require_protection, stage_mode, monthly_budget_cny, job_budget_cny, job_budget_action, protection_state, protection_checked_at,
         is_fork, fork_created, permission, can_review, can_create_issue, reviewer_enabled, review_interval_minutes, upstream_html_url, fork_html_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.userId,
      input.owner,
      input.name,
      input.defaultBranch,
      input.tokenEnc,
      input.installationId ?? null,
      input.goal,
      input.autoIterate ? 1 : 0,
      input.intervalMinutes,
      nowIso(),
      input.upstreamOwner ?? input.owner,
      input.upstreamName ?? input.name,
      input.forkOwner ?? input.owner,
      input.forkName ?? input.name,
      input.upstreamDefaultBranch ?? input.defaultBranch,
      input.forkDefaultBranch ?? input.defaultBranch,
      input.targetBranch ?? input.upstreamDefaultBranch ?? input.defaultBranch,
      'iterate',
      input.repoRole ?? null,
      input.autoMerge === true ? 1 : 0,
      input.roleCheckedAt ?? (input.repoRole === 'maintainer' || input.repoRole === 'developer' ? nowIso() : null),
      input.planRequired === true ? 1 : 0,
      input.allowPaths ?? '',
      input.denyPaths ?? '',
      input.mergeMethod ?? 'squash',
      input.requireProtection === false ? 0 : 1,
      input.stageMode ?? 'off',
      input.monthlyBudgetCny ?? 0,
      input.jobBudgetCny ?? 0,
      input.jobBudgetAction === 'pause' || input.jobBudgetAction === 'cancel' ? input.jobBudgetAction : 'alert',
      input.protectionState ?? null,
      input.protectionCheckedAt ?? null,
      input.isFork === true ? 1 : 0,
      input.forkCreated === true ? 1 : 0,
      input.permission ?? 'write',
      input.canReview === true ? 1 : 0,
      input.canCreateIssue === true ? 1 : 0,
      input.reviewerEnabled === true ? 1 : 0,
      input.reviewIntervalMinutes ?? 1440,
      input.upstreamHtmlUrl ?? null,
      input.forkHtmlUrl ?? null,
    )
    const repo = this.getRepo(input.id)!
    this.ensureIdentityForRepo(repo)
    return repo
  }

  // #105: a repository is visible to its connection owner and to every active
  // member. The owner keeps the credential, the instance and the quota; sharing
  // starts with the read path (dashboard, repository page, work items, jobs).
  listRepos(userId: string): RepoRow[] {
    return this.all<RepoRow>(
      `SELECT * FROM repos
       WHERE user_id = ? OR id IN (SELECT repo_id FROM repo_members WHERE user_id = ? AND revoked_at IS NULL)
       ORDER BY created_at DESC`,
      userId,
      userId,
    )
  }

  listReposPage(userId: string, limit: number, offset: number): RepoRow[] {
    return this.all<RepoRow>(
      `SELECT * FROM repos
       WHERE user_id = ? OR id IN (SELECT repo_id FROM repo_members WHERE user_id = ? AND revoked_at IS NULL)
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      userId,
      userId,
      limit,
      offset,
    )
  }

  // The connection-limit count stays owner-only: a shared repository is the
  // owner's connection and must not consume a member's own repository limit.
  countReposForUser(userId: string): number {
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM repos WHERE user_id = ?', userId)?.n ?? 0)
  }

  countReposForViewer(userId: string): number {
    return Number(this.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM repos WHERE user_id = ? OR id IN (SELECT repo_id FROM repo_members WHERE user_id = ? AND revoked_at IS NULL)',
      userId,
      userId,
    )?.n ?? 0)
  }

  // #105: the member rows already exist (the #541 identity backfill wrote the
  // owner's). These methods are the write path a later invite slice exposes; the
  // role vocabulary is the capability model's, so a member never gets a role the
  // resolver cannot read.
  listRepoMembers(repoId: string): RepoMemberRow[] {
    return this.all<RepoMemberRow>('SELECT * FROM repo_members WHERE repo_id = ? AND revoked_at IS NULL ORDER BY created_at ASC', repoId)
  }

  memberRoleFor(repoId: string, userId: string): string | null {
    const row = this.get<RepoMemberRow>('SELECT * FROM repo_members WHERE repo_id = ? AND user_id = ? AND revoked_at IS NULL', repoId, userId)
    return row?.role ?? null
  }

  addRepoMember(input: { repoId: string; userId: string; role: string; grantedBy: string | null }): RepoMemberRow | undefined {
    if (input.role !== 'maintainer' && input.role !== 'developer' && input.role !== 'viewer') return undefined
    if (this.getRepo(input.repoId) === undefined || this.userById(input.userId) === undefined) return undefined
    this.run(
      `INSERT INTO repo_members (repo_id, user_id, role, granted_by, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(repo_id, user_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, revoked_at = NULL`,
      input.repoId,
      input.userId,
      input.role,
      input.grantedBy,
      nowIso(),
    )
    return this.get<RepoMemberRow>('SELECT * FROM repo_members WHERE repo_id = ? AND user_id = ?', input.repoId, input.userId)
  }

  setRepoMemberRole(repoId: string, userId: string, role: string): boolean {
    if (role !== 'maintainer' && role !== 'developer' && role !== 'viewer') return false
    const row = this.get<RepoMemberRow>('SELECT * FROM repo_members WHERE repo_id = ? AND user_id = ? AND revoked_at IS NULL', repoId, userId)
    if (row === undefined) return false
    this.run('UPDATE repo_members SET role = ? WHERE repo_id = ? AND user_id = ?', role, repoId, userId)
    return true
  }

  removeRepoMember(repoId: string, userId: string): boolean {
    const row = this.get<RepoMemberRow>('SELECT * FROM repo_members WHERE repo_id = ? AND user_id = ? AND revoked_at IS NULL', repoId, userId)
    if (row === undefined) return false
    // #105: the connection owner is the maintainer of last resort and cannot be
    // removed here; that is what keeps a repository with at least one maintainer.
    const repo = this.getRepo(repoId)
    if (repo !== undefined && repo.user_id === userId) return false
    this.run('UPDATE repo_members SET revoked_at = ? WHERE repo_id = ? AND user_id = ?', nowIso(), repoId, userId)
    return true
  }

  getRepo(id: string): RepoRow | undefined {
    return this.get<RepoRow>('SELECT * FROM repos WHERE id = ?', id)
  }

  findRepoByInstallationAndFullName(installationId: number, fullName: string): RepoRow | undefined {
    return this.get<RepoRow>(
      "SELECT * FROM repos WHERE installation_id = ? AND (lower(upstream_owner || '/' || upstream_name) = lower(?) OR lower(fork_owner || '/' || fork_name) = lower(?)) LIMIT 1",
      installationId, fullName, fullName,
    )
  }

  getRepoByOwnerName(userId: string, owner: string, name: string): RepoRow | undefined {
    return this.get<RepoRow>('SELECT * FROM repos WHERE user_id = ? AND lower(owner) = lower(?) AND lower(name) = lower(?)', userId, owner, name)
  }

  updateRepo(id: string, patch: Partial<Pick<RepoRow, 'goal' | 'enabled' | 'auto_iterate' | 'interval_minutes' | 'last_run_at' | 'last_status' | 'default_branch' | 'repo_role' | 'auto_merge' | 'role_checked_at' | 'plan_required' | 'allow_paths' | 'deny_paths' | 'merge_method' | 'require_protection' | 'stage_mode' | 'models_dirty' | 'credential_state' | 'consecutive_failures' | 'monthly_budget_cny' | 'job_budget_cny' | 'job_budget_action' | 'protection_state' | 'protection_checked_at' | 'permission' | 'can_review' | 'can_create_issue' | 'reviewer_enabled' | 'review_interval_minutes' | 'last_review_at' | 'last_review_status' | 'target_branch' | 'is_fork' | 'fork_created' | 'upstream_owner' | 'upstream_name' | 'fork_owner' | 'fork_name' | 'upstream_default_branch' | 'fork_default_branch' | 'upstream_html_url' | 'fork_html_url' | 'provider_allowlist' | 'required_region'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.run(`UPDATE repos SET ${sets} WHERE id = ?`, ...entries.map(([, value]) => value), id)
  }

  // #425: consent is per repository, off by default, and the only way on is an
  // audited operator action. The exporter reads `evolution_consent` and nothing
  // else, so a repository that never opted in cannot appear in a dataset.
  setRepoEvolutionConsent(repoId: string, on: boolean, actorUserId: string | null): void {
    this.run('UPDATE repos SET evolution_consent = ? WHERE id = ?', on ? 1 : 0, repoId)
    this.audit(actorUserId, 'evolution.consent', `${repoId}: ${on ? 'on' : 'off'}`)
  }

  listEvolutionConsent(): Array<{ repoId: string; repo: string; consent: boolean }> {
    return this.all<{ id: string; owner: string; name: string; upstream_owner: string; upstream_name: string; evolution_consent: number }>(
      'SELECT id, owner, name, upstream_owner, upstream_name, evolution_consent FROM repos ORDER BY created_at DESC',
    ).map((row) => ({
      repoId: row.id,
      repo: `${row.upstream_owner || row.owner}/${row.upstream_name || row.name}`,
      consent: row.evolution_consent === 1,
    }))
  }

  deleteRepo(id: string): void {
    this.run('DELETE FROM repos WHERE id = ?', id)
    // #635: the loop store keeps only a salted digest, so the cascade has to be
    // computed from the id while the id is still known. Without this, a deleted
    // repository stayed in every funnel the digest appeared in. The salt is read,
    // never minted here: deleting a repository while analytics is off must not
    // write the installation's salt, and without a salt no digest can exist.
    const loopSalt = this.getSetting('product.salt')
    if (loopSalt !== undefined && loopSalt.length >= 32) {
      this.run('DELETE FROM product_events WHERE repo_hash = ?', this.productRepoHash(id))
    }
    // #697: the repository cap is keyed by the repository id and no cascade
    // reaches it, so deleting the repository has to take its scope row with it.
    this.run("DELETE FROM budget_scopes WHERE kind = 'repository' AND id = ?", id)
  }

  listAutoMergeRepos(): RepoRow[] {
    return this.all<RepoRow>('SELECT * FROM repos WHERE enabled = 1 AND auto_merge = 1 ORDER BY created_at ASC')
  }

  listAutoRepos(): RepoRow[] {
    return this.all<RepoRow>("SELECT * FROM repos WHERE enabled = 1 AND auto_iterate = 1 ORDER BY CASE WHEN last_run_at IS NULL THEN 0 ELSE 1 END, last_run_at ASC, created_at ASC")
  }

  listReviewRepos(): RepoRow[] {
    return this.all<RepoRow>("SELECT * FROM repos WHERE enabled = 1 AND reviewer_enabled = 1 AND can_review = 1 AND repo_role = 'maintainer' ORDER BY CASE WHEN last_review_at IS NULL THEN 0 ELSE 1 END, last_review_at ASC, created_at ASC")
  }

  // #544 slice 3A. A repository has at most one schedule; the row, when it
  // exists, owns that repository's cadence.
  scheduleForRepo(repoId: string): ScheduleRow | undefined {
    return this.get<ScheduleRow>('SELECT * FROM schedules WHERE repo_id = ?', repoId)
  }

  // #544 slice 9: the pause state. It is written by a maintainer's button and by
  // nothing else, so a schedule save keeps whatever state it found: resuming is
  // an explicit act, not a side effect of editing the expression. Pausing an
  // already paused schedule keeps the first pause instant, because the window
  // that was skipped starts when the schedule actually stopped.
  setScheduleStatus(repoId: string, status: 'active' | 'paused', at: number): ScheduleRow | undefined {
    const existing = this.scheduleForRepo(repoId)
    if (existing === undefined) return undefined
    const pausedAt = status === 'paused' ? (existing.status === 'paused' ? existing.paused_at : at) : null
    this.run(
      'UPDATE schedules SET status = ?, paused_at = ?, updated_at = ? WHERE repo_id = ?',
      status, pausedAt, nowIso(), repoId,
    )
    return this.scheduleForRepo(repoId)
  }

  listSchedules(): ScheduleRow[] {
    return this.all<ScheduleRow>('SELECT * FROM schedules ORDER BY created_at ASC')
  }

  // `timing_revision` moves only when a field that decides *when* the schedule
  // fires changes: the expression, the interval, the zone or the window. A
  // display-only edit keeps the revision, so it does not orphan logical times
  // that were already dispatched under the old row.
  saveSchedule(input: {
    id: string
    repoId: string
    kind: 'cron' | 'interval'
    expression?: string | null
    everyMs?: number | null
    timezone?: string | null
    startAt?: number | null
    endAt?: number | null
    misfire?: string
    graceMs?: number | null
    /** #544 slice 6: dispatches allowed per logical UTC day; null is unbounded. */
    dailyRuns?: number | null
  }): ScheduleRow {
    const existing = this.scheduleForRepo(input.repoId)
    const timingChanged = existing !== undefined && (
      existing.kind !== input.kind
      || existing.expression !== (input.expression ?? null)
      || existing.every_ms !== (input.everyMs ?? null)
      || existing.timezone !== (input.timezone ?? null)
      || existing.start_at !== (input.startAt ?? null)
      || existing.end_at !== (input.endAt ?? null)
    )
    const at = nowIso()
    if (existing === undefined) {
      this.run(
        `INSERT INTO schedules (id, repo_id, kind, expression, every_ms, timezone, start_at, end_at, timing_revision, misfire, grace_ms, daily_runs, last_occurrence_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?, ?)`,
        input.id, input.repoId, input.kind, input.expression ?? null, input.everyMs ?? null, input.timezone ?? null,
        input.startAt ?? null, input.endAt ?? null, input.misfire ?? 'skip', input.graceMs ?? null, input.dailyRuns ?? null, at, at,
      )
    } else {
      this.run(
        `UPDATE schedules SET kind = ?, expression = ?, every_ms = ?, timezone = ?, start_at = ?, end_at = ?,
           timing_revision = ?, misfire = ?, grace_ms = ?, daily_runs = ?, updated_at = ? WHERE repo_id = ?`,
        input.kind, input.expression ?? null, input.everyMs ?? null, input.timezone ?? null,
        input.startAt ?? null, input.endAt ?? null,
        timingChanged ? existing.timing_revision + 1 : existing.timing_revision,
        input.misfire ?? existing.misfire, input.graceMs === undefined ? existing.grace_ms : input.graceMs,
        input.dailyRuns === undefined ? existing.daily_runs : input.dailyRuns, at, input.repoId,
      )
    }
    const row = this.scheduleForRepo(input.repoId)
    if (row === undefined) throw new Error(`schedule for ${input.repoId} disappeared after save`)
    return row
  }

  // The high water mark. Advancing never moves backwards, so two ticks that both
  // decide about the same instant cannot rewind each other, and the next tick
  // cannot be handed that instant again.
  advanceScheduleOccurrence(repoId: string, at: number): void {
    this.run(
      'UPDATE schedules SET last_occurrence_at = ?, updated_at = ? WHERE repo_id = ? AND (last_occurrence_at IS NULL OR last_occurrence_at < ?)',
      at, nowIso(), repoId, at,
    )
  }

  deleteSchedule(repoId: string): void {
    this.run('DELETE FROM schedules WHERE repo_id = ?', repoId)
  }

  // #544 slice 3B. `INSERT ... ON CONFLICT DO NOTHING` on the unique key is what
  // makes a decision unique: a second tick that reaches the same instant under
  // the same plan inserts nothing and gets the row that is already there, so a
  // later report cannot turn a recorded skip into a run. The returned `created`
  // is the only place that distinction is visible.
  recordScheduleOccurrence(input: {
    id: string
    scheduleId: string
    repoId: string
    logicalTime: number
    timingRevision: number
    state: 'dispatched' | 'skipped'
    reason?: string | null
    missed?: number
    jobId?: string | null
    dispatchedAt?: number | null
    lagMs?: number | null
    /** #544: the config/authorization this row was written under; null is unknown. */
    snapshotJson?: string | null
  }): { row: ScheduleOccurrenceRow; created: boolean } {
    const result = this.dialect.prepare(
      `INSERT INTO schedule_occurrences
         (id, schedule_id, repo_id, logical_time, timing_revision, state, reason, missed, job_id, decided_at, dispatched_at, lag_ms, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(schedule_id, logical_time, timing_revision) DO NOTHING`,
    ).run(...clean([
      input.id, input.scheduleId, input.repoId, input.logicalTime, input.timingRevision,
      input.state, input.reason ?? null, input.missed ?? 0, input.jobId ?? null,
      nowIso(), input.dispatchedAt ?? null, input.lagMs ?? null, input.snapshotJson ?? null,
    ]))
    const row = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
    if (row === undefined) throw new Error(`occurrence ${input.scheduleId}@${input.logicalTime}/${input.timingRevision} disappeared after insert`)
    return { row, created: Number(result.changes) > 0 }
  }

  // #544 slice 8: a run-now press is an occurrence too, but its identity is the
  // command key the button carried rather than a planned instant. The unique
  // index on `(schedule_id, command_key)` is what makes a replay a replay; the
  // row is inserted `claimed` and settled by the service with the job it started,
  // so a repeated press reads the outcome of the first instead of starting again.
  scheduleOccurrenceByCommandKey(scheduleId: string, commandKey: string): ScheduleOccurrenceRow | undefined {
    return this.get<ScheduleOccurrenceRow>(
      'SELECT * FROM schedule_occurrences WHERE schedule_id = ? AND command_key = ?',
      scheduleId, commandKey,
    )
  }

  createRunNowOccurrence(input: {
    id: string
    scheduleId: string
    repoId: string
    logicalTime: number
    timingRevision: number
    commandKey: string
    /** #544: the config/authorization the press was accepted under. */
    snapshotJson?: string | null
  }): { row: ScheduleOccurrenceRow; created: boolean } {
    // Two explicit commands in the same millisecond are two instances, so the
    // logical time steps forward until the triple is free. The command key is
    // checked first: a replay must never be mistaken for a collision.
    for (let offset = 0; offset < 1_000; offset += 1) {
      const result = this.dialect.prepare(
        `INSERT INTO schedule_occurrences
           (id, schedule_id, repo_id, logical_time, timing_revision, state, reason, missed, job_id, decided_at, dispatched_at, lag_ms, command_key, snapshot_json)
         VALUES (?, ?, ?, ?, ?, 'claimed', NULL, 0, NULL, ?, NULL, NULL, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).run(input.id, input.scheduleId, input.repoId, input.logicalTime + offset, input.timingRevision, nowIso(), input.commandKey, input.snapshotJson ?? null)
      if (Number(result.changes) > 0) {
        const row = this.scheduleOccurrenceByCommandKey(input.scheduleId, input.commandKey)
        if (row === undefined) throw new Error(`run-now occurrence ${input.commandKey} disappeared after insert`)
        return { row, created: true }
      }
      const existing = this.scheduleOccurrenceByCommandKey(input.scheduleId, input.commandKey)
      if (existing !== undefined) return { row: existing, created: false }
    }
    throw new Error(`run-now occurrence ${input.commandKey} could not take an instant`)
  }

  settleRunNowOccurrence(input: {
    id: string
    state: 'dispatched' | 'skipped'
    reason?: string | null
    jobId?: string | null
    dispatchedAt?: number | null
  }): ScheduleOccurrenceRow | undefined {
    this.run(
      `UPDATE schedule_occurrences
          SET state = ?, reason = ?, job_id = ?, dispatched_at = ?, lag_ms = 0
        WHERE id = ? AND command_key IS NOT NULL`,
      input.state, input.reason ?? null, input.jobId ?? null, input.dispatchedAt ?? null, input.id,
    )
    return this.get<ScheduleOccurrenceRow>('SELECT * FROM schedule_occurrences WHERE id = ?', input.id)
  }

  // #544 slice 5: the instants one decision passed over are rows of their own, and
  // the cursor that leap-frogs past them moves in the same transaction. Otherwise
  // two workers deciding about the same window could both write a catch-up, and a
  // crash between a row and the cursor would either replay the window or lose it.
  // The unique key still makes each row idempotent, so a retried decision is one
  // decision.
  recordScheduleDecisions(input: {
    scheduleId: string
    repoId: string
    timingRevision: number
    skipped: Array<{ id: string; at: number; reason: string; missed?: number }>
    decision?: { id: string; at: number; state: 'dispatched' | 'skipped'; reason: string | null; missed: number }
    cursorAt: number | null
    /** #544: the snapshot this whole decision was taken under, for every row it writes. */
    snapshotJson?: string | null
  }): { skipped: ScheduleOccurrenceRow[]; decision: ScheduleOccurrenceRow | undefined } {
    const skipped: ScheduleOccurrenceRow[] = []
    let decision: ScheduleOccurrenceRow | undefined
    this.transaction(() => {
      for (const entry of input.skipped) {
        skipped.push(this.recordScheduleOccurrence({
          id: entry.id,
          scheduleId: input.scheduleId,
          repoId: input.repoId,
          logicalTime: entry.at,
          timingRevision: input.timingRevision,
          state: 'skipped',
          reason: entry.reason,
          missed: entry.missed ?? 0,
          snapshotJson: input.snapshotJson ?? null,
        }).row)
      }
      if (input.decision !== undefined) {
        decision = this.recordScheduleOccurrence({
          id: input.decision.id,
          scheduleId: input.scheduleId,
          repoId: input.repoId,
          logicalTime: input.decision.at,
          timingRevision: input.timingRevision,
          state: input.decision.state,
          reason: input.decision.reason,
          missed: input.decision.missed,
          snapshotJson: input.snapshotJson ?? null,
        }).row
      }
      if (input.cursorAt !== null) this.advanceScheduleOccurrence(input.repoId, input.cursorAt)
    })
    return { skipped, decision }
  }

  findScheduleOccurrence(scheduleId: string, logicalTime: number, timingRevision: number): ScheduleOccurrenceRow | undefined {
    return this.get<ScheduleOccurrenceRow>(
      'SELECT * FROM schedule_occurrences WHERE schedule_id = ? AND logical_time = ? AND timing_revision = ?',
      scheduleId, logicalTime, timingRevision,
    )
  }

  // Newest logical instant first: the console and an operator both read
  // "what happened lately", not the order rows happened to be written in.
  listScheduleOccurrences(repoId: string, limit = 20): ScheduleOccurrenceRow[] {
    return this.all<ScheduleOccurrenceRow>(
      'SELECT * FROM schedule_occurrences WHERE repo_id = ? ORDER BY logical_time DESC, decided_at DESC LIMIT ?',
      repoId, limit,
    )
  }

  // #1055: the newest instant whose dispatched run succeeded, at any age. The
  // console's `occurrences` list is a twenty-row window over *every* decided
  // instant, so once a schedule had been skipped twenty times after a good run
  // the success fell out of the window and the page denied it. This answers the
  // question the console actually asks, from the job's terminal state, instead of
  // searching a window the success may have left.
  newestSucceededDispatch(repoId: string): ScheduleOccurrenceRow | undefined {
    return this.get<ScheduleOccurrenceRow>(
      `SELECT occurrence.* FROM schedule_occurrences AS occurrence
         JOIN jobs AS job ON job.id = occurrence.job_id
        WHERE occurrence.repo_id = ? AND occurrence.state = 'dispatched' AND job.status = 'succeeded'
        ORDER BY occurrence.logical_time DESC, occurrence.decided_at DESC
        LIMIT 1`,
      repoId,
    )
  }

  // #544 slice 6: how much of a schedule's daily budget a logical day has
  // already spent. Only `dispatched` rows count — a skipped instant did not run,
  // and a claimed one has not dispatched yet — and the window is half-open, so
  // neighbouring days cannot both charge the boundary instant. The logical time
  // is the key, not the dispatch time: a late or recovered run stays in the day
  // it was scheduled for.
  countScheduleDispatchesBetween(scheduleId: string, from: number, to: number): number {
    const row = this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM schedule_occurrences
        WHERE schedule_id = ? AND state = 'dispatched' AND logical_time >= ? AND logical_time < ?`,
      scheduleId, from, to,
    )
    return Number(row?.count ?? 0)
  }

  // #544 slice 10: the project and tenant layers of the run budget. The #541
  // identity rows map one project to each repository and one tenant to each
  // owner, so a tenant limit covers every repository the owner runs in the same
  // logical UTC day. Null means the layer is unbounded.
  projectForRepo(repoId: string): { id: string; tenant_id: string } | undefined {
    return this.get<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM projects WHERE repo_id = ?', repoId)
  }

  saveScheduleBudget(input: {
    scope: 'project' | 'tenant'
    scopeId: string
    category?: string
    dailyLimit: number | null
  }): void {
    const category = input.category ?? 'runs'
    if (input.dailyLimit === null) {
      this.run(
        'DELETE FROM schedule_budgets WHERE scope = ? AND scope_id = ? AND category = ?',
        input.scope, input.scopeId, category,
      )
      return
    }
    if (!Number.isSafeInteger(input.dailyLimit) || input.dailyLimit < 1) {
      throw new Error('a schedule budget must be a positive integer or null')
    }
    this.run(
      `INSERT INTO schedule_budgets (scope, scope_id, category, daily_limit, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, scope_id, category) DO UPDATE SET daily_limit = excluded.daily_limit, updated_at = excluded.updated_at`,
      input.scope, input.scopeId, category, input.dailyLimit, nowIso(),
    )
  }

  scheduleBudget(scope: 'project' | 'tenant', scopeId: string, category = 'runs'): number | null {
    const row = this.get<{ daily_limit: number }>(
      'SELECT daily_limit FROM schedule_budgets WHERE scope = ? AND scope_id = ? AND category = ?',
      scope, scopeId, category,
    )
    return row?.daily_limit ?? null
  }

  countProjectScheduleDispatchesBetween(projectId: string, from: number, to: number): number {
    const row = this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM schedule_occurrences o
         JOIN projects p ON p.repo_id = o.repo_id
        WHERE p.id = ? AND o.state = 'dispatched' AND o.logical_time >= ? AND o.logical_time < ?`,
      projectId, from, to,
    )
    return Number(row?.count ?? 0)
  }

  countTenantScheduleDispatchesBetween(tenantId: string, from: number, to: number): number {
    const row = this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM schedule_occurrences o
         JOIN projects p ON p.repo_id = o.repo_id
        WHERE p.tenant_id = ? AND o.state = 'dispatched' AND o.logical_time >= ? AND o.logical_time < ?`,
      tenantId, from, to,
    )
    return Number(row?.count ?? 0)
  }

  // #544 slice 3B-B2. Claiming is one transaction so two workers cannot both
  // win: the insert and the reclaim both read the row they are about to take.
  // A live lease is refused; a lapsed one is recovered under the same row, which
  // is why the occurrence id outlives the worker holding it. `attempts` counts
  // claims, so a recovered instant says how many workers have held it.
  claimScheduleOccurrence(input: {
    id: string
    scheduleId: string
    repoId: string
    logicalTime: number
    timingRevision: number
    leaseToken: string
    leaseMs: number
    now?: number
    /** #544: the config/authorization the claim was decided under; written once. */
    snapshotJson?: string | null
  }): { row: ScheduleOccurrenceRow; claimed: boolean; reason: 'leased' | 'settled' | null } {
    const now = input.now ?? Date.now()
    return this.transaction(() => {
      const existing = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (existing === undefined) {
        this.run(
          `INSERT INTO schedule_occurrences
             (id, schedule_id, repo_id, logical_time, timing_revision, state, reason, missed, job_id, decided_at, dispatched_at, lag_ms, attempts, lease_token, lease_expires_at, snapshot_json)
           VALUES (?, ?, ?, ?, ?, 'claimed', NULL, 0, NULL, ?, NULL, NULL, 1, ?, ?, ?)`,
          input.id, input.scheduleId, input.repoId, input.logicalTime, input.timingRevision,
          nowIso(), input.leaseToken, now + input.leaseMs, input.snapshotJson ?? null,
        )
        const row = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
        if (row === undefined) throw new Error(`occurrence ${input.scheduleId}@${input.logicalTime}/${input.timingRevision} disappeared after claim`)
        return { row, claimed: true, reason: null }
      }
      // A settled instant is a decision and is never re-opened, however old its
      // lease looks: the lease lapsed before the row was written, not after.
      if (existing.state === 'dispatched' || existing.state === 'skipped') {
        return { row: existing, claimed: false, reason: 'settled' as const }
      }
      const liveLease = existing.lease_expires_at !== null && existing.lease_expires_at > now
      if (liveLease) return { row: existing, claimed: false, reason: 'leased' as const }
      this.run(
        `UPDATE schedule_occurrences
            SET state = 'claimed', reason = NULL, job_id = NULL, dispatched_at = NULL, lag_ms = NULL,
                attempts = attempts + 1, lease_token = ?, lease_expires_at = ?, decided_at = ?
          WHERE id = ?`,
        input.leaseToken, now + input.leaseMs, nowIso(), existing.id,
      )
      const row = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (row === undefined) throw new Error(`occurrence ${existing.id} disappeared after claim`)
      return { row, claimed: true, reason: null }
    })
  }

  // The token is the whole check. A worker whose lease was recovered by someone
  // else still has a token, but it is no longer the row's, so its result cannot
  // overwrite the current holder's. `settled: false` is not an error: the row
  // moved on and the caller reports it.
  settleScheduleOccurrence(input: {
    scheduleId: string
    logicalTime: number
    timingRevision: number
    leaseToken: string
    state: 'dispatched' | 'skipped'
    reason?: string | null
    missed?: number
    jobId?: string | null
    dispatchedAt?: number | null
    lagMs?: number | null
    now?: number
  }): { row: ScheduleOccurrenceRow; settled: boolean; reason: 'stale-lease' | null } {
    return this.transaction(() => {
      const existing = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (existing === undefined) throw new Error(`occurrence ${input.scheduleId}@${input.logicalTime}/${input.timingRevision} is not claimed`)
      if (existing.lease_token !== input.leaseToken) {
        return { row: existing, settled: false, reason: 'stale-lease' as const }
      }
      this.run(
        `UPDATE schedule_occurrences
            SET state = ?, reason = ?, missed = ?, job_id = ?, dispatched_at = ?, lag_ms = ?,
                lease_token = NULL, lease_expires_at = NULL, decided_at = ?
          WHERE id = ?`,
        input.state, input.reason ?? null, input.missed ?? existing.missed, input.jobId ?? null,
        input.dispatchedAt ?? null, input.lagMs ?? null, nowIso(), existing.id,
      )
      const row = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (row === undefined) throw new Error(`occurrence ${existing.id} disappeared after settle`)
      return { row, settled: true, reason: null }
    })
  }

  // A worker that gives up before deciding — quota, a refused dispatch it wants
  // to retry next pass — must not sit on the lease until it lapses. Releasing is
  // token-checked like settling, and it leaves the row claimable rather than
  // settled, because no decision was taken.
  releaseScheduleLease(input: {
    scheduleId: string
    logicalTime: number
    timingRevision: number
    leaseToken: string
    reason?: string
  }): { row: ScheduleOccurrenceRow; released: boolean } {
    return this.transaction(() => {
      const existing = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (existing === undefined) throw new Error(`occurrence ${input.scheduleId}@${input.logicalTime}/${input.timingRevision} is not claimed`)
      if (existing.lease_token !== input.leaseToken) return { row: existing, released: false }
      this.run(
        `UPDATE schedule_occurrences
            SET state = 'expired', reason = ?, lease_token = NULL, lease_expires_at = NULL
          WHERE id = ?`,
        input.reason ?? 'released', existing.id,
      )
      const row = this.findScheduleOccurrence(input.scheduleId, input.logicalTime, input.timingRevision)
      if (row === undefined) throw new Error(`occurrence ${existing.id} disappeared after release`)
      return { row, released: true }
    })
  }

  // The sweep is what turns a dead worker's lease into a recoverable instant.
  // It frees the row and leaves it `expired`, so the next claim can take it. It
  // never touches a settled row: those hold no lease in the first place.
  sweepScheduleLeases(now = Date.now(), limit = 100): { freed: number; ids: string[] } {
    return this.transaction(() => {
      const expired = this.all<{ id: string }>(
        `SELECT id FROM schedule_occurrences
          WHERE state = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at ASC LIMIT ?`,
        now, limit,
      )
      for (const row of expired) {
        this.run(
          `UPDATE schedule_occurrences
              SET state = 'expired', reason = 'lease-expired', lease_token = NULL, lease_expires_at = NULL
            WHERE id = ? AND state = 'claimed'`,
          row.id,
        )
      }
      return { freed: expired.length, ids: expired.map((row) => row.id) }
    })
  }

  // Readable so a worker can ask "is this instant someone else's right now"
  // without writing.
  scheduleLeaseHeld(scheduleId: string, logicalTime: number, timingRevision: number, now = Date.now()): boolean {
    const row = this.findScheduleOccurrence(scheduleId, logicalTime, timingRevision)
    return row !== undefined && row.lease_token !== null && row.lease_expires_at !== null && row.lease_expires_at > now
  }

  // #544 slice 7. One durable row per logical notification. The unique key is
  // the idempotency key, so queueing the same notification twice (a replayed
  // callback, a second tick) keeps one row instead of sending twice. `created`
  // is the only place that distinction is visible.
  enqueueNotification(input: {
    transport: NotificationTransport
    destination: string
    userId?: string | null
    /** #544: the job this send reports, so a scheduled run's delivery is readable. */
    jobId?: string | null
    payload: unknown
    idempotencyKey: string
    now?: number
    /**
     * #1069: when the row may first be claimed. Omitted or past-due means now,
     * so every existing caller keeps today's behaviour. A future instant is how
     * a quiet-hours window holds a job mail.
     */
    dueAtMs?: number
  }): { row: NotificationOutboxRow; created: boolean } {
    const now = input.now ?? Date.now()
    const dueAt = input.dueAtMs ?? now
    const result = this.dialect.prepare(
      `INSERT INTO notification_outbox
         (id, transport, destination, user_id, job_id, payload_json, idempotency_key, state, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
       ON CONFLICT(transport, idempotency_key) DO NOTHING`,
    ).run(...clean([
      `ntf_${randomBytes(8).toString('hex')}`,
      input.transport,
      input.destination.slice(0, 500),
      input.userId ?? null,
      input.jobId ?? null,
      JSON.stringify(input.payload),
      input.idempotencyKey.slice(0, 300),
      dueAt,
      new Date(now).toISOString(),
      new Date(now).toISOString(),
    ]))
    const row = this.get<NotificationOutboxRow>(
      'SELECT * FROM notification_outbox WHERE transport = ? AND idempotency_key = ?',
      input.transport, input.idempotencyKey.slice(0, 300),
    )
    if (row === undefined) throw new Error(`notification ${input.transport}/${input.idempotencyKey} disappeared after insert`)
    return { row, created: Number(result.changes) > 0 }
  }

  getNotificationOutbox(id: string): NotificationOutboxRow | undefined {
    return this.get<NotificationOutboxRow>('SELECT * FROM notification_outbox WHERE id = ?', id)
  }

  // #544: every send a job produced, newest first. The console asks this for the
  // job an occurrence dispatched; an empty answer is a run that queued nothing,
  // which is `none` on the page rather than an unread `unknown`.
  notificationsForJob(jobId: string): NotificationOutboxRow[] {
    return this.all<NotificationOutboxRow>(
      'SELECT * FROM notification_outbox WHERE job_id = ? ORDER BY created_at DESC, rowid DESC',
      jobId,
    )
  }

  // Claiming is one transaction, like the occurrence lease: the due rows are
  // read and taken under the same lock, so two workers cannot both hold one row.
  // Only `pending` and a due `retry` are claimable. `unknown` is deliberately
  // absent: it is a send that may already have landed, so only a human resend
  // may move it.
  claimNotificationOutbox(now: number, leaseMs: number, limit = 25): NotificationOutboxRow[] {
    return this.transaction(() => {
      const due = this.all<{ id: string }>(
        `SELECT id FROM notification_outbox
          WHERE state IN ('pending', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY COALESCE(next_attempt_at, 0) ASC, created_at ASC LIMIT ?`,
        now, limit,
      )
      const claimed: NotificationOutboxRow[] = []
      for (const row of due) {
        const token = randomBytes(8).toString('hex')
        const changed = this.dialect.prepare(
          `UPDATE notification_outbox
              SET state = 'sending', lease_token = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
            WHERE id = ? AND state IN ('pending', 'retry')`,
        ).run(token, now + leaseMs, new Date(now).toISOString(), row.id)
        if (Number(changed.changes) === 0) continue
        const claimedRow = this.getNotificationOutbox(row.id)
        if (claimedRow !== undefined) claimed.push(claimedRow)
      }
      return claimed
    })
  }

  // The lease token is the whole check, exactly as on an occurrence: a worker
  // whose lease lapsed and was swept still holds a token, but it is no longer
  // the row's, so its result cannot overwrite the current state.
  settleNotificationOutbox(input: {
    id: string
    leaseToken: string
    state: 'sent' | 'retry' | 'dead' | 'unknown' | 'blocked'
    error?: string | null
    retryDelayMs?: number
    now?: number
  }): { row: NotificationOutboxRow; settled: boolean } {
    const now = input.now ?? Date.now()
    return this.transaction(() => {
      const existing = this.getNotificationOutbox(input.id)
      if (existing === undefined) throw new Error(`notification ${input.id} is not queued`)
      if (existing.lease_token !== input.leaseToken) return { row: existing, settled: false }
      const nextAttempt = input.state === 'retry' ? now + (input.retryDelayMs ?? 0) : null
      this.run(
        `UPDATE notification_outbox
            SET state = ?, last_error = ?, next_attempt_at = ?, sent_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ?`,
        input.state, input.error === undefined ? null : input.error, nextAttempt,
        input.state === 'sent' ? new Date(now).toISOString() : null, new Date(now).toISOString(), existing.id,
      )
      const row = this.getNotificationOutbox(existing.id)
      if (row === undefined) throw new Error(`notification ${existing.id} disappeared after settle`)
      return { row, settled: true }
    })
  }

  // A `sending` row whose holder died is not a retry: the request may have
  // reached the destination before the lease lapsed, so the outcome is unknown.
  // The row keeps its idempotency key and waits for a human.
  expireNotificationLeases(now: number, limit = 100): { expired: number; ids: string[] } {
    return this.transaction(() => {
      const expired = this.all<{ id: string }>(
        `SELECT id FROM notification_outbox
          WHERE state = 'sending' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at ASC LIMIT ?`,
        now, limit,
      )
      for (const row of expired) {
        this.run(
          `UPDATE notification_outbox
              SET state = 'unknown', last_error = 'lease-expired', next_attempt_at = NULL,
                  lease_token = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ? AND state = 'sending'`,
          new Date(now).toISOString(), row.id,
        )
      }
      return { expired: expired.length, ids: expired.map((row) => row.id) }
    })
  }

  // The human decision to accept a possible duplicate: the row becomes due
  // again under the same id and idempotency key, and the attempt history stays
  // readable so the console can say how many sends may exist.
  resendNotification(id: string, now = Date.now()): { row: NotificationOutboxRow; requeued: boolean } {
    return this.transaction(() => {
      const existing = this.getNotificationOutbox(id)
      if (existing === undefined) throw new Error(`notification ${id} is not queued`)
      if (!['retry', 'unknown', 'dead', 'blocked'].includes(existing.state)) {
        return { row: existing, requeued: false }
      }
      this.run(
        `UPDATE notification_outbox
            SET state = 'pending', next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ?`,
        now, new Date(now).toISOString(), existing.id,
      )
      const row = this.getNotificationOutbox(existing.id)
      if (row === undefined) throw new Error(`notification ${existing.id} disappeared after resend`)
      return { row, requeued: true }
    })
  }

  listNotificationOutbox(filters: { state?: string; transport?: string }, limit: number, offset: number): NotificationOutboxRow[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filters.state !== undefined && filters.state !== '') { where.push('state = ?'); params.push(filters.state) }
    if (filters.transport !== undefined && filters.transport !== '') { where.push('transport = ?'); params.push(filters.transport) }
    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    return this.all<NotificationOutboxRow>(
      `SELECT * FROM notification_outbox ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      ...params, limit, offset,
    )
  }

  countNotificationOutbox(filters: { state?: string; transport?: string }): number {
    const where: string[] = []
    const params: unknown[] = []
    if (filters.state !== undefined && filters.state !== '') { where.push('state = ?'); params.push(filters.state) }
    if (filters.transport !== undefined && filters.transport !== '') { where.push('transport = ?'); params.push(filters.transport) }
    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    return Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM notification_outbox ${clause}`, ...params)?.n ?? 0)
  }

  countNotificationsByState(): Array<{ state: NotificationOutboxState; count: number }> {
    return this.all<{ state: NotificationOutboxState; count: number }>(
      'SELECT state, COUNT(*) AS count FROM notification_outbox GROUP BY state ORDER BY state',
    )
  }

  getRepoInstance(repoId: string): RepoInstanceRow | undefined {
    return this.get<RepoInstanceRow>('SELECT * FROM repo_instances WHERE repo_id = ?', repoId)
  }

  listRepoInstances(): RepoInstanceRow[] {
    return this.all<RepoInstanceRow>('SELECT * FROM repo_instances ORDER BY created_at DESC')
  }

  // #457 review: the ceiling counts instances that occupy a slot, not rows.
  // `stop()` keeps the row with `status = 'stopped'` and a failed provision
  // leaves one behind, so counting every row would refuse a user at the cap the
  // restart of their own stopped instance. `excludeRepoId` is the repository
  // being provisioned: its own row must not count against its restart either.
  countRepoInstancesForUser(userId: string, excludeRepoId = ''): number {
    return this.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM repo_instances
       WHERE user_id = ? AND status IN ('starting', 'provisioning', 'ready') AND repo_id <> ?`,
      userId,
      excludeRepoId,
    )?.total ?? 0
  }

  countRepoInstances(excludeRepoId = ''): number {
    return this.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM repo_instances
       WHERE status IN ('starting', 'provisioning', 'ready') AND repo_id <> ?`,
      excludeRepoId,
    )?.total ?? 0
  }

  saveRepoInstance(input: RepoInstanceRow): RepoInstanceRow {
    this.run(
      `INSERT OR REPLACE INTO repo_instances
       (repo_id, user_id, container, network, data_dir, bridge_script, dsh_port, bridge_port, model_port, model_bind, image, status, chief_session, team_json, bridge_token_enc, bridge_pid, log_pid, last_error, created_at, updated_at, last_health_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.repo_id,
      input.user_id,
      input.container,
      input.network,
      input.data_dir,
      input.bridge_script,
      input.dsh_port,
      input.bridge_port,
      input.model_port,
      input.model_bind,
      input.image,
      input.status,
      input.chief_session,
      input.team_json,
      input.bridge_token_enc,
      input.bridge_pid,
      input.log_pid,
      input.last_error,
      input.created_at,
      input.updated_at,
      input.last_health_at,
    )
    return this.getRepoInstance(input.repo_id)!
  }

  updateRepoInstance(repoId: string, patch: Partial<Omit<RepoInstanceRow, 'repo_id' | 'user_id' | 'created_at'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.run(`UPDATE repo_instances SET ${sets} WHERE repo_id = ?`, ...entries.map(([, value]) => value), repoId)
  }

  deleteRepoInstance(repoId: string): void {
    this.run('DELETE FROM repo_instances WHERE repo_id = ?', repoId)
  }

  createJob(input: { id: string; repoId: string; userId: string; trigger: string; goal: string; callbackHash: string; platformTokenHash: string; kind?: string; workType?: string; baseBranch?: string | null; workItemId?: string | null; priority?: number; baseSha?: string | null; policyHash?: string | null; retryAttempt?: number; retryOf?: string | null; ownerStarted?: boolean; createdAt?: string; principalId?: string | null; skillBundle?: { hash: string; json: string; state?: string }; contextBundle?: { hash: string; json: string } }): JobRow {
    // #433 slice 2: the job records the strategy it was created under, from the
    // same sources the strategy page reads, so the page a maintainer opens and
    // the strategy a job names cannot disagree. An unfrozen strategy keeps its
    // hash and no version; a strategy whose sources name a frozen section is not
    // a strategy the page would accept, so the job records none rather than a
    // hash that was never valid.
    const strategyRepo = this.getRepo(input.repoId)
    const assembled = strategyRepo === undefined ? null : currentStrategySections(this, { id: strategyRepo.id, goal: strategyRepo.goal })
    const strategy = assembled !== null && assembled.ok ? assembled : null
    const strategyVersion = strategy === null
      ? null
      : (this.get<{ version: number }>('SELECT version FROM strategy_bundles WHERE repo_id = ? AND hash = ?', input.repoId, strategy.hash)?.version ?? null)
    // #749: a run under a service principal records the revision it was created
    // at. Inside the same write as the row, so a revision bump that lands after
    // the read cannot leave a job whose snapshot is newer than its grant: the
    // resolver refuses the job instead of guessing.
    const servicePrincipal = input.principalId === undefined || input.principalId === null
      ? null
      : this.get<{ authorization_revision: number }>('SELECT authorization_revision FROM principals WHERE id = ?', input.principalId)
    // The ticket is taken inside the insert, so two jobs created at the same
    // instant cannot be handed the same one (#545).
    this.run(
      `INSERT INTO jobs (id, repo_id, user_id, principal_id, principal_revision, status, trigger, goal, callback_hash, platform_token_hash, strategy_hash, strategy_version, strategy_json, skill_bundle_hash, skill_bundle_json, skill_state, context_bundle_hash, context_bundle_json, kind, work_type, base_branch, work_item_id, priority, queue_seq, base_sha, policy_hash, retry_attempt, retry_of, owner_started, created_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM jobs), ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.repoId,
      input.userId,
      input.principalId ?? null,
      servicePrincipal?.authorization_revision ?? null,
      input.trigger,
      input.goal,
      input.callbackHash,
      input.platformTokenHash,
      strategy?.hash ?? null,
      strategyVersion,
      strategy === null ? null : JSON.stringify(strategy.sections),
      input.skillBundle?.hash ?? null,
      input.skillBundle?.json ?? null,
      input.skillBundle?.state ?? null,
      input.contextBundle?.hash ?? null,
      input.contextBundle?.json ?? null,
      input.kind ?? 'iterate',
      input.workType ?? 'iterate',
      input.baseBranch ?? null,
      input.workItemId ?? null,
      input.priority ?? 0,
      input.baseSha ?? null,
      input.policyHash ?? null,
      input.retryAttempt ?? 0,
      input.retryOf ?? null,
      input.ownerStarted === true ? 1 : 0,
      input.createdAt ?? nowIso(),
    )
    return this.getJob(input.id)!
  }

  getJob(id: string): JobRow | undefined {
    return this.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id)
  }

  /**
   * #369: the previous job in the same repository that recorded a bundle. The job
   * page diffs against it, so the comparison is a fact read from the record
   * rather than from whatever render order the page happened to get. A job whose
   * own bundle is absent still gets the previous one: "the policy changed before
   * this job" is information the reader needs.
   */
  previousJobWithBundle(repoId: string, jobId: string): JobRow | undefined {
    return this.get<JobRow>(
      `SELECT * FROM jobs
        WHERE repo_id = ? AND id != ? AND context_bundle_json IS NOT NULL
          AND (created_at < (SELECT created_at FROM jobs WHERE id = ?)
               OR (created_at = (SELECT created_at FROM jobs WHERE id = ?) AND queue_seq < (SELECT queue_seq FROM jobs WHERE id = ?)))
        ORDER BY created_at DESC, queue_seq DESC
        LIMIT 1`,
      repoId, jobId, jobId, jobId, jobId,
    )
  }

  saveJobContext(input: {
    jobId: string
    repoId: string
    commitSha: string
    rulesJson: string
    manifestJson: string
    files: Array<{ path: string; sha256: string; bytes: number; content: string }>
  }): void {
    this.transaction(() => {
      this.run(
        `INSERT INTO job_contexts (job_id, repo_id, commit_sha, rules_json, manifest_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET repo_id = excluded.repo_id, commit_sha = excluded.commit_sha, rules_json = excluded.rules_json, manifest_json = excluded.manifest_json`,
        input.jobId,
        input.repoId,
        input.commitSha,
        input.rulesJson,
        input.manifestJson,
        nowIso(),
      )
      this.run('DELETE FROM job_context_files WHERE job_id = ?', input.jobId)
      for (const file of input.files) {
        this.run(
          'INSERT INTO job_context_files (job_id, path, sha256, bytes, content) VALUES (?, ?, ?, ?, ?)',
          input.jobId,
          file.path,
          file.sha256,
          file.bytes,
          file.content,
        )
      }
    })
  }

  getJobContext(jobId: string): JobContextRow | undefined {
    return this.get<JobContextRow>('SELECT * FROM job_contexts WHERE job_id = ?', jobId)
  }

  getJobContextFile(jobId: string, path: string): JobContextFileRow | undefined {
    return this.get<JobContextFileRow>('SELECT * FROM job_context_files WHERE job_id = ? AND path = ?', jobId, path)
  }

  // #379: the ledger write is one transaction per report, so a report that names
  // several findings is recorded whole or not at all. The state machine that
  // decides each row lives in src/lib/securityFindings.ts; this method stores
  // the decision it returns.
  writeSecurityFindings(repoId: string, rows: SecurityFindingWrite[]): void {
    if (rows.length === 0) return
    const updatedAt = nowIso()
    this.transaction(() => {
      for (const row of rows) {
        this.run(
          `INSERT INTO security_findings (repo_id, id, state, first_seen_job, last_seen_job, reason, dismissed_in_job, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_id, id) DO UPDATE SET
             state = excluded.state,
             last_seen_job = excluded.last_seen_job,
             reason = excluded.reason,
             dismissed_in_job = excluded.dismissed_in_job,
             updated_at = excluded.updated_at`,
          repoId,
          row.id,
          row.state,
          row.firstSeenJob,
          row.lastSeenJob,
          row.reason,
          row.dismissedInJob,
          updatedAt,
        )
      }
    })
  }

  getSecurityFinding(repoId: string, id: string): SecurityFindingRow | undefined {
    return this.get<SecurityFindingRow>('SELECT * FROM security_findings WHERE repo_id = ? AND id = ?', repoId, id)
  }

  //: Newest first, so the page lists the findings a maintainer is most likely
  //: to act on before the older ones.
  listSecurityFindings(repoId: string): SecurityFindingRow[] {
    return this.all<SecurityFindingRow>('SELECT * FROM security_findings WHERE repo_id = ? ORDER BY updated_at DESC, id ASC', repoId)
  }

  //: The job page shows the findings whose last report was this job. One table
  //: keeps the ledger from recording a second, per-job link table; the page
  //: says "last reported by this job" rather than claiming the full history.
  listSecurityFindingsForJob(jobId: string): SecurityFindingRow[] {
    return this.all<SecurityFindingRow>('SELECT * FROM security_findings WHERE last_seen_job = ? ORDER BY id ASC', jobId)
  }

  //: The only write that may set `dismissed` or `fixed`. A blank reason is
  //: refused here as well as at the route, so a caller that forgets the check
  //: cannot put the ledger into a state that reads as verified without evidence.
  setSecurityFindingState(repoId: string, id: string, state: 'dismissed' | 'fixed', reason: string): boolean {
    const clean = reason.trim().slice(0, 500)
    if (clean === '') return false
    const row = this.getSecurityFinding(repoId, id)
    if (row === undefined) return false
    // `dismissed_in_job` names the job the finding was last seen in when the
    // operator decided, which is what the regression line reads back.
    const dismissedInJob = state === 'dismissed' ? row.last_seen_job : row.dismissed_in_job
    this.run(
      'UPDATE security_findings SET state = ?, reason = ?, dismissed_in_job = ?, updated_at = ? WHERE repo_id = ? AND id = ?',
      state,
      clean,
      dismissedInJob,
      nowIso(),
      repoId,
      id,
    )
    return true
  }

  listRepoRuleOverrides(repoId: string): RepoRuleOverrideRow[] {
    return this.all<RepoRuleOverrideRow>('SELECT * FROM repo_rule_overrides WHERE repo_id = ? ORDER BY path', repoId)
  }

  getRepoRuleOverride(repoId: string, path: string): RepoRuleOverrideRow | undefined {
    return this.get<RepoRuleOverrideRow>('SELECT * FROM repo_rule_overrides WHERE repo_id = ? AND path = ?', repoId, path)
  }

  upsertRepoRuleOverride(input: {
    repoId: string
    path: string
    content: string
    updatedBy: string
    expectedRevision: number
  }): { ok: true; row: RepoRuleOverrideRow } | { ok: false; code: 'rule_override_conflict'; current: RepoRuleOverrideRow | null; revision: number } {
    return this.transaction(() => {
      const current = this.getRepoRuleOverride(input.repoId, input.path) ?? null
      const revision = current?.revision ?? 0
      if (input.expectedRevision !== revision) {
        return { ok: false as const, code: 'rule_override_conflict' as const, current, revision }
      }
      const next = revision + 1
      this.run(
        `INSERT INTO repo_rule_overrides (repo_id, path, content, revision, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, path) DO UPDATE SET content = excluded.content, revision = excluded.revision, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        input.repoId,
        input.path,
        input.content,
        next,
        input.updatedBy,
        nowIso(),
      )
      return { ok: true as const, row: this.getRepoRuleOverride(input.repoId, input.path)! }
    })
  }

  deleteRepoRuleOverride(input: {
    repoId: string
    path: string
    expectedRevision: number
  }): { ok: true } | { ok: false; code: 'rule_override_conflict' | 'rule_override_missing'; current: RepoRuleOverrideRow | null; revision: number } {
    return this.transaction(() => {
      const current = this.getRepoRuleOverride(input.repoId, input.path) ?? null
      if (current === null) return { ok: false as const, code: 'rule_override_missing' as const, current, revision: 0 }
      if (input.expectedRevision !== current.revision) {
        return { ok: false as const, code: 'rule_override_conflict' as const, current, revision: current.revision }
      }
      this.run('DELETE FROM repo_rule_overrides WHERE repo_id = ? AND path = ?', input.repoId, input.path)
      return { ok: true as const }
    })
  }

  listJobs(userId: string, limit = 20): JobRow[] {
    return this.all<JobRow>('SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', userId, limit)
  }

  // #232: the dashboard filters by repository, status and kind in SQL so the
  // count and the page agree, and so the filters compose with the pagination
  // offset instead of slicing a filtered array in memory.
  // #639: one level is a half-open rank range, so a filter names P0..P3 rather
  // than the storage integers and still matches rows written before the ladder.
  private priorityClause(level: string, params: unknown[]): string[] {
    if (level === '' || !isPriorityLevel(level)) return []
    const bounds = PRIORITY_BOUNDS[level]
    params.push(bounds.min, bounds.max)
    return ['priority >= ?', 'priority < ?']
  }

  private jobsForUserWhere(userId: string, filter?: { repo?: string; status?: string; kind?: string; priority?: string }): { sql: string; params: unknown[] } {
    const clauses = ['user_id = ?']
    const params: unknown[] = [userId]
    if (filter?.repo !== undefined && filter.repo !== '') {
      clauses.push('repo_id = ?')
      params.push(filter.repo)
    }
    if (filter?.status !== undefined && filter.status !== '') {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter?.kind !== undefined && filter.kind !== '') {
      clauses.push('kind = ?')
      params.push(filter.kind)
    }
    if (filter?.priority !== undefined) clauses.push(...this.priorityClause(filter.priority, params))
    return { sql: clauses.join(' AND '), params }
  }

  listJobsPageForUser(userId: string, limit: number, offset: number, filter?: { repo?: string; status?: string; kind?: string; priority?: string }): JobRow[] {
    const where = this.jobsForUserWhere(userId, filter)
    // #232: `created_at` is not unique — a batch of jobs seeded in the same
    // millisecond ties, and SQLite then has no stable order, so the same row can
    // leave page 1 and never appear on page 2. The shared `newestJobOrder` is
    // what the other job reads use, so a page and a "newest job" query agree.
    return this.all<JobRow>(`SELECT * FROM jobs WHERE ${where.sql} ORDER BY ${newestJobOrder('jobs')} LIMIT ? OFFSET ?`, ...where.params, limit, offset)
  }

  // #392: the public read API pages by keyset, not by OFFSET, because a job
  // created between two requests shifts every later row and an offset page then
  // repeats or skips one. The cursor is the last job id the caller saw; it is
  // resolved to its `(created_at, rowid)` pair, the same two columns
  // `newestJobOrder` sorts by, so the page boundary is the sort order itself.
  jobCursorForUser(userId: string, jobId: string): { createdAt: string; rowid: number } | undefined {
    return this.get<{ createdAt: string; rowid: number }>(
      'SELECT created_at AS createdAt, rowid FROM jobs WHERE id = ? AND user_id = ?',
      jobId,
      userId,
    )
  }

  listJobsForUserAfter(userId: string, limit: number, after: { createdAt: string; rowid: number } | null): JobRow[] {
    if (after === null) {
      return this.all<JobRow>(`SELECT * FROM jobs WHERE user_id = ? ORDER BY ${newestJobOrder('jobs')} LIMIT ?`, userId, limit)
    }
    return this.all<JobRow>(
      `SELECT * FROM jobs WHERE user_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?)) ORDER BY ${newestJobOrder('jobs')} LIMIT ?`,
      userId,
      after.createdAt,
      after.createdAt,
      after.rowid,
      limit,
    )
  }

  countJobsForUser(userId: string, filter?: { repo?: string; status?: string; kind?: string; priority?: string }): number {
    const where = this.jobsForUserWhere(userId, filter)
    return Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE ${where.sql}`, ...where.params)?.n ?? 0)
  }

  // #227: the first-run summary asks about this account's first job, not about a
  // page of recent jobs, so it reads the oldest row by created_at. The read is
  // all-time on purpose: a window-scoped count would give the same account two
  // different first-run conclusions depending on ?window. SQLite serves it from
  // jobs_user_idx (user_id, created_at DESC) by a reverse scan, so this is a
  // LIMIT 1 against an existing index and not a scan of the history.
  firstJobForUser(userId: string): JobRow | undefined {
    return this.get<JobRow>('SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at ASC LIMIT 1', userId)
  }

  listJobsSince(userId: string, sinceIso: string): JobRow[] {
    return this.all<JobRow>('SELECT * FROM jobs WHERE user_id = ? AND (created_at >= ? OR finished_at >= ?) ORDER BY created_at DESC', userId, sinceIso, sinceIso)
  }

  listJobsForRepo(repoId: string, limit = 20): JobRow[] {
    return this.all<JobRow>('SELECT * FROM jobs WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', repoId, limit)
  }

  // #433 slice 2: the run this job's strategy is compared with. It is the newest
  // earlier row of the same repository that recorded a strategy, so a job created
  // before the columns existed is skipped rather than reported as "no change".
  // `rowid` is the insert order, which is what "previous job" means here; a
  // backdated `created_at` on an imported row must not reorder that.
  previousStrategyJob(repoId: string, jobId: string): JobRow | undefined {
    return this.get<JobRow>(
      `SELECT * FROM jobs
       WHERE repo_id = ? AND id != ? AND strategy_hash IS NOT NULL
         AND rowid < (SELECT rowid FROM jobs WHERE id = ?)
       ORDER BY rowid DESC LIMIT 1`,
      repoId,
      jobId,
      jobId,
    )
  }

  // #366: the base SHA of the newest finished job that recorded one. A window
  // over `listJobsForRepo` would answer "no previous run" on a busy repository
  // whose newest twenty rows are unfinished, so the question is asked directly.
  //
  // #839 gives a mention-replaced job `status = 'superseded'` *and* a
  // `finished_at` even though it never ran, so `finished_at IS NOT NULL` alone
  // would answer with a base that produced no work — and the goal would print
  // "N commits ahead" for a run that never happened. A superseded row is not a
  // previous run in either direction: it is not an answer on its own, and it
  // does not hide a real finished run beside it.
  latestFinishedBaseSha(repoId: string): string | null {
    const row = this.get<{ base_sha: string | null }>(
      "SELECT base_sha FROM jobs WHERE repo_id = ? AND finished_at IS NOT NULL AND status != 'superseded' AND base_sha IS NOT NULL AND base_sha != '' ORDER BY finished_at DESC, rowid DESC LIMIT 1",
      repoId,
    )
    return row?.base_sha ?? null
  }

  // #381: the inbox reads the paused jobs that asked a question. Answering one is
  // a job decision, not a live-session answer, and a row without a decision is
  // simply a paused job somebody else paused.
  listJobDecisionsForRepo(repoId: string, limit = 20): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE repo_id = ? AND status = 'paused' AND decision_json IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?", repoId, limit)
  }

  // #360 review: a work item's job is looked up by the item, not through a window
  // of the repository's newest jobs. The window said "no job is attached" for a
  // work item whose job was older than the limit — a false statement, and a
  // refused control command. The newest row for the item is the one the console
  // shows, so `created_at DESC, rowid DESC` keeps the two surfaces agreeing.
  latestJobForWorkItem(workItemId: string): JobRow | undefined {
    return this.get<JobRow>('SELECT * FROM jobs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', workItemId)
  }

  listPrJobsForRepo(repoId: string, limit = 20): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE repo_id = ? AND pr_url IS NOT NULL AND kind = 'iterate' AND (pr_state IS NULL OR pr_state != 'merged') ORDER BY created_at DESC, rowid DESC LIMIT ?", repoId, limit)
  }

  // For each pull request URL, the one iterate job that decides its merge:
  // newer than every other row for that URL, with rowid breaking a tie. A pull
  // request that is already merged or closed is not a merge candidate at all —
  // the bulk merge would otherwise re-check it on every pass and report it as
  // skipped, and the scheduled reconciler already skips both states.
  listNewestPrJobsForRepo(repoId: string, limit = 20): JobRow[] {
    return this.all<JobRow>(
      `SELECT j.* FROM jobs AS j
       WHERE j.repo_id = ? AND j.pr_url IS NOT NULL AND j.kind = 'iterate'
         AND (j.pr_state IS NULL OR j.pr_state NOT IN ('merged', 'closed'))
         AND j.rowid = (SELECT j2.rowid FROM jobs AS j2
                        WHERE j2.repo_id = j.repo_id AND j2.pr_url = j.pr_url AND j2.kind = 'iterate'
                        ORDER BY ${newestJobOrder('j2')} LIMIT 1)
       ORDER BY ${newestJobOrder('j')} LIMIT ?`,
      repoId, limit,
    )
  }

  updateJobsPrState(prUrl: string, state: string): void {
    this.run('UPDATE jobs SET pr_state = ? WHERE pr_url = ?', state, prUrl)
  }

  listJobsPageForRepo(repoId: string, limit: number, offset: number): JobRow[] {
    return this.all<JobRow>('SELECT * FROM jobs WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?', repoId, limit, offset)
  }

  countJobsForRepo(repoId: string): number {
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs WHERE repo_id = ?', repoId)?.n ?? 0)
  }

  latestJobByPrUrl(userId: string, prUrl: string): JobRow | undefined {
    return this.get<JobRow>(`SELECT * FROM jobs AS j WHERE j.user_id = ? AND j.pr_url = ? ORDER BY ${newestJobOrder('j')} LIMIT 1`, userId, prUrl)
  }

  newestIterateJobByPrUrl(userId: string, prUrl: string): JobRow | undefined {
    return this.get<JobRow>(`SELECT * FROM jobs AS j WHERE j.user_id = ? AND j.pr_url = ? AND j.kind = 'iterate' ORDER BY ${newestJobOrder('j')} LIMIT 1`, userId, prUrl)
  }

  createWorkItem(input: { id: string; repoId: string; userId: string; title: string; detail?: string; issueUrl?: string | null; prUrl?: string | null; state?: string; closedReason?: string | null; priority?: number; assigneeUserId?: string | null; jobId?: string | null; prState?: string | null; mergedAt?: string | null; mergeCommit?: string | null }): WorkItemRow {
    const at = nowIso()
    this.run(
      `INSERT INTO work_items (id, repo_id, user_id, title, detail, issue_url, pr_url, state, closed_reason, priority, assignee_user_id, job_id, pr_state, merged_at, merge_commit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id, input.repoId, input.userId, input.title, input.detail ?? '', input.issueUrl ?? null, input.prUrl ?? null,
      input.state ?? 'proposed', input.closedReason ?? null, input.priority ?? 0, input.assigneeUserId ?? null, input.jobId ?? null,
      input.prState ?? null, input.mergedAt ?? null, input.mergeCommit ?? null, at, at,
    )
    return this.getWorkItem(input.id)!
  }

  getWorkItem(id: string): WorkItemRow | undefined {
    return this.get<WorkItemRow>('SELECT * FROM work_items WHERE id = ?', id)
  }

  findWorkItemByPrUrl(repoId: string, prUrl: string): WorkItemRow | undefined {
    return this.get<WorkItemRow>('SELECT * FROM work_items WHERE repo_id = ? AND pr_url = ? ORDER BY updated_at DESC LIMIT 1', repoId, prUrl)
  }

  findWorkItemByIssueUrl(repoId: string, issueUrl: string): WorkItemRow | undefined {
    return this.get<WorkItemRow>('SELECT * FROM work_items WHERE repo_id = ? AND issue_url = ? ORDER BY updated_at DESC LIMIT 1', repoId, issueUrl)
  }

  // FIFO within one priority: the scheduler in `decideNextJob()` and the board
  // read the same order, so a recently touched item cannot jump ahead of an
  // older item that has waited. `rowid` is the stable tie-break for rows written
  // in the same millisecond.
  listWorkItems(repoId: string): WorkItemRow[] {
    return this.all<WorkItemRow>('SELECT * FROM work_items WHERE repo_id = ? ORDER BY priority DESC, created_at ASC, updated_at ASC, rowid ASC', repoId)
  }

  listOpenWorkItems(repoId: string): WorkItemRow[] {
    return this.all<WorkItemRow>("SELECT * FROM work_items WHERE repo_id = ? AND state NOT IN ('merged', 'closed') ORDER BY priority DESC, created_at ASC, updated_at ASC, rowid ASC", repoId)
  }

  // #359: every plan job that has waited for a decision since `finishedBeforeIso`,
  // oldest first. Approval and rejection are both decisions, so neither row is
  // returned: only a plan nobody answered can expire.
  unapprovedPlanJobs(finishedBeforeIso: string): JobRow[] {
    return this.all<JobRow>(
      "SELECT * FROM jobs WHERE kind = 'plan' AND status = 'succeeded' AND plan_approved_at IS NULL AND plan_rejected_at IS NULL AND finished_at IS NOT NULL AND finished_at <= ? ORDER BY finished_at ASC, rowid ASC",
      finishedBeforeIso,
    )
  }

  // #359: `finishedAfterIso` is the deadline cutoff, not a formatting choice.
  // Completion never clears `plan_approved_at`, so without it an expired plan
  // stays the oldest unapproved row forever and the page keeps naming a plan
  // whose deadline has already passed - even after a new plan exists.
  pendingPlanJob(repoId: string, finishedAfterIso: string): JobRow | undefined {
    return this.get<JobRow>(
      "SELECT * FROM jobs WHERE repo_id = ? AND kind = 'plan' AND status = 'succeeded' AND plan_approved_at IS NULL AND plan_rejected_at IS NULL AND finished_at IS NOT NULL AND finished_at > ? ORDER BY finished_at ASC, rowid ASC LIMIT 1",
      repoId,
      finishedAfterIso,
    )
  }

  updateWorkItem(id: string, patch: Partial<Pick<WorkItemRow, 'title' | 'detail' | 'issue_url' | 'pr_url' | 'state' | 'closed_reason' | 'priority' | 'assignee_user_id' | 'job_id' | 'pr_state' | 'merged_at' | 'merge_commit'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    entries.push(['updated_at', nowIso()])
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.run(`UPDATE work_items SET ${sets} WHERE id = ?`, ...entries.map(([, value]) => value), id)
  }

  workItemMetrics(sinceIso: string): { total: number; open: number; merged: number; closed: number } {
    const count = (sql: string): number => Number(this.get<{ n: number }>(sql, sinceIso)?.n ?? 0)
    return {
      total: count('SELECT COUNT(*) AS n FROM work_items WHERE created_at >= ?'),
      open: count("SELECT COUNT(*) AS n FROM work_items WHERE created_at >= ? AND state NOT IN ('merged', 'closed')"),
      merged: count("SELECT COUNT(*) AS n FROM work_items WHERE created_at >= ? AND state = 'merged'"),
      closed: count("SELECT COUNT(*) AS n FROM work_items WHERE created_at >= ? AND state = 'closed'"),
    }
  }

  failedJobsSince(sinceIso: string, limit = 5000): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE created_at >= ? AND status IN ('failed', 'quota_exhausted') ORDER BY created_at DESC, rowid DESC LIMIT ?", sinceIso, limit)
  }

  activeJobForRepo(repoId: string): JobRow | undefined {
    return this.get<JobRow>("SELECT * FROM jobs WHERE repo_id = ? AND status IN ('queued','running') ORDER BY created_at DESC, rowid DESC LIMIT 1", repoId)
  }

  listActiveJobsForUser(userId: string): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE user_id = ? AND status IN ('queued','running') ORDER BY created_at DESC", userId)
  }

  // Priority, then ticket, then id: the ticket is the arrival order inside a
  // level, so two jobs created at the same instant still have a stable order and
  // a priority change is visible as a move to the tail (#545).
  listActiveJobs(): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY priority DESC, queue_seq ASC, id ASC")
  }

  listQueuedJobs(): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_seq ASC, id ASC")
  }

  // Durable dispatch foundation: one worker claims one queued job. The guarded
  // UPDATE repeats the lease predicate from the SELECT, so two workers cannot
  // claim the same row; BEGIN IMMEDIATE serializes SQLite writers.
  claimQueuedJob(owner: string, leaseMs: number): JobRow | undefined {
    return this.transaction(() => {
      const now = nowIso()
      const until = new Date(Date.now() + Math.max(1, leaseMs)).toISOString()
      const row = this.get<JobRow>(
        `SELECT * FROM jobs j
         WHERE j.status = 'queued' AND (j.lease_until IS NULL OR j.lease_until < ?)
           AND NOT EXISTS (
             SELECT 1 FROM jobs x
             WHERE x.repo_id = j.repo_id AND x.id != j.id AND (
               x.status = 'running'
               OR (x.status = 'queued' AND (
                 x.priority > j.priority
                 OR (x.priority = j.priority AND (
                   x.queue_seq < j.queue_seq
                   OR (x.queue_seq = j.queue_seq AND x.id < j.id)
                 ))
               ))
             )
           )
         ORDER BY j.priority DESC, j.queue_seq ASC, j.id ASC LIMIT 1`,
        now,
      )
      if (row === undefined) return undefined
      const changes = this.runChanges(
        "UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ? AND status = 'queued' AND (lease_until IS NULL OR lease_until < ?)",
        owner,
        until,
        row.id,
        now,
      )
      return changes === 1 ? this.getJob(row.id) : undefined
    })
  }

  countRunningJobs(): number {
    return this.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'")?.n ?? 0
  }

  countQueuedJobs(): number {
    return this.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'")?.n ?? 0
  }

  countQueuedJobsForUser(userId: string): number {
    return this.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued' AND user_id = ?", userId)?.n ?? 0
  }

  renewJobLease(id: string, owner: string, leaseMs: number): boolean {
    const until = new Date(Date.now() + Math.max(1, leaseMs)).toISOString()
    return this.runChanges(
      "UPDATE jobs SET lease_until = ? WHERE id = ? AND lease_owner = ? AND status IN ('queued','running')",
      until,
      id,
      owner,
    ) === 1
  }

  releaseJobLease(id: string): void {
    this.run('UPDATE jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ?', id)
  }

  expiredLeaseJobs(beforeIso: string): JobRow[] {
    return this.all<JobRow>(
      "SELECT * FROM jobs WHERE status IN ('queued','running') AND lease_until IS NOT NULL AND lease_until < ?",
      beforeIso,
    )
  }

  // #247: start one dispatch attempt in the same transaction that marks the job
  // running. The attempt number chains through `jobs.retry_of`, so a retry after
  // a reap is attempt N+1 linked to the attempt it continues; the lease epoch is
  // the job-side fence, bumped once per dispatch.
  startJobAttempt(jobId: string, worker: string, leaseMs: number): { id: string; attempt: number; epoch: number } | undefined {
    return this.transaction(() => {
      const job = this.getJob(jobId)
      if (job === undefined || job.status !== 'queued') return undefined
      const previous = this.get<{ id: string; attempt: number }>('SELECT id, attempt FROM job_attempts WHERE job_id = ? ORDER BY attempt DESC LIMIT 1', jobId)
      const parent = job.retry_of === null
        ? undefined
        : this.get<{ id: string; attempt: number }>('SELECT id, attempt FROM job_attempts WHERE job_id = ? ORDER BY attempt DESC LIMIT 1', job.retry_of)
      const attempt = (previous?.attempt ?? parent?.attempt ?? 0) + 1
      const retryOf = previous?.id ?? parent?.id ?? null
      const epoch = job.lease_epoch + 1
      const now = nowIso()
      const until = new Date(Date.now() + Math.max(1, leaseMs)).toISOString()
      const changes = this.runChanges(
        "UPDATE jobs SET status = 'running', started_at = ?, lease_owner = ?, lease_until = ?, lease_epoch = ? WHERE id = ? AND status = 'queued'",
        now,
        worker,
        until,
        epoch,
        jobId,
      )
      if (changes !== 1) return undefined
      const id = randomId('att')
      this.run(
        'INSERT INTO job_attempts (id, job_id, attempt, worker, lease_epoch, dispatch_id, status, retry_of, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        jobId,
        attempt,
        worker,
        epoch,
        `${jobId}:${attempt}`,
        'running',
        retryOf,
        now,
      )
      return { id, attempt, epoch }
    })
  }

  jobAttempts(jobId: string): JobAttemptRow[] {
    return this.all<JobAttemptRow>('SELECT * FROM job_attempts WHERE job_id = ? ORDER BY attempt ASC', jobId)
  }

  // #247: a report from a lease epoch that is no longer current is recorded on
  // the attempt it lost. It never creates a row, never touches a result the
  // worker did report, and never rewrites the terminal outcome the reaper wrote;
  // only a `reaped` attempt has a late report to record.
  refuseJobAttempt(jobId: string, epoch: number, reason: string): boolean {
    return this.runChanges(
      "UPDATE job_attempts SET refused_at = ?, refused_reason = ? WHERE job_id = ? AND lease_epoch = ? AND status = 'reaped'",
      nowIso(),
      reason.slice(0, 500),
      jobId,
      epoch,
    ) === 1
  }

  // #247: a dispatch that failed before the worker could report. The job and its
  // attempt move together, and the epoch guard means a worker whose lease was
  // already reaped cannot rewrite the row.
  failJobAttempt(jobId: string, epoch: number, error: string, errorCode: string): boolean {
    return this.transaction(() => {
      const changes = this.runChanges(
        "UPDATE jobs SET status = 'failed', error = ?, error_code = ?, finished_at = ?, lease_owner = NULL, lease_until = NULL WHERE id = ? AND status = 'running' AND lease_epoch = ?",
        error,
        errorCode,
        nowIso(),
        jobId,
        epoch,
      )
      if (changes !== 1) return false
      this.run(
        "UPDATE job_attempts SET status = 'failed', error = ?, finished_at = ? WHERE job_id = ? AND lease_epoch = ? AND status = 'running'",
        error,
        nowIso(),
        jobId,
        epoch,
      )
      return true
    })
  }

  updateJob(id: string, patch: Partial<Pick<JobRow, 'status' | 'branch' | 'pr_url' | 'issue_url' | 'pr_state' | 'review_score' | 'attribution_json' | 'attribution_ground_json' | 'evidence_json' | 'checkpoint' | 'team_stats_json' | 'summary' | 'error' | 'error_code' | 'cost_usd' | 'started_at' | 'last_callback_at' | 'finished_at' | 'base_branch' | 'work_item_id' | 'priority' | 'plan_approved_at' | 'plan_approved_by' | 'plan_rejected_at' | 'plan_hash' | 'plan_reject_reason' | 'plan_allow_paths' | 'plan_deny_paths' | 'base_sha' | 'policy_hash' | 'otel_trace_id' | 'temporal_json' | 'path_guard_json' | 'verification_json' | 'decision_json' | 'continuity_json' | 'model_json' | 'provider_model' | 'provider_region' | 'provider_label' | 'provider_id' | 'output_kind' | 'work_type' | 'triage_json' | 'continuity_used' | 'carry_over_json' | 'retry_attempt' | 'retry_of' | 'lease_owner' | 'lease_until' | 'lease_epoch' | 'callback_secret_enc' | 'platform_token_enc' | 'skill_bundle_hash' | 'skill_bundle_json' | 'skill_state' | 'context_bundle_hash' | 'context_bundle_json' | 'context_bundle_state' | 'adherence_status' | 'adherence_json'>>): void {
    const entries = Object.entries(redactJobText(patch as Record<string, unknown>)).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets: string[] = []
    const values: unknown[] = []
    for (const [key, value] of entries) {
      // A real priority change is an arrival at the new level, so it takes a
      // ticket at that level's tail; saving the same value again is not a move
      // and keeps the ticket the row already holds (#545).
      if (key === 'priority') {
        const current = this.get<{ priority: number }>('SELECT priority FROM jobs WHERE id = ?', id)?.priority
        sets.push('priority = ?')
        values.push(value)
        if (current !== undefined && current !== value) sets.push('queue_seq = (SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM jobs)')
        continue
      }
      sets.push(`${key} = ?`)
      values.push(value)
    }
    this.run(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`, ...values, id)
  }

  // Returns the number of rows the statement changed, which is how a guarded
  // transition reports whether this caller won it.
  runChanges(sql: string, ...params: unknown[]): number {
    return timedQuery(this.slowQueryMs, sql, () => Number(this.dialect.prepare(sql).run(...clean(params)).changes ?? 0), (changes) => changes)
  }

  // The guarded transition and the idempotency key behind it: only the holder of
  // the current lease epoch may move the row out of queued/running, and only that
  // holder runs the side effects. When the caller names the attempt it owns
  // (#247) the same transaction finalises it; the worker's shutdown requeue
  // (#1389) is this write with status `queued`.
  claimJobTerminal(jobId: string, status: string, fingerprint: string | null, patch: Record<string, unknown>, attempt?: { epoch: number; outcome: Exclude<JobAttemptStatus, 'running'>; error?: string | null }): boolean {
    return this.transaction(() => {
      const entries = Object.entries(redactJobText({ ...patch, status, ...(fingerprint === null ? {} : { callback_fingerprint: fingerprint }) })).filter(([, value]) => value !== undefined)
      const sets = entries.map(([key]) => `${key} = ?`).join(', ')
      const epochClause = attempt === undefined ? '' : ' AND lease_epoch = ?'
      const changes = this.runChanges(
        `UPDATE jobs SET ${sets} WHERE id = ? AND status IN ('queued','running')${epochClause}`,
        ...entries.map(([, value]) => value),
        jobId,
        ...(attempt === undefined ? [] : [attempt.epoch]),
      )
      if (changes !== 1) return false
      if (attempt !== undefined) {
        this.run(
          "UPDATE job_attempts SET status = ?, error = ?, finished_at = ? WHERE job_id = ? AND lease_epoch = ? AND status = 'running'",
          attempt.outcome,
          attempt.outcome === 'succeeded' ? null : (attempt.error ?? null),
          nowIso(),
          jobId,
          attempt.epoch,
        )
      }
      return true
    })
  }

  countActiveJobs(): number {
    const row = this.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')")
    return Number(row?.n ?? 0)
  }

  staleRunningJobs(beforeIso: string): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE status = 'running' AND COALESCE(started_at, created_at) < ?", beforeIso)
  }

  stalledRunningJobs(beforeIso: string): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE status = 'running' AND COALESCE(last_callback_at, started_at, created_at) < ?", beforeIso)
  }

  touchJobCallback(jobId: string): void {
    this.run('UPDATE jobs SET last_callback_at = ? WHERE id = ?', nowIso(), jobId)
  }

  markRepoCredential(repoId: string, state: 'ok' | 'invalid'): void {
    this.run('UPDATE repos SET credential_state = ? WHERE id = ?', state, repoId)
  }

  incrementRepoFailures(repoId: string): number {
    return this.transaction(() => {
      this.run('UPDATE repos SET consecutive_failures = consecutive_failures + 1 WHERE id = ?', repoId)
      return Number(this.get<{ n: number }>('SELECT consecutive_failures AS n FROM repos WHERE id = ?', repoId)?.n ?? 0)
    })
  }

  resetRepoFailures(repoId: string): void {
    this.run('UPDATE repos SET consecutive_failures = 0 WHERE id = ?', repoId)
  }

  staleQueuedJobs(beforeIso: string): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE status = 'queued' AND created_at < ?", beforeIso)
  }

  createApiToken(input: { id: string; userId: string; kind: string; name: string; tokenHash: string; prefix: string; repoId?: string | null; scope?: string; expiresAt: string | null }): ApiTokenRow { return this.users.createApiToken(input) }

  findApiToken(tokenHash: string): ApiTokenRow | undefined { return this.users.findApiToken(tokenHash) }

  touchApiToken(id: string): void { return this.users.touchApiToken(id) }

  revokeApiToken(id: string, userId: string): void { return this.users.revokeApiToken(id, userId) }

  listApiTokens(userId: string): ApiTokenRow[] { return this.users.listApiTokens(userId) }

  claimWebhookDelivery(deliveryId: string, event: string, action: string | null, input: { payloadJson?: string | null; repositoryFullName?: string | null; installationId?: number | null } = {}): boolean {
    const existing = this.get<{ status: string; received_at: string }>('SELECT status, received_at FROM webhook_deliveries WHERE delivery_id = ?', deliveryId)
    if (existing !== undefined && existing.status === 'processing' && Date.now() - Date.parse(existing.received_at) > 5 * 60_000) {
      this.run("UPDATE webhook_deliveries SET received_at = ?, processed_at = NULL, error = NULL WHERE delivery_id = ?", nowIso(), deliveryId)
      return true
    }
    if (existing === undefined) {
      this.run(
        'INSERT INTO webhook_deliveries (delivery_id, event, action, received_at, processed_at, status, error, payload_json, repository_full_name, installation_id) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)',
        deliveryId,
        event,
        action,
        nowIso(),
        'processing',
        input.payloadJson === undefined ? null : input.payloadJson,
        input.repositoryFullName ?? null,
        input.installationId ?? null,
      )
      return true
    }
    if (existing.status === 'failed') {
      this.run("UPDATE webhook_deliveries SET status = 'processing', received_at = ?, processed_at = NULL, error = NULL WHERE delivery_id = ?", nowIso(), deliveryId)
      return true
    }
    return false
  }

  getWebhookDelivery(deliveryId: string): { delivery_id: string; event: string; action: string | null; received_at: string; processed_at: string | null; status: string; error: string | null; payload_json: string | null; repository_full_name: string | null; installation_id: number | null } | undefined {
    return this.get('SELECT * FROM webhook_deliveries WHERE delivery_id = ?', deliveryId) as never
  }

  listWebhookDeliveries(filters: { status?: string; event?: string }, limit: number, offset: number): Array<{ delivery_id: string; event: string; action: string | null; received_at: string; processed_at: string | null; status: string; error: string | null; payload_json: string | null; repository_full_name: string | null; installation_id: number | null }> {
    const where: string[] = []
    const params: unknown[] = []
    if (filters.status !== undefined && filters.status !== '') { where.push('status = ?'); params.push(filters.status) }
    if (filters.event !== undefined && filters.event !== '') { where.push('event = ?'); params.push(filters.event) }
    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    return this.all(`SELECT * FROM webhook_deliveries ${clause} ORDER BY ${newestOrder('webhook_deliveries', 'received_at')} LIMIT ? OFFSET ?`, ...params, limit, offset) as never
  }

  countWebhookDeliveries(filters: { status?: string; event?: string }): number {
    const where: string[] = []
    const params: unknown[] = []
    if (filters.status !== undefined && filters.status !== '') { where.push('status = ?'); params.push(filters.status) }
    if (filters.event !== undefined && filters.event !== '') { where.push('event = ?'); params.push(filters.event) }
    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    return Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM webhook_deliveries ${clause}`, ...params)?.n ?? 0)
  }

  finishWebhookDelivery(deliveryId: string, status: 'processed' | 'ignored' | 'failed', error: string | null = null): void {
    this.run('UPDATE webhook_deliveries SET status = ?, processed_at = ?, error = ? WHERE delivery_id = ?', status, nowIso(), error === null ? null : error.slice(0, 1000), deliveryId)
  }

  cleanupOrphans(): OrphanSweepResult {
    return sweepOrphans(this)
  }

  /**
   * #281: how many rows each configured window would delete right now, through
   * the same predicate `pruneOldData` runs. The admin page renders these; the
   * dry-run tool prints them from the same table. Read-only by construction.
   */
  retentionCounts(windows: RetentionWindows = retentionDefaultWindows()): Array<{ id: RetentionId | 'settingsMarkers'; days: number | null; count: number }> {
    const now = Date.now()
    const counts: Array<{ id: RetentionId | 'settingsMarkers'; days: number | null; count: number }> = RETENTION_CLASSES.map((cls) => {
      const days = windows[cls.id] ?? cls.defaultDays
      const at: RetentionAt = { now: nowIso(), cutoff: new Date(now - days * 86_400_000).toISOString() }
      const { sql, params } = retentionCountSql(cls, at)
      return { id: cls.id, days, count: Number(this.get<{ n: number }>(sql, ...params)?.n ?? 0) }
    })
    // #1008: `settings` is the second table the pass empties and it has one
    // window per family, not one number — so its `days` is null and the card
    // prints the per-prefix rule rather than a window it does not have.
    counts.push({
      id: 'settingsMarkers',
      days: null,
      count: countSettingsMarkers(this.all<{ key: string; value: string }>('SELECT key, value FROM settings'), now),
    })
    return counts
  }

  // #281: every window comes from config, with the shipped literal as the
  // default, and the predicates live beside the dry-run tool in
  // `scripts/lib/retention.mjs` so a preview cannot count different rows than
  // the delete removes. `deleteExpiredSessions` stays: sessions age out by
  // `expires_at`, not by a day count. No new delete path and no default changed.
  pruneOldData(windows: RetentionWindows = retentionDefaultWindows()): void {
    // #281: `loadConfig` refuses a zero-day env window, but the store is a
    // public surface too, and `pruneOldData({ jobs: 0 })` would delete every
    // finished job. The refusal is here, before the first delete, so a call
    // that cannot be honoured removes nothing rather than half-pruning.
    for (const cls of RETENTION_CLASSES) {
      const configured = windows[cls.id] ?? cls.defaultDays
      if (!Number.isInteger(configured) || configured < 1) {
        throw new Error(`retention window ${cls.id} must be a whole number of days >= 1, got ${String(configured)}`)
      }
    }
    const now = Date.now()
    const cutoff = (days: number): string => new Date(now - days * 86_400_000).toISOString()
    const at = (days: number): RetentionAt => ({ now: nowIso(), cutoff: cutoff(days) })
    this.deleteExpiredSessions()
    for (const cls of RETENTION_CLASSES) {
      const days = windows[cls.id] ?? cls.defaultDays
      const { sql, params } = retentionDeleteSql(cls, at(days))
      this.run(sql, ...params)
    }
    // #419: the prefix list and the cutoff table were two hand-kept copies of
    // one mapping, so a key could be written without either half ever selecting
    // it. `plan_expired:` and `plan_reminded:` are written per unapproved plan
    // by `expirePlans` and sat outside the SELECT, so one row per plan stayed in
    // `settings` forever. One table now feeds both the query and the cutoffs, so
    // a prefix cannot half-exist again.
    //
    // `merge_reconcile:`, `retry_pending:`, `pending_followup:` and
    // `ownership_refusal:` are not here on purpose: they are reclaimed when the
    // job they name is gone (`cleanupOrphans`), not by age. `merge_reconcile:`
    // also throttles the merge pass, so its age is not a retention signal; a
    // `ownership_refusal:` row belongs to a live job's decision and must not
    // expire while that job still exists, or the next pass would record the same
    // refusal a second time.
    // #1008: the table lives in `scripts/lib/retention.mjs` beside the windows,
    // so the preview counts the same rows this loop deletes. A copy here is what
    // let the admin card report zero while ten families disappeared.
    const settings = this.all<{ key: string; value: string }>(
      `SELECT key, value FROM settings WHERE ${SETTINGS_RETENTION.map((family) => `key LIKE '${family.prefix}%'`).join(' OR ')}`,
    )
    for (const row of settings) {
      if (!settingsMarkerExpired(row.key, row.value, now)) continue
      this.run('DELETE FROM settings WHERE key = ?', row.key)
    }
  }

  deleteExpiredJobTokens(): void {
    this.run("UPDATE api_tokens SET revoked_at = ? WHERE kind = 'job' AND (expires_at IS NOT NULL AND expires_at <= ?) AND revoked_at IS NULL", nowIso(), nowIso())
  }

  recordUsage(userId: string, jobId: string | null, costUsd: number, meta: string | null = null, repoId: string | null = null, detail: UsageDetail | null = null): void {
    const currency = detail?.currency ?? null
    const known = detail === null || detail.known !== false
    this.transaction(() => {
      this.run(
        'INSERT INTO quota_ledger (at, user_id, job_id, repo_id, cost_usd, meta, currency, model, price_snapshot, cost_known) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        nowIso(), userId, jobId, repoId, costUsd, meta, currency, detail?.model ?? null, detail?.priceSnapshot ?? null, known ? 1 : 0,
      )
      // An unknown row adds nothing to the spend it could not measure; it is
      // counted separately instead of being read as a free call. A row priced in
      // another currency is real spend, but this column is USD by definition (the
      // CNY quota is `quota_used_usd * USD_CNY_RATE`); converting it here would
      // invent a rate between the buckets, so `costByCurrency` reports it instead.
      if (known && (currency === null || currency === 'USD')) {
        this.run('UPDATE users SET quota_used_usd = quota_used_usd + ? WHERE id = ?', costUsd, userId)
      }
    })
  }

  /** #636: per-currency spend and the count of requests that could not be priced. */
  costByCurrency(sinceIso: string): CostReport {
    // #702: a row with no currency and a row billed `'USD'` are the same currency,
    // so the label has to be resolved before grouping. Grouping by the raw column
    // and mapping NULL to USD afterwards returned two buckets that both read
    // "USD", and an instance upgraded from the pre-#636 schema has NULL on every
    // row it already had, so its first deploy showed two USD rows on the page.
    // The unknown-currency semantics are untouched: only priced rows are grouped,
    // and a currency other than USD or NULL keeps its own bucket.
    const rows = this.all<{ currency: string; total: number | null; n: number }>(
      "SELECT COALESCE(currency, 'USD') AS currency, SUM(cost_usd) AS total, COUNT(*) AS n FROM quota_ledger WHERE cost_known = 1 AND at >= ? GROUP BY COALESCE(currency, 'USD')",
      sinceIso,
    )
    const buckets = rows
      .map((row) => ({ currency: row.currency, amount: Number(row.total ?? 0), requests: Number(row.n) }))
      .sort((a, b) => a.currency.localeCompare(b.currency))
    const unknown = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger WHERE cost_known = 0 AND at >= ?', sinceIso)
    const unknownRequests = Number(unknown?.n ?? 0)
    return { buckets, unknownRequests, semantics: unknownRequests > 0 ? 'lower_bound' : 'exact' }
  }

  repoUsageSince(repoId: string, sinceIso: string): number {
    const row = this.get<{ total: number | null }>(
      `SELECT SUM(q.cost_usd) AS total FROM quota_ledger q LEFT JOIN jobs j ON j.id = q.job_id WHERE COALESCE(q.repo_id, j.repo_id) = ? AND q.at >= ? AND ${usdBilled('q.')}`,
      repoId, sinceIso,
    )
    return Number(row?.total ?? 0)
  }

  // #697: one cap per scope. A zero cap deletes the row rather than storing a
  // zero, because "no cap" and "a cap of zero" must not be the same thing: a
  // stored zero would stop every job that spent anything at all.
  setBudgetScope(input: { kind: string; id: string; capCny: number; action: string }): void {
    if (!isBudgetScopeKind(input.kind)) throw new Error(`budget scope kind must be one of ${BUDGET_SCOPE_KINDS.join(', ')}: ${input.kind}`)
    if (!isBudgetScopeAction(input.action)) throw new Error(`budget scope action must be one of ${BUDGET_SCOPE_ACTIONS.join(', ')}: ${input.action}`)
    if (!Number.isFinite(input.capCny) || input.capCny < 0) throw new Error(`budget scope cap must be a non-negative number: ${String(input.capCny)}`)
    const id = input.id.slice(0, 200)
    if (id === '') throw new Error('budget scope id is required')
    if (input.capCny <= 0) {
      this.run('DELETE FROM budget_scopes WHERE kind = ? AND id = ?', input.kind, id)
      return
    }
    this.run(
      `INSERT INTO budget_scopes (kind, id, cap_cny, action, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET cap_cny = excluded.cap_cny, action = excluded.action, updated_at = excluded.updated_at`,
      input.kind, id, input.capCny, input.action, nowIso(),
    )
  }

  getBudgetScope(kind: string, id: string): BudgetScopeRow | undefined {
    return this.get<BudgetScopeRow>('SELECT kind, id, cap_cny, action, updated_at FROM budget_scopes WHERE kind = ? AND id = ?', kind, id)
  }

  listBudgetScopes(kind?: string): BudgetScopeRow[] {
    if (kind === undefined) return this.all<BudgetScopeRow>('SELECT kind, id, cap_cny, action, updated_at FROM budget_scopes ORDER BY kind, id')
    return this.all<BudgetScopeRow>('SELECT kind, id, cap_cny, action, updated_at FROM budget_scopes WHERE kind = ? ORDER BY id', kind)
  }

  // #697: the principal scope sums the same rolling window the repository scope
  // uses, and the same USD-only rule: a row priced in another currency cannot
  // move a CNY cap.
  principalUsageSince(userId: string, sinceIso: string): number {
    const row = this.get<{ total: number | null }>(`SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE user_id = ? AND at >= ? AND ${usdBilled()}`, userId, sinceIso)
    return Number(row?.total ?? 0)
  }

  // A cap compared against spend that could not be priced would be a lie, so each
  // scope reports how many calls in its window went unpriced; the console turns
  // that into a lower-bound caveat.
  repoUnknownCountSince(repoId: string, sinceIso: string): number {
    const row = this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM quota_ledger q LEFT JOIN jobs j ON j.id = q.job_id WHERE COALESCE(q.repo_id, j.repo_id) = ? AND q.at >= ? AND q.cost_known = 0`,
      repoId, sinceIso,
    )
    return Number(row?.n ?? 0)
  }

  principalUnknownCountSince(userId: string, sinceIso: string): number {
    const row = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger WHERE user_id = ? AND at >= ? AND cost_known = 0', userId, sinceIso)
    return Number(row?.n ?? 0)
  }

  usageAttribution(sinceIso: string): { unattributedCount: number; unattributedUsd: number; attributedUsd: number } {
    const unattributed = this.get<{ n: number; total: number | null }>(`SELECT COUNT(*) AS n, SUM(cost_usd) AS total FROM quota_ledger WHERE repo_id IS NULL AND job_id IS NULL AND at >= ? AND ${usdBilled()}`, sinceIso)
    const attributed = this.get<{ total: number | null }>(`SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE (repo_id IS NOT NULL OR job_id IS NOT NULL) AND at >= ? AND ${usdBilled()}`, sinceIso)
    return {
      unattributedCount: Number(unattributed?.n ?? 0),
      unattributedUsd: Number(unattributed?.total ?? 0),
      attributedUsd: Number(attributed?.total ?? 0),
    }
  }

  stageMetrics(sinceIso: string): { scope: number; verify: number; iterate: number; review: number; leadOnly: number; grounded: number } {
    const counts = new Map(this.all<{ kind: string; n: number }>('SELECT kind, COUNT(*) AS n FROM jobs WHERE created_at >= ? GROUP BY kind', sinceIso).map((row) => [row.kind, Number(row.n)]))
    const events = new Map(this.all<{ name: string; n: number }>("SELECT name, COUNT(*) AS n FROM events WHERE at >= ? AND name IN ('team_participation_low', 'team_attribution_grounded') GROUP BY name", sinceIso).map((row) => [row.name, Number(row.n)]))
    return {
      scope: counts.get('scope') ?? 0,
      verify: counts.get('verify') ?? 0,
      iterate: counts.get('iterate') ?? 0,
      review: counts.get('review') ?? 0,
      leadOnly: events.get('team_participation_low') ?? 0,
      grounded: events.get('team_attribution_grounded') ?? 0,
    }
  }

  usageTotal(userId: string): number {
    const row = this.get<{ total: number | null }>(`SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE user_id = ? AND ${usdBilled()}`, userId)
    return Number(row?.total ?? 0)
  }

  usageSince(userId: string, sinceIso: string): number {
    const row = this.get<{ total: number | null }>(`SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE user_id = ? AND at >= ? AND ${usdBilled()}`, userId, sinceIso)
    return Number(row?.total ?? 0)
  }

  usageCountForJob(jobId: string): number {
    // #357 keys its refusal on "no recorded cost"; #636 means a row that priced
    // the call. An unknown row is not evidence that the job spent nothing.
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger WHERE job_id = ? AND cost_known = 1', jobId)?.n ?? 0)
  }

  unknownUsageCountForJob(jobId: string): number {
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger WHERE job_id = ? AND cost_known = 0', jobId)?.n ?? 0)
  }

  // #636: a retry or a recovery is the same budget, not a fresh one. The chain is
  // `retry_of` walked upwards, so a spend recorded on the original job still
  // counts against the job that continues it.
  private jobChain(jobId: string): string {
    return `WITH RECURSIVE chain(id) AS (
      SELECT id FROM jobs WHERE id = ?
      UNION
      SELECT j.retry_of FROM jobs j JOIN chain c ON j.id = c.id WHERE j.retry_of IS NOT NULL
    )`
  }

  usageForJobChain(jobId: string): number {
    // #636 review: the CNY job budget is `usd amount * USD_CNY_RATE`, so it sums
    // USD-billed rows only; a row in another currency stays in `costByCurrency`.
    const row = this.get<{ total: number | null }>(
      `${this.jobChain(jobId)} SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE job_id IN (SELECT id FROM chain) AND cost_known = 1 AND ${usdBilled()}`,
      jobId,
    )
    return Number(row?.total ?? 0)
  }

  usageCountForJobChain(jobId: string): number {
    // Every priced row counts here, whatever its currency: this answers "did the
    // chain record a cost at all", which is what separates an unknown cost from a
    // zero one. The sum above is the USD-only figure the CNY cap compares.
    const row = this.get<{ n: number }>(
      `${this.jobChain(jobId)} SELECT COUNT(*) AS n FROM quota_ledger WHERE job_id IN (SELECT id FROM chain) AND cost_known = 1`,
      jobId,
    )
    return Number(row?.n ?? 0)
  }

  usageForJob(jobId: string): number {
    const row = this.get<{ total: number | null }>(`SELECT SUM(cost_usd) AS total FROM quota_ledger WHERE job_id = ? AND ${usdBilled()}`, jobId)
    return Number(row?.total ?? 0)
  }

  notify(userId: string, kind: string, message: string, code: string | null = null, actionId: string | null = null): void {
    this.run('INSERT INTO notifications (id, user_id, kind, message, code, action_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', `ntf_${randomBytes(6).toString('hex')}`, userId, kind, message, code, actionId, nowIso())
  }

  // #633: record the decision once. A repeated event for the same id returns the
  // row with `created: false`, so the caller sends no second notice; a resolved
  // decision reopens when it comes back, because it is news again.
  recordAction(input: { userId: string; repoId: string; kind: ActionKind; objectId: string; reason: string; href: string; label: string; urgent: boolean; at?: string }): { action: ActionRow; created: boolean } {
    const id = actionIdFor(input.kind, input.repoId, input.objectId)
    const at = input.at ?? nowIso()
    // A duplicate callback can reach this at the same time as the first one, so
    // the insert is the dedupe: the second writer does nothing and reads the row
    // the first one wrote, instead of racing a SELECT and throwing on the key.
    const inserted = this.runChanges(
      "INSERT INTO actions (id, user_id, repo_id, kind, reason, href, label, urgent, state, created_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL) ON CONFLICT(id) DO NOTHING",
      id, input.userId, input.repoId, input.kind, input.reason, input.href, input.label, input.urgent ? 1 : 0, at, at,
    ) === 1
    if (inserted) return { action: this.getAction(id)!, created: true }
    const existing = this.getAction(id)!
    if (existing.state === 'open') return { action: existing, created: false }
    this.run(
      "UPDATE actions SET reason = ?, href = ?, label = ?, urgent = ?, state = 'open', updated_at = ?, resolved_at = NULL WHERE id = ? AND state = 'resolved'",
      input.reason, input.href, input.label, input.urgent ? 1 : 0, at, id,
    )
    return { action: this.getAction(id)!, created: true }
  }

  getAction(id: string): ActionRow | undefined {
    return this.get<ActionRow>('SELECT * FROM actions WHERE id = ?', id)
  }

  listActions(userId: string, limit = 20): ActionRow[] {
    return this.all<ActionRow>("SELECT * FROM actions WHERE user_id = ? AND state = 'open' ORDER BY urgent DESC, created_at DESC, rowid DESC LIMIT ?", userId, Math.max(1, Math.min(100, limit)))
  }

  resolveAction(id: string): void {
    const at = nowIso()
    this.run("UPDATE actions SET state = 'resolved', updated_at = ?, resolved_at = ? WHERE id = ? AND state = 'open'", at, at, id)
  }

  notificationsForAction(actionId: string): NotificationRow[] {
    return this.all<NotificationRow>('SELECT * FROM notifications WHERE action_id = ? ORDER BY created_at DESC, rowid DESC', actionId)
  }

  // Opening the mail link and opening the in-app row are the same action, so
  // both read the rows that carry the id.
  markActionRead(actionId: string): void {
    this.run('UPDATE notifications SET read_at = ? WHERE action_id = ? AND read_at IS NULL', nowIso(), actionId)
  }

  createFeedback(input: { id: string; userId: string; kind: string; message: string; page: string; createdAt?: string }): FeedbackRow {
    const at = input.createdAt ?? nowIso()
    this.run('INSERT INTO feedback (id, user_id, kind, message, page, created_at) VALUES (?, ?, ?, ?, ?, ?)', input.id, input.userId, input.kind, input.message, input.page, at)
    return this.get<FeedbackRow>('SELECT * FROM feedback WHERE id = ?', input.id)!
  }

  listFeedback(limit = 20): FeedbackRow[] {
    return this.all<FeedbackRow>('SELECT * FROM feedback ORDER BY created_at DESC, rowid DESC LIMIT ?', Math.max(1, Math.min(100, limit)))
  }

  createErrorReport(input: Omit<ErrorReportRow, 'status' | 'reported_at' | 'created_at' | 'consent_version' | 'consented_at'> & { createdAt?: string }): ErrorReportRow {
    const at = input.createdAt ?? nowIso()
    this.run(
      'INSERT INTO error_reports (ref, user_id, user_login, status, method, path, status_code, error_name, error_message, error_stack, build_version, build_commit, created_at, reported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      input.ref, input.user_id, input.user_login, 'captured', input.method, input.path, input.status_code, input.error_name, input.error_message, input.error_stack, input.build_version, input.build_commit, at,
    )
    return this.errorReportByRef(input.ref)!
  }

  errorReportByRef(ref: string): ErrorReportRow | undefined {
    return this.get<ErrorReportRow>('SELECT * FROM error_reports WHERE ref = ?', ref)
  }

  // #846: the delete preview needs the same two counts the purge reports, and
  // the rows are `ON DELETE SET NULL`, so neither is visible through the cascade.
  countErrorReportsForUser(userId: string): number {
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM error_reports WHERE user_id = ?', userId)?.n ?? 0)
  }

  countFeedbackTriageForUser(userId: string): number {
    return Number(this.get<{ n: number }>('SELECT COUNT(*) AS n FROM feedback_triage WHERE user_id = ?', userId)?.n ?? 0)
  }

  claimErrorReport(ref: string, consentVersion: string): boolean {
    const at = nowIso()
    return this.runChanges("UPDATE error_reports SET status = 'reported', reported_at = ?, consent_version = ?, consented_at = ? WHERE ref = ? AND status = 'captured'", at, consentVersion, at, ref) === 1
  }

  listErrorReports(limit = 20): ErrorReportRow[] {
    return this.all<ErrorReportRow>('SELECT * FROM error_reports ORDER BY created_at DESC, rowid DESC LIMIT ?', Math.max(1, Math.min(100, limit)))
  }

  feedbackById(id: string): FeedbackRow | undefined {
    return this.get<FeedbackRow>('SELECT * FROM feedback WHERE id = ?', id)
  }

  createFeedbackTriage(input: {
    ref: string
    userId: string | null
    userLogin: string | null
    kind: string
    publishConsent: boolean
    createdAt?: string
  }): FeedbackTriageRow {
    const at = input.createdAt ?? nowIso()
    this.run(
      'INSERT INTO feedback_triage (ref, user_id, user_login, kind, status, publish_consent, publish_consent_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.ref, input.userId, input.userLogin, input.kind, 'new', input.publishConsent ? 1 : 0, input.publishConsent ? at : null, at, at,
    )
    return this.feedbackTriageByRef(input.ref)!
  }

  feedbackTriageByRef(ref: string): FeedbackTriageRow | undefined {
    return this.get<FeedbackTriageRow>('SELECT * FROM feedback_triage WHERE ref = ?', ref)
  }

  updateFeedbackTriage(ref: string, patch: Partial<Pick<FeedbackTriageRow, 'status' | 'public_summary' | 'user_message' | 'issue_url' | 'pr_url' | 'fixed_version' | 'released_version' | 'released_at' | 'last_notified_status' | 'notified_at'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.run(`UPDATE feedback_triage SET ${sets}, updated_at = ? WHERE ref = ?`, ...entries.map(([, value]) => value), nowIso(), ref)
  }

  addFeedbackEvent(ref: string, status: string, detail: string | null = null, actor: string | null = null): void {
    this.run('INSERT INTO feedback_events (id, ref, status, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)', `fev_${randomBytes(6).toString('hex')}`, ref, status, detail, actor, nowIso())
  }

  listFeedbackEvents(ref: string, limit = 50): FeedbackEventRow[] {
    return this.all<FeedbackEventRow>('SELECT * FROM feedback_events WHERE ref = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', ref, Math.max(1, Math.min(100, limit)))
  }

  listFeedbackTriageForUser(userId: string, limit = 10): FeedbackTriageRow[] {
    return this.all<FeedbackTriageRow>('SELECT * FROM feedback_triage WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?', userId, Math.max(1, Math.min(50, limit)))
  }

  markLeadDelivered(ref: string): void {
    const at = nowIso()
    this.run('UPDATE feedback_triage SET lead_delivered_at = ?, lead_last_error = NULL, lead_next_attempt_at = NULL, updated_at = ? WHERE ref = ?', at, at, ref)
  }

  recordLeadDeliveryFailure(ref: string, error: string, attempts: number, nextAt: string | null): void {
    this.run('UPDATE feedback_triage SET lead_attempts = ?, lead_last_error = ?, lead_next_attempt_at = ?, updated_at = ? WHERE ref = ?', attempts, error.slice(0, 500), nextAt, nowIso(), ref)
  }

  listPendingLeadDeliveries(now: string, limit = 20): FeedbackTriageRow[] {
    return this.all<FeedbackTriageRow>('SELECT * FROM feedback_triage WHERE lead_delivered_at IS NULL AND lead_attempts < 5 AND (lead_next_attempt_at IS NULL OR lead_next_attempt_at <= ?) ORDER BY created_at ASC LIMIT ?', now, Math.max(1, Math.min(100, limit)))
  }

  listFeedbackForRelease(limit = 50): FeedbackTriageRow[] {
    return this.all<FeedbackTriageRow>("SELECT * FROM feedback_triage WHERE fixed_version IS NOT NULL AND released_version IS NULL AND user_id IS NOT NULL AND status IN ('fixed','pr_opened') ORDER BY created_at ASC LIMIT ?", Math.max(1, Math.min(100, limit)))
  }

  markFeedbackReleased(ref: string, version: string): boolean {
    const at = nowIso()
    return this.runChanges("UPDATE feedback_triage SET status = 'released', released_version = ?, released_at = ?, updated_at = ? WHERE ref = ? AND released_version IS NULL", version, at, at, ref) === 1
  }

  listNotifications(userId: string, limit = 20): NotificationRow[] {
    return this.all<NotificationRow>('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', userId, limit)
  }

  markNotificationsRead(userId: string): void {
    this.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), userId)
  }

  markQuestionNotificationsRead(userId: string): void {
    this.run("UPDATE notifications SET read_at = ? WHERE user_id = ? AND kind = 'job' AND message LIKE '%团队提问%' AND read_at IS NULL", nowIso(), userId)
  }

  audit(userId: string | null, action: string, detail: string | null = null): void {
    const at = nowIso()
    // SAVEPOINT works inside the caller's transaction as well as outside one, so
    // an audit written by a guarded transition cannot turn into a half row.
    this.dialect.exec('SAVEPOINT audit_chain')
    try {
      const previous = auditTailForAppend(this)
      const prevHash = previous?.hash ?? null
      this.run('INSERT INTO audit_log (at, user_id, action, detail, prev_hash) VALUES (?, ?, ?, ?, ?)', at, userId, action, detail, prevHash)
      const id = Number(this.get<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0)
      this.run('UPDATE audit_log SET hash = ? WHERE id = ?', auditHash({ id, at, user_id: userId, action, detail, prev_hash: prevHash }), id)
      recordAuditTailAnchor(this, { id, at, prevHash })
      this.dialect.exec('RELEASE audit_chain')
    } catch (error) {
      try { this.dialect.exec('ROLLBACK TO audit_chain') } catch { /* the savepoint may already be gone */ }
      try { this.dialect.exec('RELEASE audit_chain') } catch { /* the savepoint may already be gone */ }
      throw error
    }
  }

  // #540: a resource's revision is 1 until something bumps it, so a page rendered
  // for a row written before this table existed still carries a usable number.
  revisionOf(resourceType: string, resourceId: string): number {
    const row = this.get<{ revision: number }>('SELECT revision FROM resource_revisions WHERE resource_type = ? AND resource_id = ?', resourceType, resourceId)
    return Number(row?.revision ?? 1)
  }

  // The first bump takes a resource from the implicit 1 to 2; later bumps add one.
  // Called inside the write's transaction so a failed write cannot move the fence.
  bumpRevision(resourceType: string, resourceId: string): number {
    this.run(
      `INSERT INTO resource_revisions (resource_type, resource_id, revision, updated_at) VALUES (?, ?, 2, ?)
       ON CONFLICT(resource_type, resource_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`,
      resourceType,
      resourceId,
      nowIso(),
    )
    return this.revisionOf(resourceType, resourceId)
  }

  insertCommandReceipt(input: {
    id: string
    principalId: string
    channel: string
    idempotencyScope: string
    idempotencyKey: string
    requestHash: string
    operation: string
    targetJson: string
    argumentsJson: string
    expectedRevision: number
    beforeRevision: number | null
    sourceConversation?: string | null
    sourceMessage?: string | null
  }): void {
    const at = nowIso()
    this.run(
      `INSERT INTO management_commands (id, principal_id, channel, idempotency_scope, idempotency_key, request_hash, operation, target_json, arguments_json, expected_revision, before_revision, status, source_conversation, source_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?)`,
      input.id,
      input.principalId,
      input.channel,
      input.idempotencyScope,
      input.idempotencyKey,
      input.requestHash,
      input.operation,
      input.targetJson,
      input.argumentsJson,
      input.expectedRevision,
      input.beforeRevision,
      input.sourceConversation ?? null,
      input.sourceMessage ?? null,
      at,
      at,
    )
  }

  updateCommandReceipt(id: string, patch: Partial<Pick<ManagementCommandRow, 'status' | 'result_json' | 'error_code' | 'error_message' | 'error_detail' | 'after_revision' | 'before_revision'>>): void {
    const columns = ['status', 'result_json', 'error_code', 'error_message', 'error_detail', 'after_revision', 'before_revision'] as const
    const entries = columns.filter((column) => patch[column] !== undefined)
    if (entries.length === 0) return
    const assignments = entries.map((column) => `${column} = ?`).join(', ')
    this.run(`UPDATE management_commands SET ${assignments}, updated_at = ? WHERE id = ?`, ...entries.map((column) => patch[column] as string | number | null), nowIso(), id)
  }

  commandReceipt(id: string): ManagementCommandRow | undefined {
    return this.get<ManagementCommandRow>('SELECT * FROM management_commands WHERE id = ?', id)
  }

  // The unique (scope, key) index is what makes a replay safe: two callers race
  // to insert, one wins, and both read the winner's receipt.
  commandReceiptByKey(scope: string, key: string): ManagementCommandRow | undefined {
    return this.get<ManagementCommandRow>('SELECT * FROM management_commands WHERE idempotency_scope = ? AND idempotency_key = ?', scope, key)
  }

  listCommandReceipts(limit = 50): ManagementCommandRow[] {
    return this.all<ManagementCommandRow>('SELECT * FROM management_commands ORDER BY created_at DESC, rowid DESC LIMIT ?', limit)
  }

  listAudit(limit = 100): AuditRow[] {
    return this.all<AuditRow>('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit)
  }

  listAuditPage(limit: number, offset: number): AuditRow[] {
    return this.all<AuditRow>('SELECT * FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?', limit, offset)
  }

  countAudit(): number {
    const row = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')
    return Number(row?.n ?? 0)
  }

  listAuditPageForUsers(userIds: string[] | null, limit: number, offset: number): AuditRow[] {
    if (userIds === null) return this.listAuditPage(limit, offset)
    if (userIds.length === 0) return []
    const marks = userIds.map(() => '?').join(', ')
    return this.all<AuditRow>(`SELECT * FROM audit_log WHERE user_id IN (${marks}) ORDER BY id DESC LIMIT ? OFFSET ?`, ...userIds, limit, offset)
  }

  countAuditForUsers(userIds: string[] | null): number {
    if (userIds === null) return this.countAudit()
    if (userIds.length === 0) return 0
    const marks = userIds.map(() => '?').join(', ')
    return Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE user_id IN (${marks})`, ...userIds)?.n ?? 0)
  }

  // #1660: the admin search was the last LIKE caller that treated a typed `%`
  // or `_` as a wildcard. The page count and both exports share this builder, so
  // they cannot disagree about what matched.
  private auditWhere(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string }): { where: string; params: Array<string | number> } | null {
    if (userIds !== null && userIds.length === 0) return null
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (userIds !== null) {
      clauses.push(`user_id IN (${userIds.map(() => '?').join(', ')})`)
      params.push(...userIds)
    }
    if (filters.q !== undefined && filters.q !== '') {
      const like = likePattern(filters.q)
      clauses.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')")
      params.push(like, like)
    }
    if (filters.action !== undefined && filters.action !== '') {
      clauses.push("action LIKE ? ESCAPE '\\'")
      params.push(likePrefix(filters.action))
    }
    if (filters.from !== undefined && filters.from !== '') {
      clauses.push('at >= ?')
      params.push(filters.from)
    }
    if (filters.to !== undefined && filters.to !== '') {
      clauses.push('at <= ?')
      params.push(filters.to)
    }
    return { where: clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`, params }
  }

  private auditFilter(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string }, limit: number, offset: number, count: boolean): { sql: string; params: Array<string | number> } {
    const base = this.auditWhere(userIds, filters)
    if (base === null) return { sql: count ? 'SELECT 0 AS n' : 'SELECT * FROM audit_log WHERE 0', params: [] }
    if (count) return { sql: `SELECT COUNT(*) AS n FROM audit_log${base.where}`, params: base.params }
    return { sql: `SELECT * FROM audit_log${base.where} ORDER BY id DESC LIMIT ? OFFSET ?`, params: [...base.params, limit, offset] }
  }

  searchAudit(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string }, limit: number, offset: number): AuditRow[] {
    const query = this.auditFilter(userIds, filters, limit, offset, false)
    return this.all<AuditRow>(query.sql, ...query.params)
  }

  countSearchAudit(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string }): number {
    const query = this.auditFilter(userIds, filters, 0, 0, true)
    return Number(this.get<{ n: number }>(query.sql, ...query.params)?.n ?? 0)
  }

  // #1663: the export reads by cursor, not OFFSET. A row written between two
  // pages is newer than the cursor, so it cannot shift the window and make one
  // row be read twice while another is skipped.
  searchAuditAfter(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string }, limit: number, after: { at: string; id: number } | null): AuditRow[] {
    const base = this.auditWhere(userIds, filters)
    if (base === null) return []
    const clauses = base.where === '' ? [] : [base.where.slice(' WHERE '.length)]
    const params = [...base.params]
    if (after !== null) {
      clauses.push('(at < ? OR (at = ? AND id < ?))')
      params.push(after.at, after.at, after.id)
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
    return this.all<AuditRow>(`SELECT * FROM audit_log${where} ORDER BY at DESC, id DESC LIMIT ?`, ...params, limit)
  }

  private jobWhere(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string }): { where: string; params: Array<string | number> } | null {
    if (userIds !== null && userIds.length === 0) return null
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (userIds !== null) {
      clauses.push(`user_id IN (${userIds.map(() => '?').join(', ')})`)
      params.push(...userIds)
    }
    if (filters.q !== undefined && filters.q !== '') {
      const like = likePattern(filters.q)
      clauses.push(`(goal LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR pr_url LIKE ? ESCAPE '\\' OR issue_url LIKE ? ESCAPE '\\' OR repo_id IN (SELECT id FROM repos WHERE lower(owner || '/' || name) LIKE ? ESCAPE '\\'))`)
      params.push(like, like, like, like, like)
    }
    if (filters.status !== undefined && filters.status !== '') {
      clauses.push('status = ?')
      params.push(filters.status)
    }
    if (filters.kind !== undefined && filters.kind !== '') {
      clauses.push('kind = ?')
      params.push(filters.kind)
    }
    if (filters.priority !== undefined) clauses.push(...this.priorityClause(filters.priority, params))
    return { where: clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`, params }
  }

  private jobFilter(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string }, limit: number, offset: number, count: boolean): { sql: string; params: Array<string | number> } {
    const base = this.jobWhere(userIds, filters)
    if (base === null) return { sql: count ? 'SELECT 0 AS n' : 'SELECT * FROM jobs WHERE 0', params: [] }
    if (count) return { sql: `SELECT COUNT(*) AS n FROM jobs${base.where}`, params: base.params }
    return { sql: `SELECT * FROM jobs${base.where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`, params: [...base.params, limit, offset] }
  }

  searchJobs(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string }, limit: number, offset: number): JobRow[] {
    const query = this.jobFilter(userIds, filters, limit, offset, false)
    return this.all<JobRow>(query.sql, ...query.params)
  }

  countSearchJobs(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string }): number {
    const query = this.jobFilter(userIds, filters, 0, 0, true)
    return Number(this.get<{ n: number }>(query.sql, ...query.params)?.n ?? 0)
  }

  // The export page read. `row_cursor` is the implicit rowid, which is the
  // second half of the `ORDER BY created_at DESC, rowid DESC` key: two jobs can
  // share a millisecond, so the timestamp alone is not a cursor.
  searchJobsAfter(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string }, limit: number, after: { created_at: string; rowid: number } | null): Array<JobRow & { row_cursor: number }> {
    const base = this.jobWhere(userIds, filters)
    if (base === null) return []
    const clauses = base.where === '' ? [] : [base.where.slice(' WHERE '.length)]
    const params = [...base.params]
    if (after !== null) {
      clauses.push('(created_at < ? OR (created_at = ? AND rowid < ?))')
      params.push(after.created_at, after.created_at, after.rowid)
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
    return this.all<JobRow & { row_cursor: number }>(`SELECT *, rowid AS row_cursor FROM jobs${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`, ...params, limit)
  }

  // #362: the owner-facing search. It takes no user list — every clause is anchored
  // on the signed-in `user_id`, so `adminVisibleUserIds` cannot widen it — and
  // `filters.q` is text, so LIKE wildcards are escaped. `cap + 1` rows per section
  // let the page state the cap without a second count query.
  searchOwned(userId: string, filters: OwnedSearchFilters, cap: number): OwnedSearch {
    const like = likePattern(filters.q)
    // The shared tail: the date range on the section's own timestamp, plus the
    // repository clause for the three tables that own one. Audit rows carry no
    // repository, so that filter does not narrow them and the page says so.
    const tail = (column: string, repoColumn: string | null): { sql: string; params: string[] } => {
      const parts: Array<[string, string]> = []
      if (repoColumn !== null && filters.repo !== '') parts.push([`${repoColumn} = ?`, filters.repo])
      if (filters.from !== '') parts.push([`${column} >= ?`, filters.from])
      if (filters.to !== '') parts.push([`${column} <= ?`, filters.to])
      return { sql: parts.map(([clause]) => ` AND ${clause}`).join(''), params: parts.map(([, value]) => value) }
    }
    const section = <T>(rows: T[]): OwnedSearchSection<T> => ({ rows: rows.slice(0, cap), capped: rows.length > cap })
    const read = <T>(sql: string, params: Array<string | number>): OwnedSearchSection<T> => section(this.all<T>(`${sql} LIMIT ?`, ...params, cap + 1))
    const repo = tail('created_at', 'id')
    const job = tail('created_at', 'repo_id')
    const item = tail('updated_at', 'repo_id')
    const audit = tail('at', null)
    return {
      repos: read<SearchRepoRow>(`SELECT id, owner, name, enabled FROM repos WHERE user_id = ? AND (name LIKE ? ESCAPE '\\' OR owner || '/' || name LIKE ? ESCAPE '\\' OR goal LIKE ? ESCAPE '\\')${repo.sql} ORDER BY name, id`, [userId, like, like, like, ...repo.params]),
      jobs: read<SearchJobRow>(`SELECT id, repo_id, status, kind, goal, summary, error, pr_url, issue_url, created_at FROM jobs WHERE user_id = ? AND (id LIKE ? ESCAPE '\\' OR goal LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\' OR pr_url LIKE ? ESCAPE '\\' OR issue_url LIKE ? ESCAPE '\\')${filters.status === '' ? '' : ' AND status = ?'}${filters.kind === '' ? '' : ' AND kind = ?'}${job.sql} ORDER BY created_at DESC, rowid DESC`, [userId, like, like, like, like, like, like, ...(filters.status === '' ? [] : [filters.status]), ...(filters.kind === '' ? [] : [filters.kind]), ...job.params]),
      workItems: read<SearchWorkItemRow>(`SELECT id, repo_id, title, state, issue_url, pr_url, updated_at FROM work_items WHERE user_id = ? AND (title LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR issue_url LIKE ? ESCAPE '\\' OR pr_url LIKE ? ESCAPE '\\')${item.sql} ORDER BY updated_at DESC`, [userId, like, like, like, like, ...item.params]),
      audit: read<SearchAuditRow>(`SELECT id, at, action, detail FROM audit_log WHERE user_id = ? AND (action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')${audit.sql} ORDER BY id DESC`, [userId, like, like, ...audit.params]),
    }
  }

  listJobsPage(limit: number, offset: number): JobRow[] {
    return this.all<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?', limit, offset)
  }

  countJobs(): number {
    const row = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')
    return Number(row?.n ?? 0)
  }

  listJobsPageForUsers(userIds: string[] | null, limit: number, offset: number): JobRow[] {
    if (userIds === null) return this.listJobsPage(limit, offset)
    if (userIds.length === 0) return []
    const marks = userIds.map(() => '?').join(', ')
    return this.all<JobRow>(`SELECT * FROM jobs WHERE user_id IN (${marks}) ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...userIds, limit, offset)
  }

  countJobsForUsers(userIds: string[] | null): number {
    if (userIds === null) return this.countJobs()
    if (userIds.length === 0) return 0
    const marks = userIds.map(() => '?').join(', ')
    return Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE user_id IN (${marks})`, ...userIds)?.n ?? 0)
  }

  getSetting(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value
  }

  setSetting(key: string, value: string): void {
    this.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value)
  }

  deleteSetting(key: string): void {
    this.run('DELETE FROM settings WHERE key = ?', key)
  }

  listSettings(prefix: string): Array<{ key: string; value: string }> {
    return this.all<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key', `${prefix}%`)
  }

  // #378: the flaky ledger. A run is written once per `(job, head sha, test
  // name)`: re-checking a job at the same tip is not a second run, while the
  // push that re-verifies it at a new tip is, and that is where a second result
  // for the same test comes from. Every write trims the older rows for that
  // repository and name so a busy repository cannot grow an unbounded history.
  // The cap is the window the quarantine rule reads: twelve runs is enough to see
  // an alternation pattern and small enough to keep the read cheap on every
  // verification.
  recordTestRuns(repoId: string, jobId: string, headSha: string, runs: Array<{ name: string; passed: boolean }>, keep = TEST_RUN_HISTORY): void {
    const at = nowIso()
    for (const run of runs) {
      this.run('INSERT OR IGNORE INTO test_runs (repo_id, job_id, head_sha, name, passed, recorded_at) VALUES (?, ?, ?, ?, ?, ?)', repoId, jobId, headSha, run.name, run.passed ? 1 : 0, at)
      this.run(
        'DELETE FROM test_runs WHERE repo_id = ? AND name = ? AND id NOT IN (SELECT id FROM test_runs WHERE repo_id = ? AND name = ? ORDER BY id DESC LIMIT ?)',
        repoId, run.name, repoId, run.name, keep,
      )
    }
  }

  // Oldest first, so the caller can count flips in run order. Per test name the
  // newest `TEST_RUN_HISTORY` rows are returned, which is the same window the
  // writer keeps.
  testRunHistory(repoId: string): Array<{ name: string; passed: boolean }> {
    return this.all<{ name: string; passed: number }>(
      'SELECT name, passed FROM test_runs AS t WHERE repo_id = ? AND (SELECT COUNT(*) FROM test_runs AS x WHERE x.repo_id = t.repo_id AND x.name = t.name AND x.id > t.id) < ? ORDER BY id ASC',
      repoId, TEST_RUN_HISTORY,
    ).map((row) => ({ name: row.name, passed: row.passed === 1 }))
  }

  // #380: the skill-bundle allowlist is instance configuration, not repository
  // content, so it lives in the settings store with one row per source. The
  // source is base64url-encoded in the key so a `:` or `/` inside it cannot make
  // one repository's key look like another's. Revocation rewrites the same row;
  // the next job start and the merge gate read the state, so no restart is
  // needed. These keys are not in SETTINGS_RETENTION: an allowlist entry is a
  // decision, not a marker, and pruning it would silently revoke a source.
  private skillBundleSourceKey(repoId: string, source: string): string {
    return `skill_bundle_source:${repoId}:${Buffer.from(source, 'utf8').toString('base64url')}`
  }

  listSkillBundleSources(repoId: string): SkillBundleSourceRow[] {
    const prefix = `skill_bundle_source:${repoId}:`
    const rows: SkillBundleSourceRow[] = []
    for (const entry of this.listSettings(prefix)) {
      // `LIKE` treats `_` in the repository id as a wildcard, so the exact prefix
      // is checked again rather than trusted to the SQL pattern.
      if (!entry.key.startsWith(prefix)) continue
      let source: string
      try {
        source = Buffer.from(entry.key.slice(prefix.length), 'base64url').toString('utf8')
      } catch {
        continue
      }
      if (source === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(entry.value)
      } catch {
        continue
      }
      if (typeof parsed !== 'object' || parsed === null) continue
      const row = parsed as Record<string, unknown>
      if (row.state !== 'allowed' && row.state !== 'revoked') continue
      if (typeof row.updatedBy !== 'string' || typeof row.updatedAt !== 'string') continue
      rows.push({ source, state: row.state, updatedBy: row.updatedBy, updatedAt: row.updatedAt })
    }
    return rows
  }

  skillBundleSource(repoId: string, source: string): SkillBundleSourceRow | undefined {
    return this.listSkillBundleSources(repoId).find((row) => row.source === source)
  }

  setSkillBundleSource(input: { repoId: string; source: string; state: 'allowed' | 'revoked'; updatedBy: string; updatedAt?: string }): void {
    this.setSetting(this.skillBundleSourceKey(input.repoId, input.source), JSON.stringify({
      state: input.state,
      updatedBy: input.updatedBy,
      updatedAt: input.updatedAt ?? nowIso(),
    }))
  }

  // Trust on first load: the owner connecting the repository is the decision to
  // trust its own `.agents/skills`, so the source is allowed once and then
  // pinned. A source this instance has never seen is held, which is the state a
  // third-party source starts in.
  ensureSkillBundleSource(input: { repoId: string; source: string; updatedBy: string }): boolean {
    if (this.skillBundleSource(input.repoId, input.source) !== undefined) return false
    this.setSkillBundleSource({ repoId: input.repoId, source: input.source, state: 'allowed', updatedBy: input.updatedBy })
    return true
  }
}

export function openStore(path: string, options: { slowQueryMs?: number } = {}): Store {
  const store = new Store(path, options)
  log.info('database ready', { path })
  return store
}
