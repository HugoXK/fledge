import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { RepoRow, UserRow } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

type Built = Awaited<ReturnType<typeof buildApp>>
let tokenSeq = 0

function makeRepo(store: Store, userId: string, name: string): RepoRow {
  return store.createRepo({ id: `repo_${name}`, userId, owner: 'acme', name, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60 })
}

function mint(store: Store, user: UserRow, scope: string, name = scope, expiresAt: string | null = null): string {
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({ id: `tok_mcp_${(tokenSeq += 1)}`, userId: user.id, kind: 'pat', name, tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), repoId: null, scope, expiresAt })
  return raw
}

function seed(store: Store, repo: RepoRow, user: UserRow, id: string, createdAt: string): void {
  store.createJob({ id, repoId: repo.id, userId: user.id, trigger: 'manual', goal: id, callbackHash: 'h', platformTokenHash: 'p', createdAt })
  store.updateJob(id, { status: 'succeeded', finished_at: createdAt, pr_url: 'https://github.com/acme/demo/pull/1', issue_url: 'https://github.com/acme/demo/issues/2', review_score: 91, cost_usd: 0.25 })
}

async function setup() {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'mcp-owner', status: 'approved' })
  const other = makeUser(store, { login: 'mcp-other', status: 'approved' })
  const repo = makeRepo(store, user.id, 'mcp-demo')
  const otherRepo = makeRepo(store, other.id, 'mcp-other')
  return { built, store, user, other, repo, otherRepo }
}

function post(built: Built, raw: string | undefined, payload: unknown) {
  const headers = { 'content-type': 'application/json', ...(raw === undefined ? {} : { authorization: `Bearer ${raw}` }) }
  return built.app.inject({ method: 'POST', url: '/mcp', headers, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) })
}

