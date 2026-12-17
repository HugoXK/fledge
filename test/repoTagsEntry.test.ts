import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2029: a tag page is an answer, not a best effort. A row that cannot be mapped
// must refuse the whole page as `unmappable` instead of throwing a native
// TypeError or silently returning a tag with missing fields.

const FULL = 'a'.repeat(40)

async function pageServer(page: unknown[]) {
  return startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake.test')
    if (url.pathname === '/repos/o/r/tags') return json(response, 200, page)
    return json(response, 404, { message: 'Not Found' })
  })
}

for (const [label, page] of [
  ['null entry', [null]],
  ['string entry', ['v1.0.0']],
  ['non-string name', [{ name: 1, commit: { sha: FULL } }]],
  ['missing name', [{ commit: { sha: FULL } }]],
  ['empty name', [{ name: '', commit: { sha: FULL } }]],
  ['missing commit', [{ name: 'v1.0.0' }]],
  ['missing commit sha', [{ name: 'v1.0.0', commit: {} }]],
  ['non-string commit sha', [{ name: 'v1.0.0', commit: { sha: 1 } }]],
  ['empty commit sha', [{ name: 'v1.0.0', commit: { sha: '' } }]],
] as Array<[string, unknown[]]>) {
  test(`#2029 listTags refuses a malformed tag entry (${label})`, async () => {
    const server = await pageServer(page)
    try {
      await assert.rejects(
        () => new GithubClient('token', server.url).listTags('o', 'r'),
        (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
          && /tag list page 1 could not be mapped/.test(error.message),
        `${label} must be refused as unmappable, not throw TypeError or drop the entry`,
      )
    } finally {
      await server.close()
    }
  })
}

test('#2029 listTags refuses a malformed entry on page 2 with the page number', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `v1.0.${String(index)}`, commit: { sha: FULL } }))
  const requested: number[] = []
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake.test')
    if (url.pathname === '/repos/o/r/tags') {
      const page = Number(url.searchParams.get('page') ?? '1')
      requested.push(page)
      return json(response, 200, page === 1 ? firstPage : [null])
    }
    return json(response, 404, { message: 'Not Found' })
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', server.url).listTags('o', 'r'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
        && /tag list page 2 could not be mapped/.test(error.message),
    )
    assert.deepEqual(requested, [1, 2])
  } finally {
    await server.close()
  }
})

test('#2029 listTags still maps a valid short page unchanged', async () => {
  const page = [{ name: 'v1.0.0', commit: { sha: FULL } }]
  const server = await pageServer(page)
  try {
    assert.deepEqual(await new GithubClient('token', server.url).listTags('o', 'r'), [{ name: 'v1.0.0', sha: FULL }])
  } finally {
    await server.close()
  }
})
