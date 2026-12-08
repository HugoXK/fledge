// #1750 moved the paged walk out of `github.ts` into its own module, a move
// whose whole point was that both clients share one `Link` parser. It landed with
// no test of its own — every earlier case reaches it through a client — so these
// pin the parser's contract directly: which shapes of `Link` it understands, and
// where a walk stops.

import test from 'node:test'
import assert from 'node:assert/strict'
import { COLLECT_PAGES_CAP, apiUrlFor, collectPages, nextPage } from '../src/repos/githubPages.js'

const base = 'https://api.github.com'

test('nextPage reads the next target out of a Link header', () => {
  const cases: Array<[string | null, string, string]> = [
    [`<${base}/repos/o/r/installation?page=2>; rel="next"`, '/repos/o/r/installation?page=2', 'a URL under the base becomes a path the client can call again'],
    [`<${base}/x?page=2>; rel="next"`, '/x?page=2', 'a trailing slash on the base does not change the answer'],
    ['</x?page=2>; rel="next"', '/x?page=2', 'a bare path under the base is followed'],
    ['<x?page=2>; rel="next"', '/x?page=2', 'a relative target resolves against the API base'],
    [`<${base}/x?page=2>; rel="next prev"`, '/x?page=2', 'a rel list that carries next is followed'],
    [`<${base}/x?page=2>; rel="next", <${base}/x?page=9>; rel="last"`, '/x?page=2', 'the next relation wins over the ones beside it'],
  ]
  for (const [header, expected, why] of cases) {
    assert.deepEqual(nextPage(header, 'https://api.github.com/'), { kind: 'page', path: expected }, why)
  }

  const ends: Array<[string | null, string]> = [
    [null, 'no header is the end of the walk'],
    [`<${base}/x?page=2>; rel="prev"`, 'prev alone is not a next page'],
    [`<${base}/x?page=2>; rel="last"`, 'last is not a next page'],
    ['not a link header', 'a header with no angle-bracket target stops the walk'],
  ]
  for (const [header, why] of ends) {
    assert.deepEqual(nextPage(header, 'https://api.github.com/'), { kind: 'end' }, why)
  }
})

// #1759: "no next page" and "a next page this client will not follow" are
// different answers. The first is the end of the walk; the second means the list
// was cut short, and a walk that reports it as the end hands the caller a short
// list dressed up as a complete one.
test('#1759 a next page that is refused is reported as refused, not as the end', () => {
  const cases: Array<[string, string]> = [
    [`<https://elsewhere.example/x?page=2>; rel="next"`, 'another host altogether'],
    [`<https://api.github.com.attacker.example/user/installations?page=2>; rel="next"`, 'a host that starts with the base string is still another origin'],
    [`<https://api.github.com:8443/x?page=2>; rel="next"`, 'another port is another origin'],
    ['<//api.github.com/x?page=2>; rel="next"', 'a protocol-relative target is not a path'],
    ['<javascript:alert(1)>; rel="next"', 'a non-http scheme is rejected'],
  ]
  for (const [header, why] of cases) {
    assert.deepEqual(nextPage(header, base), { kind: 'refused' }, why)
  }
})

test('#1754 the same-origin rule compares the parsed origin of a port-carrying base', () => {
  const api = 'http://127.0.0.1:4321'
  assert.deepEqual(nextPage('<http://127.0.0.1:4321/x?page=2>; rel="next"', api), { kind: 'page', path: '/x?page=2' })
  assert.deepEqual(nextPage('<http://127.0.0.1:9999/x?page=2>; rel="next"', api), { kind: 'refused' })
  assert.deepEqual(nextPage('<http://127.0.0.1:4321.attacker.example/x?page=2>; rel="next"', api), { kind: 'refused' })
})

test('#1754 a base that carries a path keeps it and rejects targets outside it', () => {
  const api = 'https://ghes.example/api/v3'
  assert.deepEqual(nextPage('<https://ghes.example/api/v3/repos/o/r?page=2>; rel="next"', api), { kind: 'page', path: '/repos/o/r?page=2' })
  assert.deepEqual(nextPage('<https://ghes.example/other?page=2>; rel="next"', api), { kind: 'refused' })
})

