// #1287: the purge's own count map — the delete set and the deletion preview
// read one list, and both live here rather than in `src/db.ts`, because that
// file is at its arch-size ceiling and every addition to it must buy the room
// back by extraction. The store passes its own `get`/`all`; nothing in this
// module opens a database or knows the account beyond the ids it is given.

import { identityPrincipalId } from '../identity/authorization.js'

/** The two statements this module runs. `Store` satisfies it structurally. */
export interface PurgeSql {
  get<T>(sql: string, ...params: unknown[]): T | undefined
  all<T>(sql: string, ...params: unknown[]): T[]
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

// #690: the seven `settings` shapes that carry the account in the key or the
// value. The table has no foreign key and no user column, so neither the
// cascade nor the column sweep can see them. Key-carried: `quota_notified:`,
// `digest_sent:`, `email_test:` and `approval_retry:`; value-carried:
// `email_reply:` and `github_app_state:` hold the account id in the first
// segment, `installation_sender:` holds the login.
export function purgeSettingsFilter(userId: string, login: string): { where: string; args: unknown[] } {
  const firstSegment = "substr(value, 1, instr(value || ':', ':') - 1)"
  return {
    where: `(key = ? OR key = ? OR key LIKE ? OR key = ? OR (key LIKE ? AND ${firstSegment} = ?) OR (key LIKE ? AND ${firstSegment} = ?) OR (key LIKE ? AND ${firstSegment} = ?))`,
    args: [
      `quota_notified:${userId}`,
      `approval_retry:${userId}`,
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

// The key set with every value at zero, in a fixed order. The purge's map only
// gains the repo-scoped keys when the account owns a repository, and the
// preview must not lose fourteen rows for an account that has none.
export function seededPurgeCounts(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const table of PURGE_USER_TABLES) counts[table] = 0
  for (const table of PURGE_REPO_TABLES) counts[table] = 0
  return counts
}

export function purgeRowCounts(sql: PurgeSql, userId: string, repoIds: string[], login: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const table of PURGE_USER_TABLES) {
    counts[table] = Number(sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, userId)?.n ?? 0)
  }
  const marks = repoIds.map(() => '?').join(', ')
  if (repoIds.length > 0) {
    for (const table of PURGE_REPO_TABLES) {
      counts[table] = Number(sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE repo_id IN (${marks})`, ...repoIds)?.n ?? 0)
    }
  }
  // #1287: the job history reaches the account through `jobs.user_id`, not
  // through a repository id. Both tables cascade from `jobs` and the purge
  // deletes the account through `DELETE FROM users`, so an account that owns no
  // repository still owns these rows; counting them inside the guard above read
  // 0 for rows the purge removed.
  counts.job_events = Number(
    sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE user_id = ?)', userId)?.n ?? 0,
  )
  counts.job_context_files = Number(
    sql.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM job_context_files WHERE job_id IN (SELECT id FROM jobs WHERE user_id = ?)',
      userId,
    )?.n ?? 0,
  )
  counts.audit_log = Number(sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ?', userId)?.n ?? 0)
  // #697: `budget_scopes` is keyed by a scope id, not by `user_id`, and no
  // cascade reaches it. Count both shapes the purge deletes: the principal row
  // and one row per repository.
  counts.budget_scopes =
    Number(
      sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM budget_scopes WHERE kind = 'principal' AND id = ?", identityPrincipalId(userId))?.n ?? 0,
    ) +
    (repoIds.length === 0
      ? 0
      : Number(sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM budget_scopes WHERE kind = 'repository' AND id IN (${marks})`, ...repoIds)?.n ?? 0))
  const settings = purgeSettingsFilter(userId, login)
  counts.settings = Number(sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM settings WHERE ${settings.where}`, ...settings.args)?.n ?? 0)
  return counts
}
