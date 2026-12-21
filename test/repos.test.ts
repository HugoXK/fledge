import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import { GithubClient, GithubError, prepareRepo } from '../src/repos/github.js'
import { GithubApp } from '../src/repos/app.js'
import { json, readBody, startFakeServer, testConfig } from './helpers.js'

interface FakeState {
  forkExists: boolean
  forkCreated: boolean
  upstreamMaintain: boolean
}

function repoPayload(owner: string, name: string, options: { fork?: boolean; parent?: string; maintain?: boolean; admin?: boolean } = {}) {
  return {
    name,
    full_name: `${owner}/${name}`,
    default_branch: 'main',
    private: false,
    html_url: `https://github.com/${owner}/${name}`,
    fork: options.fork === true,
    parent: options.parent === undefined ? null : { full_name: options.parent },
    owner: { login: owner },
    permissions: { admin: options.admin === true, maintain: options.maintain === true, push: options.admin === true || options.maintain === true, pull: true },
  }
}

function fakeGithub(state: FakeState) {
  return startFakeServer(async (request, response) => {
    const url = request.url ?? ''
    if (request.method === 'GET' && url === '/user') {
      json(response, 200, { login: 'HugoXK', id: 1 })
      return
    }
    if (request.method === 'GET' && url === '/repos/openJiuwen-ai/DigitalMate') {
      json(response, 200, repoPayload('openJiuwen-ai', 'DigitalMate', { maintain: state.upstreamMaintain }))
      return
    }
    if (request.method === 'GET' && url === '/repos/openJiuwen-ai/Conflict') {
      json(response, 200, repoPayload('openJiuwen-ai', 'Conflict'))
      return
    }
    if (request.method === 'GET' && url === '/repos/HugoXK/DigitalMate') {
      if (!state.forkExists) {
        json(response, 404, { message: 'Not Found' })
        return
      }
      json(response, 200, repoPayload('HugoXK', 'DigitalMate', { fork: true, parent: 'openJiuwen-ai/DigitalMate', admin: true }))
      return
    }
    if (request.method === 'GET' && url === '/repos/HugoXK/Conflict') {
      json(response, 200, repoPayload('HugoXK', 'Conflict', { admin: true }))
      return
    }
    if (request.method === 'GET' && url === '/repos/HugoXK/OwnRepo') {
      json(response, 200, repoPayload('HugoXK', 'OwnRepo', { admin: true }))
      return
    }
    if (request.method === 'POST' && url === '/repos/openJiuwen-ai/DigitalMate/forks') {
      await readBody(request)
      state.forkExists = true
      state.forkCreated = true
      json(response, 202, repoPayload('HugoXK', 'DigitalMate', { fork: true, parent: 'openJiuwen-ai/DigitalMate', admin: true }))
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

test('prepareRepo uses the upstream directly when the token user owns it', async () => {
  const state: FakeState = { forkExists: false, forkCreated: false, upstreamMaintain: false }
  const github = await fakeGithub(state)
  try {
    const prepared = await prepareRepo('token', 'HugoXK', 'OwnRepo', 'HugoXK', github.url)
    assert.equal(prepared.isFork, false)
    assert.equal(prepared.forkCreated, false)
    assert.equal(prepared.fork.fullName, 'HugoXK/OwnRepo')
    assert.equal(prepared.permission, 'admin')
    assert.equal(prepared.canReview, true)
  } finally {
    await github.close()
  }
})

test('prepareRepo uses an existing fork and enables review only with upstream permission', async () => {
  const state: FakeState = { forkExists: true, forkCreated: false, upstreamMaintain: false }
  const github = await fakeGithub(state)
  try {
    const prepared = await prepareRepo('token', 'openJiuwen-ai', 'DigitalMate', 'HugoXK', github.url)
    assert.equal(prepared.isFork, true)
    assert.equal(prepared.forkCreated, false)
    assert.equal(prepared.fork.fullName, 'HugoXK/DigitalMate')
    assert.equal(prepared.permission, 'read')
    assert.equal(prepared.canReview, false)
    assert.equal(prepared.canCreateIssue, true)
  } finally {
    await github.close()
  }
})

test('prepareRepo creates a missing fork and then uses it', async () => {
  const state: FakeState = { forkExists: false, forkCreated: false, upstreamMaintain: true }
  const github = await fakeGithub(state)
  try {
    const prepared = await prepareRepo('token', 'openJiuwen-ai', 'DigitalMate', 'HugoXK', github.url)
    assert.equal(prepared.isFork, true)
    assert.equal(prepared.forkCreated, true)
    assert.equal(state.forkCreated, true)
    assert.equal(prepared.fork.fullName, 'HugoXK/DigitalMate')
    assert.equal(prepared.canReview, true)
  } finally {
    await github.close()
  }
})

test('prepareRepo rejects a same-name repository that is not a fork of the upstream', async () => {
  const state: FakeState = { forkExists: false, forkCreated: false, upstreamMaintain: false }
  const github = await fakeGithub(state)
  try {
    await assert.rejects(
      prepareRepo('token', 'openJiuwen-ai', 'Conflict', 'HugoXK', github.url),
      /不是 .* 的 fork/,
    )
  } finally {
    await github.close()
  }
})

test('prepareRepo rejects a token that belongs to another GitHub user', async () => {
  const state: FakeState = { forkExists: false, forkCreated: false, upstreamMaintain: false }
  const github = await fakeGithub(state)
  try {
    await assert.rejects(
      prepareRepo('token', 'HugoXK', 'OwnRepo', 'SomeoneElse', github.url),
      /属于 @HugoXK/,
    )
  } finally {
    await github.close()
  }
})

test('GithubClient retries a rate-limited read', async () => {
  let hits = 0
  const github = await startFakeServer((request, response) => {
    if (request.url === '/user') {
      json(response, 200, { login: 'HugoXK', id: 1 })
      return
    }
    if (request.url === '/repos/HugoXK/RetryRepo') {
      hits += 1
      if (hits === 1) {
        json(response, 429, { message: 'rate limit' }, { 'retry-after': '0' })
        return
      }
      json(response, 200, repoPayload('HugoXK', 'RetryRepo', { admin: true }))
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const prepared = await prepareRepo('token', 'HugoXK', 'RetryRepo', 'HugoXK', github.url)
    assert.equal(prepared.permission, 'admin')
    assert.equal(hits, 2)
  } finally {
    await github.close()
  }
})

test('an open pull request body is capped but keeps both of its ends', async () => {
  // #113 review at 6cd761d: a body at the GitHub cap is scanned once per open
  // pull request, so only a bounded part of it can be matched. The reference a
  // duplicate is found by sits at the top or the bottom of a long description,
  // so the cap keeps both ends instead of truncating the tail away.
  const body = `${'x'.repeat(20_000)}\nFixes #42`
  const github = await startFakeServer((request, response) => {
    if ((request.url ?? '').startsWith('/repos/o/dup/pulls?state=open')) {
      json(response, 200, [
        { number: 7, html_url: 'https://github.com/o/dup/pull/7', title: 'Fix it', body, head: { ref: 'fix' }, base: { ref: 'main' } },
      ])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', github.url)
    const { pulls: [pull] } = await client.listOpenPullRequests('o', 'dup')
    assert.equal(pull?.number, 7)
    assert.ok((pull?.body.length ?? 0) <= 8_001, `body is ${pull?.body.length} chars, over the cap`)
    assert.match(pull?.body ?? '', /Fixes #42$/, 'the tail of a long body still carries its reference')
  } finally {
    await github.close()
  }
})

test('an already-fixed read keeps the merged pull requests and drops the closed ones', async () => {
  // #174: `already-fixed` must mean "this landed", so a pull request that was
  // closed without merging is not evidence and must not be offered as one.
  const github = await startFakeServer((request, response) => {
    if ((request.url ?? '').startsWith('/repos/o/dup/pulls?state=closed')) {
      json(response, 200, [
        { number: 7, html_url: 'https://github.com/o/dup/pull/7', title: 'Fix #42', body: 'Fixes #42', head: { ref: 'fix' }, base: { ref: 'main' }, merged_at: '2026-11-09T10:00:00Z', merge_commit_sha: 'merge-sha-7' },
        { number: 8, html_url: 'https://github.com/o/dup/pull/8', title: 'Abandoned #42', body: 'Fixes #42', head: { ref: 'gone' }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null },
      ])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', github.url)
    const merged = await client.listMergedPullRequests('o', 'dup')
    assert.equal(merged.complete, true, 'a single page with no Link is the whole history')
    assert.deepEqual(merged.pulls.map((pull) => pull.number), [7], 'a closed pull request was reported as merged')
    assert.equal(merged.pulls[0]?.mergeCommitSha, 'merge-sha-7', 'the merge commit is the evidence and was dropped')
  } finally {
    await github.close()
  }
})

// #1731: GitHub pages both installation lists at 100 and only the `Link` header
// says another page exists, so the ownership check saw 100 of 101 installations
// and refused the user's own installation. One walker serves both lists; these
// cases pin the walk, the single-page shape and the failure that must not pass
// a short list off as a complete one.

function userInstallationPage(from: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: from + index }))
}

function appInstallationPage(from: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: from + index,
    account: { login: `owner-${String(from + index)}`, type: 'Organization' },
    repository_selection: 'all',
  }))
}

test('#1731 the user installation list follows Link to page two in order', async () => {
  const paths: string[] = []
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    paths.push(url)
    if (url === '/user/installations?per_page=100') {
      json(response, 200, userInstallationPage(1, 100), { link: `<${base}/user/installations?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/user/installations?per_page=100&page=2') {
      json(response, 200, userInstallationPage(101, 1))
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    const installations = await client.listUserInstallations()
    assert.equal(installations.length, 101, 'installation 101 must not be dropped')
    assert.equal(installations[0]?.id, 1, 'the first page keeps GitHub order')
    assert.equal(installations[100]?.id, 101, 'the second page is appended, not prepended')
    assert.deepEqual(paths, ['/user/installations?per_page=100', '/user/installations?per_page=100&page=2'], 'exactly two requests, in page order')
  } finally {
    await github.close()
  }
})

test('#1731 the user installation list without Link stays one request', async () => {
  const paths: string[] = []
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    paths.push(url)
    if (url === '/user/installations?per_page=100') {
      json(response, 200, userInstallationPage(7, 2))
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', github.url)
    const installations = await client.listUserInstallations()
    assert.deepEqual(installations.map((entry) => entry.id), [7, 8])
    assert.deepEqual(paths, ['/user/installations?per_page=100'], 'a response without Link is one page, as today')
  } finally {
    await github.close()
  }
})

test('#1731 a failed second page throws instead of returning a short list', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/user/installations?per_page=100') {
      json(response, 200, userInstallationPage(1, 100), { link: `<${base}/user/installations?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/user/installations?per_page=100&page=2') {
      json(response, 502, { message: 'Bad Gateway' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listUserInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 502,
      'a 502 on page two must surface as GithubError, not as a 100-entry list',
    )
  } finally {
    await github.close()
  }
})

// #1753: a server that keeps naming another page used to make this walk
// unbounded, appending the same 100 installations every round. The cap is the
// exit, and a spent cap is an error: the ownership check downstream must never be
// answered from a truncated list that hides a real installation.
test('#1753 a user installation list that always names another page stops at the cap and throws', { timeout: 20_000 }, async () => {
  let base = ''
  const seen: string[] = []
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    seen.push(url)
    // A server that never stops naming a next page: every answer points at page
    // 2, and page 2 points at page 2 again. Past twenty answers it ends on its
    // own, so a read with no cap fails the request-count assertion below instead
    // of hanging the suite.
    if (seen.length > 20) {
      json(response, 200, userInstallationPage(1, 1))
      return
    }
    json(response, 200, userInstallationPage(1, 100), { link: `<${base}/user/installations?per_page=100&page=2>; rel="next"` })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listUserInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /incomplete after 10 pages/.test(error.message),
      'a walk that spends its cap must refuse, not answer as a short list',
    )
    assert.equal(seen.length, 10, 'ten pages, then stop')
  } finally {
    await github.close()
  }
})

// #1754, the security half: a `Link` that names another host must not produce a
// second request at all, because that second request is the one carrying the
// credential. #1759, the completeness half: that refusal is not the end of the
// list, so neither client may answer a short list as if it were the whole one.
test('#1754/#1759 an off-origin Link is refused and makes the list incomplete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-app-origin-'))
  const keyPath = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyPath, privateKey)
  const paths: string[] = []
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    paths.push(url)
    if (url === '/rate_limit') {
      response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() }).end('{}')
      return
    }
    if (url === '/user/installations?per_page=100') {
      json(response, 200, userInstallationPage(1, 100), { link: '<https://api.github.com.attacker.example/user/installations?page=2>; rel="next"' })
      return
    }
    if (url === '/app/installations?per_page=100') {
      json(response, 200, appInstallationPage(1, 100), { link: '<https://api.github.com.attacker.example/app/installations?page=2>; rel="next"' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listUserInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /next page outside .*; refusing to answer ownership from a short list/.test(error.message),
      'a refused next page must not answer as a 100-entry complete list',
    )

    const config = testConfig()
    const app = new GithubApp(testConfig({
      github: { ...config.github, apiBase: github.url },
      githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
    }))
    await assert.rejects(
      () => app.listInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /之外.*拒绝把截断结果当成完整列表/.test(error.message),
      'the App client must refuse a refused next page too',
    )

    assert.deepEqual(
      paths.filter((path) => path.startsWith('/user/installations') || path.startsWith('/app/installations')),
      ['/user/installations?per_page=100', '/app/installations?per_page=100'],
      'exactly one request per list: the off-origin target is never sent',
    )
  } finally {
    await github.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1759 on the other three walks: the open list, the merged history and the
// merge-gate reads all share the `Link` parser, and each one treated a refused
// next page as the end of the walk. The merged history then read as "nothing
// landed", the open list as "nothing in flight", and the check-run read as a
// complete set — every one of them a short read dressed up as a full answer.
test('#1759 a refused next page does not complete the open, merged or merge-gate walks', async () => {
  const requested: string[] = []
  const attacker = 'https://api.github.com.attacker.example'
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    requested.push(url)
    if (url.startsWith('/repos/o/dup/pulls?state=open')) {
      json(response, 200, [{ number: 7, title: 'Fix it', body: '', head: { ref: 'fix' }, base: { ref: 'main' } }], {
        link: `<${attacker}/repos/o/dup/pulls?page=2>; rel="next"`,
      })
      return
    }
    if (url.startsWith('/repos/o/dup/pulls?state=closed')) {
      json(response, 200, closedPullPage(1, 1), { link: `<${attacker}/repos/o/dup/pulls?page=2>; rel="next"` })
      return
    }
    if (url.startsWith('/repos/o/r/commits/sha/check-runs')) {
      json(response, 200, { check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }] }, {
        link: `<${attacker}/repos/o/r/commits/sha/check-runs?page=2>; rel="next"`,
      })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', github.url)
    const open = await client.listOpenPullRequests('o', 'dup')
    assert.equal(open.complete, false, 'a refused next page on the open list must not read as "nothing in flight"')
    const merged = await client.listMergedPullRequests('o', 'dup')
    assert.equal(merged.complete, false, 'a refused next page on the merged history must not read as "nothing landed"')
    await assert.rejects(
      () => client.listCheckRuns('o', 'r', 'sha'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /next page outside .*; the merge gate cannot trust a truncated read/.test(error.message),
      'the check-run read must refuse rather than trust a truncated set',
    )
    assert.equal(requested.length, 3, `only the three in-origin pages may be requested, saw ${requested.join(' ')}`)
  } finally {
    await github.close()
  }
})

// #1756 asked for the same rule on the other walks: a 2xx page the client
// cannot map is a failed read there too, not an empty page the walk continues
// past and later reports as a complete, short set.
test('#1756 an installation or job page that is not an array is a failed read', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.startsWith('/user/installations')) {
      json(response, 200, { message: 'not a list' }, { link: `<${base}/user/installations?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url.includes('/actions/runs/9/jobs')) {
      json(response, 200, { message: 'not a job list' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listUserInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /could not be mapped/.test(error.message),
      'an installation page that is not the array is not an empty page',
    )
    await assert.rejects(
      () => client.listWorkflowJobs('o', 'r', 9, 3),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /job list page 1 could not be mapped/.test(error.message),
      'a jobs page that is not the array cannot end the walk as complete',
    )
  } finally {
    await github.close()
  }
})

// #1753 on the App side: `listInstallations` walks with the App JWT, and its
// spent cap and unmappable page must refuse exactly like the user-token twin
// (#1756). Both halves share the same fake-key setup.
test('#1753/#1756 the App installation walk refuses a spent cap and an unmappable page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-app-cap-'))
  const keyPath = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyPath, privateKey)
  let base = ''
  const endless = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/rate_limit') {
      response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() }).end('{}')
      return
    }
    json(response, 200, appInstallationPage(1, 100), { link: `<${base}/app/installations?per_page=100&page=2>; rel="next"` })
  })
  base = endless.url
  const configFor = (apiBase: string) => {
    const config = testConfig()
    return testConfig({
      github: { ...config.github, apiBase },
      githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
    })
  }
  try {
    const app = new GithubApp(configFor(endless.url))
    await assert.rejects(
      () => app.listInstallations(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /未读完/.test(error.message),
      'a spent cap on the App list is not a complete list',
    )

    const unmappable = await startFakeServer((request, response) => {
      const url = request.url ?? ''
      if (url === '/rate_limit') {
        response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() }).end('{}')
        return
      }
      json(response, 200, { message: 'not a list' })
    })
    try {
      const other = new GithubApp(configFor(unmappable.url))
      await assert.rejects(
        () => other.listInstallations(),
        (error: unknown) => error instanceof GithubError && error.status === 500 && /could not be mapped/.test(error.message),
        'an App installation page that is not the array is not an empty page',
      )
    } finally {
      await unmappable.close()
    }
  } finally {
    await endless.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1756: the merge gate reads check runs and reviews through the same walk. A
// page whose array is missing is a payload the client cannot read; skipping it
// left a short set that answered as if the PR were clean.
test('#1756 a reviews page without its array is a failed read, not an empty page', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/repos/o/r/pulls/7/reviews?per_page=100') {
      json(response, 200, [{ state: 'APPROVED', user: { login: 'early' }, submitted_at: '2026-12-01T00:00:00Z' }], { link: `<${base}/repos/o/r/pulls/7/reviews?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/repos/o/r/pulls/7/reviews?per_page=100&page=2') {
      json(response, 200, { total_count: 2 })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listReviews('o', 'r', 7),
      (error: unknown) => error instanceof GithubError && error.status === 500 && /review list page 2 could not be mapped/.test(error.message),
      'a second page the client cannot map must throw, not vanish',
    )
  } finally {
    await github.close()
  }
})

test('#1731 the app installation list follows the same Link walk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-app-installations-'))
  const keyPath = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyPath, privateKey)
  const paths: string[] = []
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/rate_limit') {
      response.writeHead(200, { 'content-type': 'application/json', 'date': new Date().toUTCString() })
      response.end('{}')
      return
    }
    paths.push(url)
    if (url === '/app/installations?per_page=100') {
      json(response, 200, appInstallationPage(1, 100), { link: `<${base}/app/installations?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/app/installations?per_page=100&page=2') {
      json(response, 200, appInstallationPage(101, 1))
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    const base = testConfig()
    const app = new GithubApp(testConfig({
      github: { ...base.github, apiBase: github.url },
      githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
    }))
    const installations = await app.listInstallations()
    assert.deepEqual(installations.map((entry) => entry.id), Array.from({ length: 101 }, (_, index) => index + 1), 'the app-token list must walk Link too')
    assert.equal(installations[100]?.account.login, 'owner-101')
    assert.deepEqual(paths, ['/app/installations?per_page=100', '/app/installations?per_page=100&page=2'], 'the same walker, two requests')
  } finally {
    await github.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// #2036: an entry in the App installation list that cannot be mapped is a
// failed read, not an entry to skip or a raw TypeError; the page number is in
// the refusal so a multi-page walk names where the bad entry came from.
test('#2036 an App installation entry that cannot be mapped is refused with its page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-app-entry-'))
  const keyPath = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyPath, privateKey)
  const valid = { id: 7, account: { login: 'HugoXK', type: 'User' }, repository_selection: 'all' }
  const appFor = (apiBase: string) => {
    const config = testConfig()
    return new GithubApp(testConfig({
      github: { ...config.github, apiBase },
      githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
    }))
  }
  const rateLimit = (response: ServerResponse) => {
    response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() }).end('{}')
  }
  const rejectsOnPage = (error: unknown, page: number) =>
    error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
    new RegExp(`installation list page ${String(page)} could not be mapped; refusing to use an unmappable installation`).test(error.message)
  const malformed: Array<[string, unknown]> = [
    ['null entry', [null]],
    ['null account', [{ ...valid, account: null }]],
    ['account without type', [{ ...valid, account: { login: 'HugoXK' } }]],
    ['string id', [{ ...valid, id: '7' }]],
    ['missing repository_selection', [{ ...valid, repository_selection: undefined }]],
  ]
  try {
    for (const [label, page] of malformed) {
      const server = await startFakeServer((request, response) => {
        if ((request.url ?? '') === '/rate_limit') {
          rateLimit(response)
          return
        }
        json(response, 200, page)
      })
      try {
        await assert.rejects(() => appFor(server.url).listInstallations(), (error: unknown) => rejectsOnPage(error, 1), label)
      } finally {
        await server.close()
      }
    }

    let base = ''
    const second = await startFakeServer((request, response) => {
      const url = request.url ?? ''
      if (url === '/rate_limit') {
        rateLimit(response)
        return
      }
      if (url === '/app/installations?per_page=100') {
        json(response, 200, appInstallationPage(1, 100), { link: `<${base}/app/installations?per_page=100&page=2>; rel="next"` })
        return
      }
      if (url === '/app/installations?per_page=100&page=2') {
        json(response, 200, [null])
        return
      }
      json(response, 404, { message: 'Not Found' })
    })
    base = second.url
    try {
      await assert.rejects(() => appFor(second.url).listInstallations(), (error: unknown) => rejectsOnPage(error, 2), 'a malformed entry on page 2 names page 2')
    } finally {
      await second.close()
    }

    const rejectsOnGet = (error: unknown) =>
      error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
      /installation 7 could not be mapped; refusing to use an unmappable installation/.test(error.message)
    const malformedGet: Array<[string, unknown]> = [
      ['empty object', {}],
      ['missing account', { ...valid, account: undefined }],
      ['string id', { ...valid, id: '7' }],
      ['null body', null],
    ]
    for (const [label, payload] of malformedGet) {
      const server = await startFakeServer((request, response) => {
        if ((request.url ?? '') === '/rate_limit') {
          rateLimit(response)
          return
        }
        json(response, 200, payload)
      })
      try {
        await assert.rejects(() => appFor(server.url).getInstallation(7), rejectsOnGet, label)
      } finally {
        await server.close()
      }
    }

    const legal = await startFakeServer((request, response) => {
      const url = request.url ?? ''
      if (url === '/rate_limit') {
        rateLimit(response)
        return
      }
      if (url === '/app/installations/7') {
        json(response, 200, valid)
        return
      }
      if (url === '/app/installations/8') {
        json(response, 404, { message: 'Not Found' })
        return
      }
      json(response, 404, { message: 'Not Found' })
    })
    try {
      const app = appFor(legal.url)
      assert.deepEqual(await app.getInstallation(7), { id: 7, account: { login: 'HugoXK', type: 'User' }, repositorySelection: 'all' }, 'a well-formed installation still maps')
      assert.equal(await app.getInstallation(8), null, '404 is still an absent installation')
    } finally {
      await legal.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1736: `listMergedPullRequests` walked three `?page=N` pages and returned a
// bare array, so a capped history and a complete one answered the same thing.
// `duplicatePreflight` read the cap as "nothing landed" and admitted a fix that
// already sat on page four. The walk follows `Link: rel="next"` now — the header
// `#1735` made reachable — and reports whether it reached the end.
function closedPullPage(from: number, count: number, body: (number: number) => string = () => '') {
  return Array.from({ length: count }, (_, index) => ({
    number: from + index,
    html_url: `https://github.com/o/dup/pull/${from + index}`,
    title: `Change ${from + index}`,
    body: body(from + index),
    head: { ref: `fledge/${from + index}` },
    base: { ref: 'main' },
    merged_at: '2026-11-09T10:00:00Z',
    merge_commit_sha: `merge-${from + index}`,
  }))
}

async function mergedHistory(pages: unknown[][]) {
  const requested: string[] = []
  let base = ''
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (!url.startsWith('/repos/o/dup/pulls?state=closed')) {
      json(response, 404, { message: 'Not Found' })
      return
    }
    requested.push(url)
    const parsed = new URL(url, 'http://fake')
    const page = Number(parsed.searchParams.get('page') ?? '1')
    const body = pages[page - 1]
    if (body === undefined) {
      json(response, 200, [])
      return
    }
    const headers: Record<string, string> = {}
    if (page < pages.length) {
      parsed.searchParams.set('page', String(page + 1))
      headers.link = `<${base}${parsed.pathname}${parsed.search}>; rel="next"`
    }
    json(response, 200, body, headers)
  })
  base = server.url
  return { server, requested }
}

test('#1736 the merged history follows Link to the page that carries the fix', async () => {
  const history = await mergedHistory([
    closedPullPage(1, 100),
    closedPullPage(101, 100),
    closedPullPage(201, 100),
    closedPullPage(301, 1, (number) => (number === 301 ? 'Fixes #42' : '')),
  ])
  try {
    const client = new GithubClient('token', history.server.url)
    const result = await client.listMergedPullRequests('o', 'dup')
    assert.equal(result.complete, true, 'the walk reached the end of the history and reported a capped read')
    assert.equal(result.pulls.length, 301, 'the page carrying the fix was never read')
    assert.equal(result.pulls[300]?.number, 301, 'the pull request on the last page is missing from the walk')
    assert.equal(history.requested.length, 4, `the walk made ${history.requested.length} request(s) instead of 4`)
  } finally {
    await history.server.close()
  }
})

test('#1736 a walk that reaches its cap is incomplete, not an empty history', async () => {
  const pages = Array.from({ length: 12 }, (_, index) => closedPullPage(index * 100 + 1, 100))
  const history = await mergedHistory(pages)
  try {
    const client = new GithubClient('token', history.server.url)
    const result = await client.listMergedPullRequests('o', 'dup')
    assert.equal(result.complete, false, 'a capped walk claimed it had read the whole history')
    assert.equal(result.pulls.length, 1000, 'the cap is ten pages of 100')
    assert.equal(history.requested.length, 10, `the capped walk made ${history.requested.length} request(s)`)
  } finally {
    await history.server.close()
  }
})

test('#1736 a history that ends on a short page is complete', async () => {
  const history = await mergedHistory([closedPullPage(1, 100), closedPullPage(101, 40)])
  try {
    const client = new GithubClient('token', history.server.url)
    const result = await client.listMergedPullRequests('o', 'dup')
    assert.equal(result.complete, true, 'a history that ended before the cap was reported incomplete')
    assert.equal(result.pulls.length, 140)
    assert.equal(history.requested.length, 2)
  } finally {
    await history.server.close()
  }
})

// #1738: `installationRepos` walked pages 1..10 and returned whatever it had,
// so an installation with more repositories than that was handed to the picker
// as if it were complete. GitHub answers `total_count` on every page and the
// read threw it away.
function installationRepoPage(from: number, count: number, totalCount: number | null) {
  const page: { total_count?: number; repositories: unknown[] } = {
    repositories: Array.from({ length: count }, (_, index) => ({
      full_name: `acme/r${from + index}`,
      name: `r${from + index}`,
      owner: { login: 'acme' },
      private: false,
      default_branch: 'main',
    })),
  }
  if (totalCount !== null) page.total_count = totalCount
  return page
}

async function installationApp(pages: unknown[], failOnPage?: number, mintBody?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-installation-repos-'))
  const keyPath = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyPath, privateKey)
  const requested: string[] = []
  const authorizations: { method: string; url: string; authorization: string }[] = []
  let mintCount = 0
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (request.headers.authorization !== undefined) {
      authorizations.push({ method: request.method ?? '', url, authorization: String(request.headers.authorization) })
    }
    if (request.method === 'POST' && url === '/app/installations/7/access_tokens') {
      mintCount += 1
      json(response, 200, mintBody ?? { token: 'installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      return
    }
    if (!url.startsWith('/installation/repositories')) {
      json(response, 404, { message: 'Not Found' })
      return
    }
    requested.push(url)
    const page = Number(new URL(url, 'http://fake').searchParams.get('page') ?? '1')
    if (page === failOnPage) {
      json(response, 502, { message: 'Bad Gateway' })
      return
    }
    const body = pages[page - 1]
    json(response, 200, body ?? { total_count: 0, repositories: [] })
  })
  const base = testConfig()
  const app = new GithubApp(testConfig({
    github: { ...base.github, apiBase: server.url },
    githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
  }))
  return {
    app,
    requested,
    authorizations,
    mints: () => mintCount,
    async close() {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('#1738 an installation with more than a thousand repositories is read to the end', async () => {
  const pages = [
    ...Array.from({ length: 11 }, (_, index) => installationRepoPage(index * 100 + 1, 100, 1101)),
    installationRepoPage(1101, 1, 1101),
  ]
  const harness = await installationApp(pages)
  try {
    const repos = await harness.app.installationRepos(7)
    assert.equal(repos.length, 1101, 'the picker read stopped short of the installation it was given')
    assert.equal(repos[1100]?.fullName, 'acme/r1101', 'the repository past the tenth page is missing')
    assert.equal(harness.requested.length, 12, `the read made ${harness.requested.length} request(s) instead of 12`)
  } finally {
    await harness.close()
  }
})

test('#1738 a short page still ends the walk', async () => {
  const pages = [
    installationRepoPage(1, 100, 337),
    installationRepoPage(101, 100, 337),
    installationRepoPage(201, 100, 337),
    installationRepoPage(301, 37, 337),
  ]
  const harness = await installationApp(pages)
  try {
    const repos = await harness.app.installationRepos(7)
    assert.equal(repos.length, 337)
    assert.deepEqual(harness.requested.map((url) => new URL(url, 'http://fake').searchParams.get('page')), ['1', '2', '3', '4'], 'the short page is the stop, not the cap')
  } finally {
    await harness.close()
  }
})

test('#1738 a read that ends short of total_count is refused, not returned', async () => {
  const pages = [installationRepoPage(1, 100, 1200), installationRepoPage(101, 40, 1200)]
  const harness = await installationApp(pages)
  try {
    await assert.rejects(
      () => harness.app.installationRepos(7),
      (error: unknown) => error instanceof GithubError && /140/.test(error.message) && /1200/.test(error.message),
      'a 140-entry read was handed back for an installation GitHub says holds 1200',
    )
  } finally {
    await harness.close()
  }
})

test('#1738 a read without total_count keeps the length-based stop', async () => {
  const pages = [installationRepoPage(1, 100, null), installationRepoPage(101, 100, null), installationRepoPage(201, 37, null)]
  const harness = await installationApp(pages)
  try {
    const repos = await harness.app.installationRepos(7)
    assert.equal(repos.length, 237, 'an answer with no total_count was refused or truncated')
    assert.equal(harness.requested.length, 3)
  } finally {
    await harness.close()
  }
})

test('#1738 a failing page mid-walk still surfaces as GithubError', async () => {
  const pages = [installationRepoPage(1, 100, 1200), installationRepoPage(101, 100, 1200)]
  const harness = await installationApp(pages, 2)
  try {
    await assert.rejects(
      () => harness.app.installationRepos(7),
      (error: unknown) => error instanceof GithubError && error.status === 502,
      'a 502 in the middle of the walk was swallowed into a short list',
    )
  } finally {
    await harness.close()
  }
})

// #1884: a 2xx mint answer without a usable token is a failed mint, not a
// `Bearer undefined` credential handed to the repository walk and reported
// downstream as a revoked user authorization.
test('#1884 a mint without a usable token is refused and no request carries Bearer undefined', async () => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString()
  for (const mintBody of [{}, { token: '' }, { expires_at: expiresAt }]) {
    const harness = await installationApp([installationRepoPage(1, 1, 1)], undefined, mintBody)
    try {
      await assert.rejects(
        () => harness.app.installationRepos(7),
        (error: unknown) => error instanceof GithubError
          && error.status === 500
          && error.message === 'installation 7 access token could not be mapped; refusing to use an empty token',
        `a 200 ${JSON.stringify(mintBody)} mint was trusted as a token`,
      )
      assert.equal(harness.mints(), 1)
      assert.equal(harness.requested.length, 0, 'the repository walk started with an unmappable token')
      assert.deepEqual(
        harness.authorizations.filter((entry) => entry.authorization.includes('undefined')),
        [],
        'a request was sent with Bearer undefined',
      )
    } finally {
      await harness.close()
    }
  }
})

test('#1884 ephemeralToken refuses a mint without a usable token and uses a valid one', async () => {
  const ok = await installationApp([], undefined, { token: 'ephemeral-token' })
  try {
    assert.equal(await ok.app.ephemeralToken(7, { contents: 'read' }), 'ephemeral-token')
    assert.equal(ok.mints(), 1)
  } finally {
    await ok.close()
  }
  for (const mintBody of [{}, { token: '' }]) {
    const harness = await installationApp([], undefined, mintBody)
    try {
      await assert.rejects(
        () => harness.app.ephemeralToken(7, { contents: 'read' }),
        (error: unknown) => error instanceof GithubError
          && error.status === 500
          && error.message === 'installation 7 access token could not be mapped; refusing to use an empty token',
        `a 200 ${JSON.stringify(mintBody)} mint was trusted by ephemeralToken`,
      )
      assert.equal(harness.mints(), 1)
      assert.deepEqual(harness.authorizations.filter((entry) => entry.authorization.includes('undefined')), [])
      assert.equal(harness.authorizations.filter((entry) => entry.url === '/installation/token').length, 0)
    } finally {
      await harness.close()
    }
  }
})

test('#1884 a valid mint is read once and served from the cache on the second read', async () => {
  const harness = await installationApp([installationRepoPage(1, 1, 1)])
  try {
    const first = await harness.app.installationRepos(7)
    const second = await harness.app.installationRepos(7)
    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    assert.equal(harness.mints(), 1, 'the second read minted a fresh token instead of using the cached one')
    assert.deepEqual(
      harness.authorizations
        .filter((entry) => entry.url.startsWith('/installation/repositories'))
        .map((entry) => entry.authorization),
      ['Bearer installation-token', 'Bearer installation-token'],
    )
  } finally {
    await harness.close()
  }
})

test('#1884 a mint without a finite expires_at answers but is never cached', async () => {
  for (const mintBody of [{ token: 'installation-token' }, { token: 'installation-token', expires_at: 'not-a-date' }]) {
    const harness = await installationApp([installationRepoPage(1, 1, 1)], undefined, mintBody)
    try {
      await harness.app.installationRepos(7)
      await harness.app.installationRepos(7)
      assert.equal(harness.mints(), 2, 'a mint without a finite expires_at was served from the cache')
      const cache = (harness.app as unknown as { tokens: Map<string, { token: string; expiresAt: number }> }).tokens
      assert.equal(cache.size, 0, 'a mint without a finite expires_at wrote a cache entry')
      assert.deepEqual(
        harness.authorizations
          .filter((entry) => entry.url.startsWith('/installation/repositories'))
          .map((entry) => entry.authorization),
        ['Bearer installation-token', 'Bearer installation-token'],
      )
    } finally {
      await harness.close()
    }
  }
})

// #1878: the installation walk read a 200 it could not map as an empty page and
// ended on the first one, so an installation that holds repositories was
// answered as `[]` — the picker then told the user the App reaches nothing.
test('#1878 an installation repository page with no repositories array is refused', async () => {
  const harness = await installationApp([{}])
  try {
    await assert.rejects(
      () => harness.app.installationRepos(7),
      (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
      'a 200 with no repositories field was answered as an empty installation',
    )
  } finally {
    await harness.close()
  }
})

test('#1878 a page that carries total_count but no repositories is refused', async () => {
  const harness = await installationApp([{ total_count: 7 }])
  try {
    await assert.rejects(
      () => harness.app.installationRepos(7),
      (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
      'a 200 with a total_count and no repositories array was answered as an empty installation',
    )
  } finally {
    await harness.close()
  }
})

test('#1878 a readable page still maps every repository', async () => {
  const harness = await installationApp([installationRepoPage(1, 2, 2)])
  try {
    const repos = await harness.app.installationRepos(7)
    assert.deepEqual(repos.map((repo) => repo.fullName), ['acme/r1', 'acme/r2'])
  } finally {
    await harness.close()
  }
})
