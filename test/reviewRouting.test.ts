// #1395: the review packet and the persisted routing decision. The packet is
// rendered from the stored row, never recomputed from a live `CODEOWNERS`, so
// the replay cases below rewrite the file after the decision and still read the
// answer the decision saw.

import test from 'node:test'
import assert from 'node:assert/strict'

import { Store } from '../src/db.js'
import {
  getReviewRouting,
  getReviewRoutingByJob,
  insertReviewRouting,
  reviewRoutingLoad,
} from '../src/db/reviewRouting.js'
import { MAX_DECISION_SLOTS, MAX_RULES } from '../src/lib/codeowners.js'
import { REVIEW_LOAD_LIMIT, buildReviewPacket, changedPathsFromListing, queueRoutedReview, releasePendingRoutedReviews } from '../src/jobs/reviewRouting.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { GithubApp } from '../src/repos/app.js'
import { json, makeTerminalJob, makeUser, startFakeServer, testConfig } from './helpers.js'
const TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

const AUTH = { '.github/CODEOWNERS': '/src/auth/ @Auth-Owner\n/src/jobs/ @jobs-owner\n' }

function packet(overrides: Partial<Parameters<typeof buildReviewPacket>[0]> = {}) {
  return buildReviewPacket({
    changedPaths: ['src/auth/session.ts'],
    files: AUTH,
    maintainer: 'maintainer',
    load: {},
    ...overrides,
  })
}

test('an auth path names the matched owner, the rule file and its line', () => {
  const decision = packet()
  assert.deepEqual(decision.requiredOwners, ['Auth-Owner'], 'the rule is the source of the required owner, not a global roster')
  assert.equal(decision.reviewer, 'Auth-Owner', 'the matched owner is assigned')
  assert.equal(decision.rulePath, '.github/CODEOWNERS')
  assert.equal(decision.ruleLine, 1)
  assert.equal(decision.fallbackReason, null)
})

// #1523: the two absences used to share one token; they now name the cause, so
// this pair asserts the split rather than collapsing it.
test('an unmatched path records the maintainer fallback by name, with its own cause', () => {
  const decision = packet({ changedPaths: ['README.md'] })
  assert.deepEqual(decision.requiredOwners, [])
  assert.equal(decision.reviewer, 'maintainer')
  assert.equal(decision.fallbackReason, 'no-rule-matched-paths')
  assert.equal(decision.rulePath, null)
})

test('a missing CODEOWNERS is the maintainer fallback with its own cause, not an error', () => {
  const decision = packet({ files: {} })
  assert.equal(decision.fallbackReason, 'no-codeowners-file')
  assert.equal(decision.reviewer, 'maintainer')
})

test('an overloaded owner is skipped only with the token and the figure behind it', () => {
  const decision = packet({
    files: { CODEOWNERS: '/src/auth/ @heavy\n' },
    load: { heavy: REVIEW_LOAD_LIMIT },
  })
  assert.equal(decision.reviewer, 'maintainer', 'the overloaded owner is not assigned')
  assert.equal(decision.fallbackReason, 'owner-overloaded')
  assert.equal(decision.loadAtDecision, REVIEW_LOAD_LIMIT, 'the row keeps the load that triggered the skip')
})

test('an owner below the limit is assigned without a fallback token', () => {
  const decision = packet({
    files: { CODEOWNERS: '/src/auth/ @heavy\n' },
    load: { heavy: REVIEW_LOAD_LIMIT - 1 },
  })
  assert.equal(decision.reviewer, 'heavy')
  assert.equal(decision.fallbackReason, null)
  assert.equal(decision.loadAtDecision, REVIEW_LOAD_LIMIT - 1)
})

test('a rule naming several individuals takes the first owner below the limit', () => {
  const decision = packet({
    files: { CODEOWNERS: '/src/auth/ @first @second\n' },
    load: { first: REVIEW_LOAD_LIMIT, second: 0 },
  })
  assert.equal(decision.reviewer, 'second')
  assert.equal(decision.fallbackReason, null)
})

test('a team-only rule is never load-skipped and records `team-entry-unexpanded`', () => {
  const decision = packet({
    files: { CODEOWNERS: '/src/auth/ @org/auth-team\n' },
    load: { 'org/auth-team': 99 },
  })
  assert.deepEqual(decision.requiredOwners, [], 'a team entry has no approvable login to store')
  assert.equal(decision.reviewer, 'maintainer')
  assert.equal(decision.fallbackReason, 'team-entry-unexpanded')
  assert.equal(decision.loadAtDecision, null, 'the rule was skipped for its shape, not its load')
})

test('a mixed rule routes to its individual owner and never load-checks the team', () => {
  const decision = packet({
    files: { CODEOWNERS: '/src/auth/ @org/auth-team @solo\n' },
    load: { 'org/auth-team': 99 },
  })
  assert.equal(decision.reviewer, 'solo')
  assert.equal(decision.fallbackReason, null)
})

