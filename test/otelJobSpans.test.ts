import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner, RunnerContext, RunnerResult } from '../src/jobs/runner.js'
import { configureOtel, flushOtel } from '../src/lib/otel.js'
import { metricsSnapshot } from '../src/lib/metrics.js'
import { makeUser, MemoryMailer, readBody, startFakeServer, testConfig } from './helpers.js'

// #1407: one root span per job, one child per stage, and the job span closes with
// the quota ledger's own numbers. Each case dispatches against a fake runner and
// reads the OTLP payload the exporter would post.

interface Span { traceId: string; spanId: string; parentSpanId?: string; name: string; attributes: Array<{ key: string; value: Record<string, unknown> }>; status: { code: number } }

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
