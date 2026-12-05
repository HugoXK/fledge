import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, type JobRow } from '../src/db.js'
import { JobSpans } from '../src/jobs/jobSpans.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner, RunnerContext, RunnerResult } from '../src/jobs/runner.js'
import { configureOtel, flushOtel, withSpan } from '../src/lib/otel.js'
import { metricsSnapshot } from '../src/lib/metrics.js'
import { managementActor } from '../src/management/actor.js'
import { ManagementService } from '../src/management/service.js'
import { makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// #1407: one root span per job, one child per stage, and the job span closes with
// the quota ledger's own numbers. Each case dispatches against a fake runner and
// reads the OTLP payload the exporter would post.

interface Span { traceId: string; spanId: string; parentSpanId?: string; name: string; startTimeUnixNano: string; attributes: Array<{ key: string; value: Record<string, unknown> }>; status: { code: number; message?: string } }

// #1472: synthetic and assembled at runtime — the secret scan refuses a
// token-shaped constant in the tree.
const GITHUB_TOKEN = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789'].join('')

const attrs = (span: Span): Record<string, unknown> => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]))
const stage = (spans: Span[], name: string): Span | undefined => spans.find((span) => attrs(span)['fledge.stage'] === name)

const runner: Runner = {
  name: 'otel-job-spans',
  async run(context: RunnerContext): Promise<RunnerResult> {
    if (context.repo.name === 'spans-fails') throw new Error('bridge is down')
    return { status: 'succeeded', summary: 'ok' }
  },
}

interface Harness { store: Store; jobs: Jobs; repoId: string; spans: Span[] }

