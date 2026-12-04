// #281: the operator surface for the windows `pruneOldData` enforces, moved out
// of `src/views/pages.ts` (#1390) because that file sits at its recorded ceiling
// in the size ratchet and may not grow. The card is read-only and names a
// fallback window as `default`, so a configured number cannot be mistaken for the
// built-in one.

import { RETENTION_CLASSES, RETENTION_IDLE_TABLES, RETENTION_SETTINGS_CLASS, type RetentionId } from '../../scripts/lib/retention.mjs'
import { translator, type Locale } from '../i18n.js'
import { escapeHtml } from './layout.js'

/** One row of the admin retention card: an age window and what it would delete now. */
export interface RetentionRow {
  id: RetentionId | 'settingsMarkers' | 'sessions' | 'api_tokens'
  /** Null for a table with no age window; `state` says why. */
  days: number | null
  configured: boolean
  count: number | null
  state?: string
}

export function retentionCard(input: { locale: Locale; rows: RetentionRow[] }): string {
  const t = translator(input.locale)
  const label = (id: string): string => {
    const timed = RETENTION_CLASSES.find((entry) => entry.id === id)
    if (timed !== undefined) return input.locale === 'zh' ? timed.label[0] : timed.label[1]
    if (id === RETENTION_SETTINGS_CLASS.id) return input.locale === 'zh' ? RETENTION_SETTINGS_CLASS.label[0] : RETENTION_SETTINGS_CLASS.label[1]
    const idle = RETENTION_IDLE_TABLES.find((entry) => entry.id === id)
    return idle === undefined ? id : input.locale === 'zh' ? idle.label[0] : idle.label[1]
  }
  return `<section class="sub" id="retention">
    <div class="row between">
      <h2>${escapeHtml(t('数据保留', 'Data retention'))}</h2>
      <span class="fine">${escapeHtml(t('只读预览', 'read-only preview'))}</span>
    </div>
    <div class="list">
      ${input.rows.map((row) => {
        const window = row.days === null
          ? escapeHtml(row.state ?? t('每个前缀各自窗口', 'one window per prefix'))
          : `${escapeHtml(t(`${row.days} 天`, `${row.days} days`))}${row.configured ? '' : ` <span class="badge">${escapeHtml(t('默认', 'default'))}</span>`}`
        const count = row.count === null ? `<span class="muted">${escapeHtml(t('不适用', 'not applicable'))}</span>` : `<strong>${escapeHtml(String(row.count))}</strong>`
        return `<div class="list-row"><div class="list-main"><strong>${escapeHtml(label(row.id))}</strong><small>${window}</small></div><div class="row">${count}</div></div>`
      }).join('')}
    </div>
    <p class="muted">${escapeHtml(t('只读：窗口来自配置，未配置时是内置默认值（标为 default）。在主机的数据库副本上运行 node scripts/retention.mjs --dry-run --days N，可以在改动窗口前预览任意 N 天会删除多少行。', 'Read-only: the windows come from config, and an unset one is the built-in default (marked default). Run node scripts/retention.mjs --dry-run --days N against a host database to preview any N before changing a window.'))}</p>
  </section>`
}
