import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, flashOf, formBody, json, makeUser, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

async function providerHarness() {
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: `gateway-bundle-${Math.random().toString(36).slice(2, 8)}`, status: 'approved' })
  const { cookie, csrf } = sessionFor(built, user)
  const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
  return { store, built, user, headers, csrf }
}

test('#2022 single add refuses an existing model before testing or saving it', async () => {
  let chats = 0
  const modelServer = await startFakeServer(async (request, response) => {
    chats += 1
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const h = await providerHarness()
  try {
    const added = await h.built.app.inject({ method: 'POST', url: '/settings/providers', headers: h.headers, payload: formBody({ csrf: h.csrf, label: 'Local', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    assert.equal(added.statusCode, 302)
    const provider = h.store.listModelProviders(h.user.id)[0]!
    const first = await h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers: h.headers, payload: formBody({ csrf: h.csrf, model: 'gpt-4o', label: 'Good' }) })
    assert.equal(first.statusCode, 302)
    assert.ok(flashOf(first)?.notice)
    assert.equal(chats, 1)
    assert.equal(h.store.listProviderModels(provider.id).length, 1)

    const duplicate = await h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers: h.headers, payload: formBody({ csrf: h.csrf, model: 'gpt-4o', label: 'Again' }) })
    assert.equal(duplicate.statusCode, 302)
    assert.ok(flashOf(duplicate)?.error)
    assert.equal(flashOf(duplicate)?.notice, undefined)
    assert.equal(h.store.listProviderModels(provider.id).length, 1, 'duplicate must not insert a second row')
    assert.equal(h.store.listProviderModels(provider.id)[0]?.label, 'Good', 'existing row must stay unchanged')
    assert.equal(h.store.listAudit(100).filter((row) => row.action === 'model.added').length, 1)
    assert.equal(chats, 1, 'duplicate must not reach the provider test')

    const spaced = await h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers: h.headers, payload: formBody({ csrf: h.csrf, model: ' gpt-4o ' }) })
    assert.equal(spaced.statusCode, 302)
    assert.ok(flashOf(spaced)?.error)
    assert.equal(h.store.listProviderModels(provider.id).length, 1)
    assert.equal(chats, 1, 'normalized duplicate must not reach the provider test')

    const fresh = await h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/models`, headers: h.headers, payload: formBody({ csrf: h.csrf, model: 'new-model' }) })
    assert.equal(fresh.statusCode, 302)
    assert.ok(flashOf(fresh)?.notice)
    assert.equal(h.store.listProviderModels(provider.id).length, 2)
    assert.equal(chats, 2)
  } finally {
    await h.built.close()
    await modelServer.close()
  }
})

test('#2023 discovery skips malformed entries and keeps the existing empty-list error', async () => {
  let payload: unknown = { data: [null, { id: 'good-model' }] }
  const modelServer = await startFakeServer(async (request, response) => {
    assert.ok(request.url?.endsWith('/models'))
    json(response, 200, payload)
  })
  const h = await providerHarness()
  try {
    await h.built.app.inject({ method: 'POST', url: '/settings/providers', headers: h.headers, payload: formBody({ csrf: h.csrf, label: 'Discovery', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = h.store.listModelProviders(h.user.id)[0]!
    const discover = async () => h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/discover`, headers: h.headers, payload: formBody({ csrf: h.csrf }) })

    payload = { data: [null, { id: 'good-model' }] }
    const first = await discover()
    assert.equal(first.statusCode, 302)
    const firstLocation = new URL(String(first.headers.location), 'http://local.test')
    assert.equal(firstLocation.searchParams.get('discovered'), 'good-model')
    assert.match(String(flashOf(first)?.notice?.text ?? ''), /发现 1 个模型/)
    assert.equal(flashOf(first)?.error, undefined)

    payload = { data: ['v1', { id: 7 }, { id: 'ok' }, {}] }
    const second = await discover()
    assert.equal(second.statusCode, 302)
    const secondLocation = new URL(String(second.headers.location), 'http://local.test')
    assert.equal(secondLocation.searchParams.get('discovered'), 'ok')
    assert.match(String(flashOf(second)?.notice?.text ?? ''), /发现 1 个模型/)

    payload = { data: [null, 'x', { id: 7 }] }
    const invalid = await discover()
    assert.equal(invalid.statusCode, 302)
    assert.match(String(flashOf(invalid)?.error?.text ?? ''), /提供方没有返回模型/)
    assert.doesNotMatch(String(flashOf(invalid)?.error?.text ?? ''), /Cannot read properties/)

    payload = { data: null }
    const missing = await discover()
    assert.match(String(flashOf(missing)?.error?.text ?? ''), /提供方没有返回模型/)

    payload = { data: [{ id: 'good-model' }, { id: 'bad-model' }] }
    const normal = await discover()
    const normalLocation = new URL(String(normal.headers.location), 'http://local.test')
    assert.equal(normalLocation.searchParams.get('discovered'), 'good-model,bad-model')
    assert.match(String(flashOf(normal)?.notice?.text ?? ''), /发现 2 个模型/)
  } finally {
    await h.built.close()
    await modelServer.close()
  }
})