async function withCollector(name: string, run: (harness: Harness) => Promise<void>, options: { samplerArg?: number; runner?: Runner } = {}): Promise<void> {
  const spans: Span[] = []
  const collector = await startFakeServer(async (request, response) => {
    const payload = JSON.parse((await readBody(request)).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }
    for (const resource of payload.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
    response.writeHead(200).end()
  })
  const config = testConfig({ otel: { endpoint: collector.url, serviceName: 'fledge', traceUiBaseUrl: '', sampler: 'parentbased_traceidratio', samplerArg: options.samplerArg ?? 1 } })
  configureOtel(config.otel)
  const store = new Store(':memory:')
  const repo = store.createRepo({ id: `repo_${name}`, userId: makeUser(store, { login: name, status: 'approved' }).id, owner: 'o', name, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  const jobs = new Jobs(store, config, options.runner ?? runner, new MemoryMailer())
  try {
    await run({ store, jobs, repoId: repo.id, spans })
  } finally {
    jobs.stop()
    store.close()
    await collector.close()
    configureOtel({ endpoint: '' })
  }
}

const enqueue = (harness: Harness): Promise<{ ok: boolean; job?: { id: string } }> => harness.jobs.enqueue(harness.store.getRepo(harness.repoId)!, 'manual')

test('a job opens a root span and one child per stage, with parent links and the stage outcome', async () => {
  await withCollector('spans-ok', async (harness) => {
    const result = await enqueue(harness)
    const jobId = result.job?.id ?? ''
    await flushOtel()
    const root = harness.spans.find((span) => span.name === 'job.run')
    assert.ok(root !== undefined, 'the job opens one root span')
    assert.equal(attrs(root)['fledge.job.id'], jobId)
    assert.equal(attrs(root)['fledge.repo.id'], harness.repoId)
    const stages = harness.spans.filter((span) => span.name === 'job.stage')
    assert.deepEqual(stages.map((span) => attrs(span)['fledge.stage']).sort(), ['dispatch', 'finalize'])
    for (const child of stages) {
      assert.equal(child.parentSpanId, root.spanId, 'a stage hangs off the root span')
      assert.equal(child.traceId, root.traceId, 'a stage stays in the job trace')
      assert.equal(attrs(child)['fledge.job.id'], jobId)
      assert.equal(attrs(child)['fledge.repo.id'], harness.repoId)
    }
    assert.equal(attrs(stage(harness.spans, 'dispatch')!)['fledge.stage.outcome'], 'succeeded')
    assert.equal(attrs(stage(harness.spans, 'finalize')!)['fledge.stage.outcome'], 'succeeded')
  })
})
test('a failed dispatch records the failure outcome and closes the root span as ERROR', async () => {
  await withCollector('spans-fails', async (harness) => {
    assert.equal((await enqueue(harness)).ok, false)
    await flushOtel()
    const root = harness.spans.find((span) => span.name === 'job.run')
    assert.ok(root !== undefined)
    assert.equal(attrs(stage(harness.spans, 'dispatch')!)['fledge.stage.outcome'], 'failed')
    assert.equal(root.status.code, 2, 'a failed job closes its root span with the ERROR status')
  })
})

test('the sampling setting drops a sampled-out job without moving /metrics', async () => {
  const counted = (): number => metricsSnapshot().counters.filter((counter) => counter.name === 'fledge_jobs_total').reduce((total, counter) => total + counter.value, 0)
  const before = counted()
  await withCollector('spans-quiet', async (harness) => {
    assert.equal((await enqueue(harness)).ok, true)
    await flushOtel()
    assert.equal(harness.spans.length, 0, 'a sampled-out job exports no span at all')
  }, { samplerArg: 0 })
  assert.ok(counted() > before, 'the sampled-out job is still counted in /metrics')
})

test('the job span reports the ledger row it caused, not a second computation', async () => {
  let dispatch: RunnerContext | undefined
  const waiting: Runner = { name: 'otel-job-ledger', async run(context: RunnerContext): Promise<RunnerResult> { dispatch = context; return { status: 'running' } } }
  await withCollector('spans-ledger', async (harness) => {
    const jobId = (await enqueue(harness)).job?.id ?? ''
    assert.ok(dispatch !== undefined)
    // One call as the gateway writes it: the amount matches no price table, so a
    // span that priced the call itself would disagree with it.
    harness.store.recordUsage(dispatch.user.id, jobId, 0.00037, JSON.stringify({ model: 'm', usage: { prompt_tokens: 11, completion_tokens: 7 } }), harness.repoId, { currency: 'USD', model: 'm' })
    assert.equal((await harness.jobs.handleCallback(jobId, dispatch.callback.secret, { status: 'succeeded', summary: 'done' })).ok, true)
    await flushOtel()
    const root = harness.spans.find((span) => span.name === 'job.run')
    assert.ok(root !== undefined)
    const values = attrs(root)
    assert.equal(values['fledge.cost.usd'], 0.00037, 'the cost is the ledger row (a price-table computation would differ)')
    assert.equal(values['fledge.cost.currency'], 'USD')
    assert.equal(values['fledge.cost.known'], true)
    assert.equal(values['gen_ai.usage.input_tokens'], 11)
    assert.equal(values['gen_ai.usage.output_tokens'], 7)
    assert.deepEqual(harness.spans.filter((span) => span.name === 'job.stage').map((span) => attrs(span)['fledge.stage']).sort(), ['dispatch', 'finalize'], 'the callback adds the finalize stage to the same root')
  }, { runner: waiting })
})

test('with no endpoint configured a job runs and exports nothing', async () => {
  const config = testConfig()
  configureOtel({ endpoint: '' })
  const store = new Store(':memory:')
  const repo = store.createRepo({ id: 'repo_spans_quiet', userId: makeUser(store, { login: 'spans-none', status: 'approved' }).id, owner: 'o', name: 'spans-none', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  const jobs = new Jobs(store, config, runner, new MemoryMailer())
  try {
    assert.equal((await jobs.enqueue(store.getRepo(repo.id)!, 'manual')).ok, true, 'a job without an endpoint runs as before')
    await flushOtel()
  } finally {
    jobs.stop()
    store.close()
  }
})

test('the job span starts when the attempt started, not when the job was created', async () => {
  await withCollector('spans-start', async (harness) => {
    const created = '2026-12-02T01:51:20.489Z'
    const started = '2026-12-02T04:51:20.499Z'
    // Both dispatch sites hand over the row they claimed, captured before
    // startJobAttempt writes started_at, so the span must read the row again.
    const stale = { id: 'job_span_start', repo_id: harness.repoId, created_at: created, started_at: null } as JobRow
    const fresh = { ...stale, started_at: started }
    const spans = new JobSpans({ all: () => [], getJob: () => fresh } as unknown as Store)
    spans.root(stale)
    spans.close(stale, 'succeeded')
    await flushOtel()
    const root = harness.spans.find((span) => span.name === 'job.run')
    assert.ok(root !== undefined)
    assert.equal(root.startTimeUnixNano, String(Date.parse(started) * 1_000_000), 'the span starts at started_at, not created_at')
  })
})

test('a cancelled job closes its root span instead of keeping it open', async () => {
  const waiting: Runner = { name: 'otel-job-cancel', async run(): Promise<RunnerResult> { return { status: 'running' } } }
  await withCollector('spans-cancel', async (harness) => {
    const jobId = (await enqueue(harness)).job?.id ?? ''
    assert.equal((await harness.jobs.cancelJob(jobId, 'stop')).ok, true)
    await flushOtel()
    const root = harness.spans.find((span) => span.name === 'job.run')
    assert.ok(root !== undefined, 'the cancelled job exports the root span it opened at dispatch')
    assert.equal(attrs(stage(harness.spans, 'finalize')!)['fledge.stage.outcome'], 'cancelled')
  }, { runner: waiting })
})
test('a throwing ledger read still exports the job root span exactly once', async () => {
  await withCollector('spans-locked', async (harness) => {
    const row = { id: 'job_span_locked', repo_id: harness.repoId, created_at: '2026-12-02T01:00:00.000Z', started_at: null } as JobRow
    const spans = new JobSpans({ all: () => { throw new Error('database is locked') }, getJob: () => row } as unknown as Store)
    spans.root(row)
    assert.doesNotThrow(() => spans.close(row, 'succeeded'), 'the post-commit close never escapes into finish()')
    assert.doesNotThrow(() => spans.close(row, 'succeeded'), 'a second close is a no-op')
    await flushOtel()
    const roots = harness.spans.filter((span) => span.name === 'job.run')
    assert.equal(roots.length, 1, 'the root span is exported exactly once, not lost with the read')
    const root = roots[0]
    assert.ok(root !== undefined)
    assert.equal(attrs(root)['fledge.cost.known'], false, 'a failed ledger read says unknown, not zero')
    const ids = new Set(harness.spans.map((span) => span.spanId))
    for (const span of harness.spans) {
      if (span.parentSpanId !== undefined) assert.ok(ids.has(span.parentSpanId), `${span.name} is not exported without its parent`)
    }
  })
})

test('a management pause closes the job root span like the route does', async () => {
  const waiting: Runner = { name: 'otel-job-mgmt-pause', async run(): Promise<RunnerResult> { return { status: 'running' } } }
  await withCollector('spans-mgmt-pause', async (harness) => {
    const jobId = (await enqueue(harness)).job?.id ?? ''
    const repo = harness.store.getRepo(harness.repoId)
    assert.ok(repo !== undefined)
    const actor = managementActor({ store: harness.store, userId: repo.user_id, repo, channel: 'web', requestId: 'req-span-pause' })
    const management = new ManagementService(harness.store, harness.jobs)
    const outcome = await management.run(actor, {
      operation: 'task.pause',
      target: { projectId: harness.repoId, jobId },
      arguments: {},
      expectedRevision: management.revisionOf('job', jobId),
      idempotencyKey: 'span-pause',
    })
    assert.equal(outcome.ok, true, 'the pause itself succeeds')
    assert.equal(harness.store.getJob(jobId)?.status, 'paused')
    await flushOtel()
    const roots = harness.spans.filter((span) => span.name === 'job.run')
    assert.equal(roots.length, 1, 'the paused job exports the root span it opened at dispatch')
    assert.equal(attrs(stage(harness.spans, 'finalize')!)['fledge.stage.outcome'], 'paused')
  }, { runner: waiting })
})

// #1472: the OTLP exporter is a third sink. `docs/security.md:520-525` makes
// `redact()` run before every slice of runner free text, and the collector gets
// the same text, so the boundary that serialises the span is where it is masked.
test('a failed stage redacts the error text before it reaches the OTLP status message', async () => {
  // The shape `src/jobs/flybot.ts:283` throws: the bridge status, then up to 400
  // characters of the bridge's own answer, which may carry a token it echoed.
  const refusing: Runner = {
    name: 'otel-job-redact',
    async run(): Promise<RunnerResult> {
      throw new Error(`FlyBot bridge 502: upstream refused ${GITHUB_TOKEN}`)
    },
  }
  await withCollector('spans-redact', async (harness) => {
    assert.equal((await enqueue(harness)).ok, false)
    await flushOtel()
    const dispatch = stage(harness.spans, 'dispatch')
    assert.ok(dispatch !== undefined)
    const message = dispatch.status.message ?? ''
    assert.equal(message.includes(GITHUB_TOKEN), false, 'the token never reaches the collector')
    assert.equal(message.includes('ghp_'), false, 'not even the token prefix survives')
    assert.match(message, /\[redacted-github-token\]/, 'the masked form is what an operator sees')
    assert.match(message, /FlyBot bridge 502: upstream refused/, 'the failure stays diagnosable without the token')
    assert.equal(dispatch.status.code, 2, 'the span still records ERROR')
    assert.equal(attrs(dispatch)['fledge.stage.outcome'], 'failed')
  }, { runner: refusing })
})

test('withSpan redacts a thrown message the same way, so a new caller cannot reopen the hole', async () => {
  await withCollector('spans-redact-span', async (harness) => {
    await assert.rejects(withSpan('job.probe', () => { throw new Error(`dispatch refused ${GITHUB_TOKEN}`) }), /dispatch refused/)
    await flushOtel()
    const probe = harness.spans.find((span) => span.name === 'job.probe')
    assert.ok(probe !== undefined)
    assert.equal((probe.status.message ?? '').includes(GITHUB_TOKEN), false)
    assert.match(probe.status.message ?? '', /\[redacted-github-token\]/)
    assert.equal(probe.status.code, 2)
  })
})

