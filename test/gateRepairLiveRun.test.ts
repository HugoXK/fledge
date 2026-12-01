import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { GateWorkflowRun, RepairPlan, RepairableContext } from '../scripts/lib/gate-repair.mjs'

const repairLib = fileURLToPath(new URL('../scripts/lib/gate-repair.mjs', import.meta.url))

const GATE = { name: 'Review gate', path: '.github/workflows/review-gate.yml' }
const LINT = { name: 'pr-lint', path: '.github/workflows/pr-lint.yml' }
const LINT_SPEC: RepairableContext = { context: 'pr-lint', workflowName: 'pr-lint', workflowPath: '.github/workflows/pr-lint.yml' }

const run = (id: number, overrides: Partial<GateWorkflowRun> = {}): GateWorkflowRun => ({
  ...GATE,
  id,
  status: 'completed',
  run_attempt: 1,
  conclusion: 'success',
  created_at: new Date(Date.UTC(2026, 10, 9, 7, 0, id)).toISOString(),
  ...overrides,
})

// A red standing at the SHA, its suite named, and the run behind it above the
// attempt cap: the shape `repairPlan` answers `repaint` for.
const repaintInput = (verdictAt: string) => ({
  // The PASS path: the rejection path answers `none` while a red stands, which is
  // the wrong branch to prove the repaint fields on.
  expected: 'success' as const,
  checkRuns: [{
    name: 'review-gate',
    status: 'completed',
    conclusion: 'failure',
    completed_at: '2026-11-30T05:00:00Z',
    check_suite: { id: 11 },
  }],
  runs: [run(7, { status: 'completed', run_attempt: 3, conclusion: 'failure', check_suite_id: 11 })],
  jobsFor: () => [{ name: 'review-gate', conclusion: 'failure' }],
  currentRunId: '900',
  verdictAt,
})

test('#1427: a repaint plan carries its runId and attempt to the TypeScript caller', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan: RepairPlan = repairPlan(repaintInput('2026-11-30T06:00:00Z'))
  assert.equal(plan.action, 'repaint')
  // The narrowing has to be enough: no cast, and the runtime fields the CLI
  // already reads must be part of the declared type.
  assert.equal(plan.action === 'repaint' && plan.runId, 7)
  assert.equal(plan.action === 'repaint' && plan.attempt, 3)
})

// #1427: every status the API reports for a run that has not concluded is live,
// and each refuses a re-run with 409: `queued` and `in_progress` were the two the
// planner always knew, `pending` is a runner/concurrency wait, `waiting` an
// environment rule and `requested` an accepted run that has not started. Each one
// used to fall through to "no Review gate run at this SHA can be re-run" (exit 1).
// `ci-watchdog` and `ci-ok-run` already count `requested` as active, so leaving it
// out here would be this planner disagreeing with the module that dispatches it.
for (const status of ['queued', 'in_progress', 'pending', 'waiting', 'requested'] as const) {
  test(`#1427: a rejection waits on a ${status} gate run instead of calling the tip unrepaintable`, async () => {
    const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
    const plan = repairPlan({
      expected: 'failure',
      checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
      runs: [run(3, { status, conclusion: null })],
      jobsFor: () => [],
      currentRunId: '900',
    })
    assert.equal(plan.action, 'wait')
    assert.deepEqual(plan.ids, [])
    assert.match(plan.reason, new RegExp(`run 3 \\(attempt 1\\) is still ${status} at this SHA`))
  })
}

test('#1427: the same fixture without a live status still fails closed to blocked', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // Above the attempt cap, so no re-run is left; completed, so it is not live.
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [run(3, { status: 'completed', run_attempt: 3, conclusion: 'failure' })],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'blocked', 'a finished run must not be read as a wait')
})

test('#1427: one ownership implementation, and it takes the context it judges', async () => {
  const { isGateRun } = await import('../scripts/lib/gate-repair.mjs')
  // The spec parameter is what `liveGateRun` passes, so the required context is
  // not reachable only by index.
  assert.equal(isGateRun(run(1, LINT), LINT_SPEC), true, 'a pr-lint run answers to the pr-lint spec')
  assert.equal(isGateRun(run(1, LINT)), false, 'and not to the default, required context')
  assert.equal(isGateRun(run(1)), true)
})

test('#1427: liveGateRun keeps no hardcoded context index', () => {
  const source = readFileSync(repairLib, 'utf8')
  const start = source.indexOf('function liveGateRun(')
  assert.ok(start > 0, 'liveGateRun is where the reviewer expects it')
  const end = source.indexOf('\n}', start)
  const body = source.slice(start, end)
  assert.doesNotMatch(body, /REPAIRABLE_CONTEXTS\[0\]/, 'the context comes from the spec, not from index 0')
  assert.match(body, /isGateRun\(/, 'the same predicate as the rest of the file decides ownership')
})
