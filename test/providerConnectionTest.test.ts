import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, flashOf, formBody, makeUser, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #2088: a 2xx from the provider used to be enough for the connection test, so
// an HTML login page or a JSON array saved a model that could never answer.

async function providerHarness() {
  const config = testConfig({ allowPrivateModelUrls: true })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: `connection-test-${Math.random().toString(36).slice(2, 8)}`, status: 'approved' })
  const { cookie, csrf } = sessionFor(built, user)
  const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
  return { store, built, user, headers, csrf }
}

const GOOD_CHAT = {
  id: 'x',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
}

test('#2088 a failed model connection test saves nothing and returns an error banner', async () => {
  let answer: { status: number; contentType: string; body: string } = {
    status: 200,
    contentType: 'text/html',
    body: '<html><body>login required</body></html>',
  }
  const requests: Array<Record<string, unknown>> = []
  const modelServer = await startFakeServer(async (request, response) => {
    const raw = (await readBody(request)).toString('utf8')
    requests.push(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
    response.writeHead(answer.status, {
      'content-type': answer.contentType,
      'content-length': String(Buffer.byteLength(answer.body)),
    })
    response.end(answer.body)
  })
  const h = await providerHarness()
  try {
    const auditCount = (action: string): number => h.store.listAudit(500).filter((row) => row.action === action).length
    const addProvider = async (label: string): Promise<{ id: string; label: string; base_url: string }> => {
      const response = await h.built.app.inject({
        method: 'POST',
        url: '/settings/providers',
        headers: h.headers,
        payload: formBody({ csrf: h.csrf, label, baseUrl: `${modelServer.url}/v1`, apiKey: 'secret' }),
      })
      assert.equal(response.statusCode, 302)
      const provider = h.store.listModelProviders(h.user.id).find((row) => row.label === label)
      assert.ok(provider !== undefined, `provider ${label} was created`)
      return provider
    }
    const addModel = (providerId: string, model: string) => h.built.app.inject({
      method: 'POST',
      url: `/settings/providers/${providerId}/models`,
      headers: h.headers,
      payload: formBody({ csrf: h.csrf, model }),
    })

    const badBodies: Array<{ name: string; contentType: string; body: string }> = [
      { name: 'html', contentType: 'text/html', body: '<html><body>login required</body></html>' },
      { name: 'json-array', contentType: 'application/json', body: '[]' },
      { name: 'json-null', contentType: 'application/json', body: 'null' },
      { name: 'json-number', contentType: 'application/json', body: '42' },
      { name: 'json-string', contentType: 'application/json', body: '"ok"' },
      { name: 'json-object', contentType: 'application/json', body: '{}' },
      { name: 'empty-choices', contentType: 'application/json', body: '{"choices":[]}' },
      { name: 'object-choices', contentType: 'application/json', body: '{"choices":{"0":{}}}' },
      { name: 'plain-text', contentType: 'text/plain', body: 'not json' },
    ]
    for (const bad of badBodies) {
      answer = { status: 200, contentType: bad.contentType, body: bad.body }
      const provider = await addProvider(`Bad ${bad.name}`)
      const addedBefore = auditCount('model.added')
      const response = await addModel(provider.id, 'gpt-4o')
      assert.equal(response.statusCode, 302, `${bad.name}: redirects with a banner`)
      const flash = flashOf(response)
      assert.ok(flash?.error, `${bad.name}: reports an error`)
      assert.match(String(flash.error.text), /连接测试失败/, `${bad.name}: names the failed test`)
      assert.match(String(flash.error.text), /不可解析/, `${bad.name}: names the unreadable response`)
      assert.equal(flash?.notice, undefined, `${bad.name}: no success banner`)
      assert.doesNotMatch(String(flash.error.text), /login required/, `${bad.name}: does not echo the provider HTML`)
      assert.equal(h.store.listProviderModels(provider.id).length, 0, `${bad.name}: no model is saved`)
      assert.equal(auditCount('model.added'), addedBefore, `${bad.name}: no model.added audit row`)
    }

    answer = { status: 200, contentType: 'text/html', body: '<html><body>login required</body></html>' }
    const bulkProvider = await addProvider('Bulk bad')
    const bulkBefore = auditCount('model.added')
    const bulk = await h.built.app.inject({
      method: 'POST',
      url: `/settings/providers/${bulkProvider.id}/models/bulk`,
      headers: h.headers,
      payload: formBody({ csrf: h.csrf, models: 'bad-a' }),
    })
    assert.equal(bulk.statusCode, 302)
    assert.ok(flashOf(bulk)?.error, 'bulk add reports an error banner')
    assert.equal(flashOf(bulk)?.notice, undefined)
    assert.equal(h.store.listProviderModels(bulkProvider.id).length, 0)
    assert.equal(auditCount('model.added'), bulkBefore)

    answer = { status: 200, contentType: 'application/json', body: JSON.stringify(GOOD_CHAT) }
    const updateProvider = await addProvider('Update provider')
    const added = await addModel(updateProvider.id, 'gpt-4o')
    assert.equal(added.statusCode, 302)
    assert.equal(flashOf(added)?.notice?.text, '模型已通过连接测试并保存。')
    assert.equal(h.store.listProviderModels(updateProvider.id).length, 1)

    answer = { status: 200, contentType: 'text/html', body: '<html><body>login required</body></html>' }
    const updatedBefore = auditCount('model.provider.updated')
    const update = await h.built.app.inject({
      method: 'POST',
      url: `/settings/providers/${updateProvider.id}/update`,
      headers: h.headers,
      payload: formBody({ csrf: h.csrf, label: 'Changed label', baseUrl: `${modelServer.url}/v2` }),
    })
    assert.equal(update.statusCode, 302)
    const updateFlash = flashOf(update)
    assert.ok(updateFlash?.error, 'a failing update reports an error banner')
    assert.match(String(updateFlash.error.text), /提供方测试失败/)
    assert.match(String(updateFlash.error.text), /不可解析/)
    assert.equal(updateFlash?.notice, undefined)
    const unchanged = h.store.listModelProviders(h.user.id).find((row) => row.id === updateProvider.id)
    assert.equal(unchanged?.label, 'Update provider', 'the old label is kept')
    assert.equal(unchanged?.base_url, `${modelServer.url}/v1`, 'the old base URL is kept')
    assert.equal(auditCount('model.provider.updated'), updatedBefore, 'a failed update writes no audit row')

    answer = { status: 200, contentType: 'application/json', body: JSON.stringify(GOOD_CHAT) }
    const goodProvider = await addProvider('Good provider')
    const goodBefore = auditCount('model.added')
    const good = await addModel(goodProvider.id, 'gpt-4o')
    assert.equal(good.statusCode, 302)
    assert.equal(flashOf(good)?.notice?.text, '模型已通过连接测试并保存。')
    assert.equal(flashOf(good)?.error, undefined)
    assert.equal(h.store.listProviderModels(goodProvider.id).length, 1)
    assert.equal(auditCount('model.added'), goodBefore + 1)
    const last = requests.at(-1)
    assert.equal(last?.max_tokens, 1)
    assert.equal(last?.stream, false)
  } finally {
    await h.built.close()
    await modelServer.close()
  }
})
