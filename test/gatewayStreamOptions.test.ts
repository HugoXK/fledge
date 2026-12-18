import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

test('streaming keeps only ordinary object stream_options and always forces include_usage', async () => {
  const hits: Array<Record<string, unknown>> = []
  const platform = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    hits.push(body)
    if (body.stream === true) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"id":"x","choices":[],"usage":{"total_tokens":10}}\n\n')
      response.end('data: [DONE]\n\n')
      return
    }
    json(response, 200, { id: 'x', choices: [], usage: { total_tokens: 10 } })
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'stream-options-user', status: 'approved', quota: 10 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_stream_options', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const cases: Array<{ label: string; streamOptions: unknown; expected: unknown }> = [
      { label: 'array', streamOptions: ['a', 'b'], expected: { include_usage: true } },
      { label: 'object', streamOptions: { include_usage: false, foo: 'bar' }, expected: { include_usage: true, foo: 'bar' } },
      { label: 'string', streamOptions: 'text', expected: { include_usage: true } },
      { label: 'number', streamOptions: 7, expected: { include_usage: true } },
      { label: 'boolean', streamOptions: true, expected: { include_usage: true } },
      { label: 'null', streamOptions: null, expected: { include_usage: true } },
    ]
    for (const entry of cases) {
      const response = await built.app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers,
        payload: { model: 'ignored', messages: [], stream: true, stream_options: entry.streamOptions },
      })
      assert.equal(response.statusCode, 200, entry.label)
      const hit = hits[hits.length - 1]
      assert.deepEqual(hit?.stream_options, entry.expected, entry.label)
    }

    const nonStream = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload: { model: 'ignored', messages: [], stream: false, stream_options: { foo: 'bar' } },
    })
    assert.equal(nonStream.statusCode, 200)
    const hit = hits[hits.length - 1]
    assert.deepEqual(hit?.stream_options, { foo: 'bar' })
  } finally {
    await built.close()
    await platform.close()
  }
})
