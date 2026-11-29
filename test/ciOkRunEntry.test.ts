import test from 'node:test'
import assert from 'node:assert/strict'

import { judgedRange, payloadDecision, refusalResult } from '../scripts/ci-ok-run.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'
import { policyIdentity } from '../scripts/lib/ci-ok-refresh.mjs'

// `range()` throws for a malformed pull-request or merge-queue run. Hoisting the
// call above the `try` so `judgedBase` can read it moved that throw outside the
// refusal path: `main()` would exit on a stack trace and publish nothing, and an
// unpublished `ci-ok` is the silent failure both `ReferenceError`s on main were.
// The guard turns the throw into the message the `try` publishes as a red
// verdict, so this pins both halves: no throw, and a non-empty refusal.

const HEAD = 'b'.repeat(40)
const policy = policyIdentity({ required: REQUIRED_JOBS, gateSha: 'e'.repeat(40) })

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

// #1364: the payload path had no test at all. Running the entry stops at the
// `CI_OK_RUN_ID` guard, so `checkRunPayload` and the `judgedBase` it carries were
// never executed through this entry — the freshness fields could change and no
// shell would notice. `payloadDecision` is the seam that makes them reachable
// without a token and without a check-run write, in `judgedRefusal`'s shape.
test('the payload the entry publishes carries the judged base and the judged run start', () => {
  const base = 'c'.repeat(40)
  const run = { id: 42, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'pull_request', pull_requests: [{ base: { sha: base, ref: 'main' } }] }
  const judged = judgedRange(run)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: { needs: {}, lines: ['lint: success'], problems: [], ok: true },
    policy,
  })
  assert.equal(decision.payload?.head_sha, HEAD)
  assert.equal(decision.payload?.conclusion, 'success')
  assert.equal(decision.payload?.started_at, '2026-11-28T09:00:00Z', 'the freshness field is the judged run\'s own start, not the publish time')
  assert.match(String(decision.payload?.output.summary), new RegExp(`Judged base ${base}`))
  assert.match(String(decision.payload?.output.summary), /Judged run #42 started 2026-11-28T09:00:00Z/)
})

test('a malformed run still publishes a red verdict instead of crashing the entry', () => {
  const run = { id: 77, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'pull_request', pull_requests: [] }
  const judged = judgedRange(run)
  assert.notEqual(judged.refusal, null)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: refusalResult(run, String(judged.refusal)),
    policy,
  })
  assert.equal(decision.payload?.conclusion, 'failure', 'the refusal is a published red, not a log line and not a throw')
  assert.match(String(decision.payload?.output.summary), /exactly one base sha, got 0/)
  assert.equal(decision.payload?.head_sha, HEAD)
  assert.equal(decision.payload?.started_at, '2026-11-28T09:00:00Z')
  assert.match(String(decision.payload?.output.summary), new RegExp(`Judged base ${HEAD}`), 'a refused run names its own head, which is what the entry does today')
})

test('an unsettled required job publishes nothing, and the seam is where that order lives', () => {
  const run = { id: 43, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'push', pull_requests: [] }
  const judged = judgedRange(run)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: { needs: { lint: { result: 'pending' } }, lines: [], problems: [], ok: false },
    policy,
  })
  assert.equal(decision.payload, null, 'a half-settled run creates no check run at all')
  assert.deepEqual(decision.pending, ['lint'])
})
