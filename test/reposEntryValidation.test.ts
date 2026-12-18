import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2030/#2031/#2032/#2033/#2035: the repos list walks refuse a page whose
// entries cannot be mapped instead of letting a null entry throw a raw
// TypeError or silently dropping/coercing malformed rows into a shorter, wrong
// answer. Each refusal is the same typed `unmappable` error the page-level
// guards already use.

type Route = readonly [prefix: string, body: unknown, headers?: Record<string, string>]

async function guarded(routes: ReadonlyArray<Route>, seen: string[] = []) {
  return startFakeServer((request, response) => {
    const url = request.url ?? ''
    seen.push(url)
    for (const [prefix, body, headers] of routes) {
      if (url.startsWith(prefix)) {
        json(response, 200, body, headers)
        return
      }
    }
    json(response, 404, { message: 'Not Found' })
  })
}

function unmappable(pattern: RegExp) {
  return (error: unknown): boolean => error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && pattern.test(error.message)
}

// #2030
test('#2030 listUserInstallations refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [null, '7', { id: '7' }, {}, { id: 0 }, { id: 1.5 }, { id: -1 }, { id: Number.MAX_SAFE_INTEGER + 1 }]
  for (const entry of malformed) {
    const github = await guarded([['/user/installations', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listUserInstallations(),
        unmappable(/user installation list page 1 could not be mapped/),
        `installation entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2030 listUserInstallations refuses a malformed entry on page 2 and names that page', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/user/installations?per_page=100') {
      const page = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }))
      json(response, 200, page, { link: `<${base}/user/installations?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/user/installations?per_page=100&page=2') {
      json(response, 200, [null])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listUserInstallations(),
      unmappable(/user installation list page 2 could not be mapped/),
      'a bad entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2030 listUserInstallations still accepts a valid installation page', async () => {
  const github = await guarded([['/user/installations', [{ id: 7 }]]])
  try {
    assert.deepEqual(await new GithubClient('token', github.url).listUserInstallations(), [{ id: 7 }])
  } finally {
    await github.close()
  }
})

// #2031 reviews
test('#2031 listReviews refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [
    null,
    'x',
    { state: 1 },
    {},
    { state: '' },
    { state: 'APPROVED', user: 'x' },
    { state: 'APPROVED', user: { login: 1 } },
    { state: 'APPROVED', submitted_at: 1 },
    { state: 'APPROVED', user: [] },
  ]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/pulls/7/reviews', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listReviews('o', 'r', 7),
        unmappable(/review list page 1 could not be mapped/),
        `review entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2031 listReviews refuses a malformed entry on page 2 and names that page', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/repos/o/r/pulls/7/reviews?per_page=100') {
      const page = Array.from({ length: 100 }, (_, index) => ({ state: 'APPROVED', user: { login: `u${index}` }, submitted_at: '2026-12-01T00:00:00Z' }))
      json(response, 200, page, { link: `<${base}/repos/o/r/pulls/7/reviews?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/repos/o/r/pulls/7/reviews?per_page=100&page=2') {
      json(response, 200, ['x'])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listReviews('o', 'r', 7),
      unmappable(/review list page 2 could not be mapped/),
      'a bad review entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2031 listReviews keeps valid reviews and tolerates a deleted account', async () => {
  const github = await guarded([['/repos/o/r/pulls/7/reviews', [
    { state: 'APPROVED', user: { login: 'reviewer' }, submitted_at: '2026-12-01T00:00:00Z' },
    { state: 'COMMENTED' },
    { state: 'COMMENTED', user: null, submitted_at: null },
  ]]])
  try {
    assert.deepEqual(await new GithubClient('token', github.url).listReviews('o', 'r', 7), [
      { state: 'APPROVED', user: 'reviewer', submittedAt: '2026-12-01T00:00:00Z' },
      { state: 'COMMENTED', user: '', submittedAt: '' },
      { state: 'COMMENTED', user: '', submittedAt: '' },
    ])
  } finally {
    await github.close()
  }
})

// #2031 check runs
test('#2031 listCheckRuns refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [
    null,
    'x',
    { name: 1, status: 'completed' },
    { name: 'ci-ok' },
    { name: '', status: 'completed' },
    { name: 'ci-ok', status: '' },
    { name: 'ci-ok', status: 1, conclusion: 'success' },
    { name: 'ci-ok', status: 'completed', conclusion: 1 },
  ]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/commits/sha/check-runs', { check_runs: [entry] }]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listCheckRuns('o', 'r', 'sha'),
        unmappable(/check run list page 1 could not be mapped/),
        `check run entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2031 listCheckRuns refuses a malformed entry on page 2 and names that page', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/repos/o/r/commits/sha/check-runs?per_page=100') {
      const page = Array.from({ length: 100 }, (_, index) => ({ name: `job-${index}`, status: 'completed', conclusion: 'success' }))
      json(response, 200, { check_runs: page }, { link: `<${base}/repos/o/r/commits/sha/check-runs?per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/repos/o/r/commits/sha/check-runs?per_page=100&page=2') {
      json(response, 200, { check_runs: [{ name: 1, status: 'completed' }] })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listCheckRuns('o', 'r', 'sha'),
      unmappable(/check run list page 2 could not be mapped/),
      'a bad check run entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2031 listCheckRuns keeps valid runs and maps a missing conclusion to null', async () => {
  const github = await guarded([['/repos/o/r/commits/sha/check-runs', { check_runs: [
    { name: 'ci-ok', status: 'completed', conclusion: 'success' },
    { name: 'pending', status: 'queued' },
  ] }]])
  try {
    assert.deepEqual(await new GithubClient('token', github.url).listCheckRuns('o', 'r', 'sha'), [
      { name: 'ci-ok', status: 'completed', conclusion: 'success' },
      { name: 'pending', status: 'queued', conclusion: null },
    ])
  } finally {
    await github.close()
  }
})

// #2032 merged pull request walks
function mergedPullPage(from: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    number: from + index,
    html_url: `https://github.com/o/r/pull/${from + index}`,
    title: `Change ${from + index}`,
    body: '',
    head: { ref: `fledge/${from + index}` },
    base: { ref: 'main' },
    merged_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    merge_commit_sha: `merge-${from + index}`,
    labels: [],
  }))
}

