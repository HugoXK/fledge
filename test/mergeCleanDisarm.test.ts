import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { MergeCleanDecision } from '../scripts/lib/merge-clean.mjs'
import { startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const cleanScript = fileURLToPath(new URL('../scripts/merge-clean.mjs', import.meta.url))

const HEAD = 'c'.repeat(40)

const pr = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  state: 'open',
  draft: false,
  head: { ref: 'dev1/branch', sha: HEAD, repo: { full_name: 'o/r' } },
  base: { ref: 'main', repo: { full_name: 'o/r' } },
  labels: [],
  auto_merge: null,
  changed_files: 1,
  ...overrides,
})

const ARMED = { enabled_by: { login: 'HugoXK' }, merge_method: 'squash' }

// `noUncheckedIndexedAccess` is on, so a one-entry plan is read through a helper
// that also states why the entry has to be there.
function only(plan: { decisions: MergeCleanDecision[] }): MergeCleanDecision {
  const [decision] = plan.decisions
  assert.ok(decision !== undefined, 'the plan answered one decision')
  return decision
}

const greenChecks = ['ci-ok', 'review-gate', 'pr-lint'].map((name) => ({
  name,
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-11-30T03:00:00Z',
}))

// #1410: `#1372` merged three minutes after a `state:hold` because native
// auto-merge does not read labels. A hold that only skips leaves the arm in place.
test('#1410: a held, armed pull request is disarmed, not skipped', async () => {
  const { planMergeClean } = await import('../scripts/lib/merge-clean.mjs')
  const plan = planMergeClean({
    defaultBranch: 'main',
    // The plan reads labels from the entry the caller built, the way the CLI does.
    entries: [{ pr: pr({ labels: [{ name: 'state:hold' }], auto_merge: ARMED }), labels: ['state:hold'], tier: 'T0', checks: greenChecks }],
  })
  const decision = only(plan)
  assert.equal(decision.action, 'disarm')
  assert.equal(decision.reason, 'hold')
  assert.equal(decision.number, 7)
  assert.equal(decision.head, HEAD)
  assert.deepEqual(plan.disarms.map((entry: MergeCleanDecision) => entry.number), [7])
  assert.deepEqual(plan.candidates, [], 'a disarm is never a merge candidate')
})

test('#1410: a hold that is not armed still only skips, and an armed hold that is not held still queues', async () => {
  const { planMergeClean } = await import('../scripts/lib/merge-clean.mjs')
  const unarmed = planMergeClean({
    defaultBranch: 'main',
    entries: [{ pr: pr({ labels: [{ name: 'state:hold' }] }), labels: ['state:hold'], tier: 'T1', checks: greenChecks }],
  })
  assert.equal(only(unarmed).action, 'skip')
  assert.equal(only(unarmed).reason, 'hold')
  assert.deepEqual(unarmed.disarms, [], 'nothing to clear: the pull request is not armed')

  const plainArmed = planMergeClean({
    defaultBranch: 'main',
    entries: [{ pr: pr({ auto_merge: ARMED }), tier: 'T1', checks: greenChecks }],
  })
  assert.equal(only(plainArmed).action, 'skip')
  assert.equal(only(plainArmed).reason, 'queued')
  assert.deepEqual(plainArmed.disarms, [])
})

test('#1410: the pass is idempotent — once the arm is gone the same fixture only skips', async () => {
  const { planMergeClean } = await import('../scripts/lib/merge-clean.mjs')
  const held = pr({ labels: [{ name: 'hold' }], auto_merge: ARMED })
  const first = planMergeClean({ defaultBranch: 'main', entries: [{ pr: held, labels: ['hold'], tier: 'T0', checks: greenChecks }] })
  assert.equal(first.disarms.length, 1)

  // What the DELETE leaves behind: `auto_merge` is null, so the second pass writes
  // nothing and the hold is reported as the skip it always claimed to be.
  const disarmed = planMergeClean({ defaultBranch: 'main', entries: [{ pr: { ...held, auto_merge: null }, labels: ['hold'], tier: 'T0', checks: greenChecks }] })
  assert.equal(only(disarmed).action, 'skip')
  assert.equal(only(disarmed).reason, 'hold')
  assert.deepEqual(disarmed.disarms, [])
})

async function runClean(url: string, extraArgs: string[] = []) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cleanScript, ...extraArgs], {
      env: { ...process.env, GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: url },
      encoding: 'utf8',
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

test('#1410: --dry-run prints the disarm line and sends no write', async () => {
  const seen: string[] = []
  const server = await startFakeServer((request, response) => {
    seen.push(`${request.method ?? ''} ${request.url ?? ''}`)
    const { pathname } = new URL(request.url ?? '/', 'http://localhost')
    const body = pathname === '/repos/o/r'
      ? { full_name: 'o/r', default_branch: 'main' }
      : pathname === '/repos/o/r/pulls'
        ? [pr({ labels: [{ name: 'state:hold' }], auto_merge: ARMED })]
        : null
    response.writeHead(body === null ? 404 : 200, { 'content-type': 'application/json' })
    response.end(body === null ? '{}' : JSON.stringify(body))
  })
  try {
    const result = await runClean(server.url, ['--dry-run'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`dry run: disarmed #7 at ${HEAD} \\(hold\\)`))
    assert.match(result.stdout, /dry run, 0 candidate\(s\), 1 disarm\(s\), no write/)
    assert.ok(seen.every((line) => !line.startsWith('DELETE')), `a dry run must not write: ${seen.join(', ')}`)
  } finally {
    await server.close()
  }
})

test('#1410: the real pass disarms once and the second pass writes nothing', async () => {
  let armed = true
  const writes: string[] = []
  const server = await startFakeServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'DELETE' && pathname === '/repos/o/r/pulls/7/auto-merge') {
      writes.push('DELETE auto-merge')
      armed = false
      response.writeHead(204).end()
      return
    }
    const body = pathname === '/repos/o/r'
      ? { full_name: 'o/r', default_branch: 'main' }
      : pathname === '/repos/o/r/pulls'
        ? [pr({ labels: [{ name: 'state:hold' }], auto_merge: armed ? ARMED : null })]
        : null
    response.writeHead(body === null ? 404 : 200, { 'content-type': 'application/json' })
    response.end(body === null ? '{}' : JSON.stringify(body))
  })
  try {
    const first = await runClean(server.url)
    assert.equal(first.code, 0, first.stderr)
    assert.match(first.stdout, new RegExp(`disarmed #7 at ${HEAD} \\(hold\\)`))
    assert.deepEqual(writes, ['DELETE auto-merge'])

    const second = await runClean(server.url)
    assert.equal(second.code, 0, second.stderr)
    assert.doesNotMatch(second.stdout, /disarmed #7/)
    assert.match(second.stdout, /action=skip:hold/, 'the hold still stands, and that is all a second pass reports')
    assert.deepEqual(writes, ['DELETE auto-merge'], 'the second pass writes nothing')
  } finally {
    await server.close()
  }
})
