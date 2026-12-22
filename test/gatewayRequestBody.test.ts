import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

test('the chat completions route rejects non-object JSON bodies before any upstream call', async () => {
  const hits: Array<Record<string, unknown>> = []
  const platform = await startFakeServer(async (request, response) => {
    hits.push(JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'body-shape-user', status: 'approved', quota: 10 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_body_shape', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    for (const payload of ['"hello"', '[]', '7', 'true', 'null']) {
      const response = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload })
      assert.equal(response.statusCode, 400, `${payload} is not a JSON object`)
      const body = JSON.parse(response.body) as { error: { type: string; message: string } }
      assert.equal(body.error.type, 'invalid_request')
      assert.equal(body.error.message, 'The request body must be a JSON object.')
    }
    assert.equal(hits.length, 0, 'no non-object request reached the provider')
    assert.equal(store.all('SELECT cost_usd FROM quota_ledger').length, 0, 'a refused body writes no ledger row')
    assert.equal(store.userById(user.id)?.quota_used_usd, 0, 'a refused body spends no quota')

    const valid = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(valid.statusCode, 200)
    assert.deepEqual(hits[0]?.messages, [{ role: 'user', content: 'hi' }])
    const emptyObject = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: {} })
    assert.equal(emptyObject.statusCode, 200)
    assert.equal(hits[1]?.model, 'platform-model')

    const missingAuth = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, payload: '[]' })
    assert.equal(missingAuth.statusCode, 401)
    const badAuth = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer flg_bad', 'content-type': 'application/json' }, payload: '[]' })
    assert.equal(badAuth.statusCode, 401)
  } finally {
    await built.close()
    await platform.close()
  }
})
