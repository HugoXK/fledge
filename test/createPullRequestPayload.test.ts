import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2039: a POST /pulls 2xx that lacks a required field or carries the wrong
// type must be refused as unmappable, not returned with undefined fields, a
// string number, or a raw TypeError when head/base is dereferenced.

const good = {
  number: 7,
  html_url: 'https://github.com/o/r/pull/7',
  title: 't',
  state: 'open',
  head: { ref: 'b', sha: 'a'.repeat(40) },
  base: { ref: 'main' },
  draft: false,
  merged: false,
}

async function pullsServer(body: unknown, status = 201) {
  return startFakeServer((request, response) => {
    if (request.method === 'POST' && request.url === '/repos/o/r/pulls') {
      json(response, status, body)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

async function assertUnmappable(client: GithubClient, label: string): Promise<void> {
  await assert.rejects(
    () => client.createPullRequest('o', 'r', { title: 't', head: 'b', base: 'main', body: 'x' }),
    (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' && /could not be mapped/.test(error.message),
    label,
  )
}

test('#2039: malformed POST /pulls responses reject with GithubError(500, unmappable)', async () => {
  const cases: Array<[string, unknown]> = [
    ['number missing', { ...good, number: undefined }],
    ['number string', { ...good, number: '7' }],
    ['number zero', { ...good, number: 0 }],
    ['number fraction', { ...good, number: 1.5 }],
    ['html_url missing', { ...good, html_url: undefined }],
    ['title empty', { ...good, title: '' }],
    ['state empty', { ...good, state: '' }],
    ['head null', { ...good, head: null }],
    ['head array', { ...good, head: [] }],
    ['head sha missing', { ...good, head: { ref: 'b' } }],
    ['base null', { ...good, base: null }],
    ['draft missing', { ...good, draft: undefined }],
    ['merged string', { ...good, merged: 'yes' }],
    ['array body', []],
    ['null body', null],
  ]
  for (const [label, body] of cases) {
    const server = await pullsServer(body)
    try {
      await assertUnmappable(new GithubClient('token', server.url), label)
    } finally {
      await server.close()
    }
  }
})

test('#2039: a valid POST /pulls response maps the same fields and optional fallbacks', async () => {
  const server = await pullsServer({
    ...good,
    mergeable: true,
    mergeable_state: 'clean',
    changed_files: 3,
    body: 'hello',
  })
  try {
    const pr = await new GithubClient('token', server.url).createPullRequest('o', 'r', { title: 't', head: 'b', base: 'main', body: 'x' })
    assert.deepEqual(pr, {
      number: 7,
      url: good.html_url,
      title: 't',
      state: 'open',
      head: 'b',
      base: 'main',
      headSha: good.head.sha,
      mergeable: true,
      mergeableState: 'clean',
      draft: false,
      merged: false,
      changedFiles: 3,
      body: 'hello',
    })
  } finally {
    await server.close()
  }

  const minimal = await pullsServer(good)
  try {
    const pr = await new GithubClient('token', minimal.url).createPullRequest('o', 'r', { title: 't', head: 'b', base: 'main', body: 'x' })
    assert.equal(pr.mergeable, null)
    assert.equal(pr.mergeableState, 'unknown')
    assert.equal(pr.changedFiles, 0)
    assert.equal(pr.body, '')
    assert.equal(pr.draft, false)
    assert.equal(pr.merged, false)
  } finally {
    await minimal.close()
  }
})
