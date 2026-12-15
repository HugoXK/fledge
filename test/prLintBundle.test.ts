import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'
import { bodyHashes } from '../scripts/lib/issue-body-hash.mjs'
import { parseBundle, parseClosingRefs } from '../scripts/lib/pr-bundle.mjs'

const execFileAsync = promisify(execFile)
const lintScript = fileURLToPath(new URL('../scripts/pr-lint.mjs', import.meta.url))
const SHA = '0123456789abcdef0123456789abcdef01234567'
const POLICY = {
  requiredPass: 'HugoXK-bot',
  selfReview: ['HugoXK-bot'],
  writers: ['HugoXK', 'HugoXK-bot'],
  authors: ['HugoXK', 'HugoXK-bot'],
}

function signed(fixes: string, extra = ''): string {
  return `Written-by: HugoXK\n\n${fixes}\n${extra}\nRan:\n- \`npm run check\` — pass\n\nNot run: nothing\n`
}

interface Verdict {
  kind: 'PASS' | 'CHANGES'
  login?: string
  /** Overrides the hash the verdict names, so a stale one can be written. */
  hash?: string
}

interface Card {
  body: string
  labels: string[]
  /** Newest last; empty means the card has no verdict at all. */
  verdicts: Verdict[]
}

function passed(body: string, labels: string[] = ['area:ci']): Card {
  return { body, labels, verdicts: [{ kind: 'PASS' }] }
}

interface Fixture {
  body: string
  cards: Map<number, Card>
  openPrs: Array<{ number: number; body: string }>
  requests: string[]
}

async function withFakeGitHub(current: Fixture, run: (env: Record<string, string>) => Promise<void>): Promise<void> {
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    current.requests.push(`${path}${url.search}`)
    if (path === '/repos/o/r/pulls/7') {
      json(response, 200, { number: 7, head: { sha: SHA, ref: 'dev/x' }, user: { login: 'HugoXK' }, labels: [], body: current.body, additions: 1, deletions: 1, changed_files: 0, commits: 0 })
      return
    }
    if (path === '/repos/o/r/pulls/7/files' || path === '/repos/o/r/pulls/7/reviews' || path === '/repos/o/r/pulls/7/commits') {
      json(response, 200, [])
      return
    }
    if (path === '/repos/o/r/pulls' && url.searchParams.get('state') === 'open') {
      json(response, 200, current.openPrs)
      return
    }
    const comments = /^\/repos\/o\/r\/issues\/(\d+)\/comments$/.exec(path)
    if (comments !== null) {
      const number = Number(comments[1])
      const found = current.cards.get(number)
      const hashes = bodyHashes(found?.body ?? '')
      json(
        response,
        200,
        (found?.verdicts ?? []).map((verdict) => ({
          user: { login: verdict.login ?? 'HugoXK-bot' },
          body: `Issue-review: ${verdict.kind} at issue #${String(number)} body ${verdict.hash ?? hashes.raw.slice(0, 12)}`,
        })),
      )
      return
    }
    const issue = /^\/repos\/o\/r\/issues\/(\d+)$/.exec(path)
    if (issue !== null) {
      const found = current.cards.get(Number(issue[1]))
      if (found === undefined) {
        json(response, 404, { message: 'no such card' })
        return
      }
      json(response, 200, { number: Number(issue[1]), body: found.body, labels: found.labels.map((name) => ({ name })) })
      return
    }
    if (path === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(JSON.stringify(POLICY), 'utf8').toString('base64') })
      return
    }
    if (path === '/graphql') {
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } })
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-bundle-'))
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, base: { ref: 'main' } } }))
  try {
    await run({ GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: server.url, GITHUB_EVENT_PATH: eventPath })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

/** Run the lint against the fixture and return its exit code and error lines. */
async function lintWith(fixture: Fixture, build: (fixture: Fixture) => Fixture = (value) => value): Promise<{ code: number; output: string }> {
  let result = { code: 0, output: '' }
  await withFakeGitHub(fixture, async (env) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [lintScript, '--pr', '7'], { env: { ...process.env, ...env } })
      result = { code: 0, output: stdout + stderr }
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string }
      result = { code: failed.code ?? 1, output: String(failed.stdout ?? '') + String(failed.stderr ?? '') }
    }
    void build
  })
  return result
}

