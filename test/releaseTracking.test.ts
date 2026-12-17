import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { MockRunner } from '../src/jobs/mock.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { draftBody, reconcileRelease, selectWorkflowRun, trackingUpdate } from '../src/releases/tracking.js'
import { MemoryMailer, flashOf, formBody, json, makeUser, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #546 slice 3: a tag is followed by its workflow run. The tests drive the real
// GithubClient against a fake API so the request shapes and the decision are
// tested together: success prepares exactly one draft, a failure prepares none,
// an existing Release is external, and a second reconcile is a no-op.

const TARGET = 'a'.repeat(40)
const TAG = 'v1.4.0'
const DRAFT_URL = 'https://github.com/o/r/releases/500'

interface RunOverrides {
  id?: number
  status?: string
  conclusion?: string | null
  headSha?: string
  headBranch?: string | null
  path?: string | null
  runAttempt?: number
}

function run(overrides: RunOverrides = {}) {
  return {
    id: overrides.id ?? 123,
    name: 'release',
    path: overrides.path === undefined ? '.github/workflows/release.yml' : overrides.path,
    status: overrides.status ?? 'completed',
    conclusion: overrides.conclusion === undefined ? 'success' : overrides.conclusion,
    head_sha: overrides.headSha ?? TARGET,
    head_branch: overrides.headBranch === undefined ? TAG : overrides.headBranch,
    run_attempt: overrides.runAttempt ?? 1,
    html_url: `https://github.com/o/r/actions/runs/${overrides.id ?? 123}`,
    event: 'push',
  }
}

function job(name: string, conclusion: string | null, status = 'completed') {
  return { id: Math.floor(Math.random() * 1_000_000), name, status, conclusion }
}

interface HarnessOptions {
  runs?: Array<ReturnType<typeof run>>
  jobs?: Array<ReturnType<typeof job>>
  release?: Record<string, unknown> | null
  createStatus?: number
  raceRelease?: Record<string, unknown>
}

async function harness(options: HarnessOptions = {}) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
  let existing = options.release ?? null
  const server = await startFakeServer(async (request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    const raw = await readBody(request)
    let body: Record<string, unknown> | null = null
    try {
      body = raw.length === 0 ? null : JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    } catch {
      body = null
    }
    calls.push({ method, url, body })
    if (method === 'GET' && url.startsWith('/repos/o/r/releases/tags/')) {
      return existing === null ? json(response, 404, { message: 'Not Found' }) : json(response, 200, existing)
    }
    if (method === 'GET' && url.startsWith('/repos/o/r/actions/runs?')) {
      return json(response, 200, { total_count: (options.runs ?? []).length, workflow_runs: options.runs ?? [] })
    }
    if (method === 'GET' && /\/repos\/o\/r\/actions\/runs\/\d+\/jobs/.test(url)) {
      return json(response, 200, { total_count: (options.jobs ?? []).length, jobs: options.jobs ?? [] })
    }
    if (method === 'POST' && url === '/repos/o/r/releases') {
      if (options.createStatus !== undefined) {
        if (options.raceRelease !== undefined) existing = options.raceRelease
        return json(response, options.createStatus, { message: 'Validation Failed' })
      }
      existing = {
        id: 500,
        tag_name: body?.tag_name,
        name: body?.name,
        draft: true,
        prerelease: body?.prerelease,
        html_url: DRAFT_URL,
        target_commitish: body?.target_commitish,
      }
      return json(response, 201, existing)
    }
    if (method === 'PATCH' && url.startsWith('/repos/o/r/releases/')) return json(response, 200, {})
    return json(response, 404, { message: 'Not Found' })
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: server.url } })
  const client = new GithubClient('gh-token', config.github.apiBase)
  return {
    client,
    calls,
    server,
    config,
    release: () => existing,
    close: async () => { await server.close() },
  }
}

function input(overrides: { draftReleaseId?: number | null; prerelease?: boolean } = {}) {
  return {
    owner: 'o',
    name: 'r',
    tagName: TAG,
    targetSha: TARGET,
    prerelease: overrides.prerelease ?? false,
    draftReleaseId: overrides.draftReleaseId ?? null,
  }
}

// #1755: `reconcileRelease` reads three pages of jobs (300) and calls the run
// green only when every job is green. A full third page means the list may
// continue, so that "all green" would describe a set the read never finished;
// the tracker refuses instead, and prepares no draft.
test('#1755 a job list that fills the third page is refused instead of called green', async () => {
  const green = Array.from({ length: 100 }, (_, index) => job(`job-${String(index)}`, 'success'))
  const outrun = await harness({ runs: [run()], jobs: green })
  try {
    await assert.rejects(
      () => reconcileRelease(outrun.client, input()),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /more jobs than the 3 pages/.test(error.message),
      'a full third page means another page may exist; the run cannot be called green',
    )
    assert.equal(outrun.calls.filter((call) => call.method === 'POST').length, 0, 'no draft is prepared from a truncated list')
  } finally {
    await outrun.close()
  }
})