// #1754: the second half of the origin rule. `nextPage` decides which path a
// `Link` names; `apiUrlFor` rebuilds the request from the configured base and
// refuses any path that is not a relative API path, so the value handed to
// `fetch` is never a URL parsed out of a response.
test('#1754 apiUrlFor rebuilds the request from the base and refuses a path that leaves it', () => {
  const ok: Array<[string, string]> = [
    ['/user/installations?per_page=100&page=2', 'https://api.github.com/user/installations?per_page=100&page=2'],
    ['/repos/o/r/actions/runs/9/jobs', 'https://api.github.com/repos/o/r/actions/runs/9/jobs'],
    ['/x?a=b+c:%40', 'https://api.github.com/x?a=b+c:%40'],
  ]
  for (const [path, expected] of ok) assert.equal(apiUrlFor(base, path), expected, path)

  const refused: Array<[string, string]> = [
    ['//evil.example/x', 'a protocol-relative target carries its own authority'],
    ['http://evil.example/x', 'an absolute URL is not a path'],
    ['https://api.github.com.attacker.example/user/installations?page=2', 'a host that starts with the base string is another URL, not a path'],
    ['user/installations', 'a path without its leading slash is not one of ours'],
  ]
  for (const [path, why] of refused) assert.equal(apiUrlFor(base, path), null, why)

  assert.equal(apiUrlFor('https://ghes.example/api/v3', '/repos/o/r?page=2'), 'https://ghes.example/api/v3/repos/o/r?page=2')
  assert.equal(apiUrlFor('https://ghes.example/api/v3', '/../admin'), null, 'a path that climbs above the base path is refused')
  assert.equal(apiUrlFor('https://ghes.example/api/v3', '/other/x'), 'https://ghes.example/api/v3/other/x', 'a path is appended to the base path, so it cannot escape it')
})

test('collectPages walks until the header stops it, in order', async () => {
  const seen: string[] = []
  const pages: Record<string, { items: number[] | null; link: string | null }> = {
    '/start': { items: [1, 2], link: `<${base}/start?page=2>; rel="next"` },
    '/start?page=2': { items: [3], link: null },
  }
  const result = await collectPages('/start', base, async (path) => {
    seen.push(path)
    return pages[path] ?? { items: null, link: null }
  })
  assert.deepEqual(result, { items: [1, 2, 3], complete: true, refusedNext: false }, 'a page reached through Link is collected like the first one')
  assert.deepEqual(seen, ['/start', '/start?page=2'], 'each page is fetched exactly once, in the order Link names them')
})

test('collectPages stops on a page that has no next relation', async () => {
  let calls = 0
  const result = await collectPages('/only', base, async () => {
    calls += 1
    return { items: [7], link: `<${base}/other>; rel="last"` }
  })
  assert.deepEqual(result, { items: [7], complete: true, refusedNext: false })
  assert.equal(calls, 1, 'a Link that names no next page ends the walk')
})

test('collectPages treats a page with no items as empty, not as an end', async () => {
  const seen: string[] = []
  const result = await collectPages('/a', base, async (path) => {
    seen.push(path)
    return path === '/a' ? { items: null, link: `<${base}/b>; rel="next"` } : { items: [5], link: null }
  })
  assert.deepEqual(result, { items: [5], complete: true, refusedNext: false }, 'a body that is not an array contributes nothing and the walk continues')
  assert.deepEqual(seen, ['/a', '/b'])
})

// #1753: a server that keeps naming the same next page (an enterprise API that
// ignores `page`, a proxy rewriting `Link`, a cache serving one response) used to
// make this loop unbounded, appending the same page every round. The cap is the
// exit, and a spent cap is reported as an incomplete read, never as the end.
test('#1753 a Link that keeps naming another page stops at the cap and reports incomplete', async () => {
  let calls = 0
  const result = await collectPages('/loop', base, async () => {
    calls += 1
    return { items: [calls], link: `<${base}/loop?page=1>; rel="next"` }
  }, 5)
  assert.equal(calls, 5, 'the walk stops at the cap instead of following the same Link forever')
  assert.equal(result.complete, false, 'a spent cap is not the end of the list')
  assert.deepEqual(result.items, [1, 2, 3, 4, 5], 'every page read before the cap is kept')
})

test('#1753 the default cap is the shared page bound and it reports incomplete', async () => {
  let calls = 0
  const result = await collectPages('/loop', base, async () => {
    calls += 1
    return { items: [calls], link: `<${base}/loop>; rel="next"` }
  })
  assert.equal(calls, COLLECT_PAGES_CAP, 'the default cap is COLLECT_PAGES_CAP')
  assert.equal(result.complete, false)
})

// #1759, the bug this case exists for: a first page whose `Link` names an
// attacker host. The walk must not follow it, and it must not call the list
// complete either — `{"items":[1],"complete":true}` is what the caller used to
// get, so `listUserInstallations` answered ownership from one page and the
// "refusing to answer from a short list" throw never fired.
test('#1759 a refused next page makes the walk incomplete, not a short complete list', async () => {
  const seen: string[] = []
  const result = await collectPages('/user/installations?per_page=100', base, async (path) => {
    seen.push(path)
    return { items: [1], link: '<https://api.github.com.attacker.example/user/installations?page=2>; rel="next"' }
  })
  assert.deepEqual(result.items, [1], 'the page that was read is kept')
  assert.equal(result.complete, false, 'a refused next page is a truncated read, not the end of the list')
  assert.equal(result.refusedNext, true, 'the refusal is reported so the caller can name it')
  assert.deepEqual(seen, ['/user/installations?per_page=100'], 'the off-origin page is never requested')
})

test('#1759 a walk that ends with no next relation is complete and not refused', async () => {
  const result = await collectPages('/a', base, async () => ({ items: [1], link: null }))
  assert.deepEqual(result, { items: [1], complete: true, refusedNext: false })
})
