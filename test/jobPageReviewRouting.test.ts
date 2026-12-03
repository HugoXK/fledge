import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../src/db.js'
import type { ReviewRoutingRow } from '../src/db/reviewRouting.js'
import { buildReviewPacket } from '../src/jobs/reviewRouting.js'
import { jobPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

// #1397: the routing section is asserted on the rendered page, in both locales,
// because the contract is what a reader sees. The row is handed in by the job
// page route; the view never reads the store, so the fixture builds the row the
// route would pass rather than inserting one.

const EPOCH = '2026-12-03T00:00:00.000Z'

function routing(overrides: Partial<ReviewRoutingRow> = {}): ReviewRoutingRow {
  return {
    id: 1,
    repo_id: 'repo_routing_page',
    job_id: 'job_routing_page',
    pr_url: 'https://github.com/o/routing-page/pull/1',
    required_owners: ['alice'],
    rule_path: '.github/CODEOWNERS',
    rule_line: 12,
    reviewer: 'alice',
    fallback_reason: null,
    load_at_decision: 0,
    decided_head_sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    decided_at: EPOCH,
    unreadable: null,
    ...overrides,
  }
}

function page(locale: 'zh' | 'en', input: ReviewRoutingRow | null | undefined): string {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'routing-page-owner', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_routing_page', userId: user.id, owner: 'o', name: 'routing-page', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  store.createJob({
    id: 'job_routing_page', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'review the change',
    callbackHash: 'cbh_job_routing_page', platformTokenHash: '',
  })
  return jobPage({
    config: testConfig(),
    locale,
    viewer: { user: store.userById(user.id)!, csrfToken: 'csrf' },
    repo,
    job: store.getJob('job_routing_page')!,
    ...(input === undefined ? {} : { routing: input }),
  })
}

// AC1: an owned path shows the owner, the rule that matched with its path and
// line, and the reviewer, in both locales.
test('the job page names the matched owner, the rule and the reviewer in both locales', () => {
  for (const locale of ['zh', 'en'] as const) {
    const html = page(locale, routing())
    assert.match(html, /data-review-routing/, `${locale}: the section is rendered`)
    assert.match(html, /alice/, `${locale}: the matched owner`)
    assert.match(html, /\.github\/CODEOWNERS:12/, `${locale}: the rule path and line`)
    assert.match(html, locale === 'zh' ? /审核者/ : /Reviewer/, `${locale}: the reviewer row`)
  }
})

// AC3: a job enqueued before this slice has no row, and the section says so
// instead of rendering an empty block that looks broken.
test('a job with no routing row renders a one-line explanation, not an empty section', () => {
  const en = page('en', null)
  assert.match(en, /data-routing-absent/)
  assert.match(en, /no review routing record/)
  const zh = page('zh', null)
  assert.match(zh, /data-routing-absent/)
  assert.match(zh, /没有审核路由记录/)
})

// AC2: a recorded fallback carries its token and the load figure behind it, and
// is not worded as a normal assignment.
test('a recorded fallback shows its token and the load figure, not a normal assignment', () => {
  const html = page('en', routing({ reviewer: 'maintainer', fallback_reason: 'owner-overloaded', load_at_decision: 3 }))
  assert.match(html, /data-routing-fallback/)
  assert.match(html, /owner-overloaded/)
  assert.match(html, /3 open reviews at decision/)
  assert.match(html, /maintainer/)
})

// AC5: the owner string and the rule path both come from a file in the user's
// repository, so both are escaped rather than the owner alone.
test('the matched owner and the rule path are escaped', () => {
  const html = page('en', routing({ required_owners: ['<b>@owner</b>'], rule_path: '<script>x</script>', rule_line: 3 }))
  assert.ok(!html.includes('<b>@owner</b>'), 'the owner string is not interpolated raw')
  assert.ok(!html.includes('<script>x</script>'), 'the rule path is not interpolated raw')
  assert.match(html, /&lt;b&gt;@owner&lt;\/b&gt;/)
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/)
})

// #1516 (follow-up on #1505): the reviewer is the second string taken from the review
// routing record, and `facts` renders it on the normal branch while both
// fallback paragraphs interpolate it again. Dropping the escape anywhere must
// red this case; before this case no test red when it was dropped.
test('the reviewer is escaped on the normal path and on the fallback paths', () => {
  const hostile = '<img src=x onerror=alert(1)>@reviewer'
  const normal = page('en', routing({ reviewer: hostile }))
  assert.ok(!normal.includes(hostile), 'the reviewer string is not interpolated raw on the normal path')
  assert.match(normal, /&lt;img src=x onerror=alert\(1\)&gt;@reviewer/)

  for (const fallbackReason of ['no-rule-maintainer-fallback', 'owner-overloaded'] as const) {
    const html = page('en', routing({ reviewer: hostile, fallback_reason: fallbackReason, load_at_decision: 1 }))
    assert.ok(!html.includes(hostile), `${fallbackReason}: the reviewer string is not interpolated raw`)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;@reviewer/)
  }
})

// AC4, recorded as the one place the card and the row disagree: `buildReviewPacket`
// collapses a missing `CODEOWNERS` and a `CODEOWNERS` that matched nothing into
// the same packet (`src/jobs/reviewRouting.ts:84`, `:97-99`), so the stored row
// carries no bit this page could read to tell them apart. The section names both
// possibilities in one line for that reason; this test pins the collapse so a
// later row change that makes them distinguishable has to revisit the wording.
test('the stored row cannot distinguish a missing CODEOWNERS from one that matched nothing', () => {
  const missing = buildReviewPacket({ changedPaths: ['src/a.ts'], files: {}, maintainer: 'maintainer', load: {} })
  const unmatched = buildReviewPacket({
    changedPaths: ['src/a.ts'],
    files: { '.github/CODEOWNERS': '/docs/ @doc\n' },
    maintainer: 'maintainer',
    load: {},
  })
  assert.deepEqual(missing, unmatched)
  assert.equal(missing.fallbackReason, 'no-rule-maintainer-fallback')
  assert.equal(missing.rulePath, null)
  const html = page('en', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: 'maintainer', fallback_reason: 'no-rule-maintainer-fallback', load_at_decision: null }))
  assert.match(html, /no CODEOWNERS rule matched/)
  assert.match(html, /claimed none of these paths/)
  assert.match(html, /maintainer/)
})
