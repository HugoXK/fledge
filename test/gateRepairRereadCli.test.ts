import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

// #1489: the repair job decides from one snapshot of the head SHA, and that
// snapshot is taken while another workflow may still be moving. On `#1485` it
// read a standing red `pr-lint` (attempt 1, failure `15:58:24Z`), answered
// "cannot be repainted", and the re-run it was waiting on went green 39 s later —
// with nothing left to re-trigger it, so the tip kept a red repair context under
// three green required ones until someone re-ran the job by hand.
//
// Two things changed for Rev 2. The snapshot is read once more before a `blocked`
// answer is reported, so a world that moved answers for itself. And a `blocked`
// PASS no longer paints a red of its own: the blocking context keeps its own red,
// `check-verdict.sh` still refuses on that, and the repair job records the refusal
// as one `::warning::` line with a `blocked` summary and exit 0. A `blocked`
// rejection keeps exit 1 — there the red is the only place the refusal is visible.
//
// These cases run the real command at a fake GitHub that serves two snapshots:
// the one the job reads first, and the one the bounded re-read sees. The wait
// between the two reads is `GATE_REPAIR_REREAD_MS=0` here so the suite does not
// spend the production timeout; the bound itself is pinned by the clamp in the
// script (`<= 60000`) and by `test/gateRepairSnapshotPlan.test.ts`.

const execFileAsync = promisify(execFile)
const repairScript = fileURLToPath(new URL('../scripts/gate-repair.mjs', import.meta.url))

const SHA = '0123456789abcdef0123456789abcdef01234567'
const REVIEWER = 'HugoXK-bot'
const POLICY = JSON.stringify({ writers: ['HugoXK', REVIEWER], requiredPass: REVIEWER })
const PASS = `Verdict: PASS at ${SHA}\nWritten-by: ${REVIEWER}\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
const REJECTION = `Verdict: REQUEST_CHANGES at ${SHA}\nWritten-by: ${REVIEWER}\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
// The verdict the repair job has to serve, submitted before the lint settled.
const VERDICT_AT = '2026-12-02T16:22:30Z'

type Json = Record<string, unknown>

interface Snapshot {
  checkRuns: Json[]
  runs: Json[]
  jobs?: Record<string, Json[]>
}

interface Recorded {
  method: string
  path: string
}

interface Outcome {
  code: number
  stdout: string
  stderr: string
  summary: string
  posts: Recorded[]
  // How many rounds the job read the head with. One round means the first read
  // decided; two means the bounded re-read happened. The counter advances on the
  // first context of a round, so a tip that never re-reads answers 1 here.
  rounds: number
}

// The standing red `#1485` read: a completed `pr-lint` failure in suite 11.
const LINT_RED: Json = {
  id: 101,
  name: 'pr-lint',
  status: 'completed',
  conclusion: 'failure',
  started_at: '2026-12-02T15:58:08Z',
  completed_at: '2026-12-02T15:58:24Z',
  check_suite: { id: 11 },
}
const GATE_GREEN: Json = {
  id: 100,
  name: 'review-gate',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-12-02T16:22:31Z',
  completed_at: '2026-12-02T16:22:45Z',
  check_suite: { id: 10 },
}
// The same run, re-attempted: `pr-lint` attempt 2 of run 46921057719. It is
// `in_progress` in the first snapshot, so no completed run is behind the red and
// the plan answers `blocked`.
const LINT_RUN = {
  id: 46921057719,
  name: 'pr-lint',
  path: '.github/workflows/pr-lint.yml',
  run_attempt: 2,
  created_at: '2026-12-02T15:58:08Z',
  check_suite_id: 11,
}
const FIRST: Snapshot = {
  checkRuns: [GATE_GREEN, LINT_RED],
  runs: [{ ...LINT_RUN, status: 'in_progress', conclusion: null }],
  jobs: { 46921057719: [] },
}
// The world moved while the job was deciding: attempt 2 finished green inside the
// same suite, so the standing check of suite 11 is now a success.
const LATE_GREEN: Snapshot = {
  checkRuns: [GATE_GREEN, LINT_RED, {
    id: 102,
    name: 'pr-lint',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-02T16:23:59Z',
    completed_at: '2026-12-02T16:24:18Z',
    check_suite: { id: 11 },
  }],
  runs: [{ ...LINT_RUN, status: 'completed', conclusion: 'success' }],
  jobs: { 46921057719: [{ name: 'pr-lint', status: 'completed', conclusion: 'success' }] },
}
// A newer `pr-lint` run at the same SHA that is still executing. It has painted
// nothing yet, so the plan must wait rather than refuse to repaint.
const NEWER_RUNNING: Snapshot = {
  checkRuns: FIRST.checkRuns,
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
}
// No `Review gate` run at all: a rejection has nothing to re-run, so the plan is
// `blocked` on the rejection branch, which must keep exit 1.
const NO_GATE_RUN: Snapshot = { checkRuns: [GATE_GREEN, LINT_RED], runs: [], jobs: {} }

