import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { RepoRow, UserRow } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #2152: the enqueue half of the public API v1. The route, the token scope,
// the management command replay, the ownership check and the error envelope are
// all driven through buildApp + inject with an in-memory store and MockRunner.

type Built = Awaited<ReturnType<typeof buildApp>>

let tokenSeq = 0

function makeRepo(store: Store, userId: string, name: string): RepoRow {
  return store.createRepo({
    id: `repo_${name}`,
    userId,
    owner: 'acme',
    name,
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 60,
  })
}

function mintToken(store: Store, user: UserRow, scope: string, options: { name?: string; expiresAt?: string | null } = {}): string {
  const raw = `flg_${randomToken(32)}`
  const name = options.name ?? scope
  store.createApiToken({
    id: `tok_write_${(tokenSeq += 1)}`,
    userId: user.id,
    kind: 'pat',
    name,
    tokenHash: sha256Hex(raw),
    prefix: raw.slice(0, 8),
    repoId: null,
    scope,
    expiresAt: options.expiresAt ?? null,
  })
  return raw
}

async function setup(): Promise<{ built: Built; store: Store; user: UserRow; repo: RepoRow }> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'api-writer', status: 'approved' })
  const repo = makeRepo(store, user.id, 'writer-demo')
  return { built, store, user, repo }
}

async function postJob(built: Built, raw: string | undefined, payload: unknown, key?: string, remoteAddress?: string): Promise<{ statusCode: number; json: () => unknown }> {
  const headers: Record<string, string> = {}
  if (raw !== undefined) headers.authorization = `Bearer ${raw}`
  if (key !== undefined) headers['idempotency-key'] = key
  return built.app.inject({ method: 'POST', url: '/api/v1/jobs', headers, payload: payload as never, ...(remoteAddress === undefined ? {} : { remoteAddress }) })
}

function body(repoId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { repoId, kind: 'iterate', goal: 'fix the flaky test', ...extra }
}

function assertError(response: { statusCode: number; json: () => unknown }, status: number, type: string): Record<string, unknown> {
  assert.equal(response.statusCode, status)
  const parsed = response.json() as { error?: Record<string, unknown> }
  assert.equal(parsed.error?.type, type)
  assert.equal(typeof parsed.error?.message, 'string')
  return parsed.error ?? {}
}