test('an address-only rule cannot be routed and records `owner-unavailable`', () => {
  const decision = packet({ files: { CODEOWNERS: '/src/auth/ auth@example.com\n' } })
  assert.equal(decision.reviewer, 'maintainer')
  assert.equal(decision.fallbackReason, 'owner-unavailable')
})

test('the stored decision replays without re-reading CODEOWNERS', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const repo = store.createRepo({ id: 'repo_routing_replay', userId: user.id, owner: 'octo', name: 'replay', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const decision = packet()
    insertReviewRouting(store, {
      repoId: repo.id,
      jobId: 'job_review_replay',
      prUrl: 'https://github.com/octo/replay/pull/7',
      decidedAt: '2026-12-02T06:00:00.000Z',
      ...decision,
    })
    // The file changed after the decision: the row must not follow it.
    const rewritten = { '.github/CODEOWNERS': '/src/auth/ @someone-else\n' }
    assert.equal(packet({ files: rewritten }).reviewer, 'someone-else')
    const replayed = getReviewRouting(store, repo.id, 'https://github.com/octo/replay/pull/7')
    assert.ok(replayed !== undefined)
    assert.deepEqual(replayed.required_owners, ['Auth-Owner'])
    assert.equal(replayed.reviewer, 'Auth-Owner')
    assert.equal(replayed.rule_path, '.github/CODEOWNERS')
    assert.equal(replayed.rule_line, 1)
  } finally {
    store.close()
  }
})

