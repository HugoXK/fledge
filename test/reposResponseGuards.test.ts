import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #1867/#1868/#1869/#1870/#1871: a 2xx whose body is not the shape the client
// maps is a failed read, not an empty answer. An empty list, an empty directory
// and "no commit status" are all answers a caller cannot tell from a short or a
// truncated read, so each of these reads must refuse with a typed error instead.

const UNMAPPABLE = { message: 'not the shape this read maps' }

type Route = readonly [prefix: string, body: unknown]

async function guarded(routes: ReadonlyArray<Route>, seen: string[] = []) {
  return startFakeServer((request, response) => {
    const url = request.url ?? ''
    seen.push(url)
    for (const [prefix, body] of routes) {
      if (url.startsWith(prefix)) {
        json(response, 200, body)
        return
      }
    }
    json(response, 404, { message: 'Not Found' })
  })
}

function mappedRefusal(error: unknown): boolean {
  return error instanceof GithubError && error.status === 500 && /could not be mapped/.test(error.message)
}

test('#1871: a branch read that names no commit is a typed refusal, not a raw TypeError', async () => {
  const github = await guarded([['/repos/o/r/branches/main', { name: 'main' }]])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.getBranch('o', 'r', 'main'),
      (error: unknown) => mappedRefusal(error),
      'a 200 without commit.sha must not escape as `Cannot read properties of undefined`',
    )
  } finally {
    await github.close()
  }
})

test('#1871: a real branch still answers, and a missing branch is still null', async () => {
  const sha = 'a'.repeat(40)
  const github = await guarded([['/repos/o/r/branches/main', { name: 'main', commit: { sha } }]])
  try {
    const client = new GithubClient('token', github.url)
    assert.deepEqual(await client.getBranch('o', 'r', 'main'), { name: 'main', sha })
    assert.equal(await client.getBranch('o', 'r', 'gone'), null, '404 keeps its null meaning')
  } finally {
    await github.close()
  }
})

test('#1870: an unmappable directory page is a refusal, not an empty directory', async () => {
  const github = await guarded([
    ['/repos/o/r/contents/changelog.d', UNMAPPABLE],
    ['/repos/o/r/contents/docs', []],
  ])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listDirectory('o', 'r', 'changelog.d', 'main'),
      (error: unknown) => mappedRefusal(error),
      'readiness must not read an unmappable page as "no pending fragments"',
    )
    assert.deepEqual(await client.listDirectory('o', 'r', 'docs', 'main'), [], 'a real empty directory is still []')
    assert.equal(await client.listDirectory('o', 'r', 'missing', 'main'), null, '404 keeps its null meaning')
  } finally {
    await github.close()
  }
})

test('#1869: an unreadable combined status is a refusal, not count 0', async () => {
  const github = await guarded([['/repos/o/r/commits/abc123/status', UNMAPPABLE]])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.getCombinedStatus('o', 'r', 'abc123'),
      (error: unknown) => mappedRefusal(error),
      'the merge gate must not read an unreadable status as "no statuses"',
    )
  } finally {
    await github.close()
  }
})

test('#1869: a real combined status still answers, including state success with no statuses', async () => {
  const github = await guarded([['/repos/o/r/commits/abc123/status', { state: 'success', statuses: [] }]])
  try {
    const client = new GithubClient('token', github.url)
    assert.deepEqual(await client.getCombinedStatus('o', 'r', 'abc123'), { state: 'success', count: 0 })
  } finally {
    await github.close()
  }
})

test('#1868: getRepoFile encodes every path segment, so # and ? stay in the path', async () => {
  const seen: string[] = []
  const github = await guarded([['/repos/HugoXK/fledge/contents/', { content: Buffer.from('hi\n').toString('base64') }]], seen)
  try {
    const client = new GithubClient('token', github.url)
    assert.equal(await client.getRepoFile('HugoXK', 'fledge', 'docs/a#b.md', 'main'), 'hi\n')
    assert.equal(await client.getRepoFile('HugoXK', 'fledge', 'docs/a?b.md', 'main'), 'hi\n')
    assert.deepEqual(seen, [
      '/repos/HugoXK/fledge/contents/docs/a%23b.md?ref=main',
      '/repos/HugoXK/fledge/contents/docs/a%3Fb.md?ref=main',
    ], 'an unencoded # turns the rest of the path into a fragment and truncates the read')
  } finally {
    await github.close()
  }
})

