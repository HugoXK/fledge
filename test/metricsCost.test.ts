import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MockRunner } from '../src/jobs/mock.js'
import { Jobs } from '../src/jobs/service.js'
import { quotaView } from '../src/gateway/quota.js'
import { parsePriceTable, requestCost } from '../src/metrics/cost.js'
import { log } from '../src/lib/log.js'
import { json, makeUser, MemoryMailer, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #636: a request is priced from a snapshot taken at the time of the call, and a
// missing price or a missing usage block is `unknown`, never a free call.
const table = parsePriceTable(JSON.stringify([
  { model: 'model-a', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 },
  { model: 'model-cny', currency: 'CNY', inputPerToken: 0.00001, outputPerToken: 0.00002, cachedInputPerToken: 0.000001 },
]))

test('a request carries the price snapshot it was charged at', () => {
  const priced = requestCost({ prompt_tokens: 1000, completion_tokens: 500 }, 'model-a', table)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.currency, 'USD')
  assert.equal(priced.snapshot.inputPerToken, 0.000001)
  assert.equal(Number(priced.amount.toFixed(10)), 0.002)

  const repriced = parsePriceTable(JSON.stringify([
    { model: 'model-a', currency: 'USD', inputPerToken: 0.00001, outputPerToken: 0.00002, cachedInputPerToken: 0.000001 },
  ]))
  const later = requestCost({ prompt_tokens: 1000, completion_tokens: 500 }, 'model-a', repriced)
  assert.equal(later.known, true)
  if (!later.known) return
  // The first request keeps its snapshot even though the table now says 10x.
  assert.equal(Number(priced.amount.toFixed(10)), 0.002)
  assert.equal(Number(later.amount.toFixed(10)), 0.02)
})

test('cached tokens are a subset of input and are charged at the cached price', () => {
  const priced = requestCost({
    prompt_tokens: 1000,
    completion_tokens: 500,
    prompt_tokens_details: { cached_tokens: 400 },
  }, 'model-a', table)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.tokens.cached, 400)
  assert.equal(priced.tokens.input, 1000)
  // 600 billable input at 1e-6, 400 cached at 1e-7, 500 output at 2e-6.
  assert.equal(Number(priced.amount.toFixed(10)), 0.00164)
})

test('DeepSeek prompt_cache_hit_tokens is read as cached input', () => {
  const priced = requestCost({ prompt_tokens: 1000, completion_tokens: 0, prompt_cache_hit_tokens: 1000 }, 'model-a', table)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.tokens.cached, 1000)
  assert.equal(Number(priced.amount.toFixed(10)), 0.0001)
})

test('a model with no price is unknown, never zero', () => {
  const priced = requestCost({ prompt_tokens: 10, completion_tokens: 5 }, 'unpriced-model', table)
  assert.equal(priced.known, false)
  if (priced.known) return
  assert.equal(priced.reason, 'no_price')
})

test('a missing usage block is unknown, never zero', () => {
  const priced = requestCost(null, 'model-a', table)
  assert.equal(priced.known, false)
  if (priced.known) return
  assert.equal(priced.reason, 'no_usage')
})

test('a usage block with no token count is unknown, never zero', () => {
  const priced = requestCost({}, 'model-a', table)
  assert.equal(priced.known, false)
  if (priced.known) return
  assert.equal(priced.reason, 'no_tokens')
})

test('currency buckets stay separate and unknown requests make the total a lower bound', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'meter', status: 'approved' })
    const usd = requestCost({ prompt_tokens: 100, completion_tokens: 0 }, 'model-a', table)
    const cny = requestCost({ prompt_tokens: 100, completion_tokens: 0 }, 'model-cny', table)
    assert.equal(usd.known && cny.known, true)
    if (!usd.known || !cny.known) return
    store.recordUsage(user.id, null, usd.amount, null, null, { currency: usd.currency, model: usd.snapshot.model, priceSnapshot: JSON.stringify(usd.snapshot) })
    store.recordUsage(user.id, null, cny.amount, null, null, { currency: cny.currency, model: cny.snapshot.model, priceSnapshot: JSON.stringify(cny.snapshot) })
    store.recordUsage(user.id, null, 0, null, null, { currency: null, model: 'unpriced-model', priceSnapshot: null, known: false })

    const report = store.costByCurrency('2000-01-01T00:00:00.000Z')
    const usdBucket = report.buckets.find((bucket) => bucket.currency === 'USD')
    const cnyBucket = report.buckets.find((bucket) => bucket.currency === 'CNY')
    assert.equal(usdBucket?.requests, 1)
    assert.equal(cnyBucket?.requests, 1)
    assert.equal(Number(usdBucket?.amount.toFixed(10)), 0.0001)
    assert.equal(Number(cnyBucket?.amount.toFixed(10)), 0.001)
    assert.equal(report.unknownRequests, 1)
    assert.equal(report.semantics, 'lower_bound')
  } finally {
    store.close()
  }
})