function fixture(body: string, cards: Map<number, Card>, openPrs: Fixture['openPrs'] = []): Fixture {
  return { body, cards, openPrs, requests: [] }
}

// --- A1: the hole, recorded then refused -----------------------------------
//
// Before this change `Fixes #1, #2` passed: `CLOSING_REF.exec` took the first
// match and `:142` only asked that some reference existed, so a body closing two
// cards was judged as closing one and the second card was named nowhere.
test('two closing refs with no "Bundle:" line fail and name both cards', async () => {
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2'), new Map()))
  assert.equal(code, 1)
  assert.match(output, /2-card bundle needs a "Bundle:" line: #1, #2/)
})

// --- A2: a bundle whose cards are not all approved --------------------------
test('a bundle fails when one card has no PASS, naming that card', async () => {
  const cards = new Map<number, Card>([
    [1, passed('card one')],
    [2, { body: 'card two', labels: ['area:ci'], verdicts: [] }],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, new RegExp(`#2 in the bundle: issue-gate: no-pass #2 ${bodyHashes('card two').raw}\\b`))
})

// --- A3: five cards, one area, five live PASSes -----------------------------
test('a five-card bundle with five live PASSes in one area passes', async () => {
  const cards = new Map<number, Card>()
  for (const number of [1, 2, 3, 4, 5]) cards.set(number, passed(`card ${String(number)}`))
  const body = signed('Fixes #1, #2, #3, #4, #5', 'Bundle: #1, #2, #3, #4, #5')
  const { code, output } = await lintWith(fixture(body, cards))
  assert.equal(code, 0, output)
})

// --- A4: a stale PASS inside a bundle --------------------------------------
test('a bundle fails when one card pass names another body, naming that card', async () => {
  const cards = new Map<number, Card>([
    [1, passed('card one')],
    [2, { body: 'card two, after an edit', labels: ['area:ci'], verdicts: [{ kind: 'PASS', hash: bodyHashes('card two').raw.slice(0, 12) }] }],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, /#2 in the bundle: issue-gate: stale-pass #2/)
})

// --- A5: two areas in one bundle --------------------------------------------
test('a bundle mixing two areas fails and names both', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one', ['area:ci'])],
    [2, passed('two', ['area:ui'])],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, /one area; this one mixes area:ci and area:ui/)
})

// --- A7: the sets disagree --------------------------------------------------
test('a bundle whose "Bundle:" set and "Fixes" set differ names both sides', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
    [3, passed('three')],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #3', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, /only in "Bundle:": #2/)
  assert.match(output, /only in "Fixes": #3/)
})

// --- A8: a card already in another open bundle ------------------------------
test('a card bundled by another open PR is refused, naming that PR', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const body = signed('Fixes #1, #2', 'Bundle: #1, #2')
  const { code, output } = await lintWith(fixture(body, cards, [{ number: 9, body: 'Bundle: #2, #3\nFixes #2, #3' }]))
  assert.equal(code, 1)
  assert.match(output, /#9 already bundles #2/)
})

// --- A9: the inventory is exactly one request, and only for a bundle --------
test('a bundle costs exactly one open-pull-request read; a 1:1 body costs none', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const bundle = fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards)
  const bundled = await lintWith(bundle)
  assert.equal(bundled.code, 0, bundled.output)
  assert.equal(bundle.requests.filter((path) => path.startsWith('/repos/o/r/pulls?state=open')).length, 1)

  const single = fixture(signed('Fixes #1'), new Map([[1, passed('one')]]))
  const alone = await lintWith(single)
  assert.equal(alone.code, 0, alone.output)
  assert.equal(single.requests.filter((path) => path.startsWith('/repos/o/r/pulls?state=open')).length, 0)
})

test('a first page of 100 open PRs is a truncated inventory and fails closed', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const openPrs = Array.from({ length: 100 }, (_, index) => ({ number: 100 + index, body: 'Fixes #1' }))
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards, openPrs))
  assert.equal(code, 1)
  assert.match(output, /bundle-inventory-truncated: 100 open pull requests/)
})

