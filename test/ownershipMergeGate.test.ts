import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import type { BuiltApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { insertReviewRouting, type FallbackReason } from '../src/db/reviewRouting.js'
import { MockRunner } from '../src/jobs/mock.js'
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

async function fakeGithub(reviews: Review[], mergeRejected = false, author = 'maintainer-bob'): Promise<{ url: string; merges: string[]; close: () => Promise<void> }> {
  const merges: string[] = []
  const server = await startFakeServer((request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    const pull = '/repos/o/r/pulls/9'
    if (method === 'GET' && url === pull) {
      json(response, 200, {
        number: 9, html_url: PR_URL, title: 'fix', state: 'open',
        head: { ref: 'fledge/fix', sha: SHA_TIP }, base: { ref: 'main' },
        mergeable: true, mergeable_state: 'clean', draft: false, merged: false,
        user: { login: author },
      })
      return
    }
    if (method === 'GET' && url === `/repos/o/r/commits/${SHA_TIP}/check-runs?per_page=100`) {
      json(response, 200, { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] })
      return
    }
    if (method === 'GET' && url === `/repos/o/r/commits/${SHA_TIP}/status`) {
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

interface Routing { requiredOwners: string[]; rulePath: string | null; ruleLine: number | null; reviewer: string | null; fallbackReason: FallbackReason | null; headSha?: string }

interface Fixture {
  built: BuiltApp
  store: Store
  repo: RepoRow
  job: JobRow
  github: Awaited<ReturnType<typeof fakeGithub>>
  close: () => Promise<void>
}

async function fixture(options: { slug: string; reviews: Review[]; routing: Routing | null; mergeRejected?: boolean; author?: string }): Promise<Fixture> {
  const github = await fakeGithub(options.reviews, options.mergeRejected === true, options.author)
  const store = new Store(':memory:')
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: github.url } })
  const owner: UserRow = makeUser(store, { login: `${options.slug}-owner`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${options.slug}`, userId: owner.id, owner: 'o', name: 'r', defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
    roleCheckedAt: new Date().toISOString(), autoMerge: true, requireProtection: true, goal: '', autoIterate: false,
    intervalMinutes: 1440, upstreamHtmlUrl: 'https://github.example/o/r', forkHtmlUrl: 'https://github.example/o/r',
  })
  const job = makeTerminalJob(store, {
    id: `job_${options.slug}`, repoId: repo.id, userId: owner.id, trigger: 'manual', goal: 'g',
    callbackHash: sha256Hex(`cb-${options.slug}`), platformTokenHash: '', kind: 'iterate', baseBranch: 'main', baseSha: SHA_OLD,
  })
  store.updateJob(job.id, { status: 'succeeded', branch: 'fledge/fix', pr_url: PR_URL, verification_json: VERIFICATION, path_guard_json: GUARD_OK })
  if (options.routing !== null) {
    insertReviewRouting(store, { repoId: repo.id, jobId: job.id, prUrl: PR_URL, headSha: SHA_TIP, ...options.routing, loadAtDecision: null })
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
    reviews: [],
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
    reviews: [],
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

test('a decision taken at another tip is refused with its own code', async () => {
  const s = await fixture({
    slug: 'stale-decision',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null, headSha: SHA_OLD },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a decision for an earlier tip cannot release the current one')
    assert.equal(result.code, 'OWNERSHIP_DECISION_STALE')
    assert.equal(s.github.merges.length, 0)
    assert.equal(audited(s.store, 'job.ownership_decision_stale').length, 1)
  } finally {
    await s.close()
  }
})

test('a row written before the tip was recorded is refused as stale, not trusted', async () => {
  const s = await fixture({
    slug: 'legacy-row',
    reviews: [{ login: 'alice', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 1, reviewer: 'alice', fallbackReason: null, headSha: null as unknown as string },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'an untied decision is not a decision')
    assert.equal(result.code, 'OWNERSHIP_DECISION_STALE')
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
    const audits = audited(s.store, 'job.ownership_author_exemption')
    assert.equal(audits.length, 1, 'the exemption is recorded, never silent')
    assert.match(audits[0]?.detail ?? '', /author-owner/)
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
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('a matched-rule fallback never lifts the requirement: owner-overloaded still needs its owners', async () => {
  const s = await fixture({
    slug: 'owner-overloaded',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: ['alice'], rulePath: 'CODEOWNERS', ruleLine: 5, reviewer: 'maintainer-bob', fallbackReason: 'owner-overloaded' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false, 'a busy owner is not a bypass')
    assert.equal(result.code, 'OWNERSHIP_APPROVAL_MISSING')
    assert.match(result.detail ?? '', /@alice/)
    assert.match(result.detail ?? '', /owner-overloaded/)
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
  }
})

test('an owner named only by an address refuses with its own code', async () => {
  const s = await fixture({
    slug: 'owner-unavailable',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: 'CODEOWNERS', ruleLine: 7, reviewer: 'maintainer-bob', fallbackReason: 'owner-unavailable' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'OWNERSHIP_OWNER_UNAVAILABLE')
    assert.match(result.detail ?? '', /CODEOWNERS:7/, 'the detail names the rule to fix')
    assert.equal(s.github.merges.length, 0)
    assert.equal(audited(s.store, 'job.ownership_decision_unavailable').length + audited(s.store, 'job.ownership_approval_missing').length, 0)
  } finally {
    await s.close()
  }
})

test('a routing-budget row refuses with its own code', async () => {
  const s = await fixture({
    slug: 'routing-budget',
    reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }],
    routing: { requiredOwners: [], rulePath: null, ruleLine: null, reviewer: 'maintainer-bob', fallbackReason: 'routing-budget' },
  })
  try {
    const result = await merge(s)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'OWNERSHIP_ROUTING_BUDGET')
    assert.equal(s.github.merges.length, 0)
  } finally {
    await s.close()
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

test('no routing row leaves the merge path unchanged', async () => {
  const s = await fixture({ slug: 'no-row', reviews: [{ login: 'maintainer-bob', state: 'APPROVED' }], routing: null })
  try {
    const result = await merge(s)
    assert.equal(result.ok, true, 'a PR with no recorded routing decision has no ownership requirement')
    assert.equal(s.github.merges.length, 1)
    assert.equal(audited(s.store, 'job.ownership_approval_missing').length, 0)
  } finally {
    await s.close()
  }
})
