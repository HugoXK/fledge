import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { json, startFakeServer } from './helpers.js'
import { policyIdentity } from '../scripts/lib/ci-ok-refresh.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const script = fileURLToPath(new URL('../scripts/ci-ok-recompute.mjs', import.meta.url))

// #1769: the dispatch entry recomputes one head's `ci-ok` verdict. Its whole job
// is to establish three facts before anything is published — an open pull request
// tip, this repository's head and not a fork's, and a completed `CI` run for it —
// and then to ask `refreshDecision` with the request flag. These cases drive the
// real script against a fake API; the publication itself is `ci-ok-run.mjs`, whose
// own suite covers the check run it creates.

const HEAD = 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12'
const BASE = 'cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34'

// The policy identity the script will compute: the default branch's blob of the
// gate. The suite asks git the same question, so the two cannot drift.
function gateSha(): string {
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD:scripts/ci-ok.mjs'], { encoding: 'utf8' })
  const sha = (result.stdout ?? '').trim()
  assert.match(sha, /^[0-9a-f]{40}$/)
  return sha
}

function pullRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { number: 12, state: 'open', head: { sha: HEAD, repo: { full_name: 'o/r' } }, base: { sha: BASE, ref: 'main' }, ...over }
}

function ciRun(): Record<string, unknown> {
  return { id: 47955202929, path: '.github/workflows/ci.yml', head_sha: HEAD, status: 'completed', conclusion: 'success', run_started_at: '2026-12-08T16:00:00Z' }
}

function verdict(conclusion: string): Record<string, unknown> {
  return {
    name: 'ci-ok',
    status: 'completed',
    conclusion,
    completed_at: '2026-12-08T16:30:00Z',
    output: { title: 'a verdict', summary: policyIdentity({ required: REQUIRED_JOBS, gateSha: gateSha() }).text },
  }
}

interface Routes {
  pulls?: unknown
  runs?: unknown
  checks?: unknown
}

async function runScript(routes: Routes): Promise<{ code: number; stdout: string; stderr: string }> {
  const server = await startFakeServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (/^\/repos\/o\/r\/commits\/[0-9a-f]{40}\/pulls$/.test(url.pathname)) {
      json(response, 200, routes.pulls ?? [])
      return
    }
    if (url.pathname === '/repos/o/r/actions/runs') {
      json(response, 200, { total_count: Array.isArray(routes.runs) ? routes.runs.length : 0, workflow_runs: routes.runs ?? [] })
      return
    }
    if (/^\/repos\/o\/r\/commits\/[0-9a-f]{40}\/check-runs$/.test(url.pathname)) {
      json(response, 200, { total_count: Array.isArray(routes.checks) ? routes.checks.length : 0, check_runs: routes.checks ?? [] })
      return
    }
    json(response, 404, { message: `unexpected ${url.pathname}` })
  })
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, '--head', HEAD, '--repo', repoRoot, '--dry-run'], {
      env: { ...process.env, GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: server.url },
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  } finally {
    await server.close()
  }
}

test('#1769: a head that is not an open pull request tip is refused', async () => {
  const result = await runScript({ pulls: [] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /not an open pull request tip/)
})

test('#1769: a fork head is refused, because its run reads its own tree', async () => {
  const result = await runScript({ pulls: [pullRequest({ head: { sha: HEAD, repo: { full_name: 'someone/fork' } } })] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /the head is a fork \(someone\/fork\)/)
})

test('#1782: a pull request that names no base sha is refused, so no base-less verdict is published', async () => {
  const result = await runScript({ pulls: [pullRequest({ base: undefined })], runs: [ciRun()], checks: [verdict('failure')] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /names no base sha/)
  assert.doesNotMatch(result.stdout, /would publish/)
})

test('#1782: a base sha that is not a 40-hex sha is refused the same way', async () => {
  const result = await runScript({ pulls: [pullRequest({ base: { sha: 'main', ref: 'main' } })], runs: [ciRun()], checks: [verdict('failure')] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /names no base sha/)
  assert.doesNotMatch(result.stdout, /would publish/)
})

test('#1769: a head with no completed CI run is refused', async () => {
  const result = await runScript({ pulls: [pullRequest()], runs: [{ ...ciRun(), status: 'in_progress', conclusion: null }] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /no completed CI run/)
})

test('#1769: a cancelled attempt of the judged run does not count as the judgement', async () => {
  const result = await runScript({ pulls: [pullRequest()], runs: [{ ...ciRun(), conclusion: 'cancelled' }] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /no completed CI run/)
})

test('#1769: a dispatch asks for one recomputation of a red under the current policy', async () => {
  const result = await runScript({ pulls: [pullRequest()], runs: [ciRun()], checks: [verdict('failure')] })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /would publish a recompute-requested verdict/)
})

test('#1769: a green under the current policy is left alone, and the reason is logged', async () => {
  const result = await runScript({ pulls: [pullRequest()], runs: [ciRun()], checks: [verdict('success')] })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /noted current-policy/)
  assert.doesNotMatch(result.stdout, /would publish/)
})