// --- A6: the grammar table, without the network -----------------------------
test('every malformed "Bundle:" line is refused with its own token', () => {
  const cases: Array<[string, RegExp]> = [
    ['Bundle:', /names no card/],
    ['Bundle: #1 #2', /separates cards with commas/],
    ['Bundle: #1,,#2', /empty entry/],
    ['Bundle: #1,', /empty entry/],
    ['Bundle: #1, #1', /names #1 more than once/],
    ['Bundle: #1', /one-card bundle is a 1:1 PR/],
    ['Bundle: #1,#2,#3,#4,#5,#6,#7', /at most 6 cards/],
    ['Bundle: #01', /must look like #123/],
  ]
  for (const [body, expected] of cases) {
    const parsed = parseBundle(body)
    assert.equal(parsed.present, true, body)
    assert.ok(parsed.errors.length > 0, body)
    assert.match(parsed.errors.join(' '), expected, body)
  }
  assert.deepEqual(parseBundle('Bundle:#1,#2').refs, [1, 2])
  assert.deepEqual(parseBundle('Bundle: #1, #2').errors, [])
})

test('two "Bundle:" lines are refused as one unreadable set', () => {
  const parsed = parseBundle('Bundle: #1, #2\nBundle: #3, #4')
  assert.equal(parsed.present, true)
  assert.match(parsed.errors.join(' '), /exactly one "Bundle:" line/)
})

// --- B1/B2: prose and quoted grammar are not claims -------------------------
test('a sentence that opens with the word Fixes is prose, not a closing line', () => {
  const parsed = parseClosingRefs('Fixes the flaky test by relaxing the timeout.')
  assert.deepEqual(parsed.refs, [])
  assert.deepEqual(parsed.errors, [])
  assert.equal(parsed.present, false)
})

test('a Fixes line with a hash but no readable card is still refused', () => {
  const parsed = parseClosingRefs('Fixes #')
  assert.deepEqual(parsed.refs, [])
  assert.match(parsed.errors.join(' '), /names no card/)
})

test('a fenced block that quotes the grammar is not a bundle or a closing set', () => {
  const body = ['Example:', '', '```', 'Bundle: #1, #2', 'Fixes #1, #2', '```', ''].join('\n')
  assert.deepEqual(parseBundle(body), { present: false, refs: [], errors: [] })
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
})

test('an inline code span is not a bundle or a closing set', () => {
  const body = 'Write `Bundle: #1, #2` and `Fixes #1, #2` when the cards ship.'
  assert.deepEqual(parseBundle(body), { present: false, refs: [], errors: [] })
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
})

// --- #1850: the one emphasis pair around an anchor ---------------------------
//
// `**Fixes:** #1, #2` renders as bold text, so it is the same claim as the bare
// line. The anchor therefore reads one pair of `**`, `__`, `*` or `_` before the
// keyword, with the colon on either side of the closing marker (AC ⑨/⑩), and
// captures the keyword itself — never the markers — because a refusal quotes the
// word the author wrote (#1787, AC ⑪). The widening stops at the emphasis: a
// bolded sentence that opens with the keyword still names no card (AC ⑫), and
// `Bundles:` and `- **Fixes:**` stay non-anchors while `Fixed:` is a closing
// keyword whose line names no card (AC ⑬).

test('#1850: a bolded closing line is the same claim as a bare one', () => {
  const lines = ['**Fixes:** #1, #2', '**Fixes**: #1, #2', '*Fixes:* #1, #2', '_Fixes:_ #1, #2', '__Fixes:__ #1, #2']
  for (const line of lines) {
    assert.deepEqual(parseClosingRefs(line), { refs: [1, 2], errors: [], present: true }, line)
  }
})

test('#1850: a bolded bundle header is the same header as a bare one', () => {
  const lines = ['**Bundle:** #1, #2', '**Bundle**: #1, #2', '*Bundle:* #1, #2', '_Bundle:_ #1, #2', '__Bundle:__ #1, #2']
  for (const line of lines) {
    assert.deepEqual(parseBundle(line), { present: true, refs: [1, 2], errors: [] }, line)
  }
})

test('#1850: a refusal quotes the keyword, not the emphasis markers', () => {
  assert.match(parseClosingRefs('**Fixes #**').errors.join(' '), /a "Fixes" line names no card/)
  assert.match(parseBundle('**bundle:** #1').errors.join(' '), /drop the "bundle:" line/)
})

test('#1850: a bolded sentence that opens with the keyword is prose, not a claim', () => {
  for (const line of ['**Fixes: the pacing is off**', '**Fixes the flaky test**', '__Fixed by hand: the pacing is off__']) {
    const parsed = parseClosingRefs(line)
    assert.deepEqual(parsed.refs, [], line)
    assert.equal(parsed.present, false, line)
    assert.deepEqual(parsed.errors, [], `${line} — a claim with no card is refused, so no error means it stayed prose`)
  }
  assert.deepEqual(parseBundle('**Bundle: the pacing is off**').refs, [])
})

test('#1850: three near-misses stay non-anchors or non-claims', () => {
  for (const line of ['Bundles: #1, #2', 'Fixed: the pacing is off', '- **Fixes:** #1']) {
    assert.deepEqual(parseClosingRefs(line).refs, [], line)
  }
  // `Fixed:` is one of #1794's nine closing forms, so it is an anchor; the line
  // above names no card and that is why it is prose, not because the word is not
  // a keyword.
  assert.deepEqual(parseClosingRefs('Fixed: #1').refs, [1])
  assert.deepEqual(parseBundle('Bundles: #1, #2'), { present: false, refs: [], errors: [] })
})

test('#1850: a bolded "Bundle:" and "Fixes:" pair enters the per-card checks instead of being refused', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const body = signed('**Fixes:** #1, #2', '**Bundle:** #1, #2')
  const { code, output } = await lintWith(fixture(body, cards))
  assert.equal(code, 0, output)
})

test('#1849: an HTML comment is not a bundle or a closing set either', () => {
  const body = 'Written-by: x\n\n<!--\nFixes #1, #2\nBundle: #1, #2\n-->\n'
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
  assert.deepEqual(parseBundle(body), { present: false, refs: [], errors: [] })
  assert.deepEqual(parseClosingRefs('<!-- Fixes #1, #2 -->'), { refs: [], errors: [], present: false })
})

// --- #1850 follow-up: the colon stays part of the bundle grammar -------------
//
// `readAnchor` dropped the distinction: the non-emphasis branch made the colon
// optional for both keywords, so `Bundle the docs update with this change.`
// became a refused header, `Bundle #1` became a header a 1:1 body never declared,
// and `Bundle #1, #2` let a two-card body skip the header it owes. The colon is
// required for the bundle anchor and optional for the closing anchor, in both
// emphasis branches; `bundle:` keeps the #1787 case rule.

test('#1850: a prose line that opens with the word Bundle is not a header', () => {
  assert.deepEqual(parseBundle('Bundle the docs update with this change.'), { present: false, refs: [], errors: [] })
  assert.deepEqual(parseBundle('**Bundle** the docs update with this change.'), { present: false, refs: [], errors: [] })
})

test('#1850: a two-card body that writes "Bundle #1, #2" still owes the header', async () => {
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle #1, #2'), new Map()))
  assert.equal(code, 1)
  assert.match(output, /2-card bundle needs a "Bundle:" line: #1, #2/)
  assert.doesNotMatch(output, /separates cards with commas/)
})

test('#1850: a one-card body that writes "Bundle #1" is a plain 1:1 PR', async () => {
  const cards = new Map<number, Card>([[1, passed('one')]])
  const { code, output } = await lintWith(fixture(signed('Fixes #1', 'Bundle #1'), cards))
  assert.equal(code, 0, output)
})

test('#1850: a lowercase "bundle:" header is still read (#1787)', () => {
  assert.deepEqual(parseBundle('bundle: #1, #2'), { present: true, refs: [1, 2], errors: [] })
  assert.deepEqual(parseBundle('**bundle:** #1, #2'), { present: true, refs: [1, 2], errors: [] })
})

// --- #1768: `Closes` and `Resolves` close a card exactly like `Fixes` -------
// GitHub closes on all three keywords, so `pr-lint` used to accept a body that
// closed a card the gate never counted: `Fixes #1\nCloses #2` read as `refs:[1]`
// and merged with #2 closed and unpoliced.

test('#1768: a Closes line closes a card, exactly like Fixes', () => {
  assert.deepEqual(parseClosingRefs('Closes #12'), { refs: [12], errors: [], present: true })
  assert.deepEqual(parseClosingRefs('Resolves #12'), { refs: [12], errors: [], present: true })
})

test('#1768: Fixes and Closes lines contribute in body order', () => {
  const parsed = parseClosingRefs('Fixes #1\nCloses #2')
  assert.deepEqual(parsed.refs, [1, 2])
  assert.deepEqual(parsed.errors, [])
  assert.equal(parsed.present, true)
})

test('#1768: every closing keyword is case-insensitive', () => {
  for (const body of ['fixes #7', 'FIXES #7', 'closes #7', 'Closes #7', 'resolves #7', 'RESOLVES #7']) {
    assert.deepEqual(parseClosingRefs(body).refs, [7], body)
  }
})

test('#1768: Refs and Part of stay non-closing', () => {
  for (const body of ['Refs #7', 'Part of #7', 'refs #7']) {
    const parsed = parseClosingRefs(body)
    assert.deepEqual(parsed.refs, [], body)
    assert.equal(parsed.present, false, body)
  }
})

test('#1768: a card named twice across two keywords is still refused', () => {
  const parsed = parseClosingRefs('Closes #1\nFixes #1')
  assert.deepEqual(parsed.refs, [1])
  assert.match(parsed.errors.join(' '), /more than once/)
})

test('#1768: a refusal names the keyword the body used', () => {
  assert.match(parseClosingRefs('Closes #01').errors.join(' '), /a "Closes" ref cannot carry a leading zero/)
  assert.match(parseClosingRefs('Resolves #').errors.join(' '), /a "Resolves" line names no card/)
})

// --- #1787: the header follows the same case rule as the closing keyword ----
//
// GitHub closes on `fixes`/`FIXES` (#1768), but the `Bundle:` header was matched
// case-sensitively: a body that wrote `bundle: #1, #2` was read as having no
// header, so `pr-lint` refused it with "needs a Bundle: line" while the line was
// right there — and the per-card PASS/area/uniqueness checks never ran.
test('#1787: a lowercase bundle header is the same claim as the uppercase one', () => {
  assert.deepEqual(parseBundle('bundle: #1, #2'), { present: true, refs: [1, 2], errors: [] })
  assert.deepEqual(parseBundle('BUNDLE: #1, #2'), { present: true, refs: [1, 2], errors: [] })
  assert.deepEqual(parseBundle('bUnDlE: #1, #2'), { present: true, refs: [1, 2], errors: [] })
})

test('#1787: exactly one header still counts headers in any spelling', () => {
  const parsed = parseBundle('Bundle: #1, #2\nbundle: #3, #4')
  assert.equal(parsed.present, true)
  assert.match(parsed.errors.join(' '), /exactly one "Bundle:" line is allowed/)
})

test('#1787: a refusal quotes the spelling the body used', () => {
  assert.match(parseBundle('bundle:').errors.join(' '), /"bundle:" names no card/)
  assert.match(parseBundle('BUNDLE: #01').errors.join(' '), /a "BUNDLE:" entry must look like #123/)
})

test('#1787: a lowercase header enters the per-card judgement instead of being skipped', async () => {
  const cards = new Map<number, Card>([
    [1, passed('card one')],
    [2, { body: 'card two', labels: ['area:ci'], verdicts: [] }],
  ])
  const body = signed('Fixes #1, #2', 'bundle: #1, #2')
  const { code, output } = await lintWith(fixture(body, cards))
  assert.equal(code, 1)
  assert.match(output, new RegExp(`#2 in the bundle: issue-gate: no-pass #2 ${bodyHashes('card two').raw}\\b`))
  assert.doesNotMatch(output, /needs a "Bundle:" line/)
})

// --- #1786: every card in a bundle must carry an area: label ----------------
//
// The one-area rule collected the `area:` labels it found into a Set and asked
// whether the Set had more than one member. A card with no `area:` label
// contributed nothing, so "one area:ci card plus one card with no area" and
// "two cards with no area" both read as one area and passed.
test('#1786: a bundle card with no area: label is refused and named', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one', ['area:ci'])],
    [2, { body: 'card two', labels: ['bug'], verdicts: [{ kind: 'PASS' }] }],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, /#2 in the bundle carries no "area:" label/)
})

test('#1786: a bundle whose cards both have no area: label is refused', async () => {
  const cards = new Map<number, Card>([
    [1, { body: 'one', labels: ['bug'], verdicts: [{ kind: 'PASS' }] }],
    [2, { body: 'two', labels: ['bug'], verdicts: [{ kind: 'PASS' }] }],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, /#1 in the bundle carries no "area:" label/)
  assert.match(output, /#2 in the bundle carries no "area:" label/)
})

test('#1786: two area: labels are still refused, and two equal ones still pass', async () => {
  const mixed = new Map<number, Card>([
    [1, passed('one', ['area:ci'])],
    [2, passed('two', ['area:jobs'])],
  ])
  const refused = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), mixed))
  assert.equal(refused.code, 1)
  assert.match(refused.output, /this one mixes area:ci and area:jobs/)

  const same = new Map<number, Card>([
    [1, passed('one', ['area:ci'])],
    [2, passed('two', ['area:ci', 'priority:normal'])],
  ])
  const allowed = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), same))
  assert.equal(allowed.code, 0, allowed.output)
})

