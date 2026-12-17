import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import test from 'node:test'

import { BRIDGE_SESSION_ID, BRIDGE_TOKEN, startBridge, startFakeServer, writeDshLog } from './helpers.js'

// #391: the bridge is a second process and nothing pinned its own HTTP surface.
// test/providerRefusal.test.ts proves the DSH refusal is relayed; this suite
// pins the status codes Fledge and an operator actually depend on, against the
// real bridge file and a fake DSH that answers `GET /?token=…` with a cookie and
// `POST /api/bot` with JSON — the two things bridge/flybot-bridge.mjs calls.
//
// The file lives at the repository root because `npm test` is
// `tsx --test test/*.test.ts`, a flat glob: a suite in a subdirectory would
// silently never run.

type DshCall = { endpoint: unknown; payload: Record<string, unknown> }
type DshReply = { status: number; body: unknown }

async function fakeDsh(
  reply: (call: DshCall) => DshReply = () => ({ status: 200, body: { ok: true } }),
): Promise<{ calls: DshCall[]; url: string; close: () => Promise<void> }> {
  const calls: DshCall[] = []
  const fake = await startFakeServer((request, response) => {
    if (request.method === 'GET') {
      response.writeHead(200, { 'set-cookie': 'dsh=ok; Path=/' }).end('ok')
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as DshCall
      calls.push(parsed)
      const answer = reply(parsed)
      const text = JSON.stringify(answer.body)
      response
        .writeHead(answer.status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
        .end(text)
    })
  })
  return { calls, url: fake.url, close: fake.close }
}

async function withBridge(
  body: (context: { port: number; calls: DshCall[]; stdout: () => string }) => Promise<void>,
  reply?: (call: DshCall) => DshReply,
  env?: Record<string, string>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bridge-contract-'))
  const logPath = join(dir, 'dsh-web.log')
  writeDshLog(logPath, 'contract-token')
  const dsh = await fakeDsh(reply)
  let child: ChildProcess | undefined
  try {
    const bridge = await startBridge({ web: dsh.url, log: logPath, ...(env === undefined ? {} : { env }) })
    child = bridge.child
    await body({ port: bridge.port, calls: dsh.calls, stdout: bridge.stdout })
  } finally {
    child?.kill('SIGKILL')
    await dsh.close()
  }
}

function bridgeUrl(port: number, path: string): string {
  return `http://127.0.0.1:${port}${path}`
}

