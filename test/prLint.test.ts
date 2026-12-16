import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const lintScript = fileURLToPath(new URL('../scripts/pr-lint.mjs', import.meta.url))
const gateScript = fileURLToPath(new URL('../scripts/review-gate.mjs', import.meta.url))

const SHA = '0123456789abcdef0123456789abcdef01234567'

const POLICY = {
  requiredPass: 'HugoXK-bot',
  selfReview: ['HugoXK-bot'],
  writers: ['HugoXK', 'HugoXK-bot'],
  authors: ['HugoXK', 'HugoXK-bot', 'Fledge Platform Dev-1', 'Fledge Platform Dev-2'],
}

// A base branch that predates the split: `authors` does not exist yet.
const POLICY_BEFORE_SPLIT = {
  requiredPass: 'HugoXK-bot',
  selfReview: ['HugoXK-bot'],
  writers: ['HugoXK', 'HugoXK-bot'],
}

const BOT_SIGNED = `Written-by: Fledge Platform Dev-1
Bot: Fledge Platform Dev-1

Fixes #96

Ran:
- \`npm run check\` — pass

Not run: Docker image, real SMTP
`

const OWNER_SIGNED_WITH_BOT = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

Ran:
- \`npm run check\` — pass

Not run: Docker image, real SMTP
`

const HEADING_RAN = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

## Ran:
- \`npm run check\` — pass

Not run: Docker image, real SMTP
`

const HEADING_NOT_RUN = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

Ran:
- \`npm run check\` — pass

## Not run:
Docker image, real SMTP
`

// A generated dependency-bump body, trimmed to the shape that matters: it starts
// with `Bumps ` and carries none of the four body rules, because dependabot
// writes it upstream and nobody here may rewrite it.
const DEPENDABOT_LOGIN = 'dependabot[bot]'

const DEPENDABOT_BODY = `Bumps the all group with 4 updates: [@fastify/rate-limit](https://github.com/fastify/fastify-rate-limit), [nodemailer](https://github.com/nodemailer/nodemailer).

Updates \`@fastify/rate-limit\` from 10.3.0 to 11.2.2

---
updated-dependencies:
- dependency-name: "@fastify/rate-limit"
  dependency-type: direct:production
`

// Same author, first line that is not the generator's: the exemption is the
// pair, so this one keeps every rule.
const DEPENDABOT_UPDATE_BODY = `Update \`@fastify/rate-limit\` from 10.3.0 to 11.2.2

---
updated-dependencies:
- dependency-name: "@fastify/rate-limit"
`

async function bodyRules() {
  return import('../scripts/lib/pr-body.mjs')
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

async function runScript(script: string, args: string[], env: Record<string, string>): Promise<RunResult> {
  try {
    const result = await execFileAsync(process.execPath, [script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

// #1575 F1: the advisory warning must reach the checks page, and the checks page
// reads `GITHUB_STEP_SUMMARY` — not the job log. The runner hands the script a
// path it may append to, so a fixture that hands it a path is the whole test.
async function withStepSummary(run: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-pr-lint-summary-'))
  try {
    await run(join(dir, 'summary.md'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

interface FakeState {
  body: string
  // The pull request's author login. Defaults to the owner, so every fixture
  // that is not a dependency bump is written by a human and unexempt.
  author: string
  files: string[]
  // The labels the pull-request API reports. `pr-lint` reads `risk:T*` off this
  // list, so a fixture that cannot express a label cannot test the label rule.
  labels: Array<{ name: string }>
  policy: unknown
  comments: Array<Record<string, unknown>>
  reviews: Array<Record<string, unknown>>
  // What the pull request API reports for size. The rule reads these and not
  // `git diff --stat`, so a rebase cannot change the number behind its back.
  size: { changed_files?: number; additions: number; deletions: number }
}

function state(overrides: Partial<FakeState> = {}): FakeState {
  return {
    body: BOT_SIGNED,
    author: 'HugoXK',
    files: [],
    labels: [],
    policy: POLICY,
    comments: [],
    reviews: [],
    // `changed_files` defaults to the file list's own length, like the API: a
    // fixture whose two counts disagree is the truncated shape #862 refuses.
    size: { additions: 1, deletions: 1 },
    ...overrides,
  }
}

async function withFakeGitHub(current: FakeState, run: (env: Record<string, string>) => Promise<void>): Promise<void> {
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (path === '/repos/o/r/pulls/7') {
      json(response, 200, { number: 7, head: { sha: SHA }, user: { login: current.author }, labels: current.labels, body: current.body, ...current.size, changed_files: current.size.changed_files ?? current.files.length, commits: 0 })
      return
    }
    if (path === '/repos/o/r/pulls/7/files') {
      json(response, 200, current.files.map((filename) => ({ filename, status: 'modified' })))
      return
    }
    if (path === '/repos/o/r/pulls/7/reviews') {
      json(response, 200, current.reviews)
      return
    }
    if (path === '/repos/o/r/pulls/7/commits') {
      // #144: the gate reads the tip's commits before it accepts a PASS; every tip
      // in this suite is Dev-authored, so the reviewer-identity list is empty.
      json(response, 200, [])
      return
    }
    if (path === '/repos/o/r/issues/7/comments') {
      json(response, 200, current.comments)
      return
    }
    if (path === '/repos/o/r/contents/.github/agent/review-policy.json') {
      const text = JSON.stringify(current.policy)
      json(response, 200, { encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') })
      return
    }
    // #308: the gate reads the tip's review threads before it judges the verdict,
    // because the branch refuses a merge over an unresolved thread.
    if (path === '/graphql') {
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } })
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-pr-lint-'))
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, base: { ref: 'main' } }, issue: { number: 7 } }))
  try {
    await run({ GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: server.url, GITHUB_EVENT_PATH: eventPath })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

// --- the body rules, without the GitHub API --------------------------------

test('a body that names the bot that wrote it passes once the name is in the attribution list', async () => {
  const { checkBody } = await bodyRules()
  assert.deepEqual(checkBody(BOT_SIGNED, POLICY), [])
})

test('the owner line plus a Bot: line stays valid', async () => {
  const { checkBody } = await bodyRules()
  assert.deepEqual(checkBody(OWNER_SIGNED_WITH_BOT, POLICY), [])
})

test('a name in neither list fails, and the error names the authors list it checked', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(`Written-by: A Stranger\n\nFixes #96\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n`, POLICY)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /Written-by "A Stranger" is not in the authors list/)
})

test('a base branch without authors falls back to writers, and the error names that list', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(BOT_SIGNED, POLICY_BEFORE_SPLIT)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /Written-by "Fledge Platform Dev-1" is not in the writers list/)
})

test('plain Ran: and Not run: lines are accepted', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  assert.equal(hasRanSection(OWNER_SIGNED_WITH_BOT), true)
  assert.equal(hasNotRunSection(OWNER_SIGNED_WITH_BOT), true)
  assert.deepEqual(checkBody(OWNER_SIGNED_WITH_BOT, POLICY), [])
})

test('an empty authors list rejects every name instead of falling back to writers', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(OWNER_SIGNED_WITH_BOT, { ...POLICY, authors: [] })
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /is not in the authors list/)
})