test('the newest run for the tag commit is selected over an unrelated run', () => {
  const info = (id: number, headSha: string) => ({
    id,
    name: 'release',
    path: '.github/workflows/release.yml',
    status: 'completed',
    conclusion: 'success',
    headSha,
    headBranch: TAG,
    runAttempt: 1,
    htmlUrl: `https://github.com/o/r/actions/runs/${id}`,
    event: 'push',
  })
  const older = info(20, TARGET)
  const unrelated = info(30, 'b'.repeat(40))
  const chosen = selectWorkflowRun([unrelated, older], TARGET)
  assert.equal(chosen?.id, 20, 'a run whose head is not the tag commit must not win')
  assert.equal(selectWorkflowRun([], TARGET), null)
})

test('a run for another commit or another workflow never supplies the draft', async () => {
  // Finding 1 of the review: the selection used to fall back to any run in the
  // window, so a ci.yml run at the tag commit, or an older release.yml run for a
  // different tag, produced a draft whose body claimed the release workflow ran.
  const otherWorkflow = await harness({ runs: [run({ id: 300, path: '.github/workflows/ci.yml' })] })
  try {
    const result = await reconcileRelease(otherWorkflow.client, input())
    assert.equal(result.status, 'run_missing', 'a ci.yml run at the tag commit is not the release workflow')
    assert.equal(otherWorkflow.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
    const listed = otherWorkflow.calls.filter((call) => call.method === 'GET' && call.url.startsWith('/repos/o/r/actions/runs?'))
    assert.ok(listed.length > 0, 'the run list is read')
    assert.ok(listed.every((call) => call.url.includes(`branch=${TAG}`)), 'the run list is bounded to the tag ref')
  } finally {
    await otherWorkflow.close()
  }

  const otherCommit = await harness({ runs: [run({ id: 301, headSha: 'b'.repeat(40), headBranch: 'v1.3.0' })] })
  try {
    const result = await reconcileRelease(otherCommit.client, input())
    assert.equal(result.status, 'run_missing', 'an older release.yml run for another tag is not this tag’s run')
    assert.equal(otherCommit.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
  } finally {
    await otherCommit.close()
  }

  const selected = (id: number, headSha: string, path = '.github/workflows/release.yml') => ({
    id,
    name: 'release',
    path,
    status: 'completed',
    conclusion: 'success',
    headSha,
    headBranch: TAG,
    runAttempt: 1,
    htmlUrl: `https://github.com/o/r/actions/runs/${id}`,
    event: 'push',
  })
  assert.equal(selectWorkflowRun([selected(310, 'b'.repeat(40))], TARGET), null, 'a run for another commit is never selected')
  assert.equal(selectWorkflowRun([selected(311, TARGET, '.github/workflows/ci.yml')], TARGET), null, 'another workflow at the tag commit is never selected')
  assert.equal(selectWorkflowRun([selected(312, TARGET)], TARGET)?.id, 312, 'the release workflow at the tag commit still wins')
})

test('the draft this row prepared stays ours after the human publishes it', async () => {
  // Finding 2 of the review: the row used to call its own Release external once
  // it was no longer a draft, and dropped the pointer the page links.
  const published = { id: 500, tag_name: TAG, draft: false, prerelease: false, html_url: DRAFT_URL }
  const h = await harness({ release: published })
  try {
    const result = await reconcileRelease(h.client, input({ draftReleaseId: 500 }))
    assert.equal(result.status, 'draft_published')
    const update = trackingUpdate(result, { draftReleaseId: '500', draftUrl: DRAFT_URL })
    assert.equal(update.status, 'draft_published')
    assert.equal(update.draftReleaseId, '500', 'the pointer to our own Release is kept')
    assert.equal(update.draftUrl, DRAFT_URL)
    assert.equal(update.externalReleaseId, null, 'our own Release is never recorded as someone else’s')
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 0)
  } finally {
    await h.close()
  }
})

test('a successful run with success, neutral and skipped jobs creates exactly one draft', async () => {
  const h = await harness({
    runs: [run()],
    jobs: [job('build', 'success'), job('docs', 'neutral'), job('optional', 'skipped')],
  })
  try {
    const result = await reconcileRelease(h.client, input())
    assert.equal(result.status, 'draft_created')
    const creates = h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases')
    assert.equal(creates.length, 1)
    const body = creates[0]?.body ?? {}
    assert.equal(body.draft, true, 'the only publish-capable field is fixed to draft')
    assert.equal(body.tag_name, TAG)
    assert.equal(body.target_commitish, TARGET)
    assert.equal(body.prerelease, false)
    assert.equal(body.body, draftBody(TAG))
    assert.equal(h.calls.filter((call) => call.method === 'PATCH').length, 0, 'nothing is published or edited')

    const update = trackingUpdate(result)
    assert.equal(update.status, 'draft_created')
    assert.equal(update.runId, '123')
    assert.equal(update.runAttempt, 1)
    assert.equal(update.conclusion, 'success')
    assert.equal(update.workflowName, 'release')
    assert.equal(update.draftReleaseId, '500')
    assert.equal(update.draftUrl, DRAFT_URL)

    const again = await reconcileRelease(h.client, input({ draftReleaseId: 500 }))
    assert.equal(again.status, 'draft_exists')
    assert.equal(h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 1, 'a second check does not create a second draft')
  } finally {
    await h.close()
  }
})

test('a failed, cancelled or timed-out run records failure and creates no draft', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const h = await harness({ runs: [run({ conclusion })], jobs: [job('build', 'success')] })
    try {
      const result = await reconcileRelease(h.client, input())
      assert.equal(result.status, 'run_failed', conclusion)
      assert.equal(h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
      assert.equal(trackingUpdate(result).conclusion, conclusion)
    } finally {
      await h.close()
    }
  }
})

