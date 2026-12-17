import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import type { RepoRow } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner } from '../src/jobs/runner.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import { json, makeUser, MemoryMailer, startFakeServer, testConfig } from './helpers.js'

// The origin every accepted URL in this file lives on. The repo row records it,
// so prOrigin() must derive it from the row and never from a literal host.
const ORIGIN = 'https://ghe.example.com'

interface Harness {
  store: Store
  jobs: Jobs
  repo: RepoRow
  requests: string[]
  close: () => Promise<void>
  // #1624: the review follow-up asks GitHub for the pull request head. A test
  // sets this to answer that read; leaving it undefined keeps every read a 404.
  setPullHead: (head: string | undefined) => void
}

async function harness(options: { apiBase?: string; upstreamHtmlUrl?: string | null; forkHtmlUrl?: string | null; defaultBranch?: string; upstreamDefaultBranch?: string; targetBranch?: string } = {}): Promise<Harness> {
  const requests: string[] = []
  let pullHead: string | undefined
  const server = await startFakeServer((request, response) => {
    requests.push(`${request.method ?? 'GET'} ${request.url ?? ''}`)
    if ((request.method ?? 'GET') === 'GET' && request.url === '/repos/o/r/pulls/12' && pullHead !== undefined) {
      return json(response, 200, { number: 12, html_url: `${ORIGIN}/o/r/pull/12`, title: 'fix', state: 'open', head: { ref: 'fledge/fix', sha: pullHead }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean', draft: false, merged: false })
    }
    json(response, 404, { message: 'Not Found' })
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: options.apiBase ?? server.url } })
  const store = new Store(':memory:')
  const runner: Runner = { name: 'noop', async run() { return { status: 'running' } } }
  const jobs = new Jobs(store, config, runner, new MemoryMailer())
  const user = makeUser(store, { login: 'callback-url-user', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_callback_urls',
    userId: user.id,
    owner: 'o',
    name: 'r',
    defaultBranch: options.defaultBranch ?? 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey),
    permission: 'admin',
    repoRole: 'maintainer',
    autoMerge: false,
    roleCheckedAt: new Date().toISOString(),
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
    upstreamHtmlUrl: options.upstreamHtmlUrl === undefined ? `${ORIGIN}/o/r` : options.upstreamHtmlUrl,
    forkHtmlUrl: options.forkHtmlUrl ?? null,
    ...(options.upstreamDefaultBranch === undefined ? {} : { upstreamDefaultBranch: options.upstreamDefaultBranch }),
    ...(options.targetBranch === undefined ? {} : { targetBranch: options.targetBranch }),
  })
  return { store, jobs, repo, requests, close: async () => { store.close(); await server.close() }, setPullHead: (head) => { pullHead = head } }
}

let jobCounter = 0