test('#2032 listMergedPullRequests refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [
    null,
    'x',
    { number: '7', merged_at: '2026-12-01T00:00:00Z' },
    { number: 0, merged_at: '2026-12-01T00:00:00Z' },
    { number: 1.5, merged_at: '2026-12-01T00:00:00Z' },
    { number: Number.MAX_SAFE_INTEGER + 1, merged_at: '2026-12-01T00:00:00Z' },
    [],
  ]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/pulls?state=closed', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listMergedPullRequests('o', 'r'),
        unmappable(/merged pull request history page 1 could not be mapped/),
        `merged pull entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2032 listMergedPullRequests refuses a malformed entry on page 2 and names that page', async () => {
  let base = ''
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100') {
      json(response, 200, mergedPullPage(1, 100), { link: `<${base}/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=2>; rel="next"` })
      return
    }
    if (url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=2') {
      json(response, 200, ['x'])
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  base = github.url
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listMergedPullRequests('o', 'r'),
      unmappable(/merged pull request history page 2 could not be mapped/),
      'a bad merged entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2032 listMergedPullRequests still maps a merged pull and skips a closed-unmerged one', async () => {
  const github = await guarded([['/repos/o/r/pulls?state=closed', [
    {
      number: 7, html_url: 'https://github.com/o/r/pull/7', title: 'Landed', body: 'Fixes #1',
      head: { ref: 'fix' }, base: { ref: 'main' }, merged_at: '2026-12-01T00:00:00Z', merge_commit_sha: 'merge-7',
    },
    { number: 8, html_url: 'https://github.com/o/r/pull/8', title: 'Closed', merged_at: null },
  ]]])
  try {
    const history = await new GithubClient('token', github.url).listMergedPullRequests('o', 'r')
    assert.equal(history.complete, true)
    assert.deepEqual(history.pulls.map((pull) => ({
      number: pull.number, url: pull.url, title: pull.title, mergedAt: pull.mergedAt, mergeCommitSha: pull.mergeCommitSha,
    })), [{
      number: 7, url: 'https://github.com/o/r/pull/7', title: 'Landed', mergedAt: '2026-12-01T00:00:00Z', mergeCommitSha: 'merge-7',
    }])
  } finally {
    await github.close()
  }
})

test('#2032 listMergedPullRequestsSince refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [
    null,
    'x',
    { number: '7', merged_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
    { number: 0, merged_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
    [],
  ]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/pulls?state=closed', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z'),
        unmappable(/merged pull request list page 1 could not be mapped/),
        `window entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2032 listMergedPullRequestsSince refuses a malformed entry on page 2 and names that page', async () => {
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    const page = Number(new URL(url, 'http://fake').searchParams.get('page') ?? '1')
    if (!url.startsWith('/repos/o/r/pulls?state=closed')) {
      json(response, 404, { message: 'Not Found' })
      return
    }
    if (page === 1) {
      json(response, 200, mergedPullPage(1, 100))
      return
    }
    if (page === 2) {
      json(response, 200, ['x'])
      return
    }
    json(response, 200, [])
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z'),
      unmappable(/merged pull request list page 2 could not be mapped/),
      'a bad entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2032 listMergedPullRequestsSince still maps a merged pull and skips a closed-unmerged one', async () => {
  const github = await guarded([['/repos/o/r/pulls?state=closed', [
    {
      number: 7, html_url: 'https://github.com/o/r/pull/7', title: 'Landed',
      merged_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', merge_commit_sha: 'merge-7',
      labels: [{ name: 'area:repos' }],
    },
    { number: 8, title: 'Closed', merged_at: null, updated_at: '2026-12-01T00:00:00Z' },
  ]]])
  try {
    const window = await new GithubClient('token', github.url).listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.equal(window.complete, true)
    assert.deepEqual(window.pulls, [{
      number: 7, title: 'Landed', url: 'https://github.com/o/r/pull/7', labels: ['area:repos'],
      mergedAt: '2026-12-01T00:00:00Z', mergeCommitSha: 'merge-7',
    }])
  } finally {
    await github.close()
  }
})

