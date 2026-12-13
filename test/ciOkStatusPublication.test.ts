import test from 'node:test'
import assert from 'node:assert/strict'

import { statusPayload, statusPlan } from '../scripts/lib/ci-ok-run.mjs'

// #1828 (the suite half): a `ci-ok` check run belongs to a check suite, and a
// rerun can leave that suite behind. On `#1818` `2a54a47e` the run inside suite
// `131296016912` reported `completed/success` while the suite's own
// `updated_at=14:58:44Z` preceded the run's `started_at=15:22:04Z`, and merge
// evaluation answered `"ci-ok" is expected` for 46 minutes. The check run is
// therefore not suite-proof on its own; a commit status is keyed by
// `(sha, context)` and read from the combined status, with no suite to fall
// behind. These tests pin the second channel and its plan: one status per
// (head, conclusion), appended and never rewritten, and an unreadable read
// publishes rather than skips — a skip is the `missing` the card refuses.

const HEAD = 'a'.repeat(40)
const RUN_URL = `https://example.test/runs/5150`

test('#1828: the status payload carries the required context, the verdict and the run it came from', () => {
  assert.deepEqual(
    statusPayload({ headSha: HEAD, conclusion: 'success', title: 'every required job passed', runUrl: RUN_URL }),
    {
      state: 'success',
      context: 'ci-ok',
      description: 'every required job passed',
      target_url: RUN_URL,
    },
  )
  assert.deepEqual(statusPayload({ headSha: HEAD, conclusion: 'failure', title: 'lint failed', runUrl: RUN_URL }), {
    state: 'failure',
    context: 'ci-ok',
    description: 'lint failed',
    target_url: RUN_URL,
  })
})

test('#1828: the status payload refuses a conclusion the status API cannot express', () => {
  for (const conclusion of ['neutral', 'skipped', 'cancelled', '', undefined]) {
    assert.throws(
      () => statusPayload({ headSha: HEAD, conclusion: conclusion as string, title: 'x' }),
      /conclusion must be success or failure/,
      `${String(conclusion)} must not be published as a status`,
    )
  }
  assert.throws(() => statusPayload({ headSha: 'not-a-sha', conclusion: 'success', title: 'x' }), /head sha/)
})

test('#1828: the status payload keeps its description inside the status API cap', () => {
  const payload = statusPayload({ headSha: HEAD, conclusion: 'success', title: 'x'.repeat(400), runUrl: RUN_URL })
  assert.equal(payload.description?.length, 140, 'the description is cut to the documented 140-character cap')
})

// The shape the card reproduces: one head, a green publish, a judged failure,
// then a return to green. Every judgement is a new status; none of them edits
// the previous one, so the standing conclusion on the head is always the newest
// judgement rather than whichever write happened to land last in a suite.
test('#1828: green, then a judged failure, then green again, each publishes a new status', () => {
  const stateOf = (conclusion: string): string => (conclusion === 'success' ? 'success' : 'failure')
  const published: Array<{ state: string }> = []
  const reasons: string[] = []
  for (const conclusion of ['success', 'failure', 'success']) {
    const plan = statusPlan({ existing: published.at(-1), conclusion })
    assert.equal(plan.publish, true, `${conclusion} must be published on this head`)
    reasons.push(plan.reason)
    published.push({ state: stateOf(conclusion) })
  }
  assert.deepEqual(reasons, ['first-publication', 'conclusion-changed', 'conclusion-changed'])
  assert.deepEqual(published.map((entry) => entry.state), ['success', 'failure', 'success'])
})

test('#1828: a repeat of the standing conclusion appends nothing', () => {
  assert.deepEqual(statusPlan({ existing: { state: 'success' }, conclusion: 'success' }), {
    publish: false,
    reason: 'conclusion-unchanged',
  })
  assert.deepEqual(statusPlan({ existing: { state: 'failure' }, conclusion: 'failure' }), {
    publish: false,
    reason: 'conclusion-unchanged',
  })
})

test('#1828: an unreadable status read publishes, and a head with no status publishes', () => {
  // A skip here is the failure the card names: the aggregate would read
  // `missing` for a head whose verdict was in fact computed.
  assert.deepEqual(statusPlan({ existing: null, conclusion: 'success' }), {
    publish: true,
    reason: 'existing-unreadable',
  })
  assert.deepEqual(statusPlan({ existing: undefined, conclusion: 'failure' }), {
    publish: true,
    reason: 'first-publication',
  })
  // A standing `pending`/`error` is a change too: neither states the verdict.
  assert.deepEqual(statusPlan({ existing: { state: 'pending' }, conclusion: 'success' }), {
    publish: true,
    reason: 'conclusion-changed',
  })
})

test('#1828: the status plan refuses a conclusion it cannot publish', () => {
  assert.throws(() => statusPlan({ existing: undefined, conclusion: 'neutral' as string }), /conclusion must be success or failure/)
})