test('two repositories never share a packet', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const repoA = store.createRepo({ id: 'repo_routing_a', userId: user.id, owner: 'octo', name: 'a', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const repoB = store.createRepo({ id: 'repo_routing_b', userId: user.id, owner: 'octo', name: 'b', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const prUrl = 'https://github.com/octo/shared/pull/1'
    insertReviewRouting(store, { repoId: repoA.id, jobId: 'job_a', prUrl, decidedAt: '2026-12-02T06:00:00.000Z', ...packet({ files: { CODEOWNERS: '/src/auth/ @a-owner\n' } }) })
    insertReviewRouting(store, { repoId: repoB.id, jobId: 'job_b', prUrl, decidedAt: '2026-12-02T06:00:00.000Z', ...packet({ files: { CODEOWNERS: '/src/auth/ @b-owner\n' } }) })
    assert.deepEqual(getReviewRouting(store, repoA.id, prUrl)?.required_owners, ['a-owner'])
    assert.deepEqual(getReviewRouting(store, repoB.id, prUrl)?.required_owners, ['b-owner'])
  } finally {
    store.close()
  }
})

test('load counts only queued or running review jobs, per reviewer', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const makeRepo = (suffix: string) => store.createRepo({ id: `repo_routing_load_${suffix}`, userId: user.id, owner: 'octo', name: `load-${suffix}`, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const queuedRepo = makeRepo('queued')
    const runningRepo = makeRepo('running')
    const doneRepo = makeRepo('done')
    const queued = store.createJob({ id: 'job_load_queued', repoId: queuedRepo.id, userId: user.id, trigger: 'schedule', goal: 'review', callbackHash: 'h1', platformTokenHash: '', kind: 'review' })
    const running = store.createJob({ id: 'job_load_running', repoId: runningRepo.id, userId: user.id, trigger: 'schedule', goal: 'review', callbackHash: 'h2', platformTokenHash: '', kind: 'review' })
    store.updateJob(running.id, { status: 'running' })
    const done = makeTerminalJob(store, { id: 'job_load_done', repoId: doneRepo.id, userId: user.id, trigger: 'schedule', goal: 'review', callbackHash: 'h3', platformTokenHash: '', kind: 'review' })
    for (const job of [queued, running, done]) {
      insertReviewRouting(store, { repoId: job.repo_id, jobId: job.id, prUrl: `https://github.com/octo/load/pull/${job.id}`, decidedAt: '2026-12-02T06:00:00.000Z', requiredOwners: ['heavy'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'heavy', fallbackReason: null, loadAtDecision: 0 })
    }
    assert.equal(reviewRoutingLoad(store).heavy, 2, 'the finished job is not load')
  } finally {
    store.close()
  }
})

test('a token is only stored with a reviewer, and a reviewer always has one', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const repo = store.createRepo({ id: 'repo_routing_token', userId: user.id, owner: 'octo', name: 'token', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const base = { repoId: repo.id, jobId: 'job_token', prUrl: 'https://github.com/octo/token/pull/1', decidedAt: '2026-12-02T06:00:00.000Z', requiredOwners: [], rulePath: null, ruleLine: null, loadAtDecision: null }
    assert.throws(() => insertReviewRouting(store, { ...base, reviewer: null, fallbackReason: 'owner-overloaded' }), /fallback/)
    assert.throws(() => insertReviewRouting(store, { ...base, reviewer: null, fallbackReason: null }), /reviewer/)
    insertReviewRouting(store, { ...base, reviewer: null, fallbackReason: 'no-rule-maintainer-fallback' })
    assert.equal(getReviewRouting(store, repo.id, base.prUrl)?.reviewer, null)
  } finally {
    store.close()
  }
})

function routingFixture(): {
  store: Store
  jobId: string
  repoId: string
  prUrl: string
  reader: { codeowners: () => Promise<Record<string, string>>; changedPaths: () => Promise<{ paths: string[]; complete: boolean }>; headSha: () => Promise<string> }
} {
  const store = new Store(':memory:')
  const user = makeUser(store)
  const repo = store.createRepo({ id: 'repo_routing_queue', userId: user.id, owner: 'octo', name: 'queue', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: true })
  const job = makeTerminalJob(store, { id: 'job_routing_iterate', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'iterate', callbackHash: 'h', platformTokenHash: '', kind: 'iterate' })
  const prUrl = 'https://github.com/octo/queue/pull/3'
  store.updateJob(job.id, { pr_url: prUrl })
  return {
    store,
    jobId: job.id,
    repoId: repo.id,
    prUrl,
    reader: { codeowners: async () => AUTH, changedPaths: async () => ({ paths: ['src/auth/session.ts'], complete: true }), headSha: async () => TIP },
  }
}

test('the routing row exists before the review job is enqueued', async () => {
  const fixture = routingFixture()
  try {
    let atEnqueue = undefined as ReturnType<typeof getReviewRoutingByJob>
    let queuedId: string | undefined
    const queued = await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: fixture.reader,
      enqueue: async (_repo, options) => {
        queuedId = options.jobId
        atEnqueue = options.jobId === undefined ? undefined : getReviewRoutingByJob(fixture.store, options.jobId)
        return { ok: true }
      },
    })
    assert.equal(queued.status, 'queued')
    assert.ok(queuedId !== undefined)
    assert.ok(atEnqueue !== undefined, 'the row is written before the enqueue returns')
    assert.equal(atEnqueue.job_id, queuedId)
    assert.equal(atEnqueue.pr_url, fixture.prUrl)
    assert.equal(atEnqueue.reviewer, 'Auth-Owner')
    assert.equal(atEnqueue.fallback_reason, null)
  } finally {
    fixture.store.close()
  }
})

test('a refused enqueue keeps an unavailable decision so the merge gate cannot pass on absence', async () => {
  const fixture = routingFixture()
  try {
    const refused = await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: fixture.reader,
      enqueue: async () => ({ ok: false, error: 'busy', code: 'JOB_ACTIVE' }),
    })
    assert.equal(refused.status, 'retryable')
    if (refused.status === 'retryable') assert.equal(refused.code, 'JOB_ACTIVE')
    const row = getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl)
    assert.ok(row !== undefined, 'the decision survives the refused enqueue as an unavailable one')
    assert.equal(row.fallback_reason, 'routing-unavailable')
    assert.deepEqual(row.required_owners, [], 'no owner is left over from a decision nobody dispatched')
  } finally {
    fixture.store.close()
  }
})

test('a failed read queues the review without inventing an owner', async () => {
  const fixture = routingFixture()
  try {
    let enqueued = false
    await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: {
        codeowners: async () => {
          throw new Error('github down')
        },
        changedPaths: async () => ({ paths: [], complete: true }),
        headSha: async () => TIP,
      },
      enqueue: async () => {
        enqueued = true
        return { ok: true }
      },
    })
    assert.equal(enqueued, true, 'the review is not blocked by a routing read')
    const row = getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl)
    assert.ok(row !== undefined, 'the failed decision is recorded, not left absent')
    assert.equal(row.fallback_reason, 'routing-unavailable')
    assert.equal(row.decided_head_sha, TIP, 'the row carries the head it was attempted at')
  } finally {
    fixture.store.close()
  }
})

