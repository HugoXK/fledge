import test from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { buildApp } from '../src/app.js'
import type { Config } from '../src/config.js'
import { Store } from '../src/db.js'
import { flushOtel } from '../src/lib/otel.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// #2087: a non-stream 2xx body that was not a JSON object used to be forwarded
// as a successful answer while the ledger recorded an unknown `no_usage` row
// and an OK span.

interface OtlpSpan {
  name: string
  attributes: Array<{ key: string; value: Record<string, unknown> }>
  status: { code: number }
}

interface SpanContext {
  store: Store
  user: ReturnType<typeof makeUser>
  spans: OtlpSpan[]
  call: () => Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>
}

function attributes(span: OtlpSpan): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const entry of span.attributes) {
    const value = entry.value
    out[entry.key] = value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue
  }
  return out
}

async function withGateway(
  answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  run: (context: SpanContext) => Promise<void>,
): Promise<void> {
  const spans: OtlpSpan[] = []
  const collector = await startFakeServer(async (request, response) => {
    const payload = JSON.parse((await readBody(request)).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }
    for (const resource of payload.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
    response.writeHead(200).end()
  })
  const upstream = await startFakeServer(answer)
  const config: Config = testConfig({
    llm: { baseUrl: `${upstream.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    otel: { endpoint: collector.url, serviceName: 'fledge', sampler: 'parentbased_traceidratio', samplerArg: 1, traceUiBaseUrl: '' },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bad-response-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_bad_response', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const call = async () => {
      const response = await built.app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
        payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
      })
      await flushOtel()
      return response
    }
    await run({ store, user, spans, call })
  } finally {
    await built.close()
    await upstream.close()
    await collector.close()
  }
}

test('#2087 non-stream 2xx non-object bodies become one unknown attempt and a 502', async () => {
  const cases = [
    { label: 'html', contentType: 'text/html', body: '<html><body>login required</body></html>', raw: 'login required' },
    { label: 'plain text', contentType: 'text/plain', body: 'not json', raw: 'not json' },
    { label: 'json string', contentType: 'application/json', body: '"ok"', raw: '"ok"' },
    { label: 'json array', contentType: 'application/json', body: '[]', raw: '[]' },
    { label: 'json null', contentType: 'application/json', body: 'null', raw: 'null' },
    { label: 'json number', contentType: 'application/json', body: '42', raw: '42' },
  ]
  for (const entry of cases) {
    await withGateway(async (request, response) => {
      await readBody(request)
      response.writeHead(200, { 'content-type': entry.contentType, 'content-length': String(Buffer.byteLength(entry.body)) })
      response.end(entry.body)
    }, async (context) => {
      const response = await context.call()
      assert.equal(response.statusCode, 502, `${entry.label} is a provider failure`)
      const body = JSON.parse(response.body) as { error: { type: string; message: string } }
      assert.equal(body.error.type, 'provider_bad_response')
      assert.equal(body.error.message, 'The model provider returned a response that is not a JSON object.')
      assert.equal(response.body.includes(entry.raw), false, 'the upstream body is never forwarded')
      assert.match(String(response.headers['content-type']), /^application\/json/, 'the error response is JSON, not text/html')
      assert.equal(Number(context.user.quota_used_usd), 0, 'a bad response does not move the spend')

      const ledger = context.store.all<{ cost_known: number; meta: string }>('SELECT cost_known, meta FROM quota_ledger ORDER BY rowid ASC')
      assert.equal(ledger.length, 1, 'the attempt is exactly one ledger row')
      assert.equal(Number(ledger[0]!.cost_known), 0)
      assert.equal((JSON.parse(ledger[0]!.meta) as { unknown?: string }).unknown, 'provider_bad_response')

      const chatSpans = context.spans.filter((span) => span.name.startsWith('chat '))
      assert.equal(chatSpans.length, 1, 'one chat span is exported')
      assert.equal(chatSpans[0]!.status.code, 2, 'the span is ERROR')
      assert.equal(chatSpans.some((span) => span.status.code === 1), false, 'no OK span is written')
      assert.equal(attributes(chatSpans[0]!)['fledge.cost.known'], false)
    })
  }
})

test('#2087 a valid JSON object with usage is still forwarded and priced', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'ok', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
  }, async (context) => {
    const response = await context.call()
    assert.equal(response.statusCode, 200)
    assert.match(response.body, /"id":"ok"/)
    const rows = context.store.all<{ cost_known: number; cost_usd: number; currency: string | null }>('SELECT cost_known, cost_usd, currency FROM quota_ledger ORDER BY rowid ASC')
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0]!.cost_known), 1)
    assert.equal(Number(Number(rows[0]!.cost_usd).toFixed(10)), 0.000003)
    assert.equal(rows[0]!.currency, 'USD')
    const chatSpans = context.spans.filter((span) => span.name.startsWith('chat '))
    assert.equal(chatSpans.length, 1)
    assert.equal(chatSpans[0]!.status.code, 1)
  })
})

test('#2087 a valid JSON object without usage keeps the existing no_usage row', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'ok', choices: [{ message: { role: 'assistant', content: 'ok' } }] })
  }, async (context) => {
    const response = await context.call()
    assert.equal(response.statusCode, 200)
    const ledger = context.store.all<{ cost_known: number; meta: string }>('SELECT cost_known, meta FROM quota_ledger ORDER BY rowid ASC')
    assert.equal(ledger.length, 1)
    assert.equal(Number(ledger[0]!.cost_known), 0)
    assert.equal((JSON.parse(ledger[0]!.meta) as { unknown?: string }).unknown, 'no_usage')
    const chatSpans = context.spans.filter((span) => span.name.startsWith('chat '))
    assert.equal(chatSpans.length, 1)
    assert.equal(chatSpans[0]!.status.code, 1)
  })
})

test('#2087 a non-2xx response is still forwarded with no ledger row and one ERROR span', async () => {
  const rawBody = '<html><body>upstream failed</body></html>'
  await withGateway(async (request, response) => {
    await readBody(request)
    response.writeHead(500, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(rawBody)) })
    response.end(rawBody)
  }, async (context) => {
    const response = await context.call()
    assert.equal(response.statusCode, 500)
    assert.equal(response.body, rawBody, 'non-2xx responses are not required to be JSON')
    const ledger = context.store.all('SELECT * FROM quota_ledger')
    assert.equal(ledger.length, 0, 'a non-2xx response writes no ledger row')
    const chatSpans = context.spans.filter((span) => span.name.startsWith('chat '))
    assert.equal(chatSpans.length, 1)
    assert.equal(chatSpans[0]!.status.code, 2)
  })
})
