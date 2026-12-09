import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { comparisonApplies, judgedRange, mergeComparison, missingBaseRefusal, payloadDecision, refusalResult } from '../scripts/ci-ok-run.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'
import { acceptedLines, verdict } from '../scripts/lib/ci-ok-run.mjs'
import { policyIdentity } from '../scripts/lib/ci-ok-refresh.mjs'
import { GATE_COMPARE_FILE, compareGate } from '../scripts/lib/gate-compare.mjs'

// `range()` throws for a malformed pull-request or merge-queue run. Hoisting the
// call above the `try` so `judgedBase` can read it moved that throw outside the
// refusal path: `main()` would exit on a stack trace and publish nothing, and an
// unpublished `ci-ok` is the silent failure both `ReferenceError`s on main were.
// The guard turns the throw into the message the `try` publishes as a red
// verdict, so this pins both halves: no throw, and a non-empty refusal.

const HEAD = 'b'.repeat(40)
const policy = policyIdentity({ required: REQUIRED_JOBS, gateSha: 'e'.repeat(40) })

test('a pull request that names no base yields a refusal instead of an uncaught throw', () => {
  const judged = judgedRange({ event: 'pull_request', head_sha: HEAD, pull_requests: [] })
  assert.match(String(judged.refusal ?? ''), /exactly one base sha, got 0/)
  assert.equal(judged.from.base, undefined, 'a refused range names no base the payload could publish')
})

test('a pull request that names two bases yields a refusal instead of an uncaught throw', () => {
  const judged = judgedRange({
    event: 'pull_request',
    head_sha: HEAD,
    pull_requests: [{ base: { sha: 'c'.repeat(40) } }, { base: { sha: 'd'.repeat(40) } }],
  })
  assert.match(String(judged.refusal ?? ''), /exactly one base sha, got 2/)
})

test('a merge queue head without a first parent in the checkout yields a refusal instead of an uncaught throw', () => {
  // `git rev-parse --verify <sha>^1` fails for a sha the checkout does not hold,
  // which is the merge-queue branch of `range()`. The call is a real one, so the
  // refusal is produced by the same path `main()` takes, not by a stub.
  const judged = judgedRange({ event: 'merge_group', head_sha: 'f'.repeat(40), pull_requests: [] })
  assert.equal(typeof judged.refusal, 'string')
  assert.notEqual(judged.refusal, '')
})

test('a well-formed pull request still names the base it was judged against', () => {
  const judged = judgedRange({
    event: 'pull_request',
    head_sha: HEAD,
    pull_requests: [{ base: { sha: 'e'.repeat(40), ref: 'main' } }],
  })
  assert.equal(judged.refusal, null, 'a guard that refuses a good run would publish no verdict at all')
  assert.equal(judged.from.base, 'e'.repeat(40))
  assert.equal(judged.from.ref, 'main')
})

test('a push run has no range and is not refused', () => {
  const judged = judgedRange({ event: 'push', head_sha: HEAD, pull_requests: [] })
  assert.equal(judged.refusal, null)
  assert.equal(judged.from.base, undefined)
})

// #1364: the payload path had no test at all. Running the entry stops at the
// `CI_OK_RUN_ID` guard, so `checkRunPayload` and the `judgedBase` it carries were
// never executed through this entry — the freshness fields could change and no
// shell would notice. `payloadDecision` is the seam that makes them reachable
// without a token and without a check-run write, in `judgedRefusal`'s shape.
test('the payload the entry publishes carries the judged base and the judged run start', () => {
  const base = 'c'.repeat(40)
  const run = { id: 42, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'pull_request', pull_requests: [{ base: { sha: base, ref: 'main' } }] }
  const judged = judgedRange(run)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: { needs: {}, lines: ['lint: success'], problems: [], ok: true },
    policy,
  })
  assert.equal(decision.payload?.head_sha, HEAD)
  assert.equal(decision.payload?.conclusion, 'success')
  assert.equal(decision.payload?.started_at, '2026-11-28T09:00:00Z', 'the freshness field is the judged run\'s own start, not the publish time')
  assert.match(String(decision.payload?.output.summary), new RegExp(`Judged base ${base}`))
  assert.match(String(decision.payload?.output.summary), /Judged run #42 started 2026-11-28T09:00:00Z/)
})

test('a malformed run still publishes a red verdict instead of crashing the entry', () => {
  const run = { id: 77, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'pull_request', pull_requests: [] }
  const judged = judgedRange(run)
  assert.notEqual(judged.refusal, null)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: refusalResult(run, String(judged.refusal)),
    policy,
  })
  assert.equal(decision.payload?.conclusion, 'failure', 'the refusal is a published red, not a log line and not a throw')
  assert.match(String(decision.payload?.output.summary), /exactly one base sha, got 0/)
  assert.equal(decision.payload?.head_sha, HEAD)
  assert.equal(decision.payload?.started_at, '2026-11-28T09:00:00Z')
  assert.match(String(decision.payload?.output.summary), new RegExp(`Judged base ${HEAD}`), 'a refused run names its own head, which is what the entry does today')
})

