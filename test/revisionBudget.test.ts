import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { MemoryMailer, makeUser, testConfig } from './helpers.js'
import { DEFAULT_MAX_REVISIONS, classifyReviewAuthor, decideRevision, parseMaxRevisions, revisionCounterKey } from '../src/lib/revisionBudget.js'
import { sha256Hex } from '../src/lib/secrets.js'

// #637: a review that requests changes may start a fix, but a review bot that
// keeps reviewing its own loop must not spend budget without a bound. The rule
// is a pure function; the counter lives beside the follow-up that starts the
// work, because that is the only place a fix job is created.

// #1624: a follow-up head is a commit sha, so a fixture names a head with one
// repeated hex digit: forty characters, and still a value the test controls.
const head = (digit: string): string => digit.repeat(40)

function repoFor(store: Store, id: string): ReturnType<Store['createRepo']> {
  const user = makeUser(store, { login: `budget-${id}`, status: 'approved' })
  return store.createRepo({
    id, userId: user.id, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x',
    permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
}

function finish(store: Store, jobId: string | undefined): void {
  if (jobId === undefined) return
  store.updateJob(jobId, { status: 'succeeded', finished_at: new Date().toISOString() })
}

const RUNNER = { name: 'capture', async run() { return { status: 'running' as const } } }

test('a human request is never counted and is never refused by the budget', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  try {
    const repo = repoFor(store, 'repo_humans')
    for (const reason of ['one', 'two', 'three', 'four']) {
      const result = await jobs.followUp(repo, {
        prUrl: 'https://github.com/o/humans/pull/1', branch: 'fledge/humans', reason, headSha: head('a'),
        reviewAuthor: 'human',
      })
      assert.equal(result.ok, true, `human request ${reason} must start a fix`)
      finish(store, result.job?.id)
    }
  } finally {
    store.close()
  }
})

test('a third-party review bot causes at most one fix per pull request', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  try {
    const repo = repoFor(store, 'repo_other_bot')
    const first = await jobs.followUp(repo, {
      prUrl: 'https://github.com/o/bot/pull/2', branch: 'fledge/bot', reason: 'review requested changes', headSha: head('b'),
      reviewAuthor: 'bot',
    })
    assert.equal(first.ok, true)
    finish(store, first.job?.id)
    const second = await jobs.followUp(repo, {
      prUrl: 'https://github.com/o/bot/pull/2', branch: 'fledge/bot', reason: 'lint bot requested changes', headSha: head('b'),
      reviewAuthor: 'bot',
    })
    assert.equal(second.ok, false, 'a second bot review must not start a second fix')
    assert.equal(second.code, 'REVISION_BUDGET')
  } finally {
    store.close()
  }
})

test('the platform reviewer stops at its configured limit and resets for a new head', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/self/pull/3'
  try {
    const repo = repoFor(store, 'repo_self_review')
    for (const reason of ['first', 'second', 'third']) {
      const result = await jobs.followUp(repo, { prUrl, branch: 'fledge/self', reason, headSha: head('c'), reviewAuthor: 'reviewer' })
      assert.equal(result.ok, true, `${reason} review must start a fix inside the budget`)
      finish(store, result.job?.id)
    }
    const over = await jobs.followUp(repo, { prUrl, branch: 'fledge/self', reason: 'fourth', headSha: head('c'), reviewAuthor: 'reviewer' })
    assert.equal(over.ok, false, 'the fourth review at the same head must be refused')
    assert.equal(over.code, 'REVISION_BUDGET')
    const newHead = await jobs.followUp(repo, { prUrl, branch: 'fledge/self', reason: 'new head', headSha: head('d'), reviewAuthor: 'reviewer' })
    assert.equal(newHead.ok, true, 'a new head resets the budget')
  } finally {
    store.close()
  }
})

