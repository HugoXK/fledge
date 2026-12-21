import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import test from 'node:test'

import { BRIDGE_SESSION_ID, BRIDGE_TOKEN, freePort, startBridge, startFakeServer, writeDshLog } from './helpers.js'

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
type DshReply = { status: number; body?: unknown; text?: string; headers?: Record<string, string> }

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
      const text = answer.text ?? JSON.stringify(answer.body)
      response
        .writeHead(answer.status, {
          'content-type': 'application/json',
          ...answer.headers,
          'content-length': String(Buffer.byteLength(text)),
        })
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

async function startupFailure(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bridge-startup-'))
  const logPath = join(dir, 'dsh-web.log')
  writeDshLog(logPath, 'startup-token')
  const child = spawn(process.execPath, [join(process.cwd(), 'bridge/flybot-bridge.mjs')], {
    env: {
      ...process.env,
      BRIDGE_PORT: String(port),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_TOKEN,
      FLYBOT_CHAT_SESSION_ID: BRIDGE_SESSION_ID,
      FLYBOT_WEB: 'http://127.0.0.1:1',
      FLYBOT_LOG: logPath,
      MODEL_PROXY_PORT: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  try {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return { code: child.exitCode, stderr }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`)
        if (response.ok) {
          throw new Error(`the bridge started despite invalid env: ${stderr.slice(-400)}`)
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('the bridge started despite')) throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`the bridge neither started nor exited: ${stderr.slice(-400)}`)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}

async function withProxyBridge(
  body: (context: {
    port: number
    proxyPort: number
    calls: DshCall[]
    gatewayAuth: string[]
    stdout: () => string
    gatewayToken: string
    proxyKey: string
  }) => Promise<void>,
  reply: (call: DshCall) => DshReply,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bridge-proxy-'))
  const logPath = join(dir, 'dsh-web.log')
  writeDshLog(logPath, 'proxy-token')
  const dsh = await fakeDsh(reply)
  const gatewayAuth: string[] = []
  const gateway = await startFakeServer((request, response) => {
    gatewayAuth.push(String(request.headers.authorization ?? ''))
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
  })
  const proxyPort = await freePort()
  const gatewayToken = ['gateway', 'static', 'token', '0123456789'].join('-')
  const proxyKey = ['model', 'proxy', 'key', '9876543210'].join('-')
  let child: ChildProcess | undefined
  try {
    const bridge = await startBridge({
      web: dsh.url,
      log: logPath,
      env: {
        MODEL_PROXY_PORT: String(proxyPort),
        FLEDGE_GATEWAY_ORIGIN: gateway.url,
        FLEDGE_GATEWAY_TOKEN: gatewayToken,
        MODEL_PROXY_KEY: proxyKey,
      },
    })
    child = bridge.child
    const deadline = Date.now() + 10_000
    let ready = false
    while (Date.now() < deadline) {
      try {
        const health = await fetch(`http://127.0.0.1:${proxyPort}/healthz`)
        if (health.ok) {
          ready = true
          break
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(ready, 'the model proxy answered /healthz')
    await body({ port: bridge.port, proxyPort, calls: dsh.calls, gatewayAuth, stdout: bridge.stdout, gatewayToken, proxyKey })
  } finally {
    child?.kill('SIGKILL')
    await dsh.close()
    await gateway.close()
  }
}

function postProxy(proxyPort: number, proxyKey: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${proxyKey}` },
    body: JSON.stringify({ model: 'a-model', messages: [] }),
  })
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

// #2074: null parsed from a valid JSON body makes the handler dereference null
// outside any catch; the rejected promise terminates the bridge. A non-object
// JSON value must answer 400 before any field read and keep the process alive.
test('#2074 non-object JSON bodies answer 400 on /run, /dsh and /job-done and keep the bridge alive', async () => {
  await withBridge(async ({ port, calls }) => {
    for (const [path, body] of [['/run', 'null'], ['/dsh', 'null'], ['/job-done', 'null']] as const) {
      const response = await postJson(port, path, body)
      assert.equal(response.status, 400, `${path} null is refused`)
      const parsed = (await response.json()) as { error: string }
      assert.equal(typeof parsed.error, 'string')
      assert.ok(parsed.error.length > 0)
    }
    for (const [path, body] of [['/run', '[]'], ['/dsh', '5'], ['/job-done', '"x"']] as const) {
      const response = await postJson(port, path, body)
      assert.equal(response.status, 400, `${path} non-object is refused`)
      const parsed = (await response.json()) as { error: string }
      assert.match(parsed.error, /JSON object|required/)
    }
    const health = await fetch(bridgeUrl(port, '/healthz'))
    assert.equal(health.status, 200, 'the bridge stays alive after non-object bodies')
    assert.equal(calls.length, 0, 'no DSH call for a non-object body')
  })
})

// #2075: the four numeric env values were implicit Number() coercions, so a
// typo disabled a body cap or crashed listen() with a RangeError. Startup must
// refuse them with one stderr line naming the variable.
test('#2075 invalid numeric bridge env values exit 1 at startup and name the variable', async () => {
  const cases: Array<[string, string]> = [
    ['BRIDGE_PORT', 'abc'],
    ['BRIDGE_PORT', '70000'],
    ['BRIDGE_PORT', '1e3'],
    ['MODEL_PROXY_PORT', 'abc'],
    ['MODEL_PROXY_PORT', '70000'],
    ['MAX_PROMPT_BYTES', 'abc'],
    ['MAX_PROMPT_BYTES', '0'],
    ['MAX_PROMPT_BYTES', '-1'],
    ['MAX_PROXY_BODY', 'abc'],
    ['MAX_PROXY_BODY', '0'],
  ]
  for (const [name, value] of cases) {
    const result = await startupFailure({ [name]: value })
    assert.equal(result.code, 1, `${name}=${value} exits 1: ${result.stderr}`)
    assert.ok(result.stderr.includes(name), `${name}=${value} names the variable in stderr: ${result.stderr}`)
  }
})

test('#2075 valid numeric env boundaries still start the bridge', async () => {
  await withBridge(
    async ({ port }) => {
      const response = await fetch(bridgeUrl(port, '/healthz'))
      assert.equal(response.status, 200)
    },
    undefined,
    { MAX_PROMPT_BYTES: '8000', MAX_PROXY_BODY: '1024', MODEL_PROXY_PORT: '0' },
  )
})

// #2076: malformed skills/skillBundles were either a TypeError reported as
// "DSH did not accept the job" or silently dropped from the prompt. They are a
// request-shape refusal: 400 naming the field and index, before token binding.
test('#2076 malformed skills and skillBundles are refused with 400 before DSH or token binding', async () => {
  await withBridge(async ({ port, calls, stdout }) => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['skills', { skills: [null] }],
      ['skills', { skills: 'oops' }],
      ['skills[0]', { skills: [{ name: 'x' }] }],
      ['skills[0]', { skills: [{ name: 'x', description: 'd', path: 'p', bytes: -1 }] }],
      ['skillBundles', { skillBundleHash: 'abc', skillBundles: [null] }],
      ['skillBundles', { skillBundleHash: 'abc', skillBundles: 'oops' }],
      ['skillBundles[0]', { skillBundleHash: 'abc', skillBundles: [{ name: 'b', source: 'repo', state: 'verified' }] }],
    ]
    for (const [needle, override] of cases) {
      const response = await postJson(port, '/run', runJob(override))
      assert.equal(response.status, 400, `${needle} is refused: ${JSON.stringify(override)}`)
      const body = (await response.json()) as { error: string }
      assert.ok(body.error.includes(needle), `the error names ${needle}: ${body.error}`)
    }
    assert.equal(calls.length, 0, 'malformed lists never reach DSH')
    assert.equal(stdout().includes('"job-forwarded"'), false)
    assert.equal(stdout().includes('"job-failed"'), false)
    assert.equal(stdout().includes('"model-token-bound"'), false, 'a refused body binds no job token')
    const health = await fetch(bridgeUrl(port, '/healthz'))
    assert.equal(health.status, 200)
  })
})

test('#2076 valid skills and skillBundles still render into the prompt, and empty arrays stay legal', async () => {
  await withBridge(async ({ port, calls }) => {
    const response = await postJson(
      port,
      '/run',
      runJob({
        skills: [{ name: 'rel', description: 'Release notes', path: '.agents/skills/rel/SKILL.md', bytes: 10 }],
        skillBundleHash: 'bundle-hash',
        skillBundles: [{ name: 'b', source: 'repo', state: 'verified', contentHash: 'sha256:aa' }],
      }),
    )
    assert.equal(response.status, 202)
    const send = calls.find((call) => call.endpoint === 'send')
    assert.notEqual(send, undefined)
    const text = (send!.payload as { text: string }).text
    assert.ok(text.includes('Repository skills'))
    assert.ok(text.includes('- rel: Release notes (.agents/skills/rel/SKILL.md, 10 bytes)'))
    assert.ok(text.includes('Attested skill bundles (set bundle-hash)'))
    assert.ok(text.includes('- b from repo (verified, sha256 sha256:aa)'))

    calls.length = 0
    const empty = await postJson(port, '/run', runJob({ skills: [], skillBundles: [] }))
    assert.equal(empty.status, 202)
    const emptySend = calls.find((call) => call.endpoint === 'send')
    assert.notEqual(emptySend, undefined)
    const emptyText = (emptySend!.payload as { text: string }).text
    assert.equal(emptyText.includes('Repository skills'), false)
    assert.equal(emptyText.includes('Attested skill bundles'), false)
  })
})

// #2077: /run bound the job token before sendToBot; a failed dispatch left that
// token active, so the model proxy kept sending it to the gateway until expiry.
test('#2077 a failed /run dispatch clears the job token so the proxy uses the static token', async () => {
  let sends = 0
  await withProxyBridge(
    async ({ port, proxyPort, gatewayAuth, gatewayToken, proxyKey }) => {
      const failed = await postJson(
        port,
        '/run',
        runJob({ platform: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'a-model', token: 'job-failed-token' } }),
      )
      assert.equal(failed.status, 502)
      const failedBody = (await failed.json()) as { error: string; detail: string }
      assert.equal(failedBody.error, 'DSH did not accept the job')
      const afterFailure = await postProxy(proxyPort, proxyKey)
      assert.equal(afterFailure.status, 200)
      assert.equal(gatewayAuth.at(-1), `Bearer ${gatewayToken}`, 'a failed job token is not used by the proxy')

      const next = await postJson(
        port,
        '/run',
        runJob({ jobId: 'job_next', platform: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'a-model', token: '' } }),
      )
      assert.equal(next.status, 202)
      const afterNext = await postProxy(proxyPort, proxyKey)
      assert.equal(afterNext.status, 200)
      assert.equal(gatewayAuth.at(-1), `Bearer ${gatewayToken}`, 'a following static dispatch inherits no failed token')
    },
    () => {
      sends += 1
      return sends === 1 ? { status: 500, body: { error: { message: 'nope' } } } : { status: 200, body: { ok: true } }
    },
  )
})

test('#2077 a successful /run still binds the job token until /job-done', async () => {
  await withProxyBridge(
    async ({ port, proxyPort, gatewayAuth, gatewayToken, proxyKey }) => {
      const jobToken = 'job-ok-token'
      const run = await postJson(
        port,
        '/run',
        runJob({ platform: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'a-model', token: jobToken } }),
      )
      assert.equal(run.status, 202)
      const during = await postProxy(proxyPort, proxyKey)
      assert.equal(during.status, 200)
      assert.equal(gatewayAuth.at(-1), `Bearer ${jobToken}`)

      const done = await postJson(port, '/job-done', { jobId: 'job_contract' })
      assert.equal(done.status, 200)
      const after = await postProxy(proxyPort, proxyKey)
      assert.equal(after.status, 200)
      assert.equal(gatewayAuth.at(-1), `Bearer ${gatewayToken}`)
    },
    () => ({ status: 200, body: { ok: true } }),
  )
})

// #2078: a 200 HTML answer from DSH was accepted as a forwarded job, and a
// non-JSON /dsh 200 leaked a parser SyntaxError containing the response text.
test('#2078 non-JSON 2xx DSH answers are fixed upstream failures with no body fragment', async () => {
  const html = '<html><body>login page</body></html>'
  await withBridge(
    async ({ port, stdout }) => {
      const run = await postJson(port, '/run', runJob())
      assert.equal(run.status, 502)
      const runBody = (await run.json()) as { error: string; detail: string }
      assert.equal(runBody.error, 'DSH did not accept the job')
      assert.match(runBody.detail, /non-JSON/i)
      assert.equal(runBody.detail.includes('<html>'), false, 'no response fragment in the run detail')
      const failed = await logEvent(stdout, 'job-failed')
      assert.equal(String(failed.error).includes('<html>'), false)
      assert.equal(stdout().includes('"job-forwarded"'), false, 'a non-JSON 200 is never reported as forwarded')

      const dsh = await postJson(port, '/dsh', { endpoint: 'state', payload: {} })
      assert.equal(dsh.status, 502)
      const dshBody = (await dsh.json()) as { error: string }
      assert.match(dshBody.error, /non-JSON/i)
      assert.equal(dshBody.error.includes('<html>'), false)
      assert.equal(dshBody.error.includes('upstream'), false)
      const dshFailed = await logEvent(stdout, 'dsh-failed')
      assert.equal(String(dshFailed.error).includes('<html>'), false)
      assert.match(String(dshFailed.error), /non-JSON/i)
    },
    () => ({ status: 200, text: html, headers: { 'content-type': 'text/html' } }),
  )
})

test('#2078 a 2xx JSON value that is not an object is refused on both DSH paths', async () => {
  await withBridge(
    async ({ port }) => {
      const run = await postJson(port, '/run', runJob())
      assert.equal(run.status, 502)
      const runBody = (await run.json()) as { error: string; detail: string }
      assert.match(runBody.detail, /non-object/i)
      const dsh = await postJson(port, '/dsh', { endpoint: 'state', payload: {} })
      assert.equal(dsh.status, 502)
      const dshBody = (await dsh.json()) as { error: string }
      assert.match(dshBody.error, /non-object/i)
    },
    () => ({ status: 200, text: '[]', headers: { 'content-type': 'application/json' } }),
  )
})

test('#2078 valid JSON 2xx answers keep working and ok:false still refuses', async () => {
  const replies: DshReply[] = [
    { status: 200, body: { ok: true } },
    { status: 200, body: { state: 'x' } },
    { status: 200, body: { ok: false, error: 'budget' } },
    { status: 200, text: '' },
  ]
  let index = 0
  await withBridge(
    async ({ port }) => {
      const accepted = await postJson(port, '/run', runJob({ jobId: 'job_ok' }))
      assert.equal(accepted.status, 202)
      const state = await postJson(port, '/dsh', { endpoint: 'state', payload: {} })
      assert.equal(state.status, 200)
      assert.deepEqual(await state.json(), { state: 'x' })
      const refused = await postJson(port, '/run', runJob({ jobId: 'job_refused' }))
      assert.equal(refused.status, 502)
      const refusedBody = (await refused.json()) as { error: string; detail: string }
      assert.equal(refusedBody.error, 'DSH did not accept the job')
      assert.match(refusedBody.detail, /budget/)
      // #2078 leaves the empty-200 sendToBot decision to the Dev; this keeps the
      // pre-existing acceptance semantics and pins them so a later change is deliberate.
      const empty = await postJson(port, '/run', runJob({ jobId: 'job_empty' }))
      assert.equal(empty.status, 202)
    },
    () => replies[index++]!,
  )
})
