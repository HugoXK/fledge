import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { encryptSecret, randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { quotaView } from '../src/gateway/quota.js'
import { json, makeUser, readBody, startFakeServer, testConfig, MemoryMailer } from './helpers.js'

test('platform quota is metered, enforced and bypassed by a user model', async () => {
  const platformHits: unknown[] = []
  const platform = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    platformHits.push(body)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const ownHits: unknown[] = []
  const own = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    ownHits.push(body)
    json(response, 200, { id: 'y', choices: [{ message: { role: 'assistant', content: 'own' } }], usage: { total_tokens: 10 } })
  })

  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 0.001, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'quota-user', status: 'approved', quota: 0.001 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_gateway', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const first = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(first.statusCode, 200)
    assert.equal(first.headers['x-fledge-quota-remaining-cny'], '0.0010')
    assert.equal(platformHits.length, 1)
    assert.equal((store.userById(user.id)?.quota_used_usd ?? 0) > 0.0001, true)

    const second = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'again' }] } })
    assert.equal(second.statusCode, 402)
    const error = second.json() as { error: { type: string; code: string } }
    assert.equal(error.error.type, 'quota_exhausted')
    assert.equal(error.error.code, 'FLEDGE_QUOTA_EXHAUSTED')

    const encrypted = encryptSecret('own-key', config.tokenEncryptionKey)
    // #1319: a loopback own-model is the private-host opt-in, exactly as the
    // save-time guard requires; the gateway re-checks the same decision at use.
    store.setUserAllowPrivateModels(user.id, true)
    store.setUserOwnModel(user.id, `${own.url}/v1`, encrypted, 'own-model')
    const third = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'ignored', messages: [{ role: 'user', content: 'own' }] } })
    assert.equal(third.statusCode, 200)
    assert.equal(ownHits.length, 1)
    assert.equal((ownHits[0] as { model: string }).model, 'own-model')

    const bad = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer flg_bad', 'content-type': 'application/json' }, payload: {} })
    assert.equal(bad.statusCode, 401)
  } finally {
    await built.close()
    await platform.close()
    await own.close()
  }
})

test('streaming usage with nested details is metered', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"id":"x","choices":[{"delta":{"content":"ok"}}]}\n\n')
    response.write('data: {"id":"x","choices":[],"usage":{"total_tokens":37,"completion_tokens":5,"prompt_tokens":32,"completion_tokens_details":{"reasoning_tokens":5},"prompt_tokens_details":{"cached_tokens":0}}}\n\n')
    response.end('data: [DONE]\n\n')
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 1, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'stream-user', status: 'approved', quota: 1 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_stream', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }], stream: true },
    })
    assert.equal(response.statusCode, 200)
    assert.equal((store.userById(user.id)?.quota_used_usd ?? 0) > 0, true)
    assert.equal(quotaView(store.userById(user.id)!, config).usedCny > 0, true)
  } finally {
    await built.close()
    await platform.close()
  }
})

test('unlimited quota is never exhausted but still records usage', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 },
    quota: { initialCny: 0, usdCny: 7.2, comfortCny: 50 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'unlimited-user', status: 'approved', quota: 0 })
    store.setUserQuotaUnlimited(user.id, true)
    const unlimited = store.userById(user.id)!
    assert.equal(quotaView(unlimited, config).unlimited, true)
    assert.equal(quotaView(unlimited, config).exhausted, false)

    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_unlimited', userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(response.statusCode, 200)
    assert.equal((store.userById(user.id)?.quota_used_usd ?? 0) > 0, true)
  } finally {
    await built.close()
    await platform.close()
  }
})

test('a job-scoped token records usage and cost on the job', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const config = testConfig({ llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 }, quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'job-cost-user', status: 'approved', quota: 10 })
    const repo = store.createRepo({ id: 'repo_cost', userId: user.id, owner: 'o', name: 'c', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_cost', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_job_cost', userId: user.id, kind: 'job', name: 'job:job_cost', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
    const response = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(response.statusCode, 200)
    assert.equal((store.getJob('job_cost')?.cost_usd ?? 0) > 0, true)
    assert.equal(store.usageForJob('job_cost') > 0, true)
  } finally {
    await built.close()
    await platform.close()
  }
})

