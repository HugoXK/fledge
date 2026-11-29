import test from 'node:test'
import assert from 'node:assert/strict'

import { judgedRefusal } from '../scripts/ci-ok-refresh.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'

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
