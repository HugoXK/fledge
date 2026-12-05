import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { matchApprovalLine, evaluateApprovalFromClient, APPROVAL_REFUSALS } from '../scripts/lib/approval-line.mjs'

// #1503: the shared guard greps the PR body and every comment concatenated, so a
// comment that merely mentions the phrase and a different comment that carries
// the head sha satisfy it (#1500). These cases pin the repo-side net: one line,
// one comment author, one real instant.

const HEAD = '1fbbec31c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7'
const WHOLE = '2026-12-02T23:20:19Z'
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
    prAuthor: 'Fledge Platform Dev-1',
    ...overrides,
  })
}

test('AC1: a tip with no approval line refuses with no-line', () => {
  const result = judge({ body: 'Fixes #1500\n\nusual body, nothing about approval.' })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NO_LINE)
  assert.match(result.reason, /no line/i)
})

test('AC2: a quoted template is a placeholder, never an approval', () => {
  const quoted = 'Owner approval <head sha> — by <relay> <ISO-8601 UTC timestamp> <reason>'
  const result = judge({ body: `the template reads:\n${quoted}` })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PLACEHOLDER_LINE)
  assert.match(result.reason, /placeholder|template/i)
})

test('AC2: a literal "hex" or "UTC" word in the line is a placeholder too', () => {
  const line = `Owner approval ${'0'.repeat(40)} — by HugoXK-bot 2026-12-02T23:20:19Z reason said hex, UTC`
  const result = judge({ comments: [comment('HugoXK-bot', line)] })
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
  // A body line is signed by the opener, so this one is written by the pull
  // request HugoXK opened (B1): the retrospective variant is otherwise unchanged.
  const result = judge({ prAuthor: 'HugoXK', body: line })
  assert.equal(result.ok, true)
  assert.equal(result.author, 'HugoXK')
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

test('AC6: the PR author cannot approve its own tip', () => {
  // A PR opened with the owner token is authored by HugoXK, who is also a relay
  // identity: membership of the relay list must not let the author approve itself.
  const line = approval(HEAD, 'HugoXK')
  const result = judge({ prAuthor: 'HugoXK', comments: [comment('HugoXK', line)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

test('AC6: an identity outside the base policy relay list cannot approve', () => {
  const line = approval(HEAD, 'somebody-else')
  const result = judge({ comments: [comment('somebody-else', line)] })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NOT_RELAY)
})

test('B3: a comment that names an identity other than its own author refuses as impersonated', () => {
  // The declarer is not the comment's account: any account able to comment could
  // name the owner and satisfy a T3 tip it did not open, which is the rule
  // docs/autonomous-dev.md promises and `entry.author` now enforces.
  const result = judge({
    prAuthor: 'dependabot[bot]',
    comments: [comment('outsider', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.IMPERSONATED)
})

test('B3: the same line authored by the identity it names still passes', () => {
  const result = judge({
    prAuthor: 'dependabot[bot]',
    comments: [comment('HugoXK', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, true)
  assert.equal(result.author, 'HugoXK')
})

test('B1: a Dev-authored body line naming the relay is refused as impersonated', () => {
  // #1555: the body route skipped both identity checks, so a Dev could type the
  // grammar into the PR body and satisfy a T3 tip with no relay identity writing
  // anything. A body's only account is its opener, so this line is the Dev
  // declaring the owner, not the owner approving.
  const result = judge({ prAuthor: 'Fledge Platform Dev-1', body: approval(HEAD, 'HugoXK') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.IMPERSONATED)
  assert.match(result.reason, /did not write/i)
})

test('B1: a Dev-authored body line naming the Dev is refused as not-relay', () => {
  // The declared identity is a login (`\S+`), so the opener's own login here is
  // `fledge-dev-1`: still outside the relay list, so it refuses as not-relay.
  const result = judge({
    prAuthor: 'fledge-dev-1',
    body: approval(HEAD, 'fledge-dev-1'),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.NOT_RELAY)
  assert.match(result.reason, /relay/i)
})

test('B1: a body line on a pull request the relay identity itself opened still approves', () => {
  // The body route survives only where it is a real signature: the opener is in
  // the relay list and the line names that same opener.
  const result = judge({ prAuthor: 'HugoXK', body: approval(HEAD, 'HugoXK') })
  assert.equal(result.ok, true)
  assert.equal(result.where, 'body')
  assert.equal(result.author, 'HugoXK')
})

test('B1: a body line cannot name a relay other than the opener', () => {
  const result = judge({ prAuthor: 'HugoXK', body: approval(HEAD, 'HugoXK-bot') })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.IMPERSONATED)
})

test('B3: the opener declaring itself is pr-author, the stronger statement', () => {
  const result = judge({
    prAuthor: 'HugoXK',
    comments: [comment('outsider', approval(HEAD, 'HugoXK'))],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.PR_AUTHOR)
})

test('B3: a comment whose author does not resolve fails closed as impersonated', () => {
  const result = judge({
    prAuthor: 'dependabot[bot]',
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
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, prAuthor: 'x',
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
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, prAuthor: 'x',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.TRUNCATED_COMMENTS)
})

test('AC7: an unreadable body refuses rather than passing', async () => {
  const client = {
    readPull: async () => ({ body: null, headSha: HEAD }),
    listComments: async () => ({ items: [], truncated: false }),
  }
  const result = await evaluateApprovalFromClient({
    client, owner: 'HugoXK', repo: 'fledge', number: 1503, headSha: HEAD, tier: 'T3', relay: RELAY, prAuthor: 'x',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, APPROVAL_REFUSALS.UNREADABLE_BODY)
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

test('the body and the comments are read as lines, not as one document', () => {
  // A valid line in the relay-opened PR body passes even when a later comment
  // quotes a template.
  const result = judge({
    prAuthor: 'HugoXK',
    body: approval(HEAD, 'HugoXK'),
    comments: [comment('HugoXK-bot', 'Owner approval <sha> — by <who> <time> <why>')],
  })
  assert.equal(result.ok, true)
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