test('gateway tokens are scoped to their user', async () => {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1000 } }, { 'x-litellm-response-cost': '0.0002' })
  })
  const config = testConfig({ llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'platform-model', pricePerTokenUsd: 0.0000002 }, quota: { initialCny: 10, usdCny: 7.2, comfortCny: 50 } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const alice = makeUser(store, { login: 'alice-token', status: 'approved', quota: 10 })
    const bob = makeUser(store, { login: 'bob-token', status: 'approved', quota: 10 })
    const aliceRaw = `flg_${randomToken(32)}`
    const bobRaw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_alice', userId: alice.id, kind: 'pat', name: 'alice', tokenHash: sha256Hex(aliceRaw), prefix: aliceRaw.slice(0, 8), expiresAt: null })
    store.createApiToken({ id: 'tok_bob', userId: bob.id, kind: 'pat', name: 'bob', tokenHash: sha256Hex(bobRaw), prefix: bobRaw.slice(0, 8), expiresAt: null })
    const payload = { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] }
    const a = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${aliceRaw}`, 'content-type': 'application/json' }, payload })
    assert.equal(a.statusCode, 200)
    assert.equal((store.userById(alice.id)?.quota_used_usd ?? 0) > 0, true)
    assert.equal(store.userById(bob.id)?.quota_used_usd, 0)
    const b = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${bobRaw}`, 'content-type': 'application/json' }, payload })
    assert.equal(b.statusCode, 200)
    assert.equal((store.userById(bob.id)?.quota_used_usd ?? 0) > 0, true)
    assert.equal((store.userById(alice.id)?.quota_used_usd ?? 0) > 0, true)
  } finally {
    await built.close()
    await platform.close()
  }
})

test('repository model aliases route to the configured provider', async () => {
  const hits: Array<Record<string, unknown>> = []
  const provider = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    hits.push(body)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'repo-model-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_gateway_models', userId: user.id, owner: 'o', name: 'm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_repo_model', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    // #1319: the fake provider is loopback, so this fixture states the same
    // private-host opt-in the save path would have needed.
    const providerRow = store.createModelProvider({ id: 'prv_gateway', userId: user.id, label: 'Provider A', baseUrl: `${provider.url}/v1`, keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const model = store.createProviderModel({ id: 'pvm_gateway', providerId: providerRow.id, model: 'provider-model', label: 'Provider A Model' })
    store.setRepoModelSelection(repo.id, [model.id], model.id)
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    const response = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_gateway', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(response.statusCode, 200)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.model, 'provider-model')
    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${raw}` } })
    assert.equal((models.json() as { data: Array<{ id: string }> }).data[0]?.id, 'pvm_gateway')
  } finally {
    await built.close()
    await provider.close()
  }
})

// The gateway owns two limiters that are not in src/app.ts. They must key on the
// same normalized client identity, or one IPv6 client with a routed /64 mints a
// fresh bucket per address and the 240/min limit is worth nothing.
const GATEWAY_LIMIT = 240

test('the gateway throttle shares one bucket across an IPv6 /64 and refuses past the limit', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    for (let i = 0; i < GATEWAY_LIMIT; i += 1) {
      const response = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:1:2::1' })
      assert.notEqual(response.statusCode, 429, `request ${i + 1} of the window was throttled early`)
    }
    const same64 = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:1:2::beef' })
    assert.equal(same64.statusCode, 429, `a second address inside the same /64 answered ${same64.statusCode} instead of 429`)
    const other64 = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:1:3::1' })
    assert.notEqual(other64.statusCode, 429, 'a different /64 shares the exhausted bucket')
  } finally {
    await built.close()
  }
})

test('two different IPv6 /64s never share a gateway bucket', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    for (let i = 0; i < GATEWAY_LIMIT; i += 1) {
      const response = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:2:1::1' })
      assert.notEqual(response.statusCode, 429, `request ${i + 1} of the window was throttled early`)
    }
    const first = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:2:1::2' })
    assert.equal(first.statusCode, 429, 'the exhausted /64 is still refused')
    for (let i = 0; i < GATEWAY_LIMIT; i += 1) {
      const response = await built.app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '2001:db8:2:2::1' })
      assert.notEqual(response.statusCode, 429, `the neighbour /64 was throttled at request ${i + 1} by another /64's bucket`)
    }
  } finally {
    await built.close()
  }
})

