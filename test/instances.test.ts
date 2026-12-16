import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearStaleDshLock, InstanceManager, parseTeam } from '../src/flybot/instances.js'
import { PLAYBOOK_VERSION, playbookFingerprint, playbookFor } from '../src/flybot/playbook.js'
import { Store } from '../src/db.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { json, makeUser, readBody, startFakeServer, testConfig } from './helpers.js'

test('parseTeam accepts a complete repository team and rejects malformed JSON', () => {
  const team = parseTeam(JSON.stringify({ chief: 'c', lead: 'l', product: 'p', test: 't', security: 's', reviewer: 'r', dev1: 'd1', dev2: 'd2', reviewerScope: 'upstream', team: 'Repo', playbook: 2, playbookHash: 'abc' }))
  assert.deepEqual(team, { chief: 'c', lead: 'l', product: 'p', test: 't', security: 's', reviewer: 'r', dev1: 'd1', dev2: 'd2', reviewerScope: 'upstream', team: 'Repo', playbook: 2, playbookHash: 'abc' })
  assert.equal(parseTeam('not json'), null)
  assert.equal(parseTeam(null), null)
  assert.equal(parseTeam('{"chief":"c"}'), null)
})

test('every role playbook explains the hierarchy, ownership, heartbeat and repo goal', () => {
  for (const role of ['chief', 'lead', 'product', 'test', 'security', 'reviewer', 'dev1', 'dev2'] as const) {
    const text = playbookFor(role, 'Repo', 'Ship one evidence-backed product improvement.')
    assert.match(text, new RegExp(`playbook v${PLAYBOOK_VERSION}`))
    assert.match(text, /Chief -> Lead/)
    assert.match(text, /heartbeat/)
    assert.match(text, /status":"running/)
    assert.match(text, /Ship one evidence-backed product improvement/)
    assert.match(text, /How your role serves this goal/)
    assert.match(text, new RegExp(`Role: Repo ${role === 'dev1' ? 'Dev-1' : role === 'dev2' ? 'Dev-2' : role.charAt(0).toUpperCase() + role.slice(1)}`))
  }
  assert.match(playbookFor('lead', 'Repo'), /single owner of every Fledge job/)
  assert.match(playbookFor('chief', 'Repo'), /never writes code/)
  assert.notEqual(playbookFingerprint('goal A'), playbookFingerprint('goal B'))
  assert.equal(playbookFingerprint('goal A'), playbookFingerprint(' goal A '))
})

test('ensurePlaybook updates every existing role once and records the version', async () => {
  const updates: Array<Record<string, unknown>> = []
  const teams: Record<string, string> = { chief: 'c', lead: 'l', product: 'p', test: 't', security: 's', reviewer: 'r', dev1: 'd1', dev2: 'd2' }
  const bots: Array<Record<string, unknown>> = Object.entries(teams).map(([role, id]) => ({ id, name: `Repo ${role}`, role, sessionId: role === 'lead' || role === 'reviewer' ? `live-${role}` : id }))
  const bridge = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { endpoint: string; payload: Record<string, unknown> }
    if (body.endpoint === 'state') {
      json(response, 200, { value: { bots } })
      return
    }
    updates.push(body.payload)
    const bot = bots.find((entry) => entry.id === body.payload.id)
    if (bot !== undefined) bot.instructions = body.payload.instructions
    json(response, 200, { ok: true })
  })
  const config = testConfig({ flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'playbook-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_playbook', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/playbook', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'c', team_json: JSON.stringify({ ...teams, reviewerScope: 'upstream', team: 'Repo' }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    await manager.ensurePlaybook(repo.id)
    assert.equal(updates.length, 8)
    assert.equal(updates.every((update) => typeof update.instructions === 'string' && String(update.instructions).includes('Fledge team playbook')), true)
    assert.equal(parseTeam(store.getRepoInstance(repo.id)?.team_json ?? null)?.playbook, PLAYBOOK_VERSION)
    assert.equal(parseTeam(store.getRepoInstance(repo.id)?.team_json ?? null)?.playbookHash, playbookFingerprint(''))
    await manager.ensurePlaybook(repo.id)
    assert.equal(updates.length, 8)

    store.updateRepo(repo.id, { goal: 'New product goal: memory transparency first.' })
    await manager.ensurePlaybook(repo.id)
    assert.equal(updates.length, 16)
    const last = updates.at(-1)
    assert.equal(typeof last?.instructions === 'string' && last.instructions.includes('New product goal: memory transparency first.'), true)
    assert.equal(parseTeam(store.getRepoInstance(repo.id)?.team_json ?? null)?.playbookHash, playbookFingerprint('New product goal: memory transparency first.'))
  } finally {
    await bridge.close()
    store.close()
  }
})