// #2033 listPullRequestFiles
test('#2033 listPullRequestFiles refuses a malformed entry on page 1', async () => {
  const malformed: unknown[] = [
    null,
    'x',
    '',
    { status: 'modified', additions: 1, deletions: 0 },
    { filename: 'src/a.ts', additions: 'x', deletions: 0 },
    { filename: 'src/a.ts', additions: -3, deletions: 0 },
    { filename: '', status: 'modified', additions: 1, deletions: 0 },
    { filename: 'src/a.ts', status: 1, additions: 1, deletions: 0 },
    { filename: 'src/a.ts', status: 'modified', additions: 1.5, deletions: 0 },
    { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 'x' },
    { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: 3 },
  ]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/pulls/7/files', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listPullRequestFiles('o', 'r', 7),
        unmappable(/pull request file list page 1 could not be mapped/),
        `file entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2033 listPullRequestFiles refuses a malformed entry on page 2 and names that page', async () => {
  const github = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    const path = new URL(url, 'http://fake')
    const page = Number(path.searchParams.get('page') ?? '1')
    if (path.pathname !== '/repos/o/r/pulls/7/files') {
      json(response, 404, { message: 'Not Found' })
      return
    }
    if (page === 1) {
      json(response, 200, Array.from({ length: 100 }, (_, index) => ({ filename: `src/f${index}.ts`, status: 'modified', additions: 1, deletions: 0 })))
      return
    }
    if (page === 2) {
      json(response, 200, ['x'])
      return
    }
    json(response, 200, [])
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listPullRequestFiles('o', 'r', 7),
      unmappable(/pull request file list page 2 could not be mapped/),
      'a bad file entry on page 2 must name page 2',
    )
  } finally {
    await github.close()
  }
})

test('#2033 listPullRequestFiles still maps a valid page and keeps the reportedFiles rule', async () => {
  const github = await guarded([['/repos/o/r/pulls/7/files', [
    { filename: 'src/a.ts', status: 'added', additions: 2, deletions: 0, patch: '@@ -0,0 +1,2 @@' },
    { filename: 'src/b.ts', additions: 0, deletions: 0 },
  ]]])
  try {
    const whole = await new GithubClient('token', github.url).listPullRequestFiles('o', 'r', 7)
    assert.deepEqual(whole, {
      files: [
        { filename: 'src/a.ts', status: 'added', additions: 2, deletions: 0, patch: '@@ -0,0 +1,2 @@' },
        { filename: 'src/b.ts', status: 'modified', additions: 0, deletions: 0 },
      ],
      complete: true,
    })
    const reported = await new GithubClient('token', github.url).listPullRequestFiles('o', 'r', 7, 2)
    assert.equal(reported.complete, true, 'the reported count still decides completeness')
  } finally {
    await github.close()
  }
})

// #2035 listDirectory
test('#2035 listDirectory refuses a malformed entry instead of dropping it', async () => {
  const malformed: unknown[] = [null, 'x', {}, [], { name: 'ci.yml' }, { type: 'file' }, { name: '', type: 'file' }, { name: 'ci.yml', type: '' }]
  for (const entry of malformed) {
    const github = await guarded([['/repos/o/r/contents/.github/workflows', [entry]]])
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listDirectory('o', 'r', '.github/workflows', 'main'),
        unmappable(/directory \.github\/workflows could not be mapped/),
        `directory entry ${JSON.stringify(entry)} must refuse the page`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2035 listDirectory still maps valid entries, keeps an empty directory, and keeps the path/sha fallbacks', async () => {
  const empty = await guarded([['/repos/o/r/contents/.github/workflows', []]])
  try {
    assert.deepEqual(await new GithubClient('token', empty.url).listDirectory('o', 'r', '.github/workflows', 'main'), [])
  } finally {
    await empty.close()
  }
  const github = await guarded([['/repos/o/r/contents/.github/workflows', [
    { name: 'ci.yml', type: 'file', path: '.github/workflows/ci.yml', sha: 'abc' },
    { name: 'release.yml', type: 'file', sha: 123 },
  ]]])
  try {
    assert.deepEqual(await new GithubClient('token', github.url).listDirectory('o', 'r', '.github/workflows', 'main'), [
      { name: 'ci.yml', type: 'file', path: '.github/workflows/ci.yml', sha: 'abc' },
      { name: 'release.yml', type: 'file', path: '.github/workflows/release.yml', sha: '' },
    ])
  } finally {
    await github.close()
  }
})
