import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { encryptSecret, randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { json, makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// One case per card in the gateway bundle (#1874, #1875, #1876, #1895, #1896).
// The cases are kept isolated: each one creates the smallest fixture for its
// defect and reads the real handler against a fake upstream.

test('#1874 a base URL carrying a query string still reaches /chat/completions', async () => {
  const seen: string[] = []
  const upstream = await startFakeServer(async (request, response) => {
    seen.push(request.url ?? '')
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'query-base-user', status: 'approved' })
    store.setUserAllowPrivateModels(user.id, true)
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_query_base', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    const payload = { messages: [{ role: 'user', content: 'hi' }] }
    const encrypted = encryptSecret('own-key', config.tokenEncryptionKey)

    store.setUserOwnModel(user.id, `${upstream.url}/v1`, encrypted, 'own-model')
    const plain = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload })
    assert.equal(plain.statusCode, 200)
    assert.equal(seen[0], '/v1/chat/completions')

    store.setUserOwnModel(user.id, `${upstream.url}/v1?api-version=2024-01-01`, encrypted, 'own-model')
    const query = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload })
    assert.equal(query.statusCode, 200)
    assert.equal(seen[1], '/v1/chat/completions?api-version=2024-01-01')

    store.setUserOwnModel(user.id, `${upstream.url}/v1/?api-version=2024-01-01`, encrypted, 'own-model')
    const trailing = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload })
    assert.equal(trailing.statusCode, 200)
    assert.equal(seen[2], '/v1/chat/completions?api-version=2024-01-01')
  } finally {
    await built.close()
    await upstream.close()
  }
})

test('#1875 a declared over-limit provider response is refused before it is read', async () => {
  const total = 40 * 1024 * 1024
  const big = Buffer.alloc(1024 * 1024, 0x61)
  let closed = false
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(total) })
    response.on('error', () => { closed = true })
    response.on('close', () => { closed = true })
    let sent = 0
    while (sent < total && !closed && !response.destroyed) {
      const chunk = sent + big.length > total ? big.subarray(0, total - sent) : big
      sent += chunk.length
      if (!response.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = (): void => { response.off('drain', done); response.off('close', done); resolve() }
          response.once('drain', done)
          response.once('close', done)
        })
      }
    }
    if (!closed && !response.destroyed && !response.writableEnded) response.end()
  })
  const config = testConfig({ llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'oversize-response-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_oversize_response', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 502)
    assert.equal((response.json() as { error: { type: string } }).error.type, 'provider_response_too_large')
    assert.equal(store.userById(user.id)?.quota_used_usd ?? 0, 0, 'a refused response is never billed as a success')
    const ledger = store.all<{ cost_known: number; meta: string }>('SELECT cost_known, meta FROM quota_ledger ORDER BY rowid ASC')
    assert.equal(ledger.length, 1, 'the attempt is still one row')
    assert.equal(Number(ledger[0]!.cost_known), 0)
    assert.match(ledger[0]!.meta, /provider_response_too_large/)
  } finally {
    await built.close()
    await provider.close()
  }
})

test('#1875 a chunked provider response past the ceiling is cut at the limit', async () => {
  const total = 21 * 1024 * 1024
  const big = Buffer.alloc(1024 * 1024, 0x62)
  let closed = false
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.on('error', () => { closed = true })
    response.on('close', () => { closed = true })
    let sent = 0
    while (sent < total && !closed && !response.destroyed) {
      const chunk = sent + big.length > total ? big.subarray(0, total - sent) : big
      sent += chunk.length
      if (!response.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = (): void => { response.off('drain', done); response.off('close', done); resolve() }
          response.once('drain', done)
          response.once('close', done)
        })
      }
    }
    if (!closed && !response.destroyed && !response.writableEnded) response.end()
  })
  const config = testConfig({ llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'chunked-oversize-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_chunked_oversize', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 502)
    assert.equal((response.json() as { error: { type: string } }).error.type, 'provider_response_too_large')
  } finally {
    await built.close()
    await provider.close()
  }
})

test('#1875 a response under the ceiling is forwarded unchanged', async () => {
  const body = JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'ok' } }], pad: 'x'.repeat(1024 * 1024) })
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
    response.end(body)
  })
  const config = testConfig({ llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'one-mib-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_one_mib', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'platform-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 200)
    assert.equal(response.body, body)
  } finally {
    await built.close()
    await provider.close()
  }
})