// #1727: the discovery surface and the enforcement surface read the same rows
// and disagreed. `GET /v1/models` advertised every row of a repository
// selection while `POST` refused the ones the repository policy excluded, so a
// client that called what it was given was guaranteed a 403.
test('#1727 the model list hides what the repository policy refuses', async () => {
  const allowedHits: Array<Record<string, unknown>> = []
  const allowed = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
    allowedHits.push(body)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 10 } })
  })
  const outside = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'y', choices: [{ message: { role: 'assistant', content: 'outside' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-policy-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models_policy', userId: user.id, owner: 'o', name: 'p', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_policy', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const allowedProvider = store.createModelProvider({ id: 'prv_allowed', userId: user.id, label: 'Allowed', baseUrl: `${allowed.url}/v1`, keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const outsideProvider = store.createModelProvider({ id: 'prv_outside', userId: user.id, label: 'Outside', baseUrl: `${outside.url}/v1`, keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const allowedModel = store.createProviderModel({ id: 'pvm_allowed', providerId: allowedProvider.id, model: 'allowed-model', label: 'Allowed Model' })
    const outsideModel = store.createProviderModel({ id: 'pvm_outside', providerId: outsideProvider.id, model: 'outside-model', label: 'Outside Model' })
    store.setRepoModelSelection(repo.id, [allowedModel.id, outsideModel.id], allowedModel.id)
    store.setRepoProviderPolicy(repo.id, [allowedProvider.id], '')
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(models.statusCode, 200)
    assert.deepEqual((models.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['pvm_allowed'], 'the list must be the set POST would accept')

    const hidden = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_outside', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(hidden.statusCode, 403)
    assert.equal((hidden.json() as { error: { code: string } }).error.code, 'FLEDGE_PROVIDER_NOT_ALLOWED')
    assert.equal(allowedHits.length + 0, 0, 'the hidden model must not reach either provider')

    const listed = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_allowed', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(listed.statusCode, 200)
    assert.equal(allowedHits.length, 1, 'the listed model reaches its provider')
  } finally {
    await built.close()
    await allowed.close()
    await outside.close()
  }
})

test('#1727 a policy-set repository whose selection is all refused lists nothing', async () => {
  const provider = await startFakeServer(async (request, response) => {
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 10 } })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-empty-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models_empty', userId: user.id, owner: 'o', name: 'e', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_empty', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const providerRow = store.createModelProvider({ id: 'prv_selected', userId: user.id, label: 'Selected', baseUrl: `${provider.url}/v1`, keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const model = store.createProviderModel({ id: 'pvm_selected', providerId: providerRow.id, model: 'selected-model', label: 'Selected Model' })
    store.setRepoModelSelection(repo.id, [model.id], model.id)
    // The allowlist names a provider that is not in the selection, so every
    // selected model is refused and `POST` refuses too.
    store.setRepoProviderPolicy(repo.id, ['prv_other'], '')
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }

    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(models.statusCode, 200)
    assert.deepEqual(models.json(), { object: 'list', data: [] }, 'a policy-set repository must not fall back to the platform model')

    const named = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'pvm_selected', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(named.statusCode, 403)
    assert.equal((named.json() as { error: { code: string } }).error.code, 'FLEDGE_PROVIDER_NOT_ALLOWED')
    const unnamed = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(unnamed.statusCode, 403)
    assert.equal((unnamed.json() as { error: { code: string } }).error.code, 'FLEDGE_PROVIDER_POLICY_NO_MODEL')
  } finally {
    await built.close()
    await provider.close()
  }
})

test('#1944 a repository without a provider policy does not list disabled-provider models', async () => {
  const config = testConfig()
  config.llm.key = 'platform-key'
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-disabled-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models_disabled', userId: user.id, owner: 'o', name: 'd', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_disabled', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const disabledProvider = store.createModelProvider({ id: 'prv_models_disabled', userId: user.id, label: 'Disabled', baseUrl: 'https://disabled.example/v1', keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true, allowed: false })
    const enabledProvider = store.createModelProvider({ id: 'prv_models_enabled', userId: user.id, label: 'Enabled', baseUrl: 'https://enabled.example/v1', keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true })
    const disabledModel = store.createProviderModel({ id: 'pvm_models_disabled', providerId: disabledProvider.id, model: 'disabled-model', label: 'Disabled Model' })
    const enabledModel = store.createProviderModel({ id: 'pvm_models_enabled', providerId: enabledProvider.id, model: 'enabled-model', label: 'Enabled Model' })
    const headers = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }
    store.setRepoModelSelection(repo.id, [disabledModel.id], disabledModel.id)

    const disabledOnly = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.equal(disabledOnly.statusCode, 200)
    assert.deepEqual((disabledOnly.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), [], 'a selected but disabled provider model must not be advertised')

    const refused = await built.app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: disabledModel.id, messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(refused.statusCode, 403)
    assert.equal((refused.json() as { error: { code: string } }).error.code, 'FLEDGE_PROVIDER_DISABLED')

    store.setRepoModelSelection(repo.id, [disabledModel.id, enabledModel.id], enabledModel.id)
    const mixed = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.deepEqual((mixed.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), [enabledModel.id], 'only the enabled selection is advertised')

    // #1727: a policy-set repository with no selected models must not fall
    // through to the platform model that POST refuses with POLICY_NO_MODEL.
    store.setRepoProviderPolicy(repo.id, [enabledProvider.id], '')
    store.setRepoModelSelection(repo.id, [], null)
    const noSelection = await built.app.inject({ method: 'GET', url: '/v1/models', headers })
    assert.deepEqual((noSelection.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), [], 'a policy-set repository with no selection must not advertise the platform model')
  } finally {
    await built.close()
  }
})

test('#1727 a repository without a policy and a token without a repository keep their platform answer', async () => {
  // #1895: GET /v1/models lists the platform model only when the platform key is
  // configured, because an unset key makes POST answer 503. Configure the key so
  // this test keeps asserting the configured-platform fallback it was written for.
  const config = testConfig()
  config.llm.key = 'platform-key'
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-platform-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models_plain', userId: user.id, owner: 'o', name: 'plain', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const repoRaw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_plain', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(repoRaw), prefix: repoRaw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const patRaw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_pat', userId: user.id, kind: 'pat', name: 'pat', tokenHash: sha256Hex(patRaw), prefix: patRaw.slice(0, 8), expiresAt: null })

    const repoModels = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${repoRaw}` } })
    assert.deepEqual((repoModels.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), [config.llm.model], 'no policy and no selection still means the platform model POST would serve')
    const patModels = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${patRaw}` } })
    assert.deepEqual((patModels.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), [config.llm.model], 'a token without a repository keeps its current answer')
  } finally {
    await built.close()
  }
})

