import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #1879/#1881/#1882: three 200 responses the client could not map, each read as
// a smaller answer than it was. The fake server answers exactly the bytes the
// cards name: the contents API's `encoding:"none"` for a file over 1 MiB, a pull
// request body with no `head`, and a compare body with no `status`.

const SHA = 'a'.repeat(40)

function mappedClient(overrides: Record<string, { status?: number; body: unknown }> = {}) {
  return startFakeServer((request, response) => {
    const url = request.url ?? ''
    const override = overrides[url]
    if (override !== undefined) {
      json(response, override.status ?? 200, override.body)
      return
    }
    if (url === '/repos/o/r/contents/ok.txt?ref=main') {
      json(response, 200, { type: 'file', sha: 'blob-ok', size: 6, encoding: 'base64', content: Buffer.from('hello\n').toString('base64') })
      return
    }
    if (url === '/repos/o/r/contents/empty.txt?ref=main') {
      json(response, 200, { type: 'file', sha: 'blob-empty', size: 0, encoding: 'none', content: '' })
      return
    }
    if (url === '/repos/o/r/contents/big.bin?ref=main') {
      json(response, 200, { type: 'file', sha: 'blob-big', size: 2_000_000, encoding: 'none', content: '' })
      return
    }
    if (url === '/repos/o/r/pulls/7') {
      json(response, 200, {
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
      })
      return
    }
    if (url === '/repos/o/r/compare/main...head') {
      json(response, 200, { status: 'ahead', ahead_by: 3 })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

function pullBody(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  }
}

// #1879: GitHub answers `200 {"type":"file","size":N,"encoding":"none","content":""}`
// for a file over 1 MiB. `content` is an empty string, not `undefined`, so the
// client handed callers an empty file where the truth is "this read got no bytes".
test('#1879: a file over 1 MiB read through getRepoFile is refused, not answered as empty', async () => {
  const server = await mappedClient()
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getRepoFile('o', 'r', 'big.bin', 'main'),
      (error: unknown) => error instanceof GithubError && /no base64 content/.test(error.message),
      'a 2 MB file was returned as an empty string',
    )
  } finally {
    await server.close()
  }
})

test('#1879: getContentAtRef refuses a file over 1 MiB instead of returning empty content', async () => {
  const server = await mappedClient()
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getContentAtRef('o', 'r', 'big.bin', 'main'),
      (error: unknown) => error instanceof GithubError && /no base64 content/.test(error.message),
      'a 2 MB file was mapped to a file entry with empty content',
    )
  } finally {
    await server.close()
  }
})

test('#1879: a real zero-byte file still reads as empty', async () => {
  const server = await mappedClient()
  try {
    const client = new GithubClient('token', server.url)
    assert.equal(await client.getRepoFile('o', 'r', 'empty.txt', 'main'), '', 'an empty file was refused')
    const entry = await client.getContentAtRef('o', 'r', 'empty.txt', 'main')
    assert.equal(entry?.content, '', 'an empty file was refused')
    assert.equal(entry?.size, 0)
    assert.equal(await client.getRepoFile('o', 'r', 'ok.txt', 'main'), 'hello\n')
    assert.equal(await client.getRepoFile('o', 'r', 'missing.txt', 'main'), null, 'a 404 stopped reading as null')
  } finally {
    await server.close()
  }
})

// #1881: `getPullRequest` dereferenced `head`/`base` and copied `draft`/`merged`
// without a shape check, so a 200 that was not a mapped PR became a TypeError
// (or an `undefined` field read as `false`). A named refusal is what callers
// already handle.
test('#1881: a pull request body with no head is refused, not a TypeError', async () => {
  const server = await mappedClient({
    '/repos/o/r/pulls/7': { body: pullBody({ head: undefined }) },
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getPullRequest('o', 'r', 7),
      (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
      'a body with no head threw a TypeError instead of a GithubError',
    )
  } finally {
    await server.close()
  }
})

test('#1881: a pull request body that omits draft or merged is refused, not guessed false', async () => {
  const cases: Array<{ name: string; body: Record<string, unknown> }> = [
    { name: 'draft', body: pullBody({ draft: undefined }) },
    { name: 'merged', body: pullBody({ merged: undefined }) },
    { name: 'base', body: pullBody({ base: undefined }) },
    { name: 'number', body: pullBody({ number: '7' }) },
    { name: 'title', body: pullBody({ title: undefined }) },
  ]
  for (const variant of cases) {
    const server = await mappedClient({ '/repos/o/r/pulls/7': { body: variant.body } })
    try {
      const client = new GithubClient('token', server.url)
      await assert.rejects(
        () => client.getPullRequest('o', 'r', 7),
        (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
        `a body with no ${variant.name} was mapped instead of refused`,
      )
    } finally {
      await server.close()
    }
  }
})

test('#1881: a complete pull request body still maps field for field', async () => {
  const server = await mappedClient()
  try {
    const client = new GithubClient('token', server.url)
    const pr = await client.getPullRequest('o', 'r', 7)
    assert.deepEqual(pr, {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      title: 'fix',
      state: 'open',
      head: 'fledge/job',
      base: 'main',
      headSha: SHA,
      author: 'maintainer',
      mergeable: true,
      mergeableState: 'clean',
      draft: false,
      merged: false,
      changedFiles: 0,
      body: '',
    })
  } finally {
    await server.close()
  }
})

// #1882: the compare body's `status` is one of four values, so `unknown` can
// only mean the read failed — yet it was returned with `aheadBy: 0`, and
// `temporalDelta` then reported the range as complete.
test('#1882: a compare body that cannot be mapped is refused, not read as unknown/0', async () => {
  const server = await mappedClient({
    '/repos/o/r/compare/main...head': { body: { message: 'Not Found' } },
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.compareCommits('o', 'r', 'main', 'head'),
      (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
      'an unreadable compare was returned as status unknown, aheadBy 0',
    )
  } finally {
    await server.close()
  }
})

test('#1882: a compare body with a missing or invalid ahead_by is refused', async () => {
  for (const body of [{ status: 'ahead' }, { status: 'ahead', ahead_by: -1 }, { status: 'ahead', ahead_by: 1.5 }, { ahead_by: 2 }]) {
    const server = await mappedClient({ '/repos/o/r/compare/main...head': { body } })
    try {
      const client = new GithubClient('token', server.url)
      await assert.rejects(
        () => client.compareCommits('o', 'r', 'main', 'head'),
        (error: unknown) => error instanceof GithubError && /could not be mapped/.test(error.message),
        `a compare body ${JSON.stringify(body)} was mapped instead of refused`,
      )
    } finally {
      await server.close()
    }
  }
})

test('#1882: a readable compare keeps its status and ahead_by', async () => {
  const server = await mappedClient()
  try {
    const client = new GithubClient('token', server.url)
    assert.deepEqual(await client.compareCommits('o', 'r', 'main', 'head'), { status: 'ahead', aheadBy: 3 })
  } finally {
    await server.close()
  }
})