test('POST /api/v1/jobs requires jobs:write and keeps the three auth answers', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const write = mintToken(store, user, 'jobs:write', { name: 'writer' })
    const read = mintToken(store, user, 'jobs:read', { name: 'reader' })
    const gateway = mintToken(store, user, 'gateway', { name: 'gateway' })
    const revoked = mintToken(store, user, 'jobs:write', { name: 'revoked' })
    store.revokeApiToken(store.listApiTokens(user.id).find((row) => row.name === 'revoked')!.id, user.id)
    const expired = mintToken(store, user, 'jobs:write', { name: 'expired', expiresAt: '2020-01-01T00:00:00.000Z' })

    assertError(await postJob(built, read, body(repo.id), 'auth-read'), 403, 'insufficient_scope')
    assertError(await postJob(built, gateway, body(repo.id), 'auth-gateway'), 403, 'insufficient_scope')
    assertError(await postJob(built, undefined, body(repo.id), 'auth-missing'), 401, 'invalid_api_key')
    assertError(await postJob(built, revoked, body(repo.id), 'auth-revoked'), 401, 'invalid_api_key')
    assertError(await postJob(built, expired, body(repo.id), 'auth-expired'), 401, 'invalid_api_key')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 0)

    const ok = await postJob(built, write, body(repo.id), 'auth-write')
    assert.equal(ok.statusCode, 200)
    const created = ok.json() as { jobId?: string }
    assert.match(created.jobId ?? '', /^job_/)
    assert.deepEqual(Object.keys(created), ['jobId'])
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs enqueues one job for the token user with the requested kind and goal', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    const response = await postJob(built, raw, { repoId: repo.id, kind: 'iterate', goal: 'fix the parser change', priority: 40 }, 'create-one')
    assert.equal(response.statusCode, 200)
    const { jobId } = response.json() as { jobId: string }
    const rows = store.listJobsForRepo(repo.id, 10)
    assert.equal(rows.length, 1)
    const row = store.getJob(jobId)!
    assert.equal(row.kind, 'iterate')
    assert.equal(row.goal, 'fix the parser change')
    assert.equal(row.user_id, user.id)
    assert.equal(row.repo_id, repo.id)
    assert.equal(row.priority, 40)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs replays the same key and body and conflicts on a different body', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    const first = await postJob(built, raw, body(repo.id, { goal: 'alpha' }), 'replay-key')
    assert.equal(first.statusCode, 200)
    const firstId = (first.json() as { jobId: string }).jobId

    // Same canonical body, different key order: the request hash must not depend on it.
    const replay = await postJob(built, raw, { goal: 'alpha', kind: 'iterate', repoId: repo.id }, 'replay-key')
    assert.equal(replay.statusCode, 200)
    assert.equal((replay.json() as { jobId: string }).jobId, firstId)
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)

    const conflict = await postJob(built, raw, body(repo.id, { goal: 'beta' }), 'replay-key')
    assertError(conflict, 409, 'idempotency_conflict')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 1)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs validates the key, JSON body, fields and field types with invalid_request', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    const cases: Array<{ name: string; payload: unknown; key?: string }> = [
      { name: 'missing key', payload: body(repo.id) },
      { name: 'blank key', payload: body(repo.id), key: '   ' },
      { name: 'long key', payload: body(repo.id), key: 'k'.repeat(201) },
      { name: 'array body', payload: [body(repo.id)], key: 'bad-array' },
      { name: 'null body', payload: null, key: 'bad-null' },
      { name: 'empty object', payload: {}, key: 'bad-empty' },
      { name: 'missing repoId', payload: { kind: 'iterate' }, key: 'bad-repo-missing' },
      { name: 'wrong repoId type', payload: { repoId: 7, kind: 'iterate' }, key: 'bad-repo-type' },
      { name: 'missing kind', payload: { repoId: repo.id }, key: 'bad-kind-missing' },
      { name: 'unknown kind', payload: { repoId: repo.id, kind: 'deploy' }, key: 'bad-kind' },
      { name: 'unknown field', payload: body(repo.id, { branch: 'main' }), key: 'bad-extra' },
      { name: 'fractional priority', payload: body(repo.id, { priority: 1.5 }), key: 'bad-priority-fraction' },
      { name: 'high priority', payload: body(repo.id, { priority: 101 }), key: 'bad-priority-high' },
      { name: 'negative priority', payload: body(repo.id, { priority: -1 }), key: 'bad-priority-low' },
      { name: 'string priority', payload: body(repo.id, { priority: '10' }), key: 'bad-priority-type' },
      { name: 'numeric goal', payload: body(repo.id, { goal: 5 }), key: 'bad-goal' },
      { name: 'numeric prUrl', payload: body(repo.id, { prUrl: 5 }), key: 'bad-pr' },
      { name: 'boolean workItemId', payload: body(repo.id, { workItemId: true }), key: 'bad-item' },
    ]
    for (const entry of cases) {
      assertError(await postJob(built, raw, entry.payload, entry.key), 400, 'invalid_request')
    }

    const malformed = await built.app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      headers: { authorization: `Bearer ${raw}`, 'idempotency-key': 'bad-json', 'content-type': 'application/json' },
      payload: '{"repoId":',
    })
    assertError(malformed, 400, 'invalid_request')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 0)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs answers 404 project_not_found for a missing or foreign repository', async () => {
  const { built, store, user: alice, repo: aliceRepo } = await setup()
  try {
    const bob = makeUser(store, { login: 'api-other', status: 'approved' })
    makeRepo(store, bob.id, 'other-demo')
    const aliceToken = mintToken(store, alice, 'jobs:write', { name: 'alice-write' })
    const bobToken = mintToken(store, bob, 'jobs:write', { name: 'bob-write' })

    assertError(await postJob(built, aliceToken, body('repo_missing'), 'missing-repo'), 404, 'project_not_found')
    assertError(await postJob(built, bobToken, body(aliceRepo.id), 'foreign-repo'), 404, 'project_not_found')
    assert.equal(store.listJobsForRepo(aliceRepo.id, 10).length, 0)
    assert.equal(store.countJobs(), 0)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs maps an admission refusal to 409 task_not_queued with the original code', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    store.updateRepo(repo.id, { enabled: 0 })
    const refused = await postJob(built, raw, body(repo.id), 'disabled-repo')
    const error = assertError(refused, 409, 'task_not_queued')
    assert.equal(error.code, 'REPO_DISABLED')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 0)

    // A failed command replays its refusal under the same key and creates nothing.
    const replay = await postJob(built, raw, body(repo.id), 'disabled-repo')
    const replayError = assertError(replay, 409, 'task_not_queued')
    assert.equal(replayError.code, 'REPO_DISABLED')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 0)
  } finally {
    await built.close()
  }
})

test('POST /api/v1/jobs has its own rate-limit bucket and answers 429 rate_limited', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const write = mintToken(store, user, 'jobs:write', { name: 'rate-write' })
    const read = mintToken(store, user, 'jobs:read', { name: 'rate-read' })
    for (let i = 0; i < 120; i += 1) {
      const response = await postJob(built, undefined, body(repo.id), 'rate-key', '203.0.113.40')
      assert.equal(response.statusCode, 401, `request ${i + 1} was throttled before the limit`)
    }
    const refused = await postJob(built, write, body(repo.id), 'rate-key', '203.0.113.40')
    assertError(refused, 429, 'rate_limited')
    const readOk = await built.app.inject({ method: 'GET', url: '/api/v1/jobs', headers: { authorization: `Bearer ${read}` }, remoteAddress: '203.0.113.40' })
    assert.equal(readOk.statusCode, 200, 'the read route keeps its own bucket')
    assert.equal(store.listJobsForRepo(repo.id, 10).length, 0)
  } finally {
    await built.close()
  }
})

test('the settings token form offers jobs:write, mints it, and refuses an arbitrary scope', async () => {
  const { built, store, user } = await setup()
  try {
    const session = sessionFor(built, user)
    const page = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie: session.cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /<option value="jobs:write"/)

    const created = await built.app.inject({
      method: 'POST',
      url: '/settings/tokens',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, name: 'api-writer', scope: 'jobs:write', expiryDays: '30' }),
    })
    assert.equal(created.statusCode, 200)
    const token = store.listApiTokens(user.id).find((row) => row.name === 'api-writer')
    assert.equal(token?.scope, 'jobs:write')
    assert.ok(token?.expires_at !== null)

    const refused = await built.app.inject({
      method: 'POST',
      url: '/settings/tokens',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, name: 'bad-scope', scope: 'jobs:admin', expiryDays: '30' }),
    })
    assert.equal(refused.statusCode, 302)
    assert.ok(flashOf(refused)?.error)
    assert.equal(store.listApiTokens(user.id).find((row) => row.name === 'bad-scope'), undefined)
  } finally {
    await built.close()
  }
})
