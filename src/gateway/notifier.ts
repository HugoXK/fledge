import type { Config } from '../config.js'
import type { Store, UserRow } from '../db.js'
import type { Mailer } from '../email/mailer.js'
import { quotaExhaustedEmail } from '../email/templates.js'
import { notifyEmail } from '../email/recipient.js'
import { log } from '../lib/log.js'
import { redact } from '../lib/secrets.js'

export const QUOTA_NOTICE_TEXT = '平台额度已用完，请到 Settings → Model 配置你自己的模型 API。'

export function quotaNoticeDayKey(userId: string): string {
  return `quota_notified:${userId}`
}

// #1998: there is one writer for the day key and the in-app notice. The
// gateway and QuotaNotifier both call this helper, so whichever path observes a
// zero balance writes the notice once per UTC day and never twice.
export function recordQuotaNotice(store: Store, user: UserRow, today = new Date().toISOString().slice(0, 10)): boolean {
  const key = quotaNoticeDayKey(user.id)
  if (store.getSetting(key) === today) return false
  store.setSetting(key, today)
  store.notify(user.id, 'quota', QUOTA_NOTICE_TEXT)
  return true
}

export class QuotaNotifier {
  constructor(
    private readonly store: Store,
    private readonly mailer: Mailer,
    private readonly config: Config,
  ) {}

  async notify(user: UserRow): Promise<void> {
    const today = new Date().toISOString().slice(0, 10)
    if (!recordQuotaNotice(this.store, user, today)) return
    const email = notifyEmail(user)
    if (email === '') return
    try {
      await this.mailer.send({ to: email, ...quotaExhaustedEmail(user, this.config.baseUrl) })
    } catch (error) {
      log.warn('quota notice failed', { user: user.login, error: String(error) })
      // #58: a failed quota send must leave a record the operator can read, not
      // only a stdout line. The day key is already set, so this row is the only
      // trace that the reminder was never delivered. Redacted before storage: an
      // SMTP error can quote the credential it rejected.
      this.store.audit(user.id, 'quota.mail_failed', `quota notice could not be sent: ${redact(String(error))}`)
    }
  }
}
