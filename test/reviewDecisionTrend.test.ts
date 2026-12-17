import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, formatReviewOutcomeDetail, parseReviewOutcomeDetail } from '../src/db.js'
import type { RepoRow, UserRow } from '../src/db.js'
import { repoPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

// #794: two numbers on the review trend were not the numbers they claimed.
// `medianPrOpenToReviewMs` joined every succeeded review job to its work item,
// so a PR reviewed three times contributed three samples and the "first
// decision" latency was really the median of every decision. And an override was
// audited as a bare sentence with no way to name the decision it overturned.
// These cases read the same stored rows the page reads: `jobs`, `work_items` and
// `audit_log`.

const DAY = 86_400_000
const now = Date.now()

function ago(days: number): string {
  return new Date(now - days * DAY).toISOString()
}

const TIP_A = 'a'.repeat(40)
const TIP_B = 'b'.repeat(40)

interface Seeded {
  store: Store
  user: UserRow
  repo: RepoRow
}

function seed(prefix: string): Seeded {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: `${prefix}-owner`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${prefix}`, userId: user.id, owner: 'acme', name: prefix, defaultBranch: 'main', tokenEnc: 'v1:test',
    goal: 'keep the build green', autoIterate: false, intervalMinutes: 1440,
  })
  return { store, user, repo }
}

function seedWorkItem(
  store: Store,
  user: UserRow,
  repo: RepoRow,
  input: {
    id: string
    prNumber: number
    createdDaysAgo: number
    prOpenedDaysAgo?: number
    mergedDaysAgo?: number
    state: string
  },
): void {
  store.createWorkItem({
    id: input.id,
    repoId: repo.id,
    userId: user.id,
    title: `pull request ${input.prNumber}`,
    prUrl: `https://github.com/acme/${repo.name}/pull/${input.prNumber}`,
    state: input.state,
    prState: input.mergedDaysAgo === undefined ? 'open' : 'merged',
    ...(input.mergedDaysAgo === undefined ? {} : { mergedAt: ago(input.mergedDaysAgo) }),
  })
  store.run('UPDATE work_items SET created_at = ? WHERE id = ?', ago(input.createdDaysAgo), input.id)
  if (input.prOpenedDaysAgo !== undefined) {
    // #1681 records PR visibility on the job that first carries the URL. The
    // review job itself names no PR, so the trend has to find this row.
    const jobId = `job_pr_${input.id}`
    store.createJob({
      id: jobId,
      repoId: repo.id,
      userId: user.id,
      trigger: 'manual',
      goal: 'open the pull request',
      callbackHash: `hash_${jobId}`,
      platformTokenHash: `token_${jobId}`,
      kind: 'iterate',
      workItemId: input.id,
      createdAt: ago(input.prOpenedDaysAgo + 1),
    })
    store.updateJob(jobId, {
      status: 'succeeded',
      finished_at: ago(input.prOpenedDaysAgo),
      pr_url: `https://github.com/acme/${repo.name}/pull/${input.prNumber}`,
      pr_opened_at: ago(input.prOpenedDaysAgo),
    })
  }
}

function seedReview(
  store: Store,
  user: UserRow,
  repo: RepoRow,
  input: { id: string; finishedDaysAgo: number; score: number; model: string; workItemId?: string },
): void {
  store.createJob({
    id: input.id,
    repoId: repo.id,
    userId: user.id,
    trigger: 'review',
    goal: 'review the open pull requests',
    callbackHash: `hash_${input.id}`,
    platformTokenHash: `token_${input.id}`,
    kind: 'review',
    workItemId: input.workItemId ?? null,
    createdAt: ago(input.finishedDaysAgo + 1),
  })
  store.updateJob(input.id, {
    status: 'succeeded',
    finished_at: ago(input.finishedDaysAgo),
    review_score: input.score,
    model_json: JSON.stringify({ model: { id: `provider:${input.model}`, label: input.model }, attempts: [] }),
  })
}

function page(seeded: Seeded): string {
  const week = seeded.store.reviewTrend(seeded.repo.id, ago(7))
  const month = seeded.store.reviewTrend(seeded.repo.id, ago(30))
  return repoPage({
    config: testConfig(),
    locale: 'en',
    viewer: { user: seeded.user, csrfToken: 'csrf' },
    repo: seeded.repo,
    jobs: [],
    reviewTrend: { week, month },
  })
}

