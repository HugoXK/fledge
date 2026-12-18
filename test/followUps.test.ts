import test from 'node:test'
import assert from 'node:assert/strict'

import { isCommitSha, mergeParkedFollowUp, parkedReviewAuthor, pendingFollowUpKey } from '../src/jobs/followUps.js'
import type { ParkedFollowUpRequest } from '../src/jobs/followUps.js'
import type { FollowUpRequest } from '../src/jobs/service.js'

// The two rules the extraction made exportable, and the two the move's review
// found unexercised: swapping `parkedReviewAuthor`'s precedence for `Set`
// iteration order, and collapsing `mergeParkedFollowUp`'s duplicate test to
// `reason`, each left every suite green (#1370 review `6101969703`). Both rules
// are unchanged by the move, so these cases pin the behaviour the move claims to
// preserve rather than a new one.

function request(overrides: Partial<FollowUpRequest> = {}): FollowUpRequest {
  return {
    prUrl: 'https://github.com/o/w/pull/1',
    branch: 'fledge/w',
    reason: 'review requested changes',
    headSha: 'a'.repeat(40),
    instruction: 'fix the failing test',
    trigger: { kind: 'review', commentId: '1001' },
    ...overrides,
  }
}

function parked(reviewAuthor: ParkedFollowUpRequest['reviewAuthor']): ParkedFollowUpRequest[] {
  return [{ reason: 'review requested changes', reviewAuthor }]
}

test('a parked row is charged to a person before a bot class, and never by iteration order', () => {
  assert.equal(parkedReviewAuthor(parked('reviewer')), 'reviewer')
  assert.equal(parkedReviewAuthor(parked('bot')), 'bot')
  assert.equal(parkedReviewAuthor(parked('human')), 'human')
  assert.equal(parkedReviewAuthor([...parked('reviewer'), ...parked('bot')]), 'bot')
  assert.equal(parkedReviewAuthor([...parked('bot'), ...parked('human'), ...parked('reviewer')]), 'human')
  assert.equal(
    parkedReviewAuthor([...parked('reviewer'), ...parked('human'), ...parked('bot')]),
    'human',
    'the precedence is the rule `#637` states, not the order the requests arrived in',
  )
  assert.equal(parkedReviewAuthor([{ reason: 'review requested changes' }]), undefined)
  assert.equal(parkedReviewAuthor([]), undefined)
})

test('a merged park charges the person even when a bot class arrived first', () => {
  const first = mergeParkedFollowUp(undefined, request({ reviewAuthor: 'bot' }))
  const both = mergeParkedFollowUp(first, request({ trigger: { kind: 'review', commentId: '1002' }, reviewAuthor: 'human' }))
  const merged = JSON.parse(both) as ParkedFollowUpRequest & { requests: ParkedFollowUpRequest[] }
  assert.equal(merged.requests.length, 2)
  assert.equal(merged.reviewAuthor, 'human', 'the replay reads the top-level author, so that is where the precedence must land')
})

test('the same update is not parked twice, and a different update on the same reason is', () => {
  const first = mergeParkedFollowUp(undefined, request())
  const same = JSON.parse(mergeParkedFollowUp(first, request())) as { requests: unknown[] }
  assert.equal(same.requests.length, 1, 'the same review comment arriving twice is one request')

  const second = JSON.parse(mergeParkedFollowUp(first, request({ trigger: { kind: 'review', commentId: '1002' } }))) as { requests: unknown[] }
  assert.equal(second.requests.length, 2, '`#251`: the same reason on another update is a second request, not a duplicate')

  const third = JSON.parse(mergeParkedFollowUp(first, request({ instruction: 'and fix the lint' }))) as { requests: unknown[] }
  assert.equal(third.requests.length, 2, 'a different instruction on the same comment is a second request')
})

test('a corrupt parked row is replaced by the request in hand rather than dropped', () => {
  const merged = JSON.parse(mergeParkedFollowUp('{not json', request())) as { reason: string; requests: unknown[] }
  assert.equal(merged.reason, 'review requested changes')
  assert.equal(merged.requests.length, 1)
})

// #1624: the parked key names a head, the duplicate key names a head and the
// revision counter names a head. A value that is not a commit — the review job's
// own id was the stand-in — can never be one of those, so the key builder refuses
// to carry it and lands on the headless form instead.
test('#1624 AC 4: the parked key never carries a head that is not a 40-hex commit', () => {
  const repoId = 'repo_1'
  const prUrl = 'https://github.com/o/w/pull/1'
  const commit = 'f'.repeat(40)
  assert.equal(pendingFollowUpKey(repoId, prUrl, commit), `pending_followup:${repoId}:${prUrl}:${commit}`)
  assert.equal(pendingFollowUpKey(repoId, prUrl, null), `pending_followup:${repoId}:${prUrl}:`, 'a request without a head parks without one')
  for (const unusable of ['job_abc123', 'abc123', '', 'A'.repeat(40), `${commit}0`, 'f'.repeat(39)]) {
    const key = pendingFollowUpKey(repoId, prUrl, unusable)
    assert.ok(!key.includes(unusable) || unusable === '', `${JSON.stringify(unusable)} must not name the parked head`)
    assert.equal(key, `pending_followup:${repoId}:${prUrl}:`, `${JSON.stringify(unusable)} is not a commit, so the key names no head`)
  }
  assert.equal(isCommitSha('a'.repeat(40)), true)
  assert.equal(isCommitSha('A'.repeat(40)), false, 'GitHub reports lowercase; an uppercase copy is a different key')
  assert.equal(isCommitSha('a'.repeat(40) + '\n'), false)
})

