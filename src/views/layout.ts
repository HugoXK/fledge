import type { UserRow } from '../db.js'
import { oauthConfigured } from '../auth/login.js'
import { quotaView, type QuotaView } from '../gateway/quota.js'
import type { Config } from '../config.js'
import { localizeMessage, translator, type Locale, type Translate } from '../i18n.js'
import { assetUrl } from '../lib/assetVersion.js'
import { refusalBanner } from '../lib/failure.js'
import { releaseSurface, type ReleaseSurface } from '../lib/releaseSurface.js'
import type { Density } from './density.js'
import { icon } from './icons.js'
import { themeMeta, type Theme } from './theme.js'

export const FLEDGE_GITHUB_URL = 'https://github.com/HugoXK/fledge'

// The star is drawn, not typed: the old `★` glyph rendered at a different size
// and weight in every browser and sat outside the text baseline. One inline
// line-star is shared by the footer and the About card, so the two links cannot
// drift.
const STAR_ICON = '<svg class="star-icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><path d="M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.1l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>'

export function starIcon(): string {
  return STAR_ICON
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch)
}

// #473: the `<html>` element is built here, but the saved density is request
// state (the `fledge_density` cookie) and every page builder calls `layout()`
// without a request. The rendered default is comfortable, and the response hook
// rewrites this one attribute from the cookie, so a page cannot forget it and a
// client-side class flip cannot paint the comfortable rows first.
export function withDensity(html: string, density: Density): string {
  if (density === 'comfortable') return html
  return html.replace(/<html[^>]*>/, (tag) => tag.replace('data-density="comfortable"', `data-density="${density}"`))
}

export function money(cny: number): string {
  return `¥${cny.toFixed(2)}`
}

export function quotaMoney(cny: number): string {
  return cny > 0 && cny < 1 ? `¥${cny.toFixed(4)}` : money(cny)
}

export function quotaAmount(quota: QuotaView, t: Translate): string {
  return quota.unlimited ? t('不限额', 'Unlimited') : quotaMoney(quota.remainingCny)
}

export interface Viewer {
  user: UserRow
  csrfToken: string
  preview?: boolean
}

export interface LayoutOptions {
  title: string
  viewer?: Viewer | null
  body: string
  config: Config
  locale?: Locale
  path?: string
  active?: string
  notice?: string
  error?: string
  /**
   * #472 slice 3: a page's own messages. They are merged with the redirect
   * message and rendered by the same builder, so a page cannot order or classify
   * its banners a second time.
   */
  notifications?: PageNotification[]
  /** Defaults to the running process's surface; a test passes a fixture root. */
  release?: ReleaseSurface
}

function languageSwitch(locale: Locale, path: string): string {
  const encoded = encodeURIComponent(path)
  const item = (value: Locale, label: string) =>
    `<a href="/lang/${value}?next=${encoded}" data-lang-btn="${value}"${value === locale ? ' aria-current="true"' : ''}>${label}</a>`
  return `<div class="lang" role="group" aria-label="Language">${item('zh', '中')}${item('en', 'EN')}</div>`
}

// #682: three text labels read as one word ("AutoLightDark") and a 3x44px group
// competed with the navigation, language switch and account in the same row.
// One icon button with a small menu is the same choice in 44px, works signed-out,
// and needs no JavaScript: `<details>` opens the three plain links.
function themeSwitch(locale: Locale, path: string, theme: Theme): string {
  const t = translator(locale)
  const encoded = encodeURIComponent(path)
  const svg = {
    system: '<circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="2"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/>',
    light: '<circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="2"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    dark: '<path d="M20 15.2A8.4 8.4 0 0 1 8.8 4a8.4 8.4 0 1 0 11.2 11.2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
  } as const
  const glyph = (name: keyof typeof svg, className: string): string =>
    `<span class="${className}" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" focusable="false">${svg[name]}</svg></span>`
  const item = (value: Theme, label: string): string =>
    `<a href="/theme/${value}?next=${encoded}" data-theme-btn="${value}" aria-current="${value === theme ? 'true' : 'false'}">${glyph(value, 'theme-option-icon')}<span>${escapeHtml(label)}</span></a>`
  return `<details class="theme-menu">
    <summary aria-label="${escapeHtml(t('主题', 'Theme'))}" title="${escapeHtml(t('主题', 'Theme'))}">
      ${glyph('system', 'theme-glyph theme-glyph-system')}
      ${glyph('light', 'theme-glyph theme-glyph-light')}
      ${glyph('dark', 'theme-glyph theme-glyph-dark')}
    </summary>
    <div class="theme-options">
      ${item('system', t('跟随系统', 'System'))}
      ${item('light', t('浅色', 'Light'))}
      ${item('dark', t('深色', 'Dark'))}
    </div>
  </details>`
}