test('a failed routing read reports the enqueue outcome instead of claiming the review queued', async () => {
  for (const mode of ['refused', 'queued', 'threw'] as const) {
    const fixture = routingFixture()
    try {
      let capturedId: string | undefined
      const result = await queueRoutedReview({
        store: fixture.store,
        jobId: fixture.jobId,
        reader: { codeowners: async () => { throw new Error('github down') }, changedPaths: async () => ({ paths: [], complete: true }), headSha: async () => TIP },
        enqueue: async (_repo, options) => {
          capturedId = options.jobId
          if (mode === 'refused') return { ok: false, error: 'queue full', code: 'QUEUE_FULL' }
          if (mode === 'threw') throw new Error('queue unavailable')
          return { ok: true, job: { id: 'job_review_queued' } as never }
        },
      })
      assert.ok(capturedId !== undefined)
      const row = getReviewRoutingByJob(fixture.store, capturedId)
      assert.equal(row?.job_id, capturedId)
      assert.equal(row?.fallback_reason, 'routing-unavailable')
      assert.equal(result.status, mode === 'queued' ? 'queued' : 'retryable')
      const actions = fixture.store.all<{ action: string; detail?: string }>("SELECT action, detail FROM audit_log WHERE action LIKE 'review.%'")
      const queued = actions.find((entry) => entry.action === 'review.auto_queued')
      const failed = actions.find((entry) => entry.action === 'review.queue_failed')
      if (mode === 'queued') {
        assert.match(queued?.detail ?? '', new RegExp(`${fixture.jobId} -> job_review_queued`))
        assert.equal(failed, undefined)
      } else {
        assert.equal(queued, undefined)
        assert.match(failed?.detail ?? '', new RegExp(`${fixture.jobId}.*${mode === 'refused' ? 'queue full' : 'queue unavailable'}`))
      }
    } finally {
      fixture.store.close()
    }
  }
})

// #1473 follow-up (R1): `listPullRequestFiles` caps its page walk, so a list
// that did not reach the pull request's reported file count is a prefix. The
// decision must not be recorded from a prefix — the owner of every file past
// the cap would be missing from it — and the refusal needs its own audit so an
// operator can tell it from a routing read that never ran.
test('an incomplete changed-file list queues without recording a partial decision', async () => {
  const fixture = routingFixture()
  try {
    let enqueued = 0
    await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: {
        codeowners: async () => AUTH,
        changedPaths: async () => ({ paths: ['src/auth/session.ts'], complete: false }),
        headSha: async () => TIP,
      },
      enqueue: async () => {
        enqueued += 1
        return { ok: true }
      },
    })
    assert.equal(enqueued, 1, 'the review is still queued')
    const stored = getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl)
    assert.ok(stored !== undefined, 'the prefix is recorded as unavailable, not as a decision')
    assert.equal(stored.fallback_reason, 'routing-unavailable', 'a prefix never becomes an owner list')
    const actions = fixture.store.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action LIKE 'review.%'")
    const refusal = actions.find((row) => row.action === 'review.routing_unavailable')
    assert.ok(refusal !== undefined, 'the incomplete listing is audited as an unavailable read')
    assert.match(refusal.detail, /incomplete/, 'the audit names the prefix, not a generic read failure')
  } finally {
    fixture.store.close()
  }
})

// #1864: the skip branch for a repository whose jobs are busy returned without a
// row and without an audit. The merge gate reads an absent row as
// `OWNERSHIP_APPROVAL_MISSING`, so the pull request could never merge and no
// record named the busy job. The skip is now an audit plus a parked request; the
// tick pass that replays it is exercised in `test/jobs.test.ts`.
test('#1864: a routing skipped for an active job is audited and parked, not dropped', async () => {
  const fixture = routingFixture()
  try {
    const user = makeUser(fixture.store, { login: 'routing-skip-user', status: 'approved' })
    const holder = fixture.store.createJob({ id: 'job_routing_holder', repoId: fixture.repoId, userId: user.id, trigger: 'manual', goal: 'holder', callbackHash: 'holder', platformTokenHash: '', kind: 'iterate' })
    let enqueued = 0
    const parked = await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: fixture.reader,
      enqueue: async () => {
        enqueued += 1
        return { ok: true }
      },
    })
    assert.equal(parked.status, 'parked', 'a busy repository answers parked so a replay keeps the request')
    assert.equal(enqueued, 0, 'a busy repository queues nothing yet')
    assert.equal(getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl), undefined, 'a skip is not a routing-unavailable row')
    const skipped = fixture.store.listAudit(50).filter((row) => row.action === 'review.routing_skipped')
    assert.equal(skipped.length, 1, 'the skip is recorded exactly once')
    const detail = skipped[0]?.detail ?? ''
    assert.ok(detail.includes(fixture.repoId), `the audit names the repository: ${detail}`)
    assert.ok(detail.includes(fixture.prUrl), `the audit names the pull request: ${detail}`)
    assert.ok(detail.includes(holder.id), `the audit names the job that held the repository: ${detail}`)
    assert.equal(fixture.store.getSetting(`pending_review_routing:${fixture.repoId}:${fixture.jobId}`), fixture.prUrl, 'the request is parked for the next free pass')
  } finally {
    fixture.store.close()
  }
})

