import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from '../src/db.js'
import { InstanceManager } from '../src/flybot/instances.js'
import { PLAYBOOK_VERSION, playbookFingerprint } from '../src/flybot/playbook.js'
import { FlyBotRunner } from '../src/jobs/flybot.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner, RunnerContext } from '../src/jobs/runner.js'
import { configureOtel, flushOtel, jobTraceId, parseTraceparent, traceparentOf, startSpan } from '../src/lib/otel.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { BRIDGE_TOKEN, makeUser, MemoryMailer, readBody, startBridge, startFakeServer, testConfig, writeDshLog } from './helpers.js'

// #1408: the bridge runs on another host, so the only thing that can join its
// work to the job is the W3C trace context in the dispatch header. These tests
// pin the three shapes that matter: a well-formed header whose trace id is the
// job span's, a bridge that answers with no context (still a success), and a
// header from outside that does not parse (dropped, never thrown on).

const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(0[01])$/

interface OtlpSpan {
  traceId: string
  spanId: string
  name: string
  status: { code: number }
  attributes: Array<{ key: string; value: { stringValue?: string } }>
}

function attributeOf(span: OtlpSpan, key: string): string | undefined {
  return span.attributes.find((entry) => entry.key === key)?.value.stringValue
}

async function capturedDispatchContext(): Promise<RunnerContext> {
  const config = testConfig({ flybot: { ...testConfig().flybot, instanceImage: 'image' } })
  const store = new Store(':memory:')
  const contexts: RunnerContext[] = []
  const runner: Runner = { name: 'capture', async run(context) { contexts.push(context); return { status: 'running' } } }
  const jobs = new Jobs(store, config, runner, new MemoryMailer(), new InstanceManager(store, config))
  try {
    const user = makeUser(store, { login: 'trace-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_trace', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: true })
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/trace', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: 2, model_port: 3, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'chief-1',
      team_json: JSON.stringify({ chief: 'chief-1', lead: 'lead-1', product: 'p', test: 't', security: 's', reviewer: 'reviewer-1', dev1: 'd1', dev2: 'd2', reviewerScope: 'upstream', team: 'Repo', playbook: PLAYBOOK_VERSION, playbookHash: playbookFingerprint('') }),
      bridge_token_enc: encryptSecret('bridge-token', config.tokenEncryptionKey), bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    const enqueued = await jobs.enqueue(repo, 'manual')
    assert.equal(enqueued.ok, true)
    const context = contexts[0]
    assert.ok(context, 'the service hands the runner a context')
    return context
  } finally {
    store.close()
  }
}

function withUrl(context: RunnerContext, url: string): RunnerContext {
  return { ...context, flybot: { ...context.flybot!, url, token: 'bridge-token' } }
}

test('a traceparent is built from a span and refused when any field is not one', () => {
  configureOtel({ endpoint: '' })
  const off = startSpan('x')
  assert.equal(traceparentOf(off), `00-${off.traceId}-${off.spanId}-00`, 'an unsampled span says 00')
  configureOtel({ endpoint: 'http://127.0.0.1:4318' })
  const on = startSpan('y')
  assert.equal(traceparentOf(on), `00-${on.traceId}-${on.spanId}-01`, 'a sampled span says 01')
  configureOtel({ endpoint: '' })

  assert.deepEqual(parseTraceparent(traceparentOf(on)), { traceId: on.traceId, spanId: on.spanId, sampled: true })
  assert.equal(parseTraceparent('00-' + '0'.repeat(32) + '-' + '1'.repeat(16) + '-01'), null, 'an all-zero trace id is invalid')
  assert.equal(parseTraceparent('00-' + '1'.repeat(32) + '-' + '0'.repeat(16) + '-01'), null, 'an all-zero span id is invalid')
  assert.equal(parseTraceparent('ff-' + '1'.repeat(32) + '-' + '1'.repeat(16) + '-01'), null, 'version ff is reserved')
  assert.equal(parseTraceparent('0-' + '1'.repeat(32) + '-' + '1'.repeat(16) + '-01'), null, 'a one-digit version is not the format')
  assert.equal(parseTraceparent('traceparent: 00-' + '1'.repeat(32) + '-' + '1'.repeat(16) + '-01'), null, 'a header name is not a value')
  assert.equal(parseTraceparent(''), null)
  assert.equal(parseTraceparent(undefined), null)
})