test('#1876 a paused client stops the provider stream and resumes when the client reads', async () => {
  const chunkSize = 256 * 1024
  const totalChunks = 128
  const chunk = Buffer.alloc(chunkSize, 0x61)
  chunk[chunkSize - 1] = 0x0a
  let pushed = 0
  let finished = false
  let upstreamClosed = false
  let blockedSince: number | null = null
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.on('error', () => { upstreamClosed = true })
    response.on('close', () => { upstreamClosed = true })
    let sent = 0
    const pump = (): void => {
      blockedSince = null
      while (sent < totalChunks && !upstreamClosed && !response.destroyed) {
        sent += 1
        pushed = sent
        if (!response.write(chunk)) {
          blockedSince = Date.now()
          response.once('drain', pump)
          return
        }
      }
      if (!upstreamClosed && !response.destroyed) {
        finished = true
        response.end()
      }
    }
    pump()
  }, { abortOnClose: true })
  const config = testConfig({ llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  let client: http.ClientRequest | null = null
  const holder: { reply: http.IncomingMessage | null } = { reply: null }
  try {
    const user = makeUser(store, { login: 'slow-client-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_slow_client', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    await built.app.listen({ port: 0, host: '127.0.0.1' })
    const address = built.app.server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
    })
    client = request
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once('response', (incoming) => {
        holder.reply = incoming
        incoming.pause()
        resolve(incoming)
      })
      request.once('error', reject)
      request.end(JSON.stringify({ model: 'ignored', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
    })
    assert.equal(response.statusCode, 200)
    // The provider respects drain itself. Without backpressure it finishes the
    // whole 32 MiB; with backpressure its write stalls and stays stalled.
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !finished) {
      if (blockedSince !== null && Date.now() - blockedSince > 400) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(finished, false, `the provider pushed all ${totalChunks} chunks (${totalChunks * chunkSize} bytes) into a client that read nothing`)
    assert.ok(pushed > 0, 'the stream started')
    assert.ok(pushed < totalChunks, 'backpressure must stop the provider before the whole answer')

    let bytes = 0
    response.on('data', (piece: Buffer) => { bytes += piece.length })
    const ended = new Promise<void>((resolve) => response.once('end', resolve))
    response.resume()
    await ended
    assert.equal(finished, true, 'after the client reads again, the provider finishes the stream')
    assert.equal(bytes, totalChunks * chunkSize, 'every byte still reaches the client in order')
    assert.equal(upstreamClosed, true)
  } finally {
    holder.reply?.destroy()
    client?.destroy()
    await provider.close()
    await built.close()
  }
})

test('#1876 a client that disconnects releases the paused upstream', async () => {
  const chunkSize = 256 * 1024
  const chunk = Buffer.alloc(chunkSize, 0x64)
  chunk[chunkSize - 1] = 0x0a
  let pushed = 0
  let upstreamClosed = false
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.on('error', () => { upstreamClosed = true })
    response.on('close', () => { upstreamClosed = true })
    const pump = (): void => {
      while (!upstreamClosed && !response.destroyed) {
        pushed += 1
        if (!response.write(chunk)) {
          response.once('drain', pump)
          return
        }
      }
    }
    pump()
  }, { abortOnClose: true })
  const config = testConfig({ llm: { baseUrl: `${provider.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  let client: http.ClientRequest | null = null
  const holder: { reply: http.IncomingMessage | null } = { reply: null }
  try {
    const user = makeUser(store, { login: 'disconnect-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_disconnect_user', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    await built.app.listen({ port: 0, host: '127.0.0.1' })
    const address = built.app.server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
    })
    client = request
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once('response', (incoming) => {
        holder.reply = incoming
        incoming.pause()
        resolve(incoming)
      })
      request.once('error', reject)
      request.end(JSON.stringify({ model: 'ignored', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
    })
    assert.equal(response.statusCode, 200)
    // Let the first chunks fill the reply buffer and pause the upstream.
    const start = Date.now()
    while (Date.now() - start < 400 && pushed === 0) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(pushed > 0, 'the provider sent at least one chunk')
    assert.equal(upstreamClosed, false)
    response.destroy()
    client.destroy()
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && !upstreamClosed) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(upstreamClosed, true, 'closing the client releases the paused upstream response')
  } finally {
    holder.reply?.destroy()
    client?.destroy()
    await provider.close()
    await built.close()
  }
})

test('#1895 model discovery hides the unconfigured platform model and mirrors the legacy-own check', async () => {
  const ownHits: Array<Record<string, unknown>> = []
  const own = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    ownHits.push(body)
    json(response, 200, { id: 'own', choices: [{ message: { role: 'assistant', content: 'own' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  config.llm.key = ''
  config.llm.model = 'your-model'
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-unconfigured-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_unconfigured', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const empty = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.json(), { object: 'list', data: [] }, 'an unset platform key means no callable model, so the list is empty')
    assert.doesNotMatch(empty.body, /your-model/)

    const post = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(post.statusCode, 503)
    assert.equal((post.json() as { error: { type: string } }).error.type, 'platform_model_unavailable')
    assert.equal(store.all('SELECT id FROM quota_ledger').length, 0, 'discovery and the 503 spend nothing')

    const anonymous = await built.app.inject({ method: 'GET', url: '/v1/models' })
    assert.equal(anonymous.statusCode, 401)

    // A model column without the matching base URL and key is not a configured
    // legacy own model: POST would go to the platform model (and 503), so GET
    // must not advertise the ghost model either.
    store.setUserOwnModel(user.id, null, null, 'ghost-model')
    const ghost = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(ghost.statusCode, 200)
    assert.deepEqual(ghost.json(), { object: 'list', data: [] }, 'the fallback mirrors targetFor\'s full legacy-own condition')

    store.setUserAllowPrivateModels(user.id, true)
    store.setUserOwnModel(user.id, `${own.url}/v1`, encryptSecret('own-key', config.tokenEncryptionKey), 'own-model')
    const legacy = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(legacy.statusCode, 200)
    assert.deepEqual((legacy.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['own-model'], 'a configured legacy own model stays callable without the platform key')
    const ownPost = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(ownPost.statusCode, 200)
    assert.equal(ownHits.length, 1)
    assert.equal(ownHits[0]?.model, 'own-model')
    assert.equal(store.userById(user.id)?.quota_used_usd ?? 0, 0)
  } finally {
    await built.close()
    await own.close()
  }
})

test('#1895 a configured platform key keeps the platform model listed', async () => {
  const config = testConfig()
  config.llm.key = 'platform-key'
  config.llm.model = 'platform-model'
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-configured-user', status: 'approved' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_configured', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${raw}` } })
    assert.equal(models.statusCode, 200)
    assert.deepEqual((models.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['platform-model'])
  } finally {
    await built.close()
  }
})