async function runRepair(first: Snapshot, second: Snapshot, verdict = PASS): Promise<Outcome> {
  const posts: Recorded[] = []
  let reads = 0
  const snapshotAt = (): Snapshot => (reads <= 1 ? first : second)
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (path === '/graphql') {
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } })
      return
    }
    if (request.method !== 'GET') {
      posts.push({ method: request.method ?? '', path })
      json(response, 204, null)
      return
    }
    if (path === '/repos/o/r/pulls/7') {
      json(response, 200, {
        number: 7,
        title: 'fix(ci): re-read the repair snapshot once',
        body: '',
        head: { sha: SHA, ref: 'dev1/1489-gate-repair-reread', repo: { full_name: 'o/r' } },
        base: { sha: 'base-sha', ref: 'main', repo: { full_name: 'o/r' } },
        user: { login: 'HugoXK' },
        labels: [],
        changed_files: 1,
        commits: 1,
      })
      return
    }
    if (path === '/repos/o/r/pulls/7/files') {
      // A T2 path, so the PASS served below is a full quorum. Since #1514 a
      // computed T3 refuses a tip whose policy cannot admit two reviewer
      // logins, which would decide this fixture before the re-read path these
      // tests exist for is reached; the tier is incidental here, the re-read is
      // not.
      json(response, 200, [{ filename: 'src/lib/attribution.ts', status: 'modified', additions: 1, deletions: 1 }])
      return
    }
    if (path === '/repos/o/r/pulls/7/commits') {
      json(response, 200, [{ sha: SHA, author: { login: 'HugoXK' }, commit: { author: { name: 'Fledge Platform Dev-1', email: 'dev1@fledge.invalid' } } }])
      return
    }
    if (path === '/repos/o/r/pulls/7/reviews') {
      json(response, 200, [{ id: 1, user: { login: REVIEWER }, body: verdict, submitted_at: VERDICT_AT, author_association: 'MEMBER' }])
      return
    }
    if (path === '/repos/o/r/issues/7/comments') {
      json(response, 200, [])
      return
    }
    if (path === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(POLICY, 'utf8').toString('base64') })
      return
    }
    if (path === '/repos/o/r/contents/package.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(JSON.stringify({ name: 'fledge', version: '0.6.0' }), 'utf8').toString('base64') })
      return
    }
    if (path === '/repos/o/r/git/matching-refs/tags/v') {
      json(response, 200, [])
      return
    }
    if (path === `/repos/o/r/commits/${SHA}`) {
      json(response, 200, { sha: SHA, commit: { committer: { date: VERDICT_AT } } })
      return
    }
    if (path === `/repos/o/r/commits/${SHA}/check-runs`) {
      // `review-gate` is read first, then `pr-lint`: the first read of each round
      // advances the snapshot, so a second round sees the moved world.
      const name = url.searchParams.get('check_name') ?? ''
      if (name === 'review-gate') reads += 1
      const snapshot = snapshotAt()
      json(response, 200, { check_runs: snapshot.checkRuns.filter((check) => check.name === name) })
      return
    }
    if (path === '/repos/o/r/actions/runs') {
      json(response, 200, { workflow_runs: snapshotAt().runs })
      return
    }
    const jobsFor = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(path)
    if (jobsFor !== null) {
      json(response, 200, { jobs: snapshotAt().jobs?.[Number(jobsFor[1])] ?? [] })
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-repair-reread-'))
  const eventPath = join(dir, 'event.json')
  const summaryPath = join(dir, 'summary.md')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, base: { ref: 'main' } } }))
  try {
    let code = -1
    let stdout = ''
    let stderr = ''
    try {
      const result = await execFileAsync(process.execPath, [repairScript, '--pr', '7'], {
        env: {
          ...process.env,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_API_URL: server.url,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_RUN_ID: '900',
          GITHUB_STEP_SUMMARY: summaryPath,
          // The production bound is 20 s; the test only needs the second read.
          GATE_REPAIR_REREAD_MS: '0',
        },
        encoding: 'utf8',
      })
      code = 0
      stdout = result.stdout
      stderr = result.stderr
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      code = failure.code ?? -1
      stdout = failure.stdout ?? ''
      stderr = failure.stderr ?? ''
    }
    const summary = readFileSync(summaryPath, 'utf8')
    return { code, stdout, stderr, summary, posts, rounds: reads }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

test('#1489: a pr-lint green that lands during the first read is not "cannot be repainted"', async () => {
  const outcome = await runRepair(FIRST, LATE_GREEN)
  assert.equal(outcome.code, 0, `the re-read sees the green and the job stays green\nstdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`)
  assert.equal(outcome.rounds, 2, 'the job read the head twice: the snapshot, then one bounded re-read')
  assert.match(outcome.stdout, /nothing to do/, 'the plan finds no standing red to repaint')
  assert.deepEqual(outcome.posts.filter((post) => post.path.endsWith('/rerun')), [], 'a settled world is never re-run')
})

test('#1489: a newer pr-lint run still executing at the same SHA answers STATE=wait', async () => {
  const outcome = await runRepair(FIRST, NEWER_RUNNING)
  assert.equal(outcome.code, 0, `a live run is waited on, not refused\nstdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`)
  assert.equal(outcome.rounds, 2, 'the wait is decided from the second read')
  assert.match(outcome.stdout, /STATE=wait/, 'the existing wait shape at scripts/gate-repair.mjs:220')
  assert.deepEqual(outcome.posts.filter((post) => post.path.endsWith('/rerun')), [], 'a live attempt is never re-run')
})

test('#1489 Rev 2: a blocked PASS exits 0 with one warning line and a "blocked" summary', async () => {
  const outcome = await runRepair(FIRST, FIRST)
  assert.equal(outcome.code, 0, `a blocked PASS must not paint a red of its own\nstdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`)
  assert.equal(outcome.rounds, 2, 'the refusal is answered from the second read, not the first')
  const warnings = outcome.stdout.split('\n').filter((line) => line.startsWith('::warning::'))
  assert.equal(warnings.length, 1, `exactly one annotation line: ${outcome.stdout}`)
  assert.match(warnings[0]!, new RegExp(`^::warning::gate-repair: ${SHA} cannot be repainted — `), 'the annotation names the SHA and the refusal')
  assert.match(outcome.stdout, /^gate-repair: .*cannot be repainted — /m, 'the log line keeps the full reason for diagnosis')
  // The one line an operator reads to see that the second read happened and that
  // it changed nothing — without it a `blocked` report cannot be told apart from a
  // tip that never re-read at all.
  assert.match(outcome.stdout, /^gate-repair: re-read the snapshot after 0ms — blocked became blocked \(/m, 'the re-read is visible in the log with its own reason')
  assert.equal(outcome.summary, 'gate-repair: blocked — see the job log\n', 'the summary says blocked, not ok, and points at the log')
  assert.deepEqual(outcome.posts, [], 'a refusal writes nothing')
})

test('#1489 Rev 2: a blocked rejection keeps exit 1 and no annotation', async () => {
  const outcome = await runRepair(NO_GATE_RUN, NO_GATE_RUN, REJECTION)
  assert.equal(outcome.code, 1, `the rejection red is the only place its refusal is visible\nstdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`)
  assert.equal(outcome.rounds, 2, 'the refusal is answered from the second read too')
  assert.match(outcome.stderr, /cannot be repainted/, 'the plain message and the failing exit are unchanged')
  assert.doesNotMatch(outcome.stdout, /::warning::/, 'a rejection stays a red, not a warning')
  assert.equal(outcome.summary, 'gate-repair: failed — see the job log\n', 'the summary of a failing job still says failed')
  assert.deepEqual(outcome.posts, [], 'a refusal writes nothing')
})