test('#1867: the five list reads refuse an unmappable page instead of answering short', async () => {
  const github = await guarded([
    ['/repos/o/r/tags', UNMAPPABLE],
    ['/repos/o/r/commits?sha=main', UNMAPPABLE],
    ['/repos/o/r/pulls?state=closed', UNMAPPABLE],
    ['/repos/o/r/pulls?state=open', UNMAPPABLE],
    ['/repos/o/r/actions/runs?branch=main', UNMAPPABLE],
  ])
  try {
    const client = new GithubClient('token', github.url)
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['listTags', () => client.listTags('o', 'r')],
      ['listRecentCommits', () => client.listRecentCommits('o', 'r', 'main')],
      ['listMergedPullRequestsSince', () => client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')],
      ['listOpenPullRequests', () => client.listOpenPullRequests('o', 'r')],
      ['listWorkflowRunsForRef', () => client.listWorkflowRunsForRef('o', 'r', 'main')],
    ]
    for (const [name, read] of cases) {
      await assert.rejects(read, (error: unknown) => mappedRefusal(error), `${name} must not read a short list as the whole one`)
    }
  } finally {
    await github.close()
  }
})

test('#1867: a real list page still answers on all five reads', async () => {
  const sha = 'b'.repeat(40)
  const github = await guarded([
    ['/repos/o/r/tags', [{ name: 'v1.0.0', commit: { sha } }]],
    ['/repos/o/r/commits?sha=main', [{ sha, commit: { message: 'the one commit' } }]],
    ['/repos/o/r/pulls?state=closed', [{
      number: 4, html_url: 'https://github.com/o/r/pull/4', title: 'merged', merged_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z', merge_commit_sha: sha, labels: [],
    }]],
    ['/repos/o/r/pulls?state=open', [{
      number: 5, html_url: 'https://github.com/o/r/pull/5', title: 'open', body: 'body', head: { ref: 'topic' }, base: { ref: 'main' },
    }]],
    ['/repos/o/r/actions/runs?branch=main', {
      workflow_runs: [{
        id: 1, name: 'ci', status: 'completed', conclusion: 'success',
        html_url: 'https://github.com/o/r/actions/runs/1', head_sha: sha, head_branch: 'main', event: 'push',
        created_at: '2026-06-01T00:00:00Z', run_started_at: '2026-06-01T00:00:00Z', display_title: 'ci',
      }],
    }],
  ])
  try {
    const client = new GithubClient('token', github.url)
    assert.deepEqual(await client.listTags('o', 'r'), [{ name: 'v1.0.0', sha }])
    assert.deepEqual(await client.listRecentCommits('o', 'r', 'main'), [{ sha, message: 'the one commit' }])
    const merged = await client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.equal(merged.pulls[0]?.number, 4)
    assert.equal(merged.complete, true)
    const open = await client.listOpenPullRequests('o', 'r')
    assert.equal(open.pulls[0]?.number, 5)
    assert.equal(open.complete, true)
    const runs = await client.listWorkflowRunsForRef('o', 'r', 'main')
    assert.equal(runs.length, 1)
  } finally {
    await github.close()
  }
})

test('#1883: the merged-history walk refuses an unmappable page instead of reporting it complete', async () => {
  const github = await guarded([['/repos/o/r/pulls?state=closed', UNMAPPABLE]])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listMergedPullRequests('o', 'r'),
      (error: unknown) => mappedRefusal(error),
      'the duplicate preflight must not read an unreadable page as "nothing landed"',
    )
  } finally {
    await github.close()
  }
})

test('#1883: a real merged-history page still answers, and a closed-unmerged pull is still dropped', async () => {
  const sha = 'c'.repeat(40)
  const github = await guarded([['/repos/o/r/pulls?state=closed', [{
    number: 6, html_url: 'https://github.com/o/r/pull/6', title: 'landed', head: { ref: 'topic' }, base: { ref: 'main' },
    merged_at: '2026-06-01T00:00:00Z', merge_commit_sha: sha,
  }, { number: 7, html_url: 'https://github.com/o/r/pull/7', title: 'closed', merged_at: null }]]])
  try {
    const client = new GithubClient('token', github.url)
    const history = await client.listMergedPullRequests('o', 'r')
    assert.deepEqual(history.pulls.map((pull) => pull.number), [6], 'a closed pull request is not evidence a fix landed')
    assert.equal(history.complete, true)
  } finally {
    await github.close()
  }
})

