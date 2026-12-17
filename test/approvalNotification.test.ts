// #2000: an approval decision notice follows the same recipient rule as a
// rejection notice: notify_email first, then the GitHub email, never ADMIN_EMAIL
// or an empty address.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import type { MailMessage } from '../src/email/mailer.js'
import { Approvals } from '../src/users/approval.js'
import { MemoryMailer, makeUser, testConfig } from './helpers.js'

test('#2000: approval notices follow notify_email then GitHub email and never fall back to admin or empty', async () => {
  const cases = [
    ['notify-only', null, 'alerts@example.com', 'alerts@example.com'],
    ['notify-wins', 'github@example.com', 'alerts@example.com', 'alerts@example.com'],
    ['github-fallback', 'github@example.com', null, 'github@example.com'],
    ['blank-notify-fallback', 'github@example.com', '   ', 'github@example.com'],
    ['no-address', null, null, null],
    ['blank-no-address', '', '   ', null],
  ] as const
  for (const [label, email, notify, expected] of cases) {
    const store = new Store(':memory:')
    try {
      const mailer = new MemoryMailer()
      const user = makeUser(store, { login: `approve-${label}`, status: 'pending' })
      store.run('UPDATE users SET email = ?, notify_email = ? WHERE id = ?', email, notify, user.id)
      const approvals = new Approvals(store, testConfig(), mailer)
      const sent = await approvals.request(store.userById(user.id)!)
      assert.ok(sent.approveUrl, `${label}: approval link missing`)
      const token = sent.approveUrl!.split('/approve/')[1]!
      const before = mailer.messages.length

      const result = await approvals.apply(token, 'admin')

      assert.equal(result.ok, true, `${label}: approval failed`)
      const notices = mailer.messages.slice(before)
      if (expected === null) {
        assert.equal(notices.length, 0, `${label}: a notice was sent without a usable address`)
        assert.equal(
          notices.some((message) => message.to === '' || message.to === 'admin@example.com'),
          false,
          `${label}: a notice fell back to admin or an empty recipient`,
        )
      } else {
        assert.equal(notices.length, 1, `${label}: expected exactly one approval notice`)
        assert.equal(notices[0]!.to, expected, `${label}: approval notice went to the wrong address`)
      }
      assert.equal(store.userById(user.id)?.status, 'approved', `${label}: account not approved`)
      assert.equal(
        store.listAudit(200).filter((row) => row.user_id === user.id && row.action === 'approval.approved').length,
        1,
        `${label}: approval.approved audit count changed`,
      )

      const replay = await approvals.apply(token, 'admin')
      assert.equal(replay.ok, false, `${label}: reused token approved twice`)
      assert.equal(mailer.messages.slice(before).length, expected === null ? 0 : 1, `${label}: replay sent another notice`)
    } finally {
      store.close()
    }
  }
})

test('#2000: a failing approval notice is caught, leaves the approval and audit intact, and is not retried', async () => {
  class FailAfterRequest {
    calls = 0
    async send(_message: MailMessage): Promise<void> {
      this.calls += 1
      if (this.calls > 1) throw new Error('smtp down')
    }
  }
  const store = new Store(':memory:')
  try {
    const mailer = new FailAfterRequest()
    const user = makeUser(store, { login: 'approve-smtp-fails', status: 'pending' })
    store.run('UPDATE users SET notify_email = ? WHERE id = ?', 'alerts@example.com', user.id)
    const approvals = new Approvals(store, testConfig(), mailer)
    const sent = await approvals.request(store.userById(user.id)!)
    const token = sent.approveUrl!.split('/approve/')[1]!

    const result = await approvals.apply(token, 'admin')

    assert.equal(result.ok, true, 'a failed notice must not fail the approval')
    assert.equal(store.userById(user.id)?.status, 'approved')
    assert.equal(
      store.listAudit(200).filter((row) => row.user_id === user.id && row.action === 'approval.approved').length,
      1,
    )
    assert.equal(mailer.calls, 2, 'the approval notice must be attempted once, not retried')
  } finally {
    store.close()
  }
})
