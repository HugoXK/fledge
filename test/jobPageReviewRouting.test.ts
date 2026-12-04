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

// #1523 AC1/AC2/AC4/AC5: the row now carries the bit the card asked for, so a
// missing `CODEOWNERS` and a `CODEOWNERS` that matched nothing are different
// packets and different sentences, and a fallback row with no reviewer claims no
// recipient. This replaces the #1397 pin that recorded the collapse; deleting the
// pin without asserting the new distinction is what the card forbids.
test('#1523 AC1 the two no-rule causes are different packets and different sentences', () => {
  const missing = buildReviewPacket({ changedPaths: ['src/a.ts'], files: {}, maintainer: 'maintainer', load: {} })
  const unmatched = buildReviewPacket({
    changedPaths: ['src/a.ts'],
    files: { '.github/CODEOWNERS': '/docs/ @doc\n' },
    maintainer: 'maintainer',
    load: {},
  })
  assert.notDeepEqual(missing, unmatched)
  assert.equal(missing.fallbackReason, 'no-codeowners-file')
  assert.equal(missing.reviewer, 'maintainer', 'the reviewer assignment does not move with the token')
  assert.equal(unmatched.fallbackReason, 'no-rule-matched-paths')
  assert.equal(unmatched.reviewer, 'maintainer')

  const missingRow = routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: 'maintainer', fallback_reason: 'no-codeowners-file', load_at_decision: null })
  const unmatchedRow = routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: 'maintainer', fallback_reason: 'no-rule-matched-paths', load_at_decision: null })

  const zhMissing = page('zh', missingRow)
  const zhUnmatched = page('zh', unmatchedRow)
  assert.match(zhMissing, /没有 CODEOWNERS 文件/)
  assert.match(zhMissing, /添加/)
  assert.match(zhUnmatched, /规则没有认领/)
  assert.doesNotMatch(zhUnmatched, /没有 CODEOWNERS 文件/, 'the matched-nothing sentence must not name the missing file')
  assert.notEqual(zhMissing, zhUnmatched)

  const enMissing = page('en', missingRow)
  const enUnmatched = page('en', unmatchedRow)
  assert.match(enMissing, /has no CODEOWNERS file/)
  assert.match(enMissing, /add a CODEOWNERS file/)
  assert.match(enUnmatched, /none of its rules claimed these paths/)
  assert.doesNotMatch(enUnmatched, /has no CODEOWNERS file/)
  assert.notEqual(enMissing, enUnmatched)
})

test('#1523 AC2 the old token keeps the merged wording and names the maintainer it carries', () => {
  const html = page('en', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: 'maintainer', fallback_reason: 'no-rule-maintainer-fallback', load_at_decision: null }))
  assert.match(html, /no CODEOWNERS rule matched/)
  assert.match(html, /claimed none of these paths/)
  assert.match(html, /maintainer/)
})

test('#1523 AC4 a fallback row with no reviewer claims no recipient, in both locales', () => {
  const shapes = [
    routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'no-rule-maintainer-fallback', load_at_decision: null }),
    routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: null, fallback_reason: 'routing-unavailable', load_at_decision: null }),
  ]
  for (const locale of ['zh', 'en'] as const) {
    for (const shape of shapes) {
      const html = page(locale, shape)
      assert.doesNotMatch(html, /审核交给了|review assigned to/, `${locale} ${String(shape.fallback_reason)}: no recipient clause`)
      assert.doesNotMatch(html, /review went to the maintainer|审核交给了维护者/, `${locale} ${String(shape.fallback_reason)}: no maintainer claim`)
      assert.doesNotMatch(html, /<code>\s*<\/code>/, 'no empty recipient element')
    }
  }
  const oldNull = page('en', shapes[0] ?? null)
  assert.match(oldNull, /no CODEOWNERS rule matched/)
  assert.match(oldNull, /the recorded row names no reviewer/)
  const unavailable = page('en', shapes[1] ?? null)
  assert.match(unavailable, /the routing read failed, so no decision was recorded/)
})

test('#1523 AC5 every fallback token names its own cause, so no row reaches the empty generic arm', () => {
  const causes = [
    ['no-codeowners-file', /no CODEOWNERS file/],
    ['no-rule-matched-paths', /none of its rules claimed these paths/],
    ['routing-unavailable', /routing read failed/],
    ['owner-unavailable', /no owner was available/],
    ['owner-overloaded', /open reviews had reached the limit/],
    ['team-entry-unexpanded', /could not be expanded/],
    ['routing-budget', /budget/],
  ] as const
  for (const [token, expected] of causes) {
    const html = page('en', routing({ required_owners: [], rule_path: null, rule_line: null, reviewer: token === 'routing-unavailable' ? null : 'maintainer', fallback_reason: token, load_at_decision: null }))
    assert.match(html, expected, `${token} must name its cause`)
    assert.match(html, new RegExp(token), `${token} stays readable as the machine token`)
  }
})
