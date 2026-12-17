import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { setModelAddressResolverForTest } from '../src/gateway/modelUrl.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { flashOf, formBody, json, makeUser, sessionFor, startFakeServer, testConfig, MemoryMailer } from './helpers.js'

const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }]
const LOOPBACK_ADDRESS = [{ address: '127.0.0.1', family: 4 }]

test('discover refuses a stored provider whose name now resolves to loopback', async (t) => {
  t.after(() => setModelAddressResolverForTest(null))
  let hits = 0
  const server = await startFakeServer(async (_request, response) => {
    hits += 1
    json(response, 200, { data: [{ id: 'leaked-model' }] })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-discover-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const port = new URL(server.url).port
    setModelAddressResolverForTest(async () => PUBLIC_ADDRESS)
    const added = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Rebind', baseUrl: `https://rebind.example:${port}/v1`, apiKey: 'secret' }) })
    assert.equal(added.statusCode, 302)
    const provider = store.listModelProviders(user.id)[0]!
    assert.equal(provider.allow_private, 0)

    setModelAddressResolverForTest(async () => LOOPBACK_ADDRESS)
    const discovered = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/discover`, headers, payload: formBody({ csrf }) })
    assert.equal(discovered.statusCode, 302)
    const error = String(flashOf(discovered)?.error?.text ?? '')
    assert.match(error, /目标地址被拒绝|destination refused/, 'the banner must say the destination was refused')
    assert.match(error, /内网/, 'the guard reason must reach the banner')
    assert.doesNotMatch(error, /fetch failed/, 'a guard refusal is not a generic network failure')
    assert.equal(hits, 0, 'the refused discover request must not reach the destination')
    assert.doesNotMatch(String(discovered.headers.location), /discovered=/)
  } finally {
    await built.close()
    await server.close()
  }
})

test('single model add refuses a rebound provider destination before any request', async (t) => {
  t.after(() => setModelAddressResolverForTest(null))
  let hits = 0
  const server = await startFakeServer(async (_request, response) => {
    hits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-add-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const port = new URL(server.url).port
    setModelAddressResolverForTest(async () => PUBLIC_ADDRESS)
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Rebind', baseUrl: `https://rebind.example:${port}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!

    setModelAddressResolverForTest(async () => LOOPBACK_ADDRESS)
    const added = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'm-1', label: 'M1' }) })
    assert.equal(added.statusCode, 302)
    const error = String(flashOf(added)?.error?.text ?? '')
    assert.match(error, /目标地址被拒绝|destination refused/)
    assert.match(error, /内网/)
    assert.equal(hits, 0, 'the refused connection test must not reach the destination')
    assert.equal(store.listProviderModels(provider.id).length, 0)
  } finally {
    await built.close()
    await server.close()
  }
})

test('bulk model add refuses a rebound provider destination before any request', async (t) => {
  t.after(() => setModelAddressResolverForTest(null))
  let hits = 0
  const server = await startFakeServer(async (_request, response) => {
    hits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-bulk-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    // The stored row models a provider saved while the name was public and now
    // resolving to loopback: the use-time guard must refuse it with no request.
    const provider = store.createModelProvider({ id: 'prv_guard_bulk', userId: user.id, label: 'Rebind', baseUrl: `${server.url}/v1`, keyEnc: encryptSecret('secret', config.tokenEncryptionKey), allowPrivate: false })
    const bulk = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: new URLSearchParams([['csrf', csrf], ['models', 'm-1']]).toString() })
    assert.equal(bulk.statusCode, 302)
    const error = String(flashOf(bulk)?.error?.text ?? '')
    assert.match(error, /失败：m-1/, 'the failed model must be listed')
    assert.equal(hits, 0, 'the refused bulk test must not reach the destination')
    assert.equal(store.listProviderModels(provider.id).length, 0)
  } finally {
    await built.close()
    await server.close()
  }
})

test('provider update refuses when the use-time resolution differs from the save-time resolution', async (t) => {
  t.after(() => setModelAddressResolverForTest(null))
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-update-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    setModelAddressResolverForTest(async () => PUBLIC_ADDRESS)
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Existing', baseUrl: 'https://existing.example/v1', apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    store.createProviderModel({ id: 'pvm_guard_update', providerId: provider.id, model: 'm-1', label: 'M1' })

    // The save-time guard sees the new host as public; the use-time check sees
    // the same host resolving to loopback. The connection test must refuse it.
    let resolutions = 0
    setModelAddressResolverForTest(async () => {
      resolutions += 1
      return resolutions === 1 ? PUBLIC_ADDRESS : LOOPBACK_ADDRESS
    })
    const update = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Renamed', baseUrl: 'https://new.example/v1' }) })
    assert.equal(update.statusCode, 302)
    const error = String(flashOf(update)?.error?.text ?? '')
    assert.match(error, /目标地址被拒绝|destination refused/, 'the use-time guard refusal must be the banner reason')
    assert.match(error, /内网/)
    assert.equal(resolutions, 2, 'the update must re-check the new destination at use time')
    const unchanged = store.modelProviderById(provider.id, user.id)!
    assert.equal(unchanged.label, 'Existing')
    assert.equal(unchanged.base_url, 'https://existing.example/v1')
  } finally {
    await built.close()
  }
})