function runningJob(h: Harness, kind = 'iterate', options: { baseBranch?: string; branch?: string | null } = {}): { id: string; secret: string } {
  jobCounter += 1
  const id = `job_callback_url_${jobCounter}`
  const secret = `callback-url-secret-${jobCounter}`
  // The first job keeps the harness repository so follow-up assertions can see
  // it; later jobs get their own repository row to keep the one-active-job
  // invariant while several callbacks are in flight.
  const useBase = h.store.listJobsForRepo(h.repo.id, 1).length === 0
  const repo = useBase ? h.repo : h.store.createRepo({
    id: `repo_callback_url_${jobCounter}`,
    userId: h.repo.user_id,
    owner: h.repo.owner,
    name: `${h.repo.name}-${jobCounter}`,
    defaultBranch: h.repo.default_branch,
    tokenEnc: h.repo.token_enc,
    permission: h.repo.permission,
    repoRole: h.repo.repo_role,
    autoMerge: h.repo.auto_merge === 1,
    roleCheckedAt: h.repo.role_checked_at,
    goal: h.repo.goal,
    autoIterate: h.repo.auto_iterate === 1,
    intervalMinutes: h.repo.interval_minutes,
    upstreamOwner: h.repo.upstream_owner,
    upstreamName: h.repo.upstream_name,
    upstreamDefaultBranch: h.repo.upstream_default_branch,
    upstreamHtmlUrl: h.repo.upstream_html_url,
    forkOwner: h.repo.fork_owner,
    forkName: h.repo.fork_name,
    forkDefaultBranch: h.repo.fork_default_branch,
    forkHtmlUrl: h.repo.fork_html_url,
    targetBranch: h.repo.target_branch,
    isFork: h.repo.is_fork === 1,
    canReview: h.repo.can_review === 1,
    canCreateIssue: h.repo.can_create_issue === 1,
  })
  h.store.createJob({
    id,
    repoId: repo.id,
    userId: h.repo.user_id,
    trigger: 'manual',
    goal: 'g',
    callbackHash: sha256Hex(secret),
    platformTokenHash: '',
    kind,
    baseBranch: options.baseBranch ?? 'main',
  })
  h.store.updateJob(id, {
    status: 'running',
    ...(options.branch === null ? {} : { branch: options.branch ?? 'fledge/job' }),
    started_at: new Date().toISOString(),
  })
  return { id, secret }
}

function count(h: Harness, sql: string): number {
  return Number(h.store.get<{ n: number }>(sql)?.n ?? 0)
}

test('a terminal callback drops a foreign prUrl and issueUrl to null before any GitHub call', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h)
    const result = await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      prUrl: 'https://evil.example/o/r/pull/1',
      issueUrl: 'https://evil.example/o/r/issues/1',
      summary: 'done',
    })
    assert.equal(result.ok, true, result.error ?? 'no error')
    const job = h.store.getJob(id)!
    assert.equal(job.status, 'succeeded')
    assert.equal(job.pr_url, null, 'a foreign origin must not be stored')
    assert.equal(job.issue_url, null, 'a foreign origin must not be stored')
    assert.deepEqual(h.requests, [], 'a value rejected at the callback must never reach GitHub')
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM work_items'), 0, 'no work item may be created from an unplaceable link')
  } finally {
    await h.close()
  }
})

test('a terminal callback still stores and verifies a link on the repository origin', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h)
    const prUrl = `${ORIGIN}/o/r/pull/12`
    const issueUrl = `${ORIGIN}/o/r/issues/7`
    const result = await h.jobs.handleCallback(id, secret, { status: 'succeeded', prUrl, issueUrl, summary: 'done' })
    assert.equal(result.ok, true, result.error ?? 'no error')
    const job = h.store.getJob(id)!
    assert.equal(job.pr_url, prUrl)
    assert.equal(job.issue_url, issueUrl)
    assert.ok(h.requests.length >= 1, 'the stored PR link still goes through verification')
  } finally {
    await h.close()
  }
})

// #1691: the column is a job's PR identity. The merge webhook compares GitHub's
// canonical `html_url` against it, and every reader compares exact strings, so a
// callback that stores the URL as typed (`?diff=split`, a trailing slash) makes
// two identities for one pull request and the merge updates no row.
test('a callback stores the canonical pull request URL', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h)
    const result = await h.jobs.handleCallback(id, secret, { status: 'succeeded', prUrl: `${ORIGIN}/o/r/pull/12?diff=split#discussion`, summary: 'done' })
    assert.equal(result.ok, true, result.error ?? 'no error')
    assert.equal(h.store.getJob(id)!.pr_url, `${ORIGIN}/o/r/pull/12`, 'the query and the fragment are not part of the identity')
  } finally {
    await h.close()
  }
})

