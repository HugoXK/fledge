import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

// #1427: AC2 is "`STATE=wait` **and** the CLI exits 0", and only half of that is
// visible in the plan. `test/gateRepairLiveRun.test.ts` pins the decision; this
// spawns the real command at a fake GitHub so the exit code and the absence of a
// write are observed from outside the process. It is the #1415 invariant too: a
// wait must never reach the rerun loop, whatever the plan says.
//
// On the base tip this fails for either status below: `pending` and `requested`
// were not live there, so the plan answered `blocked` and the process exited 1.

const execFileAsync = promisify(execFile)
const repairScript = fileURLToPath(new URL('../scripts/gate-repair.mjs', import.meta.url))

const SHA = '0123456789abcdef0123456789abcdef01234567'
const REVIEWER = 'HugoXK-bot'
const POLICY = JSON.stringify({ writers: ['HugoXK', REVIEWER], requiredPass: REVIEWER })
const REJECTION = `Verdict: REQUEST_CHANGES at ${SHA}\nWritten-by: ${REVIEWER}\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`

interface Recorded {
  method: string
  path: string
}

interface Outcome {
  code: number
  stdout: string
  stderr: string
  posts: Recorded[]
}

async function runRepair(status: string): Promise<Outcome> {
  const posts: Recorded[] = []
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
        title: 'fix(ci): judge the live gate run by its own spec',
        body: '',
        head: { sha: SHA, ref: 'dev1/1427-live-gate-spec', repo: { full_name: 'o/r' } },
        base: { sha: 'base-sha', ref: 'main', repo: { full_name: 'o/r' } },
        user: { login: 'HugoXK' },
        labels: [],
        changed_files: 1,
        commits: 1,
      })
      return
    }
    if (path === '/repos/o/r/pulls/7/files') {
      // One T3 path, so the gate is asked for a verdict rather than passing the
      // tip on its tier.
      json(response, 200, [{ filename: 'scripts/lib/gate-repair.mjs', status: 'modified', additions: 1, deletions: 1 }])
      return
    }
    if (path === '/repos/o/r/pulls/7/reviews') {
      json(response, 200, [{ id: 1, user: { login: REVIEWER }, body: REJECTION, submitted_at: '2026-12-01T05:00:00Z', author_association: 'MEMBER' }])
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
    if (path.startsWith(`/repos/o/r/commits/${SHA}/check-runs`)) {
      // No standing red: the rejection path is the one that can answer `wait`.
      json(response, 200, { check_runs: [] })
      return
    }
    if (path === '/repos/o/r/actions/runs') {
      json(response, 200, {
        workflow_runs: [{
          id: 3,
          name: 'Review gate',
          path: '.github/workflows/review-gate.yml',
          status,
          conclusion: null,
          run_attempt: 1,
          created_at: '2026-12-01T05:01:00Z',
          check_suite_id: 11,
        }],
      })
      return
    }
    if (path === '/repos/o/r/actions/runs/3/jobs') {
      json(response, 200, { jobs: [] })
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-repair-wait-'))
  const eventPath = join(dir, 'event.json')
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
    return { code, stdout, stderr, posts }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

for (const status of ['pending', 'requested'] as const) {
  test(`#1427: a ${status} gate run exits 0 as STATE=wait and posts no rerun`, async () => {
    const outcome = await runRepair(status)
    assert.equal(outcome.code, 0, `the wait path must exit 0\nstdout: ${outcome.stdout}\nstderr: ${outcome.stderr}`)
    assert.match(outcome.stdout, /STATE=wait/, 'the log says which state the job is in')
    assert.match(outcome.stdout, new RegExp(`is still ${status} at this SHA`), 'the log names the live status and the SHA')
    // The `#1415` invariant: a wait writes nothing. `/graphql` is the review-thread
    // read and is expected; any rerun POST here is the defect this asserts against.
    assert.deepEqual(outcome.posts.filter((post) => post.path.endsWith('/rerun')), [], 'the wait path must not re-run anything')
  })
}