// --- the template carries the machine-read lines (#1706) --------------------
// Every Dev opens their first pull request by copying this file, so the copy is
// what pr-lint judges: the blanks must fill into a body that passes, and the
// template must not ship a line that switches a check off for everyone after it.

const templatePath = fileURLToPath(new URL('../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url))

function filledTemplate(): string {
  return readFileSync(templatePath, 'utf8')
    .replace(/^Written-by:.*$/m, 'Written-by: Fledge Platform Dev-1')
    .replace(/^Author:.*$/m, 'Author: Fledge Platform Dev-1')
    .replace(/^Fixes #N$/m, 'Fixes #1706')
    .replace('`<command>`', '`npm run check`')
    .replace('<what was not run, and why>', 'Docker image, real SMTP')
}

test('a copy of the template with its blanks filled carries every machine-read line', async () => {
  const { checkBody } = await bodyRules()
  const { parseClosingRefs } = await import('../scripts/lib/pr-bundle.mjs')
  const body = filledTemplate()
  assert.deepEqual(checkBody(body, POLICY, 'HugoXK'), [])
  const closing = parseClosingRefs(body)
  assert.deepEqual(closing.errors, [])
  assert.deepEqual(closing.refs, [1706])
  assert.equal(closing.present, true)
})

test('the template keeps its blanks until a Dev fills them', () => {
  const raw = readFileSync(templatePath, 'utf8')
  assert.match(raw.split('\n').find((line) => line.trim() !== '') ?? '', /^Written-by: <.+>$/)
  assert.match(raw, /^Fixes #N$/m)
  assert.match(raw, /^Ran:$/m)
  assert.match(raw, /^Not run: .+$/m)
})

test('the template ships no line that turns the doc-ownership check off', () => {
  const raw = readFileSync(templatePath, 'utf8')
  assert.equal(/(^|\n)\s*Docs-not-needed\s*:/i.test(raw), false)
})

test('the template stays short enough to read as scaffolding', () => {
  const lines = readFileSync(templatePath, 'utf8').split('\n')
  assert.ok(lines.length <= 40, `the template is ${String(lines.length)} lines`)
})

// --- the dependency-bump exemption (#982) ----------------------------------
// The pair decides: the author login and the generated first line. Neither half
// alone may relax a rule, and nothing outside the four body rules moves.

test('a dependabot bump body is exempt from the four body rules', async () => {
  const { checkBody } = await bodyRules()
  assert.deepEqual(checkBody(DEPENDABOT_BODY, POLICY, DEPENDABOT_LOGIN), [])
})

test('the same bump body posted by a human account keeps all four rules', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(DEPENDABOT_BODY, POLICY, 'HugoXK')
  // Three here: the `Fixes #N` rule lives in pr-lint, which the workflow tests cover.
  assert.equal(errors.length, 3)
  assert.match(errors[0]!, /must start with "Written-by: <name>"/)
})

test('a dependabot body that does not start with Bumps keeps all four rules', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(DEPENDABOT_UPDATE_BODY, POLICY, DEPENDABOT_LOGIN)
  assert.equal(errors.length, 3)
  assert.match(errors[0]!, /must start with "Written-by: <name>"/)
})

test('a bump body that does carry Written-by: is still checked against the authors list', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(`Bumps x from 1.0.0 to 2.0.0\n\nWritten-by: A Stranger\n`, POLICY, DEPENDABOT_LOGIN)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /Written-by "A Stranger" is not in the authors list/)
})

test('a body checked with no author at all behaves exactly as before', async () => {
  const { checkBody } = await bodyRules()
  assert.equal(checkBody(DEPENDABOT_BODY, POLICY).length, 3)
})

test('the exemption is the exact author login, not a name that contains it', async () => {
  const { isDependabotBump } = await bodyRules()
  for (const author of ['dependabot', 'dependabot[bot] ', 'app/dependabot[bot]', 'Dependabot[bot]', '']) {
    assert.equal(isDependabotBump(DEPENDABOT_BODY, author), false, `${JSON.stringify(author)} must not be exempt`)
  }
  assert.equal(isDependabotBump(DEPENDABOT_BODY, DEPENDABOT_LOGIN), true)
})

test('a ## Ran: heading is reported as a heading, not as a missing section', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(HEADING_RAN, POLICY)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /has a "## Ran:" heading/)
  assert.doesNotMatch(errors[0]!, /needs a "Ran:" section/)
})

test('a ## Not run: heading is reported as a heading', async () => {
  const { checkBody } = await bodyRules()
  const errors = checkBody(HEADING_NOT_RUN, POLICY)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /has a "## Not run:" heading/)
  assert.doesNotMatch(errors[0]!, /needs a "Not run:" section/)
})

// --- evidence lines inside a code fence (#1294) -----------------------------
// A fenced block quotes a shape; it is never a record of what was executed, so
// the `Ran:` and `Not run:` rules read only the lines outside a fence.

const FENCED_RAN = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

Nothing was run for this change.

\`\`\`
Ran: nothing
\`\`\`

Not run: Docker image, real SMTP
`

const FENCED_NOT_RUN = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

Ran:
- \`npm run check\` — pass

\`\`\`
Not run: Docker image
\`\`\`
`

test('a Ran: line that exists only inside a code fence is reported as missing', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  assert.equal(hasRanSection(FENCED_RAN), false)
  assert.deepEqual(checkBody(FENCED_RAN, POLICY), ['the PR body needs a "Ran:" section'])
})

