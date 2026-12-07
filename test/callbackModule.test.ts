// #1227: the callback seam on its own. `src/jobs/callback.ts` holds the guard,
// the lock and the terminal transition decision; `Jobs` supplies the context.
// This suite pins the answers that leave the module, including the two the route
// needs but `test/mergeBinding.test.ts` never reaches (it calls `handleCallback`
// directly, so `src/app.ts` is not exercised there).

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { JobSpans } from '../src/jobs/jobSpans.js'
import { MockRunner } from '../src/jobs/mock.js'
import { handleCallback, type CallbackContext } from '../src/jobs/callback.js'
import { sha256Hex } from '../src/lib/secrets.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

interface Job {
  id: string
  secret: string
  repoId: string
}

function seed(store: Store, name: string, options: { kind?: string } = {}): Job {
  const user = makeUser(store, { login: `cb-${name}`, status: 'approved' })
  const repo = store.createRepo({ id: `repo_cb_${name}`, userId: user.id, owner: 'acme', name: 'app', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  const id = `job_cb_${name}`
  const secret = `secret-${name}`
  store.createJob({ id, repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: sha256Hex(secret), platformTokenHash: '', kind: options.kind ?? 'iterate' })
  return { id, secret, repoId: repo.id }
}

// A stand-in for the class's guarded transition: it claims only while the row is
// still open, writes the terminal state and the fingerprint, and reports whether
// this delivery won. That is exactly the contract `CallbackContext.finish`
// carries, so the module's own decisions are what the assertions measure.
function claimingFinish(store: Store): CallbackContext['finish'] {
  return (jobId, result, _revoke, _attribution, _evidence, fingerprint) =>
    store.claimJobTerminal(jobId, result.status, fingerprint ?? null, { finished_at: new Date().toISOString() })
}

function contextFor(store: Store, options: { finish?: CallbackContext['finish'] } = {}): CallbackContext {
  return {
    store,
    config: testConfig(),
    jobSpans: new JobSpans(store),
    locks: new Map(),
    finish: options.finish ?? claimingFinish(store),
    verifyAndMaybeMerge: async () => {},
    releasePendingFollowups: async () => {},
    releasePendingMention: async () => {},
    queueReviewFollowUps: async () => {},
    enforceJobBudget: async () => {},
    // #1642: the module asks the class for the resolved pair; the stub keeps the
    // pre-card column read so these cases measure the callback decisions alone.
    resolvedStageMerge: (repo) => ({ stageMode: repo.stage_mode, mergeMethod: repo.merge_method }),
    consumeCoordination: () => false,
    pastHardTimeout: () => false,
  }
}

// Test's #1479 addendum (recorded on #1227, comment 7348428884): the route, not
// the module, is what reads the bearer secret and maps the answer to a status.
// A missing header and a wrong secret must both be 401, and neither may move the
// job off `queued` — a refused delivery is not a dispatch.
test('AC3: the callback route answers 401 for a missing and for a wrong bearer secret', async () => {
  const store = new Store(':memory:')
  const job = seed(store, 'route')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const missing = await built.app.inject({
      method: 'POST',
      url: `/api/jobs/${job.id}/callback`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ status: 'succeeded', summary: 'done' }),
    })
    assert.equal(missing.statusCode, 401, 'no Authorization header is a 401')
    assert.deepEqual(JSON.parse(missing.body), { error: 'bad callback secret' })

    const wrong = await built.app.inject({
      method: 'POST',
      url: `/api/jobs/${job.id}/callback`,
      headers: { authorization: 'Bearer not-the-secret', 'content-type': 'application/json' },
      payload: JSON.stringify({ status: 'succeeded', summary: 'done' }),
    })
    assert.equal(wrong.statusCode, 401, 'a wrong bearer secret is a 401')

    assert.equal(store.getJob(job.id)?.status, 'queued', 'both refusals leave the job queued')
    assert.equal(store.getJob(job.id)?.callback_fingerprint, null, 'and record no terminal report')
  } finally {
    await built.close()
  }
})

test('AC3: a wrong secret is refused before the per-job lock is taken', async () => {
  const store = new Store(':memory:')
  const job = seed(store, 'lock')
  const ctx = contextFor(store)
  try {
    const unknown = await handleCallback(ctx, 'job_missing', 'any-secret', { status: 'succeeded' })
    assert.deepEqual(unknown, { ok: false, status: 404, error: 'job not found' })

    const wrong = await handleCallback(ctx, job.id, 'not-the-secret', { status: 'succeeded' })
    assert.deepEqual(wrong, { ok: false, status: 401, error: 'bad callback secret' })
    assert.equal(ctx.locks.size, 0, 'a refusal never leaves a lock entry behind')
    assert.equal(store.getJob(job.id)?.status, 'queued')
  } finally {
    store.close()
  }
})

test('AC3: a replayed terminal report is a duplicate, a contradicting one is a conflict', async () => {
  const store = new Store(':memory:')
  const job = seed(store, 'replay')
  const ctx = contextFor(store)
  try {
    const first = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', branch: 'dev/one', summary: 'done' })
    assert.deepEqual(first, { ok: true })

    const replay = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', branch: 'dev/one', summary: 'done' })
    assert.deepEqual(replay, { ok: true, duplicate: true }, 'the same report is a no-op the bridge can trust')

    const other = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', branch: 'dev/two', summary: 'done' })
    assert.deepEqual(other, { ok: false, status: 409, error: 'job already finished' })
    assert.equal(store.getJob(job.id)?.branch, null, 'the losing delivery writes nothing')
  } finally {
    store.close()
  }
})