// --- #1788: an unreadable bundle on another open PR still declares its cards -
//
// The uniqueness inventory read only `otherBundle.refs`. `parseBundle` answers
// with `refs: []` on every malformed shape, so a PR that wrote `Bundle:` but
// could not be read looked like a PR that declared nothing — and a second PR
// could bundle the same card. The first PR's own red does not stand in the way:
// it is repairable by editing the body, and by then two open PRs claim the card.
const UNREADABLE_OTHERS: Array<[string, RegExp]> = [
  ['Bundle: #2, #3\nBundle: #4, #5\nFixes #2, #3', /exactly one "Bundle:" line is allowed/],
  ['Bundle:\nFixes #2', /names no card/],
  ['Bundle: #2 #3\nFixes #2', /separates cards with commas/],
  ['Bundle: #0\nFixes #2', /must look like #123/],
]

for (const [body, firstError] of UNREADABLE_OTHERS) {
  test(`#1788: another open PR with an unreadable bundle refuses a same-card bundle — ${body.split('\n')[0]}`, async () => {
    const cards = new Map<number, Card>([
      [1, passed('one')],
      [2, passed('two')],
    ])
    const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards, [{ number: 9, body }]))
    assert.equal(code, 1)
    assert.match(output, /#9 already declares a bundle that cannot be read/)
    assert.match(output, firstError)
  })
}

