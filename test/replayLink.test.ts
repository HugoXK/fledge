import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1386: the replay link shipped by #1385 is offered on a running job, where the
// route answers `409 JOB_NOT_FINISHED`, and it sits inside the timeline
// disclosure — the reader who needs it most never expands that. The page must
// consult the route's own terminal-status predicate (`isTerminalStatus`), and the
// link must be reachable without expanding the disclosure.

interface Fixture {
  built: Awaited<ReturnType<typeof buildApp>>
  store: Store
  repo: RepoRow
  job: JobRow
  cookie: string
}

async function fixture(status: JobRow['status']): Promise<Fixture> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const owner = makeUser(store, { login: `link-owner-${status}`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_link_${status}`, userId: owner.id, owner: 'acme', name: 'link', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  const job = store.createJob({
    id: `job_link_${status}`, repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'ship it',
    callbackHash: 'h', platformTokenHash: 'p', createdAt: '2026-11-30T00:00:00.000Z',
  })
  store.updateJob(job.id, { status, finished_at: status === 'running' ? null : '2026-11-30T00:05:00.000Z' })
  const session = sessionFor(built as never, owner)
  return { built, store, repo, job: store.getJob(job.id) as JobRow, cookie: session.cookie }
}

function page(f: Fixture) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${f.job.id}`, headers: { cookie: f.cookie } })
}

function replay(f: Fixture) {
  return f.built.app.inject({ method: 'GET', url: `/repos/${f.repo.id}/jobs/${f.job.id}/replay.json`, headers: { cookie: f.cookie } })
}

test('a running job renders no replay link, because the route would answer 409', async () => {
  const f = await fixture('running')
  const response = await page(f)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.includes('data-replay-link'), false, 'the dead-end link is not offered')
  assert.equal(response.body.includes('/replay.json'), false, 'no href points at a resource this job cannot serve')
  const route = await replay(f)
  assert.equal(route.statusCode, 409, 'the control: the route really does refuse, so the page is right to hide it')
})

test('a finished job offers the link, and the route answers the document', async () => {
  const f = await fixture('succeeded')
  const response = await page(f)
  assert.equal(response.statusCode, 200)
  assert.match(response.body, /data-replay-link/)
  assert.match(response.body, new RegExp(`href="/repos/${f.repo.id}/jobs/${f.job.id}/replay\\.json"`))
  const route = await replay(f)
  assert.equal(route.statusCode, 200)
  assert.equal((route.json() as { schema: string }).schema, 'fledge.replay/v1')
})

test('the link is outside the timeline disclosure, not inside it', async () => {
  const f = await fixture('succeeded')
  const body = (await page(f)).body
  const link = body.indexOf('data-replay-link')
  const disclosure = body.indexOf('data-timeline')
  assert.ok(link > -1 && disclosure > -1)
  assert.ok(link < disclosure, 'the link is rendered before the timeline disclosure opens, so a reader who never expands it still sees it')
})

test('quota_exhausted is terminal too, and the link follows the same predicate', async () => {
  const f = await fixture('quota_exhausted')
  const body = (await page(f)).body
  assert.match(body, /data-replay-link/, 'a terminal status other than success still ends the job, so the export exists')
  assert.equal((await replay(f)).statusCode, 200)
})