// #702: an instance upgraded from the pre-#636 schema has `currency NULL` on
// every ledger row it already had, and the migration adds the column without a
// value. Grouping by the raw column and labelling NULL as USD afterwards made a
// NULL row and a 'USD' row two buckets with the same label, so the first deploy
// after an upgrade showed two `USD` rows on the cost-by-currency table. They are
// the same currency: one bucket, one row.
test('a NULL-currency row joins the USD bucket and the page shows one USD row', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'currency-admin', superadmin: true, status: 'approved' })
    store.recordUsage(admin.id, null, 0.2, null, null, { currency: null, model: 'model-a', priceSnapshot: null })
    store.recordUsage(admin.id, null, 0.1, null, null, { currency: 'USD', model: 'model-a', priceSnapshot: null })

    const report = store.costByCurrency('2000-01-01T00:00:00.000Z')
    assert.equal(report.buckets.length, 1, 'one bucket per currency label, not per raw column value')
    assert.equal(report.buckets[0]?.currency, 'USD')
    assert.equal(report.buckets[0]?.requests, 2)
    assert.equal(Number(report.buckets[0]?.amount.toFixed(10)), 0.3)
    assert.equal(report.unknownRequests, 0)
    assert.equal(report.semantics, 'exact')

    const { cookie } = sessionFor(built, admin)
    const page = await built.app.inject({ method: 'GET', url: '/admin/metrics', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    const start = page.body.indexOf('按币种成本')
    const end = page.body.indexOf('模型成本', start)
    assert.ok(start > 0 && end > start, 'the cost-by-currency table is on the page')
    const table = page.body.slice(start, end)
    assert.equal(table.match(/<code>USD<\/code>/g)?.length, 1, 'the table renders USD once')
    assert.match(table, /0\.3000 USD/, 'the one USD row shows the combined amount')
  } finally {
    await built.close()
  }
})

test('a job whose only ledger row is unknown still reads as an unknown cost', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'meter2', status: 'approved' })
    store.recordUsage(user.id, 'job_unknown', 0, null, null, { currency: null, model: 'unpriced-model', priceSnapshot: null, known: false })
    // #357: the per-job refusal keys on "no known ledger row", so an unknown row
    // must not be read as a zero-priced one.
    assert.equal(store.usageCountForJob('job_unknown'), 0)
    assert.equal(store.unknownUsageCountForJob('job_unknown'), 1)
  } finally {
    store.close()
  }
})

async function gatewayFor(options: { model: string; priceTable?: string; usage: unknown; headers?: Record<string, string> }): Promise<{ hit: () => number; close: () => Promise<void>; store: Store; user: ReturnType<typeof makeUser>; call: () => Promise<{ statusCode: number }> }> {
  let hits = 0
  const platform = await startFakeServer(async (request, response) => {
    hits += 1
    await readBody(request)
    json(response, 200, {
      id: 'x',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      ...(options.usage === null ? {} : { usage: options.usage }),
    }, options.headers ?? {})
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: options.model, pricePerTokenUsd: 0.0000002, ...(options.priceTable === undefined ? {} : { priceTable: options.priceTable }) },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: `gw${Math.random().toString(36).slice(2, 8)}`, status: 'approved', quota: 100 })
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({ id: `tok_${Math.random().toString(36).slice(2, 8)}`, userId: user.id, kind: 'pat', name: 'test', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
  return {
    hit: () => hits,
    close: async () => { await platform.close(); store.close() },
    store,
    user,
    call: async () => built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: { model: options.model, messages: [{ role: 'user', content: 'hi' }] },
    }),
  }
}

test('the gateway records the snapshot it charged, not the price of the row', async () => {
  const table = JSON.stringify([
    { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 },
  ])
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: table, usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 400 } } })
  try {
    const answer = await gateway.call()
    assert.equal(answer.statusCode, 200)
    assert.equal(gateway.hit(), 1)
    const row = gateway.store.get<{ cost_usd: number; currency: string | null; model: string | null; price_snapshot: string | null; cost_known: number }>(
      'SELECT cost_usd, currency, model, price_snapshot, cost_known FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.currency, 'USD')
    assert.equal(row?.model, 'gw-model')
    assert.equal(row?.cost_known, 1)
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.00164)
    assert.deepEqual(JSON.parse(String(row?.price_snapshot)), { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 })
    // The spend the quota is checked against is the same figure the row carries.
    assert.equal(Number(gateway.store.usageTotal(gateway.user.id).toFixed(10)), 0.00164)
  } finally {
    await gateway.close()
  }
})