const rpc = (built: Built, raw: string | undefined, method: string, params?: unknown, id: number | string = 1) =>
  post(built, raw, { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
const call = (built: Built, raw: string, name: string, args?: Record<string, unknown>) =>
  rpc(built, raw, 'tools/call', { name, ...(args === undefined ? {} : { arguments: args }) })
const body = (response: { json: () => unknown }) => response.json() as Record<string, unknown>
const apiErrorType = (response: { json: () => unknown }) => ((body(response).error ?? {}) as { type?: string }).type
const rpcErrorCode = (response: { json: () => unknown }) => ((body(response).error ?? {}) as { code?: number }).code
const resultOf = (response: { json: () => unknown }) => (body(response).result ?? {}) as { content?: Array<{ text?: string }>; isError?: boolean }
const toolText = (response: { json: () => unknown }) => resultOf(response).content?.[0]?.text ?? ''
const pageOf = (response: { json: () => unknown }) => JSON.parse(toolText(response)) as { data: Array<Record<string, unknown>>; next_cursor: string | null }

test('POST /mcp requires jobs:read and speaks stateless JSON-RPC', async () => {
  const { built, store, user } = await setup()
  try {
    const missing = await rpc(built, undefined, 'initialize')
    assert.equal(missing.statusCode, 401)
    assert.equal(apiErrorType(missing), 'invalid_api_key')

    const gatewayRaw = mint(store, user, 'gateway', 'mcp-gateway')
    const gateway = await rpc(built, gatewayRaw, 'initialize')
    assert.equal(gateway.statusCode, 403)
    assert.equal(apiErrorType(gateway), 'insufficient_scope')
    assert.equal(store.listApiTokens(user.id).find((row) => row.name === 'mcp-gateway')?.last_used_at, null)
    assert.equal(store.listAudit(100).filter((row) => row.action === 'mcp.tool_call').length, 0)

    const revokedRaw = mint(store, user, 'jobs:read', 'mcp-revoked')
    store.revokeApiToken(store.listApiTokens(user.id).find((row) => row.name === 'mcp-revoked')!.id, user.id)
    assert.equal((await rpc(built, revokedRaw, 'initialize')).statusCode, 401)
    const expiredRaw = mint(store, user, 'jobs:read', 'mcp-expired', '2020-01-01T00:00:00.000Z')
    assert.equal((await rpc(built, expiredRaw, 'initialize')).statusCode, 401)
    assert.equal(store.listAudit(100).filter((row) => row.action === 'mcp.tool_call').length, 0)

    const raw = mint(store, user, 'jobs:read', 'mcp-reader')
    const init = await rpc(built, raw, 'initialize')
    const initBody = body(init)
    const initResult = initBody.result as { protocolVersion: string; capabilities: { tools: unknown }; serverInfo: { name: string; version: string } }
    assert.equal(init.statusCode, 200)
    assert.equal(initBody.jsonrpc, '2.0')
    assert.equal(initBody.id, 1)
    assert.equal(initResult.protocolVersion, '2025-03-26')
    assert.deepEqual(initResult.capabilities.tools, {})
    assert.equal(initResult.serverInfo.name, 'fledge')
    assert.equal(typeof initResult.serverInfo.version, 'string')

    const initialized = await post(built, raw, { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(initialized.statusCode, 202)
    assert.equal(initialized.body, '')
    assert.deepEqual((await rpc(built, raw, 'ping', undefined, 'ping-1')).json(), { jsonrpc: '2.0', id: 'ping-1', result: {} })
    const unknown = await rpc(built, raw, 'no/such', undefined, 7)
    assert.equal(rpcErrorCode(unknown), -32601)
    assert.equal(body(unknown).id, 7)
    const malformed = await post(built, raw, '{')
    assert.equal(rpcErrorCode(malformed), -32700)
    assert.equal(body(malformed).id, null)
    assert.equal(rpcErrorCode(await post(built, raw, '[]')), -32600)
    assert.equal(rpcErrorCode(await post(built, raw, { jsonrpc: '2.0', id: 3 })), -32600)
    assert.equal(rpcErrorCode(await post(built, raw, { jsonrpc: '1.0', id: 4, method: 'ping' })), -32600)
  } finally {
    await built.close()
  }
})

test('POST /mcp is rate-limited in its own bucket', async () => {
  const { built, store, user } = await setup()
  try {
    const raw = mint(store, user, 'jobs:read')
    for (let i = 0; i < 120; i += 1) assert.equal((await rpc(built, raw, 'ping')).statusCode, 200)
    const refused = await rpc(built, raw, 'ping')
    assert.equal(refused.statusCode, 429)
    assert.equal(apiErrorType(refused), 'rate_limited')
    const jobs = await built.app.inject({ method: 'GET', url: '/api/v1/jobs', headers: { authorization: `Bearer ${raw}` } })
    assert.equal(jobs.statusCode, 200)
  } finally {
    await built.close()
  }
})

test('tools/list and list_jobs expose only the caller jobs with stable keyset pages', async () => {
  const { built, store, user, other, repo, otherRepo } = await setup()
  try {
    seed(store, repo, user, 'job_mcp_a', '2026-11-15T01:00:00.000Z')
    seed(store, repo, user, 'job_mcp_b', '2026-11-15T02:00:00.000Z')
    seed(store, repo, user, 'job_mcp_c', '2026-11-15T03:00:00.000Z')
    seed(store, otherRepo, other, 'job_mcp_other', '2026-11-15T04:00:00.000Z')
    const raw = mint(store, user, 'jobs:read')

    const tools = (body(await rpc(built, raw, 'tools/list')).result as { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }).tools
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['enqueue_job', 'get_openapi', 'list_jobs'])
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string')
      assert.equal(typeof tool.inputSchema, 'object')
      assert.notEqual(tool.inputSchema, null)
    }
    const listJobs = tools.find((tool) => tool.name === 'list_jobs')!
    assert.equal(listJobs.inputSchema.additionalProperties, false)
    assert.deepEqual(Object.keys(listJobs.inputSchema.properties as Record<string, unknown>).sort(), ['cursor', 'limit'])
    assert.deepEqual(tools.find((tool) => tool.name === 'get_openapi')?.inputSchema, {})

    const first = pageOf(await call(built, raw, 'list_jobs', { limit: 2 }))
    assert.deepEqual(first.data.map((row) => row.id), ['job_mcp_c', 'job_mcp_b'])
    assert.equal(first.next_cursor, 'job_mcp_b')
    assert.deepEqual(Object.keys(first.data[0] ?? {}).sort(), ['costUsd', 'createdAt', 'finishedAt', 'id', 'issueUrl', 'kind', 'prUrl', 'repo', 'reviewScore', 'status'].sort())
    assert.equal(first.data[0]?.repo, repo.id)
    assert.equal(first.data[0]?.costUsd, 0.25)
    assert.equal(first.data[0]?.reviewScore, 91)

    const second = pageOf(await call(built, raw, 'list_jobs', { limit: 2, cursor: first.next_cursor }))
    assert.deepEqual(second.data.map((row) => row.id), ['job_mcp_a'])
    assert.equal(second.next_cursor, null)

    const all = await call(built, raw, 'list_jobs')
    const allText = toolText(all)
    assert.deepEqual(JSON.parse(allText).data.map((row: { id: string }) => row.id), ['job_mcp_c', 'job_mcp_b', 'job_mcp_a'])
    for (const forbidden of ['callback_hash', 'token_hash', 'platform_token', 'email', 'job_mcp_other']) {
      assert.equal(allText.includes(forbidden), false, `response must not carry ${forbidden}`)
    }

    for (const cursor of ['job_mcp_other', 'job_mcp_missing']) {
      const result = resultOf(await call(built, raw, 'list_jobs', { cursor }))
      assert.equal(result.isError, true)
      assert.equal((JSON.parse(result.content?.[0]?.text ?? '') as { error: { type: string } }).error.type, 'invalid_cursor')
    }
    assert.equal(store.listAudit(50).filter((row) => row.action === 'mcp.tool_call' && row.detail === 'list_jobs invalid_cursor').length >= 1, true)
  } finally {
    await built.close()
  }
})

test('tools/call returns the OpenAPI document, audits a call and refuses bad tools or arguments', async () => {
  const { built, store, user } = await setup()
  try {
    const raw = mint(store, user, 'jobs:read')
    assert.deepEqual(JSON.parse(toolText(await call(built, raw, 'get_openapi'))), JSON.parse((await built.app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).body))

    const before = store.listAudit(100).filter((row) => row.action === 'mcp.tool_call').length
    await call(built, raw, 'list_jobs', { limit: 1 })
    const audits = store.listAudit(100).filter((row) => row.action === 'mcp.tool_call')
    assert.equal(audits.length, before + 1)
    assert.equal(audits[0]?.detail, 'list_jobs ok')
    assert.equal(audits[0]?.user_id, user.id)

    assert.equal(rpcErrorCode(await call(built, raw, 'no_such_tool')), -32602)
    assert.equal(rpcErrorCode(await call(built, raw, 'list_jobs', { limit: 0 })), -32602)
    const withAudits = store.listAudit(100).filter((row) => row.action === 'mcp.tool_call').length
    assert.equal((await call(built, 'not-a-token', 'list_jobs')).statusCode, 401)
    assert.equal(store.listAudit(100).filter((row) => row.action === 'mcp.tool_call').length, withAudits)
  } finally {
    await built.close()
  }
})

test('enqueue_job is listed for jobs:write and refuses a jobs:read token', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const read = mint(store, user, 'jobs:read')
    const write = mint(store, user, 'jobs:write')
    const listed = await rpc(built, write, 'tools/list')
    assert.equal(listed.statusCode, 200)
    const tools = (((body(listed).result ?? {}) as { tools?: Array<{ name?: string }> }).tools ?? [])
    assert.ok(tools.some((tool) => tool.name === 'enqueue_job'))

    const denied = await call(built, read, 'enqueue_job', { repoId: repo.id, kind: 'iterate', idempotencyKey: 'read-key' })
    assert.equal(denied.statusCode, 200)
    assert.equal(resultOf(denied).isError, true)
    assert.equal((JSON.parse(toolText(denied)) as { error: { type: string } }).error.type, 'insufficient_scope')
    const audits = store.listAudit(100).filter((row) => row.action === 'mcp.tool_call' && row.detail === 'enqueue_job insufficient_scope')
    assert.equal(audits.length, 1)

    const reverse = await call(built, write, 'list_jobs')
    assert.equal(resultOf(reverse).isError, true)
    assert.equal((JSON.parse(toolText(reverse)) as { error: { type: string } }).error.type, 'insufficient_scope')
    assert.equal(store.listAudit(100).filter((row) => row.action === 'mcp.tool_call' && row.detail === 'list_jobs insufficient_scope').length, 1)
  } finally {
    await built.close()
  }
})

