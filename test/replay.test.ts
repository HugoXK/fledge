import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1379: one read-only replay document per finished job. The row has 76 fields
// at this tip, including every `*_enc`, `*_hash` and `lease_*` column, and none
// of them may leave the process — the response is an allowlist, not the row with
// fields removed. These tests drive the real route through `inject`.

const ALLOWED = [
  'id', 'status', 'summary', 'error', 'error_code', 'evidence_json', 'base_sha',
  'path_guard_json', 'verification_json', 'continuity_json', 'model_json',
  'provider_label', 'provider_model', 'retry_attempt', 'retry_of',
]
const REASONS = new Set(['null', 'unparsable', 'truncated', 'redacted-key'])

const TOKEN = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`
const EMAIL = 'alice@example.com'

interface Fixture {
  built: Awaited<ReturnType<typeof buildApp>>
  store: Store
  owner: UserRow
  viewer: UserRow
  repo: RepoRow
  job: JobRow
  cookie: string
}

async function fixture(status: JobRow['status'] = 'succeeded'): Promise<Fixture> {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const owner = makeUser(store, { login: 'replay-owner', status: 'approved' })
  const viewer = makeUser(store, { login: 'replay-viewer', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_replay', userId: owner.id, owner: 'acme', name: 'replay', defaultBranch: 'main',
    tokenEnc: 'enc-token', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  store.addRepoMember({ repoId: repo.id, userId: viewer.id, role: 'viewer', grantedBy: owner.id })
  const job = store.createJob({
    id: 'job_replay', repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'ship it',
    callbackHash: 'callback-hash', platformTokenHash: 'platform-hash', createdAt: '2026-11-29T00:00:00.000Z',
  })
  store.updateJob(job.id, {
    status,
    summary: `fixed it with ${TOKEN} for ${EMAIL}`,
    error: null,
    error_code: null,
    base_sha: 'b'.repeat(40),
    evidence_json: JSON.stringify({ tests: 'pass', note: EMAIL }),
    model_json: JSON.stringify({ label: 'anthropic', model: 'claude-sonnet', api_key: `sk-${'x'.repeat(32)}` }),
    provider_label: 'anthropic',
    provider_model: 'claude-sonnet',
    retry_attempt: 2,
    lease_owner: 'worker-1',
    platform_token_enc: 'enc-platform-token',
    callback_secret_enc: 'enc-callback-secret',
    finished_at: '2026-11-29T00:05:00.000Z',
  })
  const session = sessionFor(built as never, viewer)
  return { built, store, owner, viewer, repo, job: store.getJob(job.id) as JobRow, cookie: session.cookie }
}

function get(f: Fixture, jobId = f.job.id) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${jobId}/replay.json`, headers: { cookie: f.cookie } })
}

test('the replay document is exactly three keys and the job keys are the allowlist', async () => {
  const f = await fixture()
  const response = await get(f)
  assert.equal(response.statusCode, 200, response.body)
  assert.match(String(response.headers['content-type']), /application\/json/)
  const body = response.json() as { schema: string; job: Record<string, unknown>; unknown: unknown[] }
  assert.deepEqual(Object.keys(body).sort(), ['job', 'schema', 'unknown'])
  assert.equal(body.schema, 'fledge.replay/v1')
  const keys = Object.keys(body.job)
  for (const key of keys) assert.ok(ALLOWED.includes(key), `job.${key} is not on the allowlist`)
  for (const forbidden of ['platform_token_enc', 'callback_secret_enc', 'callback_hash', 'platform_token_hash', 'lease_owner', 'lease_until', 'lease_epoch']) {
    assert.equal(forbidden in body.job, false, `${forbidden} must never leave the process`)
  }
  assert.equal(body.job.status, 'succeeded')
  assert.equal(body.job.provider_label, 'anthropic')
  assert.equal(body.job.provider_model, 'claude-sonnet')
  assert.equal(body.job.retry_attempt, 2)
  assert.deepEqual(body.job.model_json, { label: 'anthropic', model: 'claude-sonnet' })
})

test('a token and an address in the row are redacted, then masked, leaf by leaf', async () => {
  const f = await fixture()
  const response = await get(f)
  const text = response.body
  assert.equal(text.includes(TOKEN), false, 'the token value must not survive in any field')
  assert.equal(text.includes('sk-'), false)
  assert.equal(text.includes(EMAIL), false, 'the full address must not survive')
  assert.match(text, /a\*\*\*@example\.com/, 'an email-valued leaf comes back as a***@example.com')
  const body = response.json() as { job: Record<string, unknown> }
  // Every string leaf goes through `redact()` then `maskEmail()`, so a summary is
  // masked as a whole leaf: the local part is gone even when the string is a
  // sentence. The masked form itself is asserted on the JSON leaf whose value is
  // the address, where the mask keeps the domain intact.
  assert.match(String(body.job.summary), /\[redacted-github-token\]/)
  assert.match(String(body.job.summary), /a\*\*\*@example\.com/, 'the address inside a sentence is masked in place')
  assert.equal(String(body.job.summary).includes('alice'), false, 'the mailbox local part does not survive in a sentence either')
  assert.equal((body.job.evidence_json as { note?: string }).note, 'a***@example.com')
})

