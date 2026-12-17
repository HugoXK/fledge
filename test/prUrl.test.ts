// #1861/#1862: `parsePrUrl` is the front door of the merge path — the callback
// route, the review routing reader and the merge gate all decide whether a pull
// request belongs to this repository through it. Two of its rules were narrower
// or wider than the resource it names: a path segment compared byte for byte
// while GitHub's owner/name paths are case-insensitive (`#1861`), and a number
// accepted with no lower or safe-integer bound, so `canonical` could be rebuilt
// from a value the input never carried (`#1862`).

import test from 'node:test'
import assert from 'node:assert/strict'

import type { RepoRow } from '../src/db.js'
import { parseIssueUrl, parsePrUrl } from '../src/jobs/prUrl.js'

const API = 'https://api.github.com'

function repo(overrides: Partial<RepoRow> = {}): RepoRow {
  return {
    id: 'repo_pr_url',
    owner: 'HugoXK',
    name: 'fledge',
    upstream_owner: 'HugoXK',
    upstream_name: 'fledge',
    upstream_html_url: 'https://github.com/HugoXK/fledge',
    fork_html_url: null,
    ...overrides,
  } as RepoRow
}

test('#1861: an owner or name that differs only in case is the same repository', () => {
  for (const value of [
    'https://github.com/hugoxk/fledge/pull/7',
    'https://github.com/HugoXK/Fledge/pull/7',
    'https://github.com/hugoxk/fledge/pull/7/',
  ]) {
    const parsed = parsePrUrl(repo(), value, API)
    assert.equal(parsed.ok, true, `${value} names this repository`)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.ref, { owner: 'HugoXK', name: 'fledge', number: 7 }, 'the ref keeps the repository row spelling, not the input spelling')
    assert.equal(parsed.canonical, 'https://github.com/HugoXK/fledge/pull/7', 'canonical is rebuilt from the row')
  }
})

test('#1861: the issue parser shares the same path-segment rule', () => {
  const parsed = parseIssueUrl(repo(), 'https://github.com/hugoxk/fledge/issues/42', API)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.ref, { owner: 'HugoXK', name: 'fledge', number: 42 })
  assert.equal(parsed.canonical, 'https://github.com/HugoXK/fledge/issues/42')
})

test('#1861: another repository, another resource and a normalised escape are still refused', () => {
  const cases: Array<[string, RegExp]> = [
    ['https://github.com/hugoxk/other/pull/7', /does not belong to repository HugoXK\/fledge/],
    ['https://github.com/other/fledge/pull/7', /does not belong to repository HugoXK\/fledge/],
    ['https://github.com/HugoXK/fledge/pulls/7', /does not belong to repository HugoXK\/fledge/],
    ['https://github.com/HugoXK/fledge/pull/7/../../x', /does not belong to repository HugoXK\/fledge/],
    ['https://github.com/HugoXK/fledge/pull/abc', /is not HugoXK\/fledge\/pull\/<number>/],
  ]
  for (const [value, reason] of cases) {
    const parsed = parsePrUrl(repo(), value, API)
    assert.equal(parsed.ok, false, `${value} is not this repository's pull request`)
    if (parsed.ok) continue
    assert.match(parsed.reason, reason)
  }
})

test('#1861: the origin comparison still compares hosts byte for byte', () => {
  const parsed = parsePrUrl(repo(), 'https://evil.example/HugoXK/fledge/pull/7', API)
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.match(parsed.reason, /host https:\/\/evil\.example is not https:\/\/github\.com/)
})

test('#1862: an out-of-range number is refused and never becomes a canonical URL', () => {
  const cases: Array<[string, RegExp]> = [
    ['https://github.com/HugoXK/fledge/pull/0', /pull request number/],
    ['https://github.com/HugoXK/fledge/pull/99999999999999999999', /pull request number/],
    ['https://github.com/HugoXK/fledge/pull/9007199254740992', /pull request number/],
  ]
  for (const [value, reason] of cases) {
    const parsed = parsePrUrl(repo(), value, API)
    assert.equal(parsed.ok, false, `${value} names no pull request`)
    if (parsed.ok) continue
    assert.match(parsed.reason, reason)
  }

  const issue = parseIssueUrl(repo(), 'https://github.com/HugoXK/fledge/issues/0', API)
  assert.equal(issue.ok, false, 'issue numbers start at 1 too')
  if (issue.ok) return
  assert.match(issue.reason, /issue number/)
})

test('#1862: a normal number keeps its value, and the safe-integer bound is fixed', () => {
  for (const number of [1, 7, 123456, Number.MAX_SAFE_INTEGER]) {
    const value = `https://github.com/HugoXK/fledge/pull/${number}`
    const parsed = parsePrUrl(repo(), value, API)
    assert.equal(parsed.ok, true, `${number} is a pull request number`)
    if (!parsed.ok) continue
    assert.equal(parsed.ref.number, number, 'the parsed number is the integer the URL spelled')
    assert.ok(Number.isSafeInteger(parsed.ref.number))
    assert.equal(parsed.canonical, value, 'canonical names the number the input carried')
  }
})

test('#1862: a digit-shaped segment that is not a plain number keeps its own refusal', () => {
  for (const value of [
    'https://github.com/HugoXK/fledge/pull/',
    'https://github.com/HugoXK/fledge/pull/ 7',
    'https://github.com/HugoXK/fledge/pull/+7',
    'https://github.com/HugoXK/fledge/pull/-7',
    'https://github.com/HugoXK/fledge/pull/1.5',
  ]) {
    const parsed = parsePrUrl(repo(), value, API)
    assert.equal(parsed.ok, false, `${value} is not a pull request URL`)
    if (parsed.ok) continue
    assert.match(parsed.reason, /is not HugoXK\/fledge\/pull\/<number>/)
  }
})

test('#1993: the web origin of the default API base is github.com', async () => {
  const module = await import('../src/jobs/prUrl.js')
  const webOriginOf = (module as unknown as { webOriginOf?: (apiBase: string) => string | undefined }).webOriginOf
  assert.equal(webOriginOf?.('https://api.github.com'), 'https://github.com', 'the fallback for a missing html_url must not keep the api. label')
})