test('a Not run: line that exists only inside a code fence is reported as missing', async () => {
  const { checkBody, hasNotRunSection } = await bodyRules()
  assert.equal(hasNotRunSection(FENCED_NOT_RUN), false)
  assert.deepEqual(checkBody(FENCED_NOT_RUN, POLICY), ['the PR body needs a "Not run:" section'])
})

test('a real Ran: line outside every fence still satisfies the rule', async () => {
  const { checkBody } = await bodyRules()
  assert.deepEqual(checkBody(OWNER_SIGNED_WITH_BOT, POLICY), [])
})

test('a ### Ran: heading is still rejected as a heading, not accepted as the section', async () => {
  const { checkBody } = await bodyRules()
  const body = OWNER_SIGNED_WITH_BOT.replace('Ran:\n', '### Ran:\n')
  const errors = checkBody(body, POLICY)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /has a "### Ran:" heading/)
})

test('a line after a closing fence is real text again', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const body = `Written-by: HugoXK

Fixes #96

\`\`\`
Ran: nothing
\`\`\`

Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.equal(hasRanSection(body), true)
  assert.deepEqual(checkBody(body, POLICY), [])
})

test('a ~~~ fence hides an evidence line exactly like a backtick fence', async () => {
  const { hasRanSection } = await bodyRules()
  assert.equal(hasRanSection(`Written-by: HugoXK\n\n~~~\nRan: nothing\n~~~\n\nNot run: Docker\n`), false)
})

test('an unterminated fence at the end of the body is treated as a fence', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  const body = `Written-by: HugoXK

Fixes #96

Nothing was run for this change.

\`\`\`
Ran: nothing
Not run: nothing
`
  assert.equal(hasRanSection(body), false)
  assert.equal(hasNotRunSection(body), false)
  assert.deepEqual(checkBody(body, POLICY), [
    'the PR body needs a "Ran:" section',
    'the PR body needs a "Not run:" section',
  ])
})

// --- a fence opened on a list or block-quote marker (#1303) ------------------
// GitHub renders a fenced block whose opening fence sits on a list-marker line
// as code, so its content is never evidence. The scanner anchored at column 0,
// so the opener was invisible, its content stayed body text, and the two-space
// close then became a fresh opener that swallowed the real lines after it.

const LIST_MARKER_FENCED_RAN = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #96

Nothing was run for this change.

- \`\`\`
  Ran: nothing
  \`\`\`

Not run: Docker image, real SMTP
`

test('a Ran: line inside a fence a list marker opens is reported as missing', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  assert.equal(hasRanSection(LIST_MARKER_FENCED_RAN), false, 'a `- ```` ` opener starts a fence')
  assert.deepEqual(checkBody(LIST_MARKER_FENCED_RAN, POLICY), ['the PR body needs a "Ran:" section'])
})

test('a Ran: line inside a fence a numbered-list marker opens is reported as missing', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const numbered = LIST_MARKER_FENCED_RAN.replace('- ```', '1. ```')
  assert.notEqual(numbered, LIST_MARKER_FENCED_RAN)
  assert.equal(hasRanSection(numbered), false, 'a `1. ```` ` opener starts a fence')
  assert.deepEqual(checkBody(numbered, POLICY), ['the PR body needs a "Ran:" section'])
})

test('a Ran: line inside a fence a block-quote marker opens is reported as missing', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const quoted = LIST_MARKER_FENCED_RAN.replace('- ```', '> ```')
  assert.notEqual(quoted, LIST_MARKER_FENCED_RAN)
  assert.equal(hasRanSection(quoted), false, 'a `> ```` ` opener starts a fence')
  assert.deepEqual(checkBody(quoted, POLICY), ['the PR body needs a "Ran:" section'])
})

test('a container fence that closes before a real Ran: line does not hide it', async () => {
  const { checkBody } = await bodyRules()
  const body = `Written-by: HugoXK

Fixes #96

- \`\`\`
  Ran: nothing
  \`\`\`

Ran: npm test

Not run: Docker image
`
  assert.deepEqual(checkBody(body, POLICY), [])
})

test('a plain fence is not closed by a content line that looks like a container fence', async () => {
  // The reverse direction of #1303's fix: stripping the container prefix from
  // the close line unconditionally let a plain fence close early on a content
  // line such as `- ````, so quoted text after it counted as evidence again.
  // A prefix is a close only when the fence itself was opened inside one.
  const { checkBody, hasRanSection } = await bodyRules()
  const body = `Written-by: HugoXK

Fixes #96

\`\`\`
- \`\`\`
Ran: false-evidence
\`\`\`

Not run: Docker image
`
  assert.equal(hasRanSection(body), false, 'the `- ```` ` line is content, not a close')
  assert.deepEqual(checkBody(body, POLICY), ['the PR body needs a "Ran:" section'])
})

// #1907: a nested list marker inside a container fence is content, not a close.
// The old boolean `container` stripped any prefix from the close line, so the
// nested `  - ```` ` closed the outer `- ```` ` fence and leaked its `Ran:`.
test('#1907: a nested list fence inside a container fence does not close it', async () => {
  const { unfenced, hasRanSection, checkBody } = await bodyRules()
  assert.doesNotMatch(unfenced('- ```\n  - ```\n  Ran: npm test'), /Ran:/)
  const body = `Written-by: HugoXK

Fixes #96

- \`\`\`
  - \`\`\`
  Ran: npm test
  \`\`\`

Not run: Docker image
`
  assert.equal(hasRanSection(body), false, 'the nested list fence line is content')
  assert.deepEqual(checkBody(body, POLICY), ['the PR body needs a "Ran:" section'])
})

test('#1907: a same-level list marker closes a container fence and the next Ran: line is evidence', async () => {
  const { unfenced, checkBody } = await bodyRules()
  const body = `Written-by: HugoXK

Fixes #96

- \`\`\`
  Ran: nothing
- \`\`\`

Ran: npm test

Not run: Docker image
`
  assert.match(unfenced(body), /Ran: npm test/)
  assert.deepEqual(checkBody(body, POLICY), [])
})

// --- #1849: an HTML comment is invisible to the reader, so it is not prose ---
//
// `proseOnly` dropped fenced blocks, indented code and inline code, but not
// `<!-- … -->`. A comment is invisible in the rendered body, so a `Ran:`,
// `Not run:`, `Fixes` or `Docs-not-needed:` written inside one satisfied a rule
// while the reader saw nothing. The scan is one pass in document order (AC ⑤–⑧):
// a comment and a code span each open where they appear, and the first opener
// owns the text until its own closer, so a code span that quotes `<!--` cannot
// open a comment over the visible body. An unclosed comment runs to the end of
// the body, the fail-closed shape CommonMark gives it.

