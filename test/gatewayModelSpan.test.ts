import test from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { buildApp } from '../src/app.js'
import type { Config } from '../src/config.js'
import { Store } from '../src/db.js'
import { tokenAttributes } from '../src/gateway/modelSpan.js'
import { flushOtel } from '../src/lib/otel.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// #1406: the model call is the one place a cost is caused, so it is the one
// place a trace can attribute it. These cases drive the real handler against a
// fake upstream and read the OTLP payload the exporter would post — no live
// provider, no collector: the acceptance bar in the card, and the content rule
// from ADR 0034, checked on the serialised bytes rather than on the code.

interface OtlpSpan {
  traceId: string
  name: string
  kind: number
  attributes: Array<{ key: string; value: Record<string, unknown> }>
  status: { code: number }
}

interface SpanContext {
  store: Store
  config: Config
  token: string
  spans: OtlpSpan[]
  app: { inject: (input: unknown) => Promise<{ statusCode: number; body: string }> }
}

function attributes(span: OtlpSpan): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const entry of span.attributes) {
    const value = entry.value
    out[entry.key] = value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue
  }
  return out
}

async function withGateway(answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>, run: (context: SpanContext) => Promise<void>): Promise<void> {
  const spans: OtlpSpan[] = []
  const collector = await startFakeServer(async (request, response) => {
    const payload = JSON.parse((await readBody(request)).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }
    for (const resource of payload.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
    response.writeHead(200).end()
  })
  const upstream = await startFakeServer(answer)
  const config = testConfig({
    llm: { baseUrl: `${upstream.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    otel: { endpoint: collector.url, serviceName: 'fledge', sampler: 'parentbased_traceidratio', samplerArg: 1, traceUiBaseUrl: '' },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'span-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_span', userId: user.id, owner: 'o', name: 'n', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_span', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
    const token = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_span', userId: user.id, kind: 'job', name: 'job:job_span', tokenHash: sha256Hex(token), prefix: token.slice(0, 8), repoId: repo.id, expiresAt: null })
    await run({ store, config, token, spans, app: built.app })
  } finally {
    await built.close()
    await upstream.close()
    await collector.close()
  }
}

async function chat(context: SpanContext, messages: unknown): Promise<{ statusCode: number; body: string }> {
  const response = await context.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${context.token}`, 'content-type': 'application/json' },
    payload: { model: 'platform-model', messages },
  })
  // Export is a flush, not a timer: the test reads the bytes the worker would POST.
  await flushOtel()
  return response
}

test('a model call ends one span carrying the GenAI attributes and the ledger cost', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'a', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 200)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined, `one chat span is exported, saw ${context.spans.map((span) => span.name).join(', ')}`)
    const attrs = attributes(model)
    assert.equal(model.name, 'chat platform-model')
    assert.equal(model.kind, 3, 'a model call is a CLIENT span, not INTERNAL')
    assert.equal(attrs['gen_ai.operation.name'], 'chat')
    assert.equal(attrs['gen_ai.provider.name'], 'fledge')
    assert.equal(attrs['gen_ai.request.model'], 'platform-model')
    assert.equal(attrs['gen_ai.response.model'], 'platform-model')
    assert.equal(attrs['gen_ai.usage.input_tokens'], 7)
    assert.equal(attrs['gen_ai.usage.output_tokens'], 3)
    assert.equal(attrs['fledge.job.id'], 'job_span')
    assert.equal(attrs['fledge.cost.currency'], 'USD')
    assert.equal(attrs['fledge.cost.known'], true)
    // The row the call just wrote is the truth; a literal here would only restate
    // the price table that produced it.
    const row = context.store.get<{ cost_usd: number }>('SELECT cost_usd FROM quota_ledger ORDER BY at DESC LIMIT 1')
    assert.ok(row !== undefined, 'the call wrote a ledger row')
    assert.equal(Number(attrs['fledge.cost.usd']), Number(row.cost_usd), 'the span carries the row cost, not an estimate')
    assert.equal(model.status.code, 1)
    assert.match(model.traceId, /^[0-9a-f]{32}$/)
  })
})