test('a NULL JSON column is named in unknown and absent from job', async () => {
  const f = await fixture()
  const response = await get(f)
  const body = response.json() as { job: Record<string, unknown>; unknown: Array<{ field: string; reason: string }> }
  assert.equal('model_json' in body.job, true)
  assert.equal('verification_json' in body.job, false, 'a NULL column is not published as null')
  assert.deepEqual(body.unknown.find((entry) => entry.field === 'job.verification_json'), { field: 'job.verification_json', reason: 'null' })
})

test('a JSON column that does not parse is refused as unparsable instead of passed through', async () => {
  const f = await fixture()
  f.store.updateJob(f.job.id, { continuity_json: '{not json' })
  const response = await get(f)
  const body = response.json() as { job: Record<string, unknown>; unknown: Array<{ field: string; reason: string }> }
  assert.equal('continuity_json' in body.job, false)
  assert.deepEqual(body.unknown.find((entry) => entry.field === 'job.continuity_json'), { field: 'job.continuity_json', reason: 'unparsable' })
})

test('a camelCase credential key inside a published blob is dropped, not masked', async () => {
  const f = await fixture()
  f.store.updateJob(f.job.id, { model_json: JSON.stringify({ label: 'x', apiKey: 'k', callbackSecret: 's', testGreen: true }) })
  const response = await get(f)
  const body = response.json() as { job: Record<string, unknown>; unknown: Array<{ field: string; reason: string }> }
  assert.deepEqual(body.job.model_json, { label: 'x', testGreen: true })
  const fields = body.unknown.map((entry) => entry.field)
  assert.ok(fields.includes('job.model_json.apiKey'))
  assert.ok(fields.includes('job.model_json.callbackSecret'))
  assert.equal(response.body.includes('"apiKey":"k"'), false)
})

test('every unknown reason belongs to the closed set', async () => {
  const f = await fixture()
  f.store.updateJob(f.job.id, { continuity_json: '{not json', model_json: null, base_sha: null })
  const response = await get(f)
  const body = response.json() as { unknown: Array<{ field: string; reason: string }> }
  assert.ok(body.unknown.length > 0)
  for (const entry of body.unknown) assert.ok(REASONS.has(entry.reason), `${entry.reason} is not in the closed set`)
})

test('a job that has not finished answers 409 and writes nothing', async () => {
  const f = await fixture('running')
  const before = f.store.listJobsForRepo(f.repo.id).length
  const response = await get(f)
  assert.equal(response.statusCode, 409)
  assert.deepEqual(response.json(), { error: 'JOB_NOT_FINISHED' })
  assert.equal(f.store.listJobsForRepo(f.repo.id).length, before)
  assert.equal(f.store.getJob(f.job.id)?.status, 'running')
})

test('the ownership gate answers 404 for another repository and for another repository\'s job', async () => {
  const f = await fixture()
  const outsider = makeUser(f.store, { login: 'replay-outsider', status: 'approved' })
  const outsiderSession = sessionFor(f.built as never, outsider)
  const outside = await f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay.json`, headers: { cookie: outsiderSession.cookie } })
  assert.equal(outside.statusCode, 404)
  assert.deepEqual(outside.json(), { error: 'REPO_NOT_FOUND' })

  const otherRepo = f.store.createRepo({
    id: 'repo_other', userId: f.owner.id, owner: 'acme', name: 'other', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  const otherJob = f.store.createJob({ id: 'job_other', repoId: otherRepo.id, userId: f.owner.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: 'p', createdAt: '2026-11-29T00:00:00.000Z' })
  const crossed = await get(f, otherJob.id)
  assert.equal(crossed.statusCode, 404)
  assert.deepEqual(crossed.json(), { error: 'JOB_NOT_FOUND' })
})

test('the route is read-only: a POST is not a replay', async () => {
  const f = await fixture()
  const response = await f.built.app.inject({ method: 'POST', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay.json`, headers: { cookie: f.cookie } })
  assert.ok(response.statusCode === 404 || response.statusCode === 405, `expected 404/405, got ${response.statusCode}`)
})