test('the dispatch carries the job trace id and a context-less answer still ends OK', async () => {
  const seen: Array<string | undefined> = []
  const bridge = await startFakeServer((request, response) => {
    seen.push(typeof request.headers.traceparent === 'string' ? request.headers.traceparent : undefined)
    void readBody(request).then(() => {
      response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}')
    })
  })
  const exported: string[] = []
  const collector = await startFakeServer((request, response) => {
    void readBody(request).then((body) => {
      exported.push(body.toString('utf8'))
      response.writeHead(200).end('{}')
    })
  })
  configureOtel({ endpoint: collector.url })
  try {
    const context = await capturedDispatchContext()
    const url = `${bridge.url}/run`
    await new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl: url, bridgeToken: 'test' } })).run(withUrl(context, url))
    await flushOtel()

    const header = seen.at(-1)
    const parsed = parseTraceparent(header)
    assert.ok(parsed, `the dispatch carries a well-formed traceparent: ${String(header)}`)
    assert.match(String(header), TRACE, 'the header keeps the W3C shape')

    const spans = exported.flatMap((text) => (JSON.parse(text) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans)
    const dispatch = spans.find((span) => span.name === 'bridge.dispatch')
    assert.ok(dispatch, `the dispatch span was exported: ${JSON.stringify(spans.map((span) => span.name))}`)
    assert.equal(parsed.traceId, dispatch.traceId, 'the header names the same trace as the span it belongs to')
    assert.equal(parsed.traceId, jobTraceId(context.job.id), 'the trace id is the one the job id derives')
    assert.equal(dispatch.status.code, 1, 'a bridge that answers no context is not a failure')
    assert.equal(attributeOf(dispatch, 'fledge.bridge.span_id'), undefined, 'no bridge span is invented when none came back')
  } finally {
    configureOtel({ endpoint: '' })
    await bridge.close()
    await collector.close()
  }
})

test('a returned context joins the trace, and one that does not parse is dropped without failing the job', async () => {
  const answers = [
    () => ({
      status: 202,
      headers: { 'content-type': 'application/json', traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` },
      body: '{"ok":true,"accepted":true}',
    }),
    () => ({ status: 202, headers: { 'content-type': 'application/json', traceparent: 'not a traceparent' }, body: '{"ok":true,"accepted":true}' }),
    () => ({ status: 202, headers: { 'content-type': 'application/json', traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }, body: '{"ok":true,"accepted":true}' }),
  ]
  let index = 0
  const bridge = await startFakeServer((request, response) => {
    const answer = answers[Math.min(index, answers.length - 1)]!
    index += 1
    void readBody(request).then(() => {
      response.writeHead(answer().status, answer().headers).end(answer().body)
    })
  })
  const exported: string[] = []
  const collector = await startFakeServer((request, response) => {
    void readBody(request).then((body) => {
      exported.push(body.toString('utf8'))
      response.writeHead(200).end('{}')
    })
  })
  configureOtel({ endpoint: collector.url })
  try {
    const context = await capturedDispatchContext()
    const url = `${bridge.url}/run`
    const runner = new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl: url, bridgeToken: 'test' } }))
    await runner.run(withUrl(context, url)) // a foreign trace id: dropped
    await runner.run(withUrl(context, url)) // malformed: dropped, no throw
    await flushOtel()
    const spans = exported.flatMap((text) => (JSON.parse(text) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans)
    const dispatch = spans.filter((span) => span.name === 'bridge.dispatch')
    assert.equal(dispatch.length, 2)
    for (const span of dispatch) {
      assert.equal(span.status.code, 1, 'a bridge answer that cannot be trusted may not fail the dispatch')
      assert.equal(attributeOf(span, 'fledge.bridge.span_id'), undefined, 'a context naming another trace is not joined')
    }
  } finally {
    configureOtel({ endpoint: '' })
    await bridge.close()
    await collector.close()
  }
})

test('the real bridge echoes a child of the context it received, and answers a malformed one exactly the same', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bridge-trace-'))
  const logPath = join(dir, 'dsh-web.log')
  writeDshLog(logPath, 'trace-token')
  const dsh = await startFakeServer((request, response) => {
    if (request.method === 'GET') {
      response.writeHead(200, { 'set-cookie': 'dsh=ok; Path=/' }).end('ok')
      return
    }
    void readBody(request).then(() => {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
  })
  const bridge = await startBridge({ web: dsh.url, log: logPath })
  try {
    const job = { jobId: 'job_trace', credentialUrl: 'http://127.0.0.1:9999/credential', callbackUrl: 'http://127.0.0.1:9999/callback', callbackSecret: 'callback-secret', kind: 'iterate' }
    const post = (traceparent?: string): Promise<Response> => fetch(`http://127.0.0.1:${bridge.port}/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Assembled so the tracked tree carries no literal token shape.
        authorization: ['Bearer', BRIDGE_TOKEN].join(' '),
        ...(traceparent === undefined ? {} : { traceparent }),
      },
      body: JSON.stringify(job),
    })

    const traceId = 'c'.repeat(32)
    const inbound = `00-${traceId}-${'d'.repeat(16)}-01`
    const answered = await post(inbound)
    assert.equal(answered.status, 202)
    const echoed = answered.headers.get('traceparent')
    const child = parseTraceparent(echoed)
    assert.ok(child, `the bridge answers with its own context: ${String(echoed)}`)
    assert.equal(child.traceId, traceId, 'the bridge joins the trace it was handed')
    assert.notEqual(child.spanId, 'd'.repeat(16), 'the bridge answers with its own span, not the caller’s')

    const malformed = await post('not a traceparent')
    assert.equal(malformed.status, 202, 'a malformed context may not refuse a dispatch')
    assert.equal(malformed.headers.get('traceparent'), null, 'nothing is echoed for a value that did not parse')

    const none = await post(undefined)
    assert.equal(none.status, 202, 'an old Fledge that sends no header keeps working')
    assert.equal(none.headers.get('traceparent'), null)
  } finally {
    bridge.child.kill('SIGKILL')
    await dsh.close()
  }
})

