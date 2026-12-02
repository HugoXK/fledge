import test from 'node:test'
import assert from 'node:assert/strict'
import { repairPlan } from '../scripts/lib/gate-repair.mjs'
import type { GateCheckRun, GateJob, GateWorkflowRun } from '../scripts/lib/gate-repair.mjs'

// #1489 AC4: the shape that decided `#1485` is a planning question before it is a
// timing question, and it is answered with no network here. One SHA carries both
// the attempt-1 `pr-lint` failure and the attempt-2 success that replaced it
// inside the same check suite; the planner must read the standing check of the
// suite (the newer one), not the stale red.
//
// The other two cases are the invariants the re-read must not soften: a red that
// still stands is `blocked`, and a newer attempt that is still executing is
// `wait` — never a re-run and never a refusal.

const SHA = '0123456789abcdef0123456789abcdef01234567'
const VERDICT_AT = '2026-12-02T16:22:30Z'

const GATE_GREEN: GateCheckRun = {
  id: 100,
  name: 'review-gate',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-12-02T16:22:31Z',
  completed_at: '2026-12-02T16:22:45Z',
  check_suite: { id: 10 },
}
const LINT_RED: GateCheckRun = {
  id: 101,
  name: 'pr-lint',
  status: 'completed',
  conclusion: 'failure',
  started_at: '2026-12-02T15:58:08Z',
  completed_at: '2026-12-02T15:58:24Z',
  check_suite: { id: 11 },
}
const LINT_GREEN: GateCheckRun = {
  id: 102,
  name: 'pr-lint',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-12-02T16:23:59Z',
  completed_at: '2026-12-02T16:24:18Z',
  check_suite: { id: 11 },
}
const LINT_RUN: GateWorkflowRun = {
  id: 46921057719,
  name: 'pr-lint',
  path: '.github/workflows/pr-lint.yml',
  run_attempt: 2,
  created_at: '2026-12-02T15:58:08Z',
  check_suite_id: 11,
  conclusion: null,
}

function plan({ checkRuns, runs, jobs }: { checkRuns: GateCheckRun[]; runs: GateWorkflowRun[]; jobs?: Record<string, GateJob[]> }) {
  return repairPlan({
    expected: 'success',
    checkRuns,
    runs,
    jobsFor: (id: number | string) => jobs?.[id] ?? [],
    currentRunId: '900',
    verdictAt: VERDICT_AT,
  })
}

test('#1489: a pr-lint green that replaced the red in its own suite is not blocked', () => {
  const result = plan({
    checkRuns: [GATE_GREEN, LINT_RED, LINT_GREEN],
    runs: [{ ...LINT_RUN, status: 'completed', conclusion: 'success' }],
    jobs: { 46921057719: [{ name: 'pr-lint', conclusion: 'success' }] },
  })
  assert.notEqual(result.action, 'blocked', `the newer attempt stands in its suite: ${JSON.stringify(result)}`)
  assert.equal(result.action, 'none', `nothing is left to repaint: ${JSON.stringify(result)}`)
})

// A red that completed *after* the verdict: nothing can order it as superseded,
// which is the refusal the bounded re-read must not soften.
const LINT_LATE_RED: GateCheckRun = { ...LINT_RED, id: 103, started_at: '2026-12-02T16:24:00Z', completed_at: '2026-12-02T16:24:16Z' }

test('#1489: a red that still stands at the SHA is blocked', () => {
  const result = plan({
    checkRuns: [GATE_GREEN, LINT_LATE_RED],
    runs: [{ ...LINT_RUN, run_attempt: 3, status: 'completed', conclusion: 'failure' }],
    jobs: { 46921057719: [{ name: 'pr-lint', conclusion: 'failure' }] },
  })
  assert.equal(result.action, 'blocked', `an unreplaced red is a real refusal: ${JSON.stringify(result)}`)
})

test('#1489: a newer pr-lint run still executing at the SHA is wait', () => {
  const result = plan({
    checkRuns: [GATE_GREEN, LINT_RED],
    runs: [
      { ...LINT_RUN, status: 'in_progress', conclusion: null },
      {
        id: 46929999999,
        name: 'pr-lint',
        path: '.github/workflows/pr-lint.yml',
        status: 'in_progress',
        conclusion: null,
        run_attempt: 1,
        created_at: '2026-12-02T16:24:05Z',
        check_suite_id: 12,
      },
    ],
    jobs: { 46921057719: [], 46929999999: [] },
  })
  assert.equal(result.action, 'wait', `a live run decides again: ${JSON.stringify(result)}`)
})

// The head SHA is not read by the planner; keeping the constant named documents
// which tip the fixture describes without inventing a second one.
assert.equal(SHA.length, 40)