// #1937: a parked routing replayed into a refused enqueue used to be deleted
// unconditionally, so the pull request lost its promised review. A retryable
// refusal keeps the parked request and removes the unavailable row written for
// the review job that never existed; the next free pass queues the review from
// the routed decision and consumes the parked row.
test('#1937: a refused replay keeps the parked routing and the next pass queues the review', async () => {
  const fixture = routingFixture()
  try {
    const key = `pending_review_routing:${fixture.repoId}:${fixture.jobId}`
    fixture.store.setSetting(key, fixture.prUrl)
    const repo = fixture.store.getRepo(fixture.repoId)
    assert.ok(repo !== undefined)
    let refuse = true
    const enqueue: Parameters<typeof releasePendingRoutedReviews>[0]['enqueue'] = async (_repo, options) => {
      if (refuse) return { ok: false, error: 'queue full', code: 'QUEUE_FULL' }
      const job = fixture.store.createJob({
        id: options.jobId ?? 'job_missing', repoId: fixture.repoId, userId: repo.user_id,
        trigger: 'schedule', goal: 'review', callbackHash: 'h', platformTokenHash: '', kind: 'review',
      })
      return { ok: true, job }
    }
    await releasePendingRoutedReviews({ store: fixture.store, reader: fixture.reader, enqueue })
    assert.equal(fixture.store.getSetting(key), fixture.prUrl, 'a refused replay keeps the parked request for the next tick')
    const reviews = fixture.store.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'review'")
    assert.equal(reviews.length, 0, 'no review job is created by a refused replay')
    assert.equal(getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl), undefined, 'the refused replay leaves no permanent unavailable decision behind')

    refuse = false
    await releasePendingRoutedReviews({ store: fixture.store, reader: fixture.reader, enqueue })
    assert.equal(fixture.store.getSetting(key), undefined, 'a successful replay consumes the parked request')
    const row = getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl)
    assert.ok(row !== undefined, 'the next pass writes the routed decision')
    assert.equal(row.fallback_reason, null)
    assert.equal(row.reviewer, 'Auth-Owner')
    assert.equal(row.decided_head_sha, TIP)
    const review = fixture.store.getJob(row.job_id)
    assert.ok(review !== undefined, 'the decision names the review job that now exists')
    assert.equal(review.kind, 'review')
  } finally {
    fixture.store.close()
  }
})

test('#1864: the three refusals that were never "should have routed" stay silent', async () => {
  const silent: Array<[string, () => { store: Store; repoId: string; jobId: string; prUrl: string }]> = [
    ['not an iterate job', () => {
      const store = new Store(':memory:')
      const user = makeUser(store, { login: 'routing-silent-kind', status: 'approved' })
      const repo = store.createRepo({ id: 'repo_routing_silent_kind', userId: user.id, owner: 'octo', name: 'kind', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: true })
      const prUrl = 'https://github.com/octo/kind/pull/2'
      const job = makeTerminalJob(store, { id: 'job_routing_silent_kind', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: '', kind: 'verify' })
      store.updateJob(job.id, { pr_url: prUrl })
      return { store, repoId: repo.id, jobId: job.id, prUrl }
    }],
    ['no pull request URL', () => {
      const store = new Store(':memory:')
      const user = makeUser(store, { login: 'routing-silent-url', status: 'approved' })
      const repo = store.createRepo({ id: 'repo_routing_silent_url', userId: user.id, owner: 'octo', name: 'url', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: true })
      const job = makeTerminalJob(store, { id: 'job_routing_silent_url', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: '', kind: 'iterate' })
      return { store, repoId: repo.id, jobId: job.id, prUrl: 'https://github.com/octo/url/pull/2' }
    }],
    ['reviews not enabled', () => {
      const store = new Store(':memory:')
      const user = makeUser(store, { login: 'routing-silent-off', status: 'approved' })
      const repo = store.createRepo({ id: 'repo_routing_silent_off', userId: user.id, owner: 'octo', name: 'off', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: false })
      const job = makeTerminalJob(store, { id: 'job_routing_silent_off', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: '', kind: 'iterate' })
      store.updateJob(job.id, { pr_url: 'https://github.com/octo/off/pull/2' })
      return { store, repoId: repo.id, jobId: job.id, prUrl: 'https://github.com/octo/off/pull/2' }
    }],
  ]
  for (const [label, build] of silent) {
    const fixture = build()
    try {
      let enqueued = 0
      await queueRoutedReview({
        store: fixture.store,
        jobId: fixture.jobId,
        reader: { codeowners: async () => AUTH, changedPaths: async () => ({ paths: ['src/auth/session.ts'], complete: true }), headSha: async () => TIP },
        enqueue: async () => {
          enqueued += 1
          return { ok: true }
        },
      })
      assert.equal(enqueued, 0, `${label} queues nothing`)
      assert.equal(fixture.store.listAudit(50).filter((row) => row.action === 'review.routing_skipped').length, 0, `${label} is not a skipped routing`)
      assert.equal(fixture.store.getSetting(`pending_review_routing:${fixture.repoId}:${fixture.jobId}`), undefined, `${label} parks nothing`)
    } finally {
      fixture.store.close()
    }
  }
})

