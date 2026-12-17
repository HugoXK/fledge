import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #1972: `listTags` reads at most ten pages of 100. A full tenth page used to
// read as the whole tag list, so a release could call itself the first one from
// a list it had not finished; the map has to refuse the incomplete walk.

const PAGE = 100

function tagsOn(page: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    name: `v${String(page)}.${String(index)}`,
    commit: { sha: 'a'.repeat(40) },
  }))
}

async function tagServer(pages: Array<Array<{ name: string; commit: { sha: string } }>>, requested: number[]) {
  return startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake.test')
    if (url.pathname === '/repos/o/r/tags') {
      const page = Number(url.searchParams.get('page') ?? '1')
      requested.push(page)
      return json(response, 200, pages[page - 1] ?? [])
    }
    return json(response, 404, { message: 'Not Found' })
  })
}

test('#1972 ten full tag pages are refused, not returned as a complete tag list', async () => {
  const requested: number[] = []
  const pages = Array.from({ length: 10 }, (_, index) => tagsOn(index + 1, PAGE))
  pages.push(tagsOn(11, 1))
  const github = await tagServer(pages, requested)
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listTags('o', 'r'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
        && /tag list is incomplete after 10 pages/.test(error.message) && /1000/.test(error.message),
      'a full tenth page means another page may exist; the list is not whole',
    )
    assert.deepEqual(requested, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'page 11 is not probed to decide completeness')
  } finally {
    await github.close()
  }
})

test('#1972 a full tenth page followed by an empty eleventh page is still refused', async () => {
  const requested: number[] = []
  const pages = Array.from({ length: 10 }, (_, index) => tagsOn(index + 1, PAGE))
  pages.push([])
  const github = await tagServer(pages, requested)
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listTags('o', 'r'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable'
        && /tag list is incomplete after 10 pages/.test(error.message),
      'a full tenth page alone cannot tell whether page 11 exists; no probe may turn it into a complete answer',
    )
    assert.deepEqual(requested, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  } finally {
    await github.close()
  }
})

test('#1972 a short page inside the cap still resolves the whole list', async () => {
  for (const pages of [
    [tagsOn(1, PAGE), tagsOn(2, 1)],
    [...Array.from({ length: 9 }, (_, index) => tagsOn(index + 1, PAGE)), tagsOn(10, 1)],
    [tagsOn(1, PAGE), tagsOn(2, PAGE), tagsOn(3, 50)],
  ]) {
    const requested: number[] = []
    const github = await tagServer(pages, requested)
    try {
      const tags = await new GithubClient('token', github.url).listTags('o', 'r')
      assert.equal(tags.length, pages.reduce((total, page) => total + page.length, 0))
      assert.deepEqual(requested, pages.map((_, index) => index + 1))
    } finally {
      await github.close()
    }
  }
})
