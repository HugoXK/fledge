import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, flashOf, formBody, json, makeUser, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

test('a provider model is only saved after Fledge tests the connection', async () => {
  const modelServer = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
    if (body.model === 'bad-model') {
      json(response, 401, { error: { message: 'bad key' } })
      return
    }
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'provider-route-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const added = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Local', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    assert.equal(added.statusCode, 302)
    const provider = store.listModelProviders(user.id)[0]
    assert.ok(provider)
    const good = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'good-model', label: 'Good' }) })
    assert.equal(good.statusCode, 302)
    assert.equal(store.listProviderModels(provider.id).length, 1)
    const bad = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'bad-model', label: 'Bad' }) })
    assert.equal(bad.statusCode, 302)
    assert.ok(flashOf(bad)?.error)
    assert.equal(store.listProviderModels(provider.id).length, 1)
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('a normal user needs the per-user private-model permission', async () => {
  const modelServer = await startFakeServer(async (_request, response) => {
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'private-model-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const payload = formBody({ csrf, label: 'Local', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret', allowPrivate: '1' })
    const denied = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload })
    assert.equal(denied.statusCode, 302)
    assert.equal(store.listModelProviders(user.id).length, 0)
    store.setUserAllowPrivateModels(user.id, true)
    const allowed = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload })
    assert.equal(allowed.statusCode, 302)
    const provider = store.listModelProviders(user.id)[0]
    assert.ok(provider)
    assert.equal(provider.allow_private, 1)
    const model = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'local-model', label: 'Local' }) })
    assert.equal(model.statusCode, 302)
    assert.equal(store.listProviderModels(provider.id).length, 1)
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('model discovery bulk-adds only models that pass the platform test', async () => {
  const modelServer = await startFakeServer(async (request, response) => {
    if (request.url?.endsWith('/models')) {
      json(response, 200, { data: [{ id: 'good-model' }, { id: 'bad-model' }] })
      return
    }
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
    if (body.model === 'bad-model') {
      json(response, 401, { error: { message: 'bad model' } })
      return
    }
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'discover-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Discovery', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const discovered = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/discover`, headers, payload: formBody({ csrf }) })
    assert.equal(discovered.statusCode, 302)
    assert.match(String(discovered.headers.location), /discovered=/)
    const listed = await built.app.inject({ method: 'GET', url: `/settings?discoveredProvider=${provider.id}&discovered=good-model,bad-model`, headers: { cookie } })
    assert.match(listed.body, /good-model/)
    assert.match(listed.body, /bad-model/)
    const bulk = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: new URLSearchParams([['csrf', csrf], ['models', 'good-model'], ['models', 'bad-model']]).toString() })
    assert.equal(bulk.statusCode, 302)
    assert.deepEqual(store.listProviderModels(provider.id).map((model) => model.model), ['good-model'])
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('editing a provider refuses to save when an existing model fails the new test', async () => {
  let badHits = 0
  const goodServer = await startFakeServer(async (_request, response) => {
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const badServer = await startFakeServer(async (_request, response) => {
    badHits += 1
    json(response, 401, { error: { message: 'bad key' } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'provider-edit-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Editable', baseUrl: `${goodServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'good-model', label: 'Good' }) })
    assert.equal(store.listProviderModels(provider.id).length, 1)
    const update = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Editable', baseUrl: `${badServer.url}/v1` }) })
    assert.equal(update.statusCode, 302)
    assert.ok(flashOf(update)?.error)
    assert.match(String(flashOf(update)?.error?.text ?? ''), /HTTP 401/, 'the guard must pass and the fake provider 401 must be the refusal')
    assert.ok(badHits >= 1, 'the guard must reach the fake provider instead of refusing the private address')
    assert.equal(store.listModelProviders(user.id)[0]?.base_url, `${goodServer.url}/v1`)
  } finally {
    await built.close()
    await goodServer.close()
    await badServer.close()
  }
})

