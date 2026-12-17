import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { APPROVAL_RETRY_COOLDOWN_MS, Approvals, approvalRetryKey } from '../src/users/approval.js'
import { MockRunner } from '../src/jobs/mock.js'
import type { MailMessage } from '../src/email/mailer.js'
import { MemoryMailer, formBody, makeUser, sessionFor, testConfig } from './helpers.js'

class FailingMailer {
  messages: MailMessage[] = []
  async send(message: MailMessage): Promise<void> {
    this.messages.push(message)
    throw new Error('ECONNREFUSED')
  }
}

function counts(store: Store, userId: string) {
  const rows = store.all<{ action: string; used_at: string | null; expires_at: string }>(
    'SELECT action, used_at, expires_at FROM approval_tokens WHERE user_id = ?', userId)
  const active = rows.filter((row) => row.used_at === null && Date.parse(row.expires_at) > Date.now())
  return { total: rows.length, active: active.length, approve: active.filter((row) => row.action === 'approve').length, reject: active.filter((row) => row.action === 'reject').length }
}

function token(message: MailMessage | undefined, index: number): string {
  const links = [...(message?.text ?? '').matchAll(/\/approve\/([A-Za-z0-9_-]+)/g)].map((match) => match[1]!)
  assert.equal(links.length, 2, 'approval mail carries two links')
  return links[index]!
}
async function statusApp(login: string) {
  const config = testConfig()
  const store = new Store(':memory:')
  const mailer = new FailingMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  const applicant = makeUser(store, { login, status: 'pending' })
  return { store, mailer, built, applicant, session: sessionFor(built, applicant) }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

test('#2001: repeated /apply/status GETs in the cooldown window create one token pair and one send', async () => {
  const { store, mailer, built, applicant, session } = await statusApp('retry-throttle')
  try {
    for (let index = 0; index < 4; index += 1) {
      assert.equal((await built.app.inject({ method: 'GET', url: '/apply/status', headers: { cookie: session.cookie } })).statusCode, 200)
      await settle()
    }
    assert.deepEqual(counts(store, applicant.id), { total: 2, active: 2, approve: 1, reject: 1 })
    assert.equal(mailer.messages.length, 1, 'four refreshes make one send attempt')
    assert.equal(store.userById(applicant.id)?.approval_sent_at, null)
    assert.equal(store.listAudit(20).filter((row) => row.action === 'approval.mail_failed').length, 0)
  } finally {
    await built.app.close()
  }
})

test('#2001: concurrent /apply/status GETs still create one token pair and one send', async () => {
  const { store, mailer, built, applicant, session } = await statusApp('retry-concurrent')
  try {
    const pages = await Promise.all([0, 1, 2].map(() => built.app.inject({ method: 'GET', url: '/apply/status', headers: { cookie: session.cookie } })))
    assert.deepEqual(pages.map((page) => page.statusCode), [200, 200, 200])
    await settle()
    assert.deepEqual(counts(store, applicant.id), { total: 2, active: 2, approve: 1, reject: 1 })
    assert.equal(mailer.messages.length, 1, 'concurrent refreshes make one send attempt')
  } finally {
    await built.app.close()
  }
})

test('#2001: the cooldown persists across instances and aging it allows one new attempt', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  try {
    const applicant = makeUser(store, { login: 'retry-persisted', status: 'pending' })
    const first = new FailingMailer()
    await assert.rejects(new Approvals(store, config, first).request(applicant))
    assert.equal(first.messages.length, 1)
    assert.deepEqual(counts(store, applicant.id), { total: 2, active: 2, approve: 1, reject: 1 })
    const retryAt = Number(store.getSetting(approvalRetryKey(applicant.id)))
    assert.ok(Number.isFinite(retryAt) && Date.now() - retryAt < APPROVAL_RETRY_COOLDOWN_MS)
    const fresh = new FailingMailer()
    assert.deepEqual(await new Approvals(store, config, fresh).request(store.userById(applicant.id)!), { sent: false })
    assert.equal(fresh.messages.length, 0, 'a new instance honors the persisted cooldown')
    store.setSetting(approvalRetryKey(applicant.id), String(Date.now() - APPROVAL_RETRY_COOLDOWN_MS - 1_000))
    const aged = new FailingMailer()
    await assert.rejects(new Approvals(store, config, aged).request(store.userById(applicant.id)!))
    assert.equal(aged.messages.length, 1, 'an aged timestamp allows one new attempt')
    assert.deepEqual(counts(store, applicant.id), { total: 2, active: 2, approve: 1, reject: 1 })
    assert.equal(store.userById(applicant.id)?.approval_sent_at, null)
  } finally {
    store.close()
  }
})

test('#2001: a cooled retry invalidates the old links and a success stops further retries', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const applicant = makeUser(store, { login: 'retry-invalidates', status: 'pending' })
    const failing = new FailingMailer()
    await assert.rejects(new Approvals(store, config, failing).request(applicant, { auditFailure: false }))
    const oldApprove = token(failing.messages[0], 0)
    const oldReject = token(failing.messages[0], 1)
    store.setSetting(approvalRetryKey(applicant.id), String(Date.now() - APPROVAL_RETRY_COOLDOWN_MS - 1_000))
    const retried = await new Approvals(store, config, mailer).request(store.userById(applicant.id)!)
    assert.equal(retried.sent, true)
    const newApprove = token(mailer.messages.at(-1), 0)
    assert.notEqual(newApprove, oldApprove)
    assert.equal((await built.app.inject({ method: 'GET', url: `/approve/${oldApprove}` })).statusCode, 404)
    assert.equal((await built.app.inject({ method: 'GET', url: `/approve/${oldReject}` })).statusCode, 404)
    assert.equal(store.userById(applicant.id)?.status, 'pending')
    assert.notEqual(store.userById(applicant.id)?.approval_sent_at, null)
    assert.equal(store.listAudit(50).filter((row) => row.user_id === applicant.id && row.action === 'approval.requested').length, 1)
    assert.deepEqual(counts(store, applicant.id), { total: 2, active: 2, approve: 1, reject: 1 })
    const session = sessionFor(built, applicant)
    const before = mailer.messages.length
    assert.equal((await built.app.inject({ method: 'GET', url: '/apply/status', headers: { cookie: session.cookie } })).statusCode, 200)
    await settle()
    assert.equal(mailer.messages.length, before, 'a successful send stops the status-page retry')
    assert.equal(counts(store, applicant.id).total, 2)
    assert.equal((await built.app.inject({ method: 'POST', url: `/approve/${newApprove}` })).statusCode, 200)
    assert.equal(store.userById(applicant.id)?.status, 'approved')
  } finally {
    await built.app.close()
  }
})

test('#2001: submitting a fresh application is not blocked by a stale retry timestamp', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const applicant = makeUser(store, { login: 'retry-submit' })
    store.setSetting(approvalRetryKey(applicant.id), String(Date.now()))
    const session = sessionFor(built, applicant)
    const submitted = await built.app.inject({
      method: 'POST', url: '/apply',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, signature: applicant.login, disclaimer: '1', security: '1' }),
    })
    assert.equal(submitted.statusCode, 302)
    assert.equal(submitted.headers.location, '/apply/status')
    const updated = store.userById(applicant.id)!
    assert.equal(updated.status, 'pending')
    assert.notEqual(updated.approval_sent_at, null, 'the initial submission attempt still sends')
  } finally {
    await built.app.close()
  }
})
