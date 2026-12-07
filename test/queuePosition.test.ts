import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, type BuiltApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { aheadOfViewer, rankQueued } from '../src/lib/queueRank.js'
import { humanTimeShort } from '../src/lib/time.js'
import { makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #565: the queue is ordered by `priority DESC, queue_seq ASC, id ASC` (the
// claimer, src/db.ts claimQueuedJob, and Store.listQueuedJobs, all generated from
// src/lib/queueOrder.ts since #1683), and none of that reached the screen. The page printed `findIndex + 1` as a bare number, every list
// showed neither position nor priority, and a second account's job was invisible
// to the ordering but not to the disclosure rule: position and total are counts,
// the ahead-list is the viewer's own jobs, and anybody else's is a number only.

function row(id: string, priority: number, createdAt: string, userId = 'user_a', status: 'queued' | 'running' = 'queued', queueSeq = 0): JobRow {
  return { id, priority, created_at: createdAt, user_id: userId, status, queue_seq: queueSeq } as JobRow
}

// The boundary this test exists to protect is "no detail of another tenant's job
// is rendered", so reading only the text before the first `<` would miss a chip
// or an arrival appended inside the same element. The whole element's text is
// read, tags stripped, and compared by equality; the queue block itself is
// asserted the same way, so extra markup inside it fails the test.
function elementHtml(html: string, attr: string): string {
  const open = new RegExp(`<([a-z0-9]+)[^>]*\\b${attr}(?=[\\s=>])[^>]*>`).exec(html)
  assert.ok(open, `the page renders ${attr}`)
  const tag = open[1]!
  const start = open.index + open[0].length
  const tags = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'g')
  tags.lastIndex = start
  let depth = 1
  let match: RegExpExecArray | null
  while ((match = tags.exec(html)) !== null) {
    depth += match[0].startsWith('</') ? -1 : 1
    if (depth === 0) return html.slice(start, match.index)
  }
  assert.fail(`the ${attr} element is closed`)
}