test('AC3: a pull request URL from another repository is never stored', async () => {
  const store = new Store(':memory:')
  const job = seed(store, 'prurl')
  const seen: Array<{ prUrl?: string | null }> = []
  const finish: CallbackContext['finish'] = (jobId, result, _revoke, _attribution, _evidence, fingerprint) => {
    seen.push({ prUrl: result.prUrl })
    return store.claimJobTerminal(jobId, result.status, fingerprint ?? null, {})
  }
  const ctx = contextFor(store, { finish })
  try {
    const foreign = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', prUrl: 'https://github.com/attacker/app/pull/1' })
    assert.deepEqual(foreign, { ok: true })
    assert.deepEqual(seen, [{ prUrl: null }], 'the foreign link is dropped, not carried into the class')
    assert.equal(store.getJob(job.id)?.pr_url, null, 'and the row keeps no such link')

    // A fresh job, because the first one is terminal now; the same bytes on the
    // repository's own origin survive.
    const own = seed(store, 'prurl-own')
    const accepted = await handleCallback(ctx, own.id, own.secret, { status: 'succeeded', prUrl: 'https://github.com/acme/app/pull/7' })
    assert.deepEqual(accepted, { ok: true })
    assert.deepEqual(seen[1], { prUrl: 'https://github.com/acme/app/pull/7' })
  } finally {
    store.close()
  }
})

test('AC3: a transition the class refuses is answered 409, never ok', async () => {
  const store = new Store(':memory:')
  const job = seed(store, 'fence')
  // The epoch fence lives inside `finish` (the compare-and-set on the attempt
  // row); the module only learns that it lost. A false answer is the conflict
  // the route must turn into 409 rather than a second success.
  const ctx = contextFor(store, { finish: () => false })
  try {
    const answer = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', summary: 'done' })
    assert.deepEqual(answer, { ok: false, status: 409, error: 'job already finished' })
    assert.equal(store.getJob(job.id)?.status, 'queued', 'a refused transition leaves the row alone')
  } finally {
    store.close()
  }
})

// #1656: the review callback accepted ten follow-ups and silently discarded the
// rest. The cap is now a refusal in the same shape as the per-entry refusals:
// after the entries are validated, before the fingerprint or any write, and it
// names the first index the caller has to drop.
function reviewJob(store: Store, name: string): Job {
  const job = seed(store, name, { kind: 'review' })
  store.updateJob(job.id, { status: 'running' })
  return job
}

function usableFollowUps(count: number): Array<{ prUrl: string; branch: string }> {
  return Array.from({ length: count }, (_, index) => ({
    prUrl: `https://github.com/acme/app/pull/${String(10 + index)}`,
    branch: `fledge/fix-${String(index)}`,
  }))
}

test('#1656 AC 1: eleven usable follow-ups are refused by the cap, not dropped', async () => {
  const store = new Store(':memory:')
  const job = reviewJob(store, 'follow-up-cap')
  const queued: unknown[][] = []
  const ctx = contextFor(store)
  ctx.queueReviewFollowUps = async (_job, followUps) => {
    queued.push(followUps)
  }
  try {
    const before = store.getJob(job.id)!
    const result = await handleCallback(ctx, job.id, job.secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: usableFollowUps(11),
    })
    assert.deepEqual(result, { ok: false, status: 400, error: 'too many follow-ups: followUps[10] and later (at most 10)' })
    assert.equal(queued.length, 0, 'a refused list queues nothing')
    const after = store.getJob(job.id)!
    assert.equal(after.status, 'running', 'the job is still open for a corrected payload')
    assert.equal(after.callback_fingerprint, before.callback_fingerprint, 'no fingerprint is written')
    assert.equal(after.decision_json, before.decision_json, 'no decision is written')
  } finally {
    store.close()
  }
})

test('#1656 AC 2: ten usable follow-ups still queue ten', async () => {
  const store = new Store(':memory:')
  const job = reviewJob(store, 'follow-up-ten')
  const queued: unknown[][] = []
  const ctx = contextFor(store)
  ctx.queueReviewFollowUps = async (_job, followUps) => {
    queued.push(followUps)
  }
  try {
    const result = await handleCallback(ctx, job.id, job.secret, {
      status: 'succeeded',
      summary: 'done',
      followUps: usableFollowUps(10),
    })
    assert.deepEqual(result, { ok: true })
    assert.equal(queued.length, 1, 'the accepted list is queued once')
    assert.equal(queued[0]?.length, 10, 'all ten survive')
  } finally {
    store.close()
  }
})

test('#1656 AC 3: a bad entry before the cap keeps the per-entry refusal', async () => {
  const store = new Store(':memory:')
  const job = reviewJob(store, 'follow-up-bad-before-cap')
  const ctx = contextFor(store)
  try {
    const entries = usableFollowUps(11)
    entries[2] = { prUrl: 'https://github.com/acme/app/pull/30', branch: 'not a branch' }
    const result = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', summary: 'done', followUps: entries })
    assert.deepEqual(result, { ok: false, status: 400, error: 'invalid follow-up branch: followUps[2].branch' })
  } finally {
    store.close()
  }
})

test('#1656 AC 4: an entry past the cap answers the cap, not an index the caller cannot act on', async () => {
  const store = new Store(':memory:')
  const job = reviewJob(store, 'follow-up-bad-after-cap')
  const ctx = contextFor(store)
  try {
    const entries: Array<{ prUrl: string; branch: string }> = usableFollowUps(12)
    entries[11] = { prUrl: 'https://github.com/acme/app/pull/40', branch: 'not a branch' }
    const result = await handleCallback(ctx, job.id, job.secret, { status: 'succeeded', summary: 'done', followUps: entries })
    assert.deepEqual(result, { ok: false, status: 400, error: 'too many follow-ups: followUps[10] and later (at most 10)' })
  } finally {
    store.close()
  }
})
