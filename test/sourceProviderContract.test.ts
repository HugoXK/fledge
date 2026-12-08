import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { sourceForToken, type SourceProvider } from '../src/repos/source.js'
import { startFakeServer } from './helpers.js'

// #1241: one contract, driven through the port, so a second provider is written
// against this file and not against the GitHub adapter. The request list below
// is the behaviour that must not change: paths, query strings, page walk and the
// headers that carry the token into the request. The expectations were read off
// the adapter at the pre-change tip and are pinned here rather than described.

interface Recorded {
  method: string
  path: string
  authorization: string | undefined
  accept: string | undefined
  version: string | undefined
}

const SHA = 'a'.repeat(40)

function repoPayload() {
  return {
    owner: { login: 'o' },
    name: 'r',
    full_name: 'o/r',
    default_branch: 'main',
    private: false,
    permissions: { push: true },
    html_url: 'https://github.com/o/r',
    fork: false,
    parent: null,
  }
}

function prPayload() {
  return {
    number: 7,
    html_url: 'https://github.com/o/r/pull/7',
    title: 'fix',
    state: 'open',
    head: { ref: 'fledge/job', sha: SHA },
    base: { ref: 'main' },
    user: { login: 'maintainer' },
    mergeable: true,
    mergeable_state: 'clean',
    draft: false,
    merged: false,
    changed_files: 101,
    body: '',
  }
}

