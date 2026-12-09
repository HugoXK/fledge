import test from 'node:test'
import assert from 'node:assert/strict'

import { readFileSync } from 'node:fs'

import { judgedRefusal, recomputeVerdict } from '../scripts/ci-ok-refresh.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'
import { policyIdentity, refreshDecision } from '../scripts/lib/ci-ok-refresh.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'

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

// Owner item 6 (2026-12-09): a head whose published verdict predates the base
// gate change is *recomputed* under the default branch's current gate instead of
// being reddened. A red at an unchanged head is permanent — every check run at the
// head sha counts, so the publisher's later green cannot retire it (#1763) — so
// the sweep publishes the conclusion it computes. When the run cannot be
// recomputed it keeps today's fail-closed refusal, and `stale-policy` is untouched.
const WORKFLOW = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
const POLICY = policyIdentity({ required: REQUIRED_JOBS, gateSha: 'e'.repeat(40) })
const BASE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)

function jobsAll(): Array<Record<string, unknown>> {
  return REQUIRED_JOBS.map((name, index) => ({
    id: 1000 + index,
    name,
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-12-09T06:10:00Z',
  }))
}

function runOf(): Record<string, unknown> {
  return {
    id: 42,
    head_sha: HEAD,
    event: 'pull_request',
    status: 'completed',
    created_at: '2026-12-09T06:00:00Z',
    run_started_at: '2026-12-09T06:00:00Z',
    html_url: 'https://github.com/HugoXK/fledge/actions/runs/42',
    pull_requests: [{ base: { sha: BASE } }],
  }
}

test('a stale head is recomputed under the current gate rather than reddened', () => {
  const out = recomputeVerdict({ run: runOf(), jobs: jobsAll(), baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY })
  assert.equal(out.refusal, null)
  assert.equal(out.payload?.conclusion, 'success', 'the recompute publishes the conclusion it computed, not a red')
  const summary = String(out.payload?.output.summary ?? '')
  assert.match(summary, new RegExp(`Judged base ${BASE}`), 'the verdict names the base it judged')
  assert.ok(summary.includes(POLICY.text), 'the recomputed verdict names the current policy')
})

test('a run whose required jobs are unsettled keeps the refusal instead of inventing a verdict', () => {
  const jobs = jobsAll().map((job) => (job.name === 'test' ? { ...job, status: 'in_progress', conclusion: '' } : job))
  const out = recomputeVerdict({ run: runOf(), jobs, baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY })
  assert.equal(out.payload, null, 'no payload is built for an unsettled run')
  assert.match(out.refusal ?? '', /unsettled required job\(s\): test/)
})

test('stale-policy still publishes its red: the #1116 guard is not weakened', () => {
  const oldPolicyVerdict = {
    name: 'ci-ok',
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-12-09T07:00:00Z',
    output: { summary: `policy: required=${'0'.repeat(12)} gate=${'d'.repeat(40)}` },
  }
  const decision = refreshDecision({ headSha: HEAD, policy: POLICY, checks: [oldPolicyVerdict], ciCompleted: true, publisherPending: false })
  assert.equal(decision.reason, 'stale-policy')
  assert.equal(decision.publish, true)
})