test('look-alike and malformed links are dropped instead of stored', async () => {
  const h = await harness()
  try {
    const cases: Array<[string, string]> = [
      ['a foreign origin', 'https://evil.example/o/r/pull/1'],
      ['the right origin and another repository', `${ORIGIN}/other/repo/pull/1`],
      ['a userinfo segment in front of a foreign host', `${ORIGIN}@evil.example/o/r/pull/1`],
      ['credentials on the right host', `https://evil.example@${ORIGIN.slice('https://'.length)}/o/r/pull/1`],
      ['a non-https scheme', `http://${ORIGIN.slice('https://'.length)}/o/r/pull/1`],
      ['a path that names no pull request', `${ORIGIN}/o/r/tree/main`],
      ['a pull request path with an extra segment', `${ORIGIN}/o/r/pull/12/files`],
    ]
    for (const [label, prUrl] of cases) {
      const { id, secret } = runningJob(h)
      const result = await h.jobs.handleCallback(id, secret, { status: 'running', prUrl, summary: 'alive' })
      assert.equal(result.ok, true, `${label}: ${result.error ?? 'no error'}`)
      assert.equal(h.store.getJob(id)?.pr_url, null, `${label} must not be stored`)
    }
  } finally {
    await h.close()
  }
})

test('an issue link must name /issues/<n>, not a pull request path', async () => {
  const h = await harness()
  try {
    const pullAsIssue = runningJob(h)
    const pullResult = await h.jobs.handleCallback(pullAsIssue.id, pullAsIssue.secret, { status: 'running', issueUrl: `${ORIGIN}/o/r/pull/12` })
    assert.equal(pullResult.ok, true)
    assert.equal(h.store.getJob(pullAsIssue.id)?.issue_url, null, 'a pull request URL is not an issue URL')

    const issueAsPull = runningJob(h)
    const issueResult = await h.jobs.handleCallback(issueAsPull.id, issueAsPull.secret, { status: 'running', prUrl: `${ORIGIN}/o/r/issues/12` })
    assert.equal(issueResult.ok, true)
    assert.equal(h.store.getJob(issueAsPull.id)?.pr_url, null, 'an issue URL is not a pull request URL')
  } finally {
    await h.close()
  }
})

test('the accepted origin comes from the repository row, then the API base, never a literal host', async () => {
  // The recorded html_url wins, and the rule follows the row rather than a constant.
  const recorded = await harness({ upstreamHtmlUrl: `${ORIGIN}/o/r` })
  try {
    const own = runningJob(recorded)
    await recorded.jobs.handleCallback(own.id, own.secret, { status: 'running', prUrl: `${ORIGIN}/o/r/pull/12` })
    assert.equal(recorded.store.getJob(own.id)?.pr_url, `${ORIGIN}/o/r/pull/12`)

    const literal = runningJob(recorded)
    await recorded.jobs.handleCallback(literal.id, literal.secret, { status: 'running', prUrl: 'https://github.com/o/r/pull/12' })
    assert.equal(recorded.store.getJob(literal.id)?.pr_url, null, 'github.com is not this row\'s origin')
  } finally {
    await recorded.close()
  }

  // No html_url: the public API base maps to github.com.
  const publicInstance = await harness({ upstreamHtmlUrl: null, apiBase: 'https://api.github.com' })
  try {
    const job = runningJob(publicInstance)
    await publicInstance.jobs.handleCallback(job.id, job.secret, { status: 'running', prUrl: 'https://github.com/o/r/pull/12' })
    assert.equal(publicInstance.store.getJob(job.id)?.pr_url, 'https://github.com/o/r/pull/12')
  } finally {
    await publicInstance.close()
  }

  // No html_url on a self-hosted API base: drop the `api.` label and the path.
  const gheApi = await harness({ upstreamHtmlUrl: null, apiBase: 'https://api.ghe.example.com/api/v3' })
  try {
    const job = runningJob(gheApi)
    await gheApi.jobs.handleCallback(job.id, job.secret, { status: 'running', prUrl: `${ORIGIN}/o/r/pull/12` })
    assert.equal(gheApi.store.getJob(job.id)?.pr_url, `${ORIGIN}/o/r/pull/12`)
  } finally {
    await gheApi.close()
  }

  // Only the fork html_url is recorded.
  const forkOnly = await harness({ upstreamHtmlUrl: null, forkHtmlUrl: `${ORIGIN}/o/r`, apiBase: 'https://api.github.com' })
  try {
    const job = runningJob(forkOnly)
    await forkOnly.jobs.handleCallback(job.id, job.secret, { status: 'running', prUrl: `${ORIGIN}/o/r/pull/12` })
    assert.equal(forkOnly.store.getJob(job.id)?.pr_url, `${ORIGIN}/o/r/pull/12`)
  } finally {
    await forkOnly.close()
  }

  // Neither origin is available: every link is refused.
  const nowhere = await harness({ upstreamHtmlUrl: null, apiBase: 'not a url' })
  try {
    const job = runningJob(nowhere)
    const result = await nowhere.jobs.handleCallback(job.id, job.secret, { status: 'running', prUrl: 'https://github.com/o/r/pull/12' })
    assert.equal(result.ok, true)
    assert.equal(nowhere.store.getJob(job.id)?.pr_url, null)
  } finally {
    await nowhere.close()
  }
})