test('an upstream that refuses the call still exports one span, as ERROR and with no cost', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 400, { error: { message: 'bad request' } })
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 400)
    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined, `a refused call is still a span, saw ${context.spans.map((span) => span.name).join(', ')}`)
    assert.equal(model.status.code, 2, 'ERROR, not an open span the exporter never sees')
    const attrs = attributes(model)
    assert.equal(attrs['fledge.cost.known'], false, 'no ledger row, so the cost is unknown rather than zero')
    assert.equal('fledge.cost.usd' in attrs, false)
  })
})

test('the exported span carries the prompt and response hash and length, never their text', async () => {
  const prompt = 'PROMPT-CANARY-9f3a'
  const reply = 'RESPONSE-CANARY-41c2'
  const answerBody = { id: 'b', choices: [{ message: { role: 'assistant', content: reply } }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, answerBody)
  }, async (context) => {
    const messages = [{ role: 'user', content: prompt }]
    await chat(context, messages)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined)
    const serialised = JSON.stringify(model)
    assert.equal(serialised.includes(prompt), false, 'prompt text is never recorded')
    assert.equal(serialised.includes(reply), false, 'response text is never recorded')
    const attrs = attributes(model)
    const promptBytes = Buffer.from(JSON.stringify(messages))
    const responseBytes = Buffer.from(JSON.stringify(answerBody))
    assert.equal(attrs['fledge.content.prompt.sha256'], sha256Hex(promptBytes))
    assert.equal(attrs['fledge.content.prompt.length'], promptBytes.byteLength)
    assert.equal(attrs['fledge.content.response.sha256'], sha256Hex(responseBytes))
    assert.equal(attrs['fledge.content.response.length'], responseBytes.byteLength)
  })
})

test('a call with no usage ends OK and invents no token counts', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'c', choices: [{ message: { role: 'assistant', content: 'ok' } }] })
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 200)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined)
    const attrs = attributes(model)
    assert.equal(model.status.code, 1, 'a finished call is OK even when the answer had no usage block')
    assert.equal(attrs['fledge.cost.known'], false, 'an unpriced call is unknown, not free')
    const keys = Object.keys(attrs)
    assert.equal(keys.filter((key) => key.startsWith('gen_ai.usage.')).length, 0, 'no invented token counts')
  })
})

// #1721: the non-stream body read was a bare loop, so a socket reset mid-body
// threw out of the handler: `finishCost` never ran, no `chat` span was exported,
// and the generic error handler answered `500` carrying the socket's own code.
// The stream branch already obeys "one attempt, one row" (#701); this case pins
// the non-stream branch to the same rule.
test('a non-stream answer cut mid-body is one attempt: a row, an ERROR span and a 502', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'application/json' })
    // Write a partial 200 and drop the socket in the write callback, so the
    // client sees a truncated body rather than a refusal or a clean end.
    response.write('{"id":"cut","choices":[{"message":', () => { response.socket?.destroy() })
  }, async (context) => {
    const rows = (): Array<{ cost_usd: number; cost_known: number; meta: string }> =>
      context.store.all<{ cost_usd: number; cost_known: number; meta: string }>('SELECT cost_usd, cost_known, meta FROM quota_ledger ORDER BY at ASC, rowid ASC')
    assert.equal(rows().length, 0, 'no row before the call')

    const response = await chat(context, [{ role: 'user', content: 'hi' }])

    assert.equal(response.statusCode, 502, 'a cut answer is a provider failure, not a 500 from the generic handler')
    const body = JSON.parse(response.body) as { error: { type: string; message: string } }
    assert.equal(body.error.type, 'provider_error')
    assert.doesNotMatch(response.body, /ECONNRESET|aborted/, 'the socket code and message stay out of the answer')

    const ledger = rows()
    assert.equal(ledger.length, 1, 'the attempt is one row, not a gap in spend')
    assert.equal(Number(ledger[0]!.cost_known), 0, 'a truncated answer cannot be priced as a normal call')
    assert.match(ledger[0]!.meta, /body_truncated/, 'the row names why the cost is unknown')

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined, `a cut answer is still a span, saw ${context.spans.map((span) => span.name).join(', ')}`)
    assert.equal(model.status.code, 2, 'ERROR: the attempt happened, and an open span would never be exported')
    assert.equal(attributes(model)['fledge.cost.known'], false)
  })
})