// #1624: the revision counter and the duplicate key both name a head, so a
// request whose head is not a commit is refused before either is written. The
// refusal is retryable: nothing about the request is wrong except that the head
// is not known yet, and the parked row replays it once it is.
test('a follow-up whose head is not a commit starts no job and charges no counter', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/nohead/pull/6'
  try {
    const repo = repoFor(store, 'repo_nohead')
    for (const headSha of [null, 'job_callback_url_1', 'abc123', 'A'.repeat(40)]) {
      const result = await jobs.followUp(repo, { prUrl, branch: 'fledge/nohead', reason: 'review requested changes', headSha, reviewAuthor: 'reviewer' })
      assert.equal(result.ok, false, `${String(headSha)} must not start a fix`)
      assert.equal(result.code, 'HEAD_UNRESOLVED')
      assert.equal(store.listJobsForRepo(repo.id, 10).length, 0, 'no job starts')
    }
    assert.deepEqual(store.listSettings('revision:'), [], 'no revision counter is written')
    assert.deepEqual(store.listSettings(`followup:${repo.id}:`), [], 'no duplicate key is written')
    assert.deepEqual(store.listSettings('pending_followup:'), [], 'a refused request parks nothing')
  } finally {
    store.close()
  }
})

test('a repository can lower its own revision limit', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/limit/pull/4'
  try {
    const repo = repoFor(store, 'repo_limit')
    store.setSetting(`repo:${repo.id}:max_revisions`, '1')
    const first = await jobs.followUp(repo, { prUrl, branch: 'fledge/limit', reason: 'one', headSha: head('e'), reviewAuthor: 'reviewer' })
    assert.equal(first.ok, true)
    finish(store, first.job?.id)
    const second = await jobs.followUp(repo, { prUrl, branch: 'fledge/limit', reason: 'two', headSha: head('e'), reviewAuthor: 'reviewer' })
    assert.equal(second.ok, false)
    assert.equal(second.code, 'REVISION_BUDGET')
  } finally {
    store.close()
  }
})

test('an unreadable repository revision limit falls back to the default three', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  try {
    for (const [id, setting, digit] of [['repo_hex_limit', '0x2', 'e'], ['repo_exp_limit', '1e1', 'f']] as const) {
      const repo = repoFor(store, id)
      store.setSetting(`repo:${repo.id}:max_revisions`, setting)
      const prUrl = `https://github.com/o/${id}/pull/11`
      for (const reason of ['one', 'two', 'three']) {
        const result = await jobs.followUp(repo, {
          prUrl, branch: 'fledge/limit-fallback', reason, headSha: head(digit), reviewAuthor: 'reviewer',
        })
        assert.equal(result.ok, true, `${setting}: ${reason} must start a fix under the default limit`)
        finish(store, result.job?.id)
      }
      const over = await jobs.followUp(repo, {
        prUrl, branch: 'fledge/limit-fallback', reason: 'fourth', headSha: head(digit), reviewAuthor: 'reviewer',
      })
      assert.equal(over.ok, false, `${setting} must not raise the limit above three`)
      assert.equal(over.code, 'REVISION_BUDGET')
    }
  } finally {
    store.close()
  }
})

test('the existing fingerprint dedupe still refuses before the budget counts', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/dedupe/pull/5'
  try {
    const repo = repoFor(store, 'repo_dedupe')
    const first = await jobs.followUp(repo, { prUrl, branch: 'fledge/dedupe', reason: 'same words', headSha: head('f'), reviewAuthor: 'reviewer' })
    assert.equal(first.ok, true)
    finish(store, first.job?.id)
    const duplicate = await jobs.followUp(repo, { prUrl, branch: 'fledge/dedupe', reason: 'same words', headSha: head('f'), reviewAuthor: 'reviewer' })
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.code, 'DUPLICATE_FOLLOWUP', 'the inner guard answers first and does not spend budget')
  } finally {
    store.close()
  }
})

test('the review author is classified by identity, not by how it behaves', () => {
  assert.equal(classifyReviewAuthor('alice', 'User', 'fledge[bot]'), 'human', 'a person is a person')
  assert.equal(classifyReviewAuthor('dependabot[bot]', 'Bot', 'fledge[bot]'), 'bot', 'an App bot login is a third party')
  assert.equal(classifyReviewAuthor('lint-bot', 'Bot', 'fledge[bot]'), 'bot', 'a review payload can say Bot without the login suffix')
  assert.equal(classifyReviewAuthor('fledge[bot]', 'Bot', 'fledge[bot]'), 'reviewer', 'the platform reviewer is recognised before it is called a third party')
  assert.equal(classifyReviewAuthor('Fledge[bot]', 'Bot', 'fledge[bot]'), 'reviewer', 'the login compare is case-insensitive')
})