test('#1849: a Ran: line that exists only inside an HTML comment is reported as missing', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const body = `Written-by: HugoXK

<!--
Ran:
- \`npm run check\` — pass
-->

Not run: Docker image
`
  assert.equal(hasRanSection(body), false, 'a comment is invisible: it cannot carry evidence')
  assert.deepEqual(checkBody(body, POLICY), ['the PR body needs a "Ran:" section'])
})

test('#1849: a Not run: line that exists only inside an HTML comment is reported as missing', async () => {
  const { checkBody, hasNotRunSection } = await bodyRules()
  const body = `Written-by: HugoXK

Ran:
- \`npm run check\` — pass

<!--
Not run: Docker image
-->
`
  assert.equal(hasNotRunSection(body), false, 'the fifth reader is the same rule')
  assert.deepEqual(checkBody(body, POLICY), ['the PR body needs a "Not run:" section'])
  assert.equal(hasNotRunSection('Ran: x\n\n<!-- Not run: Docker image -->\n'), false, 'the one-line shape is hidden too')
})

test('#1849: a code span that quotes <!-- does not open a comment over the visible body', async () => {
  const { checkBody, hasRanSection, proseOnly } = await bodyRules()
  const body = `Written-by: HugoXK

Open a comment with \`<!--\` and close it with \`-->\`.

Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.equal(hasRanSection(body), true, 'the code span owns the marker, not the other way round')
  assert.match(proseOnly(body), /Open a comment with .*and close it with/, 'the visible words around the code span survive')
  assert.deepEqual(checkBody(body, POLICY), [])
})

test('#1849: an unclosed comment inside a fence does not eat the fence close or the text after it', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const body = `Written-by: HugoXK

\`\`\`
<!-- a template whose comment never closes
Ran: quoted
\`\`\`

Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.equal(hasRanSection(body), true, 'the fence is dropped whole; the real Ran: after it survives')
  assert.deepEqual(checkBody(body, POLICY), [])
})

test('#1849: a closed comment inside a fence is dropped with the fence and the body after it survives', async () => {
  const { checkBody, hasRanSection, proseOnly } = await bodyRules()
  const body = `Written-by: HugoXK

\`\`\`html
<!-- a template's comment, closed inside the fence -->
Ran: quoted
\`\`\`

Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.equal(hasRanSection(body), true, 'the fence is dropped whole; the real Ran: after it is the one that counts')
  assert.match(proseOnly(body), /^Not run: Docker image$/m, 'the fence close is not eaten: the body after it survives')
  assert.deepEqual(checkBody(body, POLICY), [])

  // The hazard the ordering creates: a fence quotes an opener, the body closes it
  // in prose. Stripping comments first eats the fence close and that prose.
  const hazard = `Written-by: HugoXK

\`\`\`html
<!-- a template's comment opens inside the fence
\`\`\`

The prose below keeps the fence close visible; it says close with -->.

Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.match(proseOnly(hazard), /The prose below keeps the fence close visible/, 'stripping comments must not eat the fence close and the visible prose after it')
  assert.equal(hasRanSection(hazard), true, 'the fence is still code, so the quoted opener never opens a comment')
})

test('#1849: an unterminated HTML comment hides everything after it', async () => {
  const { checkBody, hasRanSection } = await bodyRules()
  const body = `Written-by: HugoXK

<!-- the template's comment was never closed
Ran:
- \`npm run check\` — pass

Not run: Docker image
`
  assert.equal(hasRanSection(body), false, 'CommonMark runs an unclosed comment to the end of the body')
  assert.deepEqual(checkBody(body, POLICY), ['the PR body needs a "Ran:" section', 'the PR body needs a "Not run:" section'])
})

test('#1849: a Docs-not-needed: and a Changelog-not-needed: inside an HTML comment satisfy neither rule', async () => {
  const files = ['src/auth/session.ts']
  const body = [
    'Written-by: HugoXK',
    '',
    'Fixes #96',
    '',
    '<!--',
    'Changelog-not-needed: the module is unchanged',
    'Docs-not-needed: the reader learns nothing',
    '-->',
    '',
    'Ran:',
    '- `npm run check` — pass',
    '',
    'Not run: Docker image',
    '',
  ].join('\n')
  await withFakeGitHub(state({ body, files }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a comment is invisible to the reader, so it declares nothing')
    assert.match(result.stderr, /a src\/ change needs a changelog\.d fragment or "Changelog-not-needed:"/)
    assert.match(result.stderr, /the changed module owns docs\/security\.md; update it or add "Docs-not-needed:"/)
  })
})

test('the shipped policy keeps attribution and verdict authorship apart', async () => {
  const { checkBody } = await bodyRules()
  const policy = JSON.parse(readFileSync(new URL('../.github/agent/review-policy.json', import.meta.url), 'utf8')) as {
    writers: string[]
    authors: string[]
  }
  assert.deepEqual(policy.writers, ['HugoXK', 'HugoXK-bot'])
  assert.ok(policy.authors.includes('Fledge Platform Dev-1'))
  assert.ok(!policy.writers.includes('Fledge Platform Dev-1'))
  assert.deepEqual(checkBody(BOT_SIGNED, policy), [])
})

// --- the same rules, through the workflow entry points ----------------------

test('pr-lint accepts a PR body that names the bot that wrote it', async () => {
  await withFakeGitHub(state(), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok/)
  })
})

