import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { registerGateway } from '../src/gateway/gateway.js'
import { QuotaNotifier } from '../src/gateway/notifier.js'
import { notifyEmail } from '../src/email/recipient.js'
import type { MailMessage, Mailer } from '../src/email/mailer.js'
import { json, makeUser, readBody, startFakeServer, testConfig, MemoryMailer } from './helpers.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'

const TODAY = (): string => new Date().toISOString().slice(0, 10)

function crossingConfig(platformUrl: string) {
  return testConfig({
    llm: { baseUrl: `${platformUrl}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 0.001, usdCny: 7.2, comfortCny: 50 },
  })
}

function quotaUser(store: Store, login: string): { userId: string; raw: string } {
  const user = makeUser(store, { login, status: 'approved', quota: 0.001 })
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({ id: `tok_${login}`, userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
  return { userId: user.id, raw }
}

class FailingMailer implements Mailer {
  messages: MailMessage[] = []
  constructor(private readonly detail: string) {}
  async send(message: MailMessage): Promise<void> {
    this.messages.push(message)
    throw new Error(this.detail)
  }
}

test('crossing zero through the gateway writes one in-app quota notice, one mail and the day key', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const config = crossingConfig(platform.url)
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const { userId, raw } = quotaUser(store, 'quota-cross')
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    const first = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(first.statusCode, 200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const user = store.userById(userId)!
    assert.equal(store.listNotifications(userId).filter((row) => row.kind === 'quota').length, 1, 'crossing zero must write exactly one in-app notice')
    const quotaMails = mailer.messages.filter((message) => message.to === notifyEmail(user))
    assert.equal(quotaMails.length, 1, 'crossing zero must send exactly one quota mail')
    assert.equal(store.getSetting(`quota_notified:${userId}`), TODAY(), 'the day key must record today UTC')

    const second = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'again' }] } })
    assert.equal(second.statusCode, 402)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(store.listNotifications(userId).filter((row) => row.kind === 'quota').length, 1, 'a second exhausted request must not add a notice')
    assert.equal(mailer.messages.filter((message) => message.to === notifyEmail(user)).length, 1, 'a second exhausted request must not send another mail')
  } finally {
    await built.close()
    await platform.close()
  }
})

test('a failed quota mail keeps one in-app notice and one redacted audit row', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const secret = ['ghp', 'c'.repeat(30)].join('_')
  const mailer = new FailingMailer(`smtp auth failed with ${secret}`)
  const config = crossingConfig(platform.url)
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const { userId, raw } = quotaUser(store, 'quota-cross-fail')
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    const response = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(response.statusCode, 200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(store.listNotifications(userId).filter((row) => row.kind === 'quota').length, 1, 'a failed mail must leave exactly one in-app notice')
    const failed = store.listAudit(50).filter((row) => row.action === 'quota.mail_failed')
    assert.equal(failed.length, 1, 'a failed quota mail must write one audit row')
    assert.equal(failed[0]!.user_id, userId)
    const detail = String(failed[0]!.detail ?? '')
    assert.equal(detail.includes(secret), false, 'the audit detail must not carry the SMTP credential')
    assert.match(detail, /\[redacted-github-token\]/)
  } finally {
    await built.close()
    await platform.close()
  }
})

test('an old day key allows one more quota notice and mail the next day', async () => {
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  try {
    const user = makeUser(store, { login: 'quota-next-day', status: 'approved' })
    const notifier = new QuotaNotifier(store, mailer, testConfig())
    await notifier.notify(user)
    await notifier.notify(user)
    assert.equal(store.listNotifications(user.id).filter((row) => row.kind === 'quota').length, 1)
    assert.equal(mailer.messages.length, 1)

    store.setSetting(`quota_notified:${user.id}`, '2000-01-01')
    await notifier.notify(user)
    assert.equal(store.listNotifications(user.id).filter((row) => row.kind === 'quota').length, 2, 'the next day adds one in-app notice')
    assert.equal(mailer.messages.length, 2, 'the next day adds one mail')
    await notifier.notify(user)
    assert.equal(store.listNotifications(user.id).filter((row) => row.kind === 'quota').length, 2, 'a duplicate same-day call adds nothing')
    assert.equal(mailer.messages.length, 2)
  } finally {
    store.close()
  }
})

test('a gateway without onQuotaExhausted still writes one day-keyed in-app notice', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const config = crossingConfig(platform.url)
  const store = new Store(':memory:')
  const app = Fastify()
  registerGateway(app, { config, store })
  await app.ready()
  try {
    const { userId, raw } = quotaUser(store, 'quota-no-callback')
    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(response.statusCode, 200)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(store.listNotifications(userId).filter((row) => row.kind === 'quota').length, 1, 'exactly one notice must be written without the callback')
    assert.equal(store.getSetting(`quota_notified:${userId}`), TODAY(), 'the day key must be written by the fallback writer too')
  } finally {
    await app.close()
    await platform.close()
  }
})