test('the gateway records an unpriced model as unknown and says so in the audit log', async () => {
  // A configured table that does not list this model, which is the shape a new
  // provider has before someone adds its prices.
  const table = JSON.stringify([{ model: 'some-other-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 }])
  const gateway = await gatewayFor({ model: 'gw-unpriced', priceTable: table, usage: { prompt_tokens: 100, completion_tokens: 50 } })
  try {
    const answer = await gateway.call()
    assert.equal(answer.statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 0)
    assert.equal(row?.cost_usd, 0)
    assert.equal(row?.currency, null)
    const audit = gateway.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'request.cost_unknown'")
    assert.equal(Number(audit?.n), 1)
    // An unknown call is not a free one: it must not move the spend it could not measure.
    assert.equal(gateway.store.usageTotal(gateway.user.id), 0)
    assert.equal(gateway.store.costByCurrency('2000-01-01T00:00:00.000Z').semantics, 'lower_bound')
  } finally {
    await gateway.close()
  }
})

// #701: an aborted stream is one attempt the user consumed, so it writes exactly
// one ledger row. With a provider cost header the figure is known and spend moves;
// without one the row is `unknown` with `no_usage`, the audit and job event are
// written, and spend does not move. Before the fix the error path called no
// `finishCost`, so the call was missing from the ledger entirely.
async function abortedStreamGateway(headers: Record<string, string> = {}): Promise<{
  store: Store
  user: ReturnType<typeof makeUser>
  call: () => Promise<{ statusCode: number; body: string }>
  close: () => Promise<void>
}> {
  const platform = await startFakeServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream', ...headers })
    response.write('data: {"id":"x","choices":[{"delta":{"content":"part"}}]}\n\n')
    // The provider dies mid-stream: the client's response ends in ECONNRESET, not
    // in `end`, which is the path the gateway's error handler owns.
    setTimeout(() => { request.socket.destroy() }, 25)
  })
  const config = testConfig({
    llm: { baseUrl: `${platform.url}/v1`, key: 'platform-key', model: 'gw-abort', pricePerTokenUsd: 0.0000002 },
  })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'abort-user', status: 'approved', quota: 100 })
  const repo = store.createRepo({ id: 'repo_abort', userId: user.id, owner: 'o', name: 'abort', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  store.createJob({ id: 'job_abort', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({ id: 'tok_abort', userId: user.id, kind: 'job', name: 'job:job_abort', tokenHash: sha256Hex(raw), prefix: raw.slice(0, 8), expiresAt: null })
  return {
    store,
    user,
    call: () => built.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      payload: { model: 'ignored', messages: [{ role: 'user', content: 'hi' }], stream: true },
    }),
    close: async () => { await built.close(); await platform.close() },
  }
}

test('an aborted stream with no cost header writes one unknown row, one audit entry and one job event', async () => {
  const gateway = await abortedStreamGateway()
  try {
    await gateway.call()
    const rows = gateway.store.all<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger WHERE job_id = ?',
      'job_abort',
    )
    assert.equal(rows.length, 1, 'the aborted attempt is one ledger row, never zero')
    assert.equal(rows[0]?.cost_known, 0)
    assert.equal(rows[0]?.cost_usd, 0)
    assert.equal(rows[0]?.currency, null)
    const audit = gateway.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'request.cost_unknown'")
    assert.equal(Number(audit?.n), 1)
    const events = gateway.store.listJobEvents('job_abort').filter((event) => event.kind === 'request.cost_unknown')
    assert.equal(events.length, 1)
    assert.equal(gateway.store.userById(gateway.user.id)?.quota_used_usd, 0, 'unknown, never zero spend')
  } finally {
    await gateway.close()
  }
})

test('an aborted stream that carried a provider cost header records that figure as known', async () => {
  const gateway = await abortedStreamGateway({ 'x-litellm-response-cost': '0.0002' })
  try {
    await gateway.call()
    const rows = gateway.store.all<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger WHERE job_id = ?',
      'job_abort',
    )
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.cost_known, 1)
    assert.equal(rows[0]?.currency, 'USD')
    assert.equal(Number(rows[0]?.cost_usd.toFixed(10)), 0.0002)
    assert.equal(Number((gateway.store.userById(gateway.user.id)?.quota_used_usd ?? 0).toFixed(10)), 0.0002, 'the figure the provider billed moves spend')
  } finally {
    await gateway.close()
  }
})