test('an absent link leaves the stored value alone while an unplaceable one resolves to null', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h)
    const valid = `${ORIGIN}/o/r/pull/12`
    await h.jobs.handleCallback(id, secret, { status: 'running', prUrl: valid })
    assert.equal(h.store.getJob(id)?.pr_url, valid)

    await h.jobs.handleCallback(id, secret, { status: 'running', summary: 'alive' })
    assert.equal(h.store.getJob(id)?.pr_url, valid, 'a heartbeat without prUrl must not clear a stored link')

    const terminal = await h.jobs.handleCallback(id, secret, { status: 'succeeded', prUrl: 'https://evil.example/o/r/pull/1', summary: 'done' })
    assert.equal(terminal.ok, true)
    assert.equal(h.store.getJob(id)?.pr_url, null, 'a present but unplaceable URL resolves to null')
  } finally {
    await h.close()
  }
})

// #1628: the parser refused an unusable follow-up branch out loud but dropped
// every other unusable entry with a bare `continue`, so the callback answered
// 200 and the reviewer's request disappeared. Each entry class is now a 400 that
// names the entry, before the fingerprint or any write.
test('#1628 AC 1: an unplaceable follow-up prUrl is a 400 naming the entry and changes nothing', async () => {
  const h = await harness()
  try {
    const cases: Array<[unknown, string]> = [
      ['https://evil.example/o/r/pull/1', 'another origin'],
      [`${ORIGIN}/o/r/issues/1`, 'not a pull URL'],
      [`${ORIGIN}/o/r/pull/12?pad=${'y'.repeat(500)}`, 'longer than the column bound'],
      [42, 'not a string'],
      [undefined, 'absent'],
    ]
    for (const [prUrl, label] of cases) {
      const { id, secret } = runningJob(h, 'review')
      const before = h.store.getJob(id)!
      const settingsBefore = JSON.stringify(h.store.listSettings(''))
      const jobsBefore = h.store.listJobsForRepo(h.repo.id, 50).length
      const result = await h.jobs.handleCallback(id, secret, {
        status: 'succeeded',
        summary: 'done',
        followUps: [{ prUrl, branch: 'fledge/fix' }],
      })
      assert.equal(result.ok, false, `${label} must be refused`)
      assert.equal(result.status, 400, `${label} must be a 400`)
      assert.equal(result.error, 'followUps[0].prUrl must be a pull request URL in this repository', `${label}: ${result.error ?? ''}`)
      const after = h.store.getJob(id)!
      assert.equal(after.status, before.status, `${label}: the terminal transition did not run`)
      assert.equal(after.callback_fingerprint, before.callback_fingerprint, `${label}: no fingerprint is written`)
      assert.equal(after.decision_json, before.decision_json, `${label}: no decision is written`)
      assert.equal(JSON.stringify(h.store.listSettings('')), settingsBefore, `${label}: no settings row is written`)
      assert.equal(h.store.listJobsForRepo(h.repo.id, 50).length, jobsBefore, `${label}: no follow-up job starts`)
    }
  } finally {
    await h.close()
  }
})