test('the dispatch records the echoed span id under the contract name', async () => {
  const bridge = await startFakeServer((request, response) => {
    const inbound = parseTraceparent(typeof request.headers.traceparent === 'string' ? request.headers.traceparent : undefined)
    void readBody(request).then(() => {
      response.writeHead(202, {
        'content-type': 'application/json',
        ...(inbound === null ? {} : { traceparent: `00-${inbound.traceId}-${'e'.repeat(16)}-01` }),
      }).end('{"ok":true,"accepted":true}')
    })
  })
  const exported: string[] = []
  const collector = await startFakeServer((request, response) => {
    void readBody(request).then((body) => {
      exported.push(body.toString('utf8'))
      response.writeHead(200).end('{}')
    })
  })
  configureOtel({ endpoint: collector.url })
  try {
    const context = await capturedDispatchContext()
    const url = `${bridge.url}/run`
    await new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl: url, bridgeToken: 'test' } })).run(withUrl(context, url))
    await flushOtel()
    const spans = exported.flatMap((text) => (JSON.parse(text) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans)
    const dispatch = spans.find((span) => span.name === 'bridge.dispatch')
    assert.ok(dispatch, 'the dispatch span was exported')
    assert.equal(attributeOf(dispatch, 'fledge.bridge.span_id'), 'e'.repeat(16), 'the echoed span id is recorded under the contract name')
  } finally {
    configureOtel({ endpoint: '' })
    await bridge.close()
    await collector.close()
  }
})

// A refused dispatch is where the trace id earns its keep: the job never
// reaches a session, so the only way to join the failure to the dispatch is the
// `job-failed` line. The field is additive — the line keeps `jobId` and `error`
// exactly as before, and a dispatch that carried no header gains no field.
test('a failed dispatch names the inbound trace on its job-failed line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bridge-trace-failed-'))
  const logPath = join(dir, 'dsh-web.log')
  writeDshLog(logPath, 'trace-token')
  const dsh = await startFakeServer((request, response) => {
    if (request.method === 'GET') {
      response.writeHead(200, { 'set-cookie': 'dsh=ok; Path=/' }).end('ok')
      return
    }
    void readBody(request).then(() => {
      response.writeHead(429, { 'content-type': 'application/json' }).end('{"error":{"message":"budget exceeded"}}')
    })
  })
  const bridge = await startBridge({ web: dsh.url, log: logPath })
  let stdout = ''
  bridge.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  interface LogLine { event?: string; jobId?: string; error?: string; trace?: string }
  try {
    const job = { jobId: 'job_trace_failed', credentialUrl: 'http://127.0.0.1:9999/credential', callbackUrl: 'http://127.0.0.1:9999/callback', kind: 'iterate' }
    const post = (traceparent?: string): Promise<Response> => fetch(`http://127.0.0.1:${bridge.port}/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Assembled so the tracked tree carries no literal token shape.
        authorization: ['Bearer', BRIDGE_TOKEN].join(' '),
        ...(traceparent === undefined ? {} : { traceparent }),
      },
      body: JSON.stringify(job),
    })

    const traceId = 'f'.repeat(32)
    const traced = await post(`00-${traceId}-${'a'.repeat(16)}-01`)
    assert.equal(traced.status, 502, 'a refused send is a failed dispatch')
    const plain = await post(undefined)
    assert.equal(plain.status, 502, 'a dispatch without a header fails the same way')

    const deadline = Date.now() + 5_000
    let failures: LogLine[] = []
    while (Date.now() < deadline) {
      failures = stdout.split('\n').filter((line) => line.trim() !== '').flatMap((line) => {
        try {
          return [JSON.parse(line) as LogLine]
        } catch {
          return []
        }
      }).filter((entry) => entry.event === 'job-failed' && entry.jobId === job.jobId)
      if (failures.length >= 2) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    assert.equal(failures.length, 2, `both failures are logged: ${stdout.slice(-500)}`)
    assert.equal(failures[0]!.trace, traceId, 'the failed dispatch names the trace it was handed')
    assert.match(failures[0]!.error ?? '', /budget exceeded/, 'the existing detail is still logged')
    assert.equal(failures[1]!.trace, undefined, 'a dispatch that carried no header adds no trace field')
    assert.match(failures[1]!.error ?? '', /budget exceeded/, 'the untraced failure keeps its detail too')
  } finally {
    bridge.child.kill('SIGKILL')
    await dsh.close()
  }
})
