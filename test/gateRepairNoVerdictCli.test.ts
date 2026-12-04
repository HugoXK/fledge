import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

// #1435: `verdictRequired` is a planner input forwarded by the CLI
// (`scripts/gate-repair.mjs:160`). A T0/T1 tip needs no PASS, so an above-cap red
// there has no verdict to be ordered against — the plan has to say *that*, not ask
// for a timestamp nobody can supply. The planner's half is pinned by
// `test/reviewGate.test.ts`; the forwarding line had no test, which is what this
// case covers: remove the forwarded term and the same tree answers "no verdict
// timestamp was supplied".
//
// The command is the only surface that shows the forwarding, so the case runs the
// real script against a fake API like `test/gateRepairRereadCli.test.ts` does.

const execFileAsync = promisify(execFile)
const repairScript = fileURLToPath(new URL('../scripts/gate-repair.mjs', import.meta.url))

const SHA = '0123456789abcdef0123456789abcdef01234567'
const POLICY = JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot' })

// A `review-gate` red whose run sits above the attempt cap: no re-run is legal, so
// the plan can only report, and the reason it reports is decided by the forwarded
// input.
const GATE_RED = {
  id: 400,
  name: 'review-gate',
  status: 'completed',
  conclusion: 'failure',
  started_at: '2026-12-04T05:00:00Z',
  completed_at: '2026-12-04T05:00:40Z',
  check_suite: { id: 10 },
}
const GATE_RUN = {
  id: 5550001,
  name: 'Review gate',
  path: '.github/workflows/review-gate.yml',
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 3,
  created_at: '2026-12-04T04:59:00Z',
  check_suite_id: 10,
}
const JOBS: Record<number, unknown[]> = {
  [GATE_RUN.id]: [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }],
}

interface Outcome {
  code: number
  stdout: string
  stderr: string
  summary: string
  posts: string[]
}

async function runRepair(): Promise<Outcome> {
  const posts: string[] = []
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (path === '/graphql') {
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } })
      return
    }
    if (request.method !== 'GET') {
      posts.push(path)
      json(response, 204, null)
      return
    }
    if (path === '/repos/o/r/pulls/7') {
      json(response, 200, {
        number: 7,
        title: 'fix(gate-repair): declare verdictRequired and cover its CLI forwarding',
        body: '',
        head: { sha: SHA, ref: 'dev5/1435-gate-repair-no-verdict', repo: { full_name: 'o/r' } },
        base: { sha: 'base-sha', ref: 'main', repo: { full_name: 'o/r' } },
        user: { login: 'HugoXK' },
        labels: [],
        changed_files: 1,
        commits: 1,
      })
      return
    }
    if (path === '/repos/o/r/pulls/7/files') {
      json(response, 200, [{ filename: 'scripts/lib/gate-repair.d.mts', status: 'modified', additions: 1, deletions: 0 }])
      return
    }
    if (path === '/repos/o/r/pulls/7/commits') {
      json(response, 200, [{ sha: SHA, author: { login: 'HugoXK' }, commit: { author: { name: 'Fledge Platform Dev-5', email: 'dev5@fledge.invalid' } } }])
      return
    }
    if (path === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(POLICY, 'utf8').toString('base64') })
      return
    }
    if (path === `/repos/o/r/commits/${SHA}`) {
      json(response, 200, { sha: SHA, commit: { committer: { date: '2026-12-04T05:01:00Z' } } })
      return
    }
    if (path === `/repos/o/r/commits/${SHA}/check-runs`) {
      const name = url.searchParams.get('check_name') ?? ''
      json(response, 200, { check_runs: GATE_RED.name === name ? [GATE_RED] : [] })
      return
    }
    if (path === '/repos/o/r/actions/runs') {
      json(response, 200, { workflow_runs: [GATE_RUN] })
      return
    }
    const jobsFor = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(path)
    if (jobsFor !== null) {
      json(response, 200, { jobs: JOBS[Number(jobsFor[1])] ?? [] })
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-repair-no-verdict-'))
  const eventPath = join(dir, 'event.json')
  const summaryPath = join(dir, 'summary.md')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, base: { ref: 'main' } } }))
  writeFileSync(summaryPath, '')
  try {
    let code = -1
    let stdout = ''
    let stderr = ''
    try {
      const result = await execFileAsync(process.execPath, [repairScript, '--pr', '7', '--tier', 'T1'], {
        env: {
          ...process.env,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_API_URL: server.url,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_RUN_ID: '900',
          GITHUB_STEP_SUMMARY: summaryPath,
          // A blocked answer is re-read once; the test does not spend the 20 s bound.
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
    return { code, stdout, stderr, summary: readFileSync(summaryPath, 'utf8'), posts }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

test('#1435: a T1 tip with an above-cap review-gate red says the tier needs no verdict', async () => {
  const outcome = await runRepair()
  const log = `stdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`
  // #1489 Rev 2: a blocked PASS exits 0 with one warning, because the blocking red
  // already stands on its own context and the repair job must not add a red of its
  // own. The refusal is still visible: the reason names the tier, not a caller.
  assert.equal(outcome.code, 0, `a blocked PASS must not paint a red of its own\n${log}`)
  assert.match(outcome.stdout, /this tier needs no verdict/, `the forwarded input decides the reason\n${log}`)
  assert.doesNotMatch(outcome.stdout, /no verdict timestamp was supplied/, `the timestamp is not the missing thing\n${log}`)
  const warnings = outcome.stdout.split('\n').filter((line) => line.startsWith('::warning::'))
  assert.equal(warnings.length, 1, `exactly one annotation line\n${log}`)
  assert.equal(outcome.summary, 'gate-repair: blocked — see the job log\n', 'the summary says blocked, not ok')
  assert.deepEqual(outcome.posts.filter((post) => post.endsWith('/rerun')), [], 'an above-cap red is never re-run')
})
