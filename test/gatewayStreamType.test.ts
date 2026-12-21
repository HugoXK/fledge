import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// #2085: a non-boolean `stream` used to be silently treated as non-streaming by
// the gateway while the original value was forwarded to the provider.
test('#2085 a non-boolean stream is refused before the upstream is called', async () => {
  const seen: Array<Record<string, unknown>> = []
  const upstream = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    seen.push(body)
    if (body.stream === true) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: {"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n')
      return
    }
    const text = JSON.stringify({
      id: 'x',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
    response.end(text)
  })
  const config = testConfig({ llm: { baseUrl: `${upstream.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'stream-type-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_stream_type', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    const call = (stream: unknown) => built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }], stream },
    })

    for (const invalid of ['true', 'false', 1, 0, null, {}, []]) {
      const response = await call(invalid)
      assert.equal(response.statusCode, 400, `stream=${JSON.stringify(invalid)} must be refused`)
      const body = JSON.parse(response.body) as { error: { type: string; message: string } }
      assert.equal(body.error.type, 'invalid_request')
      assert.equal(body.error.message, 'The stream field must be a boolean.')
    }
    assert.equal(seen.length, 0, 'no invalid stream reached the provider')
    const ledgerCount = store.get<{ n: number }>('SELECT COUNT(*) AS n FROM quota_ledger')?.n ?? -1
    assert.equal(Number(ledgerCount), 0, 'a refused stream writes no ledger row')

    const streaming = await call(true)
    assert.equal(streaming.statusCode, 200)
    assert.match(String(streaming.headers['content-type']), /^text\/event-stream/)
    assert.equal(seen.at(-1)?.stream, true)

    const nonStreaming = await call(false)
    assert.equal(nonStreaming.statusCode, 200)
    assert.match(String(nonStreaming.headers['content-type']), /^application\/json/)
    assert.equal(seen.at(-1)?.stream, false)

    const omitted = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(omitted.statusCode, 200)
    assert.match(String(omitted.headers['content-type']), /^application\/json/)
    assert.equal('stream' in (seen.at(-1) ?? {}), false, 'an omitted stream is not invented upstream')
  } finally {
    await built.close()
    await upstream.close()
  }
})