test('a retry continues the budget of the job it continues', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'chain', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_chain', userId: user.id, owner: 'o', name: 'c', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    // One active job per repository, so each finished attempt is closed before
    // the next is created — the retry chain is a history, not concurrent work.
    const make = (id: string, retryOf: string | null) => {
      store.createJob({ id, repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', retryOf })
      store.updateJob(id, { status: 'succeeded', finished_at: new Date().toISOString() })
    }
    make('job_root', null)
    make('job_retry', 'job_root')
    make('job_retry2', 'job_retry')
    store.recordUsage(user.id, 'job_root', 0.5, null, repo.id)
    // The second attempt starts from a fresh job id, but it inherits the spend.
    assert.equal(store.usageForJobChain('job_retry'), 0.5)
    assert.equal(store.usageForJobChain('job_retry2'), 0.5)
    assert.equal(store.usageCountForJobChain('job_retry2'), 1)
    // An unknown row on the original is still unknown for the retry.
    store.recordUsage(user.id, 'job_root', 0, null, repo.id, { currency: null, model: 'unpriced', priceSnapshot: null, known: false })
    assert.equal(store.usageCountForJobChain('job_retry2'), 1)
    assert.equal(store.unknownUsageCountForJob('job_root'), 1)
    // A job that is not part of the chain is not charged for it.
    make('job_other', null)
    assert.equal(store.usageForJobChain('job_other'), 0)
  } finally {
    store.close()
  }
})

// #676 review, finding 1: the CNY quota is `quota_used_usd * USD_CNY_RATE`, so a
// row priced in CNY must not be added to that USD column; the ledger keeps it in
// its own bucket instead. The doc's own example table is CNY, which is why this
// path is the one that matters.
test('a call priced in CNY does not consume the USD quota', async () => {
  const cnyTable = JSON.stringify([
    { model: 'gw-cny', currency: 'CNY', inputPerToken: 0.00001, outputPerToken: 0.00002, cachedInputPerToken: 0.000001 },
  ])
  const gateway = await gatewayFor({ model: 'gw-cny', priceTable: cnyTable, usage: { prompt_tokens: 100, completion_tokens: 0 } })
  try {
    const answer = await gateway.call()
    assert.equal(answer.statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; currency: string | null; cost_known: number }>(
      'SELECT cost_usd, currency, cost_known FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.currency, 'CNY')
    assert.equal(row?.cost_known, 1)
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.001, 'the ledger row is the real CNY charge')
    // Folding 0.001 CNY into the USD column read 0.0072 CNY here: 7.2x the spend.
    const stored = gateway.store.userById(gateway.user.id)
    assert.equal(stored?.quota_used_usd, 0, 'the USD quota column is untouched by a CNY row')
    assert.equal(quotaView(stored!, testConfig()).usedCny, 0, 'so the CNY quota does not drain 7.2x too fast')
    // The spend is still reported, in the bucket it was charged in.
    const report = gateway.store.costByCurrency('2000-01-01T00:00:00.000Z')
    const bucket = report.buckets.find((entry) => entry.currency === 'CNY')
    assert.equal(bucket?.requests, 1)
    assert.equal(Number(bucket?.amount.toFixed(10)), 0.001)
  } finally {
    await gateway.close()
  }
})

test('a CNY row stays out of the per-job USD column but still counts as a priced call', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'cny-job', status: 'approved' })
    store.recordUsage(user.id, 'job_cny', 0.001, null, null, { currency: 'CNY', model: 'model-cny', priceSnapshot: null })
    store.recordUsage(user.id, 'job_cny', 0.002, null, null, { currency: 'USD', model: 'model-a', priceSnapshot: null })
    assert.equal(Number(store.usageForJob('job_cny').toFixed(10)), 0.002, 'the per-job USD figure sums USD rows only')
    assert.equal(Number(store.usageTotal(user.id).toFixed(10)), 0.002)
    assert.equal(store.usageCountForJob('job_cny'), 2, 'both rows are priced, so the job has a cost on record')
  } finally {
    store.close()
  }
})

// #676 review, finding 2: `retryOf: job.retry_of ?? job.id` named the grandparent,
// so a retry of a retry lost the middle attempt's rows. The chain walk is upward
// only, and every other producer names the immediate parent.
test('a retry names the attempt it continues, so a second retry keeps the middle spend', async () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig(), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
    const user = makeUser(store, { login: 'retry-chain', status: 'approved', quota: 100 })
    const repo = store.createRepo({ id: 'repo_retry_chain', userId: user.id, owner: 'o', name: 'chain', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_chain_root', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate', baseBranch: 'main' })
    store.updateJob('job_chain_root', { status: 'failed', finished_at: new Date().toISOString() })
    store.recordUsage(user.id, 'job_chain_root', 0.5, null, repo.id)

    const first = await jobs.retryJob('job_chain_root', user.id)
    assert.equal(first.ok, true, 'the first retry is created')
    const middle = first.job!
    store.updateJob(middle.id, { status: 'failed', finished_at: new Date().toISOString() })
    store.recordUsage(user.id, middle.id, 0.3, null, repo.id)

    const second = await jobs.retryJob(middle.id, user.id)
    assert.equal(second.ok, true, 'the retry of the retry is created')
    const last = second.job!
    // The grandparent form gave a chain of 0.55 against a real 0.8.
    assert.equal(last.retry_of, middle.id, 'a retry names the attempt it continues, not the root')
    assert.equal(Number(store.usageForJobChain(last.id).toFixed(10)), 0.8, 'the chain sums the root and the middle attempt')
    assert.equal(store.usageCountForJobChain(last.id), 2)
  } finally {
    store.close()
  }
})

