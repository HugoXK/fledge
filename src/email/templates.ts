import type { UserRow } from '../db.js'
import { sanitizeActionSentence } from '../lib/actionsNeeded.js'

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch)
}

const DOCS_URL = 'https://docs.fledge.hugoxk.online/'
const STATUS_URL = 'https://hugoxk.online/status/'

// One shell for every transactional mail: a 640px table measure that survives
// Outlook, inline styles only, and the meta pair that lets a client pick its
// dark palette without a <style> block.
function emailShell(bodyHtml: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<title>Fledge</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f9;color:#10161f;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;background:#f4f6f9;">
<tr>
<td align="center" style="padding:24px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;box-sizing:border-box;border-collapse:collapse;background:#ffffff;border:1px solid #dbe1e9;border-radius:12px;">
<tr>
<td style="padding:24px;box-sizing:border-box;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
<tr>
<td style="padding:0 0 16px;border-bottom:1px solid #dbe1e9;font-size:18px;font-weight:700;letter-spacing:-0.02em;color:#10161f;"><span style="color:#3f7a12;">Fledge</span> <span style="font-size:12px;font-weight:400;color:#59636f;">羽巢</span></td>
</tr>
</table>
<div style="font-size:14px;line-height:1.6;color:#10161f;overflow-wrap:break-word;word-break:break-word;">
${bodyHtml}
</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
<tr>
<td style="padding:20px 0 0;border-top:1px solid #dbe1e9;font-size:12px;line-height:1.5;color:#59636f;">
Fledge · powered by FlyBot<br />
<a href="${DOCS_URL}" style="color:#2b4fd0;text-decoration:underline;">文档 / Docs</a> · <a href="${STATUS_URL}" style="color:#2b4fd0;text-decoration:underline;">状态 / Status</a>
</td>
</tr>
</table>
</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>`
}

export function applicationEmail(user: UserRow, approveUrl: string, rejectUrl: string, baseUrl: string, position: number | null): { subject: string; text: string; html: string } {
  const who = user.name === null || user.name === '' ? user.login : `${user.name} (@${user.login})`
  const subject = `[Fledge] 权限申请：${user.login}`
  const text = [
    '有人在 Fledge 申请接入仓库自迭代。',
    '',
    `GitHub：${who}`,
    `邮箱：${user.email ?? '（未公开）'}`,
    `主页：https://github.com/${user.login}`,
    `签署：${user.disclaimer_name ?? user.login}`,
    `提交时间：${user.application_submitted_at ?? user.created_at}`,
    `排队：第 ${position ?? '?'} 位`,
    `IP：${user.application_ip ?? '—'}`,
    '',
    `批准：${approveUrl}`,
    `拒绝：${rejectUrl}`,
    '',
    `两个链接均为一次性，7 天内有效。也可以登录 ${baseUrl} 在 Admin 面板处理。`,
  ].join('\n')
  const html = emailShell(`<p>有人在 <strong>Fledge</strong> 申请接入仓库自迭代。</p>
<ul>
  <li>GitHub：<strong>${escapeHtml(who)}</strong></li>
  <li>邮箱：${escapeHtml(user.email ?? '（未公开）')}</li>
  <li>主页：<a href="https://github.com/${escapeHtml(user.login)}">github.com/${escapeHtml(user.login)}</a></li>
  <li>签署：${escapeHtml(user.disclaimer_name ?? user.login)}</li>
  <li>提交时间：${escapeHtml(user.application_submitted_at ?? user.created_at)}</li>
  <li>排队：第 ${position ?? '?'} 位</li>
  <li>IP：${escapeHtml(user.application_ip ?? '—')}</li>
</ul>
<p><a href="${escapeHtml(approveUrl)}">批准</a> · <a href="${escapeHtml(rejectUrl)}">拒绝</a></p>
<p>两个链接均为一次性，7 天内有效。</p>`)
  return { subject, text, html }
}

