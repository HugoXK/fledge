import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1595: one read-only page per finished job, drawing the exact document
// `replay.json` returns. These cases pin the route gate, the rendering order,
// the escaping and redaction boundary, and the no-mutation property.

interface Fixture {
  built: Awaited<ReturnType<typeof buildApp>>
  store: Store
  repo: RepoRow
  job: JobRow
  cookie: string
  viewer?: { cookie: string }
}

let seq = 0

async function fixture(status: JobRow['status'] = 'succeeded'): Promise<Fixture> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const key = `${status}-${++seq}`
  const owner = makeUser(store, { login: `replay-owner-${key}`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_replay_${key}`, userId: owner.id, owner: 'acme', name: 'replay', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  const job = store.createJob({
    id: `job_replay_${key}`, repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'ship it',
    callbackHash: 'h', platformTokenHash: 'p', createdAt: '2026-11-30T00:00:00.000Z',
  })
  store.updateJob(job.id, {
    status,
    summary: 'replayed <summary>',
    provider_label: 'provider-a',
    provider_model: 'model-b',
    retry_attempt: 2,
    retry_of: 'job_before',
    finished_at: status === 'running' ? null : '2026-11-30T00:05:00.000Z',
  })
  const session = sessionFor(built as never, owner)
  return { built, store, repo, job: store.getJob(job.id) as JobRow, cookie: session.cookie }
}

function page(f: Fixture, jobId = f.job.id) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${jobId}/replay`, headers: { cookie: f.cookie } })
}

function json(f: Fixture, jobId = f.job.id) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${jobId}/replay.json`, headers: { cookie: f.cookie } })
}

test('the page renders the same document the JSON route returns, in the card order', async () => {
  const f = await fixture()
  f.store.recordJobEvent({
    jobId: f.job.id, kind: 'job.started', at: '2026-11-30T00:00:00.000Z',
    meta: JSON.stringify({ note: 'started' }),
  })
  f.store.recordJobEvent({
    jobId: f.job.id, kind: 'job.finished', at: '2026-11-30T00:05:00.000Z',
    meta: JSON.stringify({ note: 'done' }),
  })
  const document = (await json(f)).json() as {
    unknown: Array<{ field: string; reason: string }>
    events: Array<{ id: number; kind: string; at: string }>
  }
  const response = await page(f)
  assert.equal(response.statusCode, 200)
  const body = response.body
  assert.match(body, /data-replay-page/)
  assert.match(body, /data-replay-status>succeeded</)
  assert.ok(body.includes('replayed &lt;summary&gt;'), 'summary is rendered and escaped')
  assert.ok(body.includes('provider-a') && body.includes('model-b'))
  assert.ok(body.includes('>2<') && body.includes('job_before'), 'retry attempt and retry_of are shown')
  for (const entry of document.unknown) {
    assert.ok(body.includes(entry.field), `unknown field ${entry.field} is named`)
    assert.ok(body.includes(entry.reason), `unknown reason ${entry.reason} is named`)
  }
  for (const event of document.events) {
    assert.ok(body.includes(`data-replay-event="${event.id}"`), `event ${event.id} is rendered`)
    assert.ok(body.includes(event.kind), `event kind ${event.kind} is rendered`)
    assert.ok(body.includes(event.at), `event time ${event.at} is rendered`)
  }
  assert.ok(body.indexOf('data-replay-status') < body.indexOf('data-replay-unknown'), 'status precedes the unknown list')
  assert.ok(body.indexOf('data-replay-unknown') < body.indexOf('data-replay-event'), 'unknown list precedes the events table')
})

test('an event secret is absent from the HTML while its key is named, and markup is escaped', async () => {
  const f = await fixture()
  const secret = 'fixture-super-secret-value'
  f.store.recordJobEvent({
    jobId: f.job.id,
    kind: 'job.callback',
    at: '2026-11-30T00:01:00.000Z',
    meta: JSON.stringify({ token: secret, note: '<script>alert(7)</script>' }),
  })
  const response = await page(f)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.includes(secret), false, 'the fixture secret never reaches the page')
  assert.match(response.body, /data-replay-unknown="events\[\d+\]\.meta\.token"/)
  assert.match(response.body, /\[redacted-key\]/)
  assert.equal(response.body.includes('<script>alert(7)</script>'), false, 'raw markup is never emitted')
  assert.match(response.body, /&lt;script&gt;alert\(7\)&lt;\/script&gt;/)
})

test('the page is read-only: no state-changing control or command field is rendered', async () => {
  const f = await fixture()
  const body = (await page(f)).body
  for (const action of ['retry', 'cancel', 'pause', 'resume', 'execute', 'merge', 'decision', 'approve-plan', 'reject-plan']) {
    assert.equal(body.includes(`/jobs/${f.job.id}/${action}`), false, `${action} is not offered`)
  }
  assert.equal(body.includes('name="expected_revision"'), false)
  assert.equal(body.includes('name="idempotency_key"'), false)
})

test('a non-terminal job redirects to the job page with a notice instead of a 409 page', async () => {
  const f = await fixture('running')
  const response = await page(f)
  assert.equal(response.statusCode, 302)
  const location = response.headers.location
  assert.ok(typeof location === 'string')
  assert.equal(location, `/repos/${f.repo.id}/jobs/${f.job.id}`)
  // The redirect seam moves the message out of the address bar into the
  // one-shot flash cookie; the job page is what finally shows it.
  assert.match(flashOf(response)?.notice?.text ?? '', /回放/)
})

test('a job with more than the replay bound says the older events were not loaded', async () => {
  const f = await fixture()
  for (let index = 0; index < 205; index++) {
    f.store.recordJobEvent({ jobId: f.job.id, kind: `job.step`, at: `2026-11-30T00:${String(index % 60).padStart(2, '0')}:00.000Z` })
  }
  const response = await page(f)
  assert.equal(response.statusCode, 200)
  assert.match(response.body, /data-replay-truncated/)
  assert.equal(response.body.split('data-replay-event="').length - 1, 200, 'the page draws the newest 200 rows')
})

test('a job from another repository answers the same 404 as a missing one, and a viewer may read', async () => {
  const f = await fixture()
  const other = await fixture()
  const foreign = await page(f, other.job.id)
  assert.equal(foreign.statusCode, 404)

  const viewer = makeUser(f.store, { login: 'replay-viewer', status: 'approved' })
  f.store.addRepoMember({ repoId: f.repo.id, userId: viewer.id, role: 'viewer', grantedBy: f.job.user_id })
  const viewerCookie = sessionFor(f.built as never, viewer).cookie
  const allowed = await f.built.app.inject({
    method: 'GET', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay`, headers: { cookie: viewerCookie },
  })
  assert.equal(allowed.statusCode, 200)
})

test('the route is GET only and does not mutate jobs or job_events', async () => {
  const f = await fixture()
  const count = (sql: string): number => Number(f.store.get<{ n: number }>(sql)?.n ?? 0)
  const jobsBefore = count('SELECT COUNT(*) AS n FROM jobs')
  const eventsBefore = count('SELECT COUNT(*) AS n FROM job_events')
  assert.equal((await page(f)).statusCode, 200)
  assert.equal(count('SELECT COUNT(*) AS n FROM jobs'), jobsBefore)
  assert.equal(count('SELECT COUNT(*) AS n FROM job_events'), eventsBefore)
  const post = await f.built.app.inject({
    method: 'POST', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay`, headers: { cookie: f.cookie },
  })
  assert.ok(post.statusCode === 404 || post.statusCode === 405, `POST is refused, got ${String(post.statusCode)}`)
})
