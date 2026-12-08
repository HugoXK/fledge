// #1227: the admission chain now reaches the duplicate preflight through its own
// module. This suite pins the module-level contract — the guard that keeps a
// non-FlyBot runner from reading the upstream repository, and the early answer
// for a goal that names no issue — so the delegating method in `service.ts` has
// a body it cannot drift from.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { duplicatePreflight } from '../src/jobs/enqueue.js'
import type { Runner } from '../src/jobs/runner.js'
import { GithubApp } from '../src/repos/app.js'
import { GithubClient } from '../src/repos/github.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { json, makeUser, startFakeServer, testConfig } from './helpers.js'

const runner = (name: string): Runner => ({ name, async run() { return { status: 'succeeded' } } })

const harness = (name: string): { store: Store; deps: Parameters<typeof duplicatePreflight>[0]; repoId: string } => {
  const config = testConfig()
  const store = new Store(':memory:')
  const user = makeUser(store, { login: `dup-${name}`, status: 'approved' })
  const repo = store.createRepo({ id: `repo_${name}`, userId: user.id, owner: 'octo', name: 'demo', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  return { store, deps: { store, config, githubApp: new GithubApp(config), runner: runner('flybot') }, repoId: repo.id }
}

test('a runner that is not flybot answers ok without reading the upstream repository', async () => {
  const { store, deps, repoId } = harness('non-flybot')
  try {
    const result = await duplicatePreflight({ ...deps, runner: runner('local') }, store.getRepo(repoId)!, 'Fix #12')
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})

test('a goal that names no issue answers ok before any token is read', async () => {
  const { store, deps, repoId } = harness('no-issue')
  try {
    const result = await duplicatePreflight(deps, store.getRepo(repoId)!, 'Review the repository for one defect')
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})

test('a work item that names an issue on another repository is not this repository\'s duplicate', async () => {
  const { store, deps, repoId } = harness('foreign-item')
  try {
    const item = store.createWorkItem({ id: 'wi_1', repoId, userId: store.getRepo(repoId)!.user_id, title: 'other', issueUrl: 'https://github.com/other/project/issues/7', state: 'proposed', priority: 1 })
    const result = await duplicatePreflight(deps, store.getRepo(repoId)!, 'continue', item.id)
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})

test('#1736 a duplicate check that hit the page cap admits the work and says it was partial', async () => {
  // #1736: the merged read was capped at three pages and returned a bare array,
  // so "the history ended" and "I stopped reading" were the same answer, and the
  // preflight recorded "nothing landed" for a fix that sat past the cap. Work is
  // still admitted on an incomplete read — that fail-open is deliberate — but the
  // record says the check was partial rather than that nothing landed.
  const pageOf = (from: number) => Array.from({ length: 100 }, (_, index) => ({
    number: from + index,
    html_url: `https://github.com/o/dup/pull/${from + index}`,
    title: `Change ${from + index}`,
    body: 'Unrelated work',
    head: { ref: `b${from + index}` },
    base: { ref: 'main' },
    merged_at: '2026-11-09T10:00:00Z',
    merge_commit_sha: `merge-${from + index}`,
  }))
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.includes('/pulls?state=open')) {
      json(response, 200, [])
      return
    }
    if (url.includes('/pulls?state=closed')) {
      const page = Number(new URL(url, 'http://fake').searchParams.get('page') ?? '1')
      json(response, 200, pageOf(page * 100 + 1), { link: `<${base}/repos/o/dup/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page + 1}>; rel="next"` })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  const config = testConfig({ github: { ...testConfig().github, apiBase: github.url } })
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'partial-user', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_partial', userId: user.id, owner: 'o', name: 'dup', defaultBranch: 'main',
      tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
      goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const deps = { store, config, githubApp: new GithubApp(config), runner: runner('flybot') }
    const result = await duplicatePreflight(deps, store.getRepo(repo.id)!, 'Fix #42')
    assert.deepEqual(result, { ok: true }, 'an incomplete history refused work it could not check')
    const audit = store.listAudit().find((row) => row.action === 'job.duplicate_work')
    assert.match(audit?.detail ?? '', /partial/, 'the capped check was not recorded as partial')
    assert.match(audit?.detail ?? '', /1000/, 'the record does not say how much history was read')
    const event = store.get<{ meta: string }>("SELECT meta FROM events WHERE name = 'job_duplicate_work' ORDER BY id DESC LIMIT 1")
    assert.match(event?.meta ?? '', /outcome=partial/, 'the event does not carry the partial outcome')
  } finally {
    store.close()
    await github.close()
  }
})

test('#1747 a capped open pull request walk admits the work and says the read was partial', async () => {
  // #1747: the open read walked three literal `?page=N` pages and returned a bare
  // array, so "no open pull request" was also what a truncated read said — and the
  // preflight wrote that into the audit as a fact. Work is still admitted on an
  // incomplete read (fail-open is deliberate), but the record must say the open
  // read was partial and how many rows it saw.
  const pageOf = (from: number) => Array.from({ length: 100 }, (_, index) => ({
    number: from + index,
    html_url: `https://github.com/o/dup/pull/${from + index}`,
    title: `Change ${from + index}`,
    body: 'Unrelated work',
    head: { ref: `b${from + index}` },
    base: { ref: 'main' },
  }))
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.includes('/pulls?state=open')) {
      const page = Number(new URL(url, 'http://fake').searchParams.get('page') ?? '1')
      const rows = pageOf(page * 100 + 1)
      if (page === 4) rows[0] = { ...rows[0]!, body: 'Fixes #42' }
      json(response, 200, rows, { link: `<${base}/repos/o/dup/pulls?state=open&per_page=100&page=${page + 1}>; rel="next"` })
      return
    }
    if (url.includes('/pulls?state=closed')) {
      json(response, 200, [])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  const config = testConfig({ github: { ...testConfig().github, apiBase: github.url } })
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'partial-open', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_partial_open', userId: user.id, owner: 'o', name: 'dup', defaultBranch: 'main',
      tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
      goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const deps = { store, config, githubApp: new GithubApp(config), runner: runner('flybot') }
    const result = await duplicatePreflight(deps, store.getRepo(repo.id)!, 'Fix #42')
    assert.deepEqual(result, { ok: true }, 'an incomplete open read refused work it could not check')
    const audit = store.listAudit().find((row) => row.action === 'job.duplicate_work')
    assert.match(audit?.detail ?? '', /partial/, 'the capped open read was not recorded as partial')
    assert.match(audit?.detail ?? '', /300/, 'the record does not say how many open pull requests were read')
    const event = store.get<{ meta: string }>("SELECT meta FROM events WHERE name = 'job_duplicate_work' ORDER BY id DESC LIMIT 1")
    assert.match(event?.meta ?? '', /outcome=partial-inflight/, 'the event does not carry the partial-inflight outcome')
    assert.match(event?.meta ?? '', /read=300/, 'the event does not carry the rows read')
  } finally {
    store.close()
    await github.close()
  }
})

test('#1747 the open walk follows Link to the fourth page when maxPages allows it', async () => {
  // The cap is what hides page 4, not the API: with room to walk, the same read
  // must reach the pull request on the last page — the flag alone would not prove
  // the header was followed.
  const pageOf = (from: number) => Array.from({ length: 100 }, (_, index) => ({
    number: from + index,
    html_url: `https://github.com/o/dup/pull/${from + index}`,
    title: `Change ${from + index}`,
    body: 'Unrelated work',
    head: { ref: `b${from + index}` },
    base: { ref: 'main' },
  }))
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.includes('/pulls?state=open')) {
      const page = Number(new URL(url, 'http://fake').searchParams.get('page') ?? '1')
      const rows = pageOf(page * 100 + 1)
      if (page === 4) rows[0] = { ...rows[0]!, body: 'Fixes #42' }
      if (page < 4) json(response, 200, rows, { link: `<${base}/repos/o/dup/pulls?state=open&per_page=100&page=${page + 1}>; rel="next"` })
      else json(response, 200, rows)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    const { pulls, complete } = await client.listOpenPullRequests('o', 'dup', 5)
    assert.equal(complete, true, 'a walk that reached the end reports itself incomplete')
    assert.equal(pulls.length, 400, `the walk read ${pulls.length} rows`)
    assert.equal(pulls.find((pull) => pull.body === 'Fixes #42')?.number, 401, 'the fourth page was never read')
  } finally {
    await github.close()
  }
})