test('#1883: the changed-file walk refuses an unmappable page instead of a complete empty change', async () => {
  const github = await guarded([
    ['/repos/o/r/pulls/9/files', UNMAPPABLE],
    ['/repos/o/r/pulls/10/files', [{ filename: 'src/auth/session.ts', status: 'modified', additions: 1, deletions: 0 }]],
  ])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.listPullRequestFiles('o', 'r', 9),
      (error: unknown) => mappedRefusal(error),
      'an unreadable file page must not read as "complete listing, zero changed paths"',
    )
    const whole = await client.listPullRequestFiles('o', 'r', 10)
    assert.deepEqual(whole.files.map((file) => file.filename), ['src/auth/session.ts'])
    assert.equal(whole.complete, true, 'a real short page is still the whole change')
  } finally {
    await github.close()
  }
})

// #1889: the CI-gate route tells a read it could not map apart from every
// other failure without matching message text, and a file read no longer
// answers `null` (meaning "the file is gone") for an unreadable 2xx body.
test('#1889: GithubError carries a reason that defaults to http', () => {
  const plain = new GithubError(500, 'x')
  assert.equal(plain.reason, 'http')
  assert.equal(plain.status, 500)
  assert.equal(plain.name, 'GithubError')
  assert.equal(plain.message, 'x')
  assert.ok(plain instanceof Error)
  const refused = new GithubError(500, 'x', 'unmappable')
  assert.equal(refused.reason, 'unmappable')
  assert.equal(refused.status, 500)
  assert.equal(refused.name, 'GithubError')
  const network = new GithubError(500, 'x', 'network')
  assert.equal(network.reason, 'network')
})

test('#1889: getContentAtRef refuses an unmappable body with reason unmappable, while 404 is still null', async () => {
  const github = await guarded([
    ['/repos/o/r/contents/.github/workflows/ci.yml', UNMAPPABLE],
    ['/repos/o/r/contents/README.md', { type: 'file', sha: 'a'.repeat(40), size: 6, content: Buffer.from('hello\n').toString('base64'), encoding: 'base64' }],
    ['/repos/o/r/contents/emptydir', []],
  ])
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.getContentAtRef('o', 'r', '.github/workflows/ci.yml', 'main'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable',
      'a 2xx that is not a file body must not read as "this workflow file does not exist"',
    )
    const real = await client.getContentAtRef('o', 'r', 'README.md', 'main')
    assert.deepEqual(real, { type: 'file', sha: 'a'.repeat(40), size: 6, content: 'hello\n' })
    assert.equal(await client.getContentAtRef('o', 'r', 'missing.yml', 'main'), null, '404 keeps its null meaning')
    assert.equal(await client.getContentAtRef('o', 'r', 'emptydir', 'main'), null, 'a directory listing is a mapped shape, and holds no file to read')
  } finally {
    await github.close()
  }
})

