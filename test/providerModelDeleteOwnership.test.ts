import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, type BuiltApp } from '../src/app.js'
import { Store, type RepoRow, type UserRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

interface Fixture {
  built: BuiltApp
  store: Store
  user: UserRow
  repo: RepoRow
  providerA: string
  providerB: string
  modelA: string
  modelB: string
  cookie: string
  csrf: string
}

async function fixture(): Promise<Fixture> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'model-delete-owner', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_model_delete_owner', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  const a = store.createModelProvider({ id: 'mp_owner_a', userId: user.id, label: 'A', baseUrl: 'https://a.example/v1', keyEnc: 'x', allowPrivate: false })
  const b = store.createModelProvider({ id: 'mp_owner_b', userId: user.id, label: 'B', baseUrl: 'https://b.example/v1', keyEnc: 'x', allowPrivate: false })
  const modelA = store.createProviderModel({ id: 'pvm_owner_a', providerId: a.id, model: 'a-model', label: 'A' })
  const modelB = store.createProviderModel({ id: 'pvm_owner_b', providerId: b.id, model: 'b-model', label: 'B' })
  store.setRepoModelSelection(repo.id, [modelB.id], modelB.id)
  store.markRepoModelsApplied(repo.id)
  const { cookie, csrf } = sessionFor(built, user)
  return { built, store, user, repo, providerA: a.id, providerB: b.id, modelA: modelA.id, modelB: modelB.id, cookie, csrf }
}

