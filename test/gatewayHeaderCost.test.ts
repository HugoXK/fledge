import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { headerCost } from '../src/gateway/quota.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

test('headerCost accepts only decimal, finite, non-negative response cost headers', () => {
  const accepted: Array<[string, number]> = [
    ['0', 0],
    ['0.0002', 0.0002],
    [' 0.5 ', 0.5],
    ['2e-06', 2e-6],
    ['1e3', 1000],
  ]
  for (const [raw, expected] of accepted) {
    assert.equal(headerCost({ 'x-litellm-response-cost': raw }), expected, `accepts ${JSON.stringify(raw)}`)
  }

  const rejected = [' ', '\t', '0x10', '0b10', '0o10', '1e400', 'Infinity', 'NaN', '0.2abc', '-1']
  for (const raw of rejected) {
    assert.equal(headerCost({ 'x-litellm-response-cost': raw }), null, `rejects ${JSON.stringify(raw)}`)
  }
})

test('headerCost treats a missing or empty response cost header as absent', () => {
  assert.equal(headerCost({}), null)
  assert.equal(headerCost({ 'x-litellm-response-cost': '' }), null)
  assert.equal(headerCost({ 'x-litellm-response-cost': [] }), null)
})

test('a malformed response-cost header falls through to the price table', async () => {
  let responseCost = ' '
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 0 } }, { 'x-litellm-response-cost': responseCost })
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'header-cost-user', status: 'approved', quota: 10 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_header_cost', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    for (const [index, header] of [' ', '0x10'].entries()) {
      responseCost = header
      const response = await built.app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
        payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] },
      })
      assert.equal(response.statusCode, 200)
      const row = store.get<{ cost_usd: number; cost_known: number }>('SELECT cost_usd, cost_known FROM quota_ledger ORDER BY at DESC LIMIT 1')
      assert.ok(row !== undefined)
      assert.equal(Number(row.cost_known), 1, `header ${JSON.stringify(header)} is still priced`)
      assert.ok(Math.abs(Number(row.cost_usd) - 0.0002) < 1e-12, `header ${JSON.stringify(header)} gave price-table cost ${row.cost_usd}`)
      assert.ok(Math.abs(Number(store.userById(user.id)?.quota_used_usd ?? 0) - 0.0002 * (index + 1)) < 1e-12)
    }
  } finally {
    await built.close()
    await platform.close()
  }
})