function postJson(
  port: number,
  path: string,
  body: unknown,
  authorized = true,
  token = BRIDGE_TOKEN,
): Promise<Response> {
  return fetch(bridgeUrl(port, path), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorized ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

// The bridge writes each line with `console.log` before it answers, but the pipe
// delivers asynchronously, so read until the event shows up instead of assuming
// the write landed with the response.
async function logEvent(stdout: () => string, event: string, deadlineMs = 2_000): Promise<Record<string, unknown>> {
  const until = Date.now() + deadlineMs
  for (;;) {
    for (const line of stdout().split('\n')) {
      if (line === '') continue
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (parsed.event === event) return parsed
      } catch {
        // A half-delivered line; the next pass reads it whole.
      }
    }
    if (Date.now() >= until) throw new Error(`no ${event} line in the bridge log: ${stdout().slice(-400)}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function runJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'job_contract',
    kind: 'iterate',
    goal: 'fix one reproducible bug',
    upstream: { owner: 'o', name: 'r', defaultBranch: 'main' },
    fork: { owner: 'o', name: 'r', defaultBranch: 'main' },
    credentialUrl: 'http://127.0.0.1:9999/credential',
    credentialSecret: 'credential-secret',
    callbackUrl: 'http://127.0.0.1:9999/callback',
    callbackSecret: 'callback-secret',
    platform: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'a-model', token: 'flg_test' },
    ...overrides,
  }
}

// The repo's TS lib target predates `String.prototype.isWellFormed`; this is
// the same check (no lone surrogate) used by the #1931 prompt assertions.
function isWellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

test('/healthz answers the liveness body, which is also the proof the spawn worked', async () => {
  await withBridge(async ({ port }) => {
    const response = await fetch(bridgeUrl(port, '/healthz'))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, service: 'fledge-flybot-bridge', modelProxy: false })
  })
})

test('a dispatch without the shared token answers 401, and a wrong method or path answers 404', async () => {
  await withBridge(async ({ port }) => {
    const unauthorized = await postJson(port, '/run', runJob(), false)
    assert.equal(unauthorized.status, 401)
    assert.deepEqual(await unauthorized.json(), { error: 'unauthorized' })

    const wrongMethod = await fetch(bridgeUrl(port, '/run'))
    assert.equal(wrongMethod.status, 404, 'the bridge is POST-only apart from /healthz')

    const unknown = await postJson(port, '/nope', {})
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { error: 'not found' })
  })
})

test('a dispatch missing its required fields names them, and malformed JSON is not a size error', async () => {
  await withBridge(async ({ port }) => {
    const incomplete = await postJson(port, '/run', { jobId: 'j1' })
    assert.equal(incomplete.status, 400)
    assert.deepEqual(await incomplete.json(), { error: 'jobId, credentialUrl and callbackUrl are required' })

    const malformed = await postJson(port, '/run', '{not json')
    assert.equal(malformed.status, 400)
    assert.deepEqual(await malformed.json(), { error: 'invalid JSON' })
  })
})

test('an accepted dispatch answers 202 and the prompt carries the callback contract', async () => {
  await withBridge(async ({ port, calls }) => {
    const response = await postJson(port, '/run', runJob())
    assert.equal(response.status, 202)
    assert.deepEqual(await response.json(), { ok: true, accepted: true })

    const send = calls.find((call) => call.endpoint === 'send')
    assert.notEqual(send, undefined, 'the job reached DSH as a send')
    const payload = send!.payload as { sessionId: string; text: string }
    assert.equal(payload.sessionId, BRIDGE_SESSION_ID, 'an iterate job goes to the iterate session')
    assert.match(payload.text, /http:\/\/127\.0\.0\.1:9999\/callback/, 'the agent is told where to report')
    // Assembled from parts: a literal `Authorization: Bearer <secret>` in a
    // tracked file trips scripts/secret-scan.mjs (authorization-bearer), and this
    // is a fixture, not a credential.
    const expectedAuth = ['Authorization:', 'Bearer', 'callback-secret'].join(' ')
    assert.ok(payload.text.includes(expectedAuth), 'the callback secret is in the prompt')
    for (const key of ['status', 'branch', 'prUrl', 'issueUrl', 'reviewScore', 'summary', 'error']) {
      assert.match(payload.text, new RegExp(`"?${key}"?`), `the final-callback shape names ${key}`)
    }
  })
})

// #1930: triage is read-only in Fledge's own credential and callback contract,
// but the bridge normaliser sent kind 'triage' to 'iterate', so one prompt
// carried Mode: iterate, push/open-PR/create-issue/test-first rules and Fledge's
// triage instructions at the same time. The mode line and rules must agree.
test('#1930 a triage dispatch renders Mode: triage with read-only rules, not iterate rules', async () => {
  await withBridge(async ({ port, calls }) => {
    const response = await postJson(
      port,
      '/run',
      runJob({ kind: 'triage', instructions: 'Mode: triage. TRIAGE_MARKER. Do not write code.' }),
    )
    assert.equal(response.status, 202)
    const send = calls.find((call) => call.endpoint === 'send')
    assert.notEqual(send, undefined, 'the triage job reached DSH as a send')
    const payload = send!.payload as { sessionId: string; text: string }
    assert.match(payload.text, /^Mode: triage$/m, 'the mode line is triage')
    assert.doesNotMatch(payload.text, /^Mode: iterate$/m, 'triage is not rendered as iterate')
    for (const forbidden of [
      'Push the branch to',
      'open one pull request',
      'Create or reuse one issue',
      'Write a failing test first',
    ]) {
      assert.equal(payload.text.includes(forbidden), false, `triage prompt must not carry the iterate rule "${forbidden}"`)
    }
    assert.ok(payload.text.includes('TRIAGE_MARKER'), 'the job instructions are preserved verbatim')
    assert.ok(payload.text.includes('http://127.0.0.1:9999/callback'), 'the callback URL is preserved')
  })
})

test('#1930 a discover dispatch keeps its own read-only rules', async () => {
  await withBridge(async ({ port, calls }) => {
    const response = await postJson(port, '/run', runJob({ kind: 'discover' }))
    assert.equal(response.status, 202)
    const send = calls.find((call) => call.endpoint === 'send')
    assert.notEqual(send, undefined)
    const payload = send!.payload as { sessionId: string; text: string }
    assert.match(payload.text, /^Mode: discover$/m)
    assert.ok(payload.text.includes('Do not write code, create a branch, push, open a PR or change settings.'))
    assert.equal(payload.text.includes('Push the branch to'), false, 'discover never pushes a branch')
  })
})

test('a DSH refusal answers 502 and a token in its answer comes back redacted', async () => {
  // Assembled from parts on purpose: a literal `github_pat_…` in the tree makes
  // the secret scanner red for a fixture that is not a secret.
  const leaked = ['github', 'pat', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
  await withBridge(
    async ({ port, stdout }) => {
      const response = await postJson(port, '/run', runJob())
      assert.equal(response.status, 502)
      const body = (await response.json()) as { error: string; detail: string }
      assert.equal(body.error, 'DSH did not accept the job')
      assert.match(body.detail, /\[redacted-github-token\]/)
      assert.doesNotMatch(body.detail, /github_pat_/, 'the bridge never relays a token it was shown')
      const logged = await logEvent(stdout, 'job-failed')
      assert.match(String(logged.error), /\[redacted-github-token\]/, 'the log line is redacted too, not just the answer')
      assert.ok(!stdout().includes(leaked), 'the raw token never reaches the log')
    },
    () => ({ status: 500, body: { error: { message: `refused: leaked ${leaked} in the answer` } } }),
  )
})

test('the /dsh proxy answers the DSH body and requires an endpoint', async () => {
  await withBridge(
    async ({ port }) => {
      const state = await postJson(port, '/dsh', { endpoint: 'state', payload: {} })
      assert.equal(state.status, 200)
      assert.deepEqual(await state.json(), { value: { bots: [] } })

      const missing = await postJson(port, '/dsh', {})
      assert.equal(missing.status, 400)
      assert.deepEqual(await missing.json(), { error: 'endpoint required' })
    },
    (call) => ({ status: 200, body: call.endpoint === 'state' ? { value: { bots: [] } } : { ok: true } }),
  )
})

// Red at main 37f4ac99: readBody destroyed the socket on the limit, the handler
// took its JSON-parse branch and wrote 400 to a dead connection, so this case
// failed on a fetch/socket error rather than on a status.
test('a body over the limit answers 413 instead of a destroyed socket', async () => {
  await withBridge(async ({ port }) => {
    const oversized = JSON.stringify({ ...runJob(), padding: 'x'.repeat(33 * 1024) })
    const response = await postJson(port, '/run', oversized)
    assert.equal(response.status, 413, 'an oversized dispatch is a size refusal, not a parse error')
    assert.deepEqual(await response.json(), { error: 'body too large' })
  })
})

// #1525: the bridge had its own four-pattern redactor, so a `gho_`, a JWT, a
// `flg_` or a bare BRIDGE_TOKEN reached the FlyBot host's log. The module test
// pins each rule; this one proves the bridge actually runs it, on the log line
// as well as on the 502 body.
test('every shape reaches the shared recogniser on the /dsh failure path', async () => {
  // Assembled from parts: a literal token in a tracked file trips
  // scripts/secret-scan.mjs, and these are fixtures, not credentials.
  const samples: Array<[string, string]> = [
    [['ghp', '_', 'a'.repeat(30)].join(''), '[redacted-github-token]'],
    [['gho', '_', 'b'.repeat(30)].join(''), '[redacted-github-token]'],
    [['github', '_pat_', 'c'.repeat(30)].join(''), '[redacted-github-token]'],
    [['eyJhbGciOi', 'eyJzdWIiOiIx', 'SflKxwRJSM'].join('.'), '[redacted-jwt]'],
    [['sk', '-', 'd'.repeat(20)].join(''), '[redacted-api-key]'],
    [['flg', '_', 'e'.repeat(30)].join(''), '[redacted-fledge-token]'],
    [['AKIA', 'A'.repeat(16)].join(''), '[redacted-aws-key]'],
    [['AIza', 'f'.repeat(35)].join(''), '[redacted-google-key]'],
    [['Bear', 'er abcdefghijklmnop'].join(''), '[redacted]'],
    [['https://user', ':hunter2hunter2@', 'fledge.invalid/repo.git'].join(''), '[redacted-credentials]'],
    [['pass', 'word=longpass'].join(''), '[redacted]'],
    [['-----BEGIN RSA PRIVATE', ' KEY-----MIIEow-----END RSA PRIVATE', ' KEY-----'].join(''), '[redacted-private-key]'],
  ]
  let next = 0
  await withBridge(
    async ({ port, stdout }) => {
      for (const [raw, placeholder] of samples) {
        const response = await postJson(port, '/dsh', { endpoint: 'state', payload: {} })
        assert.equal(response.status, 502)
        const body = (await response.json()) as { error: string }
        assert.equal(body.error.split(raw).length, 1, 'the answer never relays the value it was shown')
        assert.ok(body.error.includes(placeholder), `the answer names ${placeholder}`)
      }
      // One line per request, so read them all: a single line would only prove
      // the first sample was redacted.
      const until = Date.now() + 2_000
      let lines: string[] = []
      for (;;) {
        lines = stdout()
          .split('\n')
          .filter((line) => line.includes('"dsh-failed"'))
        if (lines.length >= samples.length || Date.now() >= until) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.equal(lines.length, samples.length, 'every refused call left one log line')
      const text = lines.join('\n')
      for (const [raw] of samples) {
        assert.equal(text.split(raw).length, 1, 'the raw value never reaches the log line')
      }
      for (const [, placeholder] of samples) {
        assert.ok(text.includes(placeholder), `the log line names ${placeholder}`)
      }
    },
    () => {
      const sample = samples[next++ % samples.length]!
      return { status: 500, body: { error: { message: `refused: ${sample[0]}` } } }
    },
  )
})

// #1536 review B1: a request-controlled field other than `error` reached the log
// raw. `endpoint` is taken from the dispatch body and `jobId` from the job
// payload, so redacting only the strings a call site wraps leaves the writer
// open; this pins the writer itself, where the fix lives.
test('#1536 the log writer redacts request-controlled fields, not only error', async () => {
  const literal = ['ghp', '_', 'z'.repeat(36)].join('')
  await withBridge(
    async ({ port, stdout }) => {
      const response = await postJson(port, '/dsh', { endpoint: literal, payload: {} })
      assert.equal(response.status, 502)
      const line = await logEvent(stdout, 'dsh-failed')
      assert.equal(line.endpoint, '[redacted-github-token]', 'the field keeps its key when the value is a secret')
      const text = JSON.stringify(line)
      assert.equal(text.split(literal).length, 1, 'the raw endpoint never reaches the log line')
    },
    (call) => ({ status: 500, body: { error: { message: `refused ${String(call.endpoint)}` } } }),
  )
})

// #1525 AC2: the three values registered by value have no shape any pattern can
// recognise, so the proof has to run on the bridge path — the 502 body, the
// job-failed detail and the log line — not only in the module that implements
// the rule. The BRIDGE_TOKEN below is 43 base64url characters including `-` and
// `_`, which is exactly what a single regex rule cannot assume.
test('the bridge redacts the three registered secrets on both failure paths', async () => {
  const literal = ['A'.repeat(30), '-', '_', 'B'.repeat(11)].join('')
  const gatewayToken = ['gate', 'way-token', '0123456789'].join('-')
  const proxyKey = ['model', 'proxy-key', '9876543210'].join('-')
  let calls = 0
  await withBridge(
    async ({ port, stdout }) => {
      const dsh = await postJson(port, '/dsh', { endpoint: 'state', payload: {} }, true, literal)
      assert.equal(dsh.status, 502)
      const dshBody = (await dsh.json()) as { error: string }
      assert.equal(dshBody.error.includes(literal), false, 'the 502 body never relays the bridge token')
      assert.ok(dshBody.error.includes('[redacted-secret]'), 'the 502 body names the literal rule')

      const run = await postJson(port, '/run', runJob(), true, literal)
      assert.equal(run.status, 502)
      const runBody = (await run.json()) as { error: string; detail: string }
      assert.equal(runBody.detail.includes(literal), false, 'the detail never relays the bridge token')
      assert.ok(runBody.detail.includes('[redacted-secret]'), 'the detail names the literal rule')

      const until = Date.now() + 2_000
      let lines: string[] = []
      for (;;) {
        lines = stdout()
          .split('\n')
          .filter((line) => line.includes('"dsh-failed"') || line.includes('"job-failed"'))
        if (lines.length >= 2 || Date.now() >= until) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.equal(lines.length, 2, 'each refused call left one log line')
      const text = lines.join('\n')
      for (const secret of [literal, gatewayToken, proxyKey]) {
        assert.equal(text.includes(secret), false, 'no registered secret reaches the log line')
      }
      assert.ok(text.includes('[redacted-secret]'), 'the log line names the literal rule')
    },
    () => {
      calls += 1
      return { status: 500, body: { error: { message: `refused ${literal} ${gatewayToken} ${proxyKey} (call ${calls})` } } }
    },
    { BRIDGE_TOKEN: literal, FLEDGE_GATEWAY_TOKEN: gatewayToken, MODEL_PROXY_KEY: proxyKey },
  )
})

// #1931: MAX_PROMPT_BYTES is a UTF-8 byte budget, but buildText sliced UTF-16
// units of the assembled prompt: a CJK prompt slipped past the byte cap, and the
// Chief wrapper pushed the tail of job.instructions (the callback contract) off
// the end. An over-budget prompt must be refused before DSH sees it, never
// silently cut; an in-budget prompt is passed through whole.
test('#1931 an over-budget Chief prompt is refused or fits whole, never losing the instructions tail', async () => {
  const marker = 'END_OF_INSTRUCTIONS_MARKER'
  await withBridge(
    async ({ port, calls }) => {
      const baseline = await postJson(port, '/run', runJob({ kind: 'plan', instructions: '' }))
      assert.equal(baseline.status, 202)
      const baselineSend = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(baselineSend, undefined)
      const baselineBytes = Buffer.byteLength((baselineSend!.payload as { text: string }).text, 'utf8')
      calls.length = 0

      const pad = 7800 - baselineBytes - marker.length
      assert.ok(pad > 0, 'the plain plan prompt leaves room for the test instructions')
      const instructions = 'x'.repeat(pad) + marker
      const response = await postJson(
        port,
        '/run',
        runJob({ kind: 'plan', instructions, dispatchRole: 'chief', leadName: 'X Lead' }),
      )
      if (response.status === 202) {
        const send = calls.find((call) => call.endpoint === 'send')
        assert.notEqual(send, undefined, 'an accepted dispatch reached DSH')
        const text = (send!.payload as { text: string }).text
        assert.ok(text.includes(marker), 'the instructions marker survives the Chief wrapper')
        assert.ok(text.includes('You are the Chief.'), 'the Chief wrapper is present')
        assert.ok(Buffer.byteLength(text, 'utf8') <= 8000, 'the assembled prompt fits MAX_PROMPT_BYTES')
      } else {
        assert.equal(response.status, 413, 'an over-budget prompt is a size refusal')
        assert.deepEqual(await response.json(), { error: 'prompt too large' })
        assert.equal(calls.some((call) => call.endpoint === 'send'), false, 'a refused dispatch never reaches DSH')
      }
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000' },
  )
})

test('#1931 an in-budget Chief prompt keeps the full instructions and the Chief wrapper', async () => {
  const marker = 'CHIEF_IN_BUDGET_MARKER'
  await withBridge(
    async ({ port, calls }) => {
      const baseline = await postJson(port, '/run', runJob({ kind: 'plan', instructions: '' }))
      assert.equal(baseline.status, 202)
      const baselineSend = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(baselineSend, undefined)
      const baselineBytes = Buffer.byteLength((baselineSend!.payload as { text: string }).text, 'utf8')
      calls.length = 0

      const pad = 6500 - baselineBytes - marker.length
      const instructions = 'y'.repeat(pad) + marker
      const response = await postJson(
        port,
        '/run',
        runJob({ kind: 'plan', instructions, dispatchRole: 'chief', leadName: 'X Lead' }),
      )
      assert.equal(response.status, 202, 'a Chief prompt that fits 8000 bytes is accepted')
      const send = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(send, undefined)
      const text = (send!.payload as { text: string }).text
      assert.ok(text.includes('You are the Chief.'), 'the Chief wrapper is present')
      assert.ok(text.includes(marker), 'the instructions tail survives intact')
      assert.ok(Buffer.byteLength(text, 'utf8') <= 8000, 'the assembled prompt fits MAX_PROMPT_BYTES')
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000' },
  )
})

test('#1931 a plain prompt within the budget is passed through unchanged', async () => {
  const marker = 'PLAIN_END_MARKER'
  await withBridge(
    async ({ port, calls }) => {
      const baseline = await postJson(port, '/run', runJob({ kind: 'plan', instructions: '' }))
      assert.equal(baseline.status, 202)
      const baselineSend = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(baselineSend, undefined)
      const baselineBytes = Buffer.byteLength((baselineSend!.payload as { text: string }).text, 'utf8')
      calls.length = 0

      const pad = 7800 - baselineBytes - marker.length
      const instructions = 'x'.repeat(pad) + marker
      const response = await postJson(port, '/run', runJob({ kind: 'plan', instructions }))
      assert.equal(response.status, 202)
      const send = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(send, undefined)
      const text = (send!.payload as { text: string }).text
      assert.ok(text.includes(marker), 'the instructions tail is preserved')
      assert.equal(
        Buffer.byteLength(text, 'utf8'),
        baselineBytes + Buffer.byteLength(instructions, 'utf8'),
        'an in-budget prompt is passed through unchanged',
      )
      assert.ok(Buffer.byteLength(text, 'utf8') <= 8000)
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000' },
  )
})

test('#1931 an over-budget plain prompt is refused instead of sliced', async () => {
  const marker = 'OVER_BUDGET_MARKER'
  await withBridge(
    async ({ port, calls }) => {
      const baseline = await postJson(port, '/run', runJob({ kind: 'plan', instructions: '' }))
      assert.equal(baseline.status, 202)
      const baselineSend = calls.find((call) => call.endpoint === 'send')
      assert.notEqual(baselineSend, undefined)
      const baselineBytes = Buffer.byteLength((baselineSend!.payload as { text: string }).text, 'utf8')
      calls.length = 0

      const pad = 8200 - baselineBytes - marker.length
      const instructions = 'z'.repeat(pad) + marker
      const job = runJob({ kind: 'plan', instructions })
      assert.ok(Buffer.byteLength(JSON.stringify(job), 'utf8') < 8000, 'the request body itself fits the inbound limit')
      const response = await postJson(port, '/run', job)
      assert.equal(response.status, 413)
      assert.deepEqual(await response.json(), { error: 'prompt too large' })
      assert.equal(calls.some((call) => call.endpoint === 'send'), false, 'a refused dispatch never reaches DSH')
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000' },
  )
})

test('#1931 a multibyte prompt over the byte budget is refused or fits the byte cap and stays well-formed', async () => {
  const marker = 'CJK_END_MARKER'
  const instructions = '界'.repeat(2000) + marker
  await withBridge(
    async ({ port, calls }) => {
      const job = runJob({ kind: 'plan', instructions })
      assert.ok(Buffer.byteLength(JSON.stringify(job), 'utf8') < 8000, 'the request body itself fits the inbound limit')
      const response = await postJson(port, '/run', job)
      if (response.status === 202) {
        const send = calls.find((call) => call.endpoint === 'send')
        assert.notEqual(send, undefined)
        const text = (send!.payload as { text: string }).text
        assert.ok(isWellFormed(text), 'no lone surrogate is sent to DSH')
        assert.ok(Buffer.byteLength(text, 'utf8') <= 8000, 'the prompt stays within the UTF-8 byte cap')
        assert.ok(text.includes(marker), 'the instructions tail survives')
      } else {
        assert.equal(response.status, 413)
        assert.deepEqual(await response.json(), { error: 'prompt too large' })
        assert.equal(calls.some((call) => call.endpoint === 'send'), false, 'a refused dispatch never reaches DSH')
      }
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000' },
  )
})
