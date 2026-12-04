import type { ReviewRoutingRow } from '../db/reviewRouting.js'
import { translator, type Locale } from '../i18n.js'
import { escapeHtml } from './layout.js'

// #1397: the review routing decision is shown as the record it is, never
// recomputed. The view takes the row from the caller; it reads no store, so the
// job page route stays the one place that knows how to fetch it.
//
// The three absences the card enumerated do not all fit in the row: a repository
// with no `CODEOWNERS` and one whose `CODEOWNERS` claimed none of the changed
// paths produce the same packet (`src/jobs/reviewRouting.ts:84`, `:97-99`), so
// the section names both possibilities in one line instead of inventing the
// identity of a file it cannot read. A row that is absent altogether is a
// different answer, and says so.

function fallbackReasonText(t: ReturnType<typeof translator>, reason: ReviewRoutingRow['fallback_reason']): string {
  switch (reason) {
    case 'owner-unavailable':
      return t('决策时这些 owner 都不可用', 'no owner was available at decision time')
    case 'owner-overloaded':
      return t('owner 的未结审核已达上限', 'the owner’s open reviews had reached the limit')
    case 'team-entry-unexpanded':
      return t('@org/team 条目无法展开为个人', 'a @org/team entry could not be expanded to individuals')
    case 'routing-budget':
      return t('匹配超出预算，没有逐个路径计算', 'matching exceeded the budget, so it was not evaluated path by path')
    case 'no-codeowners-file':
      return t('这个仓库没有 CODEOWNERS 文件，请添加一个 CODEOWNERS 文件才能按 owner 分配', 'the repository has no CODEOWNERS file; add a CODEOWNERS file to route by owner')
    case 'no-rule-matched-paths':
      return t('CODEOWNERS 文件里的规则没有认领这些路径，请修正规则以覆盖它们', 'none of its rules claimed these paths; fix the rules to cover them')
    case 'routing-unavailable':
      return t('路由读取失败，所以没有记下任何决定', 'the routing read failed, so no decision was recorded')
    default:
      return ''
  }
}

export function reviewRoutingCard(input: { locale: Locale; routing: ReviewRoutingRow | null }): string {
  const t = translator(input.locale)
  const heading = `<div class="eyebrow">${escapeHtml(t('审核路由', 'REVIEW ROUTING'))}</div>
      <h2>${escapeHtml(t('谁审这次改动', 'Who reviews this change'))}</h2>`
  const row = input.routing
  if (row === null) {
    return `<section class="card" data-review-routing>
      ${heading}
      <p class="fine" data-routing-absent>${escapeHtml(t(
        '这个任务没有审核路由记录：它可能早于这项功能，或所在仓库关闭了自动审核，所以没有可显示的匹配结果。',
        'This job has no review routing record: it may predate this feature or run on a repository with automatic review switched off, so there is no match to show.',
      ))}</p>
    </section>`
  }
  const reviewer = row.reviewer === null ? '' : `<code>${escapeHtml(row.reviewer)}</code>`
  const rule = row.rule_path === null
    ? ''
    : `<code>${escapeHtml(row.rule_path)}${row.rule_line === null ? '' : `:${escapeHtml(String(row.rule_line))}`}</code>`
  const owners = row.required_owners.length === 0
    ? `<span class="fine">${escapeHtml(t('无', 'none'))}</span>`
    : row.required_owners.map((owner) => `<code>${escapeHtml(owner)}</code>`).join(', ')
  const facts = `<ul class="list">
        ${rule === '' ? '' : `<li><span class="fine">${escapeHtml(t('匹配规则', 'Matched rule'))}</span> ${rule}</li>`}
        <li><span class="fine">${escapeHtml(t('匹配的 owner', 'Matched owner'))}</span> ${owners}</li>
        <li><span class="fine">${escapeHtml(t('审核者', 'Reviewer'))}</span> ${reviewer === '' ? `<span class="fine">${escapeHtml(t('未记录', 'not recorded'))}</span>` : reviewer}</li>
      </ul>`
  const noRecipient = t('记录里没有写下维护者', 'the recorded row names no reviewer')
  if (row.fallback_reason === 'no-rule-maintainer-fallback') {
    // #1523: the old token keeps the merged cause wording, but it may be stored
    // with no reviewer (`src/db/reviewRouting.ts` allows it), and then it must not
    // claim a recipient it does not carry.
    const claim = reviewer === ''
      ? escapeHtml(noRecipient)
      : t('所以审核交给了维护者', 'so the review went to the maintainer') + ' ' + reviewer + escapeHtml(t('；这不是一次按 owner 的分配。', '; that is not an owner assignment.'))
    return `<section class="card" data-review-routing>
      ${heading}
      <p class="fine" data-routing-fallback><strong>${escapeHtml(t('回退', 'Fallback'))}</strong>: <code>${escapeHtml(row.fallback_reason)}</code> — ${escapeHtml(t(
        '这次改动没有匹配到 CODEOWNERS 规则（仓库没有 CODEOWNERS 文件，或文件里的规则没有认领这些路径）',
        'no CODEOWNERS rule matched this change (the repository has no CODEOWNERS file, or its rules claimed none of these paths)',
      ))}，${claim}</p>
      ${facts}
    </section>`
  }
  if (row.fallback_reason !== null) {
    // #1523 AC5: every token names its cause here; a token that reaches this
    // branch with no sentence is the "named recipient, no explanation" shape the
    // card removes, so `why === ''` renders the token alone and the test above
    // fails it.
    const why = fallbackReasonText(t, row.fallback_reason)
    const load = row.load_at_decision === null
      ? ''
      : ` · ${escapeHtml(t(`决策时 ${row.load_at_decision} 个未结审核`, `${row.load_at_decision} open review${row.load_at_decision === 1 ? '' : 's'} at decision`))}`
    const recipient = reviewer === ''
      ? escapeHtml(` · ${noRecipient}`)
      : ` · ${escapeHtml(t('审核交给了', 'review assigned to'))} ${reviewer}`
    return `<section class="card" data-review-routing>
      ${heading}
      <p class="fine" data-routing-fallback><strong>${escapeHtml(t('回退', 'Fallback'))}</strong>: <code>${escapeHtml(row.fallback_reason)}</code>${why === '' ? '' : ` · ${escapeHtml(why)}`}${load}${recipient}</p>
      ${facts}
    </section>`
  }
  return `<section class="card" data-review-routing>
      ${heading}
      ${facts}
    </section>`
}
