import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const probe = fileURLToPath(new URL('../scripts/merge-probe.mjs', import.meta.url))

// The head #1409 merged never cleared: every required context green, rollup
// `SUCCESS`, merge box `BLOCKED`, and the `ci-ok` suite listing the pull request.
const HEAD = 'fd54bd5b48dda1497a58dc9e51f84d90d812daf3'

interface RunRow {
  id: number
  name: string
  status?: string
  conclusion: string | null
  suite: number
  started: string
}

interface Fixture {
  head: string
  base: string
  mergeable: string
  status: string
  rollup: string
  required: string[]
  latest: RunRow[]
  all: RunRow[]
  suites: Record<number, number[]>
  prNumber: number
  failPull?: boolean
  associated?: Array<{ number: number }>
}

interface Call {
  method: string
  path: string
}

function row(overrides: Partial<RunRow> & { name: string }): RunRow {
  return {
    id: 1,
    status: 'completed',
    conclusion: 'success',
    suite: 125372666714,
    started: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  const green = [row({ name: 'ci-ok', id: 141626785137 }), row({ name: 'review-gate', id: 2 }), row({ name: 'pr-lint', id: 3 })]
  return {
    head: HEAD,
    base: 'main',
    mergeable: 'MERGEABLE',
    status: 'CLEAN',
    rollup: 'SUCCESS',
    required: ['ci-ok', 'review-gate', 'pr-lint'],
    latest: green,
    all: green,
    suites: { 125372666714: [1409] },
    prNumber: 1409,
    ...overrides,
  }
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

async function runProbe(current: Fixture, args: string[], calls: Call[] = []): Promise<RunResult> {
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    calls.push({ method: String(request.method ?? ''), path })
    if (current.failPull === true) {
      json(response, 500, { message: 'Server Error' })
      return
    }
    if (path === '/graphql') {
      json(response, 200, {
        data: {
          repository: {
            pullRequest: {
              number: current.prNumber,
              mergeable: current.mergeable,
              mergeStateStatus: current.status,
              headRefOid: current.head,
              baseRefName: current.base,
              statusCheckRollup: { state: current.rollup },
            },
          },
        },
      })
      return
    }
    if (path === `/repos/owner/repo/branches/${current.base}/protection`) {
      json(response, 200, { required_status_checks: { contexts: current.required, strict: false } })
      return
    }
    const runs = /^\/repos\/owner\/repo\/commits\/([^/]+)\/check-runs$/.exec(path)
    if (runs !== null && runs[1] === current.head) {
      const filter = url.searchParams.get('filter')
      json(response, 200, { total_count: (filter === 'all' ? current.all : current.latest).length, check_runs: (filter === 'all' ? current.all : current.latest).map((entry) => ({ ...entry, check_suite: { id: entry.suite } })) })
      return
    }
    const associated = /^\/repos\/owner\/repo\/commits\/([^/]+)\/pulls$/.exec(path)
    if (associated !== null) {
      json(response, 200, current.associated ?? [])
      return
    }
    const suite = /^\/repos\/owner\/repo\/check-suites\/(\d+)$/.exec(path)
    if (suite !== null) {
      const prs = current.suites[Number(suite[1])] ?? []
      json(response, 200, { id: Number(suite[1]), pull_requests: prs.map((number) => ({ number, state: null })) })
      return
    }
    json(response, 404, { message: `unexpected ${String(request.method)} ${path}` })
  })
  try {
    const argsWithBase = [...args, '--repo', 'owner/repo', '--api-base', server.url]
    try {
      const result = await execFileAsync(process.execPath, [probe, ...argsWithBase], { env: { ...process.env, GITHUB_TOKEN: 'test-token' }, encoding: 'utf8' })
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
    }
  } finally {
    await server.close()
  }
}

test('the #1409 shape is a transient merge box, and the suite association is reported as evidence', async () => {
  const result = await runProbe(fixture({ status: 'BLOCKED' }), ['--pr', '1409'])
  assert.equal(result.code, 10, result.stderr)
  assert.match(result.stdout, /merge-probe: MERGE-BOX-TRANSIENT\b/)
  assert.match(result.stdout, /pr=1409\b/)
  assert.match(result.stdout, new RegExp(`head=${HEAD}`))
  assert.match(result.stdout, /suite=125372666714\b/)
  assert.match(result.stdout, /prs=\[1409\]/)
  // The reason names the reading, not a cause the probe cannot prove.
  assert.match(result.stderr, /merge box says BLOCKED/)
  assert.doesNotMatch(result.stdout, /READY/)
})