test('the trend takes one first-decision sample per work item, and says so', () => {
  const seeded = seed('first-decision')
  const { store, user, repo } = seeded
  try {
    // item_a: created ten days ago, PR opened nine days ago, reviewed once one day ago -> 8 days.
    // item_b: created eight days ago, PR opened seven days ago, reviewed three times (6, 5, 4 days ago);
    //         the first decision is the 1-day one, not 2 and 3 as well.
    // item_c: created six days ago, PR opened five days ago, reviewed once one day ago -> 4 days.
    seedWorkItem(store, user, repo, { id: 'item_a', prNumber: 1, createdDaysAgo: 10, prOpenedDaysAgo: 9, state: 'changes_requested' })
    seedWorkItem(store, user, repo, { id: 'item_b', prNumber: 2, createdDaysAgo: 8, prOpenedDaysAgo: 7, mergedDaysAgo: 4, state: 'merged' })
    seedWorkItem(store, user, repo, { id: 'item_c', prNumber: 3, createdDaysAgo: 6, prOpenedDaysAgo: 5, state: 'approved' })
    seedReview(store, user, repo, { id: 'job_ra', finishedDaysAgo: 1, score: 50, model: 'model-a', workItemId: 'item_a' })
    seedReview(store, user, repo, { id: 'job_rb1', finishedDaysAgo: 6, score: 40, model: 'model-b', workItemId: 'item_b' })
    seedReview(store, user, repo, { id: 'job_rb2', finishedDaysAgo: 5, score: 55, model: 'model-b', workItemId: 'item_b' })
    seedReview(store, user, repo, { id: 'job_rb3', finishedDaysAgo: 4, score: 60, model: 'model-b', workItemId: 'item_b' })
    seedReview(store, user, repo, { id: 'job_rc', finishedDaysAgo: 1, score: 91, model: 'model-a', workItemId: 'item_c' })

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.reviews, 5, 'five reviews are still five reviews')
    assert.equal(week.medianPrOpenToReviewMs, 4 * DAY, 'samples are 8, 1 (item_b first) and 4 days; the median is 4')
    assert.notEqual(week.medianPrOpenToReviewMs, 3 * DAY, 'counting every review of item_b would move the median to 3 days')

    const html = page(seeded)
    assert.match(html, /PR→first decision/, 'the column says which latency it is')
  } finally {
    seeded.store.close()
  }
})

test('#1942: both PR latencies start when the PR opened, not when the work item was created', () => {
  const seeded = seed('pr-open-clock')
  const { store, user, repo } = seeded
  try {
    // f1: created eight days ago, PR opened four days ago, first review three
    // days ago, merged one day ago -> 1 day to review, 3 days to merge.
    seedWorkItem(store, user, repo, {
      id: 'item_open', prNumber: 1, createdDaysAgo: 8, prOpenedDaysAgo: 4, mergedDaysAgo: 1, state: 'merged',
    })
    seedReview(store, user, repo, { id: 'job_open', finishedDaysAgo: 3, score: 88, model: 'model-a', workItemId: 'item_open' })

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.medianPrOpenToReviewMs, DAY, 'the review waited one day after the PR opened')
    assert.equal(week.medianPrOpenToMergeMs, 3 * DAY, 'the merge waited three days after the PR opened')
  } finally {
    seeded.store.close()
  }
})

test('#1942: a first review outside the window is not replaced by a later review inside it', () => {
  const seeded = seed('first-review-window')
  const { store, user, repo } = seeded
  try {
    // f2: PR opened seven days ago, first review six days ago, second review
    // two days ago, window starts three days ago. The first decision is outside
    // the window, so the item has no sample at all.
    seedWorkItem(store, user, repo, {
      id: 'item_first', prNumber: 1, createdDaysAgo: 7, prOpenedDaysAgo: 7, state: 'changes_requested',
    })
    seedReview(store, user, repo, { id: 'job_first', finishedDaysAgo: 6, score: 40, model: 'model-a', workItemId: 'item_first' })
    seedReview(store, user, repo, { id: 'job_second', finishedDaysAgo: 2, score: 80, model: 'model-a', workItemId: 'item_first' })

    const week = store.reviewTrend(repo.id, ago(3))
    assert.equal(week.medianPrOpenToReviewMs, null, 'the first review is outside the window, so a later one cannot stand in for it')
  } finally {
    seeded.store.close()
  }
})