test('#1788: another open PR with no Bundle: line is still not part of the inventory', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards, [{ number: 9, body: 'Fixes #77' }]))
  assert.equal(code, 0, output)
})

test('#1788: a readable bundle that shares a card is still refused as before', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one')],
    [2, passed('two')],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1, #2', 'Bundle: #1, #2'), cards, [{ number: 9, body: 'Bundle: #2, #3\nFixes #2, #3' }]))
  assert.equal(code, 1)
  assert.match(output, /#9 already bundles #2/)
})

// --- #1794: GitHub closes on all nine inflections, so the gate reads all nine -
//
// `CLOSING_LINE` read only `fixes|closes|resolves`. A body that wrote `Fixes #1`
// and `Fix #2` closed two cards at merge time while the gate counted one, so the
// second close had no PASS check, no area check and no bundle header.
test('#1794: every closing inflection GitHub honours is a closing line', () => {
  const words = ['fix', 'fixes', 'fixed', 'close', 'closes', 'closed', 'resolve', 'resolves', 'resolved']
  for (const word of words) {
    for (const spelling of [word, word.toUpperCase(), `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`]) {
      assert.deepEqual(parseClosingRefs(`${spelling} #7`), { refs: [7], errors: [], present: true }, spelling)
    }
  }
})