// #2083: the parked row is untrusted JSON from an earlier process. Each entry
// is validated before it joins the incoming request, so a garbage row can never
// put a non-string reason or an object instruction into the job goal.
test('#2083 a parked request entry is validated before it is merged back in', () => {
  const onlyIncoming = JSON.parse(mergeParkedFollowUp(JSON.stringify({ requests: ['oops'] }), request())) as {
    reason: string
    requests: unknown[]
  }
  assert.equal(onlyIncoming.reason, 'review requested changes')
  assert.ok(!onlyIncoming.reason.includes(', '))
  assert.equal(onlyIncoming.requests.length, 1)

  const dropped = JSON.parse(mergeParkedFollowUp(
    JSON.stringify({ requests: [{ reason: 123, instruction: { x: 1 } }] }),
    request(),
  )) as { reason: string; instruction?: string; requests: unknown[] }
  assert.equal(dropped.reason, 'review requested changes')
  assert.equal(dropped.instruction, 'fix the failing test')
  assert.ok(!JSON.stringify(dropped).includes('123,'))
  assert.ok(!JSON.stringify(dropped).includes('[object Object]'))
  assert.equal(dropped.requests.length, 1)

  const mixed = JSON.parse(mergeParkedFollowUp(
    JSON.stringify({ requests: [{ reason: 'first' }, 'oops', { reason: 'third' }] }),
    request(),
  )) as { reason: string; requests: unknown[] }
  assert.equal(mixed.reason, 'first, third, review requested changes')
  assert.equal(mixed.requests.length, 3)
})

test('#2083 entries with an invalid reason, instruction, trigger or reviewAuthor are dropped', () => {
  const bad: unknown[] = [
    { reason: '' },
    { reason: 42 },
    { reason: 'ok', instruction: 42 },
    { reason: 'ok', instruction: {} },
    { reason: 'ok', trigger: null },
    { reason: 'ok', trigger: [] },
    { reason: 'ok', trigger: 'review' },
    { reason: 'ok', reviewAuthor: 'root' },
    { reason: 'ok', reviewAuthor: 1 },
    null,
    42,
  ]
  for (const entry of bad) {
    const merged = JSON.parse(mergeParkedFollowUp(
      JSON.stringify({ requests: [entry, { reason: 'kept', instruction: 'fix lint' }] }),
      request(),
    )) as { reason: string; requests: Array<{ reason: string }> }
    assert.equal(merged.reason, 'kept, review requested changes', JSON.stringify(entry))
    assert.deepEqual(merged.requests.map((item) => item.reason), ['kept', 'review requested changes'], JSON.stringify(entry))
  }
})

test('#2083 valid parked entries keep their instruction, trigger and reviewAuthor', () => {
  for (const author of ['human', 'bot', 'reviewer'] as const) {
    const merged = JSON.parse(mergeParkedFollowUp(
      JSON.stringify({
        requests: [{
          reason: 'first',
          instruction: 'fix lint',
          trigger: { kind: 'review', commentId: '9' },
          reviewAuthor: author,
        }],
      }),
      request({ trigger: { kind: 'review', commentId: '1001' } }),
    )) as { reason: string; instruction?: string; reviewAuthor?: string; requests: Array<Record<string, unknown>> }
    assert.equal(merged.reason, 'first, review requested changes')
    assert.equal(merged.instruction, 'fix lint — also: fix the failing test')
    assert.equal(merged.reviewAuthor, author)
    assert.equal(merged.requests.length, 2)
    assert.deepEqual(merged.requests[0], {
      reason: 'first',
      instruction: 'fix lint',
      trigger: { kind: 'review', commentId: '9' },
      reviewAuthor: author,
    })
  }
})

test('#2083 a legacy single-object parked row is validated like a list entry', () => {
  const valid = JSON.parse(mergeParkedFollowUp(
    JSON.stringify({ reason: 'first', instruction: 'fix lint', trigger: { kind: 'review', commentId: '9' }, reviewAuthor: 'bot' }),
    request(),
  )) as { reason: string; instruction?: string; reviewAuthor?: string; requests: unknown[] }
  assert.equal(valid.reason, 'first, review requested changes')
  assert.equal(valid.instruction, 'fix lint — also: fix the failing test')
  assert.equal(valid.reviewAuthor, 'bot')
  assert.equal(valid.requests.length, 2)

  const invalid = JSON.parse(mergeParkedFollowUp(
    JSON.stringify({ reason: 'first', instruction: 42, trigger: [], reviewAuthor: 'root' }),
    request(),
  )) as { reason: string; reviewAuthor?: string; requests: unknown[] }
  assert.equal(invalid.reason, 'review requested changes')
  assert.equal(invalid.requests.length, 1)
  assert.equal(invalid.reviewAuthor, undefined)

  const deduped = JSON.parse(mergeParkedFollowUp(
    JSON.stringify({ requests: [{ reason: 'review requested changes', instruction: 'fix the failing test', trigger: { kind: 'review', commentId: '1001' } }] }),
    request(),
  )) as { requests: unknown[] }
  assert.equal(deduped.requests.length, 1)
})