test('#1942: an item with no recorded PR-open clock contributes no latency sample', () => {
  const seeded = seed('no-pr-open')
  const { store, user, repo } = seeded
  try {
    seedWorkItem(store, user, repo, {
      id: 'item_unopened', prNumber: 1, createdDaysAgo: 10, mergedDaysAgo: 4, state: 'merged',
    })
    seedReview(store, user, repo, { id: 'job_unopened', finishedDaysAgo: 6, score: 70, model: 'model-a', workItemId: 'item_unopened' })

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.medianPrOpenToReviewMs, null, 'the item is skipped, not backdated to its creation')
    assert.equal(week.medianPrOpenToMergeMs, null, 'the same skip applies to the merge latency')
  } finally {
    seeded.store.close()
  }
})

test('a decision row round-trips, and a row written before the identity still reads', () => {
  // The formatter and its reader live together so the trend and an override
  // cannot read one audit row two ways. These cases pin both shapes the store
  // holds: the one this build writes, and the one it wrote before #794.
  const detail = formatReviewOutcomeDetail({
    workItemId: 'item_x', outcome: 'changes_requested', score: 61,
    reviewJobId: 'job_decision', tip: TIP_A, model: 'model-a',
  })
  assert.equal(detail, `item_x: changes_requested score=61 review=job_decision tip=${TIP_A} model=model-a`)
  assert.deepEqual(parseReviewOutcomeDetail(detail), {
    workItemId: 'item_x', outcome: 'changes_requested', score: 61,
    reviewJobId: 'job_decision', tip: TIP_A, model: 'model-a',
  })

  // A row written before the identity existed carries the score and nothing
  // else: it parses with the missing fields null instead of a borrowed revision.
  assert.deepEqual(parseReviewOutcomeDetail('item_old: changes_requested score=55'), {
    workItemId: 'item_old', outcome: 'changes_requested', score: 55,
    reviewJobId: null, tip: null, model: null,
  })

  // Anything that is not that shape is unknown, not guessed.
  assert.equal(parseReviewOutcomeDetail('no separator here'), undefined, 'no work item id, no row')
  assert.equal(parseReviewOutcomeDetail('item_x: something score=5'), undefined, 'an outcome this build never wrote is not a decision')
  assert.equal(parseReviewOutcomeDetail('item_x: approved'), undefined, 'a row with no score is not a decision')
})

