import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { flushOtel } from '../src/lib/otel.js'
import { encryptSecret, randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

interface OtlpSpan {
  name: string
  attributes: Array<{ key: string; value: Record<string, unknown> }>
  status: { code: number; message?: string }
}

function truncatedRefusal(response: import('node:http').ServerResponse, text: string, status = 500): void {
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text) + 100) })
  // Deliver part of the refusal, then drop the socket in the write callback so the
  // gateway's body reader sees an error after the status line, not a clean end.
  response.write(text, () => { response.socket?.destroy() })
}

async function truncatedRefusalFallsBack(status: number): Promise<void> {
  const hits: Array<Record<string, unknown>> = []
  const provider = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    hits.push(body)
    if (hits.length === 1) {
      truncatedRefusal(response, '{"error":{"message":"first provider failed"', status)
      return
    }
    json(response, 200, { id: 'b', choices: [{ message: { role: 'assistant', content: 'second provider' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'refusal-fallback-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refusal_fallback', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_refusal_fallback', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const providerRow = store.createModelProvider({ id: 'prv_refusal_fallback', userId: user.id, label: 'Provider', baseUrl: `${provider.url}/v1`, keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const first = store.createProviderModel({ id: 'pvm_refusal_a', providerId: providerRow.id, model: 'model-a', label: 'A' })
    const second = store.createProviderModel({ id: 'pvm_refusal_b', providerId: providerRow.id, model: 'model-b', label: 'B' })
    store.setRepoModelSelection(repo.id, [first.id, second.id], first.id)

    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'pvm_refusal_a', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 200)
    assert.equal(hits.length, 2, 'the first refusal was followed by the fallback attempt')
    assert.equal(hits[1]?.model, 'model-b')
    const body = JSON.parse(response.body) as { choices: Array<{ message: { content: string } }> }
    assert.equal(body.choices[0]?.message.content, 'second provider')
  } finally {
    await built.close()
    await provider.close()
  }
}

test('a truncated 500 refusal body falls back to the next repository provider model', async () => {
  await truncatedRefusalFallsBack(500)
})

test('a truncated 429 refusal body falls back to the next repository provider model', async () => {
  await truncatedRefusalFallsBack(429)
})

test('a single truncated refusal records one attempt, keeps the upstream 500 and ends an ERROR span', async () => {
  const spans: OtlpSpan[] = []
  const collector = await startFakeServer(async (request, response) => {
    const payload = JSON.parse((await readBody(request)).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }
    for (const resource of payload.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
    response.writeHead(200).end()
  })
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    truncatedRefusal(response, '{"error":{"message":"provider failed"')
  })
  const config = testConfig({
    llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    otel: { endpoint: collector.url, serviceName: 'fledge', sampler: 'parentbased_traceidratio', samplerArg: 1, traceUiBaseUrl: '' },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'refusal-single-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refusal_single', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_refusal_single', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_refusal_single', userId: user.id, kind: 'job', name: 'job:job_refusal_single', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })

    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    await flushOtel()

    assert.equal(response.statusCode, 500)
    assert.doesNotMatch(response.body, /ECONNRESET|aborted/, 'the socket error does not leak into the refusal')
    assert.ok(response.headers['x-fledge-quota-remaining-cny'] !== undefined, 'the refusal keeps the quota headers')
    const modelRun = JSON.parse(store.getJob('job_refusal_single')?.model_json ?? 'null') as { attempts?: Array<{ status: number }> } | null
    assert.equal(modelRun?.attempts?.length, 1)
    assert.equal(modelRun?.attempts?.[0]?.status, 500)
    const span = spans.find((candidate) => candidate.name.startsWith('chat '))
    assert.ok(span !== undefined, `the attempt still exports a chat span, saw ${spans.map((candidate) => candidate.name).join(', ')}`)
    assert.equal(span.status.code, 2, 'the failed attempt ends ERROR rather than staying open')
    assert.match(span.status.message ?? '', /upstream 500/)
  } finally {
    await built.close()
    await provider.close()
    await collector.close()
  }
})

test('a refusal body past the 1 MiB cap is cut and still answers with the upstream 500', async () => {
  let hits = 0
  const provider = await startFakeServer(async (request, response) => {
    hits += 1
    await readBody(request)
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(`{"error":{"message":"${'x'.repeat(1_100_000)}`)
  })
  const config = testConfig({
    llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'refusal-cap-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_refusal_cap', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 500)
    assert.equal(hits, 1, 'the capped refusal is still one attempt')
    assert.doesNotMatch(response.body, /ECONNRESET|aborted/, 'the cap does not leak a socket error')
    assert.ok(Buffer.byteLength(response.body) <= 1_048_576, 'the answer is cut at the cap')
  } finally {
    await built.close()
    await provider.close()
  }
})
