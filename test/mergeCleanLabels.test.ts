// #1440: the labels a pass decides on come from the open-pull-request list read
// once at the start. A `state:hold` (or `review:changes`) added while the tier,
// the reviews and the checks are fetched is invisible to the merge that follows,
// and the window spans every earlier pull request in the same pass. The drain
// re-reads the head immediately before merging; the labels have the same
// staleness and now ride the same read.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const cleanScript = fileURLToPath(new URL('../scripts/merge-clean.mjs', import.meta.url))

const HEAD = 'd'.repeat(40)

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

const greenChecks = ['ci-ok', 'review-gate', 'pr-lint'].map((name) => ({
  name,
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-12-02T03:00:00Z',
}))

// A T0 file: `docs/` is T0 in `.github/agent/risk-rules.json`, so the fixture
// reaches the fresh read without a T3 refusal standing in for the fix.
const T0_FILES = [{ filename: 'docs/x.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]

type Seen = { method: string; path: string }

// One fake API for the whole pass: the list read answers `listPr` (the snapshot
// the decision starts from) and `/pulls/7` answers `freshPr` (what the pass sees
// immediately before merging). The two differ exactly when a label lands during
// the pass, which is the shape this card is about.
async function servePass(options: { listPr: Record<string, unknown>; freshPr: Record<string, unknown> }) {
  const seen: Seen[] = []
  let merges = 0
  const server = await startFakeServer((request, response) => {
    const method = request.method ?? ''
    const { pathname } = new URL(request.url ?? '/', 'http://localhost')
    seen.push({ method, path: pathname })
    if (method === 'PUT' && pathname === '/repos/o/r/pulls/7/merge') {
      merges += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ merged: true, sha: HEAD }))
      return
    }
    const body = pathname === '/repos/o/r'
      ? { full_name: 'o/r', default_branch: 'main' }
      : pathname === '/repos/o/r/pulls'
        ? [options.listPr]
        : pathname === '/repos/o/r/pulls/7'
          ? options.freshPr
          : pathname === '/repos/o/r/pulls/7/files'
            ? T0_FILES
            : pathname === '/repos/o/r/pulls/7/reviews'
              ? []
              : pathname === `/repos/o/r/commits/${HEAD}/check-runs`
                ? { total_count: greenChecks.length, check_runs: greenChecks }
                : null
    response.writeHead(body === null ? 404 : 200, { 'content-type': 'application/json' })
    response.end(body === null ? '{}' : JSON.stringify(body))
  })
  return { server, seen, merges: () => merges }
}

async function runClean(url: string) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cleanScript], {
      env: { ...process.env, GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: url },
      encoding: 'utf8',
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

test('#1440: a state:hold that lands during the pass refuses the merge and names the label', async () => {
  const { server, merges, seen } = await servePass({ listPr: pr(), freshPr: pr({ labels: [{ name: 'state:hold' }] }) })
  try {
    const result = await runClean(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /action=skip:labels-moved \(state:hold\)/, result.stdout)
    assert.equal(merges(), 0, 'a hold added during the pass must never reach the merge')
    assert.deepEqual(
      seen.filter((entry) => entry.method === 'PUT'),
      [],
      'the pass sends no write when the fresh labels moved',
    )
  } finally {
    await server.close()
  }
})

test('#1440: a review:changes that lands during the pass refuses the merge and names the label', async () => {
  const { server, merges } = await servePass({ listPr: pr(), freshPr: pr({ labels: [{ name: 'review:changes' }] }) })
  try {
    const result = await runClean(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /action=skip:labels-moved \(review:changes\)/, result.stdout)
    assert.equal(merges(), 0)
  } finally {
    await server.close()
  }
})

// The guard: the same pass with an unchanged label set still merges, so the fix
// narrows a stale read instead of disabling the drain.
test('#1440: a fresh label set that matches the snapshot still merges', async () => {
  const { server, merges } = await servePass({ listPr: pr(), freshPr: pr({ labels: [{ name: 'area:ci' }] }) })
  try {
    const result = await runClean(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /action=enqueue/, result.stdout)
    assert.equal(merges(), 1, 'an unchanged label set is still a candidate')
  } finally {
    await server.close()
  }
})

// The head re-read keeps its behaviour and still runs before the label compare:
// a pass whose head moved reports `head-moved`, which is the reason the merge
// path has always printed.
test('#1440: a moved head still reads head-moved, not labels-moved', async () => {
  const moved = 'e'.repeat(40)
  const { server, merges } = await servePass({ listPr: pr(), freshPr: pr({ head: { ref: 'dev1/branch', sha: moved, repo: { full_name: 'o/r' } }, labels: [{ name: 'state:hold' }] }) })
  try {
    const result = await runClean(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /action=skip:head-moved/, result.stdout)
    assert.doesNotMatch(result.stdout, /labels-moved/)
    assert.equal(merges(), 0)
  } finally {
    await server.close()
  }
})
