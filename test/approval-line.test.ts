import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { matchApprovalLine, evaluateApprovalFromClient, resolveTipAuthor, refusesUnattributedTip, APPROVAL_REFUSALS } from '../scripts/lib/approval-line.mjs'

// #1503: the shared guard greps the PR body and every comment concatenated, so a
// comment that merely mentions the phrase and a different comment that carries
// the head sha satisfy it (#1500). These cases pin the repo-side net: one line,
// one comment author, one real instant.

const HEAD = '1fbbec31c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7'
const WHOLE = '2026-12-02T23:20:19Z'
// The tip the approval names was committed twenty minutes before the comment
// that approves it (`#1761`): the approval instant has to sit between the two.
const TIP_AT = '2026-12-02T23:00:00Z'
const RELAY = ['HugoXK', 'HugoXK-bot']

function approval(sha: string, who = 'HugoXK-bot', at = WHOLE, reason = 'reviewed the diff and the incident record'): string {
  return `Owner approval ${sha} — by ${who} ${at} ${reason}`
}

function comment(author: string, body: string, at = WHOLE, updated = at) {
  return { author, createdAt: at, updatedAt: updated, body }
}

function judge(overrides: Record<string, unknown> = {}) {
  return matchApprovalLine({
    headSha: HEAD,
    tier: 'T3',
    body: '',
    comments: [],
    relay: RELAY,
    tipAuthor: 'Fledge Platform Dev-1',
    tipCommittedAt: TIP_AT,
    ...overrides,
  })
}

test('AC1: a tip with no approval line refuses with no-line', () => {
  const result = judge({ body: 'Fixes #1500\n\nusual body, nothing about approval.' })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
  assert.match(result.reason, /no line|no comment/i)
})