test('the checkpoint sums the chain when the running job is a retry', async () => {
  const store = new Store(':memory:')
  try {
    const jobs = new Jobs(store, testConfig(), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
    const user = makeUser(store, { login: 'retry-budget', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_retry_budget', userId: user.id, owner: 'o', name: 'budget', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, jobBudgetCny: 0.05, jobBudgetAction: 'pause' })
    store.createJob({ id: 'job_budget_root', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate', baseBranch: 'main' })
    store.updateJob('job_budget_root', { status: 'failed', finished_at: new Date().toISOString() })
    // 0.004 USD is 0.0288 CNY: the attempt alone fits the 0.05 CNY cap, the two
    // attempts together (0.0576) do not. Only the chain can see that.
    store.recordUsage(user.id, 'job_budget_root', 0.004, null, repo.id)
    const secret = 'retry-budget-secret'
    store.createJob({ id: 'job_budget_retry', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: sha256Hex(secret), platformTokenHash: '', kind: 'iterate', baseBranch: 'main', retryOf: 'job_budget_root' })
    store.updateJob('job_budget_retry', { status: 'running', started_at: new Date().toISOString() })
    store.recordUsage(user.id, 'job_budget_retry', 0.004, null, repo.id)

    const result = await jobs.handleCallback('job_budget_retry', secret, { status: 'running', summary: 'checkpoint 1' })
    assert.equal(result.ok, true)
    assert.equal(store.getJob('job_budget_retry')?.status, 'paused', 'the retry inherits the spend that already crossed the budget')
  } finally {
    store.close()
  }
})

// #1724: a wrong JSON type in the price table used to be coerced by Number(),
// so `null` priced the call at 0 (a known zero) and `true` at 1 USD per token.
// A price is a finite number >= 0; a numeric string keeps working as the
// documented tolerance, every other JSON type is a malformed entry and dropped.
test('#1724 a malformed price entry is dropped instead of coerced', () => {
  const shape = (price: unknown) => JSON.stringify([{ model: 'platform-model', currency: 'USD', inputPerToken: price, outputPerToken: price, cachedInputPerToken: price }])
  assert.equal(parsePriceTable(shape(null)).size, 0, 'null is not the number zero')
  assert.equal(parsePriceTable(shape(true)).size, 0, 'true is not the number one')
  assert.equal(parsePriceTable(shape('')).size, 0, 'an empty string is not the number zero')
  assert.equal(parsePriceTable(shape([])).size, 0, 'an array is not a number even when Number([]) is 0')
  assert.equal(parsePriceTable(shape({})).size, 0, 'an object is not a number')

  const numeric = parsePriceTable(shape('0.000002'))
  assert.equal(numeric.size, 1, 'a numeric string stays accepted')
  assert.equal(numeric.get('platform-model')?.inputPerToken, 0.000002)
})

// #1724, gateway half: the configured table still lists another model, so the
// malformed entry is a dropped entry (`no_price`), not an empty table that
// falls back to the single platform price in `priceTableFor`.
test('#1724 a null price writes an unknown row and never moves the quota', async () => {
  const fixture = JSON.stringify([
    { model: 'other-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 },
    { model: 'gw-model', currency: 'USD', inputPerToken: null, outputPerToken: null, cachedInputPerToken: null },
  ])
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: fixture, usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 0, 'the call is unknown, not an exactly-known zero')
    assert.equal(row?.cost_usd, 0)
    assert.equal(row?.currency, null)
    assert.equal(Number(gateway.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'request.cost_unknown'")?.n), 1)
    assert.equal(gateway.store.usageTotal(gateway.user.id), 0, 'an unknown call does not move the spend')
  } finally {
    await gateway.close()
  }
})

test('#1724 a boolean price never charges above the numeric value', async () => {
  const fixture = JSON.stringify([
    { model: 'other-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 },
    { model: 'gw-model', currency: 'USD', inputPerToken: true, outputPerToken: true, cachedInputPerToken: true },
  ])
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: fixture, usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number }>(
      'SELECT cost_usd, cost_known FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 0, 'a malformed entry is unknown, never a 1500 USD charge')
    assert.equal(row?.cost_usd, 0)
    assert.equal(gateway.store.usageTotal(gateway.user.id), 0)
  } finally {
    await gateway.close()
  }
})

// #1724, the second deliberate gateway shape (#1724 AC2): a table whose every
// entry is malformed parses empty, so `priceTableFor` takes the configured
// per-token price. The call is a known charge at that fallback rate — not the
// unfixed tip's known zero and not the all-`true` table's 1500 USD. Changing
// which table `priceTableFor` chooses is follow-up card #1733.
// #1733 overturns the #1724 half of this pin: the fallback is for a deployment
// with no table, and a configured table that parses to nothing is a
// misconfiguration. It still asserts "not a fabricated charge" — the answer is
// an unknown row, not zero and not the fallback rate.
test('#1724/#1733 an all-malformed table is unknown, not the configured fallback', async () => {
  for (const [label, price] of [['null', null], ['true', true]] as const) {
    const fixture = JSON.stringify([
      { model: 'gw-model', currency: 'USD', inputPerToken: price, outputPerToken: price, cachedInputPerToken: price },
    ])
    const gateway = await gatewayFor({ model: 'gw-model', priceTable: fixture, usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })
    try {
      assert.equal((await gateway.call()).statusCode, 200)
      const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>(
        'SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1',
      )
      assert.ok(row !== undefined, `the ${label} table writes a ledger row`)
      assert.equal(row.cost_known, 0, `the ${label} table is a misconfiguration, not a fallback-priced deployment`)
      assert.equal(row.cost_usd, 0, `the ${label} table must not invent the fallback charge`)
      assert.equal(row.currency, null)
      assert.equal(gateway.store.usageTotal(gateway.user.id), 0, `the ${label} unknown call must not move the spend`)
      const audit = gateway.store.get<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'request.cost_unknown' ORDER BY id DESC LIMIT 1")
      assert.ok((audit?.detail ?? '').includes('PLATFORM_LLM_PRICE_TABLE'), `the ${label} audit reason names the configured table`)
    } finally {
      await gateway.close()
    }
  }
})

// #1724, the usage half: `Number(null)` made an absent count a measured zero.
// With both splits absent and only a total present, card #1725 owns the answer:
// the split cannot be derived, so the call is unpriced rather than a 0-amount
// priced row (the card defers this shape to the derivation rule).
test('#1724 a null token count is absent, not a measured zero', () => {
  const priced = requestCost({ prompt_tokens: null, completion_tokens: null, total_tokens: 10 }, 'model-a', table)
  assert.equal(priced.known, false)
  if (priced.known) return
  assert.equal(priced.reason, 'no_tokens')
})

// #1725: `total_tokens` is the sum of the split, so a missing completion count
// is derived from it exactly like a missing prompt count already is.
const derivationTable = parsePriceTable(JSON.stringify([
  { model: 'derive-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.00001, cachedInputPerToken: 0.0000001 },
]))

test('#1725 a missing completion count is derived from the total, not priced as zero', () => {
  const priced = requestCost({ prompt_tokens: 10, total_tokens: 1000 }, 'derive-model', derivationTable)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.tokens.input, 10)
  assert.equal(priced.tokens.completion, 990)
  assert.equal(Number(priced.amount.toFixed(10)), 0.00991, '10 input + 990 output tokens, not 10 input alone')
})

test('#1725 the prompt-missing direction still derives and is pinned', () => {
  const priced = requestCost({ completion_tokens: 100, total_tokens: 1000 }, 'derive-model', derivationTable)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.tokens.input, 900)
  assert.equal(priced.tokens.completion, 100)
  assert.equal(Number(priced.amount.toFixed(10)), 0.0019)
})

test('#1725 a total with no derivable split is unknown, and a negative split is not clamped', () => {
  const onlyTotal = requestCost({ total_tokens: 1000 }, 'derive-model', derivationTable)
  assert.equal(onlyTotal.known, false)
  if (!onlyTotal.known) assert.equal(onlyTotal.reason, 'no_tokens')

  // 200 prompt tokens cannot fit in a 100-token total: the provider numbers are
  // inconsistent, and the card says unknown, never a fabricated zero completion.
  const inconsistent = requestCost({ prompt_tokens: 200, total_tokens: 100 }, 'derive-model', derivationTable)
  assert.equal(inconsistent.known, false)
  if (!inconsistent.known) assert.equal(inconsistent.reason, 'no_tokens')
})

test('#1725 the gateway prices a derived completion split as a known row', async () => {
  const fixture = JSON.stringify([
    { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.00001, cachedInputPerToken: 0.0000001 },
  ])
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: fixture, usage: { prompt_tokens: 10, total_tokens: 1000 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 1)
    assert.equal(row?.currency, 'USD')
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.00991)
    assert.equal(Number(gateway.store.usageTotal(gateway.user.id).toFixed(10)), 0.00991)
  } finally {
    await gateway.close()
  }
})

test('#1725 the gateway writes an unknown row when only the total arrives', async () => {
  const fixture = JSON.stringify([
    { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.00001, cachedInputPerToken: 0.0000001 },
  ])
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: fixture, usage: { total_tokens: 1000 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>(
      'SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 0)
    assert.equal(row?.cost_usd, 0)
    assert.equal(row?.currency, null)
    assert.equal(Number(gateway.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'request.cost_unknown'")?.n), 1)
    assert.equal(gateway.store.usageTotal(gateway.user.id), 0)
  } finally {
    await gateway.close()
  }
})

// #1726: the two cached-token spellings name the same subset, so a zero from
// one must not shadow a positive count in the other.
test('#1726 a zero nested cached count does not shadow the flat count', () => {
  const priced = requestCost({
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
    prompt_tokens_details: { cached_tokens: 0 },
    prompt_cache_hit_tokens: 500,
  }, 'derive-model', derivationTable)
  assert.equal(priced.known, true)
  if (!priced.known) return
  assert.equal(priced.tokens.cached, 500)
  // 500 input at 1e-6, 500 cached at 1e-7, 100 output at 1e-5.
  assert.equal(Number(priced.amount.toFixed(10)), 0.00155)
})

test('#1726 cached-token pinning: nested only, flat only, clamp, and absent types', () => {
  const cachedOf = (usage: Record<string, unknown>) => {
    const priced = requestCost(usage, 'derive-model', derivationTable)
    assert.equal(priced.known, true)
    return priced.known ? priced.tokens.cached : -1
  }
  assert.equal(cachedOf({ prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 300 } }), 300)
  assert.equal(cachedOf({ prompt_tokens: 1000, completion_tokens: 0, prompt_cache_hit_tokens: 500 }), 500)
  assert.equal(cachedOf({ prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1500 } }), 1000, 'clamped to the input count')
  // Same type rule as the price parser (#1724): a non-number is absent, not 0.
  assert.equal(cachedOf({ prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: '' }, prompt_cache_hit_tokens: 500 }), 500)
})

test('#1726 the gateway charges the max cached count and keeps the snapshot', async () => {
  const entry = { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.00001, cachedInputPerToken: 0.0000001 }
  const gateway = await gatewayFor({
    model: 'gw-model',
    priceTable: JSON.stringify([entry]),
    usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 500 },
  })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; price_snapshot: string | null }>(
      'SELECT cost_usd, cost_known, price_snapshot FROM quota_ledger ORDER BY id DESC LIMIT 1',
    )
    assert.equal(row?.cost_known, 1)
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.00155)
    assert.equal(Number(gateway.store.usageTotal(gateway.user.id).toFixed(10)), 0.00155)
    assert.deepEqual(JSON.parse(String(row?.price_snapshot)), entry)
  } finally {
    await gateway.close()
  }
})