test('#2024 discovery normalizes, drops blank and dedupes IDs before listing and adding', async () => {
  const longId = 'x'.repeat(130)
  const truncated = 'x'.repeat(120)
  let payload: unknown = { data: [{ id: ' gpt-4o ' }, { id: 'gpt-4o' }, { id: longId }, { id: '   ' }] }
  const modelServer = await startFakeServer(async (request, response) => {
    if (request.url?.endsWith('/models')) {
      json(response, 200, payload)
      return
    }
    await readBody(request)
    json(response, 200, { id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } })
  })
  const h = await providerHarness()
  try {
    await h.built.app.inject({ method: 'POST', url: '/settings/providers', headers: h.headers, payload: formBody({ csrf: h.csrf, label: 'Discovery', baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }) })
    const provider = h.store.listModelProviders(h.user.id)[0]!
    const discover = async () => h.built.app.inject({ method: 'POST', url: `/settings/providers/${provider.id}/discover`, headers: h.headers, payload: formBody({ csrf: h.csrf }) })

    const discovered = await discover()
    assert.equal(discovered.statusCode, 302)
    const location = new URL(String(discovered.headers.location), 'http://local.test')
    assert.equal(location.searchParams.get('discovered'), `gpt-4o,${truncated}`)
    assert.match(String(flashOf(discovered)?.notice?.text ?? ''), /发现 2 个模型/)

    const bulk = await h.built.app.inject({
      method: 'POST',
      url: `/settings/providers/${provider.id}/models/bulk`,
      headers: h.headers,
      payload: new URLSearchParams([['csrf', h.csrf], ['models', 'gpt-4o'], ['models', truncated]]).toString(),
    })
    assert.equal(bulk.statusCode, 302)
    assert.equal(flashOf(bulk)?.error, undefined)
    assert.deepEqual(h.store.listProviderModels(provider.id).map((model) => model.model), ['gpt-4o', truncated])

    const again = await discover()
    const againLocation = new URL(String(again.headers.location), 'http://local.test')
    assert.equal(againLocation.searchParams.get('discovered'), `gpt-4o,${truncated}`)
    const page = await h.built.app.inject({ method: 'GET', url: `${againLocation.pathname}${againLocation.search}`, headers: { cookie: h.headers.cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /这些模型已经全部添加/)
    assert.doesNotMatch(page.body, /name="models"/)

    payload = { data: [] }
    const queryPage = await h.built.app.inject({ method: 'GET', url: `/settings?discoveredProvider=${provider.id}&discovered=good-model,gpt-4o,bad-model`, headers: { cookie: h.headers.cookie } })
    assert.equal(queryPage.statusCode, 200)
    assert.match(queryPage.body, /value="good-model"/)
    assert.match(queryPage.body, /value="bad-model"/)
    assert.doesNotMatch(queryPage.body, /value="gpt-4o"/)
  } finally {
    await h.built.close()
    await modelServer.close()
  }
})
