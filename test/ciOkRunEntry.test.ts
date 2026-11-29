import test from 'node:test'
import assert from 'node:assert/strict'

import { judgedRange } from '../scripts/ci-ok-run.mjs'

// `range()` throws for a malformed pull-request or merge-queue run. Hoisting the
// call above the `try` so `judgedBase` can read it moved that throw outside the
// refusal path: `main()` would exit on a stack trace and publish nothing, and an
// unpublished `ci-ok` is the silent failure both `ReferenceError`s on main were.
// The guard turns the throw into the message the `try` publishes as a red
// verdict, so this pins both halves: no throw, and a non-empty refusal.

const HEAD = 'b'.repeat(40)

test('a pull request that names no base yields a refusal instead of an uncaught throw', () => {
  const judged = judgedRange({ event: 'pull_request', head_sha: HEAD, pull_requests: [] })
  assert.match(String(judged.refusal ?? ''), /exactly one base sha, got 0/)
  assert.equal(judged.from.base, undefined, 'a refused range names no base the payload could publish')
})

test('a pull request that names two bases yields a refusal instead of an uncaught throw', () => {
  const judged = judgedRange({
    event: 'pull_request',
    head_sha: HEAD,
    pull_requests: [{ base: { sha: 'c'.repeat(40) } }, { base: { sha: 'd'.repeat(40) } }],
  })
  assert.match(String(judged.refusal ?? ''), /exactly one base sha, got 2/)
})

test('a merge queue head without a first parent in the checkout yields a refusal instead of an uncaught throw', () => {
  // `git rev-parse --verify <sha>^1` fails for a sha the checkout does not hold,
  // which is the merge-queue branch of `range()`. The call is a real one, so the
  // refusal is produced by the same path `main()` takes, not by a stub.
  const judged = judgedRange({ event: 'merge_group', head_sha: 'f'.repeat(40), pull_requests: [] })
  assert.equal(typeof judged.refusal, 'string')
  assert.notEqual(judged.refusal, '')
})

test('a well-formed pull request still names the base it was judged against', () => {
  const judged = judgedRange({
    event: 'pull_request',
    head_sha: HEAD,
    pull_requests: [{ base: { sha: 'e'.repeat(40), ref: 'main' } }],
  })
  assert.equal(judged.refusal, null, 'a guard that refuses a good run would publish no verdict at all')
  assert.equal(judged.from.base, 'e'.repeat(40))
  assert.equal(judged.from.ref, 'main')
})

test('a push run has no range and is not refused', () => {
  const judged = judgedRange({ event: 'push', head_sha: HEAD, pull_requests: [] })
  assert.equal(judged.refusal, null)
  assert.equal(judged.from.base, undefined)
})