// #1733: "a table is configured and every entry in it was dropped" is not "the
// deployment has no table yet". The fallback rate is a deployment default, not
// the operator's price, so charging it invents a figure nobody configured.
test('#1733 a configured price table that parses to nothing is unknown, not fallback-priced', async () => {
  const table = JSON.stringify([{ model: 'gw-model', currency: 'USD', inputPerToken: null, outputPerToken: null, cachedInputPerToken: null }])
  const errors: string[] = []
  const originalError = log.error
  log.error = (message: string) => { errors.push(message) }
  const gateway = await gatewayFor({ model: 'gw-model', priceTable: table, usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    assert.equal((await gateway.call()).statusCode, 200)
    const rows = gateway.store.all<{ cost_usd: number; cost_known: number; currency: string | null }>('SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id')
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.cost_known, 0, 'a misconfigured table must not be priced from the fallback')
      assert.equal(row.cost_usd, 0)
      assert.equal(row.currency, null)
    }
    const audit = gateway.store.all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'request.cost_unknown' ORDER BY id")
    assert.equal(audit.length, 2)
    assert.ok(audit.every((entry) => entry.detail.includes('PLATFORM_LLM_PRICE_TABLE')), 'the audit reason names the configured-but-empty table')
    // An unknown call is not a free one: the spend it could not measure must not move.
    assert.equal(gateway.store.usageTotal(gateway.user.id), 0)
    // Once per app, not per request: two calls, one error line.
    assert.equal(errors.filter((message) => message.includes('PLATFORM_LLM_PRICE_TABLE')).length, 1)
  } finally {
    log.error = originalError
    await gateway.close()
  }
})

