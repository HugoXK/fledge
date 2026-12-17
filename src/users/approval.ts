import type { Config } from '../config.js'
import type { ApprovalRow, Store, UserRow } from '../db.js'
import type { Mailer } from '../email/mailer.js'
import { notifyEmail } from '../email/recipient.js'
import { applicationEmail, applicationReceivedEmail, approvedEmail, rejectedEmail } from '../email/templates.js'
import { log } from '../lib/log.js'
import { randomToken, redact, sha256Hex } from '../lib/secrets.js'
import { addDays } from '../lib/time.js'

const RESEND_AFTER_MS = 24 * 60 * 60 * 1000
export const APPROVAL_RETRY_COOLDOWN_MS = 10 * 60 * 1000
const TOKEN_TTL_DAYS = 7

export function approvalRetryKey(userId: string): string {
  return `approval_retry:${userId}`
}

export interface ResolvedApproval {
  row: ApprovalRow
  user: UserRow
  token: string
}

export class Approvals {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly mailer: Mailer,
  ) {}

  async request(user: UserRow, options: { auditFailure?: boolean; force?: boolean } = {}): Promise<{ sent: boolean; approveUrl?: string; rejectUrl?: string }> {
    if (user.status !== 'pending') return { sent: false }
    if (user.approval_sent_at !== null) {
      const sentAt = Date.parse(user.approval_sent_at)
      if (Number.isFinite(sentAt) && Date.now() - sentAt < RESEND_AFTER_MS) return { sent: false }
    }
    const now = Date.now()
    const retryKey = approvalRetryKey(user.id)
    if (options.force !== true) {
      const lastAttempt = this.store.getSetting(retryKey)
      if (lastAttempt !== undefined) {
        const at = Number(lastAttempt)
        if (Number.isFinite(at) && now - at < APPROVAL_RETRY_COOLDOWN_MS) return { sent: false }
      }
    }
    // Claim the window before the first await so a concurrent request sees it.
    // A failed send keeps the claim: rolling it back would reintroduce the
    // ten-second retry flood while SMTP is down.
    this.store.setSetting(retryKey, String(now))
    this.store.invalidateUnusedApprovalTokens(user.id)
    const approve = randomToken(32)
    const reject = randomToken(32)
    const expiresAt = addDays(TOKEN_TTL_DAYS)
    this.store.createApprovalToken(sha256Hex(approve), user.id, 'approve', expiresAt)
    this.store.createApprovalToken(sha256Hex(reject), user.id, 'reject', expiresAt)
    const approveUrl = `${this.config.baseUrl}/approve/${approve}`
    const rejectUrl = `${this.config.baseUrl}/approve/${reject}`
    const mail = applicationEmail(user, approveUrl, rejectUrl, this.config.baseUrl, this.store.queuePosition(user.id))
    try {
      await this.mailer.send({ to: this.config.mail.adminEmail, ...mail })
    } catch (error) {
      log.error('approval mail failed', { user: user.login, error: String(error) })
      // The applicant stays pending and the admin has no mail, so the failure has
      // to be visible in the product, not only on stdout. The value is redacted
      // before it is stored: an SMTP error can quote the credential it rejected.
      if (options.auditFailure !== false) {
        this.store.audit(user.id, 'approval.mail_failed', `admin mail could not be sent: ${redact(String(error))}`)
      }
      throw error
    }
    this.store.markApprovalSent(user.id)
    this.store.audit(user.id, 'approval.requested', `mail to ${this.config.mail.adminEmail}`)
    log.info('approval requested', { user: user.login, admin: this.config.mail.adminEmail })
    return { sent: true, approveUrl, rejectUrl }
  }

  async acknowledge(user: UserRow, position: number | null): Promise<void> {
    if (user.email === null || user.email === '') return
    try {
      await this.mailer.send({ to: user.email, ...applicationReceivedEmail(user, position) })
    } catch (error) {
      log.warn('application acknowledgement failed', { user: user.login, error: String(error) })
    }
  }

  resolve(token: string): ResolvedApproval | undefined {
    const row = this.store.findApprovalToken(sha256Hex(token))
    if (row === undefined) return undefined
    const user = this.store.userById(row.user_id)
    if (user === undefined) return undefined
    return { row, user, token }
  }

  async apply(token: string, actor: string): Promise<{ ok: true; user: UserRow } | { ok: false; reason: string }> {
    const resolved = this.resolve(token)
    if (resolved === undefined) return { ok: false, reason: '这个链接无效或已经过期。' }
    if (resolved.user.status !== 'pending') return { ok: false, reason: '这个申请已经处理过了。' }
    this.store.useApprovalToken(resolved.row.token_hash)
    if (resolved.row.action === 'approve') {
      this.store.setUserStatus(resolved.user.id, 'approved', actor)
      this.store.audit(resolved.user.id, 'approval.approved', `by ${actor}`)
      const updated = this.store.userById(resolved.user.id)!
      try {
        if (updated.email !== null && updated.email !== '') await this.mailer.send({ to: updated.email, ...approvedEmail(updated, this.config.baseUrl) })
      } catch (error) {
        log.warn('approval notice failed', { error: String(error) })
      }
      return { ok: true, user: updated }
    }
    this.store.setUserStatus(resolved.user.id, 'rejected', actor)
    this.store.audit(resolved.user.id, 'approval.rejected', `by ${actor}`)
    const updated = this.store.userById(resolved.user.id)!
    const to = notifyEmail(updated)
    try {
      if (to !== '') await this.mailer.send({ to, ...rejectedEmail(updated, '') })
    } catch (error) {
      log.warn('rejection notice failed', { error: String(error) })
    }
    return { ok: true, user: updated }
  }
}
