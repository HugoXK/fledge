import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

// #2153: the control half of the public API v1 — pause, resume and cancel.
// Every route is driven through buildApp + inject with an in-memory store and
// capture runner: auth, validation, ownership, replay, refusal and rate limits.

type Built = Awaited<ReturnType<typeof buildApp>>
type Action = 'pause' | 'resume' | 'cancel'
const ACTIONS: Action[] = ['pause', 'resume', 'cancel']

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
  store.createApiToken({
    id: `tok_control_${(tokenSeq += 1)}`,
    userId: user.id,
    kind: 'pat',
    name: options.name ?? scope,
    tokenHash: sha256Hex(raw),
    prefix: raw.slice(0, 8),
    repoId: null,
    scope,
    expiresAt: options.expiresAt ?? null,
  })
  return raw
}

function makeJob(store: Store, repo: RepoRow, user: UserRow, id: string, status: 'queued' | 'paused' | 'succeeded' = 'queued'): JobRow {
  store.createJob({
    id,
    repoId: repo.id,
    userId: user.id,
    trigger: 'manual',
    goal: 'job control test',
    callbackHash: 'x',
    platformTokenHash: 'x',
    kind: 'iterate',
    priority: 50,
  })
  if (status === 'paused') store.updateJob(id, { status: 'paused' })
  if (status === 'succeeded') store.updateJob(id, { status: 'succeeded', finished_at: '2026-01-01T00:00:00.000Z' })
  return store.getJob(id)!
}

async function setup(): Promise<{ built: Built; store: Store; user: UserRow; repo: RepoRow }> {
  const store = new Store(':memory:')
  // A runner that leaves the job running keeps a resumed job active until the
  // test cancels it; the mock runner would finish it on its own timer.
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: { name: 'capture', async run() { return { status: 'running' as const } } }, startScheduler: false })
  const user = makeUser(store, { login: 'api-control', status: 'approved' })
  const repo = makeRepo(store, user.id, 'control-demo')
  return { built, store, user, repo }
}

type ControlOptions = { payload?: unknown; rawPayload?: string; key?: string; contentType?: string; remoteAddress?: string }

async function control(built: Built, action: Action, raw: string | undefined, id: string, options: ControlOptions = {}): Promise<{ statusCode: number; json: () => unknown }> {
  const headers: Record<string, string> = {}
  if (raw !== undefined) headers.authorization = `Bearer ${raw}`
  if (options.key !== undefined) headers['idempotency-key'] = options.key
  if (options.contentType !== undefined) headers['content-type'] = options.contentType
  const body = options.rawPayload !== undefined ? { payload: options.rawPayload } : options.payload !== undefined ? { payload: options.payload as never } : {}
  return built.app.inject({
    method: 'POST',
    url: `/api/v1/jobs/${id}/${action}`,
    headers,
    ...body,
    ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
  })
}

function assertError(response: { statusCode: number; json: () => unknown }, status: number, type: string): Record<string, unknown> {
  assert.equal(response.statusCode, status)
  const parsed = response.json() as { error?: Record<string, unknown> }
  assert.equal(parsed.error?.type, type)
  assert.equal(typeof parsed.error?.message, 'string')
  return parsed.error ?? {}
}

test('the three job-control routes require jobs:write and keep the three auth answers', async () => {
  const { built, store, user } = await setup()
  try {
    const write = mintToken(store, user, 'jobs:write', { name: 'control-writer' })
    const read = mintToken(store, user, 'jobs:read', { name: 'control-reader' })
    const gateway = mintToken(store, user, 'gateway', { name: 'control-gateway' })
    const revoked = mintToken(store, user, 'jobs:write', { name: 'control-revoked' })
    store.revokeApiToken(store.listApiTokens(user.id).find((row) => row.name === 'control-revoked')!.id, user.id)
    const expired = mintToken(store, user, 'jobs:write', { name: 'control-expired', expiresAt: '2020-01-01T00:00:00.000Z' })

    for (const action of ACTIONS) {
      assertError(await control(built, action, read, 'job_missing', { key: `auth-read-${action}` }), 403, 'insufficient_scope')
      assertError(await control(built, action, gateway, 'job_missing', { key: `auth-gateway-${action}` }), 403, 'insufficient_scope')
      assertError(await control(built, action, undefined, 'job_missing', { key: `auth-missing-${action}` }), 401, 'invalid_api_key')
      assertError(await control(built, action, revoked, 'job_missing', { key: `auth-revoked-${action}` }), 401, 'invalid_api_key')
      assertError(await control(built, action, expired, 'job_missing', { key: `auth-expired-${action}` }), 401, 'invalid_api_key')
      // Passing auth reaches the ownership check; the missing job is the 404.
      assertError(await control(built, action, write, 'job_missing', { key: `auth-write-${action}` }), 404, 'job_not_found')
    }
  } finally {
    await built.close()
  }
})