export function applicationReceivedEmail(user: UserRow, position: number | null): { subject: string; text: string; html: string } {
  const subject = '[Fledge] 申请已收到'
  const text = [
    `@${user.login}，你好：`,
    '',
    '你的 Fledge 访问申请已经收到。',
    `排队位置：第 ${position ?? '—'} 位。`,
    '管理员审批后会再发一封通知；请不要重复提交，排队状态可以在申请页查看。',
    '',
    '注意：Fledge 的审批只覆盖 Fledge，不代表获得 FlyBot、Bot Social 或 ScienceDiscovery 的权限。',
  ].join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>你的 Fledge 访问申请已经收到。</p>
<p>排队位置：第 ${position ?? '—'} 位。</p>
<p>管理员审批后会再发一封通知；请不要重复提交，排队状态可以在申请页查看。</p>
<p>注意：Fledge 的审批只覆盖 Fledge，不代表获得 FlyBot、Bot Social 或 ScienceDiscovery 的权限。</p>`)
  return { subject, text, html }
}

// #1267: both quota mails state the recipient's own grant, in the shape the
// console's money() prints. The formatter stays here so email never imports views.
function grantFigure(cny: number): string {
  return `¥${cny.toFixed(2)}`
}

export function approvedEmail(user: UserRow, baseUrl: string): { subject: string; text: string; html: string } {
  const subject = '[Fledge] 你的访问申请已通过'
  const grant = grantFigure(user.quota_cny)
  const text = [
    `@${user.login}，你好：`,
    '',
    '你的 Fledge 访问申请已经通过。登录后可以：',
    '· 绑定一个或多个 GitHub 仓库（提供 fine-grained token）；',
    '· 让 FlyBot 持续分析、提交变更并开 PR；',
    `· 平台初始额度 ${grant}，用完后在设置里配置你自己的模型 API。`,
    '',
    'Fledge 的批准只覆盖 Fledge；FlyBot、Bot Social 和 ScienceDiscovery 需要分别授权。',
    '',
    `登录：${baseUrl}`,
  ].join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>你的 Fledge 访问申请已经通过。登录后可以：</p>
<ul>
  <li>绑定一个或多个 GitHub 仓库（提供 fine-grained token）；</li>
  <li>让 FlyBot 持续分析、提交变更并开 PR；</li>
  <li>平台初始额度 ${grant}，用完后在设置里配置你自己的模型 API。</li>
</ul>
<p>Fledge 的批准只覆盖 Fledge；FlyBot、Bot Social 和 ScienceDiscovery 需要分别授权。</p>
<p><a href="${escapeHtml(baseUrl)}">登录 Fledge</a></p>`)
  return { subject, text, html }
}

export function rejectedEmail(user: UserRow, reason: string): { subject: string; text: string; html: string } {
  const subject = '[Fledge] 你的访问申请未通过'
  const text = [`@${user.login}，你好：`, '', '这次申请没有通过。', reason === '' ? '' : `原因：${reason}`, '', '如果情况有变化，请联系管理员重新批准这个账号；请不要重复提交申请。'].join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>这次申请没有通过。</p>
${reason === '' ? '' : `<p>原因：${escapeHtml(reason)}</p>`}
<p>如果情况有变化，请联系管理员重新批准这个账号；请不要重复提交申请。</p>`)
  return { subject, text, html }
}

// #265: the notice the sweep sends exactly once. Both languages in one mail
// because the console locale is not stored: the reader is whoever registered,
// and the rule, the exemption and the way back must all be readable without it.
export function trialExpiredEmail(user: UserRow, baseUrl: string): { subject: string; text: string; html: string } {
  const subject = '[Fledge] 预览试用已结束 / Preview trial ended'
  const text = [
    `@${user.login}，你好：`,
    '',
    '你的 Fledge 预览试用已经结束：注册后 7 天内没有绑定任何仓库。',
    '如果你曾经绑定过仓库（即使后来移除了），这条规则不适用于你——请联系管理员核实并恢复账号。',
    '想继续使用，请联系管理员重新批准这个账号；重新批准后不会再按 7 天规则收走访问。',
    '',
    `登录：${baseUrl}`,
    '',
    '---',
    '',
    `@${user.login}, hello:`,
    '',
    'Your Fledge preview trial has ended: no repository was connected within 7 days of registration.',
    'If you connected a repository at any point, even one you removed later, this rule does not apply to you — contact the administrator to verify and restore the account.',
    'To keep using Fledge, ask the administrator to re-approve the account; a re-approved account is not subject to the 7-day rule again.',
    '',
    `Sign in: ${baseUrl}`,
  ].join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>你的 Fledge 预览试用已经结束：注册后 7 天内没有绑定任何仓库。</p>
<p>如果你曾经绑定过仓库（即使后来移除了），这条规则不适用于你——请联系管理员核实并恢复账号。</p>
<p>想继续使用，请联系管理员重新批准这个账号；重新批准后不会再按 7 天规则收走访问。</p>
<p><a href="${escapeHtml(baseUrl)}">登录 Fledge</a></p>
<hr />
<p>@${escapeHtml(user.login)}, hello:</p>
<p>Your Fledge preview trial has ended: no repository was connected within 7 days of registration.</p>
<p>If you connected a repository at any point, even one you removed later, this rule does not apply to you — contact the administrator to verify and restore the account.</p>
<p>To keep using Fledge, ask the administrator to re-approve the account; a re-approved account is not subject to the 7-day rule again.</p>
<p><a href="${escapeHtml(baseUrl)}">Sign in to Fledge</a></p>`)
  return { subject, text, html }
}

