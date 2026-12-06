// The console's reader-facing vocabulary: the label a status, a trigger, a
// permission or a role is shown as, and the badge that wraps it. The wording is
// bilingual and lives here so pages.ts reads as the composition of a page.
import type { Translate } from '../i18n.js'
import type { FailureAction } from '../lib/failure.js'
import { REPO_ROLE_LABELS } from '../lib/repoRole.js'
import { escapeHtml } from './layout.js'

export function failureActionLabel(t: Translate, action: FailureAction): string {
  if (action === 'reauthorize') return t('重新授权', 'Re-authorize')
  if (action === 'settings') return t('打开设置', 'Open settings')
  if (action === 'repo') return t('打开仓库', 'Open repository')
  if (action === 'refresh') return t('刷新仓库', 'Refresh repository')
  return ''
}

export function readinessLabel(t: Translate, state: 'ready' | 'blocked' | 'unknown'): string {
  if (state === 'ready') return t('可合并', 'Ready')
  if (state === 'blocked') return t('被阻止', 'Blocked')
  return t('未核实', 'Not verified')
}

export function readinessBadge(t: Translate, state: 'ready' | 'blocked' | 'unknown'): string {
  const cls = state === 'ready' ? 'good' : state === 'blocked' ? 'bad' : 'busy'
  return `<span class="badge ${cls}">${escapeHtml(readinessLabel(t, state))}</span>`
}

export function statusLabel(t: Translate, status: string): string {
  const labels: Record<string, string> = {
    succeeded: t('成功', 'Succeeded'),
    failed: t('失败', 'Failed'),
    running: t('运行中', 'Running'),
    queued: t('排队中', 'Queued'),
    approved: t('已批准', 'Approved'),
    rejected: t('已拒绝', 'Rejected'),
    pending: t('待审批', 'Pending'),
    onboarding: t('待申请', 'Onboarding'),
    idle: t('空闲', 'Idle'),
    quota_exhausted: t('额度用完', 'Quota exhausted'),
    superseded: t('已被取代', 'Superseded'),
    paused: t('已暂停', 'Paused'),
    cancelled: t('已取消', 'Cancelled'),
    ready: t('就绪', 'Ready'),
    starting: t('启动中', 'Starting'),
    provisioning: t('初始化中', 'Provisioning'),
    stopped: t('已停止', 'Stopped'),
    teardown_failed: t('清理失败', 'Teardown failed'),
    starting_container: t('启动容器', 'Starting container'),
  }
  return labels[status] ?? status
}

// #805: the status answers "why is this not ready" on its own; `last_error` only
// explains a failure. `Instances.stop()` leaves the previous `last_error` in place
// and a starting instance has none, so reading that column for every non-ready
// status called a stopped instance healthy. Only `failed` reads the error, and an
// empty error there means a failed check, never a healthy one.
export function instanceReason(t: Translate, status: string, error: string | null | undefined): string {
  if (status === 'ready') return t('健康检查正常', 'Health check ok')
  // #1618: a teardown that failed is not a health failure — the container may
  // still be running and the row is what still knows its name.
  if (status === 'teardown_failed') {
    const detail = String(error ?? '').trim()
    return detail === ''
      ? t('清理失败，容器可能仍在运行', 'Teardown failed; the container may still be running')
      : t(`清理失败，容器可能仍在运行：${detail}`, `Teardown failed; the container may still be running: ${detail}`)
  }
  if (status === 'stopped') return t('实例已停止，不会接受新任务', 'The instance is stopped and takes no new jobs')
  if (status === 'starting') return t('实例正在创建，还未就绪', 'The instance is being created and is not ready yet')
  if (status === 'provisioning') return t('实例正在初始化，还未就绪', 'The instance is being provisioned and is not ready yet')
  const text = String(error ?? '').toLowerCase()
  if (/\b502\b/.test(text)) return t('Bridge 返回 502', 'Bridge returned 502')
  if (/fetch failed|econnrefused|enotfound|etimedout|network/.test(text)) return t('Bridge 无法连接', 'Bridge unreachable')
  if (/container|docker|not running/.test(text)) return t('容器未运行', 'Container is not running')
  if (/model|gateway|provider/.test(text)) return t('模型端点不可达', 'Model endpoint unreachable')
  return t('健康检查失败', 'Health check failed')
}

// A webhook delivery stores its state as an internal code. The console names the
// three states in the reader's language and keeps the code only as the filter
// value, so `/admin/webhooks?status=` links keep filtering exactly as before.
export function deliveryStatusLabel(t: Translate, status: string): string {
  const labels: Record<string, string> = {
    processing: t('处理中', 'Processing'),
    processed: t('已处理', 'Processed'),
    failed: t('失败', 'Failed'),
  }
  return labels[status] ?? status
}

export function badge(t: Translate, status: string): string {
  const cls = status === 'succeeded' || status === 'approved' ? 'badge good' : status === 'failed' || status === 'rejected' || status === 'quota_exhausted' ? 'badge bad' : status === 'running' || status === 'queued' || status === 'pending' ? 'badge busy' : 'badge'
  return `<span class="${cls}">${escapeHtml(statusLabel(t, status))}</span>`
}

export function triggerLabel(t: Translate, trigger: string): string {
  if (trigger === 'manual') return t('手动', 'Manual')
  if (trigger === 'schedule') return t('定时', 'Scheduled')
  if (trigger === 'followup') return t('跟进', 'Follow-up')
  return trigger
}

export function repoRoleLabel(t: Translate, role: string | null): string {
  if (role === 'maintainer' || role === 'developer') {
    const [zh, en] = REPO_ROLE_LABELS[role]
    return t(zh, en)
  }
  return t('未选择', 'Not selected')
}

export function roleLabel(t: Translate, role: string): string {
  if (role === 'superadmin') return t('超级管理员', 'Super admin')
  if (role === 'admin') return t('管理员', 'Admin')
  if (role === 'user') return t('用户', 'User')
  return role
}

export function permissionLabel(t: Translate, permission: string): string {
  const labels: Record<string, [string, string]> = {
    admin: ['管理员', 'Admin'],
    maintain: ['维护者', 'Maintainer'],
    write: ['写入', 'Write'],
    triage: ['分诊', 'Triage'],
    read: ['只读', 'Read'],
    none: ['无', 'None'],
  }
  const value = labels[permission]
  return value === undefined ? permission : t(value[0], value[1])
}