test('clearJobToken tells the per-repo bridge to drop the job model token', async () => {
  const hits: Array<{ path?: string; body: string; auth: string }> = []
  const bridge = await startFakeServer(async (request, response) => {
    hits.push({ path: request.url, body: (await readBody(request)).toString('utf8'), auth: String(request.headers.authorization ?? '') })
    json(response, 200, { ok: true })
  })
  const config = testConfig({ flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'clear-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_clear', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/clear', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    await manager.clearJobToken(repo.id, 'job_1')
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.path, '/job-done')
    assert.deepEqual(JSON.parse(hits[0]!.body), { jobId: 'job_1' })
    assert.match(hits[0]!.auth, /^Bearer /)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('healthSweep records live bridges and marks a dead bridge failed', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') {
      json(response, 200, { ok: true })
      return
    }
    if (request.url === '/dsh') {
      json(response, 200, { ok: true, value: { bots: [] } })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  let closed = false
  try {
    const user = makeUser(store, { login: 'health-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health', userId: user.id, owner: 'o', name: 'health', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/health', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const live = await manager.healthSweep()
    assert.equal(live.ready, 1)
    assert.equal(live.failed, 0)
    assert.notEqual(store.getRepoInstance(repo.id)?.last_health_at, null)
    await bridge.close()
    closed = true
    const dead = await manager.healthSweep()
    assert.equal(dead.failed, 1)
    assert.equal(store.getRepoInstance(repo.id)?.status, 'failed')
  } finally {
    store.close()
    if (!closed) await bridge.close()
  }
})

test('healthSweep marks an instance failed when the bridge is up but DSH is down', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 200, { ok: true })
    if (request.url === '/dsh') return json(response, 502, { error: 'could not reach DSH' })
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'health-dsh-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_dsh', userId: user.id, owner: 'o', name: 'health-dsh', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/health-dsh', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.healthSweep()
    assert.equal(result.failed, 1)
    assert.equal(store.getRepoInstance(repo.id)?.status, 'failed')
    assert.match(store.getRepoInstance(repo.id)?.last_error ?? '', /DSH|bridge \/dsh/)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('the instance patch groups selected models under their providers', () => {
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, testConfig())
  try {
    const user = makeUser(store, { login: 'patch-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_patch', userId: user.id, owner: 'o', name: 'patch', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const providerA = store.createModelProvider({ id: 'prv_a', userId: user.id, label: 'Provider A', baseUrl: 'https://a.example/v1', keyEnc: 'enc', allowPrivate: false })
    const providerB = store.createModelProvider({ id: 'prv_b', userId: user.id, label: 'Provider B', baseUrl: 'https://b.example/v1', keyEnc: 'enc', allowPrivate: false })
    const a1 = store.createProviderModel({ id: 'pvm_a1', providerId: providerA.id, model: 'a-1', label: 'A1' })
    const a2 = store.createProviderModel({ id: 'pvm_a2', providerId: providerA.id, model: 'a-2', label: 'A2' })
    const b1 = store.createProviderModel({ id: 'pvm_b1', providerId: providerB.id, model: 'b-1', label: 'B1' })
    store.setRepoModelSelection(repo.id, [a1.id, a2.id, b1.id], b1.id)
    const patch = manager.modelPatch(repo.id, '127.0.0.1', 4100)
    assert.match(patch, /fledge-prv_a:/)
    assert.match(patch, /fledge-prv_b:/)
    assert.match(patch, /pvm_a1/)
    assert.match(patch, /pvm_a2/)
    assert.match(patch, /pvm_b1/)
    assert.match(patch, /provider: fledge-prv_b/)
  } finally {
    store.close()
  }
})

test('applyBotModels updates each configured bot through the bridge', async () => {
  const updates: Array<Record<string, unknown>> = []
  const bridge = await startFakeServer(async (request, response) => {
    const body = JSON.parse((await readBody(request)).toString('utf8')) as { endpoint: string; payload: Record<string, unknown> }
    if (body.endpoint === 'state') {
      json(response, 200, { value: { bots: [{ id: 'lead-id', name: 'Repo Lead', model: 'fledge/old' }, { id: 'product-id', name: 'Repo Product', model: 'fledge/old' }] } })
      return
    }
    updates.push({ ...body.payload, endpoint: body.endpoint })
    json(response, 200, { ok: true })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'bot-apply-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_bot_apply', userId: user.id, owner: 'o', name: 'b', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const provider = store.createModelProvider({ id: 'prv_apply', userId: user.id, label: 'Provider', baseUrl: 'https://p.example/v1', keyEnc: 'enc', allowPrivate: false })
    const model = store.createProviderModel({ id: 'pvm_apply', providerId: provider.id, model: 'm', label: 'M' })
    store.setRepoModelSelection(repo.id, [model.id], model.id)
    store.setRepoBotModel(repo.id, 'lead', model.id)
    store.setRepoBotModel(repo.id, 'product', model.id)
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/bot-apply', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'c', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.applyBotModels(repo.id)
    assert.equal(result.updated, 2)
    assert.deepEqual(result.skipped, [])
    assert.equal(updates.length, 2)
    assert.equal(updates.every((entry) => entry.model === 'fledge-prv_apply/pvm_apply'), true)
    assert.equal(updates[0]?.endpoint, 'update-bot')
  } finally {
    store.close()
    await bridge.close()
  }
})

test('bot model assignment updates every role and reports a failed update', async () => {
  let failUpdate = false
  const bridge = await startFakeServer(async (request, response) => {
    const body = (await readBody(request)).toString('utf8')
    const payload = body === '' ? {} : JSON.parse(body) as { endpoint?: string; payload?: { id?: string; model?: string } }
    if (request.url === '/dsh' && payload.endpoint === 'state') {
      return json(response, 200, { ok: true, value: { bots: [
        { id: 'lead', name: 'Repo Lead', model: 'fledge/old' },
        { id: 'dev1', name: 'Repo Dev-1', model: 'fledge/old' },
      ] } })
    }
    if (request.url === '/dsh' && payload.endpoint === 'update-bot') {
      if (failUpdate) return json(response, 502, { error: 'could not reach DSH' })
      return json(response, 200, { ok: true })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'bot-model-health', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_bot_model_health', userId: user.id, owner: 'o', name: 'bm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const provider = store.createModelProvider({ id: 'prv_bm', userId: user.id, label: 'P', baseUrl: 'https://p.example/v1', keyEnc: 'enc', allowPrivate: false })
    const model = store.createProviderModel({ id: 'pvm_bm', providerId: provider.id, model: 'm1', label: 'M1' })
    store.setRepoModelSelection(repo.id, [model.id], model.id)
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/bm', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const ok = await manager.applyBotModels(repo.id)
    assert.equal(ok.updated, 2)
    assert.deepEqual(ok.skipped, [])
    failUpdate = true
    const failed = await manager.applyBotModels(repo.id)
    assert.deepEqual(failed.skipped.sort(), ['dev1', 'lead'])
  } finally {
    store.close()
    await bridge.close()
  }
})

test('healthSweep recovers a failed instance whose bridge and DSH answer again', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 200, { ok: true })
    if (request.url === '/dsh') return json(response, 200, { ok: true, value: { bots: [] } })
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'health-recover', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_recover', userId: user.id, owner: 'o', name: 'hr', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/hr', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'failed', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: 'previous timeout', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.healthSweep()
    assert.equal(result.ready, 1)
    assert.equal(store.getRepoInstance(repo.id)?.status, 'ready')
  } finally {
    store.close()
    await bridge.close()
  }
})

// #1684: a bridge token that is missing or cannot be decrypted is a local
// configuration fault. The container is healthy and `waitForDshState()` fails on
// the same token, so a restart cannot help; without this the sweep restarts the
// same container every ten minutes and leaves only a generic failure row.
test('healthSweep does not restart a container whose bridge token is missing', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 200, { ok: true })
    if (request.url === '/dsh') return json(response, 200, { ok: true, value: { bots: [] } })
    json(response, 404, { message: 'Not Found' })
  })
  const dockerCalls: string[][] = []
  const config = testConfig({ env: 'production', flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config, async (args) => { dockerCalls.push(args); return '' })
  try {
    const user = makeUser(store, { login: 'health-token-missing', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_token_missing', userId: user.id, owner: 'o', name: 'htm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/htm', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: null, bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.healthSweep()
    assert.equal(result.failed, 1)
    assert.deepEqual(dockerCalls, [])
    assert.equal(store.getRepoInstance(repo.id)?.status, 'failed')
    assert.match(store.getRepoInstance(repo.id)?.last_error ?? '', /bridge token/i)
    assert.equal(store.listAudit(20).some((row) => row.action === 'flybot.instance.config_error'), true)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('healthSweep does not restart a container whose bridge token cannot be decrypted', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 200, { ok: true })
    if (request.url === '/dsh') return json(response, 200, { ok: true, value: { bots: [] } })
    json(response, 404, { message: 'Not Found' })
  })
  const dockerCalls: string[][] = []
  const config = testConfig({ env: 'production', flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config, async (args) => { dockerCalls.push(args); return '' })
  // Encrypted under a key this deployment does not hold: the rotation case.
  const foreignKey = Buffer.alloc(32, 7).toString('base64')
  try {
    const user = makeUser(store, { login: 'health-token-foreign', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_token_foreign', userId: user.id, owner: 'o', name: 'htf', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/htf', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', foreignKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.healthSweep()
    assert.equal(result.failed, 1)
    assert.deepEqual(dockerCalls, [])
    assert.equal(store.getRepoInstance(repo.id)?.status, 'failed')
    assert.match(store.getRepoInstance(repo.id)?.last_error ?? '', /decrypt/i)
    assert.equal(store.listAudit(20).some((row) => row.action === 'flybot.instance.config_error'), true)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('a config failure is not retried by the next sweep', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 200, { ok: true })
    if (request.url === '/dsh') return json(response, 200, { ok: true, value: { bots: [] } })
    json(response, 404, { message: 'Not Found' })
  })
  const dockerCalls: string[][] = []
  const config = testConfig({ env: 'production', flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config, async (args) => { dockerCalls.push(args); return '' })
  try {
    const user = makeUser(store, { login: 'health-token-twice', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_token_twice', userId: user.id, owner: 'o', name: 'htt', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/htt', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: null, bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    // The ten-minute restart budget has already elapsed, so only the config
    // classification can keep the second sweep from restarting.
    store.setSetting(`instance_restart:${repo.id}`, new Date(Date.now() - 11 * 60_000).toISOString())
    assert.equal((await manager.healthSweep()).failed, 1)
    assert.equal((await manager.healthSweep()).failed, 1)
    assert.deepEqual(dockerCalls, [])
  } finally {
    store.close()
    await bridge.close()
  }
})

test('a genuinely unhealthy container is still restarted', async () => {
  const bridge = await startFakeServer((request, response) => {
    if (request.url === '/healthz') return json(response, 503, { ok: false })
    if (request.url === '/dsh') return json(response, 200, { ok: true, value: { bots: [] } })
    json(response, 404, { message: 'Not Found' })
  })
  const dockerCalls: string[][] = []
  const config = testConfig({ env: 'production', flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config, async (args) => { dockerCalls.push(args); return '' })
  try {
    const user = makeUser(store, { login: 'health-dead-container', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_health_dead_container', userId: user.id, owner: 'o', name: 'hdc', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/hdc', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1', team_json: null,
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const result = await manager.healthSweep()
    assert.equal(result.ready, 1)
    assert.equal(dockerCalls.some((args) => args[0] === 'restart'), true)
    assert.equal(store.getRepoInstance(repo.id)?.status, 'ready')
    assert.equal(store.listAudit(20).some((row) => row.action === 'flybot.instance.auto_restarted'), true)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('refreshTeam replaces stale session IDs with the live DSH state', async () => {
  const bridge = await startFakeServer(async (request, response) => {
    if (request.url === '/dsh') {
      return json(response, 200, { ok: true, value: { mainBotId: 'chief-new', bots: [
        { id: 'chief-new', name: 'Repo Chief', sessionId: 'chief-new' },
        { id: 'lead-new', name: 'Repo Lead', sessionId: 'lead-new' },
        { id: 'product-new', name: 'Repo Product', sessionId: 'product-new' },
        { id: 'test-new', name: 'Repo Test', sessionId: 'test-new' },
        { id: 'security-new', name: 'Repo Security', sessionId: 'security-new' },
        { id: 'reviewer-new', name: 'Repo Reviewer', sessionId: 'reviewer-new' },
        { id: 'dev1-new', name: 'Repo Dev-1', sessionId: 'dev1-new' },
        { id: 'dev2-new', name: 'Repo Dev-2', sessionId: 'dev2-new' },
      ] } })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'refresh-team', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refresh_team', userId: user.id, owner: 'o', name: 'rt', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/rt', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-old',
      team_json: JSON.stringify({ chief: 'chief-old', lead: 'lead-old', product: 'p-old', test: 't-old', security: 's-old', reviewer: 'r-old', dev1: 'd1-old', dev2: 'd2-old', reviewerScope: 'upstream', team: 'Repo', playbook: 8, playbookHash: 'h' }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    assert.equal(await manager.refreshTeam(repo.id), true)
    const team = parseTeam(store.getRepoInstance(repo.id)?.team_json ?? null)
    assert.equal(team?.chief, 'chief-new')
    assert.equal(team?.reviewer, 'reviewer-new')
    assert.equal(store.getRepoInstance(repo.id)?.chief_session, 'chief-new')
    assert.equal(await manager.refreshTeam(repo.id), false)
  } finally {
    store.close()
    await bridge.close()
  }
})

test('refreshTeam records the Chief bot session id, not the main bot id', async () => {
  const bridge = await startFakeServer(async (request, response) => {
    if (request.url === '/dsh') {
      return json(response, 200, { ok: true, value: { mainBotId: 'bot_1', bots: [
        { id: 'bot_1', name: 'Repo Chief', sessionId: 'sess_1' },
        { id: 'lead-bot', name: 'Repo Lead', sessionId: 'lead-sess' },
        { id: 'product-bot', name: 'Repo Product', sessionId: 'product-sess' },
        { id: 'test-bot', name: 'Repo Test', sessionId: 'test-sess' },
        { id: 'security-bot', name: 'Repo Security', sessionId: 'security-sess' },
        { id: 'reviewer-bot', name: 'Repo Reviewer', sessionId: 'reviewer-sess' },
        { id: 'dev1-bot', name: 'Repo Dev-1', sessionId: 'dev1-sess' },
        { id: 'dev2-bot', name: 'Repo Dev-2', sessionId: 'dev2-sess' },
      ] } })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'refresh-chief-session', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refresh_chief_session', userId: user.id, owner: 'o', name: 'rcs', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/rcs', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-old',
      team_json: JSON.stringify({ chief: 'chief-old', lead: 'lead-old', product: 'p-old', test: 't-old', security: 's-old', reviewer: 'r-old', dev1: 'd1-old', dev2: 'd2-old', reviewerScope: 'upstream', team: 'Repo', playbook: 8, playbookHash: 'h' }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    assert.equal(await manager.refreshTeam(repo.id), true)
    const row = store.getRepoInstance(repo.id)
    const team = parseTeam(row?.team_json ?? null)
    assert.equal(team?.chief, 'sess_1')
    assert.notEqual(team?.chief, 'bot_1')
    assert.equal(row?.chief_session, 'sess_1')
    assert.equal(team?.lead, 'lead-sess')
  } finally {
    store.close()
    await bridge.close()
  }
})

test('refreshTeam keeps the stored Chief session when mainBotId is absent', async () => {
  const bridge = await startFakeServer(async (request, response) => {
    if (request.url === '/dsh') {
      return json(response, 200, { ok: true, value: { bots: [
        { id: 'bot_1', name: 'Repo Chief', sessionId: 'sess_1' },
        { id: 'lead-bot', name: 'Repo Lead', sessionId: 'lead-sess' },
        { id: 'product-bot', name: 'Repo Product', sessionId: 'product-sess' },
        { id: 'test-bot', name: 'Repo Test', sessionId: 'test-sess' },
        { id: 'security-bot', name: 'Repo Security', sessionId: 'security-sess' },
        { id: 'reviewer-bot', name: 'Repo Reviewer', sessionId: 'reviewer-sess' },
        { id: 'dev1-bot', name: 'Repo Dev-1', sessionId: 'dev1-sess' },
        { id: 'dev2-bot', name: 'Repo Dev-2', sessionId: 'dev2-sess' },
      ] } })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  try {
    const user = makeUser(store, { login: 'refresh-chief-missing-main', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refresh_chief_missing_main', userId: user.id, owner: 'o', name: 'rcm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/rcm', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-keep',
      team_json: JSON.stringify({ chief: 'chief-keep', lead: 'lead-old', product: 'p-old', test: 't-old', security: 's-old', reviewer: 'r-old', dev1: 'd1-old', dev2: 'd2-old', reviewerScope: 'upstream', team: 'Repo', playbook: 8, playbookHash: 'h' }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    assert.equal(await manager.refreshTeam(repo.id), true)
    const row = store.getRepoInstance(repo.id)
    const team = parseTeam(row?.team_json ?? null)
    assert.equal(team?.chief, 'chief-keep')
    assert.equal(row?.chief_session, 'chief-keep')
    assert.equal(team?.lead, 'lead-sess')
  } finally {
    store.close()
    await bridge.close()
  }
})

test('refreshTeam keeps the stored Chief session and warns when the main bot has no session id', async () => {
  const bridge = await startFakeServer(async (request, response) => {
    if (request.url === '/dsh') {
      return json(response, 200, { ok: true, value: { mainBotId: 'bot_1', bots: [
        { id: 'bot_1', name: 'Repo Chief' },
        { id: 'lead-bot', name: 'Repo Lead', sessionId: 'lead-sess' },
        { id: 'product-bot', name: 'Repo Product', sessionId: 'product-sess' },
        { id: 'test-bot', name: 'Repo Test', sessionId: 'test-sess' },
        { id: 'security-bot', name: 'Repo Security', sessionId: 'security-sess' },
        { id: 'reviewer-bot', name: 'Repo Reviewer', sessionId: 'reviewer-sess' },
        { id: 'dev1-bot', name: 'Repo Dev-1', sessionId: 'dev1-sess' },
        { id: 'dev2-bot', name: 'Repo Dev-2', sessionId: 'dev2-sess' },
      ] } })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const manager = new InstanceManager(store, config)
  const lines: string[] = []
  const stdout = process.stdout.write
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    lines.push(text)
    return (stdout as unknown as (this: NodeJS.WriteStream, value: string | Uint8Array, ...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest)
  }) as unknown as typeof process.stdout.write
  try {
    const user = makeUser(store, { login: 'refresh-chief-no-session', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_refresh_chief_no_session', userId: user.id, owner: 'o', name: 'rcn', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/rcn', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-keep',
      team_json: JSON.stringify({ chief: 'chief-keep', lead: 'lead-old', product: 'p-old', test: 't-old', security: 's-old', reviewer: 'r-old', dev1: 'd1-old', dev2: 'd2-old', reviewerScope: 'upstream', team: 'Repo', playbook: 8, playbookHash: 'h' }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    assert.equal(await manager.refreshTeam(repo.id), true)
    const row = store.getRepoInstance(repo.id)
    const team = parseTeam(row?.team_json ?? null)
    assert.equal(team?.chief, 'chief-keep')
    assert.equal(row?.chief_session, 'chief-keep')
    assert.equal(team?.lead, 'lead-sess')
    assert.match(lines.join(''), /"level":"warn".*chief.*session/i)
  } finally {
    process.stdout.write = stdout
    store.close()
    await bridge.close()
  }
})

test('a stale DSH team lock is removed before a container restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-dsh-lock-'))
  try {
    mkdirSync(join(dir, 'bot'), { recursive: true })
    const lock = join(dir, 'bot', 'state.lock')
    writeFileSync(lock, '{"pid":33}')
    assert.equal(existsSync(lock), true)
    clearStaleDshLock(dir)
    assert.equal(existsSync(lock), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
