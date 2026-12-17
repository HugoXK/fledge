// #1387: the storage seam, per unit rather than one Store-wide interface.
//
// `Store` is a concrete SQLite class with more than a hundred methods, and a
// literal interface of all of them would be larger than the change that needs it.
// So the seam is declared where a unit actually reads storage, and `Store`
// satisfies the interfaces structurally — nobody is rewritten for the seam's sake.
//
// #1403 (slice b) adds the groups `src/app.ts` reads and composes them as
// `AppStore`; the route handlers keep their bodies, and `src/views/` still needs
// no store at all.

import type {
  RetentionId, RetentionWindows
} from '../scripts/lib/retention.mjs'
import type {
  ActionRow, AlertView, ApiTokenRow, AuditRow, BudgetScopeRow, DeploymentInput, DeploymentRollbackInput, DeploymentRollbackRow, DeploymentRow,
  ErrorReportRow, FeedbackEventRow, FeedbackRow, FeedbackTriageRow, GateSessionInput, GateSessionRow, GateSessionStatus, JobContextFileRow,
  JobContextRow, JobEventRow, JobRow, MemoryWriteInput, MemoryWriteResult, ModelProviderRow, NotificationOutboxRow, NotificationOutboxState,
  NotificationRow, OAuthStateRow, OwnedSearch, OwnedSearchFilters, PostmortemRecurrenceRow, PostmortemRow, ProjectMemoryRow, ProjectMemoryVersionRow,
  ProviderModelRow, PurgeEvent, PurgeUserRowsResult, ReleaseRow, ReleaseTrackingPatch, RepoBotModelRow, RepoInstanceRow, RepoProviderModelRow, RepoRow,
  RepoRuleOverrideRow, ReviewTrendWindow, ScheduleOccurrenceRow, ScheduleRow, SecurityFindingRow, SessionRow, Store, StrategyBundleRow, StrategyPointers,
  TaskRelationRow, TrialCandidate, UserRole, UserRow, UserStatus, WorkItemRow, WorkflowFailureRow, WorkflowFailureStatus
} from './db.js'
import type {
  DeliveryOutcomeRow
} from './lib/deliveryOutcome.js'
import type {
  SkillBundleSourceRow
} from './lib/skillBundle.js'
import type {
  CostReport
} from './metrics/cost.js'
import type {
  ProductLoopSnapshot
} from './metrics/product.js'

/** The key/value settings a unit reads or writes; one row per key. */
export interface SettingsStore {
  getSetting(key: string): string | undefined
  setSetting(key: string, value: string): void
  deleteSetting(key: string): void
}

/** The audit trail a unit appends to; a read of it is not part of this seam. */
export interface EventsStore {
  event(name: string, input?: { userId?: string | null; repoId?: string | null; jobId?: string | null; meta?: string | null }): void
  recordJobEvent(input: {
    jobId: string
    repoId?: string | null
    userId?: string | null
    kind: string
    role?: string | null
    step?: string | null
    meta?: string | null
    at?: string
  }): void
}

/** What the queue dispatcher needs to take the next queued job, and nothing else. */
export interface QueueStore {
  countRunningJobs(): number
  claimQueuedJob(owner: string, leaseMs: number): JobRow | undefined
}

/** What the lease heartbeat needs to renew one live lease and read one job. */
export interface LeaseHeartbeatStore {
  renewJobLease(id: string, owner: string, leaseMs: number): boolean
  getJob(id: string): JobRow | undefined
  /** #1585: a closed store cannot renew, so a heartbeat must ask before it tries. */
  isClosed(): boolean
}

/**
 * #1389: what a worker process needs — to claim, to renew, to settle the lease it
 * holds at shutdown, and to leave the forced-release reason on the job's own
 * trail. Narrow on purpose: a fake with these methods drives the loop.
 */