test('one failed job fails the release even when the run says success', async () => {
  const h = await harness({ runs: [run()], jobs: [job('build', 'success'), job('deploy', 'failure')] })
  try {
    const result = await reconcileRelease(h.client, input())
    assert.equal(result.status, 'run_failed')
    assert.equal((result as { conclusion?: string }).conclusion, 'failure')
    assert.equal(h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
  } finally {
    await h.close()
  }
})

test('an in-progress run or job stays tracking and creates no draft', async () => {
  const running = await harness({ runs: [run({ status: 'in_progress', conclusion: null })] })
  try {
    const result = await reconcileRelease(running.client, input())
    assert.equal(result.status, 'running')
    assert.equal(trackingUpdate(result).status, 'running')
    assert.equal(running.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
  } finally {
    await running.close()
  }
  const unfinished = await harness({ runs: [run()], jobs: [job('build', 'success'), job('publish', null, 'in_progress')] })
  try {
    const result = await reconcileRelease(unfinished.client, input())
    assert.equal(result.status, 'running')
    assert.equal(unfinished.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
  } finally {
    await unfinished.close()
  }
})

test('an existing Release is external and is never duplicated', async () => {
  const h = await harness({
    release: { id: 77, tag_name: TAG, draft: false, prerelease: false, html_url: 'https://github.com/o/r/releases/77' },
  })
  try {
    const result = await reconcileRelease(h.client, input())
    assert.equal(result.status, 'external_release')
    assert.equal(trackingUpdate(result).externalReleaseId, '77')
    assert.equal(h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 0)
    assert.equal(h.calls.filter((call) => call.url.startsWith('/repos/o/r/actions/runs')).length, 0, 'an external Release is decided before the run is read')
  } finally {
    await h.close()
  }
})

test('a missing run stays tracking and records no run id', async () => {
  const h = await harness({ runs: [] })
  try {
    const result = await reconcileRelease(h.client, input())
    assert.equal(result.status, 'run_missing')
    const update = trackingUpdate(result)
    assert.equal(update.status, 'run_missing')
    assert.equal(update.runId, null)
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 0)
  } finally {
    await h.close()
  }
})

test('a 422 on create re-reads the tag and records the raced Release instead of a second one', async () => {
  const h = await harness({
    runs: [run()],
    jobs: [job('build', 'success')],
    createStatus: 422,
    raceRelease: { id: 88, tag_name: TAG, draft: false, prerelease: false, html_url: 'https://github.com/o/r/releases/88' },
  })
  try {
    const result = await reconcileRelease(h.client, input())
    assert.equal(result.status, 'external_release')
    assert.equal(trackingUpdate(result).externalReleaseId, '88')
    assert.equal(h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 1, 'the write was attempted once and never retried')
  } finally {
    await h.close()
  }
})

// The route is the maintainer surface; it must update the tracked row from the
// fake API and must authorize by the acting member's role, never `repo_role`.
interface RouteOptions {
  repoRole?: 'maintainer' | 'developer' | null
  memberRole?: 'developer' | 'maintainer'
}

async function routeHarness(options: RouteOptions = {}) {
  const h = await harness({ runs: [run()], jobs: [job('build', 'success')] })
  const store = new Store(':memory:')
  const built = await buildApp({ config: h.config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'release-track-user', status: 'approved' })
  const member = makeUser(store, { login: 'release-track-member', status: 'approved' })
  const repoRole = options.repoRole === undefined ? 'maintainer' : options.repoRole
  const repo = store.createRepo({
    id: 'repo_release_track',
    userId: user.id,
    owner: 'o',
    name: 'r',
    defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', h.config.tokenEncryptionKey),
    permission: 'admin',
    ...(repoRole === null ? {} : { repoRole }),
    autoMerge: false,
    roleCheckedAt: new Date().toISOString(),
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  if (options.memberRole !== undefined) store.addRepoMember({ repoId: repo.id, userId: member.id, role: options.memberRole, grantedBy: user.id })
  const release = store.recordRelease({
    repoId: repo.id,
    userId: user.id,
    version: TAG,
    tagName: TAG,
    targetSha: TARGET,
    tagObjectSha: 'c'.repeat(40),
    previousTag: null,
    actor: user.login,
  })
  assert.ok(release)
  const session = sessionFor(built, options.memberRole === undefined ? user : member)
  const post = () => built.app.inject({
    method: 'POST',
    url: `/repos/${repo.id}/releases/${release.id}/check`,
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf: session.csrf }),
  })
  return {
    h,
    store,
    repo,
    release,
    user,
    member,
    post,
    close: async () => { await built.close(); await h.close() },
  }
}

test('the maintainer check route records the run and prepares one draft', async () => {
  const r = await routeHarness()
  try {
    const posted = await r.post()
    assert.equal(posted.statusCode, 302)
    // #472 slice 3: the outcome is one-shot, so it travels in the flash rather
    // than in the address bar the user keeps and reloads.
    assert.doesNotMatch(String(posted.headers.location), /checked=/)
    assert.equal(flashOf(posted)?.outcome?.key, 'checked')
    const row = r.store.releaseById(r.release.id)
    assert.equal(row?.status, 'draft_created')
    assert.equal(row?.run_id, '123')
    assert.equal(row?.draft_release_id, '500')
    assert.equal(row?.draft_url, DRAFT_URL)
    assert.equal(r.h.calls.filter((call) => call.method === 'POST' && call.url === '/repos/o/r/releases').length, 1)
  } finally {
    await r.close()
  }
})

// #1929: authorization reads the acting member's role, never the connection's
// `repo_role`. A developer member of a declared-maintainer connection is refused
// before any GitHub call or tracking write; the owner and a maintainer member are
// not refused because the connection's chosen upstream role is NULL or developer.
test('a developer member cannot run the check route on a declared-maintainer connection', async () => {
  const r = await routeHarness({ repoRole: 'maintainer', memberRole: 'developer' })
  try {
    const posted = await r.post()
    assert.equal(posted.statusCode, 302)
    assert.match(flashOf(posted)?.error?.text ?? '', /只有 maintainer 可以检查发布工作流/)
    const row = r.store.releaseById(r.release.id)
    assert.equal(row?.status, 'tagged', 'a developer member ran the release check')
    assert.equal(row?.run_id, null)
    assert.equal(r.h.calls.length, 0, 'a refused check called GitHub')
  } finally {
    await r.close()
  }
})

test('the owner runs the check route when the connection has no chosen upstream role', async () => {
  const r = await routeHarness({ repoRole: null })
  try {
    const posted = await r.post()
    assert.equal(posted.statusCode, 302)
    assert.equal(flashOf(posted)?.outcome?.key, 'checked', `the owner was refused: ${flashOf(posted)?.error?.text ?? ''}`)
    const row = r.store.releaseById(r.release.id)
    assert.equal(row?.status, 'draft_created')
    assert.equal(row?.run_id, '123')
    assert.equal(r.h.calls.filter((call) => call.url.startsWith('/repos/o/r/actions/runs')).length > 0, true)
  } finally {
    await r.close()
  }
})

test('a maintainer member runs the check route on a declared-developer connection', async () => {
  const r = await routeHarness({ repoRole: 'developer', memberRole: 'maintainer' })
  try {
    const posted = await r.post()
    assert.equal(posted.statusCode, 302)
    assert.equal(flashOf(posted)?.outcome?.key, 'checked', `a maintainer member was refused: ${flashOf(posted)?.error?.text ?? ''}`)
    assert.equal(r.store.releaseById(r.release.id)?.status, 'draft_created')
  } finally {
    await r.close()
  }
})