test('#1794: mixed inflections close in body order as one set', () => {
  const parsed = parseClosingRefs('Fixes #1\nFix #2\nClosed #3\nResolved #4')
  assert.deepEqual(parsed.refs, [1, 2, 3, 4])
  assert.deepEqual(parsed.errors, [])
})

test('#1794: two cards closed through two inflections still need a Bundle: line', async () => {
  const { code, output } = await lintWith(fixture(signed('Fixes #1\nFix #2'), new Map()))
  assert.equal(code, 1)
  assert.match(output, /2-card bundle needs a "Bundle:" line: #1, #2/)
})

test('#1794: both cards of a two-inflection body enter the per-card checks', async () => {
  const cards = new Map<number, Card>([
    [1, passed('one', ['area:ci'])],
    [2, { body: 'two', labels: ['area:ci'], verdicts: [] }],
  ])
  const { code, output } = await lintWith(fixture(signed('Fixes #1\nFix #2', 'Bundle: #1, #2'), cards))
  assert.equal(code, 1)
  assert.match(output, new RegExp(`#2 in the bundle: issue-gate: no-pass #2 ${bodyHashes('two').raw}\\b`))
})

test('#1794: an inflected line with no readable card is still refused', () => {
  assert.match(parseClosingRefs('Fixed #').errors.join(' '), /a "Fixed" line names no card/)
  assert.match(parseClosingRefs('Closed #01').errors.join(' '), /a "Closed" ref cannot carry a leading zero/)
})

// --- #1793: one CommonMark fence reader decides every reference ------------
//
// `pr-lint` read one body three ways: `pr-body.mjs` scanned CommonMark for
// `Ran:`, `pr-bundle.mjs` used a single regex, and the tracking, no-issue and
// size rules read the raw body. A quoted `Fixes #N` counted as a claim in one
// reader and as code in another.
test('#1793: a closing ref inside an unterminated fence is not a claim', () => {
  const body = 'Written-by: x\n\n```\nFixes #111\n'
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
})

test('#1793: a Bundle: header inside an unterminated fence is not a header', () => {
  const body = '```\nBundle: #1, #2\nFixes #1, #2\n'
  assert.deepEqual(parseBundle(body), { present: false, refs: [], errors: [] })
})

test('#1793: a fence inside a block quote or a list item is still code', () => {
  for (const body of ['> ```\n> Fixes #5\n> ```\n', '- ```\n  Fixes #5\n  ```\n']) {
    assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false }, body)
  }
})

