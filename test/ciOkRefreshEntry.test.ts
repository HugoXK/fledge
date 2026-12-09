import test from 'node:test'
import assert from 'node:assert/strict'

import { judgedRefusal, sweepDeferral } from '../scripts/ci-ok-refresh.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'
import { refreshDecision } from '../scripts/lib/ci-ok-refresh.mjs'

// The class this pins: an entrypoint that calls something it never imported.
// `main` on `d775f95` published no verdict because `scripts/ci-ok-refresh.mjs`
// called `verdictJudged(...)` while the import line did not name it — the lib had
// the export, so every lib-level suite stayed green and CI could not see the
// missing import. This test imports the entry itself and calls the decision the
// sweep calls, so the same defect fails here.

const GATE = { commit: 'e'.repeat(40), at: '2026-11-28T08:03:27Z', path: '.github/workflows/ci.yml' }
const RESULT = { needs: {}, lines: ['lint: success'], problems: [], ok: true }

function summaryOf(judgedBase: string, runStartedAt = '2026-11-28T09:00:00Z'): string {
  return checkRunPayload({ headSha: 'a'.repeat(40), result: RESULT, runId: 42, runStartedAt, judgedBase }).output.summary
}

test('the entrypoint imports the freshness decision it calls', () => {
  const oldBase = judgedRefusal({ summary: summaryOf('c'.repeat(40)), gate: GATE, contains: () => false })
  assert.match(oldBase ?? '', /which does not contain the gate change eeeeeeee/)

  const current = judgedRefusal({ summary: summaryOf('d'.repeat(40)), gate: GATE, contains: () => true })
  assert.equal(current, null, 'the same timestamp is fresh when the judged base contains the gate change')

  const missing = judgedRefusal({ summary: 'Verdict computed from the default branch, run #7.', gate: GATE, contains: () => true })
  assert.match(missing ?? '', /carries no judged run start and base/)
})

// Owner item 6 (2026-12-09): the out-of-band sweep is the only fast producer and
// it can write reds only, and a red at an unchanged head cannot be retired once
// the publisher's green lands (#1763 carries both). A finished `CI` run means the
// publisher owns the head, so the sweep must write nothing there and log why; the
// red stays only where no CI run ever finished and nothing can answer.
test('a finished CI run with no published verdict is deferred to the publisher', () => {
  const headSha = 'a'.repeat(40)
  const policy = { requiredHash: 'f'.repeat(12), gateSha: 'e'.repeat(40), text: `policy: required=${'f'.repeat(12)} gate=${'e'.repeat(40)}` }
  // The shape measured on #1763: the CI run finished, the only ci-ok is the in-run
  // aggregate, and no publisher verdict existed yet.
  const aggregate = { name: 'ci-ok', status: 'completed', conclusion: 'success', completed_at: '2026-12-09T07:20:00Z', output: { summary: '' } }
  const decision = refreshDecision({ headSha, policy, checks: [aggregate], ciCompleted: true, publisherPending: false })
  assert.equal(decision.reason, 'no-published-verdict')
  assert.equal(decision.publish, true, 'the sweep would publish a permanent red here without the deferral')
  assert.equal(sweepDeferral({ ciCompleted: true }), 'deferred: the publisher owns this head', 'with a finished CI run the sweep publishes nothing and says why')
  assert.equal(sweepDeferral({ ciCompleted: false }), null, 'a head no producer can answer still gets the red')
})