test('the rule refuses exactly at the ceiling and never counts a person', () => {
  assert.deepEqual(decideRevision({ author: 'human', used: 99, limit: 1 }), { allow: true, counted: false, used: 99 })
  assert.deepEqual(decideRevision({ author: 'bot', used: 0, limit: 3 }), { allow: true, counted: true, used: 1 })
  assert.equal(decideRevision({ author: 'bot', used: 1, limit: 3 }).allow, false)
  assert.equal(decideRevision({ author: 'reviewer', used: 2, limit: 3 }).allow, true)
  assert.equal(decideRevision({ author: 'reviewer', used: 3, limit: 3 }).allow, false)
  // A limit that is not a positive canonical decimal integer falls back to the
  // default instead of disabling or widening the budget.
  assert.equal(parseMaxRevisions('0'), DEFAULT_MAX_REVISIONS)
  assert.equal(parseMaxRevisions('nonsense'), DEFAULT_MAX_REVISIONS)
  assert.equal(parseMaxRevisions('1'), 1)
  assert.equal(parseMaxRevisions('003'), 3)
  assert.equal(parseMaxRevisions(' 4 '), 4)
  assert.equal(parseMaxRevisions(undefined), DEFAULT_MAX_REVISIONS)
  for (const value of ['', '   ', '-1', '+2', '2.5', '3.0', '1e1', '0x5', '0b11', '0o7', '4x', '1 2', '999999999999999999999']) {
    assert.equal(parseMaxRevisions(value), DEFAULT_MAX_REVISIONS, `${JSON.stringify(value)} must be unreadable`)
  }
})

test('the bot counter is per pull request and the reviewer counter is per head', () => {
  const pr = 'https://github.com/o/r/pull/6'
  assert.equal(
    revisionCounterKey('bot', 'repo_x', pr, head('a')),
    revisionCounterKey('bot', 'repo_x', pr, head('b')),
    'a third-party bot has one fix for the whole pull request, whichever head it reviewed',
  )
  assert.notEqual(
    revisionCounterKey('reviewer', 'repo_x', pr, head('a')),
    revisionCounterKey('reviewer', 'repo_x', pr, head('b')),
    'the platform reviewer resets when the head it reviewed moves',
  )
})

// #637: the reviewer's probe parked a request behind a running review, released
// it, and the fix started with no counter written. A parked request that replays
// must be decided and counted exactly like one that starts immediately.
function activeReview(store: Store, repo: ReturnType<typeof repoFor>, id: string): string {
  store.createJob({
    id, repoId: repo.id, userId: repo.user_id, trigger: 'schedule', goal: 'review the pull request',
    callbackHash: 'review-callback', platformTokenHash: '', kind: 'review',
  })
  store.updateJob(id, { status: 'running' })
  return id
}

test('a review parked behind a running review counts the fix its replay starts', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/parked/pull/7'
  try {
    const repo = repoFor(store, 'repo_parked_review')
    const reviewJob = activeReview(store, repo, 'job_parked_review')
    const parked = await jobs.followUp(repo, {
      prUrl, branch: 'fledge/parked', reason: 'review requested changes', headSha: head('a'), reviewAuthor: 'reviewer',
    })
    assert.equal(parked.ok, false)
    assert.equal(parked.code, 'JOB_ACTIVE', 'the request parks behind the running review')
    assert.equal(store.getSetting(revisionCounterKey('reviewer', repo.id, prUrl, head('a'))), undefined, 'parking spends nothing')

    store.updateJob(reviewJob, { status: 'succeeded' })
    await jobs.tick()
    const fix = store.listJobsPageForUser(repo.user_id, 50, 0).find((job) => job.trigger === 'followup')
    assert.ok(fix !== undefined, 'the replay starts the fix')
    assert.equal(
      store.getSetting(revisionCounterKey('reviewer', repo.id, prUrl, head('a'))),
      '1',
      'the replay counts the fix it started; losing the author made every parked fix free',
    )
  } finally {
    store.close()
  }
})

