import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'

import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'

// The class this pins: the sweep calls a lib function it never imported. On
// `main` `d3589ccf`, `scripts/ci-ok-refresh.mjs:204` reads
// `const judged = verdictJudged(newest?.output?.summary)` while the import from
// `./lib/ci-ok-refresh.mjs` names only `policyIdentity` and `refreshDecision`, so
// every sweep that reaches the freshness branch dies with
// `ReferenceError: verdictJudged is not defined` and no head is repainted. Every
// lib-level suite stayed green, because the lib exports it.
//
// The real entry is therefore executed as a child process against a fake API and
// a fixture checkout, rather than imported: on `d3589ccf` nothing in this file
// can observe the missing import at module scope, only at the call.

const ENTRY = fileURLToPath(new URL('../scripts/ci-ok-refresh.mjs', import.meta.url))

interface Fixture {
  checkout: string
  headSha: string
  judgedBase: string
}

function commitIn(repo: string, env: Record<string, string>, message: string): string {
  const git = (...args: string[]) =>
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    })
  assert.equal(git('add', '-A').status, 0)
  assert.equal(git('commit', '-q', '-m', message).status, 0)
  const sha = git('rev-parse', 'HEAD')
  assert.equal(sha.status, 0, sha.stderr)
  return sha.stdout.trim()
}

// A checkout with a gate change on top of a parent that does not contain it: the
// parent is the base a re-published old verdict would name.
function fixture(): Fixture {
  const checkout = mkdtempSync(join(tmpdir(), 'ci-ok-refresh-'))
  const init = spawnSync('git', ['-C', checkout, 'init', '-q'], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  mkdirSync(join(checkout, 'scripts'), { recursive: true })
  writeFileSync(join(checkout, 'scripts', 'ci-ok.mjs'), '// the gate blob only has to exist\n')
  const judgedBase = commitIn(checkout, {
    GIT_AUTHOR_DATE: '2026-10-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-10-01T00:00:00Z',
  }, 'before the gate change')
  mkdirSync(join(checkout, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(checkout, '.github', 'workflows', 'ci.yml'), 'name: CI\n')
  const headSha = commitIn(checkout, {
    GIT_AUTHOR_DATE: '2026-11-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z',
  }, 'the gate change')
  return { checkout, headSha, judgedBase }
}

async function runSweep(given: Fixture): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const summary = checkRunPayload({
    headSha: given.headSha,
    result: { needs: {}, lines: [], problems: [], ok: true },
    runId: 42,
    // After the gate change, so only the judged *base* can be the reason the
    // sweep refuses: a re-published verdict on an old run is exactly this shape.
    runStartedAt: '2026-11-28T09:00:00Z',
    judgedBase: given.judgedBase,
  }).output.summary

  const server = createServer((request, response) => {
    const url = request.url ?? ''
    response.setHeader('content-type', 'application/json')
    if (url.startsWith('/repos/o/r/pulls?')) {
      response.end(JSON.stringify([{ number: 7, draft: false, head: { sha: given.headSha } }]))
      return
    }
    if (url.startsWith('/repos/o/r/actions/runs?')) {
      response.end(JSON.stringify({ workflow_runs: [{ path: '.github/workflows/ci.yml', status: 'completed' }] }))
      return
    }
    if (url.startsWith(`/repos/o/r/commits/${given.headSha}/check-runs?`)) {
      response.end(JSON.stringify({
        check_runs: [{
          name: 'ci-ok',
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-11-28T09:05:00Z',
          output: { summary },
        }],
      }))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ message: `unexpected route ${url}` }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    const { port } = server.address() as AddressInfo
    const child = spawn(process.execPath, [ENTRY, '--repo', given.checkout, '--dry-run'], {
      env: {
        ...process.env,
        GITHUB_TOKEN: 'fixture-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: `http://127.0.0.1:${String(port)}`,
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
    return { code, stdout, stderr }
  } finally {
    server.close()
  }
}

test('the sweep imports the freshness decision it calls and repaints an old judged base', async () => {
  const given = fixture()
  try {
    const run = await runSweep(given)
    assert.equal(run.code, 0, `the sweep must finish; stderr was:\n${run.stderr}`)
    assert.doesNotMatch(run.stderr, /ReferenceError/, 'the entrypoint calls only what it imports')
    assert.match(
      run.stdout,
      /does not contain the gate change/,
      'the fresh timestamp on an old judged base is refused by the base rule, not waved through',
    )
    assert.match(run.stdout, /"conclusion": "failure"/, 'the refusal is published as a red verdict')
  } finally {
    rmSync(given.checkout, { recursive: true, force: true })
  }
})