// #1237: the owner's common actions, each a destination rather than a write.
// The entry set is rendered here, not in the script, because it depends on the
// viewer: the admin console entry is the role-gated one and a previewing admin
// must not inherit it (the same condition as the nav item at the header below).
// Theme and density are GET routes, so they are the one place a keystroke can
// change state without carrying an entity or a token.
interface PaletteEntry {
  id: string
  zh: string
  en: string
  href: string
}

function paletteEntries(viewer: Viewer, path: string, preview: boolean): PaletteEntry[] {
  const next = encodeURIComponent(path)
  const entries: PaletteEntry[] = [
    { id: 'connect', zh: '连接仓库', en: 'Connect repository', href: '/repos/new' },
    { id: 'run', zh: '立即运行', en: 'Run now', href: '/schedule' },
    { id: 'approve', zh: '审批或驳回计划', en: 'Approve or reject a plan', href: '/dashboard#decisions' },
    { id: 'inbox', zh: '打开收件箱', en: 'Open the inbox', href: '/dashboard#inbox' },
    { id: 'next', zh: '打开下一步', en: 'Open the next action', href: '/dashboard#next-action' },
  ]
  if (!preview && (viewer.user.role === 'admin' || viewer.user.role === 'superadmin')) {
    entries.push({ id: 'admin', zh: '管理控制台', en: 'Admin console', href: '/admin' })
  }
  entries.push(
    { id: 'theme-light', zh: '浅色主题', en: 'Light theme', href: `/theme/light?next=${next}` },
    { id: 'theme-dark', zh: '深色主题', en: 'Dark theme', href: `/theme/dark?next=${next}` },
    { id: 'theme-system', zh: '跟随系统主题', en: 'System theme', href: `/theme/system?next=${next}` },
    { id: 'density-comfortable', zh: '宽松密度', en: 'Comfortable density', href: `/density/comfortable?next=${next}` },
    { id: 'density-compact', zh: '紧凑密度', en: 'Compact density', href: `/density/compact?next=${next}` },
  )
  return entries
}

// The trigger itself is created by public/app.js, so a no-JavaScript reader
// keeps today's header and the dialog never appears without a way to open it.
// Each row is a single `<a>`: the link is the action, and the listbox roles only
// add the keyboard model on top, so the palette cannot become a second writer.
function commandPalette(locale: Locale, viewer: Viewer, path: string, preview: boolean): { slot: string; dialog: string } {
  const t = translator(locale)
  const entries = paletteEntries(viewer, path, preview)
  const suffix = t('个动作', 'actions')
  const items = entries
    .map((entry) => `<li role="option" id="command-option-${escapeHtml(entry.id)}" data-command-label="${escapeHtml(`${entry.zh} ${entry.en}`)}" data-command-option><a href="${escapeHtml(entry.href)}">${escapeHtml(t(entry.zh, entry.en))}</a></li>`)
    .join('')
  return {
    slot: '<span class="palette-slot" data-palette-slot></span>',
    dialog: `<dialog id="command-palette" class="command-palette" aria-labelledby="command-palette-title" data-command-palette data-trigger-label="${escapeHtml(t('搜索动作', 'Search actions'))}" data-count-suffix="${escapeHtml(suffix)}">
    <div class="row between dialog-head">
      <h2 id="command-palette-title">${escapeHtml(t('搜索动作', 'Search actions'))}</h2>
      <button class="link" type="button" data-close-dialog aria-label="${escapeHtml(t('关闭', 'Close'))}">${icon('close', 16)}</button>
    </div>
    <input class="palette-input" type="search" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="command-palette-list" data-command-filter autocomplete="off" placeholder="${escapeHtml(t('输入动作名，例如“收件箱”', 'Type an action, e.g. “inbox”'))}" aria-label="${escapeHtml(t('搜索动作', 'Search actions'))}" />
    <p class="fine" data-command-count aria-live="polite">${entries.length} ${escapeHtml(suffix)}</p>
    <ul class="palette-list" id="command-palette-list" role="listbox" aria-labelledby="command-palette-title" data-command-list>${items}</ul>
    <p class="palette-empty fine" data-command-empty hidden>${escapeHtml(t('没有匹配的动作。', 'No matching action.'))}</p>
  </dialog>`,
  }
}