test('the three job-control routes validate the key, JSON body and fields with invalid_request', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    const job = makeJob(store, repo, user, 'job_validate')
    const baseline = store.revisionOf('job', job.id)

    for (const action of ACTIONS) {
      assertError(await control(built, action, raw, job.id), 400, 'invalid_request')
      assertError(await control(built, action, raw, job.id, { key: '   ' }), 400, 'invalid_request')
      assertError(await control(built, action, raw, job.id, { key: 'k'.repeat(201) }), 400, 'invalid_request')
      assertError(await control(built, action, raw, job.id, { key: `bad-array-${action}`, payload: [] }), 400, 'invalid_request')
      assertError(await control(built, action, raw, job.id, { key: `bad-extra-${action}`, payload: { reason: 'x', extra: true } }), 400, 'invalid_request')
      assertError(await control(built, action, raw, job.id, { key: `bad-json-${action}`, rawPayload: '{"reason":', contentType: 'application/json' }), 400, 'invalid_request')
    }
    for (const action of ['pause', 'resume'] as const) {
      assertError(await control(built, action, raw, job.id, { key: `bad-reason-${action}`, payload: { reason: 'x' } }), 400, 'invalid_request')
    }
    assertError(await control(built, 'cancel', raw, job.id, { key: 'bad-reason-type', payload: { reason: 5 } }), 400, 'invalid_request')
    assertError(await control(built, 'cancel', raw, job.id, { key: 'bad-reason-long', payload: { reason: 'x'.repeat(501) } }), 400, 'invalid_request')
    assert.equal(store.getJob(job.id)!.status, 'queued')
    assert.equal(store.revisionOf('job', job.id), baseline)
  } finally {
    await built.close()
  }
})

test('pause, resume and cancel run the management commands and change the job rows', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')

    const pauseJob = makeJob(store, repo, user, 'job_pause')
    const paused = await control(built, 'pause', raw, pauseJob.id, { key: 'pause-empty-body' })
    assert.equal(paused.statusCode, 200)
    const pausedBody = paused.json() as { jobId: string; stopped: number }
    assert.deepEqual(Object.keys(pausedBody), ['jobId', 'stopped'])
    assert.equal(pausedBody.jobId, pauseJob.id)
    assert.ok(Number.isInteger(pausedBody.stopped))
    assert.equal(store.getJob(pauseJob.id)!.status, 'paused')
    assert.equal(store.listAudit(100).filter((row) => row.action === 'job.paused' && row.detail === pauseJob.id).length, 1)

    const braced = makeJob(store, repo, user, 'job_pause_braced')
    const bracedRes = await control(built, 'pause', raw, braced.id, { key: 'pause-braced-body', payload: {} })
    assert.equal(bracedRes.statusCode, 200)
    assert.equal(store.getJob(braced.id)!.status, 'paused')

    const resumeJob = makeJob(store, repo, user, 'job_resume', 'paused')
    const resumed = await control(built, 'resume', raw, resumeJob.id, { key: 'resume-empty-body', payload: {} })
    assert.equal(resumed.statusCode, 200)
    const resumedBody = resumed.json() as { jobId: string }
    assert.deepEqual(Object.keys(resumedBody), ['jobId'])
    assert.notEqual(resumedBody.jobId, resumeJob.id)
    const queued = store.getJob(resumedBody.jobId)!
    assert.ok(queued.status === 'queued' || queued.status === 'running')
    assert.equal(queued.repo_id, repo.id)
    assert.equal(queued.user_id, user.id)
    assert.equal(queued.retry_of, resumeJob.id)
    const source = store.getJob(resumeJob.id)!
    assert.equal(source.status, 'cancelled')
    assert.equal(source.error, `resumed as ${resumedBody.jobId}`)

    // The resumed job is the active job now; cancel it with a reason.
    const cancelled = await control(built, 'cancel', raw, resumedBody.jobId, { key: 'cancel-reason', payload: { reason: 'no longer needed' } })
    assert.equal(cancelled.statusCode, 200)
    const cancelledBody = cancelled.json() as { jobId: string; stopped: number }
    assert.deepEqual(Object.keys(cancelledBody), ['jobId', 'stopped'])
    assert.equal(cancelledBody.jobId, resumedBody.jobId)
    assert.ok(Number.isInteger(cancelledBody.stopped))
    const row = store.getJob(resumedBody.jobId)!
    assert.equal(row.status, 'cancelled')
    assert.equal(row.error, 'no longer needed')
  } finally {
    await built.close()
  }
})

