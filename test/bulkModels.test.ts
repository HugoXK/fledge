import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, formBody, json, makeUser, readBody, sessionFor, startFakeServer, testConfig, MemoryMailer } from './helpers.js'

function bulkBody(csrf: string, models: string[]): string {
  const params = new URLSearchParams([['csrf', csrf]])
  for (const model of models) params.append('models', model)
  return params.toString()
}

test('bulk add tests and saves all 55 selected models', async () => {
  const ctx = await (async () => {
    const modelServer = await startFakeServer(async (request, response) => {
      const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
      goodBody.push(String(body.model))
      json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
    })
    const goodBody: string[] = []
    const config = testConfig({ allowPrivateModelUrls: true })
    const store = new Store(':memory:')
    const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    const user = makeUser(store, { login: 'bulk-55-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    return { modelServer, store, built, headers, csrf, providerId: provider.id, hits: goodBody }
  })()
  try {
    const models = Array.from({ length: 55 }, (_, index) => `m-${index}`)
    const response = await ctx.built.app.inject({ method: 'POST', url: `/settings/providers/${ctx.providerId}/models/bulk`, headers: ctx.headers, payload: bulkBody(ctx.csrf, models) })
    assert.equal(response.statusCode, 302)
    assert.equal(flashOf(response)?.error, undefined)
    const saved = ctx.store.listProviderModels(ctx.providerId).map((row) => row.model)
    assert.equal(saved.length, 55, 'every selected model must be saved, not silently truncated')
    assert.deepEqual(new Set(saved), new Set(models))
    assert.equal(ctx.hits.length, 55, 'every selected model must be tested')
    assert.deepEqual(new Set(ctx.hits), new Set(models))
  } finally {
    await ctx.built.close()
    await ctx.modelServer.close()
  }
})

test('bulk add accepts 100 models and refuses 101 without testing or saving any', async () => {
  let hits = 0
  const modelServer = await startFakeServer(async (_request, response) => {
    hits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bulk-100-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const hundred = Array.from({ length: 100 }, (_, index) => `ok-${index}`)
    const accepted = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, hundred) })
    assert.equal(accepted.statusCode, 302)
    assert.equal(flashOf(accepted)?.error, undefined)
    assert.equal(store.listProviderModels(provider.id).length, 100)
    assert.equal(hits, 100)

    const tooMany = Array.from({ length: 101 }, (_, index) => `extra-${index}`)
    const refused = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, tooMany) })
    assert.equal(refused.statusCode, 302)
    const error = String(flashOf(refused)?.error?.text ?? '')
    assert.match(error, /100/, 'the refusal must name the cap')
    assert.match(error, /101/, 'the refusal must name how many were submitted')
    assert.equal(store.listProviderModels(provider.id).length, 100, 'a refused batch must save nothing')
    assert.equal(hits, 100, 'a refused batch must not call the provider test')
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('bulk add stores trimmed model IDs', async () => {
  const tested: string[] = []
  const modelServer = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
    tested.push(String(body.model))
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bulk-trim-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const response = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, [' padded-model ']) })
    assert.equal(response.statusCode, 302)
    assert.equal(flashOf(response)?.error, undefined)
    assert.deepEqual(store.listProviderModels(provider.id).map((row) => row.model), ['padded-model'])
    assert.deepEqual(tested, ['padded-model'])
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('bulk add rejects any empty model for the whole batch without testing anything', async () => {
  let hits = 0
  const modelServer = await startFakeServer(async (_request, response) => {
    hits += 1
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bulk-empty-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    for (const models of [[''], ['', 'good-model']]) {
      const response = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, models) })
      assert.equal(response.statusCode, 302)
      const error = String(flashOf(response)?.error?.text ?? '')
      assert.match(error, /模型 ID 不能为空|A model ID cannot be empty/, 'the empty model must be refused with the model ID message')
      assert.equal(store.listProviderModels(provider.id).length, 0, 'no model in the batch may be saved')
    }
    assert.equal(hits, 0, 'a rejected batch must not call the provider test')
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('bulk add deduplicates normalized IDs and matches existing rows after normalization', async () => {
  const tested: string[] = []
  const modelServer = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
    tested.push(String(body.model))
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bulk-dedupe-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    store.createProviderModel({ id: 'pvm_existing', providerId: provider.id, model: 'm', label: 'm' })
    const response = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, ['m-1', ' m-1 ', 'm-1', ' m ']) })
    assert.equal(response.statusCode, 302)
    assert.equal(flashOf(response)?.error, undefined)
    assert.deepEqual(tested, ['m-1'], 'duplicates after trim must be tested once and an existing model must be skipped')
    assert.deepEqual(store.listProviderModels(provider.id).map((row) => row.model).sort(), ['m', 'm-1'])
  } finally {
    await built.close()
    await modelServer.close()
  }
})

test('bulk add keeps the mixed success and failure message', async () => {
  const modelServer = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { model?: string }
    if (body.model === 'bad-model') {
      json(response, 500, { error: { message: 'provider failed' } })
      return
    }
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'bulk-mixed-user', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, user)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    await built.app.inject({ method: 'POST', url: '/settings/providers', headers, payload: formBody({ csrf, label: 'Bulk', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = store.listModelProviders(user.id)[0]!
    const response = await built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models/bulk`, headers, payload: bulkBody(csrf, ['ok-model', 'bad-model']) })
    assert.equal(response.statusCode, 302)
    const error = String(flashOf(response)?.error?.text ?? '')
    assert.match(error, /1 个模型已通过测试并保存/)
    assert.match(error, /bad-model/)
    assert.deepEqual(store.listProviderModels(provider.id).map((row) => row.model), ['ok-model'])
  } finally {
    await built.close()
    await modelServer.close()
  }
})