test('an unsettled required job publishes nothing, and the seam is where that order lives', () => {
  const run = { id: 43, head_sha: HEAD, run_started_at: '2026-11-28T09:00:00Z', event: 'push', pull_requests: [] }
  const judged = judgedRange(run)
  const decision = payloadDecision({
    run,
    from: judged.from,
    result: { needs: { lint: { result: 'pending' } }, lines: [], problems: [], ok: false },
    policy,
  })
  assert.equal(decision.payload, null, 'a half-settled run creates no check run at all')
  assert.deepEqual(decision.pending, ['lint'])
})

// --- #1782: a dispatch recompute must judge against the pull request's base ---
//
// `range()` answered `{base: undefined}` for every event except `pull_request`
// and `merge_group`, and the base-side gate comparison ran only when the judged
// run's event was `pull_request`. A dispatch recompute is spawned from the
// ci-ok-publish workflow, but the run it judges is whatever CI run finished at
// the head — a push or a workflow_dispatch run has no base in its own payload —
// so the recomputed verdict had no base comparison: it could publish a green
// that never applied the base's gate. The dispatcher now reads the open pull
// request's base and passes it, the publisher uses it exactly where a
// `pull_request` payload would have supplied one, and a dispatch that cannot
// name a base publishes nothing.
const BASE = 'c'.repeat(40)

test('#1782: a dispatch run takes the base the dispatcher read from the pull request', () => {
  const run = { event: 'workflow_dispatch', head_sha: HEAD, pull_requests: [] }
  const judged = judgedRange(run, { base: BASE, ref: 'main' })
  assert.equal(judged.refusal, null)
  assert.equal(judged.from.base, BASE)
  assert.equal(judged.from.ref, 'main')
})

test('#1782: a dispatch that names no base is refused instead of publishing', () => {
  const judged = judgedRange({ event: 'workflow_dispatch', head_sha: HEAD, pull_requests: [] }, {})
  assert.equal(judged.from.base, undefined)
  const refusal = missingBaseRefusal({ from: judged.from, recompute: true })
  assert.match(String(refusal), /no base sha/)
  assert.equal(missingBaseRefusal({ from: judged.from, recompute: false }), null, 'a push or schedule run keeps its no-range verdict')
  assert.equal(missingBaseRefusal({ from: { base: BASE }, recompute: true }), null)
})

test('#1782: the comparison applies exactly where a base is known', () => {
  assert.equal(comparisonApplies({ run: { event: 'pull_request' }, from: {}, recompute: false }), true)
  assert.equal(comparisonApplies({ run: { event: 'merge_group' }, from: { base: BASE }, recompute: false }), false, 'a queue head already contains the reviewed change')
  assert.equal(comparisonApplies({ run: { event: 'workflow_dispatch' }, from: { base: BASE }, recompute: true }), true)
  assert.equal(comparisonApplies({ run: { event: 'push' }, from: { base: BASE }, recompute: false }), false)
  assert.equal(comparisonApplies({ run: { event: 'workflow_dispatch' }, from: {}, recompute: true }), false, 'no base means the refusal path, not a comparison against nothing')
})

const DISPLAY = (name: string): string => (name === 'test' ? 'test (24)' : name)

function successJobs(): Array<{ id: number; name: string; status: string; conclusion: string; completed_at: string }> {
  return REQUIRED_JOBS.map((name) => ({ id: 1, name: DISPLAY(name), status: 'completed', conclusion: 'success', completed_at: '2026-12-09T00:00:00Z' }))
}