// #1495: `listPullRequestFiles` -> `ChangedPaths` is one production mapping,
// `changedPathsFromListing`. The end-to-end case above injects a reader, so it
// binds the refusal and not the mapping: with the flag hard-coded to `true`
// there it stayed green, and every path past the cap would be silently
// unmatched. These cases bind the mapping itself, in both polarities.
test('a capped listing maps to complete: false with its prefix intact', () => {
  const files = [{ filename: 'src/auth/session.ts' }, { filename: 'src/jobs/service.ts' }]
  const mapped = changedPathsFromListing({ files, complete: false })
  assert.equal(mapped.complete, false, 'a capped listing is never reported as the whole change')
  assert.deepEqual(mapped.paths, ['src/auth/session.ts', 'src/jobs/service.ts'], 'the prefix is carried as seen: not cut, not padded')
})

test('a whole listing maps to complete: true with one path per file', () => {
  const files = [{ filename: 'README.md' }, { filename: 'src/auth/session.ts' }, { filename: 'src/jobs/service.ts' }]
  const mapped = changedPathsFromListing({ files, complete: true })
  assert.equal(mapped.complete, true)
  assert.equal(mapped.paths.length, files.length)
})

test('an empty listing is only complete when the client says so', () => {
  const capped = changedPathsFromListing({ files: [], complete: false })
  assert.deepEqual(capped.paths, [])
  assert.equal(capped.complete, false, 'an empty capped listing must not read as complete')
  assert.deepEqual(changedPathsFromListing({ files: [], complete: true }), { paths: [], complete: true })
})

// #1498 coverage: the mapping has one production call site, inside
// `githubReader.changedPaths`, and the unit cases above cannot reach it. These
// cases drive that reader against a fake API in both polarities, so the line
// that decides whether the mapping is used at all is bound rather than waived:
// a capped listing must still reach the refusal, and a whole listing must still
// produce a decision.
test('the GitHub-backed reader carries the cap flag through the production call site', async () => {
  const codeowners = Buffer.from('/src/jobs/ @jobs-owner\n', 'utf8').toString('base64')
  const api = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    const cappedFiles = /^\/repos\/octo\/capped\/pulls\/3\/files$/.exec(url.pathname)
    if (cappedFiles !== null) {
      // Every page full and the walk stops at the cap, so the listing is a prefix.
      const page = Number(url.searchParams.get('page') ?? '1')
      return json(
        response,
        200,
        Array.from({ length: 100 }, (_, index) => ({ filename: `page-${page}/file-${index}.ts`, status: 'modified', additions: 1, deletions: 0 })),
      )
    }
    if (/^\/repos\/octo\/whole\/pulls\/5\/files$/.test(url.pathname)) {
      const page = Number(url.searchParams.get('page') ?? '1')
      if (page === 1) {
        return json(response, 200, [
          { filename: 'src/jobs/a.ts', status: 'modified', additions: 1, deletions: 0 },
          { filename: 'src/jobs/b.ts', status: 'modified', additions: 1, deletions: 0 },
        ])
      }
      return json(response, 200, [])
    }
    if (/^\/repos\/octo\/(capped|whole)\/pulls\/\d+$/.test(url.pathname)) {
      return json(response, 200, {
        number: 1, html_url: 'https://github.example/o/r/pull/1', title: 'x', state: 'open',
        head: { ref: 'fledge/fix', sha: TIP }, base: { ref: 'main' },
        mergeable: true, mergeable_state: 'clean', draft: false, merged: false, changed_files: 1,
        user: { login: 'author-one' },
      })
    }
    if (url.pathname.startsWith('/repos/octo/whole/contents/')) {
      return json(response, 200, { content: codeowners, encoding: 'base64' })
    }
    return json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  config.github.apiBase = api.url
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const repo = (name: string): ReturnType<Store['createRepo']> =>
      store.createRepo({
        id: `repo_${name}_reader`,
        userId: user.id,
        owner: 'octo',
        name,
        defaultBranch: 'main',
        tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey),
        permission: 'admin',
        repoRole: 'maintainer',
        goal: '',
        autoIterate: false,
        intervalMinutes: 1440,
        canReview: true,
        reviewerEnabled: true,
      })
    const queue = async (name: string, number: number): Promise<{ enqueued: number; prUrl: string }> => {
      const row = repo(name)
      const job = makeTerminalJob(store, {
        id: `job_${name}_iterate`,
        repoId: row.id,
        userId: user.id,
        trigger: 'manual',
        goal: 'iterate',
        callbackHash: 'h',
        platformTokenHash: '',
        kind: 'iterate',
      })
      // A pull request link must live on the API base's web origin, so the fake
      // host stands in for github.com here.
      const prUrl = `${api.url}/octo/${name}/pull/${String(number)}`
      store.updateJob(job.id, { pr_url: prUrl })
      let enqueued = 0
      await queueRoutedReview({
        store,
        config,
        githubApp: new GithubApp(config),
        jobId: job.id,
        enqueue: async () => {
          enqueued += 1
          return { ok: true }
        },
      })
      return { enqueued, prUrl }
    }

    const capped = await queue('capped', 3)
    assert.equal(capped.enqueued, 1, 'the capped listing still queues its review')
    const cappedRow = getReviewRouting(store, 'repo_capped_reader', capped.prUrl)
    assert.ok(cappedRow !== undefined, 'the capped listing records an unavailable decision, not a missing one')
    assert.equal(cappedRow.fallback_reason, 'routing-unavailable', 'a capped listing never becomes an owner list')
    assert.equal(cappedRow.decided_head_sha, TIP, 'the unavailable row names the head it was attempted at')
    const refusal = store
      .all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'review.routing_unavailable'")
      .at(-1)
    assert.ok(refusal !== undefined, 'the capped listing reaches the refusal through the production call site')
    assert.match(refusal.detail, /incomplete/)

    const whole = await queue('whole', 5)
    assert.equal(whole.enqueued, 1, 'a whole listing queues its review')
    const decision = getReviewRouting(store, 'repo_whole_reader', whole.prUrl)
    assert.ok(decision !== undefined, 'a whole listing still produces a decision')
    assert.equal(decision.reviewer, 'jobs-owner', 'the decision sees every path the client returned')
    assert.equal(decision.decided_head_sha, TIP, 'the decision is bound to the head it was taken at')
    assert.equal(decision.fallback_reason, null)
  } finally {
    store.close()
    await api.close()
  }
})