test('AC2: a quoted template is a placeholder, never an approval', () => {
  const quoted = 'Owner approval <head sha> — by <relay> <ISO-8601 UTC timestamp> <reason>'
  const result = judge({ comments: [comment('HugoXK-bot', `the template reads:\n${quoted}`)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PLACEHOLDER_LINE)
  assert.match(result.reason, /placeholder|template/i)
})

test('#1675: a reason word is prose, not a placeholder — the line is read', () => {
  // The same shape that used to refuse as `placeholder-line`: `hex` and `UTC`
  // after the instant are the reason talking, and the line parses. The sha here
  // is not the head, so the line is answered by the slot check instead of being
  // discarded as a template.
  const line = `Owner approval ${'0'.repeat(40)} — by HugoXK-bot 2026-12-02T23:20:19Z reason said hex, UTC`
  const result = judge({ comments: [comment('HugoXK-bot', line)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.WRONG_SHA)
})

test('#1675: a reason saying UTC at the head is an approval', () => {
  const result = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', WHOLE, 'ship before 18:00 UTC'))] })
  assert.equal(result.ok, true)
})

test('#1675: a reason naming an angle-bracketed tag at the head is an approval', () => {
  const result = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', WHOLE, 'fixes the <script> tag'))] })
  assert.equal(result.ok, true)
})

test('#1675: the bracketed template still refuses as a placeholder', () => {
  const quoted = `Owner approval <head sha> — by <relay> <ISO-8601 UTC timestamp> <reason>`
  const result = judge({ comments: [comment('HugoXK-bot', quoted)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PLACEHOLDER_LINE)
})

test('AC3: a well-formed line for a different sha refuses with wrong-sha', () => {
  const other = 'abcdef0123456789abcdef0123456789abcdef01'
  const result = judge({ comments: [comment('HugoXK-bot', approval(other))] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.WRONG_SHA)
  assert.match(result.reason, new RegExp(HEAD.slice(0, 8)))
})

test('AC3: the sha comparison is case-insensitive', () => {
  const result = judge({ comments: [comment('HugoXK-bot', approval(HEAD.toUpperCase()))] })
  assert.equal(result.ok, true)
})

test('AC4: a line-anchored, sha-matched, timestamped line passes', () => {
  const line = approval(HEAD)
  const result = judge({ comments: [comment('HugoXK-bot', `lgtm\n${line}\nthanks`)] })
  assert.equal(result.ok, true)
  assert.equal(result.line, line)
  assert.equal(result.author, 'HugoXK-bot')
})

test('AC4: the retrospective variant is a legal line', () => {
  const line = `Owner approval (retrospective) ${HEAD} — by HugoXK ${WHOLE} written after the fact`
  // A comment by the identity it names, on a tip authored by a Dev: the
  // retrospective variant is otherwise unchanged.
  const result = judge({ comments: [comment('HugoXK', line)] })
  assert.equal(result.ok, true)
  assert.equal(result.author, 'HugoXK')
  assert.equal(result.where, 'comment 1')
})

test('AC5: each of AC1-AC4 is a separate case in this file', () => {
  const source = readFileSync(new URL(import.meta.url), 'utf8')
  for (const marker of ['AC1:', 'AC2:', 'AC3:', 'AC4:']) {
    assert.ok(source.includes(`test('${marker}`), `the file must carry a case named ${marker}`)
  }
})

test('AC6: a comment edited after posting is not an approval', () => {
  const line = approval(HEAD)
  const edited = comment('HugoXK-bot', line, WHOLE, '2026-12-03T00:00:01Z')
  const result = judge({ comments: [edited] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.EDITED_COMMENT)
})

test('AC6: the tip author cannot approve its own tip', () => {
  // The tip commit is authored by HugoXK, who is also a relay identity:
  // membership of the relay list must not let the tip author approve itself.
  const line = approval(HEAD, 'HugoXK')
  const result = judge({ tipAuthor: 'HugoXK', comments: [comment('HugoXK', line)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

test('AC6: an identity outside the base policy relay list cannot approve', () => {
  const line = approval(HEAD, 'somebody-else')
  const result = judge({ comments: [comment('somebody-else', line)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NOT_RELAY)
})

// --- #1761: the approval instant has to fit between the tip and the comment --

test('#1761: an approval instant earlier than the tip commit cannot bless that tip', () => {
  // Relaying a row from an earlier pull request keeps the instant and swaps the
  // sha: a commit cannot be approved before it exists.
  const result = judge({
    tipCommittedAt: '2026-12-02T23:30:00Z',
    comments: [comment('HugoXK-bot', approval(HEAD))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.INCOHERENT_INSTANT)
  assert.match(result.reason, /tip|commit/i)
})

test('#1761: an approval instant later than the comment carrying it is not a measurement', () => {
  // A stamp 101 seconds after `createdAt` is either copied or typed ahead; the
  // 60-second tolerance is the measured noise (#1758: 15:45:07Z vs 15:45:08Z).
  const future = '2026-12-02T23:22:00Z'
  const result = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', future))] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.INCOHERENT_INSTANT)
  assert.match(result.reason, /comment|created/i)
})

test('#1761: the 60-second tolerance is inclusive at the boundary', () => {
  const atBoundary = '2026-12-02T23:21:19Z' // exactly 60 s after WHOLE
  const ok = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', atBoundary))] })
  assert.equal(ok.ok, true)
  const pastBoundary = '2026-12-02T23:21:20Z' // 61 s
  const refused = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', pastBoundary))] })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, APPROVAL_REFUSALS.INCOHERENT_INSTANT)
})

test('#1761: a retrospective line is exempt from the tip instant but not from the comment instant', () => {
  // The retrospective variant exists for a decision taken before the row could
  // be posted, so its instant may predate the tip; it still cannot be in the
  // future relative to the comment that carries it.
  const beforeTip = `Owner approval (retrospective) ${HEAD} — by HugoXK 2026-12-02T22:00:00Z written after the fact`
  const ok = judge({ tipCommittedAt: '2026-12-02T23:30:00Z', comments: [comment('HugoXK', beforeTip)] })
  assert.equal(ok.ok, true)
  const future = `Owner approval (retrospective) ${HEAD} — by HugoXK 2026-12-02T23:30:00Z written after the fact`
  const refused = judge({ comments: [comment('HugoXK', future)] })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, APPROVAL_REFUSALS.INCOHERENT_INSTANT)
})

test('B3: a comment that names an identity other than its own author refuses as impersonated', () => {
  // The declarer is not the comment's account: any account able to comment could
  // name the owner and satisfy a T3 tip it did not open, which is the rule
  // docs/autonomous-dev.md promises and `entry.author` now enforces.
  const result = judge({
    tipAuthor: 'dependabot[bot]',
    comments: [comment('outsider', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.IMPERSONATED)
})

test('B3: the same line authored by the identity it names still passes', () => {
  const result = judge({
    tipAuthor: 'dependabot[bot]',
    comments: [comment('HugoXK', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, true)
  assert.equal(result.author, 'HugoXK')
})

test('B1: a Dev-authored body line naming the relay is never an approval', () => {
  // #1555, amendment 2: the body left the approval corpus entirely. A Dev can
  // type the grammar into its own pull request and it still is not a signature.
  const result = judge({ tipAuthor: 'Fledge Platform Dev-1', body: approval(HEAD, 'HugoXK') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: a body line naming its own Dev author is never an approval', () => {
  const result = judge({
    tipAuthor: 'fledge-dev-1',
    body: approval(HEAD, 'fledge-dev-1'),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: an owner body line on a Dev-authored tip is no-line, not an approval', () => {
  // The opener may have been HugoXK; the tip author is the Dev. Neither identity
  // can sign in the body, and the policy binds the approval to the tip author.
  const result = judge({ tipAuthor: 'Fledge Platform Dev-1', body: approval(HEAD, 'HugoXK') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: an owner body line on an owner-authored tip is no-line too', () => {
  // No opener, not even the owner, can sign in the body: only comments are an
  // approval corpus.
  const result = judge({ tipAuthor: 'HugoXK', body: approval(HEAD, 'HugoXK') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: a body line naming another relay is no-line, not impersonated', () => {
  const result = judge({ tipAuthor: 'HugoXK', body: approval(HEAD, 'HugoXK-bot') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: a body line does not influence the split-across check either', () => {
  // Phrase in the body, head sha in a comment: if body content reached the
  // corpus this would be split-across-comments. The body is not read, so it is
  // simply no-line.
  const result = judge({
    tipAuthor: 'HugoXK',
    body: 'Owner approval belongs in a comment',
    comments: [comment('HugoXK-bot', `the tip under review is ${HEAD}`)],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('B1: an owner comment on a Dev-authored tip approves', () => {
  // The policy binds the approval to the tip author: the owner may approve a
  // tip a Dev authored, even when the owner opened the pull request.
  const result = judge({
    tipAuthor: 'Fledge Platform Dev-1',
    comments: [comment('HugoXK', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, true)
  assert.equal(result.author, 'HugoXK')
  assert.equal(result.where, 'comment 1')
})

test('B1: an owner comment on an owner-authored tip is pr-author', () => {
  const result = judge({
    tipAuthor: 'HugoXK',
    comments: [comment('HugoXK', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

test('B3: a comment declaring the tip author is pr-author, the stronger statement', () => {
  const result = judge({
    tipAuthor: 'HugoXK',
    comments: [comment('outsider', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

test('B3: a comment whose author does not resolve fails closed as impersonated', () => {
  const result = judge({
    tipAuthor: 'dependabot[bot]',
    comments: [comment('', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.IMPERSONATED)
})

test('AC6: a missing or unparseable timestamp refuses', () => {
  const noTime = `Owner approval ${HEAD} — by HugoXK-bot`
  const badTime = `Owner approval ${HEAD} — by HugoXK-bot 2026-02-30T25:61:61Z reason`
  const dateOnly = `Owner approval ${HEAD} — by HugoXK-bot 2026-12-02 reason`
  for (const line of [noTime, badTime, dateOnly]) {
    const result = judge({ comments: [comment('HugoXK-bot', line)] })
    assert.equal(result.ok, false, line)
    assert.ok(
      result.code === APPROVAL_REFUSALS.BAD_TIMESTAMP || result.code === APPROVAL_REFUSALS.NO_LINE,
      `${line} → ${String(result.code)}`,
    )
  }
})

test('AC6: the old concatenated greps are not satisfied by two comments', () => {
  // The phrase in one comment, the head sha in another: `grep -F 'Owner approval' | grep -qF "$sha"`
  // over the concatenation passes, a per-line read does not.
  const phrase = 'Owner approval belongs in a comment that says so.'
  const shaOnly = `the tip under review is ${HEAD}`
  const result = judge({ comments: [comment('HugoXK', phrase), comment('HugoXK-bot', shaOnly)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.SPLIT_ACROSS_COMMENTS)
})

// #1908: a comment that only says the phrase has no sha anywhere to be split
// from; it is an absent approval line (`no-line`), not a timeline splice.
test('#1908: a phrase-only comment is no-line, not split-across-comments', () => {
  const result = judge({ comments: [comment('HugoXK', 'Owner approval')] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('#1908: a phrase-only comment split from a separate sha comment is still split-across-comments', () => {
  const result = judge({ comments: [comment('HugoXK', 'Owner approval'), comment('HugoXK-bot', `the tip under review is ${HEAD}`)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.SPLIT_ACROSS_COMMENTS)
})

test('AC6: the phrase and the sha on one line of a comment still need the whole grammar', () => {
  const result = judge({ comments: [comment('HugoXK-bot', `Owner approval ${HEAD} seen, ok?`)] })
  assert.equal(result.ok, false)
  assert.ok(result.code === APPROVAL_REFUSALS.NO_LINE || result.code === APPROVAL_REFUSALS.BAD_TIMESTAMP)
})

test('AC7: a rejecting client runs the check to refuse, not to pass', async () => {
  const client = {
    readPull: async () => {
      throw new Error('502 from the API')
    },
    listComments: async () => ({ items: [], truncated: false }),
  }
  const result = await evaluateApprovalFromClient({
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, tipAuthor: 'x',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.API_ERROR)
})

test('AC7: a truncated comment page refuses instead of judging what it saw', async () => {
  const client = {
    readPull: async () => ({ body: '', headSha: HEAD }),
    listComments: async () => ({ items: [{ author: 'HugoXK-bot', createdAt: WHOLE, updatedAt: WHOLE, body: approval(HEAD) }], truncated: true }),
  }
  const result = await evaluateApprovalFromClient({
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, tipAuthor: 'x',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.TRUNCATED_COMMENTS)
})

test('AC7: a null body is not evidence one way or the other; a valid comment still passes', async () => {
  const client = {
    readPull: async () => ({ body: null, headSha: HEAD }),
    listComments: async () => ({ items: [comment('HugoXK-bot', approval(HEAD))], truncated: false }),
  }
  const result = await evaluateApprovalFromClient({
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, tipAuthor: 'Fledge Platform Dev-1', tipCommittedAt: TIP_AT,
  })
  assert.equal(result.ok, true)
})

test('AC7: a null body does not turn an absent approval into an unreadable one', async () => {
  const client = {
    readPull: async () => ({ body: null, headSha: HEAD }),
    listComments: async () => ({ items: [], truncated: false }),
  }
  const result = await evaluateApprovalFromClient({
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, tipAuthor: 'x',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

test('AC8: below T3 the check passes with no line at all', () => {
  for (const tier of ['T0', 'T1', 'T2']) {
    const result = judge({ tier, body: 'no approval here' })
    assert.equal(result.ok, true, tier)
    assert.equal(result.required, false, tier)
  }
})

test('AC8: the tier comes from the diff, and a T3 diff then demands the line', async () => {
  const { tierForChanges } = await import('../scripts/lib/risk.mjs')
  const t2 = tierForChanges([{ path: 'docs/quota.md' }, { path: 'src/views/console.ts' }])
  const t3 = tierForChanges([{ path: 'scripts/lib/approval-line.mjs' }])
  assert.equal(t2.tier, 'T2')
  assert.equal(t3.tier, 'T3')
  assert.equal(judge({ tier: t2.tier }).ok, true)
  assert.equal(judge({ tier: t3.tier, body: 'nothing' }).ok, false)
})

test('AC9: the workflow checks out the base ref, never the head sha', () => {
  const workflow = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'approval-line.yml'), 'utf8')
  assert.ok(
    workflow.includes('github.event.pull_request.base.sha'),
    'the checkout must name the base sha, so the head cannot supply its own evaluator',
  )
  assert.ok(
    !workflow.includes('pull_request.head.sha'),
    'the workflow must not read the head sha at all',
  )
})

test('AC10: one check run named approval-line, on pull_request and merge_group, cancelling its predecessor', () => {
  const workflow = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'approval-line.yml'), 'utf8')
  assert.match(workflow, /^\s{2}approval-line:\s*$/m, 'exactly one job named after the required context')
  assert.match(workflow, /^\s{4}name: approval-line\s*$/m)
  assert.match(workflow, /concurrency:/)
  assert.match(workflow, /cancel-in-progress: true/)
  assert.match(workflow, /pull_request:/)
  assert.match(workflow, /merge_group:/)
  assert.match(workflow, /permissions:\s*\n\s*contents: read\s*\n\s*pull-requests: read\s*\n\s*issues: read/)
})

test('AC11: the refusal codes are exported and named in the docs', () => {
  const docs = readFileSync(join(import.meta.dirname, '..', 'docs', 'autonomous-dev.md'), 'utf8')
  assert.ok(docs.includes('approval-line'), 'docs/autonomous-dev.md must name the check')
  for (const code of Object.values(APPROVAL_REFUSALS)) {
    assert.ok(docs.includes(code), `docs/autonomous-dev.md must name the refusal code ${code}`)
  }
})

test('a body line cannot stand in for a comment, even beside a real comment', () => {
  // The body is not read: this perfect body line is ignored and the only
  // candidate is the comment's quoted template, which is a placeholder.
  const result = judge({
    tipAuthor: 'HugoXK',
    body: approval(HEAD, 'HugoXK'),
    comments: [comment('HugoXK-bot', 'Owner approval <sha> — by <who> <time> <why>')],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PLACEHOLDER_LINE)
})

test('an empty comment list is not an error, it is a refusal', () => {
  const result = judge({ comments: [] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
})

// The next three cases are the #1514 hole this check was built to net: the tier
// must come from `classify()` over the *changed* lines, never from
// `tierForChanges()` (escalations only) and never from a patch's context lines.

test('#1514: the #1554 shape is T3 by diff pattern, so its tip refuses with no-line', async () => {
  const { classifyChangedFiles } = await import('../scripts/lib/approval-line.mjs')
  // #1554: one added test file that imports node:child_process — T1 by path,
  // T3 by diff pattern. It merged with zero seats.
  const patch = "@@ -0,0 +1,2 @@\n+import { execFileSync } from 'node:child_process'\n+export const x = 1\n"
  const result = classifyChangedFiles([{ path: 'test/workflowInlineScripts.test.ts', patch }])
  assert.equal(result.ok, true)
  assert.equal(result.tier, 'T3')
  assert.match(result.basis, /diff pattern .*child_process/)
  const verdict = judge({ tier: result.tier, body: 'no approval here' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, APPROVAL_REFUSALS.NO_LINE)
})

test('#1514: a context line that mentions child_process cannot raise the tier', async () => {
  const { classifyChangedFiles } = await import('../scripts/lib/approval-line.mjs')
  // The middle line is context (leading space): nobody changed it. Only the
  // +/- lines may feed the pattern match, or an untouched import freezes the PR.
  const patch = "@@ -1,3 +1,3 @@\n import { x } from 'node:child_process'\n-const a = 1\n+const a = 2\n"
  const result = classifyChangedFiles([{ path: 'src/views/console.ts', patch }])
  assert.equal(result.ok, true)
  assert.equal(result.tier, 'T2')
  const verdict = judge({ tier: result.tier, body: 'no approval here' })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.required, false)
})

test('#1941: a changed line beginning ++ is classified, not dropped as a file header', async () => {
  const { classifyChangedFiles } = await import('../scripts/lib/approval-line.mjs')
  const patch = '@@ -0,0 +1,1 @@\n+++ <script>alert(1)</script>\n'
  const result = classifyChangedFiles([{ path: 'public/index.html', patch }])
  assert.equal(result.ok, true)
  assert.equal(result.tier, 'T2', 'the `+++` patch line is added content, not a file header')
})

test('#1514: a changed file with no patch refuses with a named code and the path', async () => {
  const { classifyChangedFiles } = await import('../scripts/lib/approval-line.mjs')
  const result = classifyChangedFiles([{ path: 'public/logo.png' }])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'no-patch')
  assert.match(result.reason, /public\/logo\.png/)
})

test('#1514: the CLI classifies with classify(), not the escalations-only half', () => {
  const cli = readFileSync(join(import.meta.dirname, '..', 'scripts', 'approval-line.mjs'), 'utf8')
  assert.ok(cli.includes('classifyChangedFiles'), 'the CLI must classify the changed lines')
  assert.ok(!cli.includes('tierForChanges'), 'the escalations-only half never applies the T3 diff patterns')
})

test('B1: the CLI binds the approval identity to the tip commit, not the opener', () => {
  const cli = readFileSync(join(import.meta.dirname, '..', 'scripts', 'approval-line.mjs'), 'utf8')
  const lib = readFileSync(join(import.meta.dirname, '..', 'scripts', 'lib', 'approval-line.mjs'), 'utf8')
  assert.ok(cli.includes('/commits/${headSha}'), 'the CLI must read the commit the head sha names')
  assert.ok(cli.includes('resolveTipAuthor'), 'the tip identity starts at the resolved commit author')
  assert.ok(!cli.includes('commit?.commit?.author?.name'), 'the commit name is pusher-controlled and never decides alone')
  assert.ok(lib.includes('commit?.author?.login'), 'the tip identity starts at the linked login')
  assert.ok(!cli.includes('requiredPassEmail'), 'the CLI reads no address as an identity (#1633)')
  assert.ok(!lib.includes('requiredPassEmail'), 'and the resolver carries no address fallback')
  assert.ok(cli.includes('tipAuthor'), 'the tip identity must reach the matcher')
  assert.ok(cli.includes('committer'), 'the tip commit instant must reach the matcher (#1761)')
  assert.ok(lib.includes('tipCommittedAt'), 'the matcher must date the approval against the tip commit (#1761)')
  assert.ok(!cli.includes('pulled.user'), 'the pull request opener must never decide an approval')
})

// The bootstrap branch is a shell, not a YAML string: the guard only counts if
// `bash` prints the notice and exits 0 when the base has no matcher, and only
// counts as a guard if the matcher still runs when it does. Reading the workflow
// text passed while the shell was broken (#1555), so this extracts the `run:`
// block and executes it.
function approvalLineRunBlock(): string {
  const workflow = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'approval-line.yml'), 'utf8')
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => /^\s+run: \|\s*$/.test(line))
  assert.notEqual(start, -1, 'the workflow must carry a literal run block')
  const indent = /^(\s*)/.exec(lines[start]!)![1]!.length
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && /^(\s*)/.exec(line)![1]!.length <= indent) break
    body.push(line.slice(Math.min(indent + 2, line.length)))
  }
  while (body.length > 0 && body[body.length - 1]!.trim() === '') body.pop()
  return `${body.join('\n')}\n`
}

test('the bootstrap branch skips with exit 0 without a matcher, and reaches the matcher when the base has one', () => {
  const script = approvalLineRunBlock()
  const dir = mkdtempSync(join(tmpdir(), 'approval-line-bootstrap-'))
  const summary = join(dir, 'summary.md')
  const run = () =>
    spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'test-token', GITHUB_STEP_SUMMARY: summary },
    })
  try {
    // (a) The base ref predates the matcher: notice on stdout, constant summary,
    // exit 0. This is the once-only skip, and it must not print a refusal.
    rmSync(summary, { force: true })
    const boot = run()
    assert.equal(boot.status, 0, boot.stdout + boot.stderr)
    assert.match(boot.stdout, /^approval-line: SKIP — bootstrap-no-matcher: /m)
    assert.ok(!boot.stdout.includes('approval-line: FAIL'), 'the bootstrap run is a skip, not a refusal')
    assert.ok(!boot.stderr.includes('approval-line: FAIL'), 'the bootstrap run writes no refusal to stderr')
    assert.equal(readFileSync(summary, 'utf8'), 'approval-line: SKIP (bootstrap)\n')

    // (b) With both base files present the guard must not swallow the run: the
    // stub's exit code is the one the job gets.
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'lib', 'approval-line.mjs'), 'export const stub = 1\n')
    writeFileSync(join(dir, 'scripts', 'approval-line.mjs'), 'process.exit(7)\n')
    const strict = run()
    assert.equal(strict.status, 7, strict.stdout + strict.stderr)

    // (c) The CLI imports the library at its first lines, so a base with only the
    // CLI still cannot decide: half the matcher is no matcher.
    rmSync(join(dir, 'scripts', 'lib', 'approval-line.mjs'))
    rmSync(summary, { force: true })
    const half = run()
    assert.equal(half.status, 0, half.stdout + half.stderr)
    assert.match(half.stdout, /^approval-line: SKIP — bootstrap-no-matcher: /m)
    assert.equal(readFileSync(summary, 'utf8'), 'approval-line: SKIP (bootstrap)\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1555 seat 2 B1: the tip author is the account GitHub linked to the commit.
// A name and an arbitrary address are fields the pusher writes, so neither may
// create an identity; since #1633 the policy names no address at all.
test('AC10: tip attribution trusts a linked login or an admitted name, never an address', () => {
  const policy = { requiredPass: 'HugoXK-bot' }
  assert.equal(
    resolveTipAuthor({ author: { login: 'HugoXK-bot' }, commit: { author: { email: 'x@y', name: 'HugoXK' } } }, policy),
    'HugoXK-bot',
  )
  // #1633: an address is pusher-controlled and the policy names none, so a
  // commit with no linked account and no admitted name has no identity at all.
  assert.equal(
    resolveTipAuthor({ author: null, commit: { author: { email: 'reviewer@example.invalid', name: 'anything' } } }, policy),
    '',
  )
  assert.equal(
    resolveTipAuthor({ author: null, commit: { author: { email: 'dev-1@fledge.invalid', name: 'HugoXK-bot' } } }, policy),
    '',
  )
  assert.equal(resolveTipAuthor({ author: null, commit: { author: { email: 'reviewer@example.invalid' } } }, {}), '')
  assert.equal(resolveTipAuthor({ author: null, commit: { author: { name: 'HugoXK-bot' } } }, policy), '')
})

test('AC10: an admitted author seat is an identity, an unadmitted name is not', () => {
  const policy = {
    requiredPass: 'HugoXK-bot',
    authors: ['HugoXK', 'HugoXK-bot', 'Fledge Platform Dev-1'],
  }
  assert.equal(
    resolveTipAuthor(
      { author: null, commit: { author: { email: 'dev-1@fledge.invalid', name: 'Fledge Platform Dev-1' } } },
      policy,
    ),
    'Fledge Platform Dev-1',
  )
  assert.equal(
    resolveTipAuthor({ author: null, commit: { author: { email: 'x@y', name: 'Someone Else' } } }, policy),
    '',
  )
  // A base branch that predates the split admits the same names through
  // `writers`.
  assert.equal(
    resolveTipAuthor(
      { author: null, commit: { author: { email: 'dev-1@fledge.invalid', name: 'HugoXK' } } },
      { writers: ['HugoXK'] },
    ),
    'HugoXK',
  )
})

test('AC10: a T3 tip with no admitted identity fails closed before the matcher', () => {
  const policy = {
    requiredPass: 'HugoXK-bot',
    authors: ['HugoXK', 'HugoXK-bot', 'Fledge Platform Dev-1'],
  }
  const forged = resolveTipAuthor(
    { author: null, commit: { author: { email: 'nobody@example.invalid', name: 'An Unadmitted Name' } } },
    policy,
  )
  assert.equal(forged, '')
  // A forged relay name resolves to the relay, and the matcher then refuses it
  // as its own author, so the review cannot bless the tip either way.
  const forgedRelay = resolveTipAuthor(
    { author: null, commit: { author: { email: 'nobody@example.invalid', name: 'HugoXK-bot' } } },
    policy,
  )
  assert.equal(forgedRelay, 'HugoXK-bot')
  const relaySelf = judge({ tipAuthor: forgedRelay, comments: [comment('HugoXK-bot', approval(HEAD))] })
  assert.equal(relaySelf.ok, false)
  assert.equal(relaySelf.code, APPROVAL_REFUSALS.PR_AUTHOR)
  // The matcher alone cannot tell who wrote an unlinked commit, so the CLI must
  // refuse before it judges the comments; a reviewer could otherwise author the
  // tip under a name GitHub did not link and approve it.
  assert.equal(refusesUnattributedTip('T3', forged), true)
  assert.equal(refusesUnattributedTip('T3', 'Fledge Platform Dev-1'), false)
  assert.equal(refusesUnattributedTip('T2', forged), false)
  assert.equal(refusesUnattributedTip('T3', undefined), true)
  const cli = readFileSync(join(import.meta.dirname, '..', 'scripts', 'approval-line.mjs'), 'utf8')
  assert.ok(
    cli.includes('refusesUnattributedTip(tier, tipAuthor)'),
    'an unattributed T3 tip must refuse, not reach the matcher',
  )
  assert.ok(cli.includes('has no admitted author'), 'the refusal must name the missing attribution')

  const linked = resolveTipAuthor({ author: { login: 'HugoXK-bot' } }, policy)
  const self = judge({ tipAuthor: linked, comments: [comment('HugoXK-bot', approval(HEAD))] })
  assert.equal(self.ok, false)
  assert.equal(self.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

// #1590: `Date.parse` rolls an impossible day into the next month, so
// `2026-02-31T00:00:00Z` used to read as a real instant and buy an approval the
// timestamp it never names. `realInstant` must decide the calendar it prints.
test('#1590 an impossible calendar date is not a real instant', () => {
  for (const at of ['2026-02-31T00:00:00Z', '2026-04-31T00:00:00Z', '2025-02-29T00:00:00Z', '2026-12-05T24:00:00Z']) {
    const result = judge({ comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', at))] })
    assert.equal(result.ok, false, `${at} must not approve`)
    assert.equal(result.code, APPROVAL_REFUSALS.BAD_TIMESTAMP, `${at} must refuse as bad-timestamp`)
  }
})

test('#1590 a real leap day still approves', () => {
  const at = '2024-02-29T12:34:56Z'
  const result = judge({
    tipCommittedAt: '2024-02-29T12:00:00Z',
    comments: [comment('HugoXK-bot', approval(HEAD, 'HugoXK-bot', at), at)],
  })
  assert.equal(result.ok, true, 'the calendar fix must not refuse a stamp that exists')
})
