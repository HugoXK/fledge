// #1750 moved the paged walk out of `github.ts` into its own module, a move
// whose whole point was that both clients share one `Link` parser. It landed with
// no test of its own — every earlier case reaches it through a client — so these
// pin the parser's contract directly: which shapes of `Link` it understands, and
// where a walk stops.

import test from 'node:test'
import assert from 'node:assert/strict'
import { collectPages, nextPagePath } from '../src/repos/githubPages.js'

const base = 'https://api.github.com'

test('nextPagePath reads the next target out of a Link header', () => {
  const cases: Array<[string | null, string | null, string]> = [
    [null, null, 'no header is the end of the walk'],
    [`<${base}/repos/o/r/installation?page=2>; rel="next"`, '/repos/o/r/installation?page=2', 'a URL under the base becomes a path the client can call again'],
    [`<${base}/x?page=2>; rel="next"`, '/x?page=2', 'a trailing slash on the base does not change the answer'],
    ['<https://elsewhere.example/x?page=2>; rel="next"', '/x?page=2', 'another host is still followed by path and query'],
    [`<${base}/x?page=2>; rel="prev"`, null, 'prev alone is not a next page'],
    [`<${base}/x?page=2>; rel="next prev"`, '/x?page=2', 'a rel list that carries next is followed'],
    [`<${base}/x?page=2>; rel="last"`, null, 'last is not a next page'],
    ['not a link header', null, 'a header with no angle-bracket target stops the walk'],
    [`<${base}/x?page=2>; rel="next", <${base}/x?page=9>; rel="last"`, '/x?page=2', 'the next relation wins over the ones beside it'],
  ]
  for (const [header, expected, why] of cases) {
    assert.equal(nextPagePath(header, 'https://api.github.com/'), expected, why)
  }
})

test('collectPages walks until the header stops it, in order', async () => {
  const seen: string[] = []
  const pages: Record<string, { items: number[] | null; link: string | null }> = {
    '/start': { items: [1, 2], link: `<${base}/start?page=2>; rel="next"` },
    '/start?page=2': { items: [3], link: null },
  }
  const items = await collectPages('/start', base, async (path) => {
    seen.push(path)
    return pages[path] ?? { items: null, link: null }
  })
  assert.deepEqual(items, [1, 2, 3], 'a page reached through Link is collected like the first one')
  assert.deepEqual(seen, ['/start', '/start?page=2'], 'each page is fetched exactly once, in the order Link names them')
})

test('collectPages stops on a page that has no next relation', async () => {
  let calls = 0
  const items = await collectPages('/only', base, async () => {
    calls += 1
    return { items: [7], link: `<${base}/other>; rel="last"` }
  })
  assert.deepEqual(items, [7])
  assert.equal(calls, 1, 'a Link that names no next page ends the walk')
})

test('collectPages treats a page with no items as empty, not as an end', async () => {
  const seen: string[] = []
  const items = await collectPages('/a', base, async (path) => {
    seen.push(path)
    return path === '/a' ? { items: null, link: `<${base}/b>; rel="next"` } : { items: [5], link: null }
  })
  assert.deepEqual(items, [5], 'a body that is not an array contributes nothing and the walk continues')
  assert.deepEqual(seen, ['/a', '/b'])
})
