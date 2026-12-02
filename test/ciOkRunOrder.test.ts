import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// #1377: the order inside `payloadDecision` — `pendingRequired` before
// `checkRunPayload` — was design intent that no test enforced. Reviewer 1 moved
// the payload build above the pending check and `test/ciOkRunEntry.test.ts`
// stayed 8/8 green, because `checkRunPayload` is pure: both orders return
// `{ payload: null, pending }` for the same input, so no assertion about the
// result can separate them.
//
// This file reads the function's own source instead. It is the smallest
// assertion that fails for that mutation and passes on the unmodified tip, and it
// injects no seam into the production path: `payloadDecision` keeps the exact
// shape the check-run write depends on. The observable half — a concluded run
// with an `in_progress` required job yielding `payload === null` and the pending
// names — stays in `test/ciOkRunEntry.test.ts` and is not weakened here.
const SOURCE = readFileSync(new URL('../scripts/ci-ok-run.mjs', import.meta.url), 'utf8')

// Comments are stripped before the scan. A commented-out call is not an order,
// and the prose above `payloadDecision` quotes both call names.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

function payloadDecisionBody(source = SOURCE): string {
  const text = withoutComments(source)
  const start = text.indexOf('export function payloadDecision(')
  assert.notEqual(start, -1, 'payloadDecision is gone; this test cannot say anything about its order')
  const end = text.indexOf('\n}', start)
  assert.notEqual(end, -1, 'payloadDecision has no top-level end; teach this reader before relying on it')
  return text.slice(start, end)
}

test('payloadDecision reads the unsettled required jobs before it builds a payload', () => {
  const body = payloadDecisionBody()
  const pendingCalls = body.match(/pendingRequired\(/g) ?? []
  const payloadCalls = body.match(/checkRunPayload\(/g) ?? []
  // One call of each, so the index comparison below names the order rather than
  // whichever copy came first.
  assert.equal(pendingCalls.length, 1, 'more than one pendingRequired call in payloadDecision: this file can no longer name the order')
  assert.equal(payloadCalls.length, 1, 'more than one checkRunPayload call in payloadDecision: this file can no longer name the order')
  const pendingAt = body.indexOf('pendingRequired(')
  const payloadAt = body.indexOf('checkRunPayload(')
  assert.ok(
    pendingAt < payloadAt,
    'checkRunPayload is called before pendingRequired inside payloadDecision: a payload is built for a run that will never publish it (#1377)',
  )
})
