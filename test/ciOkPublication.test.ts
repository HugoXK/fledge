import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'
import { publicationPlan, withSupersedes } from '../scripts/lib/ci-ok-run.mjs'

// #1828: the publisher re-judged and published again without reading the head's
// published `ci-ok` runs, so one head could carry contradictory conclusions with
// no record of which supersedes which. These tests pin the pure plan and the
// request log: one publication per (head, conclusion), a new run only — never a
// PATCH and never a `check-runs/{id}` path.

const HEAD = 'a'.repeat(40)
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RUN_ID = 5150

function published(id: number, conclusion: string, completedAt: string) {
  return { id, name: 'ci-ok', status: 'completed', conclusion, completed_at: completedAt }
}

const SUCCESS_JOBS = REQUIRED_JOBS.map((name) => ({
  id: 1,
  name: name === 'test' ? 'test (24)' : name,
  status: 'completed',
  conclusion: 'success',
  completed_at: '2026-12-12T01:00:00Z',
}))

const PAYLOAD = {
  name: 'ci-ok',
  head_sha: HEAD,
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-12-12T00:59:00Z',
  output: { title: 'every required job passed', summary: 'base summary' },
}

test('#1828: an unchanged conclusion publishes nothing, and the reason says why', () => {
  assert.deepEqual(publicationPlan({ existing: [published(11, 'success', '2026-12-12T01:00:00Z')], conclusion: 'success' }), {
    publish: false,
    reason: 'conclusion-unchanged',
    supersedes: null,
  })
})

test('#1828: a different conclusion is a new run naming the newest published run it supersedes', () => {
  const existing = [published(9, 'failure', '2026-12-12T00:50:00Z'), published(10, 'success', '2026-12-12T01:00:00Z')]
  assert.deepEqual(publicationPlan({ existing, conclusion: 'failure' }), { publish: true, reason: 'conclusion-changed', supersedes: 10 })
  assert.deepEqual(publicationPlan({ existing: [], conclusion: 'failure' }), { publish: true, reason: 'first-publication', supersedes: null })
  assert.deepEqual(publicationPlan({ existing: null, conclusion: 'success' }), { publish: true, reason: 'existing-unreadable', supersedes: null })
})

test('#1828: the output names the superseded run, and the payload is copied', () => {
  const linked = withSupersedes(PAYLOAD, 10)
  assert.match(linked.output.summary, /supersedes: 10/)
  assert.doesNotMatch(PAYLOAD.output.summary, /supersedes:/)
})

async function runPublisher(existing: Array<ReturnType<typeof published>> | null) {
  const requests: Array<{ method: string; path: string; body: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => {
      const path = request.url ?? ''
      requests.push({ method: request.method ?? '', path, body })
      response.setHeader('content-type', 'application/json')
      if (request.method === 'GET' && path === `/repos/o/r/actions/runs/${String(RUN_ID)}`) {
        response.end(JSON.stringify({ id: RUN_ID, head_sha: HEAD, event: 'push', conclusion: 'success', html_url: `https://example.test/runs/${String(RUN_ID)}`, pull_requests: [], run_started_at: '2026-12-12T00:59:00Z' }))
      } else if (request.method === 'GET' && path.startsWith(`/repos/o/r/actions/runs/${String(RUN_ID)}/jobs`)) {
        response.end(JSON.stringify({ jobs: SUCCESS_JOBS }))
      } else if (request.method === 'GET' && path.startsWith(`/repos/o/r/commits/${HEAD}/check-runs`)) {
        response.end(JSON.stringify(existing === null ? {} : { total_count: existing.length, check_runs: existing }))
      } else if (request.method === 'POST' && path === '/repos/o/r/check-runs') {
        response.statusCode = 201
        response.end(JSON.stringify({ id: 1 }))
      } else {
        response.statusCode = 404
        response.end(JSON.stringify({ message: 'unexpected route' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/ci-ok-run.mjs', import.meta.url)), '--repo', ROOT], {
    env: { ...process.env, GITHUB_TOKEN: 'fixture-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: `http://127.0.0.1:${String(port)}`, CI_OK_RUN_ID: String(RUN_ID) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
  server.close()
  return { code, stdout, stderr, requests }
}

test('#1828: the publisher writes nothing when the conclusion is already published', async () => {
  const { code, stdout, stderr, requests } = await runPublisher([published(9001, 'success', '2026-12-12T02:00:00Z')])
  assert.equal(code, 0, stderr)
  assert.match(stdout, /reason=conclusion-unchanged/)
  assert.deepEqual(requests.filter((request) => request.method === 'POST'), [], 'no second conclusion is written')
  assert.equal(requests.some((request) => request.method === 'PATCH'), false)
})

test('#1828: a changed conclusion is one new POST that names the run it supersedes', async () => {
  const { code, stdout, stderr, requests } = await runPublisher([published(9002, 'failure', '2026-12-12T02:00:00Z')])
  assert.equal(code, 0, stderr)
  const posts = requests.filter((request) => request.method === 'POST')
  assert.equal(posts.length, 1, 'exactly one new run is published')
  assert.equal(posts[0]?.path, '/repos/o/r/check-runs')
  assert.match(String(posts[0]?.body ?? ''), /supersedes: 9002/)
  assert.match(stdout, /supersedes=9002/)
  assert.equal(requests.some((request) => request.method === 'PATCH'), false, 'nothing is rewritten')
  assert.equal(requests.some((request) => /\/check-runs\/\d+/.test(request.path)), false, 'no per-run endpoint is touched')
})

test('#1828: a 2xx without a check_runs array is unreadable, not a first publication', async () => {
  const { code, stdout, stderr, requests } = await runPublisher(null)
  assert.equal(code, 0, stderr)
  assert.match(stdout, /reason=existing-unreadable/, 'the contract-violating 200 is booked as unreadable')
  assert.doesNotMatch(JSON.stringify(requests), /supersedes:/, 'an unreadable list cannot name a predecessor')
  assert.equal(requests.some((request) => request.method === 'PATCH' || /\/check-runs\/\d+/.test(request.path)), false)
})
