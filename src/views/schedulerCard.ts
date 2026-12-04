// #1390: one process per database schedules. The card is read-only because the
// lease is taken and renewed by the tick, not by an operator: showing the holder,
// its deadline and the stored cap is how a reader tells a follower from a leader.
// It lives in its own module because `src/views/pages.ts` is at its recorded
// ceiling in the size ratchet and may not grow.

import { translator, type Locale } from '../i18n.js'
import { humanTimeShort } from '../lib/time.js'
import { escapeHtml } from './layout.js'

export function schedulerCard(input: {
  locale: Locale
  /** The stored row; null means no process holds it right now. */
  lease: { holder: string; deadline: string } | null
  /** The stored cap; undefined when the caller cannot read it. */
  maxActiveJobs?: number
}): string {
  const t = translator(input.locale)
  // `deadline` is SQLite `datetime` text (UTC, space-separated); an ISO value is
  // accepted too so a caller cannot make the card render "—" for a real row.
  const deadline = input.lease === null
    ? '—'
    : humanTimeShort(input.lease.deadline.includes('T') ? input.lease.deadline : `${input.lease.deadline.replace(' ', 'T')}Z`)
  return `<section class="sub" id="scheduler">
    <div class="row between">
      <h2>${escapeHtml(t('调度', 'Scheduler'))}</h2>
      <span class="fine">${escapeHtml(t('只读', 'read-only'))}</span>
    </div>
    <div class="list">
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('领导者', 'Leader'))}</strong><small>${input.lease === null ? escapeHtml(t('当前没有进程持有租约', 'no process holds the lease right now')) : `<code>${escapeHtml(input.lease.holder)}</code>`}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('租约到期', 'Lease expires'))}</strong><small>${escapeHtml(deadline)}</small></div></div>
      <div class="list-row"><div class="list-main"><strong>${escapeHtml(t('并发上限', 'Concurrency cap'))}</strong><small>${escapeHtml(t('来自 settings 的 runner.max_active_jobs', 'from settings.runner.max_active_jobs'))}</small></div><div class="row"><strong>${escapeHtml(input.maxActiveJobs === undefined ? '—' : String(input.maxActiveJobs))}</strong></div></div>
    </div>
    <p class="muted">${escapeHtml(t('同一个数据库上只有一个进程调度：持有者每个 tick 续约，其它进程只把任务排队。持有者停止后租约到期，另一个进程在下一个 tick 接管。', 'One process per database schedules: the holder renews on every tick and other processes only queue. When the holder stops, the lease expires and another process takes over on its next tick.'))}</p>
  </section>`
}