test('#1733 an unset price table keeps the per-token fallback', async () => {
  const gateway = await gatewayFor({ model: 'gw-model', usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })
  try {
    assert.equal((await gateway.call()).statusCode, 200)
    const row = gateway.store.get<{ cost_usd: number; cost_known: number; currency: string | null }>('SELECT cost_usd, cost_known, currency FROM quota_ledger ORDER BY id DESC LIMIT 1')
    assert.equal(row?.cost_known, 1, 'the fallback exists for a deployment with no table')
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.0003)
    assert.equal(row?.currency, 'USD')
    assert.equal(Number(gateway.store.usageTotal(gateway.user.id).toFixed(10)), 0.0003)
  } finally {
    await gateway.close()
  }
})

test('#1733 a good entry beside a dropped one keeps the filter and the price', async () => {
  const table = JSON.stringify([
    { model: 'gw-model', currency: 'USD', inputPerToken: 0.000001, outputPerToken: 0.000002, cachedInputPerToken: 0.0000001 },
    { model: 'gw-dropped', currency: 'USD', inputPerToken: null, outputPerToken: null, cachedInputPerToken: null },
  ])
  const priced = await gatewayFor({ model: 'gw-model', priceTable: table, usage: { prompt_tokens: 1000, completion_tokens: 500 } })
  try {
    assert.equal((await priced.call()).statusCode, 200)
    const row = priced.store.get<{ cost_known: number; cost_usd: number }>('SELECT cost_known, cost_usd FROM quota_ledger ORDER BY id DESC LIMIT 1')
    assert.equal(row?.cost_known, 1)
    assert.equal(Number(row?.cost_usd.toFixed(10)), 0.002)
  } finally {
    await priced.close()
  }
  const dropped = await gatewayFor({ model: 'gw-dropped', priceTable: table, usage: { prompt_tokens: 1000, completion_tokens: 500 } })
  try {
    assert.equal((await dropped.call()).statusCode, 200)
    const row = dropped.store.get<{ cost_known: number; cost_usd: number }>('SELECT cost_known, cost_usd FROM quota_ledger ORDER BY id DESC LIMIT 1')
    assert.equal(row?.cost_known, 0, 'the dropped entry stays no_price, never fallback-priced')
    assert.equal(row?.cost_usd, 0)
    const audit = dropped.store.get<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'request.cost_unknown' ORDER BY id DESC LIMIT 1")
    assert.ok((audit?.detail ?? '').includes('no_price'))
  } finally {
    await dropped.close()
  }
})