test('#1896 a token without a repository routes body.model to the user provider model', async () => {
  const providerHits: Array<Record<string, unknown>> = []
  const provider = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    providerHits.push(body)
    json(response, 200, { id: 'p', choices: [{ message: { role: 'assistant', content: 'provider' } }], usage: { total_tokens: 10 } })
  })
  const platformHits: Array<Record<string, unknown>> = []
  const platform = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    platformHits.push(body)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'platform' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'user-provider-pat', status: 'approved', quota: 10 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_user_provider', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const providerRow = store.createModelProvider({
      id: 'prv_user_provider',
      userId: user.id,
      label: 'My Provider',
      baseUrl: `${provider.url}/v1`,
      keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey),
      allowPrivate: true,
    })
    store.createProviderModel({ id: 'pvm_user_provider', providerId: providerRow.id, model: 'prov-model', label: 'Provider Model' })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(models.statusCode, 200)
    assert.deepEqual((models.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['pvm_user_provider'])

    const routed = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_user_provider', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(routed.statusCode, 200)
    assert.equal(providerHits.length, 1, 'the user provider receives the call')
    assert.equal(providerHits[0]?.model, 'prov-model')
    assert.equal(platformHits.length, 0, 'the platform server is not called for a matched user provider model')
    assert.equal(store.userById(user.id)?.quota_used_usd ?? 0, 0, 'a user provider call is not platform-funded')

    // A miss keeps the old fallback: platform model when the key is configured.
    const unknown = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_nope', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(unknown.statusCode, 200)
    assert.equal(platformHits.length, 1)
    assert.equal(platformHits[0]?.model, 'platform-model')
    const unset = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(unset.statusCode, 200)
    assert.equal(platformHits.length, 2)

    // Disabled provider: GET drops the alias, POST refuses with the existing
    // FLEDGE_PROVIDER_DISABLED answer and never reaches the platform model.
    store.updateModelProvider(providerRow.id, user.id, { allowed: 0 })
    const disabledModels = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(disabledModels.statusCode, 200)
    assert.deepEqual((disabledModels.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['platform-model'], 'a disabled provider model is not advertised')
    const refused = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_user_provider', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(refused.statusCode, 403)
    assert.equal((refused.json() as { error: { code: string } }).error.code, 'FLEDGE_PROVIDER_DISABLED')
    assert.equal(providerHits.length, 1, 'the disabled provider is not called')
    assert.equal(platformHits.length, 2, 'a disabled provider never falls back to the platform model')

    // The use-time URL guard still applies to a user provider model.
    store.updateModelProvider(providerRow.id, user.id, { allowed: 1, allow_private: 0 })
    const refusedDestination = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_user_provider', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(refusedDestination.statusCode, 502)
    assert.equal((refusedDestination.json() as { error: { code: string } }).error.code, 'FLEDGE_MODEL_DESTINATION_REFUSED')
    assert.equal(platformHits.length, 2, 'a refused destination never falls back to the platform model')
  } finally {
    await built.close()
    await provider.close()
    await platform.close()
  }
})
