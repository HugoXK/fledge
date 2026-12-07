import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { json, startFakeServer } from './helpers.js'

import { planRequiredCheckRepair } from '../scripts/lib/required-check-repair.mjs'
import type {
  RepairCheckRun,
  RepairCheckSuite,
  RepairRequirement,
  RepairWorkflowRun,
} from '../scripts/lib/required-check-repair.mjs'

// The shape measured at `#1705` on 2026-12-07: `pr-lint` was green at head
// `d734dd15` (suite 129488709531, 18:55:17Z), then the Actions outage made a
// second `pr-lint` run at the same head end `startup_failure` (run 47900201421,
// suite 129501322557, 19:21:44Z). The merge API then answered `Required status
// check "pr-lint" is expected.` until a fresh run reported again at 19:48:03Z.
const HEAD = 'd734dd15b6f6576dd4d8394b4f771f313dea1684'
const APPS = { actions: 15368 } as const

const REQUIRED: RepairRequirement[] = [
  { context: 'ci-ok', appId: APPS.actions },
  { context: 'review-gate', appId: APPS.actions },
  { context: 'pr-lint', appId: APPS.actions },
]

function run(overrides: Partial<RepairCheckRun> & { name: string }): RepairCheckRun {
  return {
    status: 'completed',
    conclusion: 'success',
    suiteId: 129488709531,
    startedAt: '2026-12-07T18:55:20Z',
    ...overrides,
  }
}

function suite(overrides: Partial<RepairCheckSuite> & { id: number }): RepairCheckSuite {
  return {
    appId: APPS.actions,
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-07T18:55:17Z',
    ...overrides,
  }
}

function workflowRun(overrides: Partial<RepairWorkflowRun> & { id: number; suiteId: number }): RepairWorkflowRun {
  return {
    name: 'pr-lint',
    path: '.github/workflows/pr-lint.yml',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-07T18:55:17Z',
    ...overrides,
  }
}

// A head whose three required contexts are all green, no suite superseded any of
// them: the merge API is expected to answer normally.
function healthy() {
  return {
    head: HEAD,
    required: REQUIRED,
    checkRuns: [
      run({ name: 'ci-ok', suiteId: 129488709984 }),
      run({ name: 'review-gate', suiteId: 129488709724 }),
      run({ name: 'pr-lint', suiteId: 129488709531 }),
    ],
    suites: [
      suite({ id: 129488709984 }),
      suite({ id: 129488709724 }),
      suite({ id: 129488709531 }),
    ],
    runs: [
      workflowRun({ id: 47896294548, suiteId: 129488709984, name: 'CI', path: '.github/workflows/ci.yml' }),
      workflowRun({ id: 47896294718, suiteId: 129488709724, name: 'Review gate', path: '.github/workflows/review-gate.yml' }),
      workflowRun({ id: 47896294550, suiteId: 129488709531 }),
    ],
  }
}

