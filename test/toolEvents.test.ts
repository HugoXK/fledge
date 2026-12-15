// #1430: the bridge reports each tool call on the job's own callback. This suite
// covers the parser (every refusal names its field), the closed attribute set the
// ADR fixes, the span a live callback produces inside the dispatch stage, and the
// two refusals the route answers when a tool call arrives with no stage on record
// (a process that restarted between dispatch and the callback).

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { MockRunner } from '../src/jobs/mock.js'
import { sha256Hex } from '../src/lib/secrets.js'
import type { Runner, RunnerContext, RunnerResult } from '../src/jobs/runner.js'
import { isUtcInstant, parseToolEvents, toUtcInstant, toolSpanAttributes, toolSpanName, type ToolEvent } from '../src/jobs/toolEvents.js'
import { configureOtel, flushOtel } from '../src/lib/otel.js'
import { makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

interface Span {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  attributes: Array<{ key: string; value: Record<string, unknown> }>
  status: { code: number }
}

const attrs = (span: Span): Record<string, unknown> =>
  Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]))

const event = (overrides: Partial<ToolEvent> = {}): ToolEvent => ({ name: 'read_file', callId: 'call-1', outcome: 'ok', at: '2026-12-02T12:00:00.000Z', ...overrides })

test('an absent toolEvents field is an empty list, so an older bridge keeps working', () => {
  assert.deepEqual(parseToolEvents(undefined), { ok: true, events: [] })
  assert.deepEqual(parseToolEvents([]), { ok: true, events: [] })
})

test('every malformed entry is refused and names its own field', () => {
  const cases: Array<[unknown, string]> = [
    ['not-an-array', 'toolEvents must be an array'],
    [[null], 'toolEvents[0] must be an object'],
    [[{}], 'toolEvents[0].name must match'],
    [[{ name: '  ' }], 'toolEvents[0].name must match'],
    [[{ name: 'read_file path=/home/u/.ssh/id_rsa' }], 'toolEvents[0].name must match'],
    [[{ name: 'a'.repeat(129) }], 'toolEvents[0].name must match'],
    [[{ name: 'read_file', callId: 'has space' }], 'toolEvents[0].callId must match'],
    [[{ name: 'read_file', callId: '' }], 'toolEvents[0].callId must match'],
    [[{ name: 'read_file', callId: 'c1', outcome: 'maybe' }], 'toolEvents[0].outcome must be one of ok, error'],
    [[{ name: 'read_file', callId: 'c1', outcome: '' }], 'toolEvents[0].outcome must be one of ok, error'],
    // #1625: the `at` shapes main already refuses stay refused; pinned by name
    // instead of re-implemented, because #1598 landed the rule.
    [[event({ at: '' })], 'toolEvents[0].at'],
    [[event({ at: 'yesterday' })], 'toolEvents[0].at'],
    [[event({ at: '2026-12-05T20:00:00' })], 'toolEvents[0].at'],
    [[event({ at: 'x'.repeat(10_000) })], 'toolEvents[0].at'],
    [Array.from({ length: 201 }, (_, index) => event({ callId: `c${index}` })), 'toolEvents must carry at most 200 entries'],
  ]
  for (const [input, message] of cases) {
    const parsed = parseToolEvents(input)
    assert.equal(parsed.ok, false, `expected a refusal for ${JSON.stringify(input)}`)
    if (parsed.ok) continue
    assert.ok(parsed.error.includes(message), `${parsed.error} should name ${message}`)
  }
})

test('a valid entry keeps its four fields and drops any content the bridge adds', () => {
  const parsed = parseToolEvents([{ name: ' read_file ', callId: 'c1', outcome: 'error', at: '2026-12-02T12:00:00.000Z', arguments: { path: 'CANARY-4f9a' } }])
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.events, [event({ name: 'read_file', callId: 'c1', outcome: 'error' })])
  assert.ok(!JSON.stringify(parsed.events).includes('CANARY-4f9a'), 'the call body is not part of the record')
})