export interface WorkerStore extends LeaseHeartbeatStore {
  countRunningJobs(): number
  claimQueuedJob(owner: string, leaseMs: number): JobRow | undefined
  /**
   * #247's guarded transition: the row leaves its dispatch and the attempt it
   * started is finalised in the same transaction, both fenced on the lease
   * epoch. A worker whose lease was taken over loses the transition and writes
   * nothing, so the shutdown release cannot clear somebody else's claim.
   */
  claimJobTerminal(
    jobId: string,
    status: string,
    fingerprint: string | null,
    patch: Record<string, unknown>,
    attempt?: { epoch: number; outcome: 'succeeded' | 'failed' | 'reaped'; error?: string | null },
  ): boolean
  recordJobEvent(input: {
    jobId: string
    repoId?: string | null
    userId?: string | null
    kind: string
    step?: string | null
    meta?: string | null
  }): void
  audit(userId: string | null, action: string, detail?: string | null): void
}

/** The job lifecycle a route reads: rows, pages, decisions, and the dispatch facts the dashboard renders. */
export interface JobsStore {
  activeJobForRepo(repoId: string): JobRow | undefined
  cleanupOrphans(): { retries: number; followups: number; refusals: number; jobEvents: number; instances: number; }
  countAgentNotesForJob(jobId: string): number
  countJobsForRepo(repoId: string): number
  countJobsForUser(userId: string, filter?: { repo?: string; status?: string; kind?: string; priority?: string; }): number
  countJobsForUsers(userIds: string[] | null): number
  countSearchJobs(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string; }): number
  failedJobsSince(sinceIso: string, limit?: number): JobRow[]
  firstJobForUser(userId: string): JobRow | undefined
  getJob(id: string): JobRow | undefined
  getJobContext(jobId: string): JobContextRow | undefined
  getJobContextFile(jobId: string, path: string): JobContextFileRow | undefined
  getPostmortemForJob(jobId: string): PostmortemRow | undefined
  jobCursorForUser(userId: string, jobId: string): { createdAt: string; rowid: number; } | undefined
  latestJobByPrUrl(userId: string, prUrl: string): JobRow | undefined
  latestJobForWorkItem(workItemId: string): JobRow | undefined
  listActiveJobs(): JobRow[]
  listActiveJobsForUser(userId: string): JobRow[]
  listJobDecisionsForRepo(repoId: string, limit?: number): JobRow[]
  listJobEvents(jobId: string, limit?: number): JobEventRow[]
  listJobs(userId: string, limit?: number): JobRow[]
  listJobsForRepo(repoId: string, limit?: number): JobRow[]
  listJobsForUserAfter(userId: string, limit: number, after: { createdAt: string; rowid: number; } | null): JobRow[]
  listJobsPageForRepo(repoId: string, limit: number, offset: number): JobRow[]
  listJobsPageForUser(userId: string, limit: number, offset: number, filter?: { repo?: string; status?: string; kind?: string; priority?: string; }): JobRow[]
  listJobsPageForUsers(userIds: string[] | null, limit: number, offset: number): JobRow[]
  listPostmortemRecurrences(repoId?: string): PostmortemRecurrenceRow[]
  listPostmortemsForRepo(repoId: string, options?: { openOnly?: boolean; }): PostmortemRow[]
  listPrJobsForRepo(repoId: string, limit?: number): JobRow[]
  listQueuedJobs(): JobRow[]
  listWorkflowFailuresForRepo(repoId: string, limit?: number): WorkflowFailureRow[]
  newestSucceededDispatch(repoId: string): ScheduleOccurrenceRow | undefined
  pendingPlanJob(repoId: string, finishedAfterIso: string): JobRow | undefined
  previousJobWithBundle(repoId: string, jobId: string): JobRow | undefined
  previousStrategyJob(repoId: string, jobId: string): JobRow | undefined
  queuePosition(id: string): number | null
  recordPostMergeFailure(repoId: string, mergeCommit: string, at: string): boolean
  recordWorkflowFailure(input: { id: string; repoId: string; runId: number; attempt: number; workflowName: string; headSha: string; headBranch: string; event: string; status: WorkflowFailureStatus; reason: string | null; runUrl: string; }): { row: WorkflowFailureRow; created: boolean; }
  searchJobs(userIds: string[] | null, filters: { q?: string; status?: string; kind?: string; priority?: string; }, limit: number, offset: number): JobRow[]
  updateJob(id: string, patch: Partial<Pick<JobRow, 'status' | 'branch' | 'pr_url' | 'issue_url' | 'pr_state' | 'review_score' | 'attribution_json' | 'attribution_ground_json' | 'evidence_json' | 'checkpoint' | 'team_stats_json' | 'summary' | 'error' | 'error_code' | 'cost_usd' | 'started_at' | 'last_callback_at' | 'finished_at' | 'base_branch' | 'work_item_id' | 'priority' | 'plan_approved_at' | 'plan_approved_by' | 'plan_rejected_at' | 'plan_hash' | 'plan_reject_reason' | 'plan_allow_paths' | 'plan_deny_paths' | 'base_sha' | 'policy_hash' | 'temporal_json' | 'path_guard_json' | 'verification_json' | 'decision_json' | 'continuity_json' | 'model_json' | 'provider_model' | 'provider_region' | 'provider_label' | 'provider_id' | 'output_kind' | 'work_type' | 'triage_json' | 'continuity_used' | 'carry_over_json' | 'retry_attempt' | 'retry_of' | 'lease_owner' | 'lease_until' | 'lease_epoch' | 'callback_secret_enc' | 'platform_token_enc' | 'skill_bundle_hash' | 'skill_bundle_json' | 'skill_state' | 'context_bundle_hash' | 'context_bundle_json' | 'context_bundle_state' | 'adherence_status' | 'adherence_json'>>): void
  updateJobsPrState(prUrl: string, state: string, userId: string): number
  updateWorkflowFailureLog(id: string, input: { excerpt: string | null; error: string | null; }): void
}
/** Repositories, their installations, the per-repo rules and the webhook deliveries that land on them. */
export interface ReposStore {
  claimWebhookDelivery(deliveryId: string, event: string, action: string | null, input?: { payloadJson?: string | null; repositoryFullName?: string | null; installationId?: number | null; }): boolean
  countRepoInstances(excludeRepoId?: string): number
  countRepoInstancesForUser(userId: string, excludeRepoId?: string): number
  countReposForUser(userId: string): number
  countReposForViewer(userId: string): number
  countWebhookDeliveries(filters: { status?: string; event?: string; }): number
  createRepo(input: { id: string; userId: string; owner: string; name: string; defaultBranch: string; tokenEnc: string; installationId?: number | null; goal: string; autoIterate: boolean; intervalMinutes: number; repoRole?: string | null; autoMerge?: boolean; roleCheckedAt?: string | null; planRequired?: boolean; allowPaths?: string; denyPaths?: string; mergeMethod?: string; requireProtection?: boolean; stageMode?: string; monthlyBudgetCny?: number; jobBudgetCny?: number; jobBudgetAction?: string; protectionState?: string | null; protectionCheckedAt?: string | null; upstreamOwner?: string; upstreamName?: string; forkOwner?: string; forkName?: string; upstreamDefaultBranch?: string; forkDefaultBranch?: string; targetBranch?: string; isFork?: boolean; forkCreated?: boolean; permission?: string; canReview?: boolean; canCreateIssue?: boolean; reviewerEnabled?: boolean; reviewIntervalMinutes?: number; upstreamHtmlUrl?: string | null; forkHtmlUrl?: string | null; }): RepoRow
  deleteInstallation(installationId: number): void
  deleteRepo(id: string): void
  deleteRepoRuleOverride(input: { repoId: string; path: string; expectedRevision: number; }): { ok: true; } | { ok: false; code: 'rule_override_conflict' | 'rule_override_missing'; current: RepoRuleOverrideRow | null; revision: number; }
  findRepoByInstallationAndFullName(installationId: number, fullName: string): RepoRow | undefined
  finishWebhookDelivery(deliveryId: string, status: 'processed' | 'ignored' | 'failed', error?: string | null): void
  getDeliveryOutcomeByMerge(repoId: string, mergeCommit: string): DeliveryOutcomeRow | undefined
  getInstallation(installationId: number): { installation_id: number; user_id: string; account_login: string; account_type: string; } | undefined
  getRepo(id: string): RepoRow | undefined
  getRepoByOwnerName(userId: string, owner: string, name: string): RepoRow | undefined
  getRepoInstance(repoId: string): RepoInstanceRow | undefined
  getWebhookDelivery(deliveryId: string): { delivery_id: string; event: string; action: string | null; received_at: string; processed_at: string | null; status: string; error: string | null; payload_json: string | null; repository_full_name: string | null; installation_id: number | null; } | undefined
  linkDeliveryFollowUp(repoId: string, mergeCommit: string, url: string): boolean
  listDeliveryOutcomes(repoId: string, sinceIso: string): DeliveryOutcomeRow[]
  listInstallations(userId: string): Array<{ installation_id: number; user_id: string; account_login: string; account_type: string; }>
  listRepoInstances(): RepoInstanceRow[]
  listRepoRuleOverrides(repoId: string): RepoRuleOverrideRow[]
  listRepos(userId: string): RepoRow[]
  listReposPage(userId: string, limit: number, offset: number): RepoRow[]
  listWebhookDeliveries(filters: { status?: string; event?: string; }, limit: number, offset: number): Array<{ delivery_id: string; event: string; action: string | null; received_at: string; processed_at: string | null; status: string; error: string | null; payload_json: string | null; repository_full_name: string | null; installation_id: number | null; }>
  markDeliveryReverted(input: { repoId: string; mergeCommit: string; revertCommit: string; revertedAt: string; }): boolean
  repoProviderPolicy(repoId: string): { allowlist: string[]; requiredRegion: string; }
  saveInstallation(input: { installationId: number; userId: string; accountLogin: string; accountType: string; }): void
  searchOwned(userId: string, filters: OwnedSearchFilters, cap: number): OwnedSearch
  setRepoProviderPolicy(repoId: string, providerIds: string[], requiredRegion: string): void
  updateRepo(id: string, patch: Partial<Pick<RepoRow, 'goal' | 'enabled' | 'auto_iterate' | 'interval_minutes' | 'last_run_at' | 'last_status' | 'default_branch' | 'repo_role' | 'auto_merge' | 'role_checked_at' | 'plan_required' | 'allow_paths' | 'deny_paths' | 'merge_method' | 'require_protection' | 'stage_mode' | 'models_dirty' | 'credential_state' | 'consecutive_failures' | 'monthly_budget_cny' | 'job_budget_cny' | 'job_budget_action' | 'protection_state' | 'protection_checked_at' | 'permission' | 'can_review' | 'can_create_issue' | 'reviewer_enabled' | 'review_interval_minutes' | 'last_review_at' | 'last_review_status' | 'target_branch' | 'is_fork' | 'fork_created' | 'upstream_owner' | 'upstream_name' | 'fork_owner' | 'fork_name' | 'upstream_default_branch' | 'fork_default_branch' | 'upstream_html_url' | 'fork_html_url' | 'provider_allowlist' | 'required_region'>>): void
  upsertRepoRuleOverride(input: { repoId: string; path: string; content: string; updatedBy: string; expectedRevision: number; }): { ok: true; row: RepoRuleOverrideRow; } | { ok: false; code: 'rule_override_conflict'; current: RepoRuleOverrideRow | null; revision: number; }
}
/** Accounts and the per-account preferences a console page reads or writes, including quota and budget. */
export interface UsersStore {
  ensureSuperadmin(login: string): void
  getBudgetScope(kind: string, id: string): BudgetScopeRow | undefined
  listUsers(status?: UserStatus): UserRow[]
  memberRoleFor(repoId: string, userId: string): string | null
  purgeUserRows(id: string, event: PurgeEvent): PurgeUserRowsResult
  setBudgetScope(input: { kind: string; id: string; capCny: number; action: string; }): void
  setEmailDailyDigest(id: string, enabled: boolean): void
  setEmailJobSuccess(id: string, enabled: boolean): void
  setEmailJobUpdates(id: string, enabled: boolean): void
  setNotifyEmail(id: string, email: string | null): void
  setUserAllowPrivateModels(id: string, allow: boolean): void
  setUserGithubToken(id: string, encrypted: string | null, scopes?: string): void
  setUserQuietHours(id: string, start: string | null, end: string | null): void
  setUserQuota(id: string, quotaCny: number): void
  setUserQuotaUnlimited(id: string, unlimited: boolean): void
  setUserRole(id: string, role: UserRole): void
  setUserStatus(id: string, status: UserStatus, by: string): void
  trialCandidates(): TrialCandidate[]
  upsertGithubUser(input: { id: string; githubId: number; login: string; name: string | null; email: string | null; avatarUrl: string | null; isAdmin: boolean; isSuperAdmin?: boolean; initialQuotaCny: number; }): UserRow
  userActivity(id: string): { repos: number; jobs: number; lastJobAt: string | null; }
  userById(id: string): UserRow | undefined
  userByLogin(login: string): UserRow | undefined
}
/** The personal API tokens an account creates and revokes. */
export interface ApiTokensStore {
  createApiToken(input: { id: string; userId: string; kind: string; name: string; tokenHash: string; prefix: string; repoId?: string | null; scope?: string; expiresAt: string | null; }): ApiTokenRow
  findApiToken(tokenHash: string): ApiTokenRow | undefined
  listApiTokens(userId: string): ApiTokenRow[]
  revokeApiToken(id: string, userId: string): boolean
}
/** Browser sessions and the OAuth state a login round trip consumes. */
export interface SessionsStore {
  consumeOAuthState(stateHash: string): OAuthStateRow | undefined
  createOAuthState(stateHash: string, expiresAt: string, redirectTo: string | null): void
  deleteExpiredSessions(): void
  deleteOtherSessions(userId: string, keepIdHash: string): number
  deleteSession(idHash: string): void
  deleteSessionOfUser(userId: string, idHash: string): boolean
  getSession(idHash: string): SessionRow | undefined
  listSessions(userId: string): SessionRow[]
}
/** The audit trail: appends, per-account counts and the paged read behind the audit page. */
export interface AuditStore {
  audit(userId: string | null, action: string, detail?: string | null): void
  countAuditForUsers(userIds: string[] | null): number
  countSearchAudit(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string; }): number
  listAuditPageForUsers(userIds: string[] | null, limit: number, offset: number): AuditRow[]
  recentPurgeAudits(limit?: number): AuditRow[]
  searchAudit(userIds: string[] | null, filters: { q?: string; action?: string; from?: string; to?: string; }, limit: number, offset: number): AuditRow[]
}
/** The operator alerts surface: notifications, their outbox rows and the error reports behind them. */
export interface AlertsStore {
  alerts(input?: { now?: string; stallMinutes?: number; prAgeHours?: number; usdCny?: number; budgetRatio?: number; userId?: string; automationIdleMinutes?: number; instancesManaged?: boolean; }): AlertView[]
  approvalMailFailures(): Map<string, string>
  claimErrorReport(ref: string, consentVersion: string): boolean
  countErrorReportsForUser(userId: string): number
  countNotificationOutbox(filters: { state?: string; transport?: string; }): number
  countNotificationsByState(): Array<{ state: NotificationOutboxState; count: number; }>
  createErrorReport(input: Omit<ErrorReportRow, 'status' | 'reported_at' | 'created_at' | 'consent_version' | 'consented_at'> & { createdAt?: string; }): ErrorReportRow
  errorReportByRef(ref: string): ErrorReportRow | undefined
  getNotificationOutbox(id: string): NotificationOutboxRow | undefined
  listNotificationOutbox(filters: { state?: string; transport?: string; }, limit: number, offset: number): NotificationOutboxRow[]
  listNotifications(userId: string, limit?: number): NotificationRow[]
  markNotificationsRead(userId: string): void
  markQuestionNotificationsRead(userId: string): void
  notificationsForJob(jobId: string): NotificationOutboxRow[]
  resendNotification(id: string, now?: number): { row: NotificationOutboxRow; requeued: boolean; }
}
/** The gate sessions a repository runs for a proposed change. */
export interface GateSessionsStore {
  claimGateSession(id: string, from: GateSessionStatus, to: GateSessionStatus): GateSessionRow | undefined
  createGateSession(input: GateSessionInput): GateSessionRow
  getGateSessionForRepo(repoId: string, id: string): GateSessionRow | undefined
  listGateSessionsForRepo(repoId: string, limit?: number): GateSessionRow[]
  updateGateSession(id: string, patch: Partial<Pick<GateSessionRow, 'status' | 'confirmed_by' | 'confirmed_at' | 'pr_url' | 'branch' | 'error_code' | 'plan_json' | 'plan_hash'>>): GateSessionRow | undefined
}
/** The counters and cost rollups the metrics and product pages read. */
export interface MetricsStore {
  costByCurrency(sinceIso: string): CostReport
  dailyMetrics(sinceIso: string, limit?: number): Array<{ day: string; jobs: number; succeeded: number; failed: number; merged: number; }>
  deliveryMetrics(sinceIso: string): { jobs: number; succeeded: number; failed: number; successRate: number; prs: number; merged: number; mergeRate: number; changesRequested: number; reviewAverage: number | null; reviewCount: number; medianJobMs: number | null; medianMergeMs: number | null; medianReviewMs: number | null; }
  modelCostMetrics(sinceIso: string, limit?: number): Array<{ model: string; costUsd: number; calls: number; }>
  pendingTotal(): number
  personalMetrics(userId: string, sinceIso: string): { repos: number; jobs: number; succeeded: number; failed: number; prs: number; merged: number; costUsd: number; otherCurrencies: Array<{ currency: string; amount: number; requests: number; }>; openWorkItems: number; lastJobAt: string | null; }
  principalUnknownCountSince(userId: string, sinceIso: string): number
  principalUsageSince(userId: string, sinceIso: string): number
  productAnalyticsEnabled(): boolean
  productLoopMetrics(sinceIso: string): ProductLoopSnapshot
  productMetrics(sinceIso: string): { users: number; approved: number; repos: number; jobs: number; succeeded: number; failed: number; usersWithJobs: number; usersWithPr: number; costUsd: number; events: Array<{ name: string; n: number; }>; firstMerge: { repositories: number; samples: number; medianMs: number | null; }; readyWait: { samples: number; medianMs: number | null; }; }
  recordProductEvent(input: { name: string; repoId?: string | null; subject?: string | null; durationMs?: number | null; at?: string; }): boolean
  repoCostMetrics(sinceIso: string, limit?: number): Array<{ repoId: string; label: string; costUsd: number; calls: number; }>
  repoUnknownCountSince(repoId: string, sinceIso: string): number
  repoUsageSince(repoId: string, sinceIso: string): number
  retentionCounts(windows?: RetentionWindows): Array<{ id: RetentionId | 'settingsMarkers'; days: number | null; count: number; }>
  reviewTrend(repoId: string, sinceIso: string): ReviewTrendWindow
  stageMetrics(sinceIso: string): { scope: number; verify: number; iterate: number; review: number; leadOnly: number; grounded: number; }
  teamMetrics(sinceIso: string): { jobs: number; avgRoles: number; leadOnly: number; roles: Array<{ role: string; calls: number; jobs: number; }>; }
  usageAttribution(sinceIso: string): { unattributedCount: number; unattributedUsd: number; attributedUsd: number; }
  workItemMetrics(sinceIso: string): { total: number; open: number; merged: number; closed: number; }
}
/** Model providers, their models, and the per-repo selection that decides who pays for a run. */
export interface ModelProvidersStore {
  createModelProvider(input: { id: string; userId: string; label: string; baseUrl: string; keyEnc: string; allowPrivate: boolean; region?: string; dataPolicyUrl?: string; allowed?: boolean; }): ModelProviderRow
  createProviderModel(input: { id: string; providerId: string; model: string; label: string; }): ProviderModelRow
  deleteModelProvider(id: string, userId: string): void
  deleteProviderModel(providerId: string, modelId: string, userId: string): boolean
  listModelProviders(userId: string): ModelProviderRow[]
  listProviderModels(providerId: string): ProviderModelRow[]
  listRepoBotModels(repoId: string): RepoBotModelRow[]
  listRepoModelSelection(repoId: string): RepoProviderModelRow[]
  listUserProviderModels(userId: string): Array<ProviderModelRow & { provider_label: string; provider_region: string; provider_data_policy_url: string; provider_allowed: number; }>
  modelProviderById(id: string, userId: string): ModelProviderRow | undefined
  platformFundedFor(user: UserRow, repoId: string): boolean
  setRepoBotModel(repoId: string, role: string, providerModelId: string | null): void
  setRepoModelSelection(repoId: string, providerModelIds: string[], defaultId: string | null): void
  updateModelProvider(id: string, userId: string, patch: Partial<Pick<ModelProviderRow, 'label' | 'base_url' | 'key_enc' | 'allow_private' | 'region' | 'data_policy_url' | 'allowed'>>): void
}
/** The work items a repository files against an issue or a pull request. */
export interface WorkItemsStore {
  createWorkItem(input: { id: string; repoId: string; userId: string; title: string; detail?: string; issueUrl?: string | null; prUrl?: string | null; state?: string; closedReason?: string | null; priority?: number; assigneeUserId?: string | null; jobId?: string | null; prState?: string | null; mergedAt?: string | null; mergeCommit?: string | null; }): WorkItemRow
  findWorkItemByIssueUrl(repoId: string, issueUrl: string): WorkItemRow | undefined
  findWorkItemByPrUrl(repoId: string, prUrl: string): WorkItemRow | undefined
  getWorkItem(id: string): WorkItemRow | undefined
  listOpenWorkItems(repoId: string): WorkItemRow[]
  listTaskRelations(jobId: string): TaskRelationRow[]
  listWorkItems(repoId: string): WorkItemRow[]
  updateWorkItem(id: string, patch: Partial<Pick<WorkItemRow, 'title' | 'detail' | 'issue_url' | 'pr_url' | 'state' | 'closed_reason' | 'priority' | 'assignee_user_id' | 'job_id' | 'pr_state' | 'merged_at' | 'merge_commit'>>): void
}
/** The action queue the console lists and marks read. */
export interface ActionsStore {
  getAction(id: string): ActionRow | undefined
  listActions(userId: string, limit?: number): ActionRow[]
  markActionRead(actionId: string): void
  resolveAction(id: string): void
}
/** Saved schedules: one per repository, plus their occurrences. */
export interface SchedulesStore {
  countScheduleDispatchesBetween(scheduleId: string, from: number, to: number): number
  deleteSchedule(repoId: string): void
  listScheduleOccurrences(repoId: string, limit?: number): ScheduleOccurrenceRow[]
  saveSchedule(input: { id: string; repoId: string; kind: 'cron' | 'interval'; expression?: string | null; everyMs?: number | null; timezone?: string | null; startAt?: number | null; endAt?: number | null; misfire?: string; graceMs?: number | null; dailyRuns?: number | null; }): ScheduleRow
  scheduleForRepo(repoId: string): ScheduleRow | undefined
  setScheduleStatus(repoId: string, status: 'active' | 'paused', at: number): ScheduleRow | undefined
}
/** In-product feedback and the triage rows a reviewer drains. */
export interface FeedbackStore {
  addFeedbackEvent(ref: string, status: string, detail?: string | null, actor?: string | null): void
  countFeedbackTriageForUser(userId: string): number
  createFeedback(input: { id: string; userId: string; kind: string; message: string; page: string; createdAt?: string; }): FeedbackRow
  createFeedbackTriage(input: { ref: string; userId: string | null; userLogin: string | null; kind: string; publishConsent: boolean; createdAt?: string; }): FeedbackTriageRow
  feedbackById(id: string): FeedbackRow | undefined
  feedbackTriageByRef(ref: string): FeedbackTriageRow | undefined
  listFeedbackEvents(ref: string, limit?: number): FeedbackEventRow[]
  listFeedbackTriageForUser(userId: string, limit?: number): FeedbackTriageRow[]
  updateFeedbackTriage(ref: string, patch: Partial<Pick<FeedbackTriageRow, 'status' | 'public_summary' | 'user_message' | 'issue_url' | 'pr_url' | 'fixed_version' | 'released_version' | 'released_at' | 'last_notified_status' | 'notified_at'>>): void
}
/** Security findings a run produced, read by repository and by job. */
export interface SecurityFindingsStore {
  listSecurityFindings(repoId: string): SecurityFindingRow[]
  listSecurityFindingsForJob(jobId: string): SecurityFindingRow[]
  setSecurityFindingState(repoId: string, id: string, state: 'dismissed' | 'fixed', reason: string): boolean
}
/** Deployments, rollbacks and releases: what shipped, where, and what it analysed. */
export interface ReleasesStore {
  latestDeployment(environment: string): DeploymentRow | undefined
  latestFinishedBaseSha(repoId: string): string | null
  listDeploymentEnvironments(): string[]
  listDeploymentRollbacks(environment?: string | null, limit?: number): DeploymentRollbackRow[]
  listDeployments(environment?: string | null, limit?: number): DeploymentRow[]
  listReleasesForRepo(repoId: string, limit?: number): ReleaseRow[]
  recordDeployment(input: DeploymentInput): DeploymentRow
  recordDeploymentRollback(input: DeploymentRollbackInput): DeploymentRollbackRow
  recordRelease(input: { repoId: string; userId: string; version: string; tagName: string; targetSha: string; tagObjectSha: string; previousTag: string | null; actor: string; }): ReleaseRow | undefined
  releaseById(id: string): ReleaseRow | undefined
  releaseByTag(repoId: string, tagName: string): ReleaseRow | undefined
  updateReleaseAnalysis(id: string, analysisJson: string | null): ReleaseRow | undefined
  updateReleaseNotes(id: string, notesSourceJson: string | null): ReleaseRow | undefined
  updateReleaseTracking(id: string, patch: ReleaseTrackingPatch): ReleaseRow | undefined
}
/** Project memory versions a run reads and writes. */
export interface MemoriesStore {
  getMemory(repoId: string, key: string): ProjectMemoryRow | undefined
  getMemoryVersion(memoryId: string, revision: number): ProjectMemoryVersionRow | undefined
  listMemoriesForRepo(repoId: string): ProjectMemoryRow[]
  listMemoryVersions(memoryId: string): ProjectMemoryVersionRow[]
  writeMemory(input: MemoryWriteInput): MemoryWriteResult
}
/** Strategy and skill bundles, and the strategy pointers a job records. */
export interface StrategiesStore {
  freezeStrategyCandidate(input: { repoId: string; sections: Record<string, string>; createdBy: string; expectedBase: number; }): { ok: true; version: number; hash: string; parentVersion: number | null; duplicate: boolean; } | { ok: false; code: 'stale_base'; base: number; candidate: number; }
  listSkillBundleSources(repoId: string): SkillBundleSourceRow[]
  listStrategyBundles(repoId: string, limit?: number): StrategyBundleRow[]
  setSkillBundleSource(input: { repoId: string; source: string; state: 'allowed' | 'revoked'; updatedBy: string; updatedAt?: string; }): void
  skillBundleSource(repoId: string, source: string): SkillBundleSourceRow | undefined
  strategyPointers(repoId: string): StrategyPointers
  submitApplication(id: string, input: { name: string; disclaimerVersion: string; securityVersion: string; agreementHash: string; ip: string | null; userAgent: string | null; }): boolean
}
/** Process-level facts: liveness and shutdown. */
export interface SystemStore {
  close(): void
  ping(): void
}

/**
 * What `src/app.ts` builds against: every unit it reads, composed. Each group
 * above is usable on its own — the five helpers in `src/app.ts` take the one
 * group they read — and this composition is what a route closure sees.
 */
export interface AppStore
  extends SettingsStore, EventsStore, JobsStore, ReposStore, UsersStore, ApiTokensStore, SessionsStore, AuditStore,
    AlertsStore, GateSessionsStore, MetricsStore, ModelProvidersStore, WorkItemsStore, ActionsStore, SchedulesStore,
    FeedbackStore, SecurityFindingsStore, ReleasesStore, MemoriesStore, StrategiesStore, SystemStore {}

// The composition is checked, not promised: `Store` must satisfy every group it
// feeds, so a method that is renamed, moved or narrowed fails the build instead
// of leaving a group that only looks right. Type-level on purpose — this module
// carries no runtime statement.
type _RequireTrue<T extends true> = T
export type StoreSatisfiesAppStore = Store extends AppStore ? true : false
type _StoreSatisfiesAppStore = _RequireTrue<StoreSatisfiesAppStore>
