import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #1377: `payloadDecision` is written to read the unsettled required jobs before
// it builds a payload, and that order was prose, not a test — Reviewer 1 moved
// `checkRunPayload` above `pendingRequired` at `main 3e785d7` and
// `test/ciOkRunEntry.test.ts` stayed at 8/8. This suite asserts the call order in
// the source of `payloadDecision`, the technique `test/routeClassSweep.test.ts`
// already uses on `src/app.ts`, and pins the corrected consequence: a build-first
// order wastes a payload for a run that never publishes; it does not publish one.

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

test('payloadDecision checks pending required jobs before it builds a payload', () => {
  const source = read('scripts/ci-ok-run.mjs')
  const start = source.indexOf('export function payloadDecision(')
  const end = source.indexOf('\n/** The red verdict a refused', start)
  assert.ok(start >= 0, 'payloadDecision is exported for the test to isolate')
  assert.ok(end > start, 'the body can be isolated from the next declaration')
  const body = source.slice(start, end)
  const pending = body.indexOf('pendingRequired(')
  const payload = body.indexOf('checkRunPayload(')
  assert.ok(pending >= 0, 'the pending check is called in the body')
  assert.ok(payload >= 0, 'the payload is built in the body')
  assert.ok(pending < payload, 'pendingRequired runs before checkRunPayload, so an unsettled run never builds a payload')
})

test('the corrected consequence names the test that enforces the order', () => {
  const script = read('scripts/ci-ok-run.mjs')
  assert.ok(script.includes('test/ciOkRunOrder.test.ts'), 'the entry names the test that enforces the order')
  const docs = read('docs/autonomous-dev.md')
  assert.ok(docs.includes('test/ciOkRunOrder.test.ts'), 'the architecture prose names the same test')
})
