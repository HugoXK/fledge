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

type CheckRun = ReturnType<typeof published>
type HeadStatus = { context: string; state: string; description?: string; target_url?: string; created_at: string }

// The head's published objects, kept across the publisher runs of one test so a
// later judgement reads back what an earlier one wrote — a check run POST is
// appended with the id the API would assign, and a status POST lands first in
// the status feed like the API serves it.
type Store = { checkRuns: CheckRun[] | null; statuses: HeadStatus[] | null }

const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 2, 0, second)).toISOString()

async function runPublisher(
  store: Store,
  options: { jobs?: unknown[]; statusPostFails?: boolean } = {},
) {
  const requests: Array<{ method: string; path: string; body: string }> = []
  let written = 0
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
        response.end(JSON.stringify({ jobs: options.jobs ?? SUCCESS_JOBS }))
      } else if (request.method === 'GET' && path.startsWith(`/repos/o/r/commits/${HEAD}/check-runs`)) {
        response.end(JSON.stringify(store.checkRuns === null ? {} : { total_count: store.checkRuns.length, check_runs: store.checkRuns }))
      } else if (request.method === 'GET' && path === `/repos/o/r/commits/${HEAD}/status`) {
        // A 2xx without a `statuses` array is the contract-violating shape the
        // check-run read already books as unreadable.
        response.end(JSON.stringify(store.statuses === null ? {} : { state: 'success', statuses: store.statuses }))
      } else if (request.method === 'POST' && path === '/repos/o/r/check-runs') {
        written += 1
        const payload = JSON.parse(body) as { conclusion?: string }
        store.checkRuns?.push({ ...published(1000 + written, String(payload.conclusion), at(written)), name: 'ci-ok', status: 'completed', conclusion: String(payload.conclusion) })
        response.statusCode = 201
        response.end(JSON.stringify({ id: 1000 + written }))
      } else if (request.method === 'POST' && path === `/repos/o/r/statuses/${HEAD}`) {
        if (options.statusPostFails === true) {
          response.statusCode = 500
          response.end(JSON.stringify({ message: 'status write refused' }))
        } else {
          const payload = JSON.parse(body) as Omit<HeadStatus, 'created_at'>
          store.statuses?.unshift({ ...payload, created_at: at(written) })
          response.statusCode = 201
          response.end(JSON.stringify({ id: 1, ...payload }))
        }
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

const checkRunPosts = (requests: Array<{ method: string; path: string; body: string }>) =>
  requests.filter((request) => request.method === 'POST' && request.path === '/repos/o/r/check-runs')

const statusPosts = (requests: Array<{ method: string; path: string; body: string }>) =>
  requests.filter((request) => request.method === 'POST' && request.path === `/repos/o/r/statuses/${HEAD}`)

const FAILING_JOBS = SUCCESS_JOBS.map((job) =>
  job.name === 'lint' ? { ...job, conclusion: 'failure', completed_at: '2026-12-12T01:00:00Z' } : job,
)

test('#1828: the publisher writes nothing when the conclusion is already published', async () => {
  const store: Store = {
    checkRuns: [published(9001, 'success', '2026-12-12T02:00:00Z')],
    statuses: [{ context: 'ci-ok', state: 'success', created_at: '2026-12-12T02:00:00Z' }],
  }
  const { code, stdout, stderr, requests } = await runPublisher(store)
  assert.equal(code, 0, stderr)
  assert.match(stdout, /reason=conclusion-unchanged/)
  assert.deepEqual(requests.filter((request) => request.method === 'POST'), [], 'no second conclusion is written on either channel')
  assert.equal(requests.some((request) => request.method === 'PATCH'), false)
})

test('#1828: a changed conclusion is one new POST that names the run it supersedes', async () => {
  const store: Store = {
    checkRuns: [published(9002, 'failure', '2026-12-12T02:00:00Z')],
    statuses: [{ context: 'ci-ok', state: 'failure', created_at: '2026-12-12T02:00:00Z' }],
  }
  const { code, stdout, stderr, requests } = await runPublisher(store)
  assert.equal(code, 0, stderr)
  const posts = checkRunPosts(requests)
  assert.equal(posts.length, 1, 'exactly one new run is published')
  assert.match(String(posts[0]?.body ?? ''), /supersedes: 9002/)
  assert.match(stdout, /supersedes=9002/)
  assert.equal(requests.some((request) => request.method === 'PATCH'), false, 'nothing is rewritten')
  assert.equal(requests.some((request) => /\/check-runs\/\d+/.test(request.path)), false, 'no per-run endpoint is touched')
  assert.deepEqual(statusPosts(requests).map((request) => JSON.parse(request.body).state), ['success'], 'the same verdict goes out as a status')
})

test('#1828: a 2xx without a check_runs array is unreadable, not a first publication', async () => {
  const { code, stdout, stderr, requests } = await runPublisher({ checkRuns: null, statuses: [] })
  assert.equal(code, 0, stderr)
  assert.match(stdout, /reason=existing-unreadable/, 'the contract-violating 200 is booked as unreadable')
  assert.doesNotMatch(JSON.stringify(checkRunPosts(requests)), /supersedes:/, 'an unreadable list cannot name a predecessor')
  assert.equal(requests.some((request) => request.method === 'PATCH' || /\/check-runs\/\d+/.test(request.path)), false)
})

// #1828 (the suite half): the required context is also a commit status, which no
// check suite can leave behind. The check-run plan must not be able to silence
// it: a head whose run is already published (and whose suite never advanced) is
// exactly the case where the status is the only channel merge evaluation can see.
test('#1828: a conclusion the check run already carries is still published as a status', async () => {
  const store: Store = { checkRuns: [published(9003, 'success', '2026-12-12T02:00:00Z')], statuses: [] }
  const { code, stdout, stderr, requests } = await runPublisher(store)
  assert.equal(code, 0, stderr)
  assert.match(stdout, /reason=conclusion-unchanged/, 'the check run is not published twice')
  assert.deepEqual(checkRunPosts(requests), [], 'no second check run is created')
  const statuses = statusPosts(requests)
  assert.equal(statuses.length, 1, 'the suite-proof channel is published even when the run is not')
  assert.deepEqual(JSON.parse(statuses[0]?.body ?? '{}'), {
    state: 'success',
    context: 'ci-ok',
    description: `every required job passed (${String(REQUIRED_JOBS.length)} required)`,
    target_url: `https://example.test/runs/${String(RUN_ID)}`,
  })
  assert.equal(store.statuses?.length, 1, 'the status lands on the head, not on the run')
})

test('#1828: one head that goes green, red, green publishes a new run and a new status each time', async () => {
  const store: Store = { checkRuns: [], statuses: [] }
  const runs = []
  for (const jobs of [SUCCESS_JOBS, FAILING_JOBS, SUCCESS_JOBS]) runs.push(await runPublisher(store, { jobs }))
  for (const run of runs) assert.equal(run.code, 0, run.stderr)
  assert.deepEqual(store.statuses?.map((status) => status.state), ['success', 'failure', 'success'])
  assert.equal(store.statuses?.every((status) => status.context === 'ci-ok'), true)
  assert.deepEqual(store.checkRuns?.map((run) => run.conclusion), ['success', 'failure', 'success'])
  for (const run of runs) {
    assert.equal(run.requests.some((request) => request.method === 'PATCH'), false, 'no published conclusion is rewritten')
    assert.equal(run.requests.some((request) => /\/check-runs\/\d+|\/statuses\/\d+/.test(request.path)), false, 'no per-object endpoint is touched')
  }
})

test('#1828: a failed status write is loud, and the published run still stands', async () => {
  const store: Store = { checkRuns: [], statuses: [] }
  const { code, stdout, stderr, requests } = await runPublisher(store, { statusPostFails: true })
  assert.notEqual(code, 0, 'a status that could not be published is not swallowed')
  assert.match(stderr, /ci-ok status for .* could not be published/, 'the failure names the channel')
  assert.equal(checkRunPosts(requests).length, 1, 'the check run was published first, so the context does not go missing')
  assert.equal(requests.some((request) => request.method === 'PATCH'), false)
  assert.deepEqual(store.statuses, [], 'a refused write mutates nothing')
  assert.match(stdout, /every required job passed/, 'the verdict is still logged')
})

test('#1828: an unreadable status feed publishes instead of skipping', async () => {
  const { code, stderr, requests } = await runPublisher({ checkRuns: [], statuses: null })
  assert.equal(code, 0, stderr)
  assert.match(stderr, /could not read the ci-ok status/)
  assert.equal(statusPosts(requests).length, 1, 'a head with no readable status still gets one')
})