test('discover refuses a redirect without following it or sending the provider key', async () => {
  let secondHits = 0
  const secondHeaders: string[] = []
  const second = await startFakeServer(async (request, response) => {
    secondHits += 1
    if (request.headers.authorization !== undefined) secondHeaders.push(String(request.headers.authorization))
    json(response, 200, { data: [{ id: 'redirected-model' }] })
  })
  const redirect = await startFakeServer(async (_request, response) => {
    response.writeHead(302, { location: `${second.url}/redirected` })
    response.end()
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-redirect-discover', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Redirect', baseUrl: `${redirect.url}/v1`, apiKey: 'secret-key' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const discovered = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/discover`, headers, payload: formBody({ csrf }) })
    assert.equal(discovered.statusCode, 302)
    const error = String(flashOf(discovered)?.error?.text ?? '')
    assert.match(error, /重定向|redirect/, 'a 3xx must be refused as a redirect')
    assert.equal(secondHits, 0, 'the redirect target must receive no discover request')
    assert.deepEqual(secondHeaders, [], 'the provider key must never reach the redirect target')
    assert.doesNotMatch(String(discovered.headers.location), /discovered=/)
    assert.equal(store.listProviderModels(provider.id).length, 0)
  } finally {
    await built.close()
    await redirect.close()
    await second.close()
  }
})

test('single model add refuses a redirect without following it or sending the provider key', async () => {
  let secondHits = 0
  const secondHeaders: string[] = []
  const second = await startFakeServer(async (request, response) => {
    secondHits += 1
    if (request.headers.authorization !== undefined) secondHeaders.push(String(request.headers.authorization))
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const redirect = await startFakeServer(async (_request, response) => {
    response.writeHead(302, { location: `${second.url}/redirected` })
    response.end()
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'guard-redirect-add', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Redirect', baseUrl: `${redirect.url}/v1`, apiKey: 'secret-key' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const added = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'm-1', label: 'M1' }) })
    assert.equal(added.statusCode, 302)
    const error = String(flashOf(added)?.error?.text ?? '')
    assert.match(error, /重定向|redirect/, 'a 3xx must be refused as a redirect')
    assert.equal(secondHits, 0, 'the redirect target must receive no connection test')
    assert.deepEqual(secondHeaders, [], 'the provider key must never reach the redirect target')
    assert.equal(store.listProviderModels(provider.id).length, 0, 'a redirected connection test must not save the model')
  } finally {
    await built.close()
    await redirect.close()
    await second.close()
  }
})

test('the guard resolves once and pins the approved addresses into the connection', async (t) => {
  t.after(() => setModelAddressResolverForTest(null))
  const { guardedModelRequest } = await import('../src/lib/modelProviderGuard.js')
  let resolutions = 0
  setModelAddressResolverForTest(async () => {
    resolutions += 1
    return resolutions === 1 ? PUBLIC_ADDRESS : LOOPBACK_ADDRESS
  })
  let seenUrl = ''
  let seenHost = ''
  let pinned: ((hostname: string, options: Record<string, unknown>, callback: (error: Error | null, address: string, family: number) => void) => void) | null = null
  const response = await guardedModelRequest('https://pinned.example/v1', false, '/models', {
    method: 'GET',
    headers: { authorization: 'Bearer secret' },
    transport: async (request) => {
      seenUrl = request.url.toString()
      seenHost = request.url.hostname
      pinned = request.lookup as unknown as typeof pinned
      return { status: 200, headers: {}, body: '{"data":[]}' }
    },
  })
  assert.equal(response.status, 200)
  assert.equal(resolutions, 1, 'the destination must be resolved exactly once')
  assert.equal(seenUrl, 'https://pinned.example/v1/models')
  assert.equal(seenHost, 'pinned.example', 'the hostname stays for Host/SNI')
  assert.ok(pinned !== null)
  const address = await new Promise<string>((resolve, reject) => {
    pinned!('pinned.example', {}, (error, resolved) => {
      if (error !== null) reject(error)
      else resolve(resolved)
    })
  })
  assert.equal(address, '93.184.216.34', 'the connection lookup must return only the guard-approved address')
  assert.equal(resolutions, 1, 'lookup must not trigger a second DNS resolution')
})