async function deleteModel(input: Fixture, providerId: string, modelId: string, includeCsrf = true): Promise<{ statusCode: number; body: string; response: Awaited<ReturnType<BuiltApp['app']['inject']>> }> {
  const response = await input.built.app.inject({
    method: 'POST',
    url: `/settings/providers/${providerId}/models/${modelId}/delete`,
    headers: { cookie: input.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: includeCsrf ? formBody({ csrf: input.csrf }) : formBody({}),
  })
  return { statusCode: response.statusCode, body: response.body, response }
}

test('deleting a model through another owned provider path returns 404 and changes nothing', async () => {
  const input = await fixture()
  try {
    const result = await deleteModel(input, input.providerA, input.modelB)
    assert.equal(result.statusCode, 404)
    assert.match(result.body, /模型不存在/)
    assert.deepEqual(input.store.listProviderModels(input.providerB).map((row) => row.id), [input.modelB], 'the model must stay under its own provider')
    assert.equal(input.store.getRepo(input.repo.id)?.models_dirty, 0, 'a refused delete must not mark the repository dirty')
    assert.equal(input.store.listRepoModelSelection(input.repo.id).length, 1, 'the selection must stay intact')
    assert.equal(input.store.listAudit(50).filter((row) => row.action === 'model.removed').length, 0, 'a refused delete must not write a removal audit')
  } finally {
    await input.built.close()
  }
})

test('deleting with a missing or foreign provider id returns 404 without deleting the model', async () => {
  const input = await fixture()
  try {
    const missing = await deleteModel(input, 'mp_missing', input.modelB)
    assert.equal(missing.statusCode, 404)
    assert.match(missing.body, /模型提供方不存在/)
    assert.ok(input.store.listProviderModels(input.providerB).some((row) => row.id === input.modelB))
    assert.equal(input.store.getRepo(input.repo.id)?.models_dirty, 0)
    assert.equal(input.store.listAudit(50).filter((row) => row.action === 'model.removed').length, 0)

    const other = makeUser(input.store, { login: 'model-delete-other', status: 'approved' })
    const foreignProvider = input.store.createModelProvider({ id: 'mp_owner_foreign', userId: other.id, label: 'Foreign', baseUrl: 'https://f.example/v1', keyEnc: 'x', allowPrivate: false })
    const foreignModel = input.store.createProviderModel({ id: 'pvm_owner_foreign', providerId: foreignProvider.id, model: 'foreign-model', label: 'Foreign' })
    const foreign = await deleteModel(input, foreignProvider.id, input.modelB)
    assert.equal(foreign.statusCode, 404)
    assert.match(foreign.body, /模型提供方不存在/, 'a foreign provider must look missing')
    assert.ok(input.store.listProviderModels(input.providerB).some((row) => row.id === input.modelB))
    assert.ok(input.store.listProviderModels(foreignProvider.id).some((row) => row.id === foreignModel.id))

    const crossUserModel = await deleteModel(input, input.providerB, foreignModel.id)
    assert.equal(crossUserModel.statusCode, 404)
    assert.match(crossUserModel.body, /模型不存在/)
    assert.ok(input.store.listProviderModels(foreignProvider.id).some((row) => row.id === foreignModel.id), 'another user model must stay intact')
    assert.ok(input.store.listProviderModels(input.providerB).some((row) => row.id === input.modelB))
    assert.equal(input.store.getRepo(input.repo.id)?.models_dirty, 0)
    assert.equal(input.store.listAudit(50).filter((row) => row.action === 'model.removed').length, 0)
  } finally {
    await input.built.close()
  }
})

test('the correct provider and model path deletes, flags the repository and audits once', async () => {
  const input = await fixture()
  try {
    const result = await deleteModel(input, input.providerB, input.modelB)
    assert.equal(result.statusCode, 302)
    assert.equal(input.store.listProviderModels(input.providerB).length, 0, 'the model must be deleted')
    assert.deepEqual(input.store.listProviderModels(input.providerA).map((row) => row.id), [input.modelA], 'the other provider model must stay')
    assert.equal(input.store.getRepo(input.repo.id)?.models_dirty, 1, 'the repository that used the model must be flagged')
    const removedAudit = input.store.listAudit(50).filter((row) => row.action === 'model.removed')
    assert.equal(removedAudit.length, 1, 'exactly one removal audit row is written')
    assert.match(String(removedAudit[0]!.detail), /repos=1/)
    assert.match(String(flashOf(result.response)?.notice?.text), /1 个仓库/, 'the success notice keeps the affected repository count')
  } finally {
    await input.built.close()
  }
})

test('a model delete without CSRF is refused and deletes nothing', async () => {
  const input = await fixture()
  try {
    const result = await deleteModel(input, input.providerB, input.modelB, false)
    assert.equal(result.statusCode, 403)
    assert.ok(input.store.listProviderModels(input.providerB).some((row) => row.id === input.modelB), 'the model must survive a CSRF refusal')
    assert.equal(input.store.getRepo(input.repo.id)?.models_dirty, 0)
    assert.equal(input.store.listAudit(50).filter((row) => row.action === 'model.removed').length, 0)
  } finally {
    await input.built.close()
  }
})

test('the store delete requires provider, model and user to match', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'store-delete-owner', status: 'approved' })
    const other = makeUser(store, { login: 'store-delete-other', status: 'approved' })
    const provider = store.createModelProvider({ id: 'mp_store_a', userId: user.id, label: 'A', baseUrl: 'https://a.example/v1', keyEnc: 'x', allowPrivate: false })
    const second = store.createModelProvider({ id: 'mp_store_b', userId: user.id, label: 'B', baseUrl: 'https://b.example/v1', keyEnc: 'x', allowPrivate: false })
    const model = store.createProviderModel({ id: 'pvm_store_a', providerId: provider.id, model: 'model-a', label: 'A' })
    const foreignProvider = store.createModelProvider({ id: 'mp_store_other', userId: other.id, label: 'Other', baseUrl: 'https://o.example/v1', keyEnc: 'x', allowPrivate: false })
    const foreignModel = store.createProviderModel({ id: 'pvm_store_other', providerId: foreignProvider.id, model: 'model-other', label: 'Other' })

    assert.equal(store.deleteProviderModel(second.id, model.id, user.id), false, 'wrong provider must not delete')
    assert.equal(store.deleteProviderModel(provider.id, model.id, other.id), false, 'wrong user must not delete')
    assert.equal(store.deleteProviderModel(provider.id, 'pvm_missing', user.id), false, 'wrong model must not delete')
    assert.equal(store.deleteProviderModel(provider.id, foreignModel.id, user.id), false, 'another user model must not delete')
    assert.equal(store.listProviderModels(provider.id).length, 1)
    assert.equal(store.listProviderModels(foreignProvider.id).length, 1)

    assert.equal(store.deleteProviderModel(provider.id, model.id, user.id), true)
    assert.equal(store.listProviderModels(provider.id).length, 0)
    assert.equal(store.listProviderModels(foreignProvider.id).length, 1)
  } finally {
    store.close()
  }
})