test('#1992: a recent commit page with any nameless entry is refused, not filtered', async () => {
  const good = { sha: 'a'.repeat(40), commit: { message: 'the good commit' } }
  for (const bad of [
    { commit: { message: 'no sha' } },
    { sha: '', commit: { message: 'empty sha' } },
    { sha: 7, commit: { message: 'number sha' } },
    { sha: null, commit: { message: 'null sha' } },
    { sha: 'b'.repeat(40) },
    { sha: 'c'.repeat(40), commit: null },
    { sha: 'd'.repeat(40), commit: { message: 7 } },
  ]) {
    const github = await guarded([['/repos/o/r/commits?sha=main', [good, bad]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listRecentCommits('o', 'r', 'main'),
        (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
          && /recent commit list page 1 could not be mapped/.test(error.message),
        `entry ${JSON.stringify(bad)} must refuse the list`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#1992: listRecentCommits still accepts an empty commit message and an empty history', async () => {
  const sha = 'a'.repeat(40)
  const github = await guarded([['/repos/o/r/commits?sha=main', [{ sha, commit: { message: '' } }]]])
  try {
    assert.deepEqual(await new GithubClient('token', github.url).listRecentCommits('o', 'r', 'main'), [{ sha, message: '' }])
  } finally {
    await github.close()
  }
  const empty = await guarded([['/repos/o/r/commits?sha=main', []]])
  try {
    assert.deepEqual(await new GithubClient('token', empty.url).listRecentCommits('o', 'r', 'main'), [])
  } finally {
    await empty.close()
  }
})

test('#1993: an open pull request entry without a positive integer number is refused', async () => {
  for (const number of [undefined, null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
    const entry: Record<string, unknown> = {
      title: 'Fix it', body: '', head: { ref: 'fix' }, base: { ref: 'main' },
      html_url: 'https://github.com/o/r/pull/7',
    }
    if (number !== undefined) entry.number = number
    const github = await guarded([['/repos/o/r/pulls?state=open', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listOpenPullRequests('o', 'r'),
        (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
          && /open pull request list page 1 could not be mapped/.test(error.message),
        `number ${JSON.stringify(number)} must refuse the list`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#1993: listOpenPullRequests fills a missing html_url from the API origin', async () => {
  const github = await guarded([
    ['/api/v3/repos/o/r/pulls?state=open', [
      { number: 7, title: 'Fix it', body: '', head: { ref: 'fix' }, base: { ref: 'main' } },
      { number: 8, title: 'Keep it', body: null, head: { ref: 'other' }, base: { ref: 'main' }, html_url: 'https://ghe.example/o/r/pull/8' },
    ]],
  ])
  try {
    const client = new GithubClient('token', `${github.url}/api/v3`)
    const { pulls, complete } = await client.listOpenPullRequests('o', 'r')
    assert.equal(complete, true)
    assert.equal(pulls[0]?.url, `${github.url}/o/r/pull/7`, 'the fallback drops /api/v3 and uses the API base origin')
    assert.equal(pulls[1]?.url, 'https://ghe.example/o/r/pull/8', 'a recorded html_url is kept verbatim')
  } finally {
    await github.close()
  }
})

test('#1993: listOpenPullRequests keeps an empty list, and a two-entry page in order', async () => {
  const empty = await guarded([['/repos/o/r/pulls?state=open', []]])
  try {
    assert.deepEqual(await new GithubClient('token', empty.url).listOpenPullRequests('o', 'r'), { pulls: [], complete: true })
  } finally {
    await empty.close()
  }
  const github = await guarded([['/repos/o/r/pulls?state=open', [
    { number: 2, title: 'Second', body: 'body two', head: { ref: 'topic-two' }, base: { ref: 'main' }, html_url: 'https://github.com/o/r/pull/2' },
    { number: 1, title: 'First', body: 'body one', head: { ref: 'topic-one' }, base: { ref: 'main' }, html_url: 'https://github.com/o/r/pull/1' },
  ]]])
  try {
    const { pulls, complete } = await new GithubClient('token', github.url).listOpenPullRequests('o', 'r')
    assert.equal(complete, true)
    assert.deepEqual(pulls.map((pull) => pull.number), [2, 1], 'the page order must be preserved')
    assert.deepEqual(pulls.map((pull) => pull.url), ['https://github.com/o/r/pull/2', 'https://github.com/o/r/pull/1'])
  } finally {
    await github.close()
  }
})

test('#1889/#1878–#1882: all 48 could-not-be-mapped constructions carry reason unmappable', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../src/repos/github.ts', import.meta.url), 'utf8')
  // The entry-validation bundles moved their refusals into helper modules to
  // keep github.ts inside the architecture ratchet.
  const helpers = await readFile(new URL('../src/repos/listEntries.ts', import.meta.url), 'utf8').catch(() => '')
  // The #2039/#2042/#2045/#2046/#2050 repos bundle validates response shapes in
  // the payload mappers so both call sites of a payload get the same guard.
  const payloads = await readFile(new URL('../src/repos/payloads.ts', import.meta.url), 'utf8')
  const lines = `${source}\n${helpers}\n${payloads}`.split('\n').filter((line) => line.includes('could not be mapped'))
  // #2029 adds the tag-list per-entry refusal as the twenty-first site; the
  // #2030/#2031/#2032/#2033/#2035 entry-validation bundle adds seven more; the
  // #2039/#2042/#2045/#2046/#2050 repos bundle adds six payload-guard sites; the
  // #2051/#2052/#2053/#2054/#2060 bundle adds three and moves the #1887 and
  // #1888 refusals into payloads.ts beside their mappers. This repos bundle
  // (#2036, #2037, #2038, #2043, #2044) adds seven more: viewer identity, the two
  // installation entry points in listEntries.ts, and the release, merge, branch
  // and file mappers in payloads.ts. The #1878–#1882 rebuild adds two more:
  // #1881 pull request and #1882 compare. The #2110–#2114 repos bundle adds two
  // more contents refusals: an invalid UTF-8 body and a declared size that does
  // not match the decoded body.
  assert.equal(lines.length, 48, 'the #2039/#2042/#2045/#2046/#2050 and #2051/#2052/#2053/#2054/#2060 bundles plus this repos bundle and the #1878–#1882 rebuild each add mapped-refusal sites to the #1889 contract')
  for (const line of lines) {
    assert.match(line, /['"]unmappable['"]/, `unmappable throw without the reason tag: ${line.trim()}`)
  }
})