test('the span name and the attribute set are the two the ADR fixes', () => {
  const tool = event()
  assert.equal(toolSpanName(tool), 'execute_tool read_file')
  assert.deepEqual(toolSpanAttributes('job_1', 'dispatch', tool), {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': 'read_file',
    'gen_ai.tool.call.id': 'call-1',
    'fledge.job.id': 'job_1',
    'fledge.stage': 'dispatch',
  })
})

interface Harness {
  store: Store
  jobs: Jobs
  repoId: string
  spans: Span[]
  config: ReturnType<typeof testConfig>
}

async function withHarness(name: string, plan: (context: RunnerContext, harness: Harness) => Promise<RunnerResult>, body: (harness: Harness) => Promise<void>): Promise<void> {
  const spans: Span[] = []
  const collector = await startFakeServer(async (request, response) => {
    const payload = JSON.parse((await readBody(request)).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }
    for (const resource of payload.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
    response.writeHead(200).end()
  })
  const config = testConfig({ baseUrl: 'https://fledge.test', otel: { endpoint: collector.url, serviceName: 'fledge', traceUiBaseUrl: '', sampler: 'parentbased_traceidratio', samplerArg: 1 } })
  configureOtel(config.otel)
  const store = new Store(':memory:')
  const repo = store.createRepo({ id: `repo_${name}`, userId: makeUser(store, { login: name, status: 'approved' }).id, owner: 'o', name, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  // The runner is handed the harness it needs inside `run`, which is the only
  // place a dispatch stage is open, so a tool callback arrives while it exists.
  let harness: Harness | undefined
  const runner: Runner = {
    name: `tool-events-${name}`,
    async run(context: RunnerContext): Promise<RunnerResult> {
      assert.ok(harness !== undefined, 'the harness exists before the runner is dispatched')
      return plan(context, harness)
    },
  }
  const jobs = new Jobs(store, config, runner, new MemoryMailer())
  harness = { store, jobs, repoId: repo.id, spans, config }
  try {
    await body(harness)
  } finally {
    jobs.stop()
    store.close()
    await collector.close()
    configureOtel({ endpoint: '' })
  }
}

test('a callback sent inside the dispatch stage records one span per call and no content', async () => {
  let dispatchedJob = ''
  await withHarness('tool-span', async (context, harness) => {
    dispatchedJob = context.job.id
    const sent = await harness.jobs.handleCallback(context.job.id, context.callback.secret, {
      status: 'running',
      summary: 'progress',
      toolEvents: [
        { ...event({ name: 'read_file', callId: 'call-1' }), arguments: { path: 'CANARY-4f9a' } },
        event({ name: 'read_file', callId: 'call-1' }),
        event({ name: 'grep', callId: 'call-2', outcome: 'error' }),
      ],
    })
    assert.deepEqual(sent, { ok: true })
    return { status: 'succeeded', summary: 'ok' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    const toolSpans = harness.spans.filter((span) => span.name.startsWith('execute_tool '))
    assert.deepEqual(toolSpans.map((span) => span.name).sort(), ['execute_tool grep', 'execute_tool read_file'], 'a repeated call id in one payload is one call')
    const root = harness.spans.find((span) => span.name === 'job.run')
    const dispatch = harness.spans.find((span) => span.name === 'job.stage' && attrs(span)['fledge.stage'] === 'dispatch')
    assert.ok(root !== undefined && dispatch !== undefined)
    for (const span of toolSpans) {
      assert.equal(span.kind, 3, 'a tool call leaves the process, so it is a CLIENT span')
      assert.equal(span.parentSpanId, dispatch.spanId, 'a tool span hangs off the stage it belongs to')
      assert.equal(span.traceId, root.traceId, 'a tool span stays in the job trace')
      assert.deepEqual(Object.keys(attrs(span)).sort(), ['fledge.job.id', 'fledge.stage', 'gen_ai.operation.name', 'gen_ai.tool.call.id', 'gen_ai.tool.name'])
      assert.equal(attrs(span)['fledge.job.id'], dispatchedJob)
      assert.equal(attrs(span)['fledge.stage'], 'dispatch')
    }
    assert.equal(attrs(toolSpans.find((span) => span.name === 'execute_tool read_file')!)['gen_ai.operation.name'], 'execute_tool')
    assert.equal(attrs(toolSpans.find((span) => span.name === 'execute_tool read_file')!)['gen_ai.tool.call.id'], 'call-1')
    assert.equal(toolSpans.find((span) => span.name === 'execute_tool grep')!.status.code, 2, 'an error outcome closes the span as ERROR')
    assert.equal(toolSpans.find((span) => span.name === 'execute_tool read_file')!.status.code, 1)
    assert.ok(!JSON.stringify(harness.spans).includes('CANARY-4f9a'), 'the call body never reaches a span')
  })
})

test('AC 6: a repeated callId in a later delivery adds no span and answers duplicate', async () => {
  let jobId = ''
  let secret = ''
  await withHarness('tool-idempotent', async (context, harness) => {
    jobId = context.job.id
    secret = context.callback.secret
    const first = await harness.jobs.handleCallback(jobId, secret, { status: 'running', toolEvents: [event({ callId: 'call-retry' })] })
    assert.deepEqual(first, { ok: true }, 'the first delivery records the call')
    // A bridge retry is a second delivery of the same call, not a second call:
    // the per-job record survives the request, so the span is not doubled.
    const second = await harness.jobs.handleCallback(jobId, secret, { status: 'running', toolEvents: [event({ callId: 'call-retry' })] })
    assert.deepEqual(second, { ok: true, duplicate: true }, 'the repeat answers duplicate')
    return { status: 'succeeded', summary: 'ok' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    const toolSpans = harness.spans.filter((span) => span.name === 'execute_tool read_file')
    assert.equal(toolSpans.length, 1, 'two deliveries of one callId produce one span')
    assert.equal(attrs(toolSpans[0]!)['gen_ai.tool.call.id'], 'call-retry')
  })
})

test('AC 3: the callback route answers 404 for an unknown job and 409 for a finished one', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const unknown = await built.app.inject({
      method: 'POST',
      url: '/api/jobs/job_missing/callback',
      headers: { authorization: 'Bearer any-secret', 'content-type': 'application/json' },
      payload: JSON.stringify({ status: 'running', toolEvents: [event()] }),
    })
    assert.equal(unknown.statusCode, 404)
    assert.deepEqual(JSON.parse(unknown.body), { error: 'job not found' })

    const user = makeUser(store, { login: 'tool-route', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_tool_route', userId: user.id, owner: 'o', name: 'tool-route', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const secret = 'tool-route-secret'
    store.createJob({ id: 'job_tool_finished', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: sha256Hex(secret), platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_tool_finished', { status: 'succeeded', finished_at: new Date().toISOString() })

    const finished = await built.app.inject({
      method: 'POST',
      url: '/api/jobs/job_tool_finished/callback',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ status: 'running', toolEvents: [event()] }),
    })
    assert.equal(finished.statusCode, 409)
    assert.deepEqual(JSON.parse(finished.body), { error: 'job already finished' })
    assert.equal(store.getJob('job_tool_finished')?.status, 'succeeded', 'the refusal changes nothing')
  } finally {
    await built.close()
  }
})

test('a tool callback after a restart is refused as no_active_stage and recorded as a job event', async () => {
  let jobId = ''
  let secret = ''
  await withHarness('tool-restart', async (context) => {
    jobId = context.job.id
    secret = context.callback.secret
    return { status: 'running' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    // A second service over the same store is what a restart looks like: the job
    // is still running, and this process never opened its dispatch stage.
    const restarted = new Jobs(harness.store, harness.config, { name: 'noop', async run(): Promise<RunnerResult> { return { status: 'running' } } }, new MemoryMailer())
    try {
      const refused = await restarted.handleCallback(jobId, secret, { status: 'running', toolEvents: [event()] })
      assert.equal(refused.ok, false)
      assert.equal(refused.status, 409)
      assert.equal(refused.error, 'no_active_stage')
      const recorded = harness.store.listJobEvents(jobId).filter((row) => row.kind === 'job.tool_event')
      assert.deepEqual(recorded.map((row) => row.meta), ['refused:no_active_stage'])
      assert.ok(!harness.spans.some((span) => span.name.startsWith('execute_tool ')), 'a refused call produces no span')
    } finally {
      restarted.stop()
    }
  })
})

test('a malformed tool event is a 400 that names the field and records nothing', async () => {
  let jobId = ''
  let secret = ''
  await withHarness('tool-bad', async (context) => {
    jobId = context.job.id
    secret = context.callback.secret
    return { status: 'running' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    const restarted = new Jobs(harness.store, harness.config, { name: 'noop', async run(): Promise<RunnerResult> { return { status: 'running' } } }, new MemoryMailer())
    try {
      const refused = await restarted.handleCallback(jobId, secret, { status: 'running', toolEvents: [{ name: 'read_file', callId: 'not a call id', outcome: 'ok' }] })
      assert.equal(refused.ok, false)
      assert.equal(refused.status, 400)
      assert.ok(refused.error?.startsWith('bad_tool_event: toolEvents[0].callId'), String(refused.error))
      assert.equal(harness.store.listJobEvents(jobId).filter((row) => row.kind === 'job.tool_event').length, 0)
      assert.equal(harness.store.getJob(jobId)?.status, 'running', 'a refused callback does not change the job')
    } finally {
      restarted.stop()
    }
  })
})

test('a tool name that carries a path or an Authorization header is refused before it reaches a span', async () => {
  const canary = 'read_file path=/home/u/.ssh/id_rsa Authorization: Bearer ghp_CANARY123'
  let refused: { ok: boolean; status?: number; error?: string } | undefined
  let jobId = ''
  await withHarness('tool-name-bound', async (context, harness) => {
    jobId = context.job.id
    refused = await harness.jobs.handleCallback(context.job.id, context.callback.secret, { status: 'running', toolEvents: [event({ name: canary, callId: 'call-canary' })] })
    return { status: 'running' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    const canarySpans = harness.spans.filter((span) => JSON.stringify(span).includes('ghp_CANARY123'))
    // Red half on the unfixed tree: the delivery is accepted as `{ ok: true }` and
    // one exported span carries the canary in its name and `gen_ai.tool.name`.
    assert.deepEqual(
      { ok: refused?.ok, status: refused?.status, canarySpans: canarySpans.length },
      { ok: false, status: 400, canarySpans: 0 },
    )
    assert.ok(String(refused?.error).startsWith('bad_tool_event: toolEvents[0].name must match'), String(refused?.error))
    assert.ok(!/id_rsa|Bearer|ghp_/.test(JSON.stringify(harness.spans)), 'no span carries the tool name')
    assert.equal(harness.store.listJobEvents(jobId).filter((row) => row.kind === 'job.tool_event').length, 0, 'a refused call records nothing')
  })
})

// #1598: `Date.parse` rolls an impossible calendar date into a real one, so a
// trace could show a tool call on a day the bridge never reported. The parser now
// refuses an `at` that does not round-trip, and the "read as now" fallback is
// left reachable only for a valid instant in the future.
test('AC 1/2: an impossible calendar date is refused while a real UTC instant keeps its bytes', () => {
  const refused = [
    '2026-02-31T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '2026-12-31T24:00:00Z',
  ]
  for (const at of refused) {
    const parsed = parseToolEvents([event({ at })])
    assert.equal(parsed.ok, false, `${at} must be refused instead of rolled`)
    if (parsed.ok) continue
    assert.ok(parsed.error.includes('toolEvents[0].at'), `${at}: ${parsed.error}`)
  }
  const absent = parseToolEvents([{ name: 'read_file', callId: 'c1', outcome: 'ok' }])
  assert.equal(absent.ok, false, 'an absent at has no instant to round-trip, so it is refused')
  if (!absent.ok) assert.ok(absent.error.includes('toolEvents[0].at'), absent.error)
  for (const at of ['2024-02-29T00:00:00Z', '2026-12-31T23:59:59Z', '2026-06-01T10:00:00.123Z', '2026-06-01T10:00:00Z']) {
    const parsed = parseToolEvents([event({ at })])
    assert.equal(parsed.ok, true, `${at} must still pass: ${parsed.ok ? '' : parsed.error}`)
    if (!parsed.ok) continue
    assert.equal(parsed.events[0]?.at, at, 'the stored at is the input byte for byte')
  }
})

test('AC 3: a rolled date is a 400 that opens no span and writes no event', async () => {
  let refused: { ok: boolean; status?: number; error?: string } | undefined
  let jobId = ''
  let eventsBefore = 0
  await withHarness('tool-rolled-date', async (context, harness) => {
    jobId = context.job.id
    eventsBefore = harness.store.listJobEvents(jobId).length
    refused = await harness.jobs.handleCallback(context.job.id, context.callback.secret, { status: 'running', toolEvents: [event({ at: '2026-02-31T00:00:00Z' })] })
    return { status: 'running' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    assert.deepEqual({ ok: refused?.ok, status: refused?.status }, { ok: false, status: 400 })
    assert.ok(String(refused?.error).startsWith('bad_tool_event: toolEvents[0].at'), String(refused?.error))
    assert.equal(harness.store.listJobEvents(jobId).length, eventsBefore, 'a refused call writes no job event')
    assert.ok(!harness.spans.some((span) => span.name.startsWith('execute_tool ')), 'a refused call opens no span')
  })
})

test('AC 5: a valid future at still falls back to now, so the fallback cannot be deleted', async () => {
  const future = new Date(Date.now() + 60 * 60_000).toISOString()
  let jobId = ''
  let measureFrom = 0
  await withHarness('tool-future-at', async (context, harness) => {
    jobId = context.job.id
    const sent = await harness.jobs.handleCallback(context.job.id, context.callback.secret, { status: 'running', toolEvents: [event({ callId: 'call-future', at: future })] })
    assert.deepEqual(sent, { ok: true }, 'a valid future instant is accepted')
    return { status: 'succeeded', summary: 'ok' }
  }, async (harness) => {
    measureFrom = Date.now()
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    const span = harness.spans.find((candidate) => candidate.name === 'execute_tool read_file')
    assert.ok(span !== undefined && jobId !== '', 'the accepted call still opens its span')
    const startedMs = Number(span.startTimeUnixNano) / 1e6
    assert.ok(Math.abs(startedMs - measureFrom) < 60_000, `a future at is read as now, got ${new Date(startedMs).toISOString()}`)
    assert.ok(startedMs < Date.parse(future) - 60_000, 'the future instant itself is never used')
  })
})

// #1625: the callback's `at` accepts RFC 3339's numeric offset as well as `Z`,
// and the accepted instant is stored in one form — a `Z` string — so the record
// and the span never carry two spellings of the same instant.
test('AC 1: an offset timestamp is accepted and stored as its UTC instant', () => {
  const cases: Array<[string, string]> = [
    ['2026-12-05T20:00:00+08:00', '2026-12-05T12:00:00Z'],
    ['2026-12-05T20:00:00.500-05:00', '2026-12-06T01:00:00.500Z'],
    ['2026-12-05T00:00:00+00:00', '2026-12-05T00:00:00Z'],
  ]
  for (const [at, stored] of cases) {
    const parsed = parseToolEvents([event({ at })])
    assert.equal(parsed.ok, true, `${at}: ${parsed.ok ? '' : parsed.error}`)
    if (parsed.ok) assert.equal(parsed.events[0]?.at, stored, `${at} is stored in one form`)
  }
})

test('AC 2: an offset does not excuse a rolled date or a malformed offset', () => {
  const refused = ['2026-02-31T00:00:00+08:00', '2026-12-05T20:00:00+24:00', '2026-12-05T20:00:00+08:60', '2026-12-05T20:00:00+8:00']
  for (const at of refused) {
    const parsed = parseToolEvents([event({ at })])
    assert.equal(parsed.ok, false, `${at} must be refused`)
    if (!parsed.ok) assert.ok(parsed.error.includes('toolEvents[0].at'), `${at}: ${parsed.error}`)
  }
})

test('AC 3: an offset instant starts the span at that instant, not at the callback arrival', async () => {
  await withHarness('tool-offset-at', async (context, harness) => {
    const sent = await harness.jobs.handleCallback(context.job.id, context.callback.secret, {
      status: 'running',
      toolEvents: [event({ callId: 'call-offset', at: '2026-12-05T20:00:00+08:00' })],
    })
    assert.deepEqual(sent, { ok: true }, 'an offset instant is accepted')
    return { status: 'succeeded', summary: 'ok' }
  }, async (harness) => {
    const result = await harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')
    assert.equal(result.ok, true, JSON.stringify(result))
    await flushOtel()
    const span = harness.spans.find((candidate) => candidate.name === 'execute_tool read_file')
    assert.ok(span !== undefined, 'the accepted call opens its span')
    assert.equal(Number(span.startTimeUnixNano) / 1e6, Date.parse('2026-12-05T12:00:00Z'), 'the span starts at the reported instant')
  })
})

// #1863: a canonical instant must be readable by the parser that produced it.
// `Date.UTC` remaps years 0..99 to 1900..1999, so the round-trip check refused
// legal RFC 3339 years; and an offset near the end of year 9999 normalises to a
// five-digit year that `UTC_INSTANT` cannot read, yet it was returned and stored.
test('#1863: a legal four-digit year keeps its bytes instead of being read as 19xx', () => {
  for (const at of ['0000-01-01T00:00:00Z', '0098-12-31T23:59:59Z', '0001-02-28T12:00:00.250Z']) {
    assert.equal(isUtcInstant(at), true, `${at} is a real UTC instant`)
    assert.equal(toUtcInstant(at), at, `${at} keeps its bytes`)
  }
})

test('#1863: a normalised instant that leaves four-digit years is refused, not stored', () => {
  // 9999-12-31T23:59:59-23:59 is +010000-01-01T23:58:59Z: year 10000 has no
  // four-digit spelling, so the module cannot read back what it would return.
  assert.equal(toUtcInstant('9999-12-31T23:59:59-23:59'), null, 'the overflow is refused')
  const parsed = parseToolEvents([event({ at: '9999-12-31T23:59:59-23:59' })])
  assert.equal(parsed.ok, false, 'the callback is refused rather than storing an unreadable instant')
  if (!parsed.ok) assert.match(parsed.error, /toolEvents\[0\]\.at/)
})

test('#1863: every accepted instant round-trips through the same parser', () => {
  const inputs = [
    '9999-12-31T23:59:59-23:59',
    '0001-01-01T00:00:00+23:59',
    '2026-06-01T00:00:00+05:30',
    '0000-01-01T00:00:00Z',
    '0098-12-31T23:59:59Z',
    '2026-02-31T00:00:00Z',
  ]
  for (const input of inputs) {
    const out = toUtcInstant(input)
    if (out !== null) assert.equal(isUtcInstant(out), true, `${input} normalises to ${out}, which must be readable`)
    const parsed = parseToolEvents([event({ at: input })])
    if (parsed.ok) {
      for (const stored of parsed.events) assert.equal(isUtcInstant(stored.at), true, `${input} is never stored in an unreadable form`)
    }
  }
  assert.equal(isUtcInstant('2026-06-01T00:00:00+05:30'), false, 'an offset spelling is not itself the stored form')
})