test('#1628 AC 1: a present but unshaped followUps field is a 400, and a non-object entry names its index', async () => {
  const h = await harness()
  try {
    for (const field of [{}, 'one request', { prUrl: `${ORIGIN}/o/r/pull/12` }]) {
      const { id, secret } = runningJob(h, 'review')
      const result = await h.jobs.handleCallback(id, secret, { status: 'succeeded', summary: 'done', followUps: field })
      assert.equal(result.ok, false, `${JSON.stringify(field)} must be refused`)
      assert.equal(result.status, 400)
      assert.equal(result.error, 'followUps must be an array')
    }
    for (const entry of [null, 'x', 7, []]) {
      const { id, secret } = runningJob(h, 'review')
      const result = await h.jobs.handleCallback(id, secret, {
        status: 'succeeded',
        summary: 'done',
        followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch: 'fledge/fix' }, entry],
      })
      assert.equal(result.ok, false, `${JSON.stringify(entry)} must be refused`)
      assert.equal(result.status, 400)
      assert.equal(result.error, 'followUps[1] must be an object')
      assert.deepEqual(h.store.listSettings('pending_followup:'), [], 'a refused callback parks nothing, not even the valid entry')
    }
  } finally {
    await h.close()
  }
})

test('#1628 AC 2: an absent field and an empty list still finish the job and park nothing', async () => {
  const h = await harness()
  try {
    const absent = runningJob(h, 'review')
    const absentResult = await h.jobs.handleCallback(absent.id, absent.secret, { status: 'succeeded', summary: 'done' })
    assert.equal(absentResult.ok, true, absentResult.error ?? 'no error')
    assert.equal(h.store.getJob(absent.id)?.status, 'succeeded')

    const empty = runningJob(h, 'review')
    const emptyResult = await h.jobs.handleCallback(empty.id, empty.secret, { status: 'succeeded', summary: 'done', followUps: [] })
    assert.equal(emptyResult.ok, true, emptyResult.error ?? 'no error')
    assert.equal(h.store.getJob(empty.id)?.status, 'succeeded')
    assert.deepEqual(h.store.listSettings('pending_followup:'), [], 'an empty list parks nothing')
  } finally {
    await h.close()
  }
})

test('a review follow-up on the repository origin still queues one job', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h, 'review')
    const prUrl = `${ORIGIN}/o/r/pull/12`
    const result = await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: [{ prUrl, branch: 'fledge/fix', headSha: 'a'.repeat(40) }],
    })
    assert.equal(result.ok, true, result.error ?? 'no error')
    const followUp = h.store.listJobsForRepo(h.repo.id, 10).find((job) => job.trigger === 'followup')
    assert.ok(followUp !== undefined, 'a placeable follow-up still queues its job')
    assert.equal(followUp.pr_url, prUrl)
    assert.deepEqual(h.store.listSettings('pending_followup:'), [], 'a valid entry queues one job and parks nothing')
  } finally {
    await h.close()
  }
})

// #1624: `queueReviewFollowUps` fell back to `job.id` when the head was
// unresolved, so the parked key, the duplicate key and the revision counter all
// named a head that does not exist. A request with no resolvable head now parks
// without one and is replayed once GitHub answers.
test('#1624 AC 1: an unresolvable head starts no job, charges no counter and parks the request headless', async () => {
  const h = await harness()
  try {
    const prUrl = `${ORIGIN}/o/r/pull/12`
    const { id, secret } = runningJob(h, 'review')
    const result = await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: [{ prUrl, branch: 'fledge/fix', headSha: 'abc123' }],
    })
    assert.equal(result.ok, true, result.error ?? 'no error')
    assert.equal(h.store.listJobsForRepo(h.repo.id, 10).length, 1, 'no follow-up job starts without a head')
    const parked = h.store.listSettings(`pending_followup:${h.repo.id}:`)
    assert.equal(parked.length, 1, 'the request is parked, not dropped')
    assert.equal(parked[0]?.key, `pending_followup:${h.repo.id}:${prUrl}:`, 'the key names no head')
    assert.equal(JSON.parse(parked[0]?.value ?? '{}').headSha, null, 'the parked row carries no head')
    assert.ok(!parked[0]?.key.includes(id), 'the key never names the review job id')
    assert.deepEqual(h.store.listSettings('revision:'), [], 'no revision counter is charged without a head')
  } finally {
    await h.close()
  }
})