// #1395 Security ② (follow-up): the caps bound the parse, not the decision.
// The cost is Σ_rules (tokens+1) × (path+1) — a file and a changed-file list
// both at the caps is ~2×10¹⁰ steps, so the decision must refuse to run the
// matcher and fall back to the maintainer inside a second, with its own audit
// token (`review.routing_budget`), not `routing_unavailable`.
function capsInput() {
  const tail = 'z'.repeat(17)
  const pattern = `/${'a'.repeat(150)}${'*a'.repeat(16)}${tail}`
  assert.equal(pattern.length, 200)
  const rules = Array.from({ length: MAX_RULES }, (_, index) => `${pattern} @owner${String(index)}`).join('\n')
  const path = `${'a'.repeat(238)}${tail}`
  assert.equal(path.length, 255)
  return { files: { CODEOWNERS: `${rules}\n` }, changedPaths: Array.from({ length: 3000 }, () => path) }
}

test('a decision at the caps falls back inside a second without running the matcher', () => {
  const { files, changedPaths } = capsInput()
  const started = performance.now()
  const decision = buildReviewPacket({ changedPaths, files, maintainer: 'maintainer', load: {} })
  const elapsed = performance.now() - started
  assert.equal(decision.fallbackReason, 'routing-budget', 'the decision is refused, not run to the end')
  assert.equal(decision.reviewer, 'maintainer', 'the maintainer is the fallback')
  assert.deepEqual(decision.requiredOwners, [], 'no owner is invented from a decision that was not made')
  assert.equal(decision.rulePath, null, 'no rule was matched')
  assert.ok(elapsed < 1000, `the capped decision took ${elapsed.toFixed(1)}ms`)
})

// #1395 Security ⑥: the budget must be calibrated to the iterative matcher, not
// the recursive one it replaced (~1.5×10⁸ slots/s here, so 1×10⁸ slots keeps
// the worst admitted decision under a second). Pinning the constant keeps that
// guarantee in CI without a wall-clock sample that is load-flaky.
test('the decision budget is calibrated to the iterative matcher', () => {
  assert.ok(
    MAX_DECISION_SLOTS <= 100_000_000,
    `MAX_DECISION_SLOTS is ${String(MAX_DECISION_SLOTS)}; the worst admitted decision must stay under a second`,
  )
})

test('an over-budget decision audits `review.routing_budget` and still queues the review', async () => {
  const fixture = routingFixture()
  try {
    const { files, changedPaths } = capsInput()
    let enqueued = 0
    await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: { codeowners: async () => files, changedPaths: async () => ({ paths: changedPaths, complete: true }), headSha: async () => TIP },
      enqueue: async () => {
        enqueued += 1
        return { ok: true }
      },
    })
    assert.equal(enqueued, 1, 'the review is still queued when the decision falls back')
    const actions = fixture.store.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'review.%'")
    assert.ok(actions.some((row) => row.action === 'review.routing_budget'), 'the budget fallback has its own audit token')
    assert.equal(actions.some((row) => row.action === 'review.routing_unavailable'), false, 'it is not a read failure')
  } finally {
    fixture.store.close()
  }
})