test('#1782: a dispatch recompute publishes red naming the base-side gate difference', async () => {
  const ciText = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')
  const headText = ciText.replace('\n  lint:\n', '\n  lint:\n    continue-on-error: true\n')
  assert.notEqual(headText, ciText, 'the fixture must change one required job key')

  const dir = mkdtempSync(join(tmpdir(), 'ci-ok-dispatch-'))
  const root = join(dir, 'head')
  const baseDir = join(root, 'base')
  const git = (cwd: string, ...args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
  mkdirSync(join(root, '.github/workflows'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, '.github/workflows/ci.yml'), ciText)
  writeFileSync(join(root, 'src/thing.ts'), 'export const thing = 1\n')
  assert.equal(git(root, 'init', '-q').status, 0)
  assert.equal(git(root, 'add', '.github', 'src').status, 0)
  assert.equal(git(root, 'commit', '-q', '-m', 'base').status, 0)
  const baseSha = String(git(root, 'rev-parse', 'HEAD').stdout).trim()
  writeFileSync(join(root, '.github/workflows/ci.yml'), headText)
  assert.equal(git(root, 'add', '.github/workflows/ci.yml').status, 0)
  assert.equal(git(root, 'commit', '-q', '-m', 'head').status, 0)
  const headSha = String(git(root, 'rev-parse', 'HEAD').stdout).trim()
  mkdirSync(join(baseDir, 'scripts'), { recursive: true })
  writeFileSync(join(baseDir, 'scripts/ci-ok.mjs'), '// the policy blob only has to exist\n')
  assert.equal(git(baseDir, 'init', '-q').status, 0)
  assert.equal(git(baseDir, 'add', 'scripts/ci-ok.mjs').status, 0)
  assert.equal(git(baseDir, 'commit', '-q', '-m', 'gate').status, 0)

  const runId = 7001
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    response.setHeader('content-type', 'application/json')
    if (url.pathname === `/repos/o/r/actions/runs/${String(runId)}`) {
      response.end(JSON.stringify({
        id: runId,
        head_sha: headSha,
        event: 'workflow_dispatch',
        conclusion: 'success',
        html_url: `https://example.test/runs/${String(runId)}`,
        pull_requests: [],
        run_started_at: '2026-12-09T00:01:00Z',
      }))
      return
    }
    if (url.pathname === `/repos/o/r/actions/runs/${String(runId)}/jobs`) {
      response.end(JSON.stringify({ jobs: successJobs() }))
      return
    }
    if (url.pathname === '/repos/o/r/contents/.github/workflows/ci.yml') {
      const ref = url.searchParams.get('ref')
      const text = ref === headSha ? headText : ciText
      response.end(JSON.stringify({ encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') }))
      return
    }
    if (url.pathname === '/repos/o/r') {
      response.end(JSON.stringify({ default_branch: 'main' }))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ message: `unexpected ${request.method ?? ''} ${url.pathname}` }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    const { port } = server.address() as AddressInfo
    const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/ci-ok-run.mjs', import.meta.url)), '--repo', root, '--dry-run'], {
      env: {
        ...process.env,
        GITHUB_TOKEN: 'fixture-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: `http://127.0.0.1:${String(port)}`,
        CI_OK_RUN_ID: String(runId),
        CI_OK_RECOMPUTE: '1',
        CI_OK_JUDGED_BASE: baseSha,
        CI_OK_JUDGED_REF: 'main',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    assert.equal(code, 0, stderr)
    assert.match(stdout, /"conclusion": "failure"/, 'a recompute that never applied the base gate cannot be green')
    assert.match(stdout, new RegExp(`Judged base ${baseSha}`), 'the verdict names the base it actually compared')
    assert.match(stderr, /lint/, 'the refusal names the required job that differs from the base tree')
    assert.match(stderr, /continue-on-error/)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1782: a pull_request run and a dispatch recompute agree on policy and comparison lines', () => {
  const ci = readFileSync(fileURLToPath(new URL(`../${GATE_COMPARE_FILE}`, import.meta.url)), 'utf8')
  const comparison = compareGate({ base: ci, head: ci, required: REQUIRED_JOBS })
  assert.equal(comparison.ok, true, comparison.problems.join('; '))
  const accepted = acceptedLines(comparison)
  const jobs = successJobs()
  const prRun = { id: 11, head_sha: HEAD, run_started_at: '2026-12-09T00:00:00Z', event: 'pull_request', pull_requests: [{ base: { sha: BASE, ref: 'main' } }] }
  const dispatchRun = { id: 12, head_sha: HEAD, run_started_at: '2026-12-09T00:00:00Z', event: 'workflow_dispatch', pull_requests: [] }
  const prFrom = judgedRange(prRun).from
  const dispatchFrom = judgedRange(dispatchRun, { base: BASE, ref: 'main' }).from
  assert.deepEqual(prFrom, dispatchFrom, 'the recompute must range the head exactly as the pull request run does')
  const prResult = mergeComparison(verdict({ jobs, eventName: 'pull_request', changes: {} }), comparison)
  const dispatchResult = mergeComparison(verdict({ jobs, eventName: 'workflow_dispatch', changes: {} }), comparison)
  assert.deepEqual(dispatchResult, prResult, 'the same head and base must reach the same verdict body')
  assert.equal(accepted.length, acceptedLines(comparison).length)
  const policyLine = (payload: { output: { summary: string } }): string => String(payload.output.summary).split('\n').find((line) => line.startsWith('policy: ')) ?? ''
  const prPayload = payloadDecision({ run: prRun, from: prFrom, result: prResult, policy })
  const dispatchPayload = payloadDecision({ run: dispatchRun, from: dispatchFrom, result: dispatchResult, policy })
  assert.notEqual(prPayload.payload, null)
  assert.equal(policyLine(prPayload.payload as never), policyLine(dispatchPayload.payload as never))
  assert.equal(String(prPayload.payload?.output.summary).includes(`Judged base ${BASE}`), true)
  assert.equal(String(dispatchPayload.payload?.output.summary).includes(`Judged base ${BASE}`), true)
})