function textOf(html: string, attr: string): string {
  return elementHtml(html, attr).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

test('the rank reproduces the claimer: priority first, then the queue ticket', () => {
  const queued = [
    row('low', 0, '2026-11-13T10:00:00.000Z', 'user_a', 'queued', 1),
    row('high', 20, '2026-11-13T10:01:00.000Z', 'user_a', 'queued', 2),
    row('mid', 10, '2026-11-13T10:02:00.000Z', 'user_a', 'queued', 3),
    row('mid-later', 10, '2026-11-13T10:03:00.000Z', 'user_a', 'queued', 4),
  ]
  assert.deepEqual(rankQueued(queued, 'high'), { position: 1, total: 4 })
  assert.deepEqual(rankQueued(queued, 'mid'), { position: 2, total: 4 })
  assert.deepEqual(rankQueued(queued, 'mid-later'), { position: 3, total: 4 })
  assert.deepEqual(rankQueued(queued, 'low'), { position: 4, total: 4 })
  assert.equal(rankQueued(queued, 'not-queued'), null)
})

test('rows equal on the ticket are ordered by id, so no two rows share a position', () => {
  const tie = '2026-11-13T10:00:00.000Z'
  const queued = [row('first', 10, tie, 'user_a', 'queued', 5), row('second', 10, tie, 'user_a', 'queued', 5), row('later', 10, '2026-11-13T10:01:00.000Z', 'user_a', 'queued', 6)]
  assert.deepEqual(rankQueued(queued, 'first'), { position: 1, total: 3 })
  assert.deepEqual(rankQueued(queued, 'second'), { position: 2, total: 3 })
  assert.deepEqual(rankQueued(queued, 'later'), { position: 3, total: 3 })
})

test('the ahead-list is the viewer own queued jobs; a running job is not a queue neighbour', () => {
  // listActiveJobsForUser is queued + running, newest first: used as-is it puts
  // the viewer's running job in the ahead list and shifts the count.
  // #1683: the two owned rows share priority and ticket but arrive in the
  // opposite order to their ids, so the ahead-list only comes out in claimer
  // order if the id tie-break is applied.
  const active = [
    row('running', 0, '2026-11-13T09:00:00.000Z', 'alice', 'running'),
    row('their-job', 20, '2026-11-13T10:01:00.000Z', 'bob', 'queued'),
    row('mine-later', 10, '2026-11-13T10:05:00.000Z', 'alice', 'queued'),
    row('mine-b-tie', 10, '2026-11-13T10:00:00.000Z', 'alice', 'queued'),
    row('mine-now', 0, '2026-11-13T10:03:00.000Z', 'alice', 'queued'),
  ]
  const ahead = aheadOfViewer({ queued: active, viewerActive: active, viewerId: 'alice', jobId: 'mine-now' })
  assert.deepEqual(ahead.owned.map((job) => job.id), ['mine-b-tie', 'mine-later'], 'the ahead-list is sorted by the claimer keys, id last')
  assert.equal(ahead.othersAhead, 1)
})

interface Fixture {
  built: BuiltApp
  store: Store
  aliceJobPage: string
  aliceRepoPage: string
  aliceDashboard: string
}

async function fixture(locale: 'zh' | 'en' = 'zh'): Promise<Fixture> {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const alice = makeUser(store, { login: 'alice', status: 'approved' })
  const bob = makeUser(store, { login: 'bob', status: 'approved' })
  // One active job per repository is a database invariant, so each queued job
  // gets its own repository; the queue is instance-wide, which is the point.
  const repo = (id: string, userId: string, owner: string, name: string): RepoRow => store.createRepo({
    id,
    userId,
    owner,
    name,
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  // The running job sorts before every queued one: it must not consume a
  // position and must not be an ahead neighbour.
  const runningRepo = repo('repo_queue_running', alice.id, 'acme', 'run')
  const bobRepo = repo('repo_queue_bob', bob.id, 'acme', 'beta')
  const followRepo = repo('repo_queue_followup', alice.id, 'acme', 'one')
  const manualRepo = repo('repo_queue_manual', alice.id, 'acme', 'two')
  const create = (input: { id: string; repoId: string; userId: string; trigger: string; priority: number; createdAt: string; status?: 'running' }): JobRow => {
    const job = store.createJob({
      id: input.id,
      repoId: input.repoId,
      userId: input.userId,
      trigger: input.trigger,
      goal: 'show the queue',
      callbackHash: 'cb',
      platformTokenHash: '',
      priority: input.priority,
      createdAt: input.createdAt,
    })
    if (input.status === 'running') store.updateJob(job.id, { status: 'running' })
    return store.getJob(job.id)!
  }
  create({ id: 'job_queue_running', repoId: runningRepo.id, userId: alice.id, trigger: 'manual', priority: 0, createdAt: '2026-11-13T09:00:00.000Z', status: 'running' })
  // The other tenant's priority (30) and arrival (10:00) are values no own job
  // has, so a leak of either is visible as a value the page cannot legitimately
  // print: own jobs are priority 20 (P1) at 10:02 and priority 10 (P2) at 10:03,
  // while the other tenant's 30 is level P0.
  create({ id: 'job_queue_bob', repoId: bobRepo.id, userId: bob.id, trigger: 'followup', priority: 30, createdAt: '2026-11-13T10:00:00.000Z' })
  create({ id: 'job_queue_followup', repoId: followRepo.id, userId: alice.id, trigger: 'followup', priority: 20, createdAt: '2026-11-13T10:02:00.000Z' })
  create({ id: 'job_queue_manual', repoId: manualRepo.id, userId: alice.id, trigger: 'manual', priority: 10, createdAt: '2026-11-13T10:03:00.000Z' })

  const { cookie } = sessionFor(built, alice)
  const headers = locale === 'en' ? { cookie: `${cookie}; fledge_lang=en` } : { cookie }
  const aliceJobPage = await built.app.inject({ method: 'GET', url: `/repos/${manualRepo.id}/jobs/job_queue_manual`, headers })
  const aliceRepoPage = await built.app.inject({ method: 'GET', url: `/repos/${manualRepo.id}`, headers })
  const aliceDashboard = await built.app.inject({ method: 'GET', url: '/dashboard', headers })
  assert.equal(aliceJobPage.statusCode, 200)
  assert.equal(aliceRepoPage.statusCode, 200)
  assert.equal(aliceDashboard.statusCode, 200)
  return { built, store, aliceJobPage: aliceJobPage.body, aliceRepoPage: aliceRepoPage.body, aliceDashboard: aliceDashboard.body }
}

test('the job page prints position, total and the trigger that created it, and the count-only sentence for other tenants', async () => {
  const data = await fixture('zh')
  try {
    assert.equal(textOf(data.aliceJobPage, 'data-job-queue-position'), '队列位置 3 / 共 3 · 优先级 P2（手动）')
    // The acceptance is one exact sentence, not a "contains no identifier"
    // substring check: priority is another tenant's trigger class.
    assert.equal(textOf(data.aliceJobPage, 'data-queue-others'), '另有 1 个排队任务在前，不显示详情。')
    // The rendered queue block is asserted whole: the sentence, the rule, the
    // own-ahead label and row. An extra chip or line inside it changes this text.
    const otherArrival = humanTimeShort('2026-11-13T10:00:00.000Z')
    const ownArrival = humanTimeShort('2026-11-13T10:02:00.000Z')
    assert.equal(textOf(data.aliceJobPage, 'data-queue'), [
      '队列位置 3 / 共 3 · 优先级 P2（手动）',
      '按优先级、再按进入顺序排队；同一位置可能有多个任务。仓库里已有运行中或更早的排队任务时，这个位置不会立即开始。',
      '你的排队任务，按优先级、再按进入顺序：',
      `acme/one 优先级 P1（跟进） · ${ownArrival}`,
      '另有 1 个排队任务在前，不显示详情。',
    ].join(' '))
    const owned = [...data.aliceJobPage.matchAll(/<div class="list-row" data-queue-owned-job="([^"]+)">/g)].map((match) => match[1])
    assert.deepEqual(owned, ['job_queue_followup'])
    assert.match(data.aliceJobPage, /acme\/one/)
    assert.match(data.aliceJobPage, /优先级 P1（跟进）/)
    // No identifier of the other tenant's job, and none of the two values the
    // fixture gives only to it: login, repository, id, priority 30, arrival
    // 10:00. The text check above catches a leaks inside the block; these catch
    // one anywhere else on the page.
    // The login is a word, not a substring: `combobox` is a legitimate ARIA
    // role on the palette filter, not a leak of the other tenant.
    assert.doesNotMatch(data.aliceJobPage, /\bbob\b/)
    assert.doesNotMatch(data.aliceJobPage, /acme\/beta/)
    assert.doesNotMatch(data.aliceJobPage, /job_queue_bob/)
    // The other tenant's priority is 30, which the console prints as level P0.
    // The priority card legitimately names P0 in its own help text, so this leak
    // check is scoped to the queue block, where a leaked priority is printed.
    assert.doesNotMatch(textOf(data.aliceJobPage, 'data-queue'), /P0/)
    assert.ok(!data.aliceJobPage.includes(otherArrival), 'the other tenant arrival is not rendered anywhere')
    assert.doesNotMatch(data.aliceJobPage, /2026-11-13T10:00/)
  } finally {
    await data.built.close()
  }
})

test('the dashboard and the repository list show position and priority inside the job cell, and nothing for a running job', async () => {
  const data = await fixture('zh')
  try {
    // The dashboard lists alice's own two queued jobs; the other tenant's job is
    // ahead in the instance queue, so the ranks are 2/3 and 3/3, not 1/2 and 2/2.
    const dashboardRanks = [...data.aliceDashboard.matchAll(/data-queue-rank>([^<]*)</g)].map((match) => match[1])
    assert.deepEqual(dashboardRanks, ['#3/3 · P2', '#2/3 · P1'])  // newest first
    assert.match(data.aliceRepoPage, /data-queue-rank>#3\/3 · P2</)
    const ranks = [...data.aliceRepoPage.matchAll(/data-queue-rank>/g)]
    assert.equal(ranks.length, 1, 'one queued job on this repository; the rank rides inside the job cell')
    // Still the four labelled columns: no fifth column was added.
    const jobTable = /<table class="job-table[^"]*" id="repo-jobs-table"[\s\S]*?<\/table>/.exec(data.aliceRepoPage)?.[0]
    assert.ok(jobTable, 'the repository page renders its job table')
    assert.equal([...jobTable.matchAll(/data-label="/g)].length, 4)
  } finally {
    await data.built.close()
  }
})

test('the same facts render in English', async () => {
  const data = await fixture('en')
  try {
    assert.equal(textOf(data.aliceJobPage, 'data-job-queue-position'), 'Queue position 3 of 3 · priority P2 (manual)')
    assert.equal(textOf(data.aliceJobPage, 'data-queue-others'), '1 other queued job is ahead; its details are not shown.')
    assert.match(data.aliceRepoPage, /data-queue-rank>#3\/3 · P2</)
  } finally {
    await data.built.close()
  }
})

// #1683: the queue's position is a promise about who runs next, so the rank has
// to read the keys the claimer reads: `priority DESC, queue_seq ASC, id ASC`.
// `created_at` is not one of them — `updateJob` re-tickets a job's `queue_seq`
// when its priority really changes (`#545`), so arrival time and queue position
// diverge by design.
test('the rank follows the claimer after a priority change re-tickets a queued job', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'queue-retick', status: 'approved' })
    // jobs_one_active_per_repo allows one queued row per repository, and the
    // order is instance-wide, so the two rows live in two repositories.
    const repo = (id: string): string => store.createRepo({ id, userId: user.id, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 }).id
    store.createJob({ id: 'job_a', repoId: repo('repo_a'), userId: user.id, trigger: 'manual', goal: '', callbackHash: 'h', platformTokenHash: 'p', priority: 5, createdAt: '2026-11-13T10:00:00.000Z' })
    store.createJob({ id: 'job_b', repoId: repo('repo_b'), userId: user.id, trigger: 'manual', goal: '', callbackHash: 'h', platformTokenHash: 'p', priority: 5, createdAt: '2026-11-13T10:01:00.000Z' })
    // Raise and lower A's priority: each real change appends it to the queue tail.
    store.updateJob('job_a', { priority: 9 })
    store.updateJob('job_a', { priority: 5 })
    const queued = store.listQueuedJobs()
    assert.equal(rankQueued(queued, 'job_b')?.position, 1, 'the re-ticketed job has fallen behind B')
    assert.equal(rankQueued(queued, 'job_a')?.position, 2, 'even though A arrived first')
    assert.equal(store.claimQueuedJob('dev1-test', 60_000)?.id, 'job_b', 'the rank names the row the claimer returns')
  } finally {
    store.close()
  }
})

test('the rank breaks a queue_seq tie by id, like the claimer', () => {
  const queued = [
    row('zeta', 10, '2026-11-13T10:01:00.000Z', 'user_a', 'queued', 7),
    row('alpha', 10, '2026-11-13T10:02:00.000Z', 'user_a', 'queued', 7),
  ]
  assert.equal(rankQueued(queued, 'alpha')?.position, 1, 'a queue_seq tie is broken by id, not by arrival')
  assert.equal(rankQueued(queued, 'zeta')?.position, 2)
})

// #1683: the rendered position and the row `listQueuedJobs` (and therefore the
// claimer) puts at that index must be the same row, in every queue shape.
test('listQueuedJobs order and the rendered position agree', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'queue-agree', status: 'approved' })
    let n = 0
    const enqueue = (priority: number, createdAt: string): string => {
      n += 1
      const id = `job_${String(n).padStart(2, '0')}`
      const repo = store.createRepo({ id: `repo_${n}`, userId: user.id, owner: 'o', name: `agree${n}`, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
      return store.createJob({ id, repoId: repo.id, userId: user.id, trigger: 'manual', goal: '', callbackHash: 'h', platformTokenHash: 'p', priority, createdAt }).id
    }
    // Different priorities, then one level with two tickets.
    enqueue(5, '2026-11-13T10:00:00.000Z')
    enqueue(9, '2026-11-13T10:01:00.000Z')
    enqueue(9, '2026-11-13T10:02:00.000Z')
    enqueue(1, '2026-11-13T10:03:00.000Z')
    const queued = store.listQueuedJobs()
    assert.deepEqual(queued.map((job) => job.id), ['job_02', 'job_03', 'job_01', 'job_04'])
    for (const [index, job] of queued.entries()) {
      assert.equal(rankQueued(queued, job.id)?.position, index + 1, `${job.id} is rendered where the queue puts it`)
    }
  } finally {
    store.close()
  }
})