// #1575: the tier is computed from the diff and the `risk:` label is an
// advisory mirror the controller writes, so a stale mirror must not hold a pull
// request red — its author cannot fix it. It warns, and the gate stays green.
// The fixture has to return the label, or this rule is untested while the
// script still carries it.
test('a risk label that disagrees with the diff warns and still passes', async () => {
  const body = `${BOT_SIGNED}\nChangelog-not-needed: fixture\n`
  const files = ['src/db.ts', 'docs/architecture.md']
  await withFakeGitHub(state({ body, files, labels: [{ name: 'risk:T0' }] }), async (env) => {
    await withStepSummary(async (summary) => {
      const result = await runScript(lintScript, ['--pr', '7'], { ...env, GITHUB_STEP_SUMMARY: summary })
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /pr-lint: ok \(#7, T3/)
      assert.match(result.stdout, /risk:T0 does not match the computed tier risk:T3/)
      const written = readFileSync(summary, 'utf8')
      // #1578 Security (CodeQL alert 217): the label name is untrusted input and
      // must not reach the summary file write. The summary carries a constant
      // line; which label disagrees stays in the job log. `doesNotMatch` is the
      // guard that keeps the interpolation from coming back.
      assert.match(written, /pr-lint: warning — a `risk:` label does not match the computed tier; the label is advisory and the diff decides the tier/)
      assert.doesNotMatch(written, /risk:T0/, 'a label name must not be written into the step summary')
      assert.doesNotMatch(written, /pr-lint: FAIL/, 'the advisory mirror must not read as a failure on the checks page')
    })
  })
})

test('a matching risk label and an absent one print no warning', async () => {
  const body = `${BOT_SIGNED}\nChangelog-not-needed: fixture\n`
  const files = ['src/db.ts', 'docs/architecture.md']
  for (const labels of [[{ name: 'risk:T3' }], []]) {
    await withFakeGitHub(state({ body, files, labels }), async (env) => {
      await withStepSummary(async (summary) => {
        const result = await runScript(lintScript, ['--pr', '7'], { ...env, GITHUB_STEP_SUMMARY: summary })
        assert.equal(result.code, 0, result.stderr)
        assert.match(result.stdout, /pr-lint: ok \(#7, T3/)
        assert.doesNotMatch(result.stdout, /does not match the computed tier/)
        assert.doesNotMatch(result.stderr, /does not match the computed tier/)
        assert.ok(!existsSync(summary), 'nothing to report: the script must not write a summary line')
      })
    })
  }
})

test('a real lint error still fails beside a mismatched label', async () => {
  const body = 'Written-by: HugoXK\n\nChangelog-not-needed: fixture\n'
  const files = ['src/db.ts', 'docs/architecture.md']
  await withFakeGitHub(state({ body, files, labels: [{ name: 'risk:T0' }] }), async (env) => {
    await withStepSummary(async (summary) => {
      const result = await runScript(lintScript, ['--pr', '7'], { ...env, GITHUB_STEP_SUMMARY: summary })
      assert.equal(result.code, 1)
      assert.match(result.stderr, /pr-lint: FAIL/)
      assert.match(result.stderr, /needs "Fixes #N"/)
      assert.match(result.stderr, /needs a "Ran:" section/)
      assert.match(result.stdout, /risk:T0 does not match the computed tier risk:T3/)
      const written = readFileSync(summary, 'utf8')
      assert.match(written, /pr-lint: FAIL \(#7\) — \d+ error\(s\)/)
      assert.match(written, /pr-lint: warning — a `risk:` label does not match the computed tier/, 'the warning belongs beside the FAIL line, not only in the log')
      assert.doesNotMatch(written, /risk:T0/, 'a label name must not be written into the step summary, beside a FAIL line too')
    })
  })
})

test('pr-lint names the Ran: heading instead of claiming the section is missing', async () => {
  await withFakeGitHub(state({ body: HEADING_RAN }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /has a "## Ran:" heading/)
    assert.doesNotMatch(result.stderr, /needs a "Ran:" section/)
  })
})

test('the gate still refuses a verdict written by a bot name in the attribution list', async () => {
  // The verdict is a review object, so the identity comes from `user.login` and
  // the only thing left to refuse is the `Written-by:` name. As a comment it
  // would hit the closed comment-shaped path instead, which is not this rule.
  const verdict = `Verdict: PASS at ${SHA}\nWritten-by: Fledge Platform Dev-1\nPosted-by: HugoXK-bot\n\nBot: Fledge Platform Dev-1\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
  const reviews = [{ body: verdict, state: 'APPROVED', submitted_at: '2026-11-09T00:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'MEMBER' }]
  await withFakeGitHub(state({ files: ['src/app.ts'], reviews }), async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /writer "Fledge Platform Dev-1" is not in the review policy/)
  })
})

test('the same tip passes when the verdict is written by a writer', async () => {
  const verdict = `Verdict: PASS at ${SHA}\nWritten-by: HugoXK-bot\nPosted-by: HugoXK-bot\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
  const reviews = [{ body: verdict, state: 'APPROVED', submitted_at: '2026-11-09T00:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'MEMBER' }]
  await withFakeGitHub(state({ files: ['src/app.ts'], reviews }), async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /review-gate: PASS/)
  })
})

// --- the size rule: `>` 20 files or `>` 800 changed lines ------------------

const LARGE_BODY = `Written-by: HugoXK
Bot: Fledge Platform Dev-1

Fixes #79

Large-PR: one rule for the whole gate, reviewed as a unit.

Ran:
- \`npm run check\` — pass

Not run: Docker image
`

test('a PR over 20 files fails the lint until the body carries a Large-PR: line', async () => {
  const files = Array.from({ length: 21 }, (_, index) => `scripts/file-${String(index)}.mjs`)
  await withFakeGitHub(state({ files, size: { changed_files: 21, additions: 10, deletions: 5 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, '21 files with no Large-PR: line must fail')
    assert.match(result.stderr, /Large-PR:/)
    assert.match(result.stderr, /21 files/)
  })
})

test('exactly 20 files and exactly 800 changed lines still pass without the line', async () => {
  const files = Array.from({ length: 20 }, (_, index) => `scripts/file-${String(index)}.mjs`)
  await withFakeGitHub(state({ files, size: { changed_files: 20, additions: 500, deletions: 300 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, `the rule is > 20 and > 800, not >=: ${result.stderr}`)
  })
})

test('deletions count: a small file count with 801 changed lines fails', async () => {
  const files = ['scripts/one.mjs', 'scripts/two.mjs']
  await withFakeGitHub(state({ files, size: { changed_files: 2, additions: 1, deletions: 800 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a deletion-only PR over 800 lines must fail without the line')
    assert.match(result.stderr, /801 changed lines|Large-PR:/)
  })
})

test('a Large-PR: line makes a 21-file PR pass, and it does not cap the size', async () => {
  const files = Array.from({ length: 21 }, (_, index) => `scripts/file-${String(index)}.mjs`)
  await withFakeGitHub(state({ body: LARGE_BODY, files, size: { changed_files: 21, additions: 900, deletions: 100 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok/)
  })
})

// --- the two declarations read the fence view, like Large-PR: (#1805) ------

// The body the issue reproduced with: both declarations, either quoted in a
// fence or stated in prose, and a `src/auth/` change that owns
// `docs/security.md` and owes a changelog fragment.
function declarationsBody(where: 'fence' | 'prose'): string {
  const declarations = ['Docs-not-needed: the doc already says this', 'Changelog-not-needed: internal only']
  return [
    'Written-by: Fledge Platform Dev-1',
    'Bot: Fledge Platform Dev-1',
    '',
    'Fixes #1803',
    '',
    'The refusal in #1794 quoted a body built like this:',
    '',
    ...(where === 'fence' ? ['```', ...declarations, '```'] : declarations),
    '',
    'Ran:',
    '- `npm run check` — pass',
    '',
    'Not run: Docker image',
    '',
  ].join('\n')
}

test('a fenced Changelog-not-needed: and Docs-not-needed: satisfy neither rule', async () => {
  const files = ['src/auth/session.ts']
  await withFakeGitHub(state({ body: declarationsBody('fence'), files }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a fenced line is a quotation, not a declaration')
    assert.match(result.stderr, /a src\/ change needs a changelog\.d fragment or "Changelog-not-needed:"/)
    assert.match(result.stderr, /the changed module owns docs\/security\.md; update it or add "Docs-not-needed:"/)
  })
})

test('the same two declarations in prose satisfy both rules', async () => {
  const files = ['src/auth/session.ts']
  await withFakeGitHub(state({ body: declarationsBody('prose'), files }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok/)
  })
})

// --- the issue tie: closing, tracking, and neither (#602) ------------------

const bodyWith = (tie: string): string =>
  `Written-by: Fledge Platform Dev-1\nBot: Fledge Platform Dev-1\n\n${tie}\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`

const PR_PATHS = ['scripts/pr-lint.mjs', 'test/prLint.test.ts']

test('a body that only tracks its epic passes and the success line says it closes nothing', async () => {
  await withFakeGitHub(state({ body: bodyWith('Part of #544'), files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok \(#7, T3, 2 files; tracks #544, closes nothing\)/)
  })
})

test('Refs #N is the other accepted non-closing shape, and it names its own issue', async () => {
  await withFakeGitHub(state({ body: bodyWith('Refs #540'), files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /tracks #540, closes nothing/)
  })
})

test('Fixes #N still passes and must not be reported as tracking only', async () => {
  await withFakeGitHub(state({ body: bodyWith('Fixes #544'), files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok \(#7, T3, 2 files\)/)
    assert.doesNotMatch(result.stdout, /tracks #|closes nothing/)
  })
})

test('No-issue: is still accepted for a pull request with no issue at all', async () => {
  await withFakeGitHub(state({ body: bodyWith('No-issue: mechanical cleanup with no issue behind it'), files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok \(#7, T3, 2 files\)/)
  })
})

test('a body with no reference at all still fails, and the message names the new shapes', async () => {
  await withFakeGitHub(state({ body: bodyWith('Written for the release card'), files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /"Fixes #N"/)
    assert.match(result.stderr, /"Part of #N"/)
    assert.match(result.stderr, /"Refs #N"/)
  })
})

test('the non-closing anchor does not match inside another word', async () => {
  for (const tie of ['Partner #544', 'Part of #544x', 'Refs #540x']) {
    await withFakeGitHub(state({ body: bodyWith(tie), files: PR_PATHS }), async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 1, `${tie} must not pass as a reference`)
      assert.match(result.stderr, /the PR body needs/)
    })
  }
})

// --- the dependency-bump exemption through the workflow entry point --------

test('pr-lint passes a dependabot bump and does not ask it for the four body rules', async () => {
  await withFakeGitHub(
    state({ author: DEPENDABOT_LOGIN, body: DEPENDABOT_BODY, files: ['package.json', 'package-lock.json'] }),
    async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /pr-lint: ok/)
    },
  )
})

test('the same bump body from a human account still fails pr-lint, naming Written-by first', async () => {
  await withFakeGitHub(state({ body: DEPENDABOT_BODY, files: ['package.json'] }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a human account must not inherit the machine exemption')
    assert.match(result.stderr, /must start with "Written-by: <name>"/)
  })
})

test('a dependabot bump still owes its changelog fragment and its Large-PR: line', async () => {
  const files = Array.from({ length: 21 }, (_, index) => `src/dependency-${String(index)}.ts`)
  await withFakeGitHub(
    state({ author: DEPENDABOT_LOGIN, body: DEPENDABOT_BODY, files, size: { changed_files: 21, additions: 900, deletions: 10 } }),
    async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 1)
      assert.match(result.stderr, /changelog\.d fragment/)
      assert.match(result.stderr, /Large-PR:/)
    },
  )
})

test('a dependabot bump is still labelled against the tier its paths compute', async () => {
  await withFakeGitHub(
    state({ author: DEPENDABOT_LOGIN, body: DEPENDABOT_BODY, files: ['scripts/pr-lint.mjs'] }),
    async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /pr-lint: ok \(#7, T3, 1 files?\)/)
    },
  )
})

// --- #1793: every reference rule reads the body through the same fence view --

test('#1793: a tie that lives only inside an unclosed fence does not satisfy the reference rule', async () => {
  const body = `Written-by: HugoXK\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n\n\`\`\`\nFixes #111\n`
  await withFakeGitHub(state({ body, files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a fenced quote must not land a PR with no card')
    assert.match(result.stderr, /the PR body needs/)
    assert.doesNotMatch(result.stderr, /Bundle:/)
  })
})

test('#1793: a closed fence around the only tie is judged the same way', async () => {
  const body = `Written-by: HugoXK\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n\n\`\`\`\nFixes #111\n\`\`\`\n`
  await withFakeGitHub(state({ body, files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /the PR body needs/)
  })
})

test('#1793: a Refs line inside a fence does not count as a tracking reference', async () => {
  const body = `Written-by: HugoXK\n\n\`\`\`\nRefs #540\n\`\`\`\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n`
  await withFakeGitHub(state({ body, files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /the PR body needs/)
    assert.doesNotMatch(result.stdout, /tracks #540/)
  })
})

test('#1793: a Large-PR: line inside a fence does not satisfy the size rule', async () => {
  const files = Array.from({ length: 21 }, (_, index) => `scripts/file-${String(index)}.mjs`)
  const body = `Written-by: HugoXK\n\nFixes #79\n\n\`\`\`\nLarge-PR: quoted from another body\n\`\`\`\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n`
  await withFakeGitHub(state({ body, files, size: { changed_files: 21, additions: 10, deletions: 5 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Large-PR:/)
  })
})

test('#1793: a closing ref on a list continuation line is read as a close', async () => {
  const body = `Written-by: HugoXK\n\n- cards this closes:\n    Fixes #544\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n`
  await withFakeGitHub(state({ body, files: PR_PATHS }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pr-lint: ok \(#7, T3, 2 files\)/)
  })
})

// --- #1795: No-issue: and Investigates: need a reason after the colon -------
//
// The shape exists so a PR with no card says why. An empty reason reads like an
// audit trail that was filled in and was not, so it is refused rather than kept.
test('#1795: an empty or blank No-issue: or Investigates: reason is refused and quoted', async () => {
  const cases: Array<[string, RegExp]> = [
    ['No-issue:', /the "No-issue:" line needs a reason after the colon/],
    ['No-issue:   ', /the "No-issue:" line needs a reason after the colon/],
    ['no-issue:\t', /the "no-issue:" line needs a reason after the colon/],
    ['Investigates:', /the "Investigates:" line needs a reason after the colon/],
    ['INVESTIGATES:  ', /the "INVESTIGATES:" line needs a reason after the colon/],
  ]
  for (const [tie, message] of cases) {
    await withFakeGitHub(state({ body: bodyWith(tie), files: PR_PATHS }), async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 1, `${tie} must be refused`)
      assert.match(result.stderr, message)
      assert.match(result.stderr, /the PR body needs/, 'an empty reason must not satisfy the reference rule either')
    })
  }
})

test('#1795: one non-whitespace character after the colon is a reason', async () => {
  for (const tie of ['No-issue: x', 'Investigates: 理由', 'no-issue:\tcleanup']) {
    await withFakeGitHub(state({ body: bodyWith(tie), files: PR_PATHS }), async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 0, `${tie}: ${result.stderr}`)
      assert.match(result.stdout, /pr-lint: ok/)
    })
  }
})

// --- #1807: an indented block quotes a shape, exactly as a fence does --------
test('#1807: Ran: and Not run: that exist only in a four-space indented block are not evidence', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  const body = `Written-by: HugoXK

The template below is quoted, not executed:

    Ran: npm test
    Not run: docker

Nothing above was actually run.
`
  assert.equal(hasRanSection(body), false)
  assert.equal(hasNotRunSection(body), false)
  assert.deepEqual(checkBody(body, POLICY), [
    'the PR body needs a "Ran:" section',
    'the PR body needs a "Not run:" section',
  ])
})

test('#1807: a list continuation line four spaces in is prose, so it stays evidence', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  const body = `Written-by: HugoXK

- the run:

  - nested:
      Ran: npm test
      Not run: docker
`
  assert.equal(hasRanSection(body), true)
  assert.equal(hasNotRunSection(body), true)
  assert.deepEqual(checkBody(body, POLICY), [])
})

test('#1807: plain prose after a closing fence is still evidence', async () => {
  const { hasRanSection, hasNotRunSection } = await bodyRules()
  const body = `Written-by: HugoXK

\`\`\`
Ran: nothing
Not run: nothing
\`\`\`

Ran: npm test

Not run: docker
`
  assert.equal(hasRanSection(body), true)
  assert.equal(hasNotRunSection(body), true)
})

// --- #1806: the marker is the word, not a word that begins with the word ---
// `[^\n:]*` between the marker and the colon made any word starting with `Ran`
// or `Not run` a section, so `Random:` counted as evidence and `Not running:`
// counted as an unexecuted surface. Both lists below fail on the unbroken tip.
test('#1806: a section needs the marker word and a colon, not a look-alike word', async () => {
  const { hasRanSection, hasNotRunSection } = await bodyRules()

  const ranAccepted = ['Ran: npm test', 'Ran : npm test', 'Ran\t: npm test', '  Ran  : npm test', 'Ran：npm test', 'Ran (author, at tree b231bcb6):', 'Ran (author, at tree b231bcb6): npm test', 'Written-by: HugoXK\n\nRan: npm test\n']
  const ranRefused = ['Random: seed 7', 'Range: 1-5', 'Ran into: it', 'Ranx: y', 'Running: npm test', 'Written-by: HugoXK\n\nRandom: seed 7\n']
  for (const line of ranAccepted) {
    assert.equal(hasRanSection(line), true, `${JSON.stringify(line)} is a Ran: section`)
  }
  for (const line of ranRefused) {
    assert.equal(hasRanSection(line), false, `${JSON.stringify(line)} is not a Ran: section`)
  }

  const notRunAccepted = ['Not run: docker', 'not run : docker', 'Not Run: docker', 'Not run\t: docker', 'Not run：docker', 'Not run (needs PG):', 'Not run (needs PG): docker']
  const notRunRefused = ['Not running: the docker image', 'Not runner: x', 'Not runx: y', 'Notruns: x', 'Written-by: HugoXK\n\nNot running: the docker image\n']
  for (const line of notRunAccepted) {
    assert.equal(hasNotRunSection(line), true, `${JSON.stringify(line)} is a Not run: section`)
  }
  for (const line of notRunRefused) {
    assert.equal(hasNotRunSection(line), false, `${JSON.stringify(line)} is not a Not run: section`)
  }
})

test('#1806: a body whose only evidence is a look-alike gets both sections refused', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  const lookAlike = 'Written-by: HugoXK\n\nRandom: seed 7\nNot running: the docker image\n'
  assert.equal(hasRanSection(lookAlike), false)
  assert.equal(hasNotRunSection(lookAlike), false)
  assert.deepEqual(checkBody(lookAlike, POLICY), [
    'the PR body needs a "Ran:" section',
    'the PR body needs a "Not run:" section',
  ])

  const real = 'Written-by: HugoXK\n\nRan: npm test\nNot run: docker\n'
  assert.equal(hasRanSection(real), true)
  assert.equal(hasNotRunSection(real), true)
  assert.deepEqual(checkBody(real, POLICY), [])
})

// --- #1852: a marker with nothing under it is a header, not evidence ---
// `checkBody` asked only whether `Ran:` and `Not run:` existed, so a body could
// carry both words with nothing after either and still read as having run
// everything it named. The content requirement is decided here, on the prose
// view, while `hasRanSection`/`hasNotRunSection` keep meaning "the marker
// exists" (#1806 pins above, `Ran (author, at tree …):` included).
test('#1852: empty "Ran:" and "Not run:" sections are refused by name', async () => {
  const { checkBody } = await bodyRules()
  const body = 'Written-by: HugoXK\n\nFixes #1852\n\nRan:\n\nNot run:\n'
  assert.deepEqual(checkBody(body, POLICY), [
    'the "Ran:" section is empty; name the command you ran',
    'the "Not run:" section is empty; name what you did not run',
  ])
})

test('#1852: a section carries content on the marker line or under it', async () => {
  const { checkBody } = await bodyRules()
  const accepted = [
    'Written-by: HugoXK\n\nRan: npm test\nNot run: docker\n',
    'Written-by: HugoXK\n\nRan:\n- `npm run check` — pass\n\nNot run:\n- Docker image\n',
    'Written-by: HugoXK\n\nRan:\n\n  npm test\n\nNot run: docker\n',
  ]
  for (const body of accepted) assert.deepEqual(checkBody(body, POLICY), [], JSON.stringify(body))

  const whitespaceOnly = 'Written-by: HugoXK\n\nRan:\n   \n\t\n\nNot run: docker\n'
  assert.deepEqual(checkBody(whitespaceOnly, POLICY), ['the "Ran:" section is empty; name the command you ran'])
  const notRunWhitespace = 'Written-by: HugoXK\n\nRan: npm test\n\nNot run:\n  \n'
  assert.deepEqual(checkBody(notRunWhitespace, POLICY), ['the "Not run:" section is empty; name what you did not run'])
})

test('#1852: quoted evidence under the marker is still an empty section', async () => {
  const { checkBody } = await bodyRules()
  const fenced = 'Written-by: HugoXK\n\nRan:\n```\nnpm test\n```\n\nNot run: docker\n'
  assert.deepEqual(checkBody(fenced, POLICY), ['the "Ran:" section is empty; name the command you ran'])
  const indented = 'Written-by: HugoXK\n\nRan:\n\n    npm test\n\nNot run: docker\n'
  assert.deepEqual(checkBody(indented, POLICY), ['the "Ran:" section is empty; name the command you ran'])
})

test('#1852: the bare marker keeps hasRanSection true and is refused as empty, not missing', async () => {
  const { checkBody, hasRanSection, hasNotRunSection } = await bodyRules()
  assert.equal(hasRanSection('Ran (author, at tree b231bcb6):'), true)
  assert.equal(hasNotRunSection('Not run (needs PG):'), true)
  const body = 'Written-by: HugoXK\n\nRan (author, at tree b231bcb6):\n\nNot run (needs PG):\n'
  assert.deepEqual(checkBody(body, POLICY), [
    'the "Ran:" section is empty; name the command you ran',
    'the "Not run:" section is empty; name what you did not run',
  ])
})

// --- #1854: a declaration may carry the markdown wrapper a body writes ---
// The three declarations were matched at the left margin only, so a body that
// wrote `- Docs-not-needed:` or `**Docs-not-needed:**` — markdown's own way to
// put a label on a line — was refused for the line it carried. The prose view
// stays the only input (#1805), so a declaration inside a fence or an indented
// block is still a quotation.
function declarationBody(declarations: string[]): string {
  return [
    'Written-by: Fledge Platform Dev-1',
    'Bot: Fledge Platform Dev-1',
    '',
    'Fixes #96',
    '',
    ...declarations,
    '',
    'Ran:',
    '- `npm run check` — pass',
    '',
    'Not run: Docker image',
    '',
  ].join('\n')
}

test('#1854: a bulleted, quoted or emphasised declaration satisfies its rule', async () => {
  const files = ['src/auth/session.ts']
  const wrappers = [
    ['- Docs-not-needed: the doc already says this', '- Changelog-not-needed: internal only'],
    ['**Docs-not-needed:** the doc already says this', '**Changelog-not-needed:** internal only'],
    ['__Docs-not-needed:__ the doc already says this', '__Changelog-not-needed:__ internal only'],
    ['> Docs-not-needed: the doc already says this', '> Changelog-not-needed: internal only'],
  ]
  for (const declarations of wrappers) {
    await withFakeGitHub(state({ body: declarationBody(declarations), files }), async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 0, `${declarations[0]} — ${result.stderr}`)
    })
  }
})

test('#1854: a bulleted Large-PR: line satisfies the size rule', async () => {
  const body = declarationBody(['- Large-PR: 900 changed lines across 21 files'])
  const files = Array.from({ length: 21 }, (_, index) => `scripts/gate-${index}.mjs`)
  await withFakeGitHub(state({ body, files, size: { changed_files: 21, additions: 900, deletions: 100 } }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
  })
})

test('#1854: a declaration inside a fence or an indented block still counts for nothing', async () => {
  const files = ['src/auth/session.ts']
  const bodies = [
    declarationBody(['```', '- Docs-not-needed: quoted from another body', '- Changelog-not-needed: quoted too', '```']),
    declarationBody(['', '    - Docs-not-needed: an indented block quotes a shape', '    - Changelog-not-needed: quoted too', '']),
  ]
  for (const body of bodies) {
    await withFakeGitHub(state({ body, files }), async (env) => {
      const result = await runScript(lintScript, ['--pr', '7'], env)
      assert.equal(result.code, 1, 'a quoted declaration is not a declaration')
      assert.match(result.stderr, /needs a changelog\.d fragment or "Changelog-not-needed:"/)
      assert.match(result.stderr, /the changed module owns docs\/security\.md; update it or add "Docs-not-needed:"/)
    })
  }
})

test('#1854: a body with no declaration is still refused with the present messages', async () => {
  const files = ['src/auth/session.ts']
  await withFakeGitHub(state({ body: declarationBody(['Some prose, no declaration.']), files }), async (env) => {
    const result = await runScript(lintScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /a src\/ change needs a changelog\.d fragment or "Changelog-not-needed:"/)
    assert.match(result.stderr, /the changed module owns docs\/security\.md; update it or add "Docs-not-needed:"/)
  })
})