test('#1727 the model list also drops a disabled provider and a region mismatch', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'models-predicates-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models_predicates', userId: user.id, owner: 'o', name: 'x', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({ id: 'tok_models_predicates', userId: user.id, kind: 'instance', name: 'flybot', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: repo.id, expiresAt: null })
    const disabledProvider = store.createModelProvider({ id: 'prv_disabled', userId: user.id, label: 'Disabled', baseUrl: 'https://disabled.example/v1', keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true, allowed: false, region: 'us' })
    const euProvider = store.createModelProvider({ id: 'prv_eu', userId: user.id, label: 'EU', baseUrl: 'https://eu.example/v1', keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true, region: 'eu' })
    const usProvider = store.createModelProvider({ id: 'prv_us', userId: user.id, label: 'US', baseUrl: 'https://us.example/v1', keyEnc: encryptSecret('provider-key', config.tokenEncryptionKey), allowPrivate: true, region: 'us' })
    const disabledModel = store.createProviderModel({ id: 'pvm_disabled', providerId: disabledProvider.id, model: 'disabled-model', label: 'Disabled Model' })
    const euModel = store.createProviderModel({ id: 'pvm_eu', providerId: euProvider.id, model: 'eu-model', label: 'EU Model' })
    const usModel = store.createProviderModel({ id: 'pvm_us', providerId: usProvider.id, model: 'us-model', label: 'US Model' })
    store.setRepoModelSelection(repo.id, [disabledModel.id, euModel.id, usModel.id], usModel.id)
    store.setRepoProviderPolicy(repo.id, [], 'us')

    const models = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${raw}` } })
    assert.deepEqual((models.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['pvm_us'], 'a disabled provider and a region mismatch are refused by POST, so they are not advertised')
  } finally {
    await built.close()
  }
})