test('#1624 AC 3: the headless parked row replays once the head is known, exactly once', async () => {
  const h = await harness()
  try {
    const prUrl = `${ORIGIN}/o/r/pull/12`
    const sha = 'b'.repeat(40)
    const { id, secret } = runningJob(h, 'review')
    await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: [{ prUrl, branch: 'fledge/fix' }],
    })
    assert.equal(h.store.listSettings(`pending_followup:${h.repo.id}:`).length, 1, 'parked before the head was known')

    h.setPullHead(sha)
    await h.jobs.tick()
    const fixes = h.store.listJobsForRepo(h.repo.id, 50).filter((job) => job.trigger === 'followup')
    assert.equal(fixes.length, 1, 'the parked request starts one fix')
    assert.deepEqual(h.store.listSettings(`pending_followup:${h.repo.id}:`), [], 'the row is released')
    assert.equal(h.store.getSetting(`revision:reviewer:${h.repo.id}:${sha}:${prUrl}`), '1', 'the counter is charged at the resolved head')

    await h.jobs.tick()
    assert.equal(h.store.listJobsForRepo(h.repo.id, 50).filter((job) => job.trigger === 'followup').length, 1, 'the replay happens once')
  } finally {
    await h.close()
  }
})

test('#1624 AC 2: a real head starts one job, charges the counter, and a second request at that head hits the cap', async () => {
  const h = await harness()
  try {
    const prUrl = `${ORIGIN}/o/r/pull/12`
    const sha = 'c'.repeat(40)
    h.store.setSetting(`repo:${h.repo.id}:max_revisions`, '1')
    const { id, secret } = runningJob(h, 'review')
    const result = await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: [{ prUrl, branch: 'fledge/fix', headSha: sha }],
    })
    assert.equal(result.ok, true, result.error ?? 'no error')
    assert.equal(h.store.getSetting(`revision:reviewer:${h.repo.id}:${sha}:${prUrl}`), '1', 'one fix is charged at that head')

    const second = await h.jobs.followUp(h.repo, {
      prUrl,
      branch: 'fledge/fix-again',
      reason: 'review requested changes',
      headSha: sha,
      reviewAuthor: 'reviewer',
      instruction: 'one more change at the same head',
    })
    assert.equal(second.ok, false, 'the cap refuses the second fix at one head')
    assert.equal(second.code, 'REVISION_BUDGET')
    assert.equal(h.store.getSetting(`revision:reviewer:${h.repo.id}:${sha}:${prUrl}`), '1', 'a refused request charges nothing')
  } finally {
    await h.close()
  }
})