test('a required context that is absent or red is named with its state, beside the ones that passed', async () => {
  for (const [conclusion, state] of [['failure', 'failure'], [null, 'absent']] as const) {
    const latest = conclusion === null
      ? [row({ name: 'ci-ok' }), row({ name: 'review-gate' })]
      : [row({ name: 'ci-ok' }), row({ name: 'review-gate' }), row({ name: 'pr-lint', conclusion })]
    const result = await runProbe(fixture({ latest, all: latest }), ['--pr', '1409'])
    assert.equal(result.code, 11, `a ${state} pr-lint must be REQUIRED-CHECK-RED`)
    assert.match(result.stdout, /merge-probe: REQUIRED-CHECK-RED\b/)
    assert.match(result.stdout, new RegExp(`required=ci-ok:success,review-gate:success,pr-lint:${state}\\b`))
    assert.doesNotMatch(result.stdout, /READY/)
  }
})

test('a retried failure is not read as green from the one row per suite the latest filter answers', async () => {
  const first = row({ name: 'ci-ok', id: 10, started: '2026-12-01T00:00:00Z', conclusion: 'success' })
  const retry = row({ name: 'ci-ok', id: 11, started: '2026-12-01T00:05:00Z', conclusion: 'failure' })
  const latest = [first, row({ name: 'review-gate', id: 12 }), row({ name: 'pr-lint', id: 13 })]
  const all = [...latest, retry]
  const result = await runProbe(fixture({ latest, all }), ['--pr', '1409'])
  assert.equal(result.code, 11, result.stderr)
  assert.match(result.stdout, /required=ci-ok:failure,/)
  assert.match(result.stderr, /retried rows: ci-ok: latest=success, judged=failure/)
  assert.doesNotMatch(result.stdout, /READY/)
})

test('a head whose every required context is green and whose box is not blocked is READY', async () => {
  const result = await runProbe(fixture(), ['--pr', '1409'])
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /merge-probe: READY\b/)
  assert.match(result.stdout, /required=ci-ok:success,review-gate:success,pr-lint:success/)
})

test('a pull request that cannot be read exits 12 and never prints READY', async () => {
  const result = await runProbe(fixture({ failPull: true }), ['--pr', '1409'])
  assert.equal(result.code, 12, result.stderr)
  assert.match(result.stderr, /merge-probe: /)
  assert.doesNotMatch(result.stdout, /READY/)
})

test('a sha with no associated pull request is unreadable, not READY', async () => {
  const result = await runProbe(fixture({ associated: [] }), ['--sha', HEAD])
  assert.equal(result.code, 12, result.stderr)
  assert.match(result.stderr, /no pull request is associated with/)
  assert.doesNotMatch(result.stdout, /READY/)
})

test('the probe writes nothing: every request is a GET, plus the one read-only GraphQL query', async () => {
  const calls: Call[] = []
  const result = await runProbe(fixture(), ['--pr', '1409'], calls)
  assert.equal(result.code, 0, result.stderr)
  for (const call of calls) {
    const readOnlyGraphql = call.method === 'POST' && call.path === '/graphql'
    assert.ok(call.method === 'GET' || readOnlyGraphql, `the probe sent ${call.method} ${call.path}`)
    assert.doesNotMatch(call.path, /\/(merge|labels|comments)$/, `the probe touched a write path: ${call.path}`)
    if (call.method !== 'GET') assert.ok(!call.path.includes('/check-runs'), `the probe POSTed a check run: ${call.path}`)
  }
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`).sort(),
    [
      `GET /repos/owner/repo/branches/main/protection`,
      `GET /repos/owner/repo/check-suites/125372666714`,
      `GET /repos/owner/repo/commits/${HEAD}/check-runs`,
      `GET /repos/owner/repo/commits/${HEAD}/check-runs`,
      'POST /graphql',
    ].sort(),
  )
})
