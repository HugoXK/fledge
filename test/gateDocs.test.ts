import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// #84: the write-hygiene rules are gate text, not a memory. The files a person
// or bot reads before a write must state the same four rules, and the head query
// has to be written out so it can be run instead of recalled.

const files = ['AGENTS.md', 'docs/autonomous-dev.md']
const rules = [
  'One write session per repository.',
  'One branch, one open PR.',
  'One worktree, one writer.',
  'Dedicated ports for verification servers.',
]
const HEAD_QUERY = 'GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=open'

for (const file of files) {
  test(`${file} states the write-hygiene rules and their commands`, () => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\s+/g, ' ')
    for (const rule of rules) {
      assert.ok(text.includes(rule), `${file} does not state: ${rule}`)
    }
    assert.ok(text.includes(HEAD_QUERY), `${file} must write out the head query: ${HEAD_QUERY}`)
    assert.ok(text.includes('a port another session may use'), `${file} must keep the dedicated-port rule`)
    assert.ok(text.includes('the tree it claims to serve'), `${file} must keep the tree-match check`)
  })
}

// #1490: the verdict's run starts late, and the old suite's red is retired only
// by its own attempt 2 — a green in a new suite retires nothing.
test('docs/autonomous-dev.md carries the measured verdict-to-review-gate window', () => {
  const text = readFileSync(new URL('../docs/autonomous-dev.md', import.meta.url), 'utf8').replace(/\s+/g, ' ')
  for (const fact of [
    '16:14:09Z',
    '16:15:03Z',
    '46924167901',
    '16:17:23Z',
    '46925022149',
    '16:23:12Z',
    '16:22:49Z',
    '7 m 46 s',
    '16:24:17Z',
    '9 m 14 s',
    'filter=all',
    'every suite at the SHA',
  ]) {
    assert.ok(text.includes(fact), `docs/autonomous-dev.md must name ${fact}`)
  }
  assert.ok(text.includes('no pairing is claimed'), 'the doc must refuse the review-to-run pairing')
  assert.ok(text.includes('not `3 m 08 s`'), 'the doc must retire the 3 m 08 s figure')
  assert.ok(text.includes('not a real failure to record'), 'the doc must say a stale red is not a real failure')
  assert.ok(text.includes('retired only when its own suite runs a later attempt'), 'the doc must say only the same suite retires its red')
})
