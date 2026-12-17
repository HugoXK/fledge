import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { encryptSecret, randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, json, makeUser, startFakeServer, testConfig } from './helpers.js'

async function gatewayHarness(handler: Parameters<typeof startFakeServer>[0]) {
  const provider = await startFakeServer(handler)
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: `gateway-headers-${Math.random().toString(36).slice(2, 8)}`, status: 'approved', quota: 1 })
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({ id: `tok_${randomToken(8)}`, userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
  store.setUserAllowPrivateModels(user.id, true)
  store.setUserOwnModel(user.id, `${provider.url}/v1`, encryptSecret('own-key', config.tokenEncryptionKey), 'own-model')
  return { provider, store, built, raw }
}

const unsafeHeaders = {
  'set-cookie': 'fledge_session=forged-provider-cookie; Path=/; HttpOnly',
  'www-authenticate': 'Basic realm="provider"',
  'proxy-authenticate': 'Basic realm="provider"',
  'x-provider-debug': 'upstream-internal',
}

test('#2025 a non-stream answer never forwards provider cookies or auth headers', async () => {
  const h = await gatewayHarness(async (_request, response) => {
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } }, unsafeHeaders)
  })
  try {
    const response = await h.built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${h.raw}`, 'content-type': 'application/json' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 200)
    assert.equal((response.json() as { choices: unknown[] }).choices.length, 1)
    assert.equal(response.headers['set-cookie'], undefined)
    assert.equal(response.headers['www-authenticate'], undefined)
    assert.equal(response.headers['proxy-authenticate'], undefined)
    assert.equal(response.headers['x-provider-debug'], undefined)
    assert.match(String(response.headers['content-type']), /application\/json/)
    assert.ok(response.headers['x-fledge-quota-remaining-cny'])
  } finally {
    await h.built.close()
    await h.provider.close()
  }
})

test('#2025 a streamed answer forwards the SSE body without provider headers', async () => {
  const h = await gatewayHarness(async (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', ...unsafeHeaders })
    response.write('data: {"id":"x","choices":[{"delta":{"content":"ok"}}]}\n\n')
    response.end('data: [DONE]\n\n')
  })
  try {
    const response = await h.built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${h.raw}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }], stream: true },
    })
    assert.equal(response.statusCode, 200)
    assert.match(response.body, /data: \[DONE\]/)
    assert.equal(response.headers['set-cookie'], undefined)
    assert.equal(response.headers['www-authenticate'], undefined)
    assert.equal(response.headers['proxy-authenticate'], undefined)
    assert.equal(response.headers['x-provider-debug'], undefined)
    assert.match(String(response.headers['content-type']), /text\/event-stream/)
    assert.ok(response.headers['x-fledge-quota-remaining-cny'])
  } finally {
    await h.built.close()
    await h.provider.close()
  }
})

test('#2025 a failed answer keeps the status and body but strips provider headers', async () => {
  const h = await gatewayHarness(async (_request, response) => {
    json(response, 401, { error: { message: 'provider says no' } }, unsafeHeaders)
  })
  try {
    const response = await h.built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${h.raw}`, 'content-type': 'application/json' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 401)
    assert.match(response.body, /provider says no/)
    assert.equal(response.headers['set-cookie'], undefined)
    assert.equal(response.headers['www-authenticate'], undefined)
    assert.equal(response.headers['proxy-authenticate'], undefined)
    assert.equal(response.headers['x-provider-debug'], undefined)
    assert.ok(response.headers['x-fledge-quota-remaining-cny'])
  } finally {
    await h.built.close()
    await h.provider.close()
  }
})