// #2084: Number() coerces prefixed strings, so a hex/binary/octal price was a
// much larger real price and a hex token count was billed as a real count.
test('#2084 non-decimal strings are malformed in price entries and token counts', () => {
  const shape = (price: unknown) => JSON.stringify([{ model: 'platform-model', currency: 'USD', inputPerToken: price, outputPerToken: price, cachedInputPerToken: price }])
  for (const bad of ['0x10', '0b10', '0o10', 'Infinity', 'NaN', '0.2abc', ' ', '\t', '1e400']) {
    assert.equal(parsePriceTable(shape(bad)).size, 0, `${JSON.stringify(bad)} is not a decimal price`)
  }
  const hexTable = parsePriceTable('[{"model":"hex-model","currency":"USD","inputPerToken":"0x10","outputPerToken":2,"cachedInputPerToken":0}]')
  assert.equal(hexTable.has('hex-model'), false, 'a hex price entry is dropped')

  for (const [value, expected] of [['0', 0], ['16', 16], [' 0.5 ', 0.5], ['1e3', 1000]] as const) {
    const accepted = parsePriceTable(shape(value))
    assert.equal(accepted.get('platform-model')?.inputPerToken, expected, `${JSON.stringify(value)} stays a valid decimal price`)
  }
  for (const value of [0, 0.000002]) {
    assert.equal(parsePriceTable(shape(value)).get('platform-model')?.inputPerToken, value, 'a JSON number stays accepted')
  }

  const decimal = parsePriceTable(JSON.stringify([
    { model: 'decimal-model', currency: 'USD', inputPerToken: 1, outputPerToken: 1, cachedInputPerToken: 0 },
  ]))
  assert.deepEqual(requestCost({ prompt_tokens: '0x10', completion_tokens: '0b10' }, 'decimal-model', decimal), {
    known: false,
    model: 'decimal-model',
    reason: 'no_tokens',
  })
  const decimalStrings = requestCost({ prompt_tokens: '16', completion_tokens: '2' }, 'decimal-model', decimal)
  assert.equal(decimalStrings.known, true)
  if (decimalStrings.known) assert.equal(decimalStrings.amount, 18)

  assert.deepEqual(requestCost({ prompt_tokens: '0x10', total_tokens: '18' }, 'decimal-model', decimal), {
    known: false,
    model: 'decimal-model',
    reason: 'no_tokens',
  })
  const ignoredCached = requestCost({
    prompt_tokens: 16,
    completion_tokens: 2,
    prompt_tokens_details: { cached_tokens: '0x10' },
  }, 'decimal-model', decimal)
  assert.equal(ignoredCached.known, true)
  if (ignoredCached.known) {
    assert.equal(ignoredCached.tokens.cached, 0, 'a hex cached count is ignored')
    assert.equal(ignoredCached.amount, 18)
  }
})