export function quotaExhaustedEmail(user: UserRow, baseUrl: string): { subject: string; text: string; html: string } {
  const subject = '[Fledge] 平台额度已用完，请配置自己的模型 API'
  const grant = grantFigure(user.quota_cny)
  const text = [
    `@${user.login}，你好：`,
    '',
    `你的 ${grant} 平台初始额度已经用完，平台不会再替你调用模型。`,
    '请到 Settings → Model 填入你自己的 OpenAI 兼容服务（Base URL / Key / Model），然后重新运行仓库任务。',
    '',
    `登录：${baseUrl}/settings`,
  ].join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>你的 ${grant} 平台初始额度已经用完，平台不会再替你调用模型。</p>
<p>请到 Settings → Model 填入你自己的 OpenAI 兼容服务（Base URL / Key / Model），然后重新运行仓库任务。</p>
<p><a href="${escapeHtml(`${baseUrl}/settings`)}">登录并配置模型 API</a></p>`)
  return { subject, text, html }
}

export interface JobMailContext {
  repo: string
  jobId: string
  kind: string
  teamUrl: string
  issueUrl: string | null
  prUrl: string | null
  summary: string
  error: string
  reviewScore: number | null
  // #633: the same id the in-app row carries, and the page that resolves it.
  // Both are optional so the approval and quota mail keep their shape.
  actionId?: string
  actionUrl?: string
}

function mailFooter(): string {
  return 'Fledge · powered by FlyBot'
}

function linkLine(label: string, url: string | null): string {
  return url === null || url === '' ? `${label}：—` : `${label}：${url}`
}

export function jobSucceededEmail(user: UserRow, context: JobMailContext): { subject: string; text: string; html: string } {
  const review = context.kind === 'review'
  const score = context.reviewScore === null ? '' : `评分：${context.reviewScore}/100`
  const subject = review ? `[Fledge] 审核完成：${context.repo}` : `[Fledge] 任务完成：${context.repo}`
  const text = [
    `@${user.login}，你好：`,
    '',
    review ? `${context.repo} 的审核任务已完成。` : `${context.repo} 的任务已完成。`,
    score,
    '',
    `任务：${context.jobId}`,
    linkLine('Issue', context.issueUrl),
    linkLine('PR', context.prUrl),
    '',
    context.summary === '' ? '' : `摘要：${context.summary}`,
    '',
    'Fledge 不会自动合并；请到 GitHub review 后由你决定是否 merge。',
    '',
    `查看任务：${context.teamUrl}`,
    '',
    mailFooter(),
  ].filter((line) => line !== '').join('\n')
  const html = emailShell(`<p>@${escapeHtml(user.login)}，你好：</p>
<p>${escapeHtml(review ? `${context.repo} 的审核任务已完成。` : `${context.repo} 的任务已完成。`)}${score === '' ? '' : ` ${escapeHtml(score)}`}</p>
<ul>
  <li>任务：<code>${escapeHtml(context.jobId)}</code></li>
  <li>Issue：${context.issueUrl === null ? '—' : `<a href="${escapeHtml(context.issueUrl)}">${escapeHtml(context.issueUrl)}</a>`}</li>
  <li>PR：${context.prUrl === null ? '—' : `<a href="${escapeHtml(context.prUrl)}">${escapeHtml(context.prUrl)}</a>`}</li>
</ul>
${context.summary === '' ? '' : `<p style="white-space:pre-wrap">${escapeHtml(context.summary)}</p>`}
<p>Fledge 不会自动合并；请到 GitHub review 后由你决定是否 merge。</p>
<p><a href="${escapeHtml(context.teamUrl)}">打开任务</a></p>`)
  return { subject, text, html }
}

export function jobFailedEmail(user: UserRow, context: JobMailContext): { subject: string; text: string; html: string } {
  const subject = context.kind === 'review' ? `[Fledge] 审核失败：${context.repo}` : `[Fledge] 任务失败：${context.repo}`
  // #633: a mail may carry the machine's error, but not the raw one. The same
  // sanitizer the in-app sentence uses keeps a token, an address, a stack frame
  // or a file path out of the subject and both bodies.
  const reason = sanitizeActionSentence(context.error)
  const actionLine = context.actionUrl === undefined ? '' : `处理这一步：${context.actionUrl}`
  const text = [
    `@${user.login}，你好：`,
    '',
    `${context.repo} 的${context.kind === 'review' ? '审核' : '任务'}没有完成。`,
    '',
    `任务：${context.jobId}`,
    reason === '' ? '' : `原因：${reason}`,
    linkLine('Issue', context.issueUrl),
    linkLine('PR', context.prUrl),
    '',
    '可以在任务页查看最后进度，修正后重新运行；Fledge 不会自动合并。',
    actionLine,
    '',
    `查看任务：${context.teamUrl}`,
    '',
    mailFooter(),
  ].filter((line) => line !== '').join('\n')
  const kind = context.kind === 'review' ? '审核' : '任务'
  const banner = `<h2 style="color:#b42318;font-size:18px;margin:0 0 12px">⚠ ${escapeHtml(kind)}失败，请查看原因</h2>`
  const html = emailShell(`${banner}<p>@${escapeHtml(user.login)}，你好：</p>
<p>${escapeHtml(context.repo)} 的${escapeHtml(kind)}没有完成。</p>
<ul>
  <li>任务：<code>${escapeHtml(context.jobId)}</code></li>
  ${reason === '' ? '' : `<li>原因：${escapeHtml(reason)}</li>`}
  <li>Issue：${context.issueUrl === null ? '—' : `<a href="${escapeHtml(context.issueUrl)}">${escapeHtml(context.issueUrl)}</a>`}</li>
  <li>PR：${context.prUrl === null ? '—' : `<a href="${escapeHtml(context.prUrl)}">${escapeHtml(context.prUrl)}</a>`}</li>
</ul>
<p>可以在任务页查看最后进度，修正后重新运行；Fledge 不会自动合并。</p>
${context.actionUrl === undefined ? '' : `<p><a href="${escapeHtml(context.actionUrl)}">处理这一步</a></p>`}
<p><a href="${escapeHtml(context.teamUrl)}">打开任务</a></p>`)
  return { subject, text, html }
}

export function jobAttentionEmail(user: UserRow, input: { repo: string; question: string; detail: string; options: string[]; teamUrl: string }): { subject: string; text: string; html: string } {
  const subject = `[Fledge] 团队需要你回答：${input.repo}`
  const options = input.options.length === 0 ? [] : ['可选答案：', ...input.options.map((option) => `· ${option}`)]
  const text = [
    `@${user.login}，你好：`,
    '',
    `${input.repo} 的团队在等你回答一个问题：`,
    '',
    input.question,
    input.detail === '' ? '' : input.detail,
    ...options,
    '',
    `打开仓库收件箱回答：${input.teamUrl}`,
    '',
    '如果不回答，任务可能停在当前步骤。',
    '',
    mailFooter(),
  ].filter((line) => line !== '').join('\n')
  const banner = '<h2 style="color:#b42318;font-size:18px;margin:0 0 12px">⚠ 需要你回答，任务正在等待</h2>'
  const html = emailShell(`${banner}<p>@${escapeHtml(user.login)}，你好：</p>
<p>${escapeHtml(input.repo)} 的团队在等你回答一个问题：</p>
<blockquote>${escapeHtml(input.question)}${input.detail === '' ? '' : `<br /><small>${escapeHtml(input.detail)}</small>`}</blockquote>
${input.options.length === 0 ? '' : `<ul>${input.options.map((option) => `<li>${escapeHtml(option)}</li>`).join('')}</ul>`}
<p><a href="${escapeHtml(input.teamUrl)}">打开仓库收件箱回答</a></p>
<p>如果不回答，任务可能停在当前步骤。</p>`)
  return { subject, text, html }
}

export interface DigestJob {
  repo: string
  kind: string
  status: string
  summary: string
  prUrl: string | null
  issueUrl: string | null
  reviewScore: number | null
  costUsd: number
}

export interface DigestInput {
  date: string
  jobs: DigestJob[]
  usedCny: number
  unlimited: boolean
  remainingCny: number
  nextRuns: Array<{ repo: string; when: string }>
  questions: Array<{ repo: string; question: string }>
  teamLinks: Array<{ repo: string; url: string }>
  replyAddress?: string
}

export function dailyDigestEmail(user: UserRow, input: DigestInput): { subject: string; text: string; html: string } {
  const isFailure = (status: string): boolean => status === 'failed' || status === 'quota_exhausted'
  const counts = { succeeded: 0, failed: 0, running: 0, cancelled: 0, paused: 0, superseded: 0, other: 0 }
  for (const job of input.jobs) {
    if (job.status === 'succeeded') counts.succeeded += 1
    else if (isFailure(job.status)) counts.failed += 1
    else if (job.status === 'running' || job.status === 'queued') counts.running += 1
    else if (job.status === 'cancelled') counts.cancelled += 1
    else if (job.status === 'paused') counts.paused += 1
    else if (job.status === 'superseded') counts.superseded += 1
    else counts.other += 1
  }
  const { succeeded, failed, running, cancelled, paused, superseded, other } = counts
  const buckets = `成功 ${succeeded} / 失败 ${failed} / 进行中 ${running} / 已取消 ${cancelled} / 已暂停 ${paused} / 已被取代 ${superseded}${other === 0 ? '' : ` / 其他 ${other}`}`
  const pullRequests = new Set(input.jobs.map((job) => job.prUrl).filter((url): url is string => url !== null)).size
  const usage = input.unlimited ? `今日消耗 ¥${input.usedCny.toFixed(2)}（不限额）` : `今日消耗 ¥${input.usedCny.toFixed(2)}，剩余 ¥${input.remainingCny.toFixed(2)}`
  // Email clients cannot colour a subject; the bracket marker is the title the
  // owner sees first, and the HTML heading below is the red one.
  const subject = failed === 0 ? `[Fledge] 今日摘要 · ${input.date}` : `[Fledge] [失败 ${failed}] 今日摘要 · ${input.date}`
  const failureBanner = failed === 0 ? '' : `<h2 style="color:#b42318;font-size:18px;margin:0 0 12px">⚠ ${failed} 个任务失败，请先处理</h2>`
  const failureLine = failed === 0 ? [] : [`⚠ ${failed} 个任务失败，请先处理。`, '']
  const jobLines = input.jobs.length === 0
    ? ['今天没有新任务。']
    : input.jobs.slice(0, 12).flatMap((job) => {
      const links = [job.issueUrl === null ? '' : `Issue: ${job.issueUrl}`, job.prUrl === null ? '' : `PR: ${job.prUrl}`].filter((line) => line !== '')
      return [
        `${isFailure(job.status) ? '⚠ ' : ''}· ${job.repo} · ${job.kind} · ${job.status}${job.reviewScore === null ? '' : ` · ${job.reviewScore}/100`}${job.costUsd > 0 ? ` · $${job.costUsd.toFixed(4)}` : ''}`,
        job.summary === '' ? '' : `  ${job.summary.slice(0, 240)}`,
        ...links.map((line) => `  ${line}`),
      ].filter((line) => line !== '')
    })
  const text = [
    `@${user.login}，这是 Fledge 今天为你托管仓库做的工作。`,
    '',
    ...failureLine,
    `${input.jobs.length} 个任务（${buckets}），打开 ${pullRequests} 个 PR；${usage}。`,
    '',
    '今天：',
    ...jobLines,
    '',
    '明天：',
    ...(input.nextRuns.length === 0 ? ['· 暂无自动迭代计划。'] : input.nextRuns.map((run) => `· 下次自动迭代：${run.repo} · ${run.when}`)),
    ...(input.questions.length === 0 ? ['· 没有待回答的问题。'] : input.questions.map((question) => `· 待回答：${question.repo} · ${question.question}`)),
    '',
    '有新指示？到仓库页查看或回复：',
    ...(input.teamLinks.length === 0 ? ['· 暂无仓库。'] : input.teamLinks.map((link) => `· ${link.repo}：${link.url}`)),
    '',
    'Fledge 不会自动合并；PR 需要你 review 后决定。',
    '',
    ...(input.replyAddress === undefined ? [] : [`回复这封邮件也可以给团队下指示（保持 Reply-To 不变）：${input.replyAddress}`, '']),
    mailFooter(),
  ].join('\n')
  const html = emailShell(`${failureBanner}<p>@${escapeHtml(user.login)}，这是 Fledge 今天为你托管仓库做的工作。</p>
<p>${input.jobs.length} 个任务（${buckets}），打开 ${pullRequests} 个 PR；${escapeHtml(usage)}。</p>
<h3>今天</h3>
${input.jobs.length === 0 ? '<p>今天没有新任务。</p>' : `<ul>${input.jobs.slice(0, 12).map((job) => `<li${isFailure(job.status) ? ' style="color:#b42318"' : ''}><strong>${escapeHtml(job.repo)}</strong> · ${escapeHtml(job.kind)} · ${escapeHtml(job.status)}${job.reviewScore === null ? '' : ` · ${job.reviewScore}/100`}${job.costUsd > 0 ? ` · $${job.costUsd.toFixed(4)}` : ''}${job.summary === '' ? '' : `<br />${escapeHtml(job.summary.slice(0, 240))}`}${job.issueUrl === null ? '' : `<br />Issue: <a href="${escapeHtml(job.issueUrl)}">${escapeHtml(job.issueUrl)}</a>`}${job.prUrl === null ? '' : `<br />PR: <a href="${escapeHtml(job.prUrl)}">${escapeHtml(job.prUrl)}</a>`}</li>`).join('')}</ul>`}
<h3>明天</h3>
<ul>
${input.nextRuns.length === 0 ? '<li>暂无自动迭代计划。</li>' : input.nextRuns.map((run) => `<li>下次自动迭代：${escapeHtml(run.repo)} · ${escapeHtml(run.when)}</li>`).join('')}
${input.questions.length === 0 ? '<li>没有待回答的问题。</li>' : input.questions.map((question) => `<li>待回答：${escapeHtml(question.repo)} · ${escapeHtml(question.question)}</li>`).join('')}
</ul>
<p>有新指示？到仓库页查看或回复：</p>
<ul>
${input.teamLinks.length === 0 ? '<li>暂无仓库。</li>' : input.teamLinks.map((link) => `<li>${escapeHtml(link.repo)}：<a href="${escapeHtml(link.url)}">${escapeHtml(link.url)}</a></li>`).join('')}
</ul>
<p>Fledge 不会自动合并；PR 需要你 review 后决定。</p>
${input.replyAddress === undefined ? '' : `<p>回复这封邮件也可以给团队下指示（保持 Reply-To 不变）：<code>${escapeHtml(input.replyAddress)}</code></p>`}`)
  return { subject, text, html }
}

export function testEmail(user: UserRow, baseUrl: string): { subject: string; text: string; html: string } {
  return {
    subject: '[Fledge] 测试邮件',
    text: [`@${user.login}，你好：`, '', '这是一封 Fledge 测试邮件。收到它说明你的通知邮箱和 SMTP 发信都正常。', '', mailFooter(), '', baseUrl].join('\n'),
    html: emailShell(`<p>@${escapeHtml(user.login)}，你好：</p><p>这是一封 Fledge 测试邮件。收到它说明你的通知邮箱和 SMTP 发信都正常。</p><p><a href="${escapeHtml(baseUrl)}">${escapeHtml(baseUrl)}</a></p>`),
  }
}

// #786: the maintainer-facing mail for a user note. The route owns redaction and
// the length bound; this template only lays out the safe fields it receives.
export function feedbackMail(input: {
  id: string
  login: string
  kind: string
  message: string
  page: string
  createdAt: string
}): { subject: string; text: string } {
  return {
    subject: `[Fledge] 用户反馈 · ${input.kind} · @${input.login}`.slice(0, 200),
    text: [
      `@${input.login} 提交了一条反馈。`,
      `编号：${input.id}`,
      `时间：${input.createdAt}`,
      `类型：${input.kind}`,
      `页面：${input.page === '' ? '未填写' : input.page}`,
      '',
      '内容：',
      input.message,
      '',
      '这封邮件由用户在 Settings → 反馈中提交；不包含请求体、cookie 或 token。',
      mailFooter(),
    ].join('\n'),
  }
}

// #786: a 5xx report. The ref is the same value the user saw; the fields are the
// captured row, already redacted and bounded by the error handler.
export function errorReportMail(input: {
  ref: string
  login: string | null
  method: string
  path: string
  statusCode: number
  errorName: string
  errorMessage: string
  stack: string
  version: string
  commit: string
  createdAt: string
  consentVersion: string
  consentedAt: string
}): { subject: string; text: string } {
  return {
    subject: `[Fledge] 异常报告 · ${input.ref} · ${input.statusCode} ${input.errorName}`.slice(0, 200),
    text: [
      `用户在错误页点击了“报告给开发者”。`,
      `编号：${input.ref}`,
      `时间：${input.createdAt}`,
      `用户：${input.login === null ? '未登录' : `@${input.login}`}`,
      `请求：${input.method} ${input.path}`,
      `状态：${input.statusCode}`,
      `错误：${input.errorName}: ${input.errorMessage}`,
      ...(input.stack === '' ? [] : ['', '脱敏堆栈：', input.stack]),
      `版本：${input.version} · commit ${input.commit}`,
      `授权：用户已同意失败数据读取（${input.consentVersion}，${input.consentedAt}）。`,
      '',
      '报告只包含错误类型、消息、脱敏堆栈、路径、版本和时间；不包含请求体、query、cookie、token 或完整邮箱。',
      mailFooter(),
    ].join('\n'),
  }
}

// #814: a reporter-facing update. The Lead supplies the user message; Fledge
// owns the delivery and the ref. No raw error data is added here.
export function feedbackUpdateMail(input: {
  ref: string
  status: string
  userMessage: string
  issueUrl: string | null
  prUrl: string | null
  releasedVersion: string | null
}): { subject: string; text: string } {
  return {
    subject: `[Fledge] 反馈更新 · ${input.status}`.slice(0, 200),
    text: [
      `你反馈的问题（${input.ref}）有更新：${input.status}`,
      '',
      input.userMessage,
      ...(input.issueUrl === null ? [] : ['', `Issue: ${input.issueUrl}`]),
      ...(input.prUrl === null ? [] : ['', `PR: ${input.prUrl}`]),
      ...(input.releasedVersion === null ? [] : ['', `已上线版本：v${input.releasedVersion}`]),
      '',
      '这是一封自动通知；回复请联系维护者。',
      mailFooter(),
    ].join('\n'),
  }
}
