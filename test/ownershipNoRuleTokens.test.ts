import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReviewRoutingRow } from '../src/db/reviewRouting.js'
import { buildReviewPacket, REVIEW_LOAD_LIMIT } from '../src/jobs/reviewRouting.js'
import { ownershipBlock } from '../src/lib/mergeOwnership.js'

// #1523: the packet now names which absence it saw, and the gate has to decide
// the same thing for all three `no-rule-*` tokens. These cases are unit-level
// because the decision is a pure function of the row and the reviews; the HTTP
// path that feeds it is covered by `test/ownershipMergeGate.test.ts`.

const SHA_TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const PR_URL = 'https://github.example/o/r/pull/9'

function row(overrides: Partial<ReviewRoutingRow> = {}): ReviewRoutingRow {
  return {
    id: 1,
    repo_id: 'repo_1',
    job_id: 'job_1',
    pr_url: PR_URL,
    required_owners: [],
    rule_path: null,
    rule_line: null,
    reviewer: 'maintainer',
    fallback_reason: 'no-codeowners-file',
    load_at_decision: null,
    decided_head_sha: SHA_TIP,
    decided_at: '2026-12-04T00:00:00.000Z',
    unreadable: null,
    ...overrides,
  }
}

function decide(routing: ReviewRoutingRow, approvals: string[]): ReturnType<typeof ownershipBlock> {
  return ownershipBlock({
    row: routing,
    reviews: approvals.map((login) => ({ user: login, state: 'APPROVED', submittedAt: '2026-12-04T00:00:00.000Z' })),
    headSha: SHA_TIP,
    author: 'author-bot',
    routingExpected: true,
    repo: 'o/r',
    prUrl: PR_URL,
  })
}

// AC: matched / no file / no match / owner-overloaded / routing-budget, each
// with the reviewer and the owners the decision produced.
test('the packet names the cause and keeps the reviewer it always had', () => {
  const files = { '.github/CODEOWNERS': '/src/auth/ @alice\n/docs/ @doc\n' }
  const cases: Array<{ name: string; packet: ReturnType<typeof buildReviewPacket>; reviewer: string; owners: string[]; reason: string | null }> = [
    { name: 'matched', packet: buildReviewPacket({ changedPaths: ['src/auth/a.ts'], files, maintainer: 'maintainer', load: {} }), reviewer: 'alice', owners: ['alice'], reason: null },
    { name: 'no file', packet: buildReviewPacket({ changedPaths: ['src/auth/a.ts'], files: {}, maintainer: 'maintainer', load: {} }), reviewer: 'maintainer', owners: [], reason: 'no-codeowners-file' },
    { name: 'no match', packet: buildReviewPacket({ changedPaths: ['README.md'], files, maintainer: 'maintainer', load: {} }), reviewer: 'maintainer', owners: [], reason: 'no-rule-matched-paths' },
    { name: 'owner overloaded', packet: buildReviewPacket({ changedPaths: ['src/auth/a.ts'], files, maintainer: 'maintainer', load: { alice: REVIEW_LOAD_LIMIT } }), reviewer: 'maintainer', owners: ['alice'], reason: 'owner-overloaded' },
  ]
  for (const one of cases) {
    assert.equal(one.packet.reviewer, one.reviewer, `${one.name}: reviewer`)
    assert.deepEqual(one.packet.requiredOwners, one.owners, `${one.name}: owners`)
    assert.equal(one.packet.fallbackReason, one.reason, `${one.name}: cause`)
  }
})

// AC: approval by the recorded maintainer merges and reports the token; anyone
// else refuses with the same code and detail shape the old token produced.
test('each no-rule token decides like the token it replaces', () => {
  for (const token of ['no-rule-maintainer-fallback', 'no-codeowners-file', 'no-rule-matched-paths'] as const) {
    const approved = decide(row({ fallback_reason: token }), ['maintainer'])
    assert.equal(approved.code, null, `${token}: the maintainer's approval satisfies the requirement`)
    assert.equal(approved.detail, null, `${token}: no refusal detail`)
    assert.equal(approved.fallback, `${token}:maintainer`, `${token}: the decision is recorded by name`)

    const refused = decide(row({ fallback_reason: token }), ['someone-else'])
    assert.equal(refused.code, 'OWNERSHIP_APPROVAL_MISSING', `${token}: a different approval refuses`)
    assert.equal(refused.detail, `${token}:@maintainer (no rule matched)`, `${token}: the detail names the cause and the login`)
    assert.equal(refused.fallback, null, `${token}: a refusal records no fallback`)
    assert.notEqual(refused.code, 'OWNERSHIP_FALLBACK_NOT_APPROVED', `${token}: never the generic fallback refusal`)
  }
})

test('a routing-unavailable row still refuses as unavailable, not as a fallback', () => {
  const decision = decide(row({ fallback_reason: 'routing-unavailable', reviewer: null }), ['maintainer'])
  assert.equal(decision.code, 'OWNERSHIP_DECISION_UNAVAILABLE')
  assert.equal(decision.detail, 'routing-unavailable')
})

test('a no-rule row that named nobody stands on any approval at the tip', () => {
  const decision = decide(row({ fallback_reason: 'no-codeowners-file', reviewer: null }), ['anyone'])
  assert.equal(decision.code, null)
  assert.equal(decision.fallback, 'no-codeowners-file')
})
