import test from 'node:test'
import assert from 'node:assert/strict'
import type { GateCheckRun, GateJob, GateWorkflowRun, RepairableContext } from '../scripts/lib/gate-repair.mjs'

const LINT: RepairableContext = { context: 'pr-lint', workflowName: 'pr-lint', workflowPath: '.github/workflows/pr-lint.yml' }

const run = (id: number, overrides: Partial<GateWorkflowRun> = {}): GateWorkflowRun => ({
  name: LINT.workflowName,
  path: LINT.workflowPath,
  id,
  status: 'completed',
  run_attempt: 1,
  conclusion: 'success',
  created_at: '2026-11-30T06:00:00Z',
  ...overrides,
})

const lintRed = (overrides: Partial<GateCheckRun> = {}): GateCheckRun => ({
  name: 'pr-lint',
  status: 'completed',
  conclusion: 'failure',
  started_at: '2026-11-30T06:14:00Z',
  completed_at: '2026-11-30T06:14:20Z',
  check_suite: { id: 21 },
  ...overrides,
})

// The second workflow run at the SHA. It opens a suite of its own, so the red in
// suite 21 still stands beside it: that is the state #1458 merged from.
const lintGreen = (overrides: Partial<GateCheckRun> = {}): GateCheckRun => ({
  name: 'pr-lint',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-11-30T06:28:30Z',
  completed_at: '2026-11-30T06:28:44Z',
  check_suite: { id: 22 },
  ...overrides,
})

const lintJobs = (): GateJob[] => [{ name: 'pr-lint', conclusion: 'failure' }]

// The #1458 shape: one `pr-lint` failure at attempt 3 completed before the newest
// verdict, one newer `pr-lint` success from a separate workflow run on the same
// SHA, verdict at 06:44:56Z.
const aboveCapLint = (input: { verdictAt?: string, runs?: GateWorkflowRun[], checkRuns?: GateCheckRun[] } = {}) => ({
  expected: 'success' as const,
  checkRuns: input.checkRuns ?? [lintRed(), lintGreen()],
  runs: input.runs ?? [run(46588872858, { run_attempt: 3, conclusion: 'failure', check_suite_id: 21 })],
  jobsFor: lintJobs,
  currentRunId: '900',
  verdictAt: input.verdictAt,
})

// #341 stopped the above-cap branch at "a new commit is needed" for every context
// but `review-gate`, because the verdict-timestamp comparison it added was scoped
// to REQUIRED_CONTEXT. `pr-lint` above the cap therefore refused a repaint that is
// both legal and effective: the same plan re-runs the same run at attempt 1.
test('an above-cap pr-lint red older than the verdict is repainted, not blocked', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(aboveCapLint({ verdictAt: '2026-11-30T06:44:56Z' }))
  assert.equal(plan.action, 'repaint')
  assert.equal(plan.action === 'repaint' && plan.runId, 46588872858)
  assert.equal(plan.action === 'repaint' && plan.attempt, 3)
  assert.match(plan.reason, /above attempt 2/)
  assert.match(plan.reason, /at or before the newest verdict/)
})

// The boundary has to terminate: once the repaint itself fails, its red is newer
// than the verdict and the same plan must not repaint it again.
test('an above-cap pr-lint red completed after the verdict is blocked on a new commit', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(aboveCapLint({ verdictAt: '2026-11-30T06:00:00Z' }))
  assert.equal(plan.action, 'blocked')
  assert.match(plan.reason, /failed after the newest verdict/)
})

// No verdict means no boundary to compare against: fail closed, never repaint on
// a belief, and keep the refusal sentence this path answered with before it could
// repaint at all (#1356 reads that sentence).
test('an above-cap pr-lint red with no verdict timestamp keeps the new-commit refusal', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(aboveCapLint())
  assert.equal(plan.action, 'blocked')
  assert.match(plan.reason, /a failure pr-lint still stands at this SHA/)
  assert.match(plan.reason, /a new commit is needed/)
})

// Suite grouping is the merge gate's own reading (#179) and stays untouched: a
// green row in an earlier suite does not retire the red, and a newer red inside
// one suite still stands over an older green in that same suite.
test('a newer pr-lint red inside one suite still stands over an older green row', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(aboveCapLint({
    verdictAt: '2026-11-30T06:44:56Z',
    checkRuns: [
      lintGreen({ completed_at: '2026-11-30T06:05:00Z', started_at: '2026-11-30T06:04:00Z', check_suite: { id: 21 } }),
      lintRed(),
    ],
  }))
  assert.equal(plan.action, 'repaint')
  assert.equal(plan.action === 'repaint' && plan.runId, 46588872858)
})

// Below the cap nothing changes: the run is re-runnable, so the plan re-runs it
// and never reaches the repaint boundary.
test('a below-cap pr-lint red is still re-run', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [lintRed()],
    runs: [run(101, { run_attempt: 2, conclusion: 'failure', check_suite_id: 21 })],
    jobsFor: lintJobs,
    currentRunId: '900',
    verdictAt: '2026-11-30T06:44:56Z',
  })
  assert.equal(plan.action, 'rerun')
  assert.deepEqual(plan.ids, [101])
})

// With no run behind the red there is nothing to repaint, and the refusal keeps
// naming the cap and the context it refuses.
test('an above-cap pr-lint red with no run behind it keeps the new-commit refusal', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(aboveCapLint({ verdictAt: '2026-11-30T06:44:56Z', runs: [] }))
  assert.equal(plan.action, 'blocked')
  assert.match(plan.reason, /a failure pr-lint still stands at this SHA/)
  assert.match(plan.reason, /no completed pr-lint run below attempt 3 can be re-run; a new commit is needed/)
})