test('a parked review replays through the budget, not around it', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/parked-over/pull/8'
  try {
    const repo = repoFor(store, 'repo_parked_over')
    const key = revisionCounterKey('reviewer', repo.id, prUrl, head('b'))
    store.setSetting(`repo:${repo.id}:max_revisions`, '1')
    const reviewJob = activeReview(store, repo, 'job_parked_over')
    const parked = await jobs.followUp(repo, {
      prUrl, branch: 'fledge/parked-over', reason: 'review requested changes', headSha: head('b'), reviewAuthor: 'reviewer',
    })
    assert.equal(parked.code, 'JOB_ACTIVE', 'the request parks while the counter is still inside the limit')
    // The ceiling is reached at this head before the parked request replays:
    // whichever fix spends the last revision, the replay must see it.
    store.setSetting(key, '1')

    store.updateJob(reviewJob, { status: 'succeeded' })
    await jobs.tick()
    assert.equal(
      store.listJobsPageForUser(repo.user_id, 50, 0).some((job) => job.trigger === 'followup'),
      false,
      'the replay must not start a fix the budget refuses',
    )
    const refusals = store.listAuditPage(50, 0).filter((row) => row.action === 'trigger.revision_refused')
    assert.equal(refusals.length, 1, 'the replay records the refusal it decided on')
    assert.match(refusals[0]?.detail ?? '', /author=reviewer/, 'the refusal names the class the replay recovered')
  } finally {
    store.close()
  }
})

test('the review job own follow-ups park as the platform reviewer and are counted on replay', async () => {
  const store = new Store(':memory:')
  const config = testConfig()
  const jobs = new Jobs(store, config, RUNNER, new MemoryMailer())
  const secret = 'review-callback-secret'
  try {
    const repo = repoFor(store, 'repo_review_callback')
    const prUrl = `https://github.com/${repo.owner}/${repo.name}/pull/9`
    const id = 'job_review_callback'
    store.createJob({
      id, repoId: repo.id, userId: repo.user_id, trigger: 'schedule', goal: 'review the pull request',
      callbackHash: sha256Hex(secret), platformTokenHash: '', kind: 'review', baseBranch: 'main',
    })
    store.updateJob(id, { status: 'running', branch: 'fledge/callback', started_at: new Date().toISOString() })
    const result = await jobs.handleCallback(id, secret, {
      status: 'succeeded',
      followUps: [{ prUrl, branch: 'fledge/callback', headSha: head('c') }],
    })
    assert.equal(result.ok, true, result.error ?? 'no error')
    const fix = store.listJobsPageForUser(repo.user_id, 50, 0).find((job) => job.trigger === 'followup')
    assert.ok(fix !== undefined, 'the review follow-up starts its fix')
    assert.equal(
      store.getSetting(revisionCounterKey('reviewer', repo.id, prUrl, head('c'))),
      '1',
      'the review job speaks as the platform reviewer, so its follow-up spends the reviewer budget',
    )
  } finally {
    store.close()
  }
})

test('a parked row written before the author lived at the top level still replays through the budget', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  const prUrl = 'https://github.com/o/legacy/pull/10'
  try {
    const repo = repoFor(store, 'repo_legacy_parked')
    // The shape the previous release wrote: the author only inside `requests`,
    // while the replay reads the row as one follow-up request.
    store.setSetting(`pending_followup:${repo.id}:${prUrl}:ddd`, JSON.stringify({
      prUrl, branch: 'fledge/legacy', reason: 'review requested changes', headSha: head('d'),
      requests: [{ reason: 'review requested changes', reviewAuthor: 'reviewer' }],
    }))
    await jobs.tick()
    const fix = store.listJobsPageForUser(repo.user_id, 50, 0).find((job) => job.trigger === 'followup')
    assert.ok(fix !== undefined, 'the parked row from before the upgrade still starts its fix')
    assert.equal(
      store.getSetting(revisionCounterKey('reviewer', repo.id, prUrl, head('d'))),
      '1',
      'the replay recovers the author from the per-request copies instead of spending nothing',
    )
  } finally {
    store.close()
  }
})