test('the override rate counts a merge past a recorded blocking decision', () => {
  const seeded = seed('override-rate')
  const { store, user, repo } = seeded
  try {
    seedWorkItem(store, user, repo, { id: 'item_a', prNumber: 1, createdDaysAgo: 10, state: 'changes_requested' })
    seedWorkItem(store, user, repo, { id: 'item_b', prNumber: 2, createdDaysAgo: 8, mergedDaysAgo: 4, state: 'merged' })
    seedWorkItem(store, user, repo, { id: 'item_c', prNumber: 3, createdDaysAgo: 6, state: 'approved' })
    seedReview(store, user, repo, { id: 'job_ra', finishedDaysAgo: 2, score: 50, model: 'model-a', workItemId: 'item_a' })
    seedReview(store, user, repo, { id: 'job_rb', finishedDaysAgo: 5, score: 60, model: 'model-b', workItemId: 'item_b' })
    seedReview(store, user, repo, { id: 'job_rc', finishedDaysAgo: 1, score: 91, model: 'model-a', workItemId: 'item_c' })
    // The decision row is the record both the trend and an override read. It
    // names the review that made the decision, its score, its model and the tip
    // that review covered.
    store.audit(user.id, 'work_item.review_outcome', `item_a: changes_requested score=50 review=job_ra tip=${TIP_A} model=model-a`)
    store.audit(user.id, 'work_item.review_outcome', `item_b: changes_requested score=60 review=job_rb tip=${TIP_B} model=model-b`)
    store.audit(user.id, 'work_item.review_outcome', 'item_c: approved score=91 review=job_rc tip=- model=model-a')
    // The merge that went past item_b's blocking decision, audited against the
    // iterate job it merged.
    store.createJob({
      id: 'job_fix_b', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'fix it', callbackHash: 'hash_fix_b',
      platformTokenHash: '', kind: 'iterate', workItemId: 'item_b', createdAt: ago(4),
    })
    store.updateJob('job_fix_b', {
      status: 'succeeded', finished_at: ago(4), pr_url: 'https://github.com/acme/override-rate/pull/2', branch: 'fledge/fix-b',
    })
    store.audit(user.id, 'job.merge_review_override', `job_fix_b: review job_rb score=60 tip=${TIP_B} model=model-b reason=review 60 < 80`)

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.blockingDecisions, 2, 'two recorded changes_requested decisions in the window')
    assert.equal(week.overrides, 1, 'one merge went past a recorded blocking decision')
    assert.equal(week.overrideRate, 50, 'one override over two blocking decisions is 50%, not 100% and not 0')
    assert.equal(week.overrideDetails.length, 1)
    assert.equal(week.overrideDetails[0]?.reviewJobId, 'job_rb')
    assert.equal(week.overrideDetails[0]?.score, 60)
    assert.equal(week.overrideDetails[0]?.model, 'model-b')
    assert.equal(week.overrideDetails[0]?.tip, TIP_B)

    const html = page(seeded)
    assert.match(html, /data-trend-override/)
    assert.match(html, /job_rb/, 'the trend row names the review job the override overturned')
    assert.match(html, /model-b/, 'and the model that made the decision')
    assert.match(html, new RegExp(TIP_B.slice(0, 12)), 'and the tip it covered')
    assert.match(html, /50% \(1\/2\)/, 'the override rate names its own denominator')
  } finally {
    seeded.store.close()
  }
})

test('an override with no recorded blocking decision stays out of the rate', () => {
  const seeded = seed('override-nothing')
  const { store, user, repo } = seeded
  try {
    seedWorkItem(store, user, repo, { id: 'item_a', prNumber: 1, createdDaysAgo: 10, state: 'changes_requested' })
    seedWorkItem(store, user, repo, { id: 'item_b', prNumber: 2, createdDaysAgo: 8, mergedDaysAgo: 4, state: 'merged' })
    seedReview(store, user, repo, { id: 'job_ra', finishedDaysAgo: 2, score: 50, model: 'model-a', workItemId: 'item_a' })
    seedReview(store, user, repo, { id: 'job_rb', finishedDaysAgo: 5, score: 72, model: 'model-b', workItemId: 'item_b' })
    store.audit(user.id, 'work_item.review_outcome', `item_a: changes_requested score=50 review=job_ra tip=${TIP_A} model=model-a`)
    // item_b's recorded outcome is `approved`: a threshold-only block is derived
    // at merge time and has no decision row, so it is audited on the job page but
    // is not part of the trend's denominator.
    store.audit(user.id, 'work_item.review_outcome', `item_b: approved score=72 review=job_rb tip=${TIP_B} model=model-b`)
    store.createJob({
      id: 'job_fix_b', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'fix it', callbackHash: 'hash_fix_b',
      platformTokenHash: '', kind: 'iterate', workItemId: 'item_b', createdAt: ago(4),
    })
    store.updateJob('job_fix_b', {
      status: 'succeeded', finished_at: ago(4), pr_url: 'https://github.com/acme/override-nothing/pull/2', branch: 'fledge/fix-b',
    })
    store.audit(user.id, 'job.merge_review_override', `job_fix_b: review job_rb score=72 tip=${TIP_B} model=model-b reason=review 72 < 80`)

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.blockingDecisions, 1)
    assert.equal(week.overrides, 0, 'no recorded blocking decision was overturned')
    assert.equal(week.overrideRate, 0, 'the denominator is the recorded decision, not the derived block')
  } finally {
    seeded.store.close()
  }
})