test('an unknown or foreign job answers 404 job_not_found and changes no row', async () => {
  const { built, store, user: alice, repo: aliceRepo } = await setup()
  try {
    const bob = makeUser(store, { login: 'api-other', status: 'approved' })
    const bobRepo = makeRepo(store, bob.id, 'other-demo')
    makeJob(store, bobRepo, bob, 'job_bob')
    const aliceToken = mintToken(store, alice, 'jobs:write', { name: 'alice-write' })
    const bobToken = mintToken(store, bob, 'jobs:write', { name: 'bob-write' })
    const aliceJob = makeJob(store, aliceRepo, alice, 'job_alice_queued', 'paused')
    const alicePaused = makeJob(store, aliceRepo, alice, 'job_alice_paused', 'paused')
    const before = {
      queued: { status: aliceJob.status, revision: store.revisionOf('job', aliceJob.id) },
      paused: { status: alicePaused.status, revision: store.revisionOf('job', alicePaused.id) },
      jobs: store.countJobs(),
      audit: store.listAudit(500).length,
      receipts: store.listCommandReceipts(500).length,
    }
    // A job that names Bob as its user but lives in Alice's repository: the
    // repository owner is still Alice, so Bob's token must not control it.
    store.createJob({ id: 'job_foreign_repo', repoId: aliceRepo.id, userId: bob.id, trigger: 'manual', goal: 'planted', callbackHash: 'x', platformTokenHash: 'x', kind: 'iterate' })
    store.updateJob('job_foreign_repo', { status: 'paused' })
    const plantedRevision = store.revisionOf('job', 'job_foreign_repo')

    for (const action of ACTIONS) {
      assertError(await control(built, action, aliceToken, 'job_missing', { key: `unknown-${action}` }), 404, 'job_not_found')
      const foreignJob = action === 'resume' ? alicePaused.id : aliceJob.id
      assertError(await control(built, action, bobToken, foreignJob, { key: `foreign-${action}` }), 404, 'job_not_found')
      assertError(await control(built, action, bobToken, 'job_foreign_repo', { key: `foreign-repo-${action}` }), 404, 'job_not_found')
    }
    assert.deepEqual({ status: store.getJob(aliceJob.id)!.status, revision: store.revisionOf('job', aliceJob.id) }, before.queued)
    assert.deepEqual({ status: store.getJob(alicePaused.id)!.status, revision: store.revisionOf('job', alicePaused.id) }, before.paused)
    assert.equal(store.revisionOf('job', 'job_foreign_repo'), plantedRevision)
    assert.equal(store.countJobs(), before.jobs + 1)
    assert.equal(store.listAudit(500).length, before.audit)
    assert.equal(store.listCommandReceipts(500).length, before.receipts)
  } finally {
    await built.close()
  }
})

test('the three job-control routes replay the same key and conflict on a different request', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')

    const pauseJob = makeJob(store, repo, user, 'job_replay_pause')
    const pauseFirst = await control(built, 'pause', raw, pauseJob.id, { key: 'replay-pause' })
    assert.equal(pauseFirst.statusCode, 200)
    const pauseBody = pauseFirst.json()
    const pausedAudit = () => store.listAudit(500).filter((row) => row.action === 'job.paused' && row.detail === pauseJob.id).length
    const pauseState = { jobs: store.countJobs(), audit: pausedAudit(), receipts: store.listCommandReceipts(500).length, revision: store.revisionOf('job', pauseJob.id) }
    assert.equal(pauseState.audit, 1)
    const pauseReplay = await control(built, 'pause', raw, pauseJob.id, { key: 'replay-pause' })
    assert.equal(pauseReplay.statusCode, 200)
    assert.deepEqual(pauseReplay.json(), pauseBody)
    assert.equal(store.countJobs(), pauseState.jobs)
    assert.equal(pausedAudit(), pauseState.audit)
    assert.equal(store.listCommandReceipts(500).length, pauseState.receipts)
    assert.equal(store.revisionOf('job', pauseJob.id), pauseState.revision)
    const pauseOther = makeJob(store, repo, user, 'job_replay_pause_other', 'paused')
    assertError(await control(built, 'pause', raw, pauseOther.id, { key: 'replay-pause' }), 409, 'idempotency_conflict')
    assert.equal(store.getJob(pauseOther.id)!.status, 'paused')

    const resumeJob = makeJob(store, repo, user, 'job_replay_resume', 'paused')
    const resumeOther = makeJob(store, repo, user, 'job_replay_resume_other', 'paused')
    const resumeFirst = await control(built, 'resume', raw, resumeJob.id, { key: 'replay-resume', payload: {} })
    assert.equal(resumeFirst.statusCode, 200)
    const resumeBody = resumeFirst.json() as { jobId: string }
    const resumedAudit = () => store.listAudit(500).filter((row) => row.action === 'job.resumed' && row.detail === `${resumeJob.id} -> ${resumeBody.jobId}`).length
    const resumeState = { jobs: store.countJobs(), audit: resumedAudit(), receipts: store.listCommandReceipts(500).length }
    assert.equal(resumeState.audit, 1)
    const resumeReplay = await control(built, 'resume', raw, resumeJob.id, { key: 'replay-resume', payload: {} })
    assert.equal(resumeReplay.statusCode, 200)
    assert.deepEqual(resumeReplay.json(), resumeBody)
    assert.equal(store.countJobs(), resumeState.jobs)
    assert.equal(resumedAudit(), resumeState.audit)
    assert.equal(store.listCommandReceipts(500).length, resumeState.receipts)
    assertError(await control(built, 'resume', raw, resumeOther.id, { key: 'replay-resume', payload: {} }), 409, 'idempotency_conflict')
    assert.equal(store.getJob(resumeOther.id)!.status, 'paused')

    // The resumed job occupies the repository's active slot; cancel it.
    const cancelJob = store.getJob(resumeBody.jobId)!
    const cancelFirst = await control(built, 'cancel', raw, cancelJob.id, { key: 'replay-cancel', payload: { reason: 'alpha' } })
    assert.equal(cancelFirst.statusCode, 200)
    const cancelBody = cancelFirst.json()
    const cancelledAudit = () => store.listAudit(500).filter((row) => row.action === 'job.cancelled' && row.detail?.startsWith(`${cancelJob.id}: `)).length
    const cancelState = { audit: cancelledAudit(), receipts: store.listCommandReceipts(500).length }
    assert.equal(cancelState.audit, 1)
    const cancelReplay = await control(built, 'cancel', raw, cancelJob.id, { key: 'replay-cancel', payload: { reason: 'alpha' } })
    assert.equal(cancelReplay.statusCode, 200)
    assert.deepEqual(cancelReplay.json(), cancelBody)
    assert.equal(cancelledAudit(), cancelState.audit)
    assert.equal(store.listCommandReceipts(500).length, cancelState.receipts)
    assertError(await control(built, 'cancel', raw, cancelJob.id, { key: 'replay-cancel', payload: { reason: 'beta' } }), 409, 'idempotency_conflict')
    assert.equal(store.getJob(cancelJob.id)!.status, 'cancelled')
  } finally {
    await built.close()
  }
})