test('enqueue_job creates one guarded job, replays, and refuses conflicts, bad input and disabled repos', async () => {
  const { built, store, user, repo, otherRepo } = await setup()
  try {
    const write = mint(store, user, 'jobs:write')
    const first = await call(built, write, 'enqueue_job', { repoId: repo.id, kind: 'iterate', goal: 'fix the parser change', priority: 40, idempotencyKey: 'create-one' })
    assert.equal(first.statusCode, 200)
    assert.notEqual(resultOf(first).isError, true)
    const firstText = JSON.parse(toolText(first)) as { jobId: string }
    assert.match(firstText.jobId, /^job_/)
    assert.deepEqual(Object.keys(firstText), ['jobId'])
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)
    const row = store.getJob(firstText.jobId)!
    assert.equal(row.kind, 'iterate')
    assert.equal(row.goal, 'fix the parser change')
    assert.equal(row.priority, 40)
    assert.equal(row.user_id, user.id)
    assert.equal(row.repo_id, repo.id)
    assert.equal(store.listAudit(100).filter((audit) => audit.action === 'mcp.tool_call' && audit.detail === 'enqueue_job ok').length, 1)

    const replay = await call(built, write, 'enqueue_job', { idempotencyKey: 'create-one', priority: 40, goal: 'fix the parser change', kind: 'iterate', repoId: repo.id })
    assert.equal((JSON.parse(toolText(replay)) as { jobId: string }).jobId, firstText.jobId)
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)

    const conflict = await call(built, write, 'enqueue_job', { repoId: repo.id, kind: 'iterate', goal: 'different', idempotencyKey: 'create-one' })
    assert.equal(resultOf(conflict).isError, true)
    assert.equal((JSON.parse(toolText(conflict)) as { error: { type: string } }).error.type, 'idempotency_conflict')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)
    assert.equal(store.listAudit(100).filter((audit) => audit.action === 'mcp.tool_call' && audit.detail === 'enqueue_job idempotency_conflict').length, 1)

    for (const repoId of ['repo_missing', otherRepo.id]) {
      const missing = await call(built, write, 'enqueue_job', { repoId, kind: 'iterate', idempotencyKey: `missing-${repoId}` })
      assert.equal(resultOf(missing).isError, true)
      assert.equal((JSON.parse(toolText(missing)) as { error: { type: string } }).error.type, 'project_not_found')
    }
    assert.equal(store.countJobs(), 1)

    const invalid: Array<Record<string, unknown>> = [
      { kind: 'iterate', idempotencyKey: 'bad-repo-missing' },
      { repoId: repo.id, kind: 'iterate' },
      { repoId: repo.id, kind: 'iterate', idempotencyKey: '   ' },
      { repoId: repo.id, kind: 'iterate', idempotencyKey: 'k'.repeat(201) },
      { repoId: repo.id, kind: 'iterate', idempotencyKey: 'bad-extra', branch: 'main' },
      { repoId: repo.id, kind: 'deploy', idempotencyKey: 'bad-kind' },
      { repoId: repo.id, kind: 'iterate', idempotencyKey: 'bad-priority', priority: 101 },
      { repoId: repo.id, kind: 'iterate', idempotencyKey: 'bad-goal', goal: 5 },
    ]
    for (const args of invalid) assert.equal(rpcErrorCode(await call(built, write, 'enqueue_job', args)), -32602)
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)
    assert.equal(store.listAudit(100).filter((audit) => audit.action === 'mcp.tool_call' && audit.detail === 'enqueue_job invalid_params').length, invalid.length)

    const disabled = makeRepo(store, user.id, 'mcp-disabled')
    store.updateRepo(disabled.id, { enabled: 0 })
    const refused = await call(built, write, 'enqueue_job', { repoId: disabled.id, kind: 'iterate', goal: 'disabled check', idempotencyKey: 'disabled-repo' })
    assert.equal(resultOf(refused).isError, true)
    const refusedError = (JSON.parse(toolText(refused)) as { error: { type: string; code?: string } }).error
    assert.equal(refusedError.type, 'task_not_queued')
    assert.equal(refusedError.code, 'REPO_DISABLED')
    assert.equal(store.listJobsForRepo(disabled.id, 10).length, 0)
    assert.equal(store.listAudit(100).filter((audit) => audit.action === 'mcp.tool_call' && audit.detail === 'enqueue_job task_not_queued').length, 1)
  } finally {
    await built.close()
  }
})
