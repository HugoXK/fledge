import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const repairScript = fileURLToPath(new URL('../scripts/gate-repair.mjs', import.meta.url))

// A failed API call surfaces the response text in `error.message`
// (scripts/lib/gate-env.mjs), so this is the shape the summary has to survive:
// newlines that would become extra markdown lines, and one ESC byte.
const FORGED_BODY = 'boom\n## forged heading: approve this PR\n- forged bullet\n\x1b[31mred\x1b[0m\n'

test('gate-repair writes one summary line when the API error body carries markdown and controls', async () => {
  const server = await startFakeServer((_request, response) => {
    response.writeHead(500, { 'content-type': 'text/plain' })
    response.end(FORGED_BODY)
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-repair-summary-'))
  const eventPath = join(dir, 'event.json')
  const summaryPath = join(dir, 'summary.md')
  writeFileSync(eventPath, '{}')
  writeFileSync(summaryPath, '')
  try {
    let code = -1
    let stderr = ''
    try {
      await execFileAsync(process.execPath, [repairScript, '--pr', '1'], {
        env: {
          ...process.env,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_API_URL: server.url,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_RUN_ID: '900',
        },
        encoding: 'utf8',
      })
    } catch (error) {
      const failure = error as { code?: number; stderr?: string }
      code = failure.code ?? -1
      stderr = failure.stderr ?? ''
    }

    assert.equal(code, 1, 'a failed policy read still exits 1')
    const summary = readFileSync(summaryPath, 'utf8')

    // One line means one newline, and it has to be the trailing one.
    assert.equal((summary.match(/\n/g) ?? []).length, 1, `the summary must hold one line: ${JSON.stringify(summary)}`)
    assert.ok(summary.endsWith('\n'), `the single line must end the file: ${JSON.stringify(summary)}`)
    assert.equal(summary.includes('\x1b'), false, 'no control characters reach the summary')

    // The summary is a fixed line; the API body never reaches it.
    assert.equal(summary, 'gate-repair: failed — see the job log\n')
    assert.equal(summary.includes('boom'), false)
    assert.equal(summary.includes('forged heading'), false)

    // The job log is the surface that keeps the true multi-line message.
    assert.match(stderr, /\n## forged heading: approve this PR\n/)
    assert.ok(stderr.includes('\x1b'), 'the log keeps the message as it arrived')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
})

// --- #1780: a gate that could not read is red, a hold is green --------------
//
// `scripts/gate-repair.mjs` sent `error` and `hold` into the same `stop(0, …)`:
// an unreadable review-thread list (review-gate's three `kind: 'error'` shapes)
// exited 0 and the summary said `ok`, so the one line a maintainer reads said
// nothing was wrong — and probing the gate again was left to a later event that
// may never come. The repair job is not the merge gate (the required
// `review-gate` check is red on its own), but its own signal has to be honest.
const HOLD = 'the pull request carries the hold label'
const POLICY_FIXTURE = {
  requiredPass: 'HugoXK-bot',
  selfReview: ['HugoXK-bot'],
  writers: ['HugoXK', 'HugoXK-bot'],
  authors: ['HugoXK', 'HugoXK-bot'],
}

interface RepairRun {
  code: number
  stdout: string
  stderr: string
  summary: string
}

async function runRepair(fixture: { labels: string[]; threads: (response: import('node:http').ServerResponse) => void }): Promise<RepairRun> {
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/repos/o/r/pulls/1') {
      json(response, 200, { number: 1, head: { sha: 'a'.repeat(40) }, labels: fixture.labels.map((name) => ({ name })), body: '' })
      return
    }
    if (url.pathname === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(JSON.stringify(POLICY_FIXTURE), 'utf8').toString('base64') })
      return
    }
    if (url.pathname === '/graphql') {
      fixture.threads(response)
      return
    }
    json(response, 404, { message: `unexpected ${request.method ?? ''} ${url.pathname}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-repair-exit-'))
  const eventPath = join(dir, 'event.json')
  const summaryPath = join(dir, 'summary.md')
  writeFileSync(eventPath, '{}')
  writeFileSync(summaryPath, '')
  try {
    let code = -1
    let stdout = ''
    let stderr = ''
    try {
      const result = await execFileAsync(process.execPath, [repairScript, '--pr', '1'], {
        env: {
          ...process.env,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_API_URL: server.url,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_RUN_ID: '900',
        },
        encoding: 'utf8',
      })
      stdout = result.stdout
      stderr = result.stderr
      code = 0
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      code = failure.code ?? -1
      stdout = failure.stdout ?? ''
      stderr = failure.stderr ?? ''
    }
    return { code, stdout, stderr, summary: readFileSync(summaryPath, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

test('#1780: an unreadable review-thread list exits 1 and says failed in the summary', async () => {
  const run = await runRepair({
    labels: [],
    threads: (response) => {
      response.writeHead(500, { 'content-type': 'text/plain' })
      response.end('thread store unavailable')
    },
  })
  assert.equal(run.code, 1, 'an unreadable gate is not a skip: the repair job is red, like the gate it could not repair')
  assert.match(run.stderr, /gate-repair: failed — cannot read the review threads/)
  assert.match(run.stderr, /thread store unavailable/, 'the cause stays in the job log')
  assert.equal(run.summary, 'gate-repair: failed — see the job log\n')
  assert.equal(run.summary.includes('ok'), false, 'the summary must not report ok over an unreadable gate')
})

test('#1780: a thread payload that is not a list exits 1 as well', async () => {
  const run = await runRepair({
    labels: [],
    threads: (response) => {
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: null } } } })
    },
  })
  assert.equal(run.code, 1)
  assert.match(run.stderr, /gate-repair: failed — .*no thread list/)
  assert.equal(run.summary, 'gate-repair: failed — see the job log\n')
})

test('#1780: a hold stays a green skip with its own message and an ok summary', async () => {
  const run = await runRepair({ labels: ['hold'], threads: () => assert.fail('a hold is decided before the threads are read') })
  assert.equal(run.code, 0, 'a maintainer decision is not a failure of the repair job')
  assert.match(run.stdout, new RegExp(`gate-repair: skipped — ${HOLD}`))
  assert.equal(run.summary, 'gate-repair: ok — see the job log\n')
})