// #1395 Security ②: one parse per decision. A decision reads the located file
// once and then matches every changed path against the same rules.
test('a decision reads the located CODEOWNERS once, however many paths it judges', () => {
  let reads = 0
  const files = new Proxy(
    { '.github/CODEOWNERS': '/src/ @root\n' } as Record<string, string>,
    {
      get(target, key, receiver) {
        if (key === '.github/CODEOWNERS') reads += 1
        return Reflect.get(target, key, receiver) as string | undefined
      },
    },
  )
  const changedPaths = Array.from({ length: 50 }, (_, index) => `src/mod${String(index)}.ts`)
  const decision = buildReviewPacket({ changedPaths, files, maintainer: 'maintainer', load: {} })
  assert.equal(reads, 1, 'the file is parsed once for the whole decision')
  assert.deepEqual(decision.requiredOwners, ['root'])
})

// #1395 Security ④, #1396: an enqueue that throws is a refusal, not an escape.
// The stored decision must not outlive the review job that was never created as
// a *decision* — but it must not vanish either, or the merge gate reads the
// absence as "nothing was required".
test('an enqueue that throws leaves an unavailable decision, not an absence', async () => {
  const fixture = routingFixture()
  try {
    const refused = await queueRoutedReview({
      store: fixture.store,
      jobId: fixture.jobId,
      reader: fixture.reader,
      enqueue: async () => {
        throw new Error('store is locked')
      },
    })
    assert.equal(refused.status, 'retryable', 'a thrown enqueue is a retryable refusal')
    const row = getReviewRouting(fixture.store, fixture.repoId, fixture.prUrl)
    assert.ok(row !== undefined, 'a row survives so the gate cannot read a pass')
    assert.equal(row.fallback_reason, 'routing-unavailable')
  } finally {
    fixture.store.close()
  }
})

// #1883 review: `/pulls/{n}/files` answering 200 with a non-array used to map to
// "complete listing, zero changed paths", so the decision recorded a complete
// packet with no required owner and #1396's refusal could not tell it from a
// pull request that genuinely changes nothing. The production call site is
// driven here, not an injected reader, so the client's refusal is what the test
// binds.
test('an unmappable changed-file page is an unavailable read, not a complete empty change', async () => {
  const codeowners = Buffer.from('/src/auth/ @Auth-Owner\n', 'utf8').toString('base64')
  const api = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    if (url.pathname === '/repos/octo/unmappable/pulls/9/files') return json(response, 200, { message: 'not a file list' })
    if (url.pathname === '/repos/octo/unmappable/pulls/9') {
      return json(response, 200, {
        number: 9, html_url: 'https://github.example/octo/unmappable/pull/9', title: 'x', state: 'open',
        head: { ref: 'fledge/fix', sha: TIP }, base: { ref: 'main' },
        mergeable: true, mergeable_state: 'clean', draft: false, merged: false, changed_files: 1,
        user: { login: 'author-one' },
      })
    }
    if (url.pathname.startsWith('/repos/octo/unmappable/contents/')) {
      return json(response, 200, { content: codeowners, encoding: 'base64' })
    }
    return json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig()
  config.github.apiBase = api.url
  const store = new Store(':memory:')
  try {
    const user = makeUser(store)
    const repo = store.createRepo({
      id: 'repo_unmappable_files', userId: user.id, owner: 'octo', name: 'unmappable', defaultBranch: 'main',
      tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
      goal: '', autoIterate: false, intervalMinutes: 1440, canReview: true, reviewerEnabled: true,
    })
    const job = makeTerminalJob(store, {
      id: 'job_unmappable_files', repoId: repo.id, userId: user.id, trigger: 'manual',
      goal: 'iterate', callbackHash: 'h', platformTokenHash: '', kind: 'iterate',
    })
    const prUrl = `${api.url}/octo/unmappable/pull/9`
    store.updateJob(job.id, { pr_url: prUrl })
    let enqueued = 0
    await queueRoutedReview({
      store,
      config,
      githubApp: new GithubApp(config),
      jobId: job.id,
      enqueue: async () => {
        enqueued += 1
        return { ok: true }
      },
    })
    assert.equal(enqueued, 1, 'the review is still queued')
    const row = getReviewRouting(store, repo.id, prUrl)
    assert.ok(row !== undefined, 'the unreadable listing is recorded, not left absent')
    assert.equal(row.fallback_reason, 'routing-unavailable', 'an unreadable page never becomes a complete empty decision')
    assert.deepEqual(row.required_owners, [], 'no owner is invented from a read that failed')
    const refusal = store
      .all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'review.routing_unavailable'")
      .at(-1)
    assert.ok(refusal !== undefined, 'the refusal is audited')
    assert.match(refusal.detail, /could not be mapped/)
  } finally {
    store.close()
    await api.close()
  }
})