test('a refusal from the management command answers 409 with its code and changes no row', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const raw = mintToken(store, user, 'jobs:write')
    const finished = makeJob(store, repo, user, 'job_finished', 'succeeded')
    const revision = store.revisionOf('job', finished.id)

    const paused = assertError(await control(built, 'pause', raw, finished.id, { key: 'refuse-pause' }), 409, 'job_not_pausable')
    assert.equal(typeof paused.message, 'string')
    assert.equal(store.getJob(finished.id)!.status, 'succeeded')
    assert.equal(store.revisionOf('job', finished.id), revision)

    assertError(await control(built, 'cancel', raw, finished.id, { key: 'refuse-cancel' }), 409, 'job_not_cancellable')
    assert.equal(store.getJob(finished.id)!.status, 'succeeded')
    assert.equal(store.revisionOf('job', finished.id), revision)

    assertError(await control(built, 'resume', raw, finished.id, { key: 'refuse-resume' }), 409, 'job_not_resumable')
    assert.equal(store.getJob(finished.id)!.status, 'succeeded')
    assert.equal(store.revisionOf('job', finished.id), revision)
    assert.equal(store.countJobs(), 1)
  } finally {
    await built.close()
  }
})

test('the three job-control routes each sit in their own rate-limit bucket', async () => {
  const { built, store, user, repo } = await setup()
  try {
    const write = mintToken(store, user, 'jobs:write', { name: 'rate-write' })
    const read = mintToken(store, user, 'jobs:read', { name: 'rate-read' })
    const pausedJob = makeJob(store, repo, user, 'job_rate_resume', 'paused')
    for (let i = 0; i < 120; i += 1) {
      const response = await control(built, 'pause', undefined, 'job_missing', { key: 'rate-key', remoteAddress: '203.0.113.60' })
      assert.equal(response.statusCode, 401, `request ${i + 1} was throttled before the limit`)
    }
    assertError(await control(built, 'pause', write, pausedJob.id, { key: 'rate-key', remoteAddress: '203.0.113.60' }), 429, 'rate_limited')
    const resumed = await control(built, 'resume', write, pausedJob.id, { key: 'rate-ok', payload: {}, remoteAddress: '203.0.113.60' })
    assert.equal(resumed.statusCode, 200, 'the resume route keeps its own bucket')
    const readOk = await built.app.inject({ method: 'GET', url: '/api/v1/jobs', headers: { authorization: `Bearer ${read}` }, remoteAddress: '203.0.113.60' })
    assert.equal(readOk.statusCode, 200, 'the read route keeps its own bucket')
  } finally {
    await built.close()
  }
})