test('a deployment-level private-model allowance survives a label-only provider update', async () => {
  const server = await startFakeServer(async (_request, response) => {
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'env-private-update', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const added = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Local', baseUrl: `${server.url}/v1`, apiKey: 'secret' }) })
    assert.equal(added.statusCode, 302)
    const provider = store.listModelProviders(user.id)[0]!
    assert.equal(provider.allow_private, 1)
    const update = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Renamed', baseUrl: `${server.url}/v1` }) })
    assert.equal(update.statusCode, 302)
    assert.equal(flashOf(update)?.error, undefined)
    assert.ok(flashOf(update)?.notice)
    const updated = store.modelProviderById(provider.id, user.id)!
    assert.equal(updated.label, 'Renamed')
    assert.equal(updated.allow_private, 1)
    assert.equal(updated.base_url, `${server.url}/v1`)
  } finally {
    await built.close()
    await server.close()
  }
})

test('with ALLOW_PRIVATE_MODEL_URLS an update may move a provider to another private address', async () => {
  let firstHits = 0
  let secondHits = 0
  const firstServer = await startFakeServer(async (_request, response) => {
    firstHits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const secondServer = await startFakeServer(async (_request, response) => {
    secondHits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'env-private-move', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Local', baseUrl: `${firstServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const addedModel = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers, payload: formBody({ csrf, model: 'moved-model', label: 'Moved' }) })
    assert.equal(addedModel.statusCode, 302)
    assert.ok(firstHits >= 1)
    const update = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Moved', baseUrl: `${secondServer.url}/v1` }) })
    assert.equal(update.statusCode, 302)
    assert.equal(flashOf(update)?.error, undefined)
    assert.equal(secondHits, 1, 'the new private destination must be tested once')
    const updated = store.modelProviderById(provider.id, user.id)!
    assert.equal(updated.base_url, `${secondServer.url}/v1`)
    assert.equal(updated.allow_private, 1)
  } finally {
    await built.close()
    await firstServer.close()
    await secondServer.close()
  }
})

test('a normal user cannot escalate to a private provider through update', async () => {
  let localHits = 0
  const localServer = await startFakeServer(async (_request, response) => {
    localHits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'private-update-denied', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Public', baseUrl: 'https://93.184.216.34/v1', apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    assert.equal(provider.allow_private, 0)
    const update = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Private', baseUrl: `${localServer.url}/v1`, allowPrivate: '1' }) })
    assert.equal(update.statusCode, 302)
    assert.ok(flashOf(update)?.error)
    assert.equal(localHits, 0, 'the refused update must not reach the private address')
    const unchanged = store.modelProviderById(provider.id, user.id)!
    assert.equal(unchanged.base_url, 'https://93.184.216.34/v1')
    assert.equal(unchanged.allow_private, 0)
    assert.equal(unchanged.label, 'Public')
  } finally {
    await built.close()
    await localServer.close()
  }
})

test('the per-user private-model permission still follows the form checkbox on update', async () => {
  let localHits = 0
  const localServer = await startFakeServer(async (_request, response) => {
    localHits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'private-update-flag', status: 'approved' })
    store.setUserAllowPrivateModels(user.id, true)
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const payload = formBody({ csrf, label: 'Local', baseUrl: `${localServer.url}/v1`, apiKey: 'secret', allowPrivate: '1' })
    const created = await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload })
    assert.equal(created.statusCode, 302)
    const provider = store.listModelProviders(user.id)[0]!
    assert.equal(provider.allow_private, 1)
    const checked = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: payload.replace('Local', 'Flagged') })
    assert.equal(checked.statusCode, 302)
    assert.equal(flashOf(checked)?.error, undefined)
    assert.equal(store.modelProviderById(provider.id, user.id)?.allow_private, 1)
    const unchecked = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/update`, headers, payload: formBody({ csrf, label: 'Unchecked', baseUrl: `${localServer.url}/v1` }) })
    assert.equal(unchecked.statusCode, 302)
    assert.ok(flashOf(unchecked)?.error, 'an unchecked local update must be refused')
    const localUnchanged = store.modelProviderById(provider.id, user.id)!
    assert.equal(localUnchanged.label, 'Flagged')
    assert.equal(localUnchanged.allow_private, 1)
    assert.equal(localHits, 0)

    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Public', baseUrl: 'https://93.184.216.34/v1', apiKey: 'secret', allowPrivate: '1' }) })
    const publicProvider = store.listModelProviders(user.id).find((row) => row.label === 'Public')!
    assert.equal(publicProvider.allow_private, 1)
    const off = await built.app.inject({ method: 'POST', url: `/settings/providers/${publicProvider.id}/update`, headers, payload: formBody({ csrf, label: 'Public', baseUrl: 'https://93.184.216.34/v1' }) })
    assert.equal(off.statusCode, 302)
    assert.equal(flashOf(off)?.error, undefined)
    assert.equal(store.modelProviderById(publicProvider.id, user.id)?.allow_private, 0, 'an unchecked update turns the per-user flag off')
  } finally {
    await built.close()
    await localServer.close()
  }
})