export function quotaPill(user: UserRow, config: Config, locale: Locale = 'zh'): string {
  const t = translator(locale)
  const quota = quotaView(user, config)
  const cls = quota.unlimited ? 'pill' : quota.exhausted ? 'pill pill-danger' : quota.remainingCny < quota.initialCny * 0.2 ? 'pill pill-warn' : 'pill'
  return `<span class="${cls}" title="${escapeHtml(t('平台额度', 'Platform quota'))}">${quota.exhausted ? t('额度已用完', 'Quota used up') : quotaAmount(quota, t)}</span>`
}

// The nav marks the current section from the route so a page cannot forget to
// pass `active`; nested routes stay inside their section.
export function sectionForPath(path: string): string {
  const clean = path.split('?')[0] ?? '/'
  if (clean === '/console' || clean.startsWith('/console/')) return 'console'
  // #362: search is the owner's view of their own console data, so the nav keeps
  // Workspace lit there instead of showing no current section.
  if (clean === '/search' || clean.startsWith('/search/')) return 'console'
  if (clean === '/dashboard' || clean.startsWith('/dashboard/') || clean === '/repos' || clean.startsWith('/repos/')) return 'dashboard'
  if (clean === '/schedule' || clean.startsWith('/schedule/')) return 'schedule'
  if (clean === '/settings' || clean.startsWith('/settings/')) return 'settings'
  if (clean === '/admin' || clean.startsWith('/admin/')) return 'admin'
  return ''
}

function withSlash(value: string): string {
  return value === '' || value.endsWith('/') ? value : `${value}/`
}

// #174: the builder decides which refusal value may become an anchor (a pull
// request URL on github.com) and the sentence keeps that value verbatim, so the
// anchor is the first occurrence of it in the escaped text. Everything not marked
// stays escaped text.
function bannerHtml(text: string, link: { href: string; anchor: string } | null): string {
  const escaped = escapeHtml(text)
  if (link === null) return escaped
  const anchor = escapeHtml(link.anchor)
  const index = escaped.indexOf(anchor)
  if (index === -1) return escaped
  const open = `<a href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer">${anchor}</a>`
  return `${escaped.slice(0, index)}${open}${escaped.slice(index + anchor.length)}`
}

export type NotificationLevel = 'error' | 'warning' | 'success' | 'info'

export interface PageNotification {
  level: NotificationLevel
  /** Plain text; the builder escapes it. */
  text?: string
  /**
   * #472 slice 3: already-escaped inner HTML for a page message that carries a
   * list, an action button, or a link the anchor rule cannot express. The page
   * owns the escaping; the stack owns the severity class, the region and the
   * dismiss control, so a structured message is not a second classification.
   */
  html?: string
  /** Two entries with the same key render once; defaults to the text itself. */
  key?: string
  link?: { href: string; anchor: string } | null
}

// #472: the severity order is the one the classes already implied — `banner bad`
// is a failure, `banner ok` a completed action, a plain `banner` information, and
// the `warn` variant this change adds sits between the failure and the two.
const LEVEL_ORDER: Record<NotificationLevel, number> = { error: 0, warning: 1, success: 2, info: 3 }
const LEVEL_CLASS: Record<NotificationLevel, string> = {
  error: 'banner bad',
  warning: 'banner warn',
  success: 'banner ok',
  info: 'banner',
}

// One stack, one polite region. A message that arrives on two paths (a redirect
// and a page-data banner for the same event) carries the same key and renders
// once, at the severity of the first writer that knew the worst about it. The
// dismiss control hides its own node, so an announcement is not cut off and a
// reload does not resurrect a one-shot notice.
export function notificationStack(locale: Locale, entries: PageNotification[]): string {
  const kept = new Map<string, PageNotification>()
  for (const entry of entries) {
    const key = entry.key ?? entry.text ?? ''
    if (key === '') continue
    const previous = kept.get(key)
    if (previous === undefined || LEVEL_ORDER[entry.level] < LEVEL_ORDER[previous.level]) kept.set(key, entry)
  }
  const ordered = [...kept.values()].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level])
  if (ordered.length === 0) return ''
  const t = translator(locale)
  const dismissLabel = escapeHtml(t('关闭消息', 'Dismiss message'))
  const messages = ordered
    .map(
      (entry) =>
        `<div class="${LEVEL_CLASS[entry.level]}" data-notification data-level="${entry.level}"><span class="banner-text">${entry.html ?? bannerHtml(entry.text ?? '', entry.link ?? null)}</span><button type="button" class="banner-dismiss" data-dismiss data-compact-target aria-label="${dismissLabel}" title="${dismissLabel}">${icon('close', 16)}</button></div>`,
    )
    .join('')
  return `<section class="banner-stack" aria-live="polite" data-notification-stack>${messages}</section>`
}