test('an empty window shows — for the override rate, never 0', () => {
  const seeded = seed('override-empty')
  try {
    const week = seeded.store.reviewTrend(seeded.repo.id, ago(7))
    assert.equal(week.blockingDecisions, 0)
    assert.equal(week.overrides, 0)
    assert.equal(week.overrideRate, null, 'no blocking decision means the rate is unknown, not zero')
    assert.deepEqual(week.overrideDetails, [])

    const html = page(seeded)
    assert.match(html, /data-trend-empty="week"/)
    assert.doesNotMatch(html, /data-trend-override-rate="week"[^<]*>0%/)
  } finally {
    seeded.store.close()
  }
})

test('an override whose decision predates the identity says so on the page', () => {
  const seeded = seed('override-unrecorded')
  const { store, user, repo } = seeded
  try {
    // The decision row was written before #794, so it names no review job; the
    // override row is from the same build and carries `-` in every identity
    // field. The page must label the gap, not print three empty slots.
    seedWorkItem(store, user, repo, { id: 'item_a', prNumber: 1, createdDaysAgo: 10, state: 'changes_requested' })
    seedWorkItem(store, user, repo, { id: 'item_b', prNumber: 2, createdDaysAgo: 8, mergedDaysAgo: 4, state: 'merged' })
    seedReview(store, user, repo, { id: 'job_ra', finishedDaysAgo: 2, score: 50, model: 'model-a', workItemId: 'item_a' })
    seedReview(store, user, repo, { id: 'job_rb', finishedDaysAgo: 5, score: 60, model: 'model-b', workItemId: 'item_b' })
    store.audit(user.id, 'work_item.review_outcome', 'item_a: changes_requested score=50')
    store.audit(user.id, 'work_item.review_outcome', 'item_b: changes_requested score=60')
    store.createJob({
      id: 'job_fix_b', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'fix it', callbackHash: 'hash_fix_b',
      platformTokenHash: '', kind: 'iterate', workItemId: 'item_b', createdAt: ago(4),
    })
    store.updateJob('job_fix_b', {
      status: 'succeeded', finished_at: ago(4), pr_url: 'https://github.com/acme/override-unrecorded/pull/2', branch: 'fledge/fix-b',
    })
    store.audit(user.id, 'job.merge_review_override', 'job_fix_b: review - score=60 tip=- model=- reason=review 60 < 80')

    const week = store.reviewTrend(repo.id, ago(7))
    assert.equal(week.overrides, 1, 'the merge still counts: the decision itself is recorded')
    assert.equal(week.overrideDetails[0]?.reviewJobId, null, 'the row names no review job')
    assert.equal(week.overrideDetails[0]?.tip, null)
    assert.equal(week.overrideDetails[0]?.model, null)

    const html = page(seeded)
    assert.match(html, /review not recorded/i, 'the review identity is labelled missing')
    assert.match(html, /model not recorded/i)
    assert.match(html, /revision not recorded/i)
  } finally {
    seeded.store.close()
  }
})

test('a look-alike item id does not lend its newer decision to the item an override names', () => {
  // #980: the lookup interpolated the item id into a LIKE pattern, so `_` acted
  // as a single-character wildcard. `item_a` matched `itemXa`, and because the
  // query took the newest row, the override named the look-alike's decision.
  const seeded = seed('look-alike')
  const { store, user } = seeded
  try {
    store.audit(user.id, 'work_item.review_outcome', `item_a: changes_requested score=41 review=job_real tip=${TIP_A} model=model-real`)
    store.audit(user.id, 'work_item.review_outcome', `itemXa: changes_requested score=99 review=job_other tip=${TIP_B} model=model-other`)

    const anyOutcome = store.latestReviewOutcome('item_a')
    assert.equal(anyOutcome?.workItemId, 'item_a', 'the newest decision for item_a must belong to item_a')
    assert.equal(anyOutcome?.score, 41, 'and carry item_a\'s score, not the look-alike\'s')
    assert.equal(anyOutcome?.reviewJobId, 'job_real', 'and the review job that decided item_a')

    const blocking = store.latestReviewOutcome('item_a', 'changes_requested')
    assert.equal(blocking?.workItemId, 'item_a', 'the outcome filter must not widen the item id either')
    assert.equal(blocking?.score, 41)
    assert.equal(blocking?.model, 'model-real', 'the override would have named the look-alike\'s model')
  } finally {
    seeded.store.close()
  }
})