// #1602: the follow-up list carries a branch that nothing checked, so an entry
// that could never start a fix became a queued request and the refusal only came
// from `followUp()` after the review job had already finished.
test('AC 1: an invalid follow-up branch is a 400 that leaves the job and the store untouched', async () => {
  const h = await harness()
  try {
    const { id, secret } = runningJob(h, 'review')
    const before = h.store.getJob(id)!
    const settingsBefore = JSON.stringify(h.store.listSettings(''))
    const eventsBefore = h.store.listJobEvents(id).length
    const result = await h.jobs.handleCallback(id, secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch: 'not a branch' }],
    })
    assert.equal(result.ok, false, 'an unstartable branch must not be accepted')
    assert.equal(result.status, 400)
    assert.match(result.error ?? '', /follow-up branch/)
    const after = h.store.getJob(id)!
    assert.equal(after.status, before.status, 'the terminal transition did not run')
    assert.equal(after.callback_fingerprint, before.callback_fingerprint)
    assert.equal(after.decision_json, before.decision_json)
    assert.equal(h.store.listJobEvents(id).length, eventsBefore, 'a refused callback writes no job event')
    assert.equal(JSON.stringify(h.store.listSettings('')), settingsBefore, 'a refused callback writes or deletes no settings row')
    assert.equal(h.store.listJobsForRepo(h.repo.id, 10).length, 1, 'no follow-up job starts')
  } finally {
    await h.close()
  }
})

test('AC 2/3: every refused branch class is refused and every accepted class still passes', async () => {
  const h = await harness()
  try {
    const refused = ['-x', 'a..b', 'x@{1}', 'a b', 'x~1', 'fledge/x.lock', '']
    for (const branch of refused) {
      const { id, secret } = runningJob(h, 'review')
      const result = await h.jobs.handleCallback(id, secret, {
        status: 'succeeded',
        summary: 'done',
        followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch }],
      })
      assert.equal(result.ok, false, `${JSON.stringify(branch)} must be refused`)
      assert.equal(result.status, 400, `${JSON.stringify(branch)} must be a 400`)
      assert.match(result.error ?? '', /follow-up branch/, `${JSON.stringify(branch)}: ${result.error ?? ''}`)
    }
    const accepted = ['fledge/fix-1', 'release/2.0', 'fix/issue-1234']
    for (const branch of accepted) {
      const { id, secret } = runningJob(h, 'review')
      const result = await h.jobs.handleCallback(id, secret, {
        status: 'succeeded',
        summary: 'done',
        followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch }],
      })
      assert.equal(result.ok, true, `${branch} must still pass: ${result.error ?? ''}`)
    }

    const badBase = runningJob(h, 'review')
    const badBaseResult = await h.jobs.handleCallback(badBase.id, badBase.secret, {
      status: 'succeeded',
      followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch: 'fledge/fix', baseBranch: 'a..b' }],
    })
    assert.equal(badBaseResult.ok, false, 'baseBranch follows the same rule when present')
    assert.equal(badBaseResult.status, 400)
    assert.match(badBaseResult.error ?? '', /follow-up branch/)

    const noBase = runningJob(h, 'review')
    const noBaseResult = await h.jobs.handleCallback(noBase.id, noBase.secret, {
      status: 'succeeded',
      followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch: 'fledge/fix' }],
    })
    assert.equal(noBaseResult.ok, true, `an absent baseBranch stays optional: ${noBaseResult.error ?? ''}`)
  } finally {
    await h.close()
  }
})

test('AC 4: a top-level invalid branch and a follow-up branch answer 400 with different messages', async () => {
  const h = await harness()
  try {
    const top = runningJob(h, 'review')
    const topResult = await h.jobs.handleCallback(top.id, top.secret, { status: 'succeeded', branch: 'not a branch' })
    assert.equal(topResult.status, 400)
    assert.equal(topResult.error, 'invalid branch')

    const follow = runningJob(h, 'review')
    const followResult = await h.jobs.handleCallback(follow.id, follow.secret, {
      status: 'succeeded',
      followUps: [{ prUrl: `${ORIGIN}/o/r/pull/12`, branch: 'not a branch' }],
    })
    assert.equal(followResult.status, 400)
    assert.notEqual(followResult.error, topResult.error, 'an operator can tell which field to fix')
    assert.match(followResult.error ?? '', /follow-up/)
  } finally {
    await h.close()
  }
})