// One CSRF field for every form, so a new form cannot forget it or spell the
// name differently. The route reads `csrf` from the body or the header.
export function csrfField(viewer: Viewer): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(viewer.csrfToken)}" />`
}

export function layout(options: LayoutOptions): string {
  const { title, viewer, body, config, active } = options
  const locale = options.locale ?? 'zh'
  const path = options.path ?? '/'
  const t = translator(locale)
  const notice = localizeMessage(locale, options.notice)
  // A refusal travels as its code, with the writer's text after the colon when the
  // code has no sentence of its own (`QUEUE_FULL:…`, `BRANCH_MISSING:main`); the
  // builder owns the three-step order, so anything that is not a code stays here
  // on the dictionary, as before.
  const refusal = refusalBanner(locale, options.error)
  const error = refusal === null ? localizeMessage(locale, options.error) : refusal.text
  const errorLink = refusal === null ? null : refusal.link
  const messages: PageNotification[] = []
  if (error !== undefined && error !== '') messages.push({ level: 'error', text: error, link: errorLink })
  if (notice !== undefined && notice !== '') messages.push({ level: 'success', text: notice })
  // A page's own messages join the same list, so the order and the de-duplication
  // happen once. The redirect message keeps its own key (the text), which is the
  // seam where a redirect and a page banner for the same event collapse.
  for (const entry of options.notifications ?? []) messages.push(entry)
  const preview = viewer !== undefined && viewer !== null && viewer.preview === true
  const release = options.release ?? releaseSurface()
  // #93: "current page" is a claim about the document, so it belongs to the link
  // whose own target is this route and to no ancestor; a section match still gets
  // the highlight, announced as the generic `true`. The route's query string is
  // not part of the comparison.
  const cleanPath = path.split('?')[0] ?? '/'
  const section = active ?? sectionForPath(cleanPath)
  const navItem = (key: string, href: string, label: string): string => {
    const onPage = withSlash(cleanPath) === withSlash(href)
    if (!onPage && section !== key) return `<a href="${href}">${escapeHtml(label)}</a>`
    return `<a class="on" href="${href}" aria-current="${onPage ? 'page' : 'true'}">${escapeHtml(label)}</a>`
  }
  const nav = viewer === undefined || viewer === null
    ? ''
    : `<nav class="nav" id="main-nav" aria-label="${escapeHtml(t('主导航', 'Main navigation'))}">
        ${navItem('console', '/console', t('工作区', 'Workspace'))}
        ${navItem('dashboard', '/dashboard', t('仓库', 'Repositories'))}
        ${navItem('schedule', '/schedule', t('排期', 'Schedule'))}
        ${navItem('settings', '/settings', t('设置', 'Settings'))}
        ${!preview && (viewer.user.role === 'admin' || viewer.user.role === 'superadmin') ? navItem('admin', '/admin', t('管理', 'Admin')) : ''}
      </nav>`
  // A phone header is one fixed row (#133), so the navigation collapses behind
  // this toggle instead of wrapping. It is rendered only when there is a nav to
  // open, and it stays a plain button: the menu is a CSS panel, not a route.
  const navToggle = viewer === undefined || viewer === null
    ? ''
    : `<button class="nav-toggle" type="button" data-nav-toggle aria-expanded="false" aria-controls="main-nav">${escapeHtml(t('菜单', 'Menu'))}</button>`
  const accountAvatar = viewer !== undefined && viewer !== null && viewer.user.avatar_url !== null && viewer.user.avatar_url !== ''
    ? `<img src="${escapeHtml(viewer.user.avatar_url)}" alt="" width="24" height="24" />`
    : viewer !== undefined && viewer !== null
      ? `<span class="account-avatar" aria-hidden="true">${escapeHtml(viewer.user.login.slice(0, 1).toUpperCase())}</span>`
      : ''
  const account = viewer === undefined || viewer === null
    ? oauthConfigured(config)
      ? `<a class="btn btn-ghost btn-small" href="/auth/github">${escapeHtml(t('GitHub 登录', 'Sign in with GitHub'))}</a>`
      : `<a class="btn btn-ghost btn-small" href="/#token-login">${escapeHtml(t('使用 GitHub token 登录', 'Sign in with a GitHub token'))}</a>`
    : `<div class="account">
        ${accountAvatar}
        <span class="account-name">@${escapeHtml(viewer.user.login)}</span>
        ${quotaPill(viewer.user, config, locale)}
        <form method="post" action="/auth/logout"><input type="hidden" name="csrf" value="${escapeHtml(viewer.csrfToken)}" /><button class="link account-exit" type="submit">${escapeHtml(t('退出', 'Sign out'))}</button></form>
      </div>`
  const palette = viewer === undefined || viewer === null ? null : commandPalette(locale, viewer, path, preview)
  const brandSmall = locale === 'zh' ? '<small>羽巢</small>' : ''
  // Feedback is a global action, not a Settings section. The dialog uses the
  // existing [data-open-dialog] pattern; the footer link keeps /settings#feedback
  // as the no-JavaScript fallback and the inline form remains on Settings.
  const onSettings = cleanPath === '/settings' || cleanPath.startsWith('/settings/')
  const feedbackViewer = viewer !== undefined && viewer !== null && viewer.user.status === 'approved' && !onSettings ? viewer : null
  const feedbackHref = onSettings ? '#feedback' : '/settings#feedback'
  const feedbackAttrs = feedbackViewer === null ? '' : ' data-open-dialog="feedback-dialog" aria-haspopup="dialog" aria-controls="feedback-dialog"'
  const feedbackDialog = feedbackViewer === null ? '' : `<dialog id="feedback-dialog" class="add-repo-dialog feedback-dialog" aria-labelledby="feedback-dialog-title">
    <div class="row between dialog-head">
      <h2 id="feedback-dialog-title">${escapeHtml(t('反馈给开发者', 'Send feedback'))}</h2>
      <button class="link" type="button" data-close-dialog aria-label="${escapeHtml(t('关闭', 'Close'))}">${icon('close', 16)}</button>
    </div>
    <p class="muted">${escapeHtml(t('遇到问题、想要一个功能，或者发现异常？这里会保存一条记录并邮件通知开发者。', 'Found a problem, want a feature, or saw something unexpected? This stores a record and mails the maintainer.'))}</p>
    <form method="post" action="/feedback" class="form">
      ${csrfField(feedbackViewer)}
      <input type="hidden" name="returnTo" value="${escapeHtml(path)}" />
      <div class="row">
        <label>${escapeHtml(t('类型', 'Kind'))}
          <select name="kind">
            <option value="feedback">${escapeHtml(t('建议 / 一般反馈', 'Suggestion / feedback'))}</option>
            <option value="bug">${escapeHtml(t('Bug', 'Bug'))}</option>
            <option value="other">${escapeHtml(t('其他', 'Other'))}</option>
          </select>
        </label>
        <label class="grow">${escapeHtml(t('相关页面（可选）', 'Related page (optional)'))} <input name="page" maxlength="200" value="${escapeHtml(path)}" placeholder="${escapeHtml(t('/settings 或 /dashboard', '/settings or /dashboard'))}" /></label>
      </div>
      <label>${escapeHtml(t('内容', 'Message'))}<textarea name="message" rows="4" maxlength="2000" required placeholder="${escapeHtml(t('发生了什么？你期望什么？', 'What happened, and what did you expect?'))}"></textarea></label>
      <label class="check"><input type="checkbox" name="publishConsent" value="1" /> ${escapeHtml(t('我同意 Fledge 在公开 GitHub issue 中 @ 我的账号，并引用脱敏后的反馈摘要。', 'I agree Fledge may @ my GitHub account in a public issue, citing a sanitized summary of this feedback.'))}</label>
      <p class="fine">${escapeHtml(t('不要粘贴 token、密码或他人的隐私信息。反馈会保存并邮件通知开发者。', 'Do not paste tokens, passwords or another person’s private data. The note is stored and mailed to the maintainer.'))}</p>
      <button class="btn" type="submit">${escapeHtml(t('发送反馈', 'Send feedback'))}</button>
    </form>
  </dialog>`
  const footer = `<footer class="foot">
    <div>${escapeHtml(t('Fledge · 让托管的仓库自己长大 · 由 FlyBot 驱动', 'Fledge · hosted repositories that grow themselves · powered by FlyBot'))}${release.version === null ? '' : ` · <span class="foot-release">v${escapeHtml(release.version)}</span>`}</div>
    <nav class="foot-links" aria-label="${escapeHtml(t('页脚导航', 'Footer navigation'))}">
      <a href="${escapeHtml(withSlash(config.services.docs))}" target="_blank" rel="noreferrer">${escapeHtml(t('文档', 'Docs'))}</a>
      <a href="${escapeHtml(config.services.portal)}" target="_blank" rel="noreferrer">Portal</a>
      <a href="${escapeHtml(withSlash(config.services.status))}" target="_blank" rel="noreferrer">${escapeHtml(t('平台状态', 'Status'))}</a>
      <a href="${feedbackHref}"${feedbackAttrs}>${escapeHtml(t('反馈', 'Feedback'))}</a>
      <a class="star-link" href="${FLEDGE_GITHUB_URL}" target="_blank" rel="noreferrer" title="${escapeHtml(t('在 GitHub 上加星', 'Star Fledge on GitHub'))}" aria-label="${escapeHtml(t('在 GitHub 上加星', 'Star Fledge on GitHub'))}">${starIcon()}<span>${escapeHtml(t('加星', 'Star'))}</span></a>
    </nav>
  </footer>`
  return `<!doctype html>
<html lang="${locale === 'en' ? 'en' : 'zh-CN'}" data-locale="${locale}" data-density="comfortable" data-theme="system">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  ${themeMeta('system')}
  <title>${escapeHtml(title)} · Fledge</title>
  <link rel="stylesheet" href="${assetUrl('/assets/app.css')}" />
  <link rel="stylesheet" href="${assetUrl('/assets/fledge-deepwiki.css')}" />
</head>
<body data-fledge-auth="${viewer !== undefined && viewer !== null ? 'in' : 'out'}" data-fledge-locale="${locale}" data-fledge-path="${escapeHtml(path)}">
  <a class="skip-link" href="#main">${escapeHtml(t('跳到主要内容', 'Skip to main content'))}</a>
  <header class="top">
    <div class="top-inner">
      <a class="brand" href="/"><span class="mark">F</span><span>Fledge${brandSmall}</span></a>
      ${navToggle}
      ${nav}
      <div class="spacer"></div>
      ${palette?.slot ?? ''}
      ${themeSwitch(locale, path, 'system')}
      ${languageSwitch(locale, path)}
      ${account}
    </div>
  </header>
  <main class="wrap" id="main">
    ${preview && viewer !== undefined && viewer !== null ? `<div class="banner ok preview-banner"><span>${escapeHtml(t('正在预览用户视图。', 'Previewing the user view.'))}</span><form method="post" action="/admin/simulation">${`<input type="hidden" name="csrf" value="${escapeHtml(viewer.csrfToken)}" />`}<input type="hidden" name="enable" value="0" /><input type="hidden" name="returnTo" value="${escapeHtml(path)}" /><button class="link" type="submit">${escapeHtml(t('退出模拟', 'Exit preview'))}</button></form></div>` : ''}
    ${notificationStack(locale, messages)}
    ${body}
  </main>
  ${footer}
  ${feedbackDialog}
  ${palette?.dialog ?? ''}
  <script src="${assetUrl('/assets/section-nav.js')}" defer></script>
  <dialog id="confirm-dialog" class="confirm-dialog" aria-labelledby="confirm-dialog-title">
    <form method="dialog">
      <h2 id="confirm-dialog-title">${escapeHtml(t('请确认', 'Please confirm'))}</h2>
      <p data-confirm-message></p>
      <div class="row">
        <button class="btn btn-ghost" value="cancel">${escapeHtml(t('取消', 'Cancel'))}</button>
        <button class="btn btn-danger" value="confirm">${escapeHtml(t('确认', 'Confirm'))}</button>
      </div>
    </form>
  </dialog>
  <script src="${assetUrl('/assets/app.js')}" defer></script>
  <script src="${assetUrl('/assets/questions.js')}" defer></script>
  <script src="${assetUrl('/assets/fledge-deepwiki.js')}" defer></script>
</body>
</html>`
}