test('a throwing upstream ends the span ERROR and keeps the existing HTTP failure', async () => {
  await withGateway(async (request) => {
    request.socket.destroy()
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 502)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined)
    assert.equal(model.status.code, 2, 'an unreachable upstream is an ERROR span')
  })
})

test('negative and fractional usage counts are omitted while a known cost stays known', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'bad-usage', choices: [], usage: { prompt_tokens: -3, completion_tokens: 1.5 } }, { 'x-litellm-response-cost': '0.0002' })
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 200)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined)
    const attrs = attributes(model)
    assert.equal(attrs['fledge.cost.known'], true)
    assert.equal(Object.hasOwn(attrs, 'gen_ai.usage.input_tokens'), false, 'a negative count is not a token count')
    assert.equal(Object.hasOwn(attrs, 'gen_ai.usage.output_tokens'), false, 'a fractional count is not a token count')
  })
})

test('a JSON overflow usage count is omitted instead of exporting a null double', async () => {
  await withGateway(async (request, response) => {
    await readBody(request)
    const text = '{"id":"x","choices":[],"usage":{"prompt_tokens":1e400,"completion_tokens":2}}'
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-litellm-response-cost': '0.0002' })
    response.end(text)
  }, async (context) => {
    const response = await chat(context, [{ role: 'user', content: 'hi' }])
    assert.equal(response.statusCode, 200)

    const model = context.spans.find((span) => span.name.startsWith('chat '))
    assert.ok(model !== undefined)
    const attrs = attributes(model)
    assert.equal(attrs['gen_ai.usage.output_tokens'], 2, 'the valid sibling count is still recorded')
    assert.equal(Object.hasOwn(attrs, 'gen_ai.usage.input_tokens'), false, 'the overflow count is omitted')
    const nullDoubles = model.attributes.filter((entry) => entry.key.startsWith('gen_ai.usage.') && entry.value.doubleValue === null)
    assert.deepEqual(nullDoubles, [], 'no gen_ai.usage attribute serialises as a null double')
  })
})

// #2064: every malformed number is the same class, and the two counts are
// independent. A valid sibling must survive while only the bad key is omitted.
test('tokenAttributes keeps only non-negative safe integers and missing counts stay absent', () => {
  const invalid: Array<[string, number]> = [
    ['negative', -3],
    ['fractional', 1.5],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['NaN', Number.NaN],
    ['above MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
  ]
  for (const [label, bad] of invalid) {
    assert.deepEqual(
      tokenAttributes({ prompt_tokens: bad, completion_tokens: 3 }),
      { 'gen_ai.usage.output_tokens': 3 },
      `${label} prompt is omitted while the valid completion stays`,
    )
    assert.deepEqual(
      tokenAttributes({ prompt_tokens: 7, completion_tokens: bad }),
      { 'gen_ai.usage.input_tokens': 7 },
      `${label} completion is omitted while the valid prompt stays`,
    )
  }
  assert.deepEqual(tokenAttributes({ prompt_tokens: 7, completion_tokens: 3 }), {
    'gen_ai.usage.input_tokens': 7,
    'gen_ai.usage.output_tokens': 3,
  })
  assert.deepEqual(tokenAttributes({ completion_tokens: 3 }), { 'gen_ai.usage.output_tokens': 3 }, 'a missing prompt stays absent')
  assert.deepEqual(tokenAttributes({ prompt_tokens: 7 }), { 'gen_ai.usage.input_tokens': 7 }, 'a missing completion stays absent')
  assert.deepEqual(tokenAttributes({ prompt_tokens: '7', completion_tokens: 3 }), { 'gen_ai.usage.output_tokens': 3 }, 'a non-number is omitted')
  assert.deepEqual(tokenAttributes(null), {})
})