// #1949: the top-level callback branch guard rejected only `job.base_branch`,
// so a callback on a job whose base is `develop` accepted `branch: 'main'`, the
// repository's default branch, and wrote it onto the finished job. `followUp`
// already refuses the repository's default, upstream default and target branch.
test('#1949: a callback branch naming the repository default or target branch is refused', async () => {
  const h = await harness({ defaultBranch: 'main', upstreamDefaultBranch: 'main', targetBranch: 'develop' })
  try {
    for (const branch of ['main', 'develop']) {
      const { id, secret } = runningJob(h, 'iterate', { baseBranch: 'develop', branch: null })
      const before = h.store.getJob(id)!
      const eventsBefore = h.store.listJobEvents(id).length
      const result = await h.jobs.handleCallback(id, secret, { status: 'succeeded', branch, summary: 'done' })
      assert.deepEqual(result, { ok: false, status: 400, error: 'invalid branch' }, `${branch} must be refused`)
      const after = h.store.getJob(id)!
      assert.equal(after.status, 'running', `${branch}: the job stays running`)
      assert.equal(after.branch, null, `${branch}: no branch is written`)
      assert.equal(after.callback_fingerprint, before.callback_fingerprint, `${branch}: no fingerprint is written`)
      assert.equal(h.store.listJobEvents(id).length, eventsBefore, `${branch}: a refused callback writes no job event`)
    }
  } finally {
    await h.close()
  }
})

test('#1949: other repository default and upstream default names are refused while a feature branch passes', async () => {
  const h = await harness({ defaultBranch: 'trunk', upstreamDefaultBranch: 'upstream-main', targetBranch: 'develop' })
  try {
    for (const branch of ['trunk', 'upstream-main', 'develop']) {
      const { id, secret } = runningJob(h, 'iterate', { baseBranch: 'develop', branch: null })
      const result = await h.jobs.handleCallback(id, secret, { status: 'succeeded', branch, summary: 'done' })
      assert.deepEqual(result, { ok: false, status: 400, error: 'invalid branch' }, `${branch} must be refused`)
      const after = h.store.getJob(id)!
      assert.equal(after.status, 'running', `${branch}: the job stays running`)
      assert.equal(after.branch, null, `${branch}: no branch is written`)
    }
    const accepted = runningJob(h, 'iterate', { baseBranch: 'develop', branch: null })
    const result = await h.jobs.handleCallback(accepted.id, accepted.secret, { status: 'succeeded', branch: 'fledge/fix', summary: 'done' })
    assert.equal(result.ok, true, result.error ?? 'a feature branch must still pass')
    const after = h.store.getJob(accepted.id)!
    assert.equal(after.status, 'succeeded')
    assert.equal(after.branch, 'fledge/fix')
  } finally {
    await h.close()
  }
})

test('#1949: a job with no repository row keeps the base-branch check and accepts another name', async () => {
  const h = await harness()
  try {
    const secret = 'callback-url-secret-missing-repo'
    const id = 'job_callback_url_missing_repo'
    // The repository row is absent, as after a repository deletion that left a
    // job row behind; the FK is disabled just for the fixture insert.
    h.store.run('PRAGMA foreign_keys = OFF')
    h.store.createJob({
      id,
      repoId: 'repo_missing_for_callback_branch',
      userId: h.repo.user_id,
      trigger: 'manual',
      goal: 'g',
      callbackHash: sha256Hex(secret),
      platformTokenHash: '',
      kind: 'iterate',
      baseBranch: 'develop',
    })
    h.store.run('PRAGMA foreign_keys = ON')
    h.store.updateJob(id, { status: 'running', started_at: new Date().toISOString() })
    const refused = await h.jobs.handleCallback(id, secret, { status: 'succeeded', branch: 'develop' })
    assert.deepEqual(refused, { ok: false, status: 400, error: 'invalid branch' })
    const accepted = await h.jobs.handleCallback(id, secret, { status: 'succeeded', branch: 'main', summary: 'done' })
    assert.equal(accepted.ok, true, accepted.error ?? '')
    assert.equal(h.store.getJob(id)!.status, 'succeeded')
  } finally {
    await h.close()
  }
})
