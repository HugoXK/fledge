import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import type { BuiltApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { insertReviewRouting, type FallbackReason } from '../src/db/reviewRouting.js'
import { MockRunner } from '../src/jobs/mock.js'
import { summarizeSkips } from '../src/jobs/service.js'
import type { Runner } from '../src/jobs/runner.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import { makeTerminalJob, makeUser, MemoryMailer, startFakeServer, testConfig, json } from './helpers.js'

// #1396: the routing row #1395 writes is advisory until the merge gate reads it.
// Before the fix every refusal case below merges; after it they are refused with
// `OWNERSHIP_APPROVAL_MISSING` and the fallback case records its token.

const SHA_TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA_OLD = '00112233445566778899aabbccddeeff00112233'
const PR_URL = 'https://github.example/o/r/pull/9'
const VERIFICATION = JSON.stringify({
  ok: true, checkedAt: '2026-11-16T09:00:00.000Z', sha: SHA_TIP, prState: 'open', draft: false, mergeableState: 'clean',
  checks: { total: 2, green: 2, failing: [], pending: [] }, combinedStatus: 'success',
  reviews: { changesRequested: false, approvals: 1 },
  testEvidence: { state: 'verified', claimed: true, greenChecks: ['tests'], failingChecks: [] }, reasons: [],
})
const GUARD_OK = JSON.stringify({ ok: true, checkedFiles: 0, reportedFiles: 0, files: [], violations: [], allow: [], deny: [], truncated: false })

interface Review { login: string; state: string }

async function fakeGithub(reviews: Review[], mergeRejected = false, author = 'maintainer-bob', head: { sha: string } = { sha: SHA_TIP }): Promise<{ url: string; merges: string[]; close: () => Promise<void> }> {
  const merges: string[] = []
  const server = await startFakeServer((request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    const pull = '/repos/o/r/pulls/9'
    if (method === 'GET' && url === pull) {
      json(response, 200, {
        number: 9, html_url: PR_URL, title: 'fix', state: 'open',
        head: { ref: 'fledge/fix', sha: head.sha }, base: { ref: 'main' },
        mergeable: true, mergeable_state: 'clean', draft: false, merged: false,
        user: { login: author },
      })
      return
    }
    if (method === 'GET' && url === `/repos/o/r/commits/${head.sha}/check-runs?per_page=100`) {
      json(response, 200, { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] })
      return
    }
    if (method === 'GET' && url === `/repos/o/r/commits/${head.sha}/status`) {
      json(response, 200, { state: 'success', statuses: [] })
      return
    }
    if (method === 'GET' && url === `${pull}/reviews?per_page=100`) {
      json(response, 200, reviews.map((review) => ({ state: review.state, user: { login: review.login }, submitted_at: '2026-12-03T00:00:00Z' })))
      return
    }
    if (method === 'GET' && url === `${pull}/files?per_page=100&page=1`) {
      json(response, 200, [{ filename: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 }])
      return
    }
    if (method === 'GET' && url === '/repos/o/r/branches/main/protection') {
      json(response, 200, { required_status_checks: { contexts: ['ci'] }, required_pull_request_reviews: { required_approving_review_count: 0 } })
      return
    }
    if (method === 'PUT' && url === `${pull}/merge`) {
      merges.push(url)
      if (mergeRejected) {
        json(response, 405, { message: 'Pull Request is not mergeable' })
        return
      }
      json(response, 200, { merged: true, sha: 'mergedsha' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  return { url: server.url, merges, close: server.close }
}

interface Routing { requiredOwners: string[]; rulePath: string | null; ruleLine: number | null; reviewer: string | null; fallbackReason: FallbackReason | null; decidedHeadSha?: string; loadAtDecision?: number | null }

interface Fixture {
  built: BuiltApp
  store: Store
  repo: RepoRow
  job: JobRow
  github: Awaited<ReturnType<typeof fakeGithub>>
  close: () => Promise<void>
}

async function fixture(options: { slug: string; reviews: Review[]; routing: Routing | null; mergeRejected?: boolean; author?: string; routesReviews?: boolean; head?: { sha: string } }): Promise<Fixture> {
  const github = await fakeGithub(options.reviews, options.mergeRejected === true, options.author, options.head)
  const store = new Store(':memory:')
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: github.url } })
  const owner: UserRow = makeUser(store, { login: `${options.slug}-owner`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${options.slug}`, userId: owner.id, owner: 'o', name: 'r', defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
    roleCheckedAt: new Date().toISOString(), autoMerge: true, requireProtection: true, goal: '', autoIterate: false,
    intervalMinutes: 1440, upstreamHtmlUrl: 'https://github.example/o/r', forkHtmlUrl: 'https://github.example/o/r',
    ...(options.routesReviews === true ? { canReview: true, reviewerEnabled: true } : {}),
  })
  const job = makeTerminalJob(store, {
    id: `job_${options.slug}`, repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'g',
    callbackHash: sha256Hex(`cb-${options.slug}`), platformTokenHash: '', kind: 'iterate', baseBranch: 'main', baseSha: SHA_OLD,
  })
  const verification = options.head === undefined ? VERIFICATION : VERIFICATION.replaceAll(SHA_TIP, options.head.sha)
  store.updateJob(job.id, { status: 'succeeded', branch: 'fledge/fix', pr_url: PR_URL, verification_json: verification, path_guard_json: GUARD_OK })
  if (options.routing !== null) {
    insertReviewRouting(store, { repoId: repo.id, jobId: job.id, prUrl: PR_URL, loadAtDecision: null, decidedHeadSha: SHA_TIP, ...options.routing })
  }
  const runner: Runner = new MockRunner()
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner, startScheduler: false })
  return { built, store, repo, job: store.getJob(job.id)!, github, close: async () => { await built.close(); await github.close() } }
}

interface MergeResult { ok: boolean; message?: string; code?: string; detail?: string; fallback?: string }

function merge(s: Fixture): Promise<MergeResult> {
  const jobs = s.built.jobs as unknown as { tryMerge: (job: JobRow, prUrl: string, manual: boolean) => Promise<MergeResult> }
  return jobs.tryMerge(s.job, PR_URL, true)
}

function audited(store: Store, action: string): Array<{ detail: string | null }> {
  return store.all<{ detail: string | null }>('SELECT detail FROM audit_log WHERE action = ?', action)
}

test('a generic maintainer approval does not satisfy the required owner', async () => {
  const s = await fixture({
    slug: 'generic-approval',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a generic approval must not merge an owner-required path')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(result.detail ?? '', /alice/, 'the refusal names the required owner login')
    assert.match(result.detail ?? '', /CODEOWNERS:1/, 'the refusal names the matched rule path and line')
    assert.match(result.message ?? '', /OWNERSHIP_APPROVAL_MISSING|负责人/, 'the merge result carries the refusal')
    assert.equal(s.github.merges.length, 0)
    const audits = audited(s.store, 'job.ownership_approval_missing')
    assert.equal(audits.length, 1, 'the refusal is recorded once')
    assert.match(audits[0]?.detail ?? '', /CODEOWNERS:1/)
    const events = s.store.listJobEvents(s.job.id).filter((event) => event.kind === 'job.ownership_approval_missing')
    assert.equal(events.length, 1)
    assert.equal(events[0]?.step, 'merge')
    assert.match(events[0]?.meta ?? '', /alice/)
  } finally {
    await s.close()
  }
})

test('the required owner\'s APPROVED review satisfies the gate, case-insensitively', async () => {
  const s = await fixture({
    slug: 'owner-approved',
    reviews: [{ login: 'alice', state: 'APPROVED' }],
    routing: { requiredOwners: ['Alice'], rulePath: 'docs/CODEOWNERS', ruleLine: 4, reviewer: 'Alice', fallbackReason: null },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, `an owner APPROVED review must release the gate: ${result.message ?? ''}`)
    assert.equal(s.github.merges.length, 1)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0)
  } finally {
    await s.close()
  }
})

test('a no-rule fallback lifts the requirement and reports its token', async () => {
  const s = await fixture({
    slug: 'fallback-recorded',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, `a recorded fallback must be honoured: ${result.message ?? ''}`)
    assert.equal(s.github.merges.length, 1)
    assert.match(result.fallback ?? '', /no-rule-maintainer-fallback/, 'the gate result carries the fallback token')
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0)
    const recorded = audited(s.store, 'job.merge_ownership_fallback')
    assert.equal(recorded.length, 1, 'the merge record can quote the token it merged under')
    assert.match(recorded[0]?.detail ?? '', /no-rule-maintainer-fallback/)
  } finally {
    await s.close()
  }
})

test('a fallback row is written only when the merge itself succeeded', async () => {
  const s = await fixture({
    slug: 'fallback-merge-rejected',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
    mergeRejected: true,
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a merge GitHub refused is a refusal')
    assert.equal(s.github.merges.length, 1, 'the merge call was attempted once')
    assert.equal(
      audited(s.store, 'job.merge_ownership_fallback').length, 0,
      'no row may say the merge stood on the fallback when the merge did not happen',
    )
  } finally {
    await s.close()
  }
})

test('a decision taken at another tip is refused and says which tips it saw', async () => {
  const s = await fixture({
    slug: 'stale-decision',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null, decidedHeadSha: SHA_OLD },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a decision for an earlier tip cannot release the current one')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, `row records ${SHA_OLD}, head is ${SHA_TIP}`)
    assert.equal(s.github.merges.length, 0)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 1)
  } finally {
    await s.close()
  }
})

test('a row written before the tip was recorded is refused as stale, not trusted', async () => {
  const s = await fixture({
    slug: 'legacy-row',
    reviews: [{ login: 'alice', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null, decidedHeadSha: null as unknown as string },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'an untied decision is not a decision')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, 'head unknown (row predates binding)')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a failed routing decision refuses instead of reading as no requirement', async () => {
  const s = await fixture({
    slug: 'routing-unavailable',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: null, fallbackReason: 'routing-unavailable' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'an unavailable decision is never a pass')
    assert.equal(result.code, 'OWNERSHIP_DECISION_UNAVAILABLE')
    assert.equal(s.github.merges.length, 0)
    assert.equal(audited(s.store, 'job.ownership_decision_unavailable').length, 1)
  } finally {
    await s.close()
  }
})

test('the author of the pull request is not required to approve it', async () => {
  const s = await fixture({
    slug: 'author-owner',
    author: 'alice',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, 'GitHub never lets an author approve their own change, so a sole author-owner is exempt')
    assert.equal(s.github.merges.length, 1)
    const audits = audited(s.store, 'job.ownership_author_exempt')
    assert.equal(audits.length, 1, 'the exemption is recorded, never silent')
    assert.equal(audits[0]?.detail, 'job_author-owner: none:@alice (repo_author-owner)', 'the record names the excluded login and the token, and the repository')
  } finally {
    await s.close()
  }
})

test('the author exemption is recorded only when the merge itself succeeded', async () => {
  // The exemption row is the only evidence a merge completed with no approval at
  // the tip, so it must not be written for an attempt GitHub refused: a parked
  // pull request would otherwise accumulate one row per reconcile pass.
  const s = await fixture({
    slug: 'author-exempt-rejected',
    author: 'alice',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
    mergeRejected: true,
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a merge GitHub refused is a refusal')
    assert.equal(s.github.merges.length, 1, 'the merge call was attempted once')
    assert.equal(
      audited(s.store, 'job.ownership_author_exempt').length, 0,
      'no row may say the author was exempted when the merge did not happen',
    )
  } finally {
    await s.close()
  }
})

test('the author is removed from the owner list but the other owners still gate the merge', async () => {
  const s = await fixture({
    slug: 'author-plus-owner',
    author: 'alice',
    reviews: [{ login: 'alice', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice', 'bob'], rulePath: 'CODEOWNERS', ruleLine: 3, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'the author\'s own approval cannot stand for another owner')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(result.detail ?? '', /bob/)
    assert.doesNotMatch(result.detail ?? '', /alice/, 'the author is not named as a required approver')
    assert.equal(audited(s.store, 'job.ownership_author_exempt').length, 0, 'a remaining owner is a requirement, not an exemption')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a matched-rule fallback never lifts the requirement: owner-overloaded still needs its owners', async () => {
  const s = await fixture({
    slug: 'owner-overloaded',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 5, reviewer: 'maintainer-bob', fallbackReason: 'owner-overloaded', loadAtDecision: 4 },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a busy owner is not a bypass')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(result.detail ?? '', /@alice/)
    assert.match(result.detail ?? '', /owner-overloaded/)
    assert.match(result.detail ?? '', /load 4/, 'the detail carries the load figure that skipped the owner')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a rule with no approvable login needs the recorded maintainer to approve', async () => {
  const refused = await fixture({
    slug: 'owner-unavailable-refused',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-dana', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 7, reviewer: 'maintainer-bob', fallbackReason: 'owner-unavailable' },
  })
  try {
    const result = await merge(refused)
    assert.equal(result.ok, false, 'another maintainer cannot stand in for the recorded one')
    assert.equal(result.code, 'OWNERSHIP_FALLBACK_NOT_APPROVED')
    assert.equal(result.detail, 'owner-unavailable:@maintainer-bob (CODEOWNERS:7)', 'the detail names the token, the login and the rule')
    assert.equal(refused.github.merges.length, 0)
    assert.equal(audited(refused.store, 'job.ownership_fallback_not_approved').length, 1)
  } finally {
    await refused.close()
  }
  const lifted = await fixture({
    slug: 'owner-unavailable-lifted',
    author: 'fledge-author',
    reviews: [{ login: 'Maintainer-Bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 7, reviewer: 'maintainer-bob', fallbackReason: 'owner-unavailable' },
  })
  try {
    const result = await merge(lifted)
    assert.equal(result.ok, true, `the recorded maintainer's approval lifts the gate: ${result.message ?? ''}`)
    assert.equal(result.fallback, 'owner-unavailable:maintainer-bob', 'the merge record names the token and the login')
    assert.equal(lifted.github.merges.length, 1)
  } finally {
    await lifted.close()
  }
})

test('a routing-budget row needs its recorded maintainer too, and a renamed login cannot approve', async () => {
  const s = await fixture({
    slug: 'routing-budget',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'routing-budget' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, `the recorded maintainer's approval lifts the budget token: ${result.message ?? ''}`)
    assert.equal(result.fallback, 'routing-budget:maintainer-bob')
    assert.equal(s.github.merges.length, 1)
  } finally {
    await s.close()
  }
  const renamed = await fixture({
    slug: 'routing-budget-renamed',
    author: 'fledge-author',
    reviews: [{ login: 'someone-else', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'deleted-user', fallbackReason: 'routing-budget' },
  })
  try {
    const result = await merge(renamed)
    assert.equal(result.ok, false, 'a login that no longer exists cannot approve')
    assert.equal(result.code, 'OWNERSHIP_FALLBACK_NOT_APPROVED')
    assert.equal(result.detail, 'routing-budget:@deleted-user (no rule resolved)', 'the budget row never resolved a rule')
    assert.equal(renamed.github.merges.length, 0)
  } finally {
    await renamed.close()
  }
})

test('a team-only rule refuses with its token and a generic approval does not lift it', async () => {
  const s = await fixture({
    slug: 'team-only',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 3, reviewer: 'maintainer-bob', fallbackReason: 'team-entry-unexpanded' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a team entry has no approvable identity, so a generic approval cannot merge')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, 'team-entry-unexpanded')
    assert.equal(s.github.merges.length, 0)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 1)
  } finally {
    await s.close()
  }
})

test('a repository that routes reviews refuses a pull request with no routing row', async () => {
  const s = await fixture({ slug: 'no-row', reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }], routing: null, routesReviews: true })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a pull request with no recorded decision cannot merge')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING', 'no owner was asked to approve anything')
    assert.equal(result.detail, `routing row absent: o/r (${PR_URL})`)
    assert.equal(s.github.merges.length, 0, 'the merge is never attempted without a decision')
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 1)
  } finally {
    await s.close()
  }
})