// #2097: Number() accepts `-1`, `0x3` and `1e1`, so a corrupt revision counter
// either refused a review early or let a head spend one more revision. Only a
// canonical decimal non-negative integer is a count.
test('a revision counter that is not a canonical decimal non-negative integer counts as zero', async () => {
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig(), RUNNER, new MemoryMailer())
  try {
    const refusals = (): number => store.listAudit().filter((row) => row.action === 'trigger.revision_refused').length
    const reviewerCases: Array<[string, 'ok' | 'refused', string, string]> = [
      ['-1', 'ok', '1', 'a negative count is zero and the first fix writes one'],
      ['0x3', 'ok', '1', 'a hex count is zero, not three'],
      ['1e1', 'ok', '1', 'an exponent count is zero, not ten'],
      ['2', 'ok', '3', 'a readable count of two becomes three'],
      ['3', 'refused', '3', 'a readable count at the limit still refuses'],
      ['', 'ok', '1', 'an empty count is zero'],
      ['   ', 'ok', '1', 'a blank count is zero'],
      [' 2 ', 'ok', '3', 'surrounding whitespace is ignored'],
      ['2.0', 'ok', '1', 'a fractional spelling is zero'],
      ['+2', 'ok', '1', 'a signed spelling is zero'],
    ]
    for (let i = 0; i < reviewerCases.length; i++) {
      const [stored, expected, counter, why] = reviewerCases[i]!
      const repo = repoFor(store, `repo_corrupt_counter_${i}`)
      const prUrl = `https://github.com/o/${repo.name}/pull/${i + 1}`
      const key = revisionCounterKey('reviewer', repo.id, prUrl, head('a'))
      store.setSetting(key, stored)
      const before = refusals()
      const result = await jobs.followUp(repo, {
        prUrl, branch: 'fledge/corrupt-counter', reason: `corrupt counter ${stored}`, headSha: head('a'), reviewAuthor: 'reviewer',
      })
      if (expected === 'ok') {
        assert.equal(result.ok, true, `${JSON.stringify(stored)}: ${why}`)
        assert.equal(refusals() - before, 0, `${JSON.stringify(stored)}: ${why} (no refusal audit)`)
        finish(store, result.job?.id)
      } else {
        assert.equal(result.ok, false, `${JSON.stringify(stored)}: ${why}`)
        assert.equal(result.code, 'REVISION_BUDGET', `${JSON.stringify(stored)}: ${why}`)
        assert.equal(refusals() - before, 1, `${JSON.stringify(stored)}: ${why} (one refusal audit)`)
      }
      assert.equal(store.getSetting(key), counter, `${JSON.stringify(stored)}: ${why}`)
    }

    const botCases: Array<[string, 'ok' | 'refused', string]> = [
      ['0x1', 'ok', '1'],
      ['1', 'refused', '1'],
    ]
    for (let i = 0; i < botCases.length; i++) {
      const [stored, expected, counter] = botCases[i]!
      const repo = repoFor(store, `repo_corrupt_bot_${i}`)
      const prUrl = `https://github.com/o/${repo.name}/pull/${i + 1}`
      const key = revisionCounterKey('bot', repo.id, prUrl, head('b'))
      store.setSetting(key, stored)
      const result = await jobs.followUp(repo, {
        prUrl, branch: 'fledge/corrupt-bot', reason: 'review requested changes', headSha: head('b'), reviewAuthor: 'bot',
      })
      assert.equal(result.ok, expected === 'ok', `bot ${JSON.stringify(stored)} is decided by its canonical count`)
      if (expected === 'ok') finish(store, result.job?.id)
      else assert.equal(result.code, 'REVISION_BUDGET')
      assert.equal(store.getSetting(key), counter, `bot ${JSON.stringify(stored)} writes ${counter}`)
    }
  } finally {
    store.close()
  }
})
