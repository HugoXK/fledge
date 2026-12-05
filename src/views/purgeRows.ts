// #1287: the deletion preview's rows. One bilingual label per purge key, in the
// order the page prints them; the page renders one row per key of the count map
// it is handed, and a key with no label here throws instead of printing a blank
// row, so adding a table to the purge's table lists cannot silently drop it from
// the screen an operator confirms against. The module lives beside `pages.ts`
// rather than inside it for the arch-size ratchet.

import { escapeHtml } from './layout.js'

const PURGE_ROW_LABELS: Record<string, readonly [zh: string, en: string]> = {
  repos: ['仓库', 'Repositories'],
  jobs: ['任务（全部）', 'Jobs (all)'],
  repo_instances: ['FlyBot 实例', 'FlyBot instances'],
  api_tokens: ['API token', 'API tokens'],
  // #841: the row is Fledge's own record; the confirm makes no GitHub call.
  github_installations: ['GitHub 安装记录', 'GitHub installation records'],
  // #846: these two rows outlive the account on their own — the foreign key
  // clears their `user_id` instead of deleting them.
  error_reports: ['错误报告', 'Error reports'],
  feedback_triage: ['反馈分诊记录', 'Feedback triage records'],
  work_items: ['布告板条目', 'Board items'],
  postmortems: ['事后复盘', 'Postmortems'],
  job_events: ['任务事件', 'Job events'],
  job_context_files: ['任务上下文文件', 'Job context files'],
  sessions: ['会话', 'Sessions'],
  approval_tokens: ['审批令牌', 'Approval tokens'],
  quota_ledger: ['配额账本', 'Quota ledger'],
  notifications: ['通知', 'Notifications'],
  notification_outbox: ['通知发件箱', 'Notification outbox'],
  user_models: ['模型配额', 'User models'],
  model_providers: ['模型提供方', 'Model providers'],
  principals: ['主体', 'Principals'],
  repo_members: ['仓库成员', 'Repository memberships'],
  projects: ['项目', 'Projects'],
  schedules: ['计划', 'Schedules'],
  schedule_occurrences: ['计划触发记录', 'Schedule occurrences'],
  job_contexts: ['任务上下文', 'Job contexts'],
  task_relations: ['任务关系', 'Task relations'],
  artifact_versions: ['产物版本', 'Artifact versions'],
  audit_log: ['审计日志', 'Audit log'],
  budget_scopes: ['预算范围', 'Budget scopes'],
  settings: ['设置', 'Settings'],
  repo_models: ['仓库模型', 'Repository models'],
  repo_model_selection: ['仓库模型选择', 'Repository model selection'],
  repo_bot_models: ['仓库 Bot 模型', 'Repository bot models'],
  repo_rule_overrides: ['仓库规则覆盖', 'Repository rule overrides'],
  repo_releases: ['仓库发布', 'Repository releases'],
  workflow_failures: ['工作流失败', 'Workflow failures'],
  project_memories: ['项目记忆', 'Project memories'],
  gate_sessions: ['门禁会话', 'Gate sessions'],
}

const ITEM = ['项目', 'Item'] as const
const COUNT = ['数量', 'Count'] as const

export function purgeRowsHtml(
  counts: Record<string, number>,
  jobBreakdown: { running: number; queued: number },
  t: (zh: string, en: string) => string,
): string {
  const countRow = (key: string, label: string, value: number): string =>
    `<tr data-purge-key="${escapeHtml(key)}"><td data-label="${escapeHtml(t(ITEM[0], ITEM[1]))}">${escapeHtml(label)}</td><td data-label="${escapeHtml(t(COUNT[0], COUNT[1]))}"><strong>${value}</strong></td></tr>`
  const breakdownRow = (status: 'running' | 'queued', label: string, value: number): string =>
    `<tr data-purge-breakdown="${status}"><td data-label="${escapeHtml(t(ITEM[0], ITEM[1]))}">${escapeHtml(label)}</td><td data-label="${escapeHtml(t(COUNT[0], COUNT[1]))}"><strong>${value}</strong></td></tr>`
  const labelOrder = Object.keys(PURGE_ROW_LABELS)
  return Object.keys(counts)
    .sort((left, right) => {
      const leftIndex = labelOrder.indexOf(left)
      const rightIndex = labelOrder.indexOf(right)
      return (leftIndex === -1 ? labelOrder.length : leftIndex) - (rightIndex === -1 ? labelOrder.length : rightIndex)
    })
    .map((key) => {
      const label = PURGE_ROW_LABELS[key]
      if (label === undefined) throw new Error(`admin delete preview: no label for purge key "${key}"`)
      const row = countRow(key, t(label[0], label[1]), counts[key] ?? 0)
      if (key !== 'jobs') return row
      // The two statuses stay on the page as a breakdown of `Jobs (all)`, never
      // as keys of their own: `running + queued <= jobs` by construction.
      return `${row}${breakdownRow('running', t('运行中的任务（“任务（全部）”的明细）', 'Running jobs (breakdown of Jobs (all))'), jobBreakdown.running)}${breakdownRow('queued', t('排队中的任务（“任务（全部）”的明细）', 'Queued jobs (breakdown of Jobs (all))'), jobBreakdown.queued)}`
    })
    .join('')
}