test('a repository that does not route reviews keeps merging with no row', async () => {
  const s = await fixture({ slug: 'no-routing-repo', reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }], routing: null })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, 'no review routing means no ownership decision was ever due')
    assert.equal(s.github.merges.length, 1)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0)
  } finally {
    await s.close()
  }
})

test('one approval across the union of matched rules releases the gate, and the refusal lists them all', async () => {
  const refused = await fixture({
    slug: 'union-refused',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice', 'bob'], rulePath: 'src/CODEOWNERS', ruleLine: 7, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(refused)
    assert.equal(result.ok, false, 'a generic maintainer approval is not an owner approval')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(result.detail ?? '', /@alice, @bob/, 'the detail joins the required logins with a comma')
    assert.match(result.detail ?? '', /src\/CODEOWNERS:7/, 'the detail quotes the first matched rule')
  } finally {
    await refused.close()
  }
  const released = await fixture({
    slug: 'union-released',
    reviews: [{ login: 'Bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice', 'bob'], rulePath: 'src/CODEOWNERS', ruleLine: 7, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(released)
    assert.equal(result.ok, true, `any owner in the union satisfies the gate: ${result.message ?? ''}`)
    assert.equal(released.github.merges.length, 1)
  } finally {
    await released.close()
  }
})

test('COMMENTED and DISMISSED reviews never satisfy an owner requirement', async () => {
  const s = await fixture({
    slug: 'commented-not-approved',
    reviews: [
      { login: 'alice', state: 'COMMENTED' },
      { login: 'alice', state: 'DISMISSED' },
      { login: 'maintainer-bob', state: 'APPROVED' },
    ],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 2, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'only APPROVED counts as an approval')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a no-rule fallback refuses when the recorded login has not approved', async () => {
  const s = await fixture({
    slug: 'fallback-refused',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-dana', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'another maintainer cannot stand in for the recorded login')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, 'no-rule-maintainer-fallback:@maintainer-bob (no rule matched)')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a legacy no-rule row with no reviewer accepts any approval and refuses without one', async () => {
  const lifted = await fixture({
    slug: 'fallback-null-reviewer',
    reviews: [{ login: 'maintainer-dana', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: null, fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(lifted)
    assert.equal(result.ok, true, `a row that named nobody accepts any approval: ${result.message ?? ''}`)
    assert.equal(result.fallback, 'no-rule-maintainer-fallback')
    assert.equal(lifted.github.merges.length, 1)
  } finally {
    await lifted.close()
  }
  const refused = await fixture({
    slug: 'fallback-null-reviewer-refused',
    reviews: [],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: null, fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(refused)
    assert.equal(result.ok, false, 'with no approval at the tip the gate still refuses')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, 'no-rule-maintainer-fallback')
    assert.equal(refused.github.merges.length, 0)
  } finally {
    await refused.close()
  }
})

test('a no-rule row whose reviewer is an empty string is treated as naming nobody', async () => {
  // `review_routing.reviewer` is a plain string on the writer's side, so an empty
  // login can be stored where a NULL would be. Read as a requirement it would be a
  // deadlock no approval can satisfy, so it is absent, exactly like NULL.
  const lifted = await fixture({
    slug: 'fallback-empty-reviewer',
    reviews: [{ login: 'maintainer-dana', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: '', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(lifted)
    assert.equal(result.ok, true, `an empty recorded login is nobody, so any approval stands in: ${result.message ?? ''}`)
    assert.equal(result.fallback, 'no-rule-maintainer-fallback')
    assert.equal(lifted.github.merges.length, 1)
  } finally {
    await lifted.close()
  }
  const refused = await fixture({
    slug: 'fallback-empty-reviewer-refused',
    reviews: [],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: '', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await merge(refused)
    assert.equal(result.ok, false, 'no approval at the tip still refuses')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.equal(result.detail, 'no-rule-maintainer-fallback')
    assert.equal(refused.github.merges.length, 0)
  } finally {
    await refused.close()
  }
})

test('a recorded login is compared trimmed, so padding does not invent a requirement', async () => {
  const s = await fixture({
    slug: 'trimmed-login',
    reviews: [{ login: 'owner-anna', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 4, reviewer: ' owner-anna ', fallbackReason: 'owner-unavailable' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, `whitespace around the recorded login is not a different person: ${result.message ?? ''}`)
    assert.equal(result.fallback, 'owner-unavailable:owner-anna')
    assert.equal(s.github.merges.length, 1)
  } finally {
    await s.close()
  }
})

test('a corrupt routing cell refuses instead of decoding as no requirement', async () => {
  const unknown = await fixture({
    slug: 'unreadable-token',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    unknown.store.run("UPDATE review_routing SET fallback_reason = 'made-up' WHERE job_id = ?", unknown.job.id)
    const result = await merge(unknown)
    assert.equal(result.ok, false, 'an unrecognised token is a refusal, not a fallback')
    assert.equal(result.code, 'OWNERSHIP_ROUTING_UNREADABLE')
    assert.match(result.detail ?? '', /fallback_reason/, 'the detail names the column that failed')
    assert.equal(unknown.github.merges.length, 0)
    assert.equal(audited(unknown.store, 'job.ownership_routing_unreadable').length, 1)
  } finally {
    await unknown.close()
  }
  const owners = await fixture({
    slug: 'unreadable-owners',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    owners.store.run("UPDATE review_routing SET required_owners = 'not json' WHERE job_id = ?", owners.job.id)
    const result = await merge(owners)
    assert.equal(result.ok, false, 'a non-JSON owner cell cannot stand for "no owner"')
    assert.equal(result.code, 'OWNERSHIP_ROUTING_UNREADABLE')
    assert.match(result.detail ?? '', /required_owners/)
    assert.equal(owners.github.merges.length, 0)
  } finally {
    await owners.close()
  }
})

test('the author is exempt from the recorded substitute too, one rule for every shape', async () => {
  const shapes: Array<[string, Routing, string]> = [
    ['no-rule', { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'hugo-owner', fallbackReason: 'no-rule-maintainer-fallback' }, 'no-rule-maintainer-fallback'],
    ['unavailable', { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 2, reviewer: 'hugo-owner', fallbackReason: 'owner-unavailable' }, 'owner-unavailable'],
    ['budget', { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'hugo-owner', fallbackReason: 'routing-budget' }, 'routing-budget'],
  ]
  for (const [slug, routing, token] of shapes) {
    const s = await fixture({ slug: `author-substitute-${slug}`, reviews: [], routing, author: 'hugo-owner' })
    try {
      const result = await merge(s)
      assert.equal(result.ok, true, `a substitute only the author can satisfy is exempt (${token}): ${result.message ?? ''}`)
      assert.equal(s.github.merges.length, 1)
      const exempt = audited(s.store, 'job.ownership_author_exempt')
      assert.equal(exempt.length, 1, 'the exemption is recorded on the merge path')
      assert.equal(
        exempt[0]?.detail,
        `job_author-substitute-${slug}: ${token}:@hugo-owner (repo_author-substitute-${slug})`,
        'the record names the excluded login, the row token and the repository',
      )
      assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0)
      assert.equal(audited(s.store, 'job.ownership_fallback_not_approved').length, 0)
    } finally {
      await s.close()
    }
  }
})

test('the author exemption compares GitHub logins case-insensitively in both directions', async () => {
  // GitHub logins are case-insensitive, so the spelling in CODEOWNERS and the
  // spelling in pull_request.user.login are independent: either side may carry
  // the mixed case. A one-sided compare (lowercasing only the recorded login, or
  // only the author) still deadlocks the merge, so every pair is exercised.
  const spellings = ['hugo-owner', 'Hugo-Owner']
  const shapes: Array<[string, string, (login: string) => Routing]> = [
    ['owner', 'none', (login) => ({ requiredOwners: [login], rulePath: 'docs/CODEOWNERS', ruleLine: 4, reviewer: login, fallbackReason: null })],
    ['substitute', 'owner-unavailable', (login) => ({ requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 2, reviewer: login, fallbackReason: 'owner-unavailable' })],
    ['no-rule', 'no-rule-maintainer-fallback', (login) => ({ requiredOwners: [], rulePath: null, ruleLine: null, reviewer: login, fallbackReason: 'no-rule-maintainer-fallback' })],
  ]
  for (const [shape, token, routingFor] of shapes) {
    for (const recorded of spellings) {
      for (const author of spellings) {
        const slug = `author-case-${shape}-${recorded.toLowerCase()}-${author === recorded ? 'same' : 'diff'}`
        const s = await fixture({ slug, reviews: [], routing: routingFor(recorded), author })
        try {
          const result = await merge(s)
          const label = `${shape}: recorded ${recorded}, author ${author}`
          assert.equal(result.ok, true, `a case-differing spelling is still the author (${label}): ${result.message ?? ''}`)
          assert.equal(s.github.merges.length, 1, `the merge goes through (${label})`)
          const exempt = audited(s.store, 'job.ownership_author_exempt')
          assert.equal(exempt.length, 1, `the exemption is recorded (${label})`)
          // The owner shape records the author's own spelling; a substitute shape
          // records the row's reviewer spelling. Pinning the whole detail keeps a
          // mislabelled token or a dropped login from passing as an exemption.
          assert.equal(
            exempt[0]?.detail,
            `job_${slug}: ${token}:@${shape === 'owner' ? author : recorded} (repo_${slug})`,
            `the record names the excluded login, the row token and the repository (${label})`,
          )
          assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0, `no owner-approval refusal (${label})`)
          assert.equal(audited(s.store, 'job.ownership_fallback_not_approved').length, 0, `no fallback refusal (${label})`)
        } finally {
          await s.close()
        }
      }
    }
  }
})

// #1521 AC1: the refusal is recorded once per pull-request tip and refusal code,
// however many reconcile passes it survives, while every pass still refuses.
// `reconcileAutoMerge` retries every five minutes by default, so a pull request
// parked on an owner used to write two rows per pass, all day.
test('#1521 AC1 — three reconcile passes over one tip write one refusal pair', async () => {
  const s = await fixture({
    slug: 'refusal-once',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const jobs = s.built.jobs as unknown as {
      reconcileAutoMerge: () => Promise<void>
      manualMerge: (repo: RepoRow, job: JobRow) => Promise<MergeResult>
    }
    for (let pass = 0; pass < 3; pass += 1) {
      // Bypass the per-job interval; the guard must dedupe the record, not the check.
      s.store.setSetting(`merge_reconcile:${s.job.id}`, '2000-01-01T00:00:00.000Z')
      await jobs.reconcileAutoMerge()
    }
    const audits = audited(s.store, 'job.ownership_approval_missing')
    assert.equal(audits.length, 1, `three passes over one tip must write one audit row, got ${audits.length}`)
    const events = s.store.listJobEvents(s.job.id).filter((event) => event.kind === 'job.ownership_approval_missing')
    assert.equal(events.length, 1, `three passes must write one event, got ${events.length}`)

    // Every pass still refuses, observed where a route can see it.
    const manual = await jobs.manualMerge(s.repo, s.job)
    assert.equal(manual.ok, false, 'a refused gate stays refused on the manual surface')
    assert.equal(manual.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(manual.detail ?? '', /alice/)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 1, 'the manual attempt is deduped by the same key')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

// #1521 AC1 (lifecycle): the refusal key is reclaimed by the existing orphan
// walk when its job is gone, and by no retention window.
test('#1521 AC1 — deleting the job reclaims the refusal key', async () => {
  const s = await fixture({
    slug: 'refusal-reclaim',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const jobs = s.built.jobs as unknown as { reconcileAutoMerge: () => Promise<void> }
    s.store.setSetting(`merge_reconcile:${s.job.id}`, '2000-01-01T00:00:00.000Z')
    await jobs.reconcileAutoMerge()
    const key = `merge_refusal:${s.job.id}:OWNERSHIP_APPROVAL_MISSING:${SHA_TIP}`
    assert.notEqual(s.store.getSetting(key), undefined, 'the guard writes its key beside the pair')

    s.store.run('DELETE FROM job_events WHERE job_id = ?', s.job.id)
    s.store.run('DELETE FROM jobs WHERE id = ?', s.job.id)
    const swept = s.store.cleanupOrphans()
    assert.equal(s.store.getSetting(key), undefined, 'the orphan walk reclaims a refusal key whose job is gone')
    assert.ok(swept.followups >= 1, 'the walk reclaimed the refusal key alongside the reconcile key')
  } finally {
    await s.close()
  }
})

// #1521 AC3: `manualMerge`'s declared type must carry what `tryMerge` fills, so a
// route reading a merge decision sees the refusal code and the fallback token
// through the type instead of a cast that hides them.
test('#1521 AC3 — manualMerge declares the refusal code and the fallback token', async () => {
  const refused = await fixture({
    slug: 'declared-code',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await refused.built.jobs.manualMerge(refused.repo, refused.job)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING', 'the declared type carries the refusal code')
    assert.match(result.detail ?? '', /alice/, 'and the detail the code explains')
  } finally {
    await refused.close()
  }

  const fallback = await fixture({
    slug: 'declared-fallback',
    author: 'fledge-author',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'no-rule-maintainer-fallback' },
  })
  try {
    const result = await fallback.built.jobs.manualMerge(fallback.repo, fallback.job)
    assert.equal(result.ok, true)
    // AC3 asks for the composed `token:login`, not just the token.
    assert.match(result.fallback ?? '', /^no-rule-maintainer-fallback:maintainer-bob$/, 'the declared type carries the fallback a merge stood on')
  } finally {
    await fallback.close()
  }
})

// #1521 AC1: the guard keys on the tip and the code, so a new push or a
// different refusal is recorded again — the dedupe never swallows a new event.
test('#1521 AC1 — a changed tip and a changed code each write their own pair', async () => {
  const SHA_NEXT = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890'
  const head = { sha: SHA_TIP }
  const s = await fixture({
    slug: 'refusal-per-tip',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
    head,
  })
  try {
    const jobs = s.built.jobs as unknown as { reconcileAutoMerge: () => Promise<void> }
    const pass = async (): Promise<void> => {
      s.store.setSetting(`merge_reconcile:${s.job.id}`, '2000-01-01T00:00:00.000Z')
      await jobs.reconcileAutoMerge()
    }
    const refusals = (): Array<{ action: string }> =>
      s.store.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'job.ownership%' ORDER BY id")
    const events = (): number => s.store.listJobEvents(s.job.id).filter((event) => event.kind.startsWith('job.ownership')).length

    await pass()
    assert.equal(refusals().length, 1, 'the first pass records the refusal it saw')
    assert.equal(events(), 1)

    // A new tip: the same refusal is news again.
    head.sha = SHA_NEXT
    s.store.updateJob(s.job.id, { verification_json: VERIFICATION.replaceAll(SHA_TIP, SHA_NEXT) })
    await pass()
    assert.equal(refusals().length, 2, 'a new tip writes its own pair')
    assert.equal(events(), 2)
    assert.equal(refusals()[0]?.action, refusals()[1]?.action, 'the tip changed, not the refusal')

    // The same tip, a different refusal code: a row whose owner list cannot be
    // parsed is a different fact from a missing approval and gets its own pair.
    s.store.run(`UPDATE review_routing SET required_owners = ? WHERE job_id = ?`, 'not-json', s.job.id)
    await pass()
    assert.equal(refusals().length, 3, 'a second code at the same tip writes its own pair')
    assert.equal(events(), 3)
    assert.notEqual(refusals()[1]?.action, refusals()[2]?.action, 'the two codes are recorded under different actions')
    assert.equal(s.github.merges.length, 0, 'no pass merged past a refusal')
  } finally {
    await s.close()
  }
})

// #1521 AC4: the bulk summary can only name an owner-blocked skip apart from a
// generic gate failure if the skip entry carries why it was refused.
test('#1521 AC4 — a bulk merge carries the refusal code and its own bucket', async () => {
  const s = await fixture({
    slug: 'bulk-ownership',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    const result = await s.built.jobs.mergeCleanPrs(s.repo.id)
    assert.equal(result.merged.length, 0, 'nothing merges past an ownership refusal')
    assert.equal(result.skipped.length, 1)
    const entry = result.skipped[0]!
    assert.equal(entry.code, 'OWNERSHIP_APPROVAL_MISSING', 'the skip carries the code the gate returned')
    assert.equal(entry.reason, 'ownership', 'an ownership refusal is its own bucket, not the generic gate')
    assert.match(entry.message, /alice/)
  } finally {
    await s.close()
  }
})

// #1521 AC4: the three buckets partition `skipped` exactly once each, so the
// route cannot report an ownership refusal in two clauses at once.
test('#1521 AC4 — the three skip buckets partition the list once each', async () => {
  const PR_URL_2 = 'https://github.example/o/r/pull/10'
  const s = await fixture({
    slug: 'bulk-partition',
    reviews: [],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null },
  })
  try {
    makeTerminalJob(s.store, {
      id: 'job_bulk_partition_failed', repoId: s.repo.id, userId: s.repo.user_id, trigger: 'manual', goal: 'g',
      callbackHash: sha256Hex('cb-bulk-partition-failed'), platformTokenHash: '', kind: 'iterate', baseBranch: 'main', baseSha: SHA_OLD,
    })
    s.store.updateJob('job_bulk_partition_failed', { status: 'failed', pr_url: PR_URL_2 })

    const result = await s.built.jobs.mergeCleanPrs(s.repo.id)
    assert.equal(result.skipped.length, 2, 'one ownership refusal and one job-state skip')
    const buckets = summarizeSkips(result.skipped)
    assert.deepEqual(buckets, { jobState: 1, ownership: 1, gate: 0 })
    assert.equal(buckets.jobState + buckets.ownership + buckets.gate, result.skipped.length, 'the buckets partition the list')
    assert.deepEqual(result.skipped.map((entry) => entry.reason).sort(), ['job-state', 'ownership'])
  } finally {
    await s.close()
  }
})
