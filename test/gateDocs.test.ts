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

// #1490: the verdict's run starts late, and the standing red it leaves is
// retired only by that context's own attempt 2 — a green in a new suite does not.
test('docs/autonomous-dev.md carries the measured verdict-to-review-gate window', () => {
  const text = readFileSync(new URL('../docs/autonomous-dev.md', import.meta.url), 'utf8').replace(/\s+/g, ' ')
  for (const fact of [
    '#1485',
    '0e1a917cc8f5708ce518f8b6ce53292dbdb4c507',
    '16:15:03Z',
    '46924167901',
    '16:17:23Z',
    '2 m 20 s',
    '46921057653',
    '15:58:19Z',
    '16:18:54Z',
    '16:22:49Z',
    '46921057719',
    '15:58:24Z',
    '16:24:17Z',
    '46921402892',
    '16:00:28Z',
    '9 m 14 s',
  ]) {
    assert.ok(text.includes(fact), `docs/autonomous-dev.md must name ${fact}`)
  }
  assert.ok(text.includes('not `3 m 08 s`'), 'the doc must say the 3 m 08 s figure was the wrong read')
  assert.ok(text.includes("re-read the head's contexts after the wait"), 'the doc must state the reading rule')
  assert.ok(text.includes("a new suite's green retires nothing"), 'the doc must say a new suite retires nothing')
  assert.ok(text.includes('only a later attempt inside the same suite replaces that suite'), 'the doc must say only the same suite retires its red')
})
