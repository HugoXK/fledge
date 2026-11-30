import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1380: the replay document carries the decision sequence, newest 200 events in
// ascending id. `listJobEvents` is `ORDER BY id DESC LIMIT ?` and cannot say
// whether more rows exist, so the route reads 201 and the 201st row is the
// presence proof behind `{field:"events", reason:"truncated"}`.

const REASONS = new Set(['null', 'unparsable', 'truncated', 'redacted-key'])
const SIGNING_KEY = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`

interface Fixture {
  built: ReturnType<typeof buildApp> extends Promise<infer T> ? T : never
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
  const owner = makeUser(store, { login: 'events-owner', status: 'approved' })
  const viewer = makeUser(store, { login: 'events-viewer', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_events', userId: owner.id, owner: 'acme', name: 'events', defaultBranch: 'main',
    tokenEnc: 'enc-token', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  store.addRepoMember({ repoId: repo.id, userId: viewer.id, role: 'viewer', grantedBy: owner.id })
  const job = store.createJob({
    id: 'job_events', repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'ship it',
    callbackHash: 'callback-hash', platformTokenHash: 'platform-hash', createdAt: '2026-11-29T00:00:00.000Z',
  })
  store.updateJob(job.id, { status, finished_at: '2026-11-29T00:05:00.000Z' })
  const session = sessionFor(built as never, viewer)
  return { built, store, owner, viewer, repo, job: store.getJob(job.id) as JobRow, cookie: session.cookie }
}

function seed(f: Fixture, count: number, meta: (index: number) => string | null = (index) => JSON.stringify({ index })): void {
  for (let index = 1; index <= count; index += 1) {
    f.store.recordJobEvent({
      jobId: f.job.id,
      repoId: f.repo.id,
      userId: f.owner.id,
      kind: `event-${String(index)}`,
      meta: meta(index),
      at: `2026-11-29T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
    })
  }
}

function get(f: Fixture) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay.json`, headers: { cookie: f.cookie } })
}

function document(response: { json: () => unknown }) {
  return response.json() as {
    events: Array<{ id: number; kind: string; at: string; meta: unknown }>
    unknown: Array<{ field: string; reason: string }>
  }
}

test('the export lists the events in ascending id and writes no job_events row', async () => {
  const f = await fixture()
  seed(f, 5)
  const before = f.store.listJobEvents(f.job.id, 1000).length
  const response = await get(f)
  assert.equal(response.statusCode, 200, response.body)
  const body = document(response)
  assert.equal(body.events.length, 5)
  const ids = body.events.map((event) => event.id)
  assert.deepEqual(ids, [...ids].sort((left, right) => left - right), 'events are ascending by id, not newest first')
  assert.deepEqual(body.events.map((event) => event.kind), ['event-1', 'event-2', 'event-3', 'event-4', 'event-5'])
  assert.equal(typeof body.events[0]?.at, 'string')
  assert.equal(f.store.listJobEvents(f.job.id, 1000).length, before, 'a read-only export adds no event')
})

test('250 events come back as the newest 200 ascending, with the truncation token', async () => {
  const f = await fixture()
  seed(f, 250)
  const response = await get(f)
  const body = document(response)
  assert.equal(body.events.length, 200)
  const ids = body.events.map((event) => event.id)
  assert.deepEqual(ids, [...ids].sort((left, right) => left - right))
  assert.equal(body.events.at(-1)?.kind, 'event-250', 'the newest event is the last one published')
  assert.equal(body.events[0]?.kind, 'event-51', 'the oldest 50 are the ones dropped')
  assert.deepEqual(body.unknown.find((entry) => entry.field === 'events'), { field: 'events', reason: 'truncated' })
})

test('150 events come back whole, with no truncation token (the 201-row read is not a blind slice)', async () => {
  const f = await fixture()
  seed(f, 150)
  const response = await get(f)
  const body = document(response)
  assert.equal(body.events.length, 150)
  assert.equal(body.events.at(-1)?.kind, 'event-150')
  assert.equal(body.unknown.some((entry) => entry.field === 'events' && entry.reason === 'truncated'), false)
})

test('exactly 200 events is not truncation; 201 is', async () => {
  const exact = await fixture()
  seed(exact, 200)
  const exactBody = document(await get(exact))
  assert.equal(exactBody.events.length, 200)
  assert.equal(exactBody.unknown.some((entry) => entry.reason === 'truncated'), false, 'the boundary must not report truncation on 200')

  const over = await fixture()
  seed(over, 201)
  const overBody = document(await get(over))
  assert.equal(overBody.events.length, 200)
  assert.deepEqual(overBody.unknown.find((entry) => entry.field === 'events'), { field: 'events', reason: 'truncated' })
})

test('a meta key that names a credential keeps its name and its value becomes [redacted-key]', async () => {
  const f = await fixture()
  seed(f, 2, (index) => JSON.stringify({ index, client_secret: SIGNING_KEY, url: 'https://example.test/x' }))
  const response = await get(f)
  const body = document(response)
  const meta = body.events[0]?.meta as Record<string, unknown>
  assert.equal(meta.client_secret, '[redacted-key]', 'the key stays, the value is replaced')
  assert.equal(meta.url, 'https://example.test/x')
  assert.equal(response.body.includes(SIGNING_KEY), false, 'the token value must not survive anywhere in the document')
  assert.ok(body.unknown.some((entry) => entry.reason === 'redacted-key'), 'the removal is named, not silent')
  for (const entry of body.unknown) assert.ok(REASONS.has(entry.reason), `${entry.reason} is not in the closed set`)
})

test('a token inside a meta value is redacted and an address is masked', async () => {
  const f = await fixture()
  seed(f, 1, () => JSON.stringify({ note: `pushed with ${SIGNING_KEY}`, author: 'alice@example.com' }))
  const response = await get(f)
  const body = document(response)
  const meta = body.events[0]?.meta as Record<string, unknown>
  assert.equal(String(meta.note).includes(SIGNING_KEY), false)
  assert.equal(String(meta.author).includes('alice@example.com'), false, 'a full address never survives')
  assert.equal(String(meta.author), 'a***@example.com')
})

test('meta that does not parse moves to unknown as unparsable instead of being published raw', async () => {
  const f = await fixture()
  seed(f, 1, () => '{not json')
  const response = await get(f)
  const body = document(response)
  assert.equal(body.events.length, 1)
  assert.equal('meta' in (body.events[0] as object), false, 'an unparsable blob is not published')
  assert.ok(body.unknown.some((entry) => entry.reason === 'unparsable' && entry.field.startsWith('events[')))
  assert.equal(response.body.includes('{not json'), false)
})

test('an event with no meta publishes null, and nothing is invented', async () => {
  const f = await fixture()
  seed(f, 1, () => null)
  const body = document(await get(f))
  assert.equal(body.events.length, 1)
  assert.equal(body.events[0]?.meta, null)
})