test('a green context superseded by a later startup_failure suite is planned for rerun', () => {
  const plan = planRequiredCheckRepair({
    ...healthy(),
    suites: [
      ...healthy().suites,
      suite({ id: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
    ],
    runs: [
      ...healthy().runs,
      workflowRun({
        id: 47900201421,
        suiteId: 129501322557,
        conclusion: 'startup_failure',
        createdAt: '2026-12-07T19:21:44Z',
      }),
    ],
  })

  assert.deepEqual(plan.repairs, [{ context: 'pr-lint', runId: 47900201421, suiteId: 129501322557 }])
  const prLint = plan.decisions.find((entry) => entry.context === 'pr-lint')
  assert.equal(prLint?.state, 'superseded')
  assert.equal(plan.blocked.length, 0)
})

test('a healthy head plans no repair and blocks on nothing', () => {
  const plan = planRequiredCheckRepair(healthy())
  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [])
  assert.deepEqual(plan.decisions.map((entry) => entry.state), ['ok', 'ok', 'ok'])
})

test('a context with no run at the head still blocks, whatever suites exist', () => {
  const plan = planRequiredCheckRepair({
    ...healthy(),
    checkRuns: healthy().checkRuns.filter((entry) => entry.name !== 'review-gate'),
    suites: [
      ...healthy().suites,
      // A startup_failure from another workflow must not be read as evidence
      // about `review-gate`, and must not be rerun on its behalf.
      suite({ id: 1, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
    ],
    runs: [
      ...healthy().runs,
      workflowRun({
        id: 2,
        suiteId: 1,
        name: 'Approval line',
        path: '.github/workflows/approval-line.yml',
        conclusion: 'startup_failure',
        createdAt: '2026-12-07T19:21:44Z',
      }),
    ],
  })

  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [{ context: 'review-gate', state: 'absent' }])
})

test('a newer green run at the head makes the head healthy again', () => {
  const plan = planRequiredCheckRepair({
    head: HEAD,
    required: REQUIRED,
    checkRuns: [
      run({ name: 'ci-ok', suiteId: 129488709984 }),
      run({ name: 'review-gate', suiteId: 129488709724 }),
      run({ name: 'pr-lint', suiteId: 129512636381, startedAt: '2026-12-07T19:48:06Z' }),
    ],
    suites: [
      suite({ id: 129488709984 }),
      suite({ id: 129488709724 }),
      suite({ id: 129488709531 }),
      suite({ id: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
      suite({ id: 129512636381, createdAt: '2026-12-07T19:48:03Z' }),
    ],
    runs: [
      workflowRun({ id: 47896294548, suiteId: 129488709984, name: 'CI', path: '.github/workflows/ci.yml' }),
      workflowRun({ id: 47896294718, suiteId: 129488709724, name: 'Review gate', path: '.github/workflows/review-gate.yml' }),
      workflowRun({ id: 47896294550, suiteId: 129488709531 }),
      workflowRun({ id: 47900201421, suiteId: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
      workflowRun({ id: 47903558543, suiteId: 129512636381, createdAt: '2026-12-07T19:48:03Z' }),
    ],
  })

  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [])
  assert.deepEqual(plan.decisions.map((entry) => entry.state), ['ok', 'ok', 'ok'])
})

test('a red context is reported red, never repaired into green', () => {
  const plan = planRequiredCheckRepair({
    ...healthy(),
    checkRuns: [
      run({ name: 'ci-ok', suiteId: 129488709984 }),
      run({ name: 'review-gate', suiteId: 129488709724 }),
      run({ name: 'pr-lint', suiteId: 129512636381, startedAt: '2026-12-07T19:48:06Z', conclusion: 'failure' }),
    ],
  })

  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [{ context: 'pr-lint', state: 'failure' }])
})

test('a repair already running at the head is not planned a second time', () => {
  const plan = planRequiredCheckRepair({
    ...healthy(),
    suites: [
      ...healthy().suites,
      suite({ id: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
    ],
    runs: [
      ...healthy().runs,
      workflowRun({ id: 47900201421, suiteId: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
      // A rerun of the same workflow is already queued at this head.
      workflowRun({
        id: 47910000000,
        suiteId: 129522000000,
        status: 'in_progress',
        conclusion: null,
        createdAt: '2026-12-07T19:52:00Z',
      }),
    ],
  })

  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [])
  assert.deepEqual(plan.waiting, [{ context: 'pr-lint', state: 'repair-in-flight' }])
  assert.equal(plan.decisions.find((entry) => entry.context === 'pr-lint')?.state, 'repair-in-flight')
})

test('a startup_failure suite whose owning run is unreadable is not read as a supersession', () => {
  const plan = planRequiredCheckRepair({
    head: HEAD,
    required: [{ context: 'pr-lint', appId: APPS.actions }],
    checkRuns: [run({ name: 'pr-lint', suiteId: 129488709531 })],
    suites: [
      suite({ id: 129488709531 }),
      suite({ id: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' }),
    ],
    // The suite exists; the run that owns it was deleted or is unreadable, so
    // the workflow it belongs to cannot be attributed to `pr-lint`.
    runs: [workflowRun({ id: 47896294550, suiteId: 129488709531 })],
  })

  assert.deepEqual(plan.repairs, [])
  assert.deepEqual(plan.blocked, [])
  assert.deepEqual(plan.decisions[0], { context: 'pr-lint', state: 'ok' })
})


// The entry, not only the planner: `ciOkRefreshEntry` exists because a lib-level
// suite cannot see that the entrypoint never called the lib (#1416 wiring risk).
const entry = fileURLToPath(new URL('../scripts/required-check-repair.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

interface Call {
  method: string
  path: string
}

interface CliFixture {
  checkRuns: RepairCheckRun[]
  suites: RepairCheckSuite[]
  runs: RepairWorkflowRun[]
}

async function runRepair(current: CliFixture, args: string[], calls: Call[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    calls.push({ method: String(request.method ?? ''), path })
    if (path === '/repos/owner/repo/pulls/1705') {
      json(response, 200, { number: 1705, head: { sha: HEAD }, base: { ref: 'main' } })
      return
    }
    if (path === '/repos/owner/repo/branches/main/protection') {
      json(response, 200, {
        required_status_checks: {
          strict: false,
          contexts: REQUIRED.map((entry) => entry.context),
          checks: REQUIRED.map((entry) => ({ context: entry.context, app_id: entry.appId })),
        },
      })
      return
    }
    if (path === `/repos/owner/repo/commits/${HEAD}/check-runs`) {
      json(response, 200, {
        total_count: current.checkRuns.length,
        check_runs: current.checkRuns.map((entry) => ({
          id: entry.id ?? 1,
          name: entry.name,
          status: entry.status,
          conclusion: entry.conclusion === '' ? null : entry.conclusion,
          check_suite: { id: entry.suiteId },
          started_at: entry.startedAt,
        })),
      })
      return
    }
    if (path === `/repos/owner/repo/commits/${HEAD}/check-suites`) {
      json(response, 200, {
        total_count: current.suites.length,
        check_suites: current.suites.map((entry) => ({
          id: entry.id,
          app: { id: entry.appId },
          status: entry.status,
          conclusion: entry.conclusion === '' ? null : entry.conclusion,
          created_at: entry.createdAt,
        })),
      })
      return
    }
    if (path === '/repos/owner/repo/actions/runs') {
      json(response, 200, {
        total_count: current.runs.length,
        workflow_runs: current.runs.map((entry) => ({
          id: entry.id,
          name: entry.name,
          path: entry.path,
          event: entry.event,
          status: entry.status,
          conclusion: entry.conclusion,
          created_at: entry.createdAt,
          check_suite_id: entry.suiteId,
        })),
      })
      return
    }
    if (path === '/repos/owner/repo/actions/runs/47900201421/rerun' && request.method === 'POST') {
      response.writeHead(201).end()
      return
    }
    json(response, 404, { message: `unexpected ${String(request.method)} ${path}` })
  })
  try {
    const full = [...args, '--repo', 'owner/repo', '--api-base', server.url]
    try {
      const result = await execFileAsync(process.execPath, [entry, ...full], { env: { ...process.env, GITHUB_TOKEN: 'test-token' }, encoding: 'utf8' })
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
    }
  } finally {
    await server.close()
  }
}

function supersededHead(): CliFixture {
  const base = healthy()
  return {
    checkRuns: base.checkRuns,
    suites: [...base.suites, suite({ id: 129501322557, conclusion: 'startup_failure', createdAt: '2026-12-07T19:21:44Z' })],
    runs: [
      ...base.runs,
      workflowRun({
        id: 47900201421,
        suiteId: 129501322557,
        conclusion: 'startup_failure',
        createdAt: '2026-12-07T19:21:44Z',
      }),
    ],
  }
}

test('the entry plans the rerun for the run that superseded a green context', async () => {
  const calls: Call[] = []
  const result = await runRepair(supersededHead(), ['--pr', '1705'], calls)
  assert.equal(result.code, 10)
  assert.match(result.stdout, /required-check-repair: RERUN pr=1705 head=/)
  assert.match(result.stdout, /pr-lint:superseded/)
  assert.match(result.stdout, /would-rerun=pr-lint:47900201421/)
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0)
})

test('--apply posts the rerun and names it applied', async () => {
  const calls: Call[] = []
  const result = await runRepair(supersededHead(), ['--pr', '1705', '--apply'], calls)
  assert.equal(result.code, 10)
  assert.match(result.stdout, /applied=pr-lint:47900201421/)
  assert.deepEqual(
    calls.filter((call) => call.method === 'POST').map((call) => call.path),
    ['/repos/owner/repo/actions/runs/47900201421/rerun'],
  )
})

// The state right after `--apply`: the rerun that restores the context is
// already queued, nothing is left to plan, and the suite the merge box reads is
// still the one that never started. Reporting `CLEAN` here would green-light a
// merge on a context that has not reported.
function inFlightHead(): CliFixture {
  const base = supersededHead()
  return {
    checkRuns: base.checkRuns,
    suites: base.suites,
    runs: [
      ...base.runs,
      workflowRun({
        id: 47910000000,
        suiteId: 129522000000,
        status: 'in_progress',
        conclusion: null,
        createdAt: '2026-12-07T19:52:00Z',
      }),
    ],
  }
}

test('a rerun already queued at the head reports IN-FLIGHT, not CLEAN', async () => {
  const calls: Call[] = []
  const result = await runRepair(inFlightHead(), ['--pr', '1705', '--apply'], calls)
  assert.equal(result.code, 13)
  assert.match(result.stdout, /required-check-repair: IN-FLIGHT pr=1705 head=/)
  assert.match(result.stdout, /in-flight=pr-lint/)
  assert.doesNotMatch(result.stdout, /CLEAN/)
  assert.match(result.stderr, /already queued at this head/)
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0)
})

test('a healthy head reports CLEAN and writes nothing', async () => {
  const calls: Call[] = []
  const base = healthy()
  const result = await runRepair({ checkRuns: base.checkRuns, suites: base.suites, runs: base.runs }, ['--pr', '1705'], calls)
  assert.equal(result.code, 0)
  assert.match(result.stdout, /required-check-repair: CLEAN pr=1705/)
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0)
})

test('a missing required context still blocks even when a repair is available', async () => {
  const base = supersededHead()
  const result = await runRepair(
    { ...base, checkRuns: base.checkRuns.filter((entry) => entry.name !== 'review-gate') },
    ['--pr', '1705'],
  )
  assert.equal(result.code, 11)
  assert.match(result.stdout, /required-check-repair: BLOCKED/)
  assert.match(result.stdout, /blocked=review-gate:absent/)
})