function filesPage(page: number) {
  if (page === 1) {
    return Array.from({ length: 100 }, (_, index) => ({
      filename: `f${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
    }))
  }
  return [{ filename: 'last.ts', status: 'added', additions: 3, deletions: 0 }]
}

async function recordingGithub() {
  const recorded: Recorded[] = []
  const table = new Map<string, { status?: number; body: unknown }>()
  table.set('GET /repos/o/r', { body: repoPayload() })
  table.set('GET /repos/o/r/branches/main', { body: { name: 'main', commit: { sha: SHA } } })
  table.set('GET /repos/o/r/contents/README.md?ref=main', {
    body: { type: 'file', sha: 'c1', size: 6, encoding: 'base64', content: Buffer.from('hello\n').toString('base64') },
  })
  table.set('GET /repos/o/r/contents/docs?ref=main', { body: [{ name: 'api.md', type: 'file', path: 'docs/api.md', sha: 'c2' }] })
  table.set('GET /repos/o/r/pulls/7', { body: prPayload() })
  table.set('GET /repos/o/r/pulls/7/files?per_page=100&page=1', { body: filesPage(1) })
  table.set('GET /repos/o/r/pulls/7/files?per_page=100&page=2', { body: filesPage(2) })
  table.set('GET /repos/o/r/commits/abc123/check-runs?per_page=100', {
    body: { check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }] },
  })
  table.set('GET /repos/o/r/commits/abc123/status', { body: { state: 'success', statuses: [{}] } })
  table.set('GET /repos/o/r/pulls/7/reviews?per_page=100', {
    body: [{ state: 'APPROVED', user: { login: 'reviewer' }, submitted_at: '2026-12-06T00:00:00Z' }],
  })
  table.set('GET /repos/o/r/pulls?state=open&per_page=100', {
    body: [{ number: 3, html_url: 'https://github.com/o/r/pull/3', title: 'open', body: null, head: { ref: 'b' }, base: { ref: 'main' } }],
  })
  table.set('GET /repos/o/r/issues/9', { body: { state: 'closed' } })
  table.set('POST /repos/o/r/issues/9/comments', { status: 201, body: { id: 1 } })
  table.set('GET /repos/missing/r', { status: 404, body: { message: 'Not Found' } })
  table.set('POST /repos/o/r/issues/422/comments', { status: 422, body: { message: 'Validation Failed' } })
  table.set('GET /repos/forbidden/r', { status: 403, body: { message: 'Forbidden' } })
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    const method = request.method ?? 'GET'
    recorded.push({
      method,
      path: url,
      authorization: request.headers.authorization,
      accept: request.headers.accept,
      version: request.headers['x-github-api-version'] as string | undefined,
    })
    const hit = table.get(`${method} ${url}`)
    response.writeHead(hit === undefined ? 404 : (hit.status ?? 200), { 'content-type': 'application/json' })
    response.end(JSON.stringify(hit?.body ?? { message: 'Not Found' }))
  })
  return { recorded, url: server.url, close: server.close }
}

// #1728: both reads the pre-merge check trusts asked for one page and stopped.
// GitHub pages these two endpoints at 100 and advertises the next page only in
// the `Link` header, so on a long-lived pull request the newest verdict — the one
// that decides `changesRequested` — was never read, and a failing run past page 1
// became `ok: true`. These cases drive the real client against a fake that pages
// exactly the way GitHub does.
async function pagedGithub(pages: Array<{ body: unknown; status?: number }>) {
  const requests: string[] = []
  let origin = ''
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    requests.push(url)
    const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? '1')
    const hit = pages[page - 1]
    if (hit === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Not Found' }))
      return
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    // GitHub advertises the next page only through this header, and only while
    // one exists; its absence is the end of the walk.
    if (page < pages.length) {
      // Absolute and on the API base's own origin, exactly as GitHub sends it:
      // #1754 rejects a `Link` whose origin differs, so the fixture uses the real
      // server origin rather than a host-shaped string.
      const next = `${url}${url.includes('?') ? '&' : '?'}page=${page + 1}`
      headers.link = `<${origin}${next}>; rel="next"`
    }
    response.writeHead(hit.status ?? 200, headers).end(JSON.stringify(hit.body))
  })
  origin = server.url
  return { requests, url: server.url, close: server.close }
}

test('#1728 the reviews walk reads page 2, so the newest verdict is seen', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ state: 'APPROVED', user: { login: `early-${index}` }, submitted_at: '2026-12-01T00:00:00Z' }))
  const github = await pagedGithub([
    { body: firstPage },
    { body: [{ state: 'CHANGES_REQUESTED', user: { login: 'late' }, submitted_at: '2026-12-07T00:00:00Z' }] },
  ])
  try {
    const reviews = await sourceForToken('t', github.url).listReviews('o', 'r', 7)
    assert.equal(reviews.length, 101, 'the whole set, not the first page')
    const changes = reviews.filter((review) => review.state === 'CHANGES_REQUESTED')
    assert.equal(changes.length, 1, 'a refusal on page 2 must reach the merge gate')
    assert.equal(changes[0]?.user, 'late')
  } finally {
    await github.close()
  }
})

test('#1728 the check-run walk reads page 2, so a failing run past page 1 is seen', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `job-${index}`, status: 'completed', conclusion: 'success' }))
  const github = await pagedGithub([
    { body: { total_count: 101, check_runs: firstPage } },
    { body: { total_count: 101, check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'failure' }] } },
  ])
  try {
    const checks = await sourceForToken('t', github.url).listCheckRuns('o', 'r', 'abc123')
    assert.equal(checks.length, 101, 'the total_count said 101: a 100-item answer is a short read')
    assert.deepEqual(checks.filter((run) => run.conclusion === 'failure').map((run) => run.name), ['ci-ok'])
  } finally {
    await github.close()
  }
})

test('#1728 a one-page answer costs one request, and a walk that never ends is a refusal', async () => {
  // The check-run endpoint answers an object, not a bare array: a page it cannot
  // map is a failed read now (#1756), so this fixture uses the real shape.
  const single = await pagedGithub([{ body: { total_count: 1, check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }] } }])
  try {
    await sourceForToken('t', single.url).listCheckRuns('o', 'r', 'abc123')
    assert.equal(single.requests.length, 1, 'no speculative second call when there is no next page')
  } finally {
    await single.close()
  }

  // A server that always advertises a next page: the walk must stop at the
  // declared cap and say so, because a truncated read is not evidence of health.
  const endless = await pagedGithub(Array.from({ length: 40 }, () => ({ body: { total_count: 4000, check_runs: Array.from({ length: 100 }, () => ({ name: 'job', status: 'completed', conclusion: 'success' })) } })))
  try {
    const client = sourceForToken('t', endless.url)
    await assert.rejects(
      () => client.listCheckRuns('o', 'r', 'abc123'),
      (error: Error) => /truncat|page cap|incomplete/i.test(error.message),
      'a walk that never ends must refuse rather than return a short list',
    )
    assert.equal(endless.requests.length, 10, 'the declared page cap bounds the walk')
  } finally {
    await endless.close()
  }
})

test('#1241 AC: the port carries the read paths, the page walk and the transport headers', async () => {
  const github = await recordingGithub()
  try {
    const port: SourceProvider = sourceForToken('t', github.url)
    const repo = await port.getRepo('o', 'r')
    assert.equal(repo.fullName, 'o/r')
    assert.equal(repo.defaultBranch, 'main')

    const branch = await port.getBranch('o', 'r', 'main')
    assert.equal(branch?.sha, SHA)

    const file = await port.getContentAtRef('o', 'r', 'README.md', 'main')
    assert.equal(file?.content, 'hello\n')

    const entries = await port.listDirectory('o', 'r', 'docs', 'main')
    assert.equal(entries?.length, 1)

    const pr = await port.getPullRequest('o', 'r', 7)
    assert.equal(pr.headSha, SHA)
    assert.equal(pr.author, 'maintainer')

    const files = await port.listPullRequestFiles('o', 'r', 7)
    assert.equal(files.files.length, 101)
    assert.equal(files.complete, true)

    const checks = await port.listCheckRuns('o', 'r', 'abc123')
    assert.deepEqual(checks, [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }])

    const combined = await port.getCombinedStatus('o', 'r', 'abc123')
    assert.deepEqual(combined, { state: 'success', count: 1 })

    const reviews = await port.listReviews('o', 'r', 7)
    assert.equal(reviews[0]?.state, 'APPROVED')

    const open = await port.listOpenPullRequests('o', 'r')
    assert.equal(open.pulls[0]?.number, 3)

    assert.equal(await port.issueIsClosed('o', 'r', 9), true)
    await port.comment('o', 'r', 9, 'written')

    assert.deepEqual(
      github.recorded.map((entry) => `${entry.method} ${entry.path}`),
      [
        'GET /repos/o/r',
        'GET /repos/o/r/branches/main',
        'GET /repos/o/r/contents/README.md?ref=main',
        'GET /repos/o/r/contents/docs?ref=main',
        'GET /repos/o/r/pulls/7',
        'GET /repos/o/r/pulls/7/files?per_page=100&page=1',
        'GET /repos/o/r/pulls/7/files?per_page=100&page=2',
        'GET /repos/o/r/commits/abc123/check-runs?per_page=100',
        'GET /repos/o/r/commits/abc123/status',
        'GET /repos/o/r/pulls/7/reviews?per_page=100',
        'GET /repos/o/r/pulls?state=open&per_page=100',
        'GET /repos/o/r/issues/9',
        'POST /repos/o/r/issues/9/comments',
      ],
    )
    for (const entry of github.recorded) {
      assert.equal(entry.authorization, 'Bearer t', `${entry.method} ${entry.path} carries the token`)
      assert.equal(entry.accept, 'application/vnd.github+json', `${entry.method} ${entry.path} names the JSON media type`)
      assert.equal(entry.version, '2022-11-28', `${entry.method} ${entry.path} pins the API version`)
    }
  } finally {
    await github.close()
  }
})

test('#1241 AC: a failure crosses the port as GithubError with the status and message intact', async () => {
  const github = await recordingGithub()
  try {
    const port = sourceForToken('t', github.url)

    await assert.rejects(port.getRepo('missing', 'r'), (error: unknown) => {
      assert.ok(error instanceof GithubError)
      assert.equal(error.status, 404)
      assert.equal(error.message, 'Not Found')
      return true
    })
    await assert.rejects(port.comment('o', 'r', 422, 'x'), (error: unknown) => {
      assert.ok(error instanceof GithubError)
      assert.equal(error.status, 422)
      assert.equal(error.message, 'Validation Failed')
      return true
    })
    await assert.rejects(port.getRepo('forbidden', 'r'), (error: unknown) => {
      assert.ok(error instanceof GithubError)
      assert.equal(error.status, 403)
      assert.equal(error.message, 'Forbidden')
      return true
    })
  } finally {
    await github.close()
  }
})

test('#1241 AC: the GitHub adapter is one implementation of the port', () => {
  const port: SourceProvider = new GithubClient('t', 'http://127.0.0.1:9')
  for (const method of [
    'canReadContents',
    'comment',
    'commitExists',
    'compareCommits',
    'compareReleaseRange',
    'createAnnotatedTag',
    'createBranch',
    'createPullRequest',
    'createRelease',
    'createTagRef',
    'getBranch',
    'getBranchProtection',
    'getCombinedStatus',
    'getCommitMeta',
    'getContentAtRef',
    'getJobLog',
    'getPullRequest',
    'getReleaseByTag',
    'getRepo',
    'getRepoFile',
    'getRepoOrNull',
    'issueIsClosed',
    'listCheckRuns',
    'listDirectory',
    'listMergedPullRequests',
    'listMergedPullRequestsSince',
    'listOpenPullRequests',
    'listPullRequestFiles',
    'listRecentCommits',
    'listReviews',
    'listTags',
    'listUserInstallations',
    'listWorkflowJobs',
    'listWorkflowRunsForRef',
    'mergePullRequest',
    'pullRequestDiffTotals',
    'putFile',
  ] as const) {
    assert.equal(typeof port[method], 'function', `${method} is on the port`)
  }
})