test('#1793: a closing ref on a list continuation line is prose, not code', () => {
  assert.deepEqual(parseClosingRefs('- the cards:\n    Fixes #5\n'), { refs: [5], errors: [], present: true })
})

test('#1793: a four-space line that continues a paragraph is prose, not an indented code block', () => {
  assert.deepEqual(parseClosingRefs('this closes:\n    Fixes #5\n'), { refs: [5], errors: [], present: true })
})

test('#1793: a real indented code block at the start of the body is still code', () => {
  assert.deepEqual(parseClosingRefs('\n    Fixes #5\n'), { refs: [], errors: [], present: false })
})

// --- #1813: an indented run after a heading, or past a list's content column --
test('#1813: a Fixes line four spaces under an ATX heading is code and closes nothing', () => {
  const body = 'Written-by: Dev\n\n## Quoted output\n    Fixes #1807\n'
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
})

test('#1813: a Fixes line four past a list item content column is code and closes nothing', () => {
  const body = 'Written-by: Dev\n\n- quoted example:\n\n      Fixes #1807\n'
  assert.deepEqual(parseClosingRefs(body), { refs: [], errors: [], present: false })
})

test('#1813: the two controls keep their answer', () => {
  const blankThenFour = 'Written-by: Dev\n\n    Fixes #1807\n'
  assert.deepEqual(parseClosingRefs(blankThenFour), { refs: [], errors: [], present: false })
  const paragraphContinuation = 'Written-by: Dev\n\nA sentence that continues\n    Fixes #1807\n'
  assert.deepEqual(parseClosingRefs(paragraphContinuation).refs, [1807])
  const listContinuation = 'Written-by: Dev\n\n- item:\n\n    Fixes #1807\n'
  assert.deepEqual(parseClosingRefs(listContinuation).refs, [1807])
})
