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

// #1523 (was AC4 on #1397): the row can carry the cause now, so the two
// absences render as two sentences, each naming the action it implies.
// `buildReviewPacket` decides the bit — a missing `CODEOWNERS` returns
// `no-codeowners-file`, a file whose rules claimed none of the paths returns
// `no-rule-matched-paths` — and the view only renders the row it was given.
test('a missing CODEOWNERS and one that claimed nothing are different causes', () => {
  const missing = buildReviewPacket({ changedPaths: ['src/a.ts'], files: {}, maintainer: 'maintainer', load: {} })
  const unmatched = buildReviewPacket({
    changedPaths: ['src/a.ts'],
    files: { '.github/CODEOWNERS': '/docs/ @doc\n' },
    maintainer: 'maintainer',
    load: {},
  })
  assert.equal(missing.fallbackReason, 'no-codeowners-file')
  assert.equal(unmatched.fallbackReason, 'no-rule-matched-paths')
  assert.equal(missing.reviewer, 'maintainer')
  assert.equal(unmatched.reviewer, 'maintainer')

  const row = (fallback_reason: NonNullable<ReviewRoutingRow['fallback_reason']>) => routing({
    required_owners: [],
    rule_path: null,
    rule_line: null,
    reviewer: 'maintainer',
    fallback_reason,
    load_at_decision: null,
  })
  const missingEn = page('en', row('no-codeowners-file'))
  const unmatchedEn = page('en', row('no-rule-matched-paths'))
  assert.match(missingEn, /no CODEOWNERS file/)
  assert.match(missingEn, /add one/)
  assert.match(unmatchedEn, /claimed none of these paths/)
  assert.ok(!unmatchedEn.includes('no CODEOWNERS file'), 'a matched-nothing row never claims the file is missing')
  // The recipient is still named on both: the distinction is the cause, not the decision.
  assert.match(missingEn, /maintainer/)
  assert.match(unmatchedEn, /maintainer/)
  const missingZh = page('zh', row('no-codeowners-file'))
  const unmatchedZh = page('zh', row('no-rule-matched-paths'))
  assert.match(missingZh, /没有 CODEOWNERS 文件/)
  assert.match(unmatchedZh, /没有认领这些路径/)
  assert.notEqual(missingZh, unmatchedZh)
})

// #1523: a fallback row that named nobody must not render a recipient. The
// store accepts `reviewer: null` on `no-rule-maintainer-fallback`
// (`src/db/reviewRouting.ts:131`), and `routing-unavailable` is written that way
// on every failed read (`src/jobs/reviewRouting.ts:250-254`).
test('a fallback row that named no reviewer claims no recipient, in both locales', () => {
  for (const locale of ['en', 'zh'] as const) {
    for (const fallback_reason of ['no-rule-maintainer-fallback', 'routing-unavailable'] as const) {
      const html = page(locale, routing({
        required_owners: [],
        rule_path: null,
        rule_line: null,
        reviewer: null,
        fallback_reason,
        load_at_decision: null,
      }))
      assert.ok(!html.includes('review assigned to') && !html.includes('审核交给了'), `${locale}/${fallback_reason}: no assignment claim`)
      assert.ok(!html.includes('the review went to the maintainer') && !html.includes('审核交给了维护者'), `${locale}/${fallback_reason}: no maintainer claim`)
      assert.ok(!html.includes('<code></code>'), `${locale}/${fallback_reason}: no empty recipient element`)
      assert.match(html, /not recorded|未记录/, `${locale}/${fallback_reason}: the reviewer line still says it was not recorded`)
    }
  }
  const en = page('en', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'no-rule-maintainer-fallback', load_at_decision: null }))
  assert.match(en, /the recorded row names no reviewer/)
  assert.match(en, /no CODEOWNERS rule matched/)
  const zh = page('zh', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'no-rule-maintainer-fallback', load_at_decision: null }))
  assert.match(zh, /记录里没有写下维护者/)
})

// #1523: the row that exists to say "no decision was recorded" said nothing and
// claimed an anonymous assignment, because `fallbackReasonText` had no case for
// it and fell to the generic branch with `why === ''`.
test('a routing-unavailable row names the failed read, not a recipient', () => {
  const en = page('en', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'routing-unavailable', load_at_decision: null }))
  assert.match(en, /routing read failed/)
  assert.match(en, /no decision was recorded/)
  const zh = page('zh', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'routing-unavailable', load_at_decision: null }))
  assert.match(zh, /读取路由失败/)
  assert.match(zh, /没有记下决定/)
})
