import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const gateScript = fileURLToPath(new URL('../scripts/review-gate.mjs', import.meta.url))
const repairScript = fileURLToPath(new URL('../scripts/gate-repair.mjs', import.meta.url))
const workflowPath = fileURLToPath(new URL('../.github/workflows/review-gate.yml', import.meta.url))
const workflow = readFileSync(workflowPath, 'utf8')
// #1350: the comment path is its own workflow, so the required `review-gate`
// context is never published by an `issue_comment` run.
const commentWorkflow = readFileSync(fileURLToPath(new URL('../.github/workflows/review-gate-comment.yml', import.meta.url)), 'utf8')

const SHA = '0123456789abcdef0123456789abcdef01234567'
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98'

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

const PASS_BODY = `Verdict: PASS at ${SHA}\nWritten-by: HugoXK-bot\nPosted-by: HugoXK-bot\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
const REJECT_BODY = `Verdict: REQUEST_CHANGES at ${SHA}\nWritten-by: HugoXK-bot\nPosted-by: HugoXK-bot\n\nRan:\n- \`npm run check\` — fail\n\nNot run: Docker image\n`
// The block this repo posts now: the account and the Bot identity, no hand-asserted poster.
const TWO_LINE_PASS = `Verdict: PASS at ${SHA}\nWritten-by: HugoXK-bot\nAuthor: Fledge Platform Reviewer\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
// Every line a body can assert, claiming to be the reviewer. Only the login can decide.
const FORGED_PASS = `Verdict: PASS at ${SHA}\nWritten-by: HugoXK-bot\nAuthor: Fledge Platform Reviewer\nPosted-by: HugoXK-bot\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`

interface FakeState {
  files: Array<string | { filename: string; patch?: string }>
  title: string
  branch: string
  comments: Array<Record<string, unknown>>
  reviews: Array<Record<string, unknown>>
  commits: Array<Record<string, unknown>>
  checkRuns: Array<Record<string, unknown>>
  runs: Array<Record<string, unknown>>
  jobs: Record<string, Array<Record<string, unknown>>>
  sha: string
  posts: string[]
  failPaths: string[]
  author: string
  policy: string
  headRepo: string
  baseRepo: string
  packageVersion: string
  tags: string[]
  tagTimes: Record<string, string>
  headCommittedAt: string
  threads: Array<Record<string, unknown>>
  threadsFail: boolean
}

function initialState(): FakeState {
  return {
    files: ['src/app.ts'],
    title: 'feat: something',
    branch: 'dev2/something',
    comments: [],
    reviews: [],
    commits: [],
    checkRuns: [],
    runs: [],
    jobs: {},
    sha: SHA,
    posts: [],
    failPaths: [],
    author: 'HugoXK',
    policy: JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot' }),
    headRepo: 'o/r',
    baseRepo: 'o/r',
    packageVersion: '0.3.0',
    tags: [],
    tagTimes: {},
    headCommittedAt: '',
    threads: [],
    threadsFail: false,
  }
}

async function withFakeGitHub(state: FakeState, body: (env: Record<string, string>, state: FakeState) => Promise<void>): Promise<void> {
  const policy = state.policy
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (state.failPaths.includes(path)) {
      json(response, 500, { message: 'boom' })
      return
    }
    if (path === '/repos/o/r/pulls/7') {
      // #862: the real pull request object reports both totals, and the gate now
      // proves its file and commit lists complete against them, so the fake sends
      // what the API sends and for the same reason the API sends it.
      json(response, 200, { number: 7, title: state.title, head: { sha: state.sha, ref: state.branch, repo: { full_name: state.headRepo } }, base: { sha: 'base-sha', ref: 'main', repo: { full_name: state.baseRepo } }, user: { login: state.author }, labels: [], changed_files: state.files.length, commits: state.commits.length })
      return
    }
    if (path === '/repos/o/r/pulls/7/files') {
      json(response, 200, state.files.map((file) => (typeof file === 'string' ? { filename: file } : file)))
      return
    }
    if (path === '/repos/o/r/pulls/7/reviews') {
      json(response, 200, state.reviews)
      return
    }
    if (path === '/repos/o/r/pulls/7/commits') {
      const perPage = Number(url.searchParams.get('per_page') ?? '100')
      const page = Number(url.searchParams.get('page') ?? '1')
      json(response, 200, state.commits.slice((page - 1) * perPage, page * perPage))
      return
    }
    if (path === '/repos/o/r/issues/7/comments') {
      json(response, 200, state.comments)
      return
    }
    if (path === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(policy, 'utf8').toString('base64') })
      return
    }
    if (path === '/repos/o/r/contents/package.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(JSON.stringify({ name: 'fledge', version: state.packageVersion }), 'utf8').toString('base64') })
      return
    }
    if (path === '/repos/o/r/git/matching-refs/tags/v') {
      json(response, 200, state.tags.map((tag) => ({ ref: `refs/tags/${tag}`, object: { sha: `sha-${tag}`, type: 'tag' } })))
      return
    }
    const tagCommit = /^\/repos\/o\/r\/commits\/(v[0-9.]+)$/.exec(path)
    if (tagCommit !== null) {
      json(response, 200, { sha: tagCommit[1], commit: { committer: { date: state.tagTimes[tagCommit[1] ?? ''] ?? '' } } })
      return
    }
    if (path === `/repos/o/r/commits/${state.sha}`) {
      json(response, 200, { sha: state.sha, commit: { committer: { date: state.headCommittedAt } } })
      return
    }
    if (path === `/repos/o/r/commits/${state.sha}/check-runs`) {
      const filter = url.searchParams.get('filter')
      let checks = state.checkRuns
      if (filter === 'latest') {
        // The fake lists checks oldest first, like the API does; `filter=latest`
        // returns only the newest check run of each name.
        const latest = new Map<string, Record<string, unknown>>()
        for (const check of checks) latest.set(String(check.name), check)
        checks = [...latest.values()]
      }
      const name = url.searchParams.get('check_name')
      if (name !== null) checks = checks.filter((check) => check.name === name)
      json(response, 200, { total_count: checks.length, check_runs: checks })
      return
    }
    if (path === '/repos/o/r/actions/runs') {
      json(response, 200, { total_count: state.runs.length, workflow_runs: state.runs })
      return
    }
    const jobs = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(path)
    if (jobs !== null) {
      json(response, 200, { total_count: (state.jobs[jobs[1]!] ?? []).length, jobs: state.jobs[jobs[1]!] ?? [] })
      return
    }
    if (path === '/graphql') {
      if (state.threadsFail) {
        json(response, 502, { message: 'graphql upstream failed' })
        return
      }
      json(response, 200, { data: { repository: { pullRequest: { reviewThreads: { nodes: state.threads } } } } })
      return
    }
    const rerun = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/rerun$/.exec(path)
    if (rerun !== null) {
      state.posts.push(rerun[1]!)
      response.writeHead(202)
      response.end()
      return
    }
    json(response, 404, { message: `unexpected ${request.method} ${path}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-'))
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }))
  try {
    // #1489: a `blocked` plan re-reads the snapshot before it reports, and the
    // suite must not spend the 20 s production wait on a fake that cannot move.
    // The bound itself is pinned by `test/gateRepairSnapshotPlan.test.ts`.
    await body({ GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: server.url, GITHUB_EVENT_PATH: eventPath, GITHUB_RUN_ID: '900', GATE_REPAIR_REREAD_MS: '0' }, state)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await server.close()
  }
}

// The expiry of the legacy comment path can only be tested by standing past its
// date, and the CLI reads the wall clock. These cases call the decision directly
// with an explicit `now`, over the same fake state the subprocess cases use.
//
// scripts/lib/review-gate.mjs ships no declaration file and this issue pins the
// change to the gate, its docs and this suite, so the import goes through a
// variable and the shape is typed here (the same pattern as hasRan below).
const REVIEW_GATE_MODULE = '../scripts/lib/review-gate.mjs'
interface GateOutcome {
  ok: boolean
  message: string
  // A refusal is either a verdict about the tip or a gate that could not be
  // read; `scripts/gate-repair.mjs:107` branches on this value.
  kind?: string
}
const { evaluateGate, COMMENT_VERDICT_FALLBACK_UNTIL } = (await import(REVIEW_GATE_MODULE)) as {
  evaluateGate: (options: {
    api: (path: string) => Promise<unknown>
    threads?: (repo: string, prNumber: number) => Promise<unknown[]>
    repo: string
    policy: { writers: string[]; requiredPass?: string; selfReview?: string[]; reviewers?: string[] }
    prNumber: number
    tier?: string
    sha?: string
    now?: number
  }) => Promise<GateOutcome>
  COMMENT_VERDICT_FALLBACK_UNTIL: string
}

function fakeGateApi(state: FakeState): (path: string) => Promise<unknown> {
  return async (path: string) => {
    const url = new URL(path, 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/repos/o/r/pulls/7') {
      return { number: 7, title: state.title, head: { sha: state.sha, ref: state.branch, repo: { full_name: state.headRepo } }, base: { sha: 'base-sha', ref: 'main', repo: { full_name: state.baseRepo } }, user: { login: state.author }, labels: [], changed_files: state.files.length, commits: state.commits.length }
    }
    if (pathname === '/repos/o/r/pulls/7/files') return state.files.map((file) => (typeof file === 'string' ? { filename: file } : file))
    if (pathname === '/repos/o/r/pulls/7/reviews') return state.reviews
    if (pathname === '/repos/o/r/pulls/7/commits') {
      const perPage = Number(url.searchParams.get('per_page') ?? '100')
      const page = Number(url.searchParams.get('page') ?? '1')
      return state.commits.slice((page - 1) * perPage, page * perPage)
    }
    if (pathname === '/repos/o/r/issues/7/comments') return state.comments
    throw new Error(`unexpected ${pathname}`)
  }
}

async function runGateDirect(state: FakeState, now: number, tier = 'T3'): Promise<GateOutcome> {
  return evaluateGate({
    api: fakeGateApi(state),
    threads: async () => state.threads,
    repo: 'o/r',
    policy: JSON.parse(state.policy),
    prNumber: 7,
    tier,
    now,
  })
}

// --- the gate still maps a tip to the same conclusion ------------------------

test('the gate passes a T0 tip with no verdict, because no PASS is required', async () => {
  const state = initialState()
  state.files = ['docs/deploy.md']
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /review-gate: PASS/)
  })
})

test('a mixed diff of an unnamed path and a docs file is T2, so the gate needs a PASS', async () => {
  const state = initialState()
  state.files = ['.env.example', 'docs/deploy.md']
  state.comments = []
  state.reviews = []
  state.checkRuns = []
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'one docs file must not exempt a diff that also touches an unnamed path')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a same-repo release PR for the computed next still earns the T0 exemption', async () => {
  const state = initialState()
  state.title = 'release: v0.4.0'
  state.branch = 'release/v0.4.0'
  state.files = [
    'CHANGELOG.md',
    { filename: 'package.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'package-lock.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'docker-compose.yml', patch: '@@ -1,2 +1,2 @@\n-    image: fledge:0.3.0\n+    image: fledge:0.4.0\n' },
  ]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /review-gate: PASS/)
  })
})

test('a same-week release PR for the patch still earns the T0 exemption', async () => {
  const state = initialState()
  state.packageVersion = '0.3.0'
  state.title = 'release: v0.3.1'
  state.branch = 'release/v0.3.1'
  state.tags = ['v0.3.0']
  state.tagTimes = { 'v0.3.0': '2026-11-09T16:23:33Z' }
  state.headCommittedAt = '2026-11-10T14:30:00Z'
  state.files = [
    'CHANGELOG.md',
    { filename: 'package.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.3.1",\n' },
    { filename: 'package-lock.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.3.1",\n' },
    { filename: 'docker-compose.yml', patch: '@@ -1,2 +1,2 @@\n-    image: fledge:0.3.0\n+    image: fledge:0.3.1\n' },
  ]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /T0 at /)
  })
})

test('a same-week minor release PR is not the mechanical next and needs its PASS', async () => {
  const state = initialState()
  state.packageVersion = '0.3.0'
  state.title = 'release: v0.4.0'
  state.branch = 'release/v0.4.0'
  state.tags = ['v0.3.0']
  state.tagTimes = { 'v0.3.0': '2026-11-09T16:23:33Z' }
  state.headCommittedAt = '2026-11-10T14:30:00Z'
  state.files = [
    'CHANGELOG.md',
    { filename: 'package.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'package-lock.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'docker-compose.yml', patch: '@@ -1,2 +1,2 @@\n-    image: fledge:0.3.0\n+    image: fledge:0.4.0\n' },
  ]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release-shaped PR from a fork is not the mechanical release and needs its PASS', async () => {
  const state = initialState()
  state.title = 'release: v0.4.0'
  state.branch = 'release/v0.4.0'
  state.headRepo = 'fork/r'
  state.files = [
    'CHANGELOG.md',
    { filename: 'package.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'package-lock.json', patch: '@@ -1,2 +1,2 @@\n-  "version": "0.3.0",\n+  "version": "0.4.0",\n' },
    { filename: 'docker-compose.yml', patch: '@@ -1,2 +1,2 @@\n-    image: fledge:0.3.0\n+    image: fledge:0.4.0\n' },
  ]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release PR whose version is not the computed next needs its PASS', async () => {
  const state = initialState()
  state.title = 'release: v9.9.9'
  state.branch = 'release/v9.9.9'
  state.files = ['CHANGELOG.md', 'package.json']
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('the gate fails a T2 tip with no verdict and records that a verdict is what is missing', async () => {
  const state = initialState()
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('the gate passes a T2 tip that carries a valid PASS at the tip', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /PASS/)
  })
})

test('an owner APPROVED review does not satisfy the required PASS identity', async () => {
  // #1396: ownership is an additional requirement on the merge path, not a
  // widening of `requiredPass`. The CODEOWNERS owner's approval is read by
  // `tryMerge`; it is not a verdict, so this tip still has no conclusion.
  const state = initialState()
  state.reviews = [{ body: 'LGTM', state: 'APPROVED', submitted_at: '2026-12-03T00:00:00Z', user: { login: 'alice' }, author_association: 'MEMBER' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a COMMENTED review carrying a PASS at the tip is accepted, not only an APPROVED one', async () => {
  // The reviewer identity posts its verdicts as reviews with state COMMENTED, and
  // #220 and #226 both merged on exactly that shape. Nothing pinned the accept
  // path for it: every fixture above submits `state: 'APPROVED'`, so a future
  // change requiring APPROVED would red only a refusal test, never say that a
  // valid COMMENTED PASS was rejected (#237).
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'COMMENTED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, `a valid COMMENTED PASS at the tip was rejected: ${result.stderr}`)
    assert.match(result.stdout, /PASS/)
  })
})

// --- the gate reports what the branch enforces -------------------------------

// The branch has `required_conversation_resolution: true`, so an unresolved review
// thread blocks the merge whatever the required check says. #299 sat green at a
// tip the merge API refused for exactly this, and every reader of the check
// believed it.
const PASS_REVIEW = { body: TWO_LINE_PASS, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }

test('an unresolved review thread fails the gate and names its path and line', async () => {
  const state = initialState()
  state.threads = [{ isResolved: false, isOutdated: false, path: 'scripts/verify-release.mjs', line: 21, originalLine: 21 }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a tip with an unresolved review thread was reported ready to merge')
    assert.match(result.stderr, /scripts\/verify-release\.mjs:21/, 'the failing thread is not named')
  })
})

test('an outdated thread with no line names its original line, never a null', async () => {
  // The shape that blocked #299: the four threads went outdated when the fix
  // landed, so `line` is null and only `originalLine` can locate them.
  const state = initialState()
  state.threads = [{ isResolved: false, isOutdated: true, path: 'scripts/verify-release.mjs', line: null, originalLine: 23 }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'an outdated unresolved thread did not fail the gate')
    assert.match(result.stderr, /scripts\/verify-release\.mjs:23/, 'the original line is not used')
    assert.doesNotMatch(result.stderr, /:null|:undefined/, 'the location printed a null line')
  })
})

test('resolved threads do not hold back a tip that has its PASS', async () => {
  const state = initialState()
  state.reviews = [PASS_REVIEW]
  state.threads = [{ isResolved: true, isOutdated: true, path: 'scripts/verify-release.mjs', line: null, originalLine: 21 }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, `a resolved thread failed the gate: ${result.stderr}`)
    assert.match(result.stdout, /PASS/)
  })
})

test('a failed thread read fails closed, naming the read error', async () => {
  const state = initialState()
  state.reviews = [PASS_REVIEW]
  state.threadsFail = true
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'an unreadable thread state was taken as "no threads"')
    assert.match(result.stderr, /thread/i, 'the message does not say what could not be read')
    assert.match(result.stderr, /502|graphql/i, 'the read error itself is not in the message')
  })
})

test('#299 regression: four outdated CodeQL threads are all named, on their original lines', async () => {
  const state = initialState()
  state.reviews = [PASS_REVIEW]
  state.threads = [
    { isResolved: false, isOutdated: true, path: 'scripts/verify-release.mjs', line: null, originalLine: 21 },
    { isResolved: false, isOutdated: true, path: 'scripts/verify-release.mjs', line: null, originalLine: 23 },
    { isResolved: false, isOutdated: true, path: 'scripts/verify-release.mjs', line: null, originalLine: 71 },
    { isResolved: false, isOutdated: true, path: 'test/releaseStatus.test.ts', line: null, originalLine: 3 },
  ]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'the #299 shape still reports ready')
    for (const location of ['scripts/verify-release.mjs:21', 'scripts/verify-release.mjs:23', 'scripts/verify-release.mjs:71', 'test/releaseStatus.test.ts:3']) {
      assert.ok(result.stderr.includes(location), `${location} is not named in the failure`)
    }
  })
})

test('the gate refuses to decide when it is given no thread reader', async () => {
  const state = initialState()
  const outcome = await evaluateGate({ api: fakeGateApi(state), repo: 'o/r', policy: JSON.parse(state.policy), prNumber: 7, tier: 'T3' })
  assert.equal(outcome.ok, false, 'the gate passed a tip without reading its review threads')
  assert.match(outcome.message, /thread/i)
})

test('a review object by the required account passes without a Posted-by line', async () => {
  // The defect: the current two-line block fails the gate it is written for, on
  // a line the platform already answers. Identity is review.user.login.
  const state = initialState()
  state.reviews = [{ body: TWO_LINE_PASS, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /PASS/)
  })
})

test('a review object from another login is refused on that login, never promoted by its body lines', async () => {
  // Every body line claims the reviewer; only review.user.login decides. The
  // same body posted by the required account still passes, so the failure below
  // is the login and not the text.
  const forged = initialState()
  forged.reviews = [{ body: FORGED_PASS, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'mallory' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(forged, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a foreign login cannot PASS, however many lines it writes')
    assert.match(result.stderr, /must come from a review by HugoXK-bot, not mallory/)
  })

  const genuine = initialState()
  genuine.reviews = [{ body: FORGED_PASS, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(genuine, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, 'the same body from the required account is the control')
  })
})

test('the legacy comment verdict path closes on the named constant', async () => {
  assert.equal(COMMENT_VERDICT_FALLBACK_UNTIL, '2026-12-14T00:00:00.000Z', 'the fallback date is one named constant, and this test is where it changes')

  // Before the date the old shape still works, so #146-era verdicts stay valid.
  const before = initialState()
  before.comments = [{ body: PASS_BODY, created_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  const open = await runGateDirect(before, Date.parse('2026-11-20T00:00:00Z'), 'T2')
  assert.equal(open.ok, true, open.message)

  // After it, a comment-shaped PASS fails closed: it is not a review object.
  const after = initialState()
  after.comments = before.comments
  const closed = await runGateDirect(after, Date.parse('2027-01-01T00:00:00Z'), 'T2')
  assert.equal(closed.ok, false, 'the legacy path must not outlive its date')
  assert.match(closed.message, /comment-shaped verdict path closed on 2026-12-14/)

  // The constant gates the comment fallback only: a review object at the same
  // instant still passes, or every real verdict would expire with it.
  const reviewed = initialState()
  reviewed.reviews = [{ body: TWO_LINE_PASS, state: 'APPROVED', submitted_at: '2029-01-01T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  const stillPasses = await runGateDirect(reviewed, Date.parse('2029-01-02T00:00:00Z'), 'T2')
  assert.equal(stillPasses.ok, true, stillPasses.message)
})

test('the tip author may never PASS its own tip, not even the reviewer identity', async () => {
  const state = initialState()
  // The shipped policy, not a copy of it: the test breaks if a waiver comes back.
  state.policy = readFileSync(fileURLToPath(new URL('../.github/agent/review-policy.json', import.meta.url)), 'utf8')
  state.author = 'HugoXK-bot'
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'a complete PASS by the tip author must not satisfy the gate')
    assert.match(result.stderr, /the pull request author "HugoXK-bot" may not PASS its own tip/)
  })
})

test('the gate fails a T2 tip whose newest verdict is a rejection', async () => {
  const state = initialState()
  // A review object: the conclusion is still read from the body, so the review
  // `state` alone would be no candidate at all. The comment-shaped path closed
  // on 2026-12-14 and would refuse the shape rather than the rejection.
  state.reviews = [{ body: REJECT_BODY, state: 'CHANGES_REQUESTED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /newest conclusion is REQUEST_CHANGES/)
  })
})

test('the gate fails a verdict written for a different SHA', async () => {
  const state = initialState()
  state.comments = [{
    body: `Verdict: PASS at ${OTHER_SHA}\nWritten-by: HugoXK-bot\nPosted-by: HugoXK-bot\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker\n`,
    created_at: '2026-11-09T07:00:00Z',
    user: { login: 'HugoXK-bot' },
    author_association: 'COLLABORATOR',
  }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /newest conclusion is for /)
  })
})

// #213, pin not fix: the gate already reads the first line of a review object and
// never `review.state`, so a `COMMENTED` review that rejects the tip is a
// conclusion like any other. Both tests below hold that property still; they
// pass on today's code, which is the point of pinning them.
test('pin: a COMMENTED review object whose first line rejects the tip fails the gate, because review.state is not read', async () => {
  const state = initialState()
  state.reviews = [{ body: REJECT_BODY, state: 'COMMENTED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a platform-COMMENTED review still carries the verdict its first line states')
    assert.match(result.stderr, /newest conclusion is REQUEST_CHANGES/)
  })
})

test('pin: a COMMENTED review object that PASSes an earlier sha fails the gate, because the conclusion must be at the head', async () => {
  const state = initialState()
  state.reviews = [{ body: `Verdict: PASS at ${OTHER_SHA}\nWritten-by: HugoXK-bot\nAuthor: Fledge Platform Reviewer\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`, state: 'COMMENTED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a verdict for an earlier sha does not cover the head')
    assert.match(result.stderr, /newest conclusion is for/)
  })
})

test('a merge_group run resolves the pull request from head_ref and still decides', async () => {
  const state = initialState()
  state.files = ['src/app.ts']
  await withFakeGitHub(state, async (env) => {
    const dir = mkdtempSync(join(tmpdir(), 'fledge-gate-mg-'))
    const eventPath = join(dir, 'merge-group.json')
    writeFileSync(eventPath, JSON.stringify({ merge_group: { head_ref: 'refs/heads/gh-readonly-queue/main/pr-7-abc', base_ref: 'refs/heads/main', base_sha: SHA } }))
    try {
      const result = await runScript(gateScript, [], { ...env, GITHUB_EVENT_PATH: eventPath })
      assert.equal(result.code, 1, 'a T2 merge-group tip without a verdict must stay red')
      assert.match(result.stderr, /no conclusion at /)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// --- the repair plan: one action, no loop -----------------------------------

const greenRun = (id: number, attempt = 1) => ({ name: 'Review gate', path: '.github/workflows/review-gate.yml', id, status: 'completed', run_attempt: attempt, conclusion: 'success', created_at: new Date(Date.UTC(2026, 10, 9, 7, 0, id)).toISOString() })
const redRun = (id: number, attempt = 1) => ({ name: 'Review gate', path: '.github/workflows/review-gate.yml', id, status: 'completed', run_attempt: attempt, conclusion: 'failure', created_at: new Date(Date.UTC(2026, 10, 9, 6, 0, id)).toISOString() })
const failedGateJob = [{ name: 'review-gate', conclusion: 'failure' }, { name: 'pr-lint', conclusion: 'success' }]

test('a rejection with no red at the SHA re-runs the newest first-attempt run', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [greenRun(1), greenRun(2)],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.deepEqual(plan, { action: 'rerun', ids: [2], reason: plan.reason })
})

test('a rejection that is already red does nothing', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }],
    runs: [greenRun(1)],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'none')
  assert.deepEqual(plan.ids, [])
})

// #1415: the rejection path ran only when no `review-gate` red stands, so there is
// no red to bound a wait by — the predicate it needs carries no timestamp at all.
// A `Review gate` run that is `queued` or `in_progress` at the head is executing the
// rejected tree: it cannot be re-run (409 while live) and "a new commit is needed"
// would be false. Measured as five `Review gate retrigger` runs exiting 1 as
// `blocked` on `main` heads.
test('a rejection waits on the live gate run at the head, on the caller\'s own argument set', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // No `verdictAt`: this is the argument set `scripts/gate-repair.mjs` really passes,
  // and the wait must not depend on a boundary the rejection path cannot supply.
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [{ ...greenRun(3), status: 'queued', conclusion: null }],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'wait')
  assert.deepEqual(plan.ids, [])
  assert.match(plan.reason, /run 3 \(attempt 1\) is still queued at this SHA/)
})

test('a rejection waits whatever the run timestamps say, and never on its own run', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // A run whose timestamps predate the rejection is still the run executing the
  // rejected tree, so it still decides: no boundary, not even with one passed in.
  const stale = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [{ ...greenRun(3), status: 'in_progress', conclusion: null, created_at: '2026-01-01T00:00:00Z' }],
    jobsFor: () => [],
    currentRunId: '900',
    verdictAt: '2026-11-30T05:19:00Z',
  })
  assert.equal(stale.action, 'wait', 'a live run at the SHA decides, whatever its created_at says')

  // Waiting on the caller's own run would be waiting for itself.
  const own = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [{ ...greenRun(900), status: 'in_progress', conclusion: null }],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(own.action, 'blocked', 'the current run is not a wait target')

  // Completed above the attempt cap is not live: the predicate must not turn a
  // finished run into a wait, or the plan would wait for nothing.
  const finished = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [redRun(4, 3)],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(finished.action, 'blocked')
})

test('a PASS re-runs the failed run whose own gate job failed, and never the current run', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const state = {
    expected: 'success' as const,
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }],
    runs: [redRun(1), redRun(2), redRun(900)],
    jobsFor: (id: number | string) => (id === 900 ? [] : failedGateJob),
    currentRunId: '900',
  }
  const plan = repairPlan(state)
  assert.equal(plan.action, 'rerun')
  assert.deepEqual([...plan.ids].sort((a, b) => Number(a) - Number(b)), [1, 2])
})

test('a failed run whose gate job passed is not re-run, and a red that cannot be repainted blocks', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const notOurFailure = repairPlan({
    expected: 'success',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [redRun(1)],
    jobsFor: () => [{ name: 'review-gate', conclusion: 'success' }, { name: 'pr-lint', conclusion: 'failure' }],
    currentRunId: '900',
  })
  assert.equal(notOurFailure.action, 'none')

  // #179: attempt 2 is reachable (the state a PASS arrives into after a hand
  // re-run); the cap is attempt 2, so a run at attempt 3 is reported, not re-run.
  const exhausted = repairPlan({
    expected: 'success',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }],
    runs: [redRun(1, 3)],
    jobsFor: () => failedGateJob,
    currentRunId: '900',
  })
  assert.equal(exhausted.action, 'blocked')
})

// #1143: a pr-lint red whose replacement run is still queued is not
// "cannot be repainted". On #1141 the repair gave up at 04:23:43Z, 46 seconds
// before the queued pr-lint run's check started, exited 1, and left the head
// reading unstable while every required context was green.
const prLintRed = (conclusion = 'failure') => ({
  name: 'pr-lint',
  status: 'completed',
  conclusion,
  started_at: '2026-11-20T03:53:13Z',
  completed_at: '2026-11-20T03:53:13Z',
  check_suite: { id: 4242 },
})
const prLintRun = (id: number, status: string, created: string) => ({
  name: 'pr-lint',
  path: '.github/workflows/pr-lint.yml',
  id,
  status,
  run_attempt: 1,
  conclusion: null,
  created_at: created,
})

test('#1143: a queued pr-lint run at the SHA makes the plan wait instead of calling the tip unrepaintable', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const queued = prLintRun(44671062954, 'queued', '2026-11-20T03:56:32Z')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [prLintRed(), { name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [prLintRun(44668382762, 'completed', '2026-11-20T03:56:32Z'), queued],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'wait')
  assert.deepEqual(plan.ids, [], 'a wait must never post a rerun')
  assert.match(plan.reason, new RegExp(String(queued.id)), 'the reason names the run that will settle the red')
})

test('#1143 control: a red with nothing coming stays blocked, and a queued run older than the red does not flip it', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const base = {
    expected: 'success' as const,
    checkRuns: [prLintRed(), { name: 'review-gate', status: 'completed', conclusion: 'success' }],
    jobsFor: () => [],
    currentRunId: '900',
  }
  const nothingComing = repairPlan({ ...base, runs: [prLintRun(44668382762, 'completed', '2026-11-20T03:56:32Z')] })
  assert.equal(nothingComing.action, 'blocked', 'a genuinely stuck tip must not be silenced')
  assert.deepEqual(nothingComing.ids, [])

  // A run created before the standing red cannot have painted it: the red is
  // newer than the run, so this tip still needs a new run.
  const older = repairPlan({ ...base, runs: [prLintRun(44668382762, 'queued', '2026-11-20T03:00:00Z')] })
  assert.equal(older.action, 'blocked')
})

test('#1143: the blocked reason states the standing conclusion, not a fixed word', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [prLintRed('cancelled'), { name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'blocked')
  assert.match(plan.reason, /cancelled pr-lint/, 'the reason says what the standing check says')
})

test('the second identical trigger finds nothing on its first attempt and makes no write', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }],
    runs: [greenRun(1, 2), greenRun(2, 2)],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'none')
})

test('a run that is still executing is never a re-run target, and is waited on', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // A 409 on the re-run would exit 1 while the in-flight run may still publish
  // its own conclusion, so only a completed run may be chosen.
  const inFlight = { name: 'Review gate', path: '.github/workflows/review-gate.yml', id: 999, status: 'in_progress', run_attempt: 1, conclusion: null, created_at: '2026-11-09T08:00:00Z' }
  const completed = { ...greenRun(998), created_at: '2026-11-09T07:00:00Z' }

  const withCompleted = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [completed, inFlight],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.deepEqual(withCompleted, { action: 'rerun', ids: [998], reason: withCompleted.reason }, 'the oldest completed run repaints; the in-flight run is skipped')

  const onlyInFlight = repairPlan({
    expected: 'failure',
    checkRuns: [{ name: 'review-gate', status: 'completed', conclusion: 'success' }],
    runs: [inFlight],
    jobsFor: () => [],
    currentRunId: '900',
  })
  // #1415: `blocked` here was the defect this card measures. A live run is not a
  // re-run target (that is the 409 above), but it is the run that will decide the
  // rejection, so the plan waits on it instead of calling the tip unrepaintable.
  assert.equal(onlyInFlight.action, 'wait')
  assert.deepEqual(onlyInFlight.ids, [], 'no rerun may be posted for a run that has not completed')
})

test('#179: a PASS repairs a failed run that is already on attempt 2', async () => {
  // #175: `review-gate` failed at 17:56:42Z, the Reviewer's PASS landed, a second
  // evaluation at the same sha went green at 18:03:46Z, and the merge API still
  // answered "Required status check review-gate is failing". The failing run had
  // been re-run by hand and was on attempt 2, so `repairable` stopped matching it
  // and the repair step reported "nothing to do" while the merge stayed blocked.
  // A check run belongs to a check suite; a re-run replaces the check run inside
  // its own suite, while a second workflow run opens a new suite and leaves the
  // first suite's red standing. That is the conclusion the merge gate reads.
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [
      { id: 129111111111, check_suite: { id: 42669476897 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T17:56:42Z' },
      { id: 129222222222, check_suite: { id: 42670596860 }, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T18:03:46Z' },
    ],
    runs: [redRun(42669476897, 2), greenRun(42670596860, 1)],
    jobsFor: (id: number | string) => (Number(id) === 42669476897 ? failedGateJob : []),
    currentRunId: '900',
  })
  assert.equal(plan.action, 'rerun', 'a red suite keeps the sha blocked even when a newer suite is green')
  assert.deepEqual(plan.ids, [42669476897], 'the re-run reaches the failed run that owns the red suite, on attempt 2')
})

test('#179: standingChecks keeps one conclusion per check suite, newest attempt inside it', async () => {
  const { standingChecks } = await import('../scripts/lib/gate-repair.mjs')
  const standing = standingChecks([
    { id: 11, check_suite: { id: 501 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T17:00:00Z' },
    // The same suite re-run: this success replaces 11, and the red is history.
    { id: 12, check_suite: { id: 501 }, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T17:05:00Z' },
    // A second workflow run at the same sha is a different suite: its red stands.
    { id: 13, check_suite: { id: 502 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T17:56:42Z' },
  ])
  assert.deepEqual(
    standing.map((check) => [check.check_suite?.id ?? check.id, check.conclusion]).sort((a, b) => Number(a[0]) - Number(b[0])),
    [[501, 'success'], [502, 'failure']],
    'the newest attempt stands inside a suite, and every suite stands on its own',
  )
})

test('#179: a red in a second suite is repaired once, not hidden by the newer green suite', async () => {
  // Mixed attempt set: attempt-1 failure oldest, attempt-2 failure after it, and a
  // newer attempt-2 success in another suite. The merge gate reads all three
  // suites, so the plan must reach both failed runs and never the green one.
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [
      { id: 1, check_suite: { id: 601 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T16:00:00Z' },
      { id: 2, check_suite: { id: 602 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T17:56:42Z' },
      { id: 3, check_suite: { id: 603 }, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T18:03:46Z' },
    ],
    runs: [redRun(601, 1), redRun(602, 2), greenRun(603, 2)],
    jobsFor: (id: number | string) => (Number(id) === 603 ? [] : failedGateJob),
    currentRunId: '900',
  })
  assert.equal(plan.action, 'rerun')
  assert.deepEqual([...plan.ids].map(Number).sort((a, b) => a - b), [601, 602], 'the two failed runs are repaired and the green one is left alone')
})

test('#179: without the PASS the same red construction asks for no re-run', async () => {
  // The counterexample: a fix that ignores the red suites would re-run here too.
  // With no PASS expected, a red at the sha is the wanted conclusion, so the
  // planner must write nothing.
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [
      { id: 1, check_suite: { id: 601 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T16:00:00Z' },
      { id: 2, check_suite: { id: 602 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T17:56:42Z' },
      { id: 3, check_suite: { id: 603 }, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T18:03:46Z' },
    ],
    runs: [redRun(601, 1), redRun(602, 2), greenRun(603, 2)],
    jobsFor: () => failedGateJob,
    currentRunId: '900',
  })
  assert.equal(plan.action, 'none')
  assert.deepEqual(plan.ids, [])
})

// #770: `pr-lint` has owned its own workflow since #753 (`.github/workflows/pr-lint.yml`),
// and a verdict cannot repaint it that way. The planner used to target `review-gate`
// only, so a stale red `pr-lint` blocked a merge while the repair step exited 0
// saying the tip was fine.
const lintRun = (id: number, attempt = 1, conclusion: string | null = 'failure') => ({ name: 'pr-lint', path: '.github/workflows/pr-lint.yml', id, status: 'completed', run_attempt: attempt, conclusion, created_at: new Date(Date.UTC(2026, 10, 9, 5, 0, id)).toISOString() })
const lintJob = [{ name: 'pr-lint', conclusion: 'failure' }]

test('#770: a PASS repaints every required context whose own workflow run is wrong, not just review-gate', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // review-gate is green at the tip and pr-lint is red: the plan has to re-run
  // the pr-lint run, and it must not touch the green Review gate run.
  const lintOnly = repairPlan({
    expected: 'success',
    checkRuns: [
      { name: 'review-gate', status: 'completed', conclusion: 'success' },
      { name: 'pr-lint', status: 'completed', conclusion: 'failure' },
    ],
    runs: [greenRun(10), lintRun(20)],
    jobsFor: (id: number | string) => (Number(id) === 20 ? lintJob : []),
    currentRunId: '900',
  })
  assert.equal(lintOnly.action, 'rerun')
  assert.deepEqual([...lintOnly.ids].map(Number), [20], 'the pr-lint run is re-run and the green Review gate run is left alone')

  // Both required contexts are red: each is repainted by the workflow that owns
  // it, one action, no second write.
  const both = repairPlan({
    expected: 'success',
    checkRuns: [
      { name: 'review-gate', status: 'completed', conclusion: 'failure' },
      { name: 'pr-lint', status: 'completed', conclusion: 'failure' },
    ],
    runs: [redRun(11), lintRun(21)],
    jobsFor: (id: number | string) => (Number(id) === 21 ? lintJob : failedGateJob),
    currentRunId: '900',
  })
  assert.equal(both.action, 'rerun')
  assert.deepEqual([...both.ids].map(Number).sort((a, b) => a - b), [11, 21], 'both required contexts are repainted')

  // A context that already carries the expected conclusion is left alone: a
  // green pr-lint run is never re-run by a PASS.
  const green = repairPlan({
    expected: 'success',
    checkRuns: [
      { name: 'review-gate', status: 'completed', conclusion: 'success' },
      { name: 'pr-lint', status: 'completed', conclusion: 'success' },
    ],
    runs: [greenRun(12), lintRun(22, 1, 'success')],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(green.action, 'none')
  assert.deepEqual(green.ids, [])
})

test('#770: a rejection is still decided by review-gate, not by a red pr-lint', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  // A rejection asks for a red `review-gate` at the tip. A red `pr-lint` is a
  // different context and must not be read as "the rejection is already visible".
  const plan = repairPlan({
    expected: 'failure',
    checkRuns: [
      { name: 'review-gate', status: 'completed', conclusion: 'success' },
      { name: 'pr-lint', status: 'completed', conclusion: 'failure' },
    ],
    runs: [greenRun(13), lintRun(23)],
    jobsFor: () => [],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'rerun')
  assert.deepEqual([...plan.ids].map(Number), [13], 'only the Review gate run paints the rejection')
})

// #1356: a cancelled run is a red the planner must re-run, not a permanent
// block. The witnessed case had a cancelled `pr-lint` attempt 1 beside a newer
// success in another suite; widening only the run filter is a no-op because the
// run's own job concluded `cancelled` too.
const cancelledLintRun = (id: number, attempt = 1, created = '2026-11-29T05:05:56Z') => ({
  name: 'pr-lint',
  path: '.github/workflows/pr-lint.yml',
  id,
  status: 'completed',
  run_attempt: attempt,
  conclusion: 'cancelled',
  created_at: created,
})
const successLintRun = (id: number, created = '2026-11-29T05:19:15Z') => ({
  name: 'pr-lint',
  path: '.github/workflows/pr-lint.yml',
  id,
  status: 'completed',
  run_attempt: 1,
  conclusion: 'success',
  created_at: created,
})
const lintCheck = (suite: number, id: number, conclusion: string, started: string) => ({
  id,
  check_suite: { id: suite },
  name: 'pr-lint',
  status: 'completed',
  conclusion,
  started_at: started,
  completed_at: started,
})

test('#1356: a cancelled pr-lint run below the attempt cap is re-run, not blocked by a newer success', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [
      lintCheck(501, 101, 'cancelled', '2026-11-29T05:05:56Z'),
      lintCheck(502, 102, 'success', '2026-11-29T05:19:25Z'),
      { name: 'review-gate', status: 'completed', conclusion: 'success' },
    ],
    runs: [cancelledLintRun(1001), successLintRun(1002)],
    jobsFor: (id: number | string) => (Number(id) === 1001
      ? [{ name: 'pr-lint', conclusion: 'cancelled' }]
      : [{ name: 'pr-lint', conclusion: 'success' }]),
    currentRunId: '900',
  })
  assert.equal(plan.action, 'rerun', 'a cancelled attempt 1 is repairable')
  assert.deepEqual([...plan.ids].map(Number), [1001], 'the cancelled run is re-run; the newer success is left alone')
})

test('#1356: a cancelled run above the attempt cap blocks on a new commit, not a new run', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan({
    expected: 'success',
    checkRuns: [
      lintCheck(501, 101, 'cancelled', '2026-11-29T05:05:56Z'),
      { name: 'review-gate', status: 'completed', conclusion: 'success' },
    ],
    runs: [cancelledLintRun(1001, 3)],
    jobsFor: () => [{ name: 'pr-lint', conclusion: 'cancelled' }],
    currentRunId: '900',
  })
  assert.equal(plan.action, 'blocked')
  assert.match(plan.reason, /a new commit is needed/, 'a cancelled run at the cap needs a new tip')
  assert.equal(/a new run of/.test(plan.reason), false, 'a fresh workflow run opens a new suite and cannot retire the cancelled one')
})

// --- the repair CLI over a fake API -----------------------------------------

test('#770: a stale red pr-lint is repainted by the run of its own workflow', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [
    { name: 'review-gate', status: 'completed', conclusion: 'success' },
    { name: 'pr-lint', status: 'completed', conclusion: 'failure' },
  ]
  state.runs = [greenRun(30), lintRun(40)]
  state.jobs = { 40: lintJob }
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(state.posts, ['40'], 'the pr-lint run is re-run, and the green Review gate run is not')
  })
})

test('a PASS repaints the stale failed run exactly once', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }]
  state.runs = [redRun(11)]
  state.jobs = { 11: failedGateJob }
  await withFakeGitHub(state, async (env) => {
    const first = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(first.code, 0, first.stderr)
    assert.deepEqual(state.posts, ['11'], 'the stale failed run must be re-run once')
  })
})

test('the same PASS again makes no second re-run request', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  // The re-run landed: the run is attempt 2 and its check is green.
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'success' }]
  state.runs = [{ ...redRun(11), run_attempt: 2, conclusion: 'success' }]
  state.jobs = { 11: failedGateJob }
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(state.posts, [], 'a repeated identical verdict must not issue a second re-run')
    assert.match(result.stdout, /nothing to do/)
  })
})

test('a comment verdict on a green tip repaints it, and then stops', async () => {
  const state = initialState()
  state.comments = [{ body: REJECT_BODY, created_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'success' }]
  state.runs = [greenRun(21)]
  await withFakeGitHub(state, async (env) => {
    const first = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(first.code, 0, first.stderr)
    assert.deepEqual(state.posts, ['21'], 'the rejection must repaint the run that is green at the tip')
  })
})

// Four workflows publish runs at one SHA, and on a real tip `Dependency review`
// is often the newest of them. Only the `Review gate` run paints `review-gate`.
const fourRunsAtOneSha = () => [
  { id: 42585100279, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', run_attempt: 1, conclusion: 'success', created_at: '2026-11-09T06:58:00Z' },
  { id: 42585100386, name: 'Review gate', path: '.github/workflows/review-gate.yml', status: 'completed', run_attempt: 1, conclusion: 'success', created_at: '2026-11-09T07:00:00Z' },
  { id: 42585100423, name: 'CodeQL', path: '.github/workflows/codeql.yml', status: 'completed', run_attempt: 1, conclusion: 'success', created_at: '2026-11-09T07:01:00Z' },
  { id: 42585100599, name: 'Dependency review', path: '.github/workflows/dependency-review.yml', status: 'completed', run_attempt: 1, conclusion: 'success', created_at: '2026-11-09T07:02:00Z' },
]

test('a rejection re-runs the newest Review gate run, never a newer run of another workflow', async () => {
  const state = initialState()
  state.comments = [{ body: REJECT_BODY, created_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [{ id: 1, name: 'review-gate', status: 'completed', conclusion: 'success' }]
  state.runs = fourRunsAtOneSha()
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(state.posts, ['42585100386'], 'only a Review gate run can repaint review-gate')
  })
})

test('a rejection is not hidden by the failure an earlier re-run superseded', async () => {
  const state = initialState()
  state.comments = [{ body: REJECT_BODY, created_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  // The re-run landed: its success is the newest check; the pre-re-run failure
  // is still returned by `filter=all` and is history, not a standing red.
  state.checkRuns = [
    { id: 129052914671, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T06:00:00Z' },
    { id: 129123972768, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T07:00:00Z' },
  ]
  state.runs = [greenRun(42585100386)]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(state.posts, ['42585100386'], 'the tip is green right now, so the rejection must repaint it')
  })
})

test('a PASS is not blocked by a failure its re-run already superseded', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [
    { id: 129052914671, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: '2026-11-09T06:00:00Z' },
    { id: 129123972768, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-09T07:00:00Z' },
  ]
  state.runs = [{ ...greenRun(42585100386, 2) }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(state.posts, [], 'a green newest check needs no re-run')
    assert.match(result.stdout, /nothing to do/)
  })
})

test('#1780: a gate that cannot decide re-runs nothing and fails the repair step', async () => {
  const state = initialState()
  // The gate cannot read the verdicts at all: re-running any run would only
  // reproduce that, so the repair step must leave the SHA alone. It must not
  // report that silence as green either — `skipped` at exit 0 put
  // `gate-repair: ok` over a head whose gate never decided, and nothing later in
  // the run was guaranteed to probe it again.
  state.failPaths = ['/repos/o/r/issues/7/comments']
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'success' }]
  state.runs = [greenRun(1)]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'an undecided gate is a failure of the repair step, not a skip')
    assert.match(result.stderr, /gate-repair: failed/)
    assert.match(result.stderr, /gate-repair: failed — GitHub 500 \/repos\/o\/r\/issues\/7\/comments/)
    assert.doesNotMatch(result.stdout, /gate-repair: skipped/)
    assert.deepEqual(state.posts, [], 'a gate that could not decide must not trigger a re-run')
  })
})

test('#179: a run on attempt 2 is repaired once, and the cap then reports it instead of looping', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }]
  state.runs = [{ ...redRun(32, 2) }]
  state.jobs = { 32: failedGateJob }
  await withFakeGitHub(state, async (env) => {
    const first = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(first.code, 0, first.stderr)
    assert.deepEqual(state.posts, ['32'], 'the attempt-2 failure is the run that owns the red suite, so it is reachable')

    // The re-run landed as attempt 3 and failed again: the planner must stop.
    // #1489 Rev 2: stopping is a warning, not a red. The repair job's own context
    // is not in `REPAIRABLE_CONTEXTS`, so a red there was the last thing the merge
    // report refused on a tip this job had correctly given up on; the red that
    // blocks the tip stays on the context that owns it.
    state.posts = []
    state.runs = [{ ...redRun(32, 3) }]
    const second = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, new RegExp(`^::warning::gate-repair: ${SHA} cannot be repainted — `, 'm'))
    assert.deepEqual(state.posts, [], 'a run at the attempt cap is reported, never re-run again')
  })
})

test('a SHA whose runs are all at the attempt cap is reported instead of looping', async () => {
  const state = initialState()
  state.reviews = [{ body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login: 'HugoXK-bot' }, author_association: 'COLLABORATOR' }]
  state.checkRuns = [{ name: 'review-gate', status: 'completed', conclusion: 'failure' }]
  state.runs = [{ ...redRun(31, 3) }]
  state.jobs = { 31: failedGateJob }
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(repairScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`^::warning::gate-repair: ${SHA} cannot be repainted — `, 'm'))
    assert.deepEqual(state.posts, [], 'a run at the attempt cap is never re-run')
  })
})

// --- the workflow itself ----------------------------------------------------

function sections(text: string): Map<string, string> {
  const out = new Map<string, string>()
  const jobsText = text.slice(text.indexOf('\njobs:') + 1)
  const matches = [...jobsText.matchAll(/^ {2}([a-z0-9-]+):$/gm)]
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]!.index ?? 0
    const end = i + 1 < matches.length ? matches[i + 1]!.index ?? jobsText.length : jobsText.length
    out.set(matches[i]![1]!, jobsText.slice(start, end))
  }
  return out
}

test('the workflow keeps the three merge events and no comment trigger (#1350)', () => {
  const onBlock = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\njobs:'))
  for (const trigger of ['pull_request:', 'pull_request_review:', 'merge_group:']) {
    assert.ok(onBlock.includes(trigger), `on: must keep ${trigger}`)
  }
  // A comment must not start the workflow that publishes the required context: an
  // `issue_comment` run resolves to the default branch, and a skipped job still
  // publishes a check run under its name.
  assert.doesNotMatch(onBlock, /^\s{2}issue_comment:/m, 'the required context must not be published by a comment run')
  assert.doesNotMatch(workflow, /pull_request_target/, 'pull_request_target must never be used')
  assert.doesNotMatch(workflow, /^\s{2}review-gate-comment:/m, 'the comment job moved to review-gate-comment.yml')
})

test('exactly one job is named review-gate and the comment path is a different workflow', () => {
  const byName = [...workflow.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1]!.trim())
  assert.equal(byName.filter((name) => name === 'review-gate').length, 1)
  const jobs = sections(workflow)
  assert.ok(jobs.has('review-gate'))
  const commentOn = commentWorkflow.slice(commentWorkflow.indexOf('\non:'), commentWorkflow.indexOf('\njobs:'))
  assert.match(commentOn, /issue_comment:/, 'the comment path keeps its own trigger')
  const commentJobs = sections(commentWorkflow)
  assert.ok(commentJobs.has('review-gate-comment') && !commentJobs.has('review-gate'),
    'the comment workflow publishes only the non-required name')
  assert.match(commentJobs.get('review-gate-comment')!, /github\.event\.issue\.pull_request/)
  // #931: the guard asks the parser instead of restating its expression. A word
  // list or a second regex here is a second definition of "a verdict" and it
  // drifted once (`## REVIEW`); `test/reviewGatePrefilter.test.ts` pins that the
  // shapes the job starts on are the shapes the parser accepts.
  assert.match(commentJobs.get('review-gate-comment')!, /parseConclusion/)
  assert.doesNotMatch(commentJobs.get('review-gate-comment')!, /grep -qiE/, 'no second shape test survives in the comment job')
  assert.match(commentJobs.get('review-gate-comment')!, /github\.event\.issue\.number/)
})

test('the comment path only starts for a verdict an owner, member or collaborator posted', () => {
  // A workflow `if:` cannot be behaviour-tested from node:test, so this locks the
  // shape instead: the event test comes first, so on `pull_request_review` and
  // `merge_group` the association test is never reached, and a stranger's
  // `issue_comment` cannot start the actions: write job.
  const comment = sections(commentWorkflow).get('review-gate-comment')!
  const ifLine = comment.split('\n').find((line: string) => /^\s+if: /.test(line))
  assert.ok(ifLine, 'the comment job must keep an if: guard')
  const prTest = 'github.event.issue.pull_request != null'
  const association = `contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)`
  assert.ok(ifLine!.includes(prTest), 'the comment path stays limited to pull requests')
  assert.ok(ifLine!.includes(association), 'a stranger comment must not start the actions: write job')
  assert.ok(
    ifLine!.indexOf(prTest) < ifLine!.indexOf(association),
    'the association is tested after the pull-request guard',
  )
  // #1350: the file only answers comments, so no event test is needed; the two
  // events that must publish `review-gate` stay in the other workflow.
  for (const trigger of ['pull_request_review:', 'merge_group:']) {
    assert.ok(workflow.includes(trigger), `review-gate.yml must keep ${trigger}`)
  }
})

test('the workflow keeps a top-level least-privilege permissions block', () => {
  const block = workflow.slice(workflow.indexOf('\npermissions:'), workflow.indexOf('\njobs:'))
  assert.match(block, /contents: read/)
  assert.match(block, /pull-requests: read/)
  assert.match(block, /issues: read/)
  assert.doesNotMatch(block, /actions: write|write-all/, 'the default must stay read-only')
})

test('the review-gate job cannot be skipped on an event that publishes it for a pull request', () => {
  // #1350: the job carries no `if:` at all, because the workflow it lives in no
  // longer answers comments; the required context is not published by an event
  // that could skip it.
  const gate = sections(workflow).get('review-gate')!
  assert.doesNotMatch(gate, /^\s{4}if:/m, 'the required job must not be conditionally skipped')
  assert.doesNotMatch(workflow, /^\s{2}issue_comment:/m, 'no comment trigger in this workflow')
})

test('every checkout in this workflow is pinned to a base ref, never the pull request head', () => {
  const lines = workflow.split('\n')
  let checked = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i]!.includes('uses: actions/checkout@')) continue
    checked += 1
    const indent = lines[i]!.search(/\S/)
    const block = [lines[i]!]
    for (let j = i + 1; j < lines.length; j += 1) {
      const lineIndent = lines[j]!.search(/\S/)
      if (lines[j]!.trim() !== '' && lineIndent <= indent) break
      block.push(lines[j]!)
    }
    const text = block.join('\n')
    assert.match(text, /ref: \$\{\{/, `checkout at line ${i + 1} must pin a ref`)
    assert.match(text, /base\.sha|base_sha|default_branch/, `checkout at line ${i + 1} must pin the base side`)
    assert.doesNotMatch(text, /pull_request\.head/, `checkout at line ${i + 1} must not check out the head`)
  }
  // Two since #1350 moved the comment path (and its checkout) into its own
  // workflow: the gate and the repair path. The floor is asserted so a checkout
  // that loses its ref pin cannot pass by being absent, and the comment path's
  // own checkout is pinned against the default branch in its file.
  assert.ok(checked >= 2, `expected at least two checkouts, found ${checked}`)
  const commentCheckout = commentWorkflow.indexOf('uses: actions/checkout@')
  assert.notEqual(commentCheckout, -1, 'the comment workflow checks the repository out')
  const commentBlock = commentWorkflow.slice(commentCheckout, commentCheckout + 400)
  assert.match(commentBlock, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
    'the comment path reads the default branch, never the pull request head')
  assert.doesNotMatch(commentBlock, /pull_request\.head/, 'the comment path never checks out the head')
})

test('actions: write is granted only to the jobs that re-run a workflow run', () => {
  for (const [name, body] of sections(workflow)) {
    if (name === 'review-gate-repair') assert.match(body, /actions: write/, `${name} needs actions: write`)
    else assert.doesNotMatch(body, /actions: write/, `${name} must not hold actions: write`)
  }
  // #1350: the comment path keeps its own single write scope, in its own file.
  const comment = sections(commentWorkflow)
  assert.match(comment.get('review-gate-comment')!, /actions: write/, 'the comment path still needs actions: write')
})


// --- the mechanical daily release, and why the exemption has to be earned ----

// The shape `node scripts/changelog.mjs release` plus the version bump produce:
// content in CHANGELOG.md and changelog.d/, and nothing but the version fields
// and the image tag elsewhere.
const RELEASE_FILES = [
  { filename: 'CHANGELOG.md', patch: '@@ -1,2 +1,3 @@\n # Changelog\n+\n+## 0.3.0\n' },
  { filename: 'changelog.d/80-daily-release-drive.added.md', patch: '@@ -1 +0,0 @@\n-a fragment\n' },
  { filename: 'package.json', patch: '@@ -2,3 +2,3 @@\n-  "version": "0.2.4",\n+  "version": "0.3.0",\n' },
  { filename: 'package-lock.json', patch: '@@ -1,4 +1,4 @@\n-  "version": "0.2.4",\n+  "version": "0.3.0",\n' },
  { filename: 'docker-compose.yml', patch: '@@ -3,3 +3,3 @@\n-    image: fledge:0.2.4\n+    image: fledge:0.3.0\n' },
]

test('the gate passes a mechanical release PR with no verdict, because the diff is the release shape', async () => {
  const state = initialState()
  // The base is 0.2.4, so the computed next minor - and the only version the
  // exemption accepts - is 0.3.0.
  state.packageVersion = '0.2.4'
  state.files = RELEASE_FILES
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, `a mechanical release PR must not need a PASS: ${result.stderr}`)
    assert.match(result.stdout, /T0 at /)
  })
})

test('the same five files without the release identity stay T3 and need a PASS', async () => {
  const state = initialState()
  state.files = RELEASE_FILES
  state.title = 'feat: rename a thing'
  state.branch = 'dev2/rename'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'the file set alone must never be exempt')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release title on a non-release branch also stays T3', async () => {
  const state = initialState()
  state.files = RELEASE_FILES
  state.title = 'release: v0.3.0'
  state.branch = 'dev2/80-release-driver'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release identity that carries a dependency change stays T3', async () => {
  const state = initialState()
  state.files = [
    ...RELEASE_FILES.filter((file) => file.filename !== 'package.json'),
    {
      filename: 'package.json',
      patch: '@@ -2,4 +2,5 @@\n-  "version": "0.2.4",\n+  "version": "0.3.0",\n+  "dependencies": { "fastify": "^5.12.7" },\n',
    },
  ]
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a self-declared identity must not exempt a dependency change')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release identity whose package.json patch the API omitted stays T3', async () => {
  const state = initialState()
  state.files = [
    ...RELEASE_FILES.filter((file) => file.filename !== 'package.json'),
    { filename: 'package.json' },
  ]
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'an unjudgeable diff fails closed')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release identity that appends a second key on the version line stays T3', async () => {
  // #146 finding 1, the reviewer's own bypass: move the version field to the last
  // line of the object and append a second "scripts" key on that same line. The
  // JSON is valid and last-key-wins, and the unanchored pattern still matched it,
  // so review-gate granted T0 with no PASS while a preinstall script would run.
  const state = initialState()
  state.files = [
    ...RELEASE_FILES.filter((file) => file.filename !== 'package.json'),
    {
      filename: 'package.json',
      patch: '@@ -2,3 +2,3 @@\n-  "version": "0.2.4",\n+  "version": "0.3.0", "scripts": { "preinstall": "node evil.mjs" },\n',
    },
  ]
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'a same-line second key must not earn the exemption')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release identity that bumps to a different version than it names stays T3', async () => {
  const state = initialState()
  state.files = [
    ...RELEASE_FILES.filter((file) => file.filename !== 'package.json'),
    {
      filename: 'package.json',
      patch: '@@ -2,3 +2,3 @@\n-  "version": "0.2.4",\n+  "version": "9.9.9",\n',
    },
  ]
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'the added version must equal the version the identity names')
    assert.match(result.stderr, /no conclusion at /)
  })
})

test('a release identity whose compose image is not fledge:<version> stays T3', async () => {
  const state = initialState()
  state.files = [
    ...RELEASE_FILES.filter((file) => file.filename !== 'docker-compose.yml'),
    {
      filename: 'docker-compose.yml',
      patch: '@@ -3,3 +3,4 @@\n-    image: fledge:0.2.4\n+    image: ghcr.io/someone-else/fledge:v0.3.0\n+    privileged: true\n',
    },
  ]
  state.title = 'release: v0.3.0'
  state.branch = 'release/v0.3.0'
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1, 'the compose image must be exactly fledge:<version>')
    assert.match(result.stderr, /no conclusion at /)
  })
})

// --- hasRan: a PASS lists what it ran, not just its first bullet -------------
//
// The predicate is imported directly. scripts/lib/review-gate.mjs ships no
// declaration file and this issue pins the change to two files, so the specifier
// is a variable: the import stays first-hand and the shape is typed here.
const REVIEW_GATE = '../scripts/lib/review-gate.mjs'
const { hasNotRun, hasRan } = (await import(REVIEW_GATE)) as {
  hasNotRun: (body: string) => boolean
  hasRan: (body: string) => boolean
}

// The #137 verdict verbatim (comment 6742047633 at b334492d): its first Ran:
// bullet is an API call, and the gate called that "no real Ran: command".
const PASS_137 = `Verdict: PASS at b334492dc3d2f78621a502a5e317d329084215b5
Written-by: HugoXK-bot
Posted-by: HugoXK-bot

Ran:
- \`GET /repos/HugoXK/fledge/pulls/137\` - pass: tip \`b334492d…\`, base \`061240ba…\`, 4 files +399/-0, not draft, same-repo head, head unchanged since the request
- \`npm ci\` (npmjs registry override) then \`npm run check\` at the tip - pass: exit 0, oxlint and \`tsc --noEmit\` clean, **333/333 tests**, build ok
- \`tsx --test test/releasePlan.test.ts\` at the tip - pass: 19 tests, 19 pass
- red at the base \`061240ba\` in a detached worktree with only the test file added - \`ERR_MODULE_NOT_FOUND: scripts/release-plan.mjs\`, \`# tests 1 # pass 0 # fail 1\`: module absence, exactly as the body states
- mutation table re-run independently: 11 guards neutralised one at a time in the checked-out module, each restored afterwards - **11/11 caught** (the author's ten plus the \`open-release-pr\` guard, which is not in their table). Worktree left clean.
- \`node scripts/risk-gate.mjs --base origin/main\` - pass: \`risk-tier: T3; basis: docs/autonomous-dev.md\` (matches the body)
- \`node scripts/pr-lint.mjs --pr 137\` at the tip - pass: \`pr-lint: ok (#137, T3, 4 files)\`
- \`node scripts/changelog.mjs check\` and \`node scripts/version.mjs check\` - pass: 28 fragments ok, version 0.2.4 ok
Not run: the workflow that will call the planner (slice B; \`daily-release.yml\` does not exist), a real \`GET /pulls\` response shape, Docker, a live database.

Findings:
Blocking: none. Ruling on the red shape, which is the thing that needed a decision: module absence alone would not be a red test in the sense we require, and if it were the only evidence I would reject it. It is not the evidence. The mutation table is, and I reproduced it myself: every guard has a test that names it, and neutralising any one of them turns the suite red. The PASS stands on that.

1. \`scripts/release-plan.mjs:76-104\` - rule 4 of #80 ("the latest \`ci-ok\` run on \`main\` is green") has no input in the declared shape, so \`shouldRelease\` cannot see it. Slice B must gate it in the workflow before opening the release PR and say so in its body; otherwise a green plan on a red \`main\` opens a release PR.
2. \`scripts/release-plan.d.mts:3-6\` - \`labels: string[]\`, but \`GET /pulls\` returns \`[{ name, color }]\`. The caller must map the names before calling, or the \`enhancement\` half of rule 2 silently never matches. Slice B owns that mapping and must show it.
3. Note, not a finding: the feature regex is case-sensitive by design (\`feat!:\` and \`Feat:\` are not features) while the revert regex is case-insensitive because the issue names both \`revert:\` and \`Revert "\`. Under-counting is the conservative direction and the tests pin it.

The pure-function contract the issue asked for holds: no fs, net, clock or env; the release-PR self-vote is removed after the dedupe; reverts add to \`total\` and never to \`features\`; every ambiguity returns a named reason instead of a guess. PASS at this tip.
`

test('hasRan accepts a block whose command is not the first bullet', () => {
  const body = ['Ran:', '- `GET /repos/o/r/pulls/1` - pass', '- `npm ci && npm run check` - pass', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), true)
})

test('hasRan accepts the real #137 PASS whose first bullet is a GET', () => {
  assert.equal(hasRan(PASS_137), true)
  assert.equal(hasNotRun(PASS_137), true)
})

test('hasRan stays false when no bullet is a command', () => {
  const body = ['Ran:', '- opened the dashboard', '- re-read the job log', '- checked the pull request page', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), false)
})

test('hasRan does not count a CLI word that is only mentioned in prose', () => {
  const body = ['Ran:', '- I did not run npm today', '- checked the npm logs', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), false)
})

test('hasRan counts an unmarked command and a bare $ command', () => {
  assert.equal(hasRan(['Ran:', '- npm ci && npm run check', '', 'Not run: Docker image'].join('\n')), true)
  assert.equal(hasRan(['Ran:', '$ npm run check', '', 'Not run: Docker image'].join('\n')), true)
})

test('hasRan counts a step that begins with an env assignment', () => {
  const body = ['Ran:', '- `TMPDIR=/tmp/x npx tsx --test test/a.test.ts` - pass', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), true)
})

test('hasRan counts several assignments and an env wrapper', () => {
  assert.equal(hasRan(['Ran:', '- A=1 B=2 npm test', '', 'Not run: Docker image'].join('\n')), true)
  assert.equal(hasRan(['Ran:', '- env TMPDIR=/tmp/x node x.mjs', '', 'Not run: Docker image'].join('\n')), true)
  assert.equal(hasRan(['Ran:', '- env -i TMPDIR=/tmp/x node x.mjs', '', 'Not run: Docker image'].join('\n')), true)
})

// #1832: the strip read `env` only as the first token and deleted every
// `-`-leading token without its argument, so `env -u FOO npm test` left `FOO` as
// the first token and `FOO=1 env npm test` never re-examined `env`. Both are real
// runs, so both were false negatives.
test('hasRan counts an env option that takes a value', () => {
  for (const step of [
    '- env -u FOO npm test',
    '- env -u FOO -u BAR npm test',
    '- env -C /tmp npm test',
    '- env --unset FOO npm test',
    '- env --chdir=/tmp npm test',
    '- env -uFOO npm test',
    '- env -- npm test',
    '- env -u FOO -- npm test',
  ]) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), true, step)
  }
})

// `-S/--split-string` is one argument that `env` splits into a fresh argument
// list, so options inside it are honoured: both spellings are the same run.
test('hasRan reads the split string as the command it becomes', () => {
  for (const step of [
    '- env -S "npm test"',
    "- env -S 'npm test'",
    '- env -S npm test',
    '- env --split-string "npm test"',
    '- env -S "-u FOO npm test"',
    '- env -S -u FOO npm test',
    '- env -S "FOO=1 npm test"',
    '- env -S "-- npm test"',
  ]) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), true, step)
  }
})

// `--` ends `env`'s own option parsing: the next word is the command name, so
// `-u` there is a command the shell cannot exec and the suite never ran.
test('hasRan refuses a step that env would fail to exec after --', () => {
  for (const step of ['- env -- -u FOO npm test']) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), false, step)
  }
})

test('hasRan counts an env wrapper after a leading assignment', () => {
  for (const step of [
    '- FOO=1 env npm test',
    '- FOO=1 env -u BAR npm test',
    '- FOO=1 BAR=2 env -C /tmp npx tsx --test test/a.test.ts',
  ]) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), true, step)
  }
})

test('hasRan still refuses prose that only looks like an env step', () => {
  for (const step of [
    '- env',
    '- env -i',
    '- env -u',
    '- X=',
    '- TMPDIR=/tmp/x review-gate',
    '- Note: TMPDIR=/tmp npm test',
    '- --flag=1 npm test',
    '- $(pwd)/npm test',
    '- X=npm test',
  ]) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), false, step)
  }
})

test('hasRan still refuses a step that is only an assignment', () => {
  for (const step of ['- TMPDIR=/tmp/x review-gate', '- FOO=bar', '- X=1', '- env', '- env -i']) {
    assert.equal(hasRan(['Ran:', step, '', 'Not run: Docker image'].join('\n')), false, step)
  }
})

test('hasRan does not read a flag or a substitution as an assignment', () => {
  assert.equal(hasRan(['Ran:', '- --flag=1 npm test', '', 'Not run: Docker image'].join('\n')), false)
  assert.equal(hasRan(['Ran:', '- $(pwd)/npm test', '', 'Not run: Docker image'].join('\n')), false)
})

test('hasRan counts a fenced command', () => {
  const body = ['Ran:', '```', 'npm ci', '```', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), true)
})

test('hasRan does not count a fence that opens with prose', () => {
  const body = ['Ran:', '```', '# I did not run npm today', 'npm was not run', '```', '', 'Not run: Docker image'].join('\n')
  assert.equal(hasRan(body), false)
})

test('hasRan ignores a command after the block boundary', () => {
  const body = ['Ran:', '- opened the page', '', 'Not run: Docker image', '', '- npm ci was not run'].join('\n')
  assert.equal(hasRan(body), false)
})

// The heading boundary (`#141`/`#143` added it, `#160` pins it): a `Ran:` block
// ends at any ATX heading. A heading carries no colon, so the `Not run[:：]`
// alternative cannot catch one, and a bullet under the heading is not something
// the reviewer ran.
test('hasRan ends the block at an ATX heading and its bullet does not count', () => {
  const bodies = [
    ['Ran:', '- opened the dashboard', '', '## Not run', '- npm ci (CI only)'].join('\n'),
    ['Ran:', '- opened the dashboard', '', '### Not run', '- npm ci (CI only)'].join('\n'),
    ['Ran:', '- opened the dashboard', '', '### ', '- npm ci (CI only)'].join('\n'),
    ['Ran:', '- opened the dashboard', '', '#### What I did not run here', '- npm ci (CI only)'].join('\n'),
  ]
  for (const body of bodies) assert.equal(hasRan(body), false, body)
})

// Control: the heading ends the block, it does not erase what came before it.
// Without this the cases above would also pass if `Ran:` stopped counting at all.
test('hasRan still counts a command listed before the heading', () => {
  const body = ['Ran:', '- npm ci', '', '### Not run', '- npm ci (CI only)'].join('\n')
  assert.equal(hasRan(body), true)
})

// Case 7 stays at the gate level: a PASS that lists real commands but no
// `Not run:` line is still rejected. That is `hasNotRun`, which this change does
// not touch, so the case guards the gate rather than the predicate.
test('the gate still requires a Not run: line from a PASS that ran real commands', async () => {
  const state = initialState()
  state.reviews = [{
    body: PASS_BODY.replace('Not run: Docker image', ''),
    state: 'APPROVED',
    submitted_at: '2026-11-09T07:00:00Z',
    user: { login: 'HugoXK-bot' },
    author_association: 'COLLABORATOR',
  }]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /has no Not run: line/)
  })
})


// --- #341: a PASS above the attempt cap still repaints a red that predates it
//
// The cap is right and stays: a planner that ignored `run_attempt` would re-run
// the same failing run on every trigger. What the count cannot tell is "this red
// is older than the standing PASS" from "this run failed after the PASS". The
// blocking red check's own `completed_at` can, and it is the field that only
// moves when the gate job itself re-runs.
const REPAIR_VERDICT_AT = '2026-11-12T02:42:39Z'

function blockingFixture(options: { redAt?: string; runStatus?: string; verdictAt?: string | undefined; verdictRequired?: boolean } = {}) {
  const redAt = options.redAt ?? '2026-11-12T01:28:08Z'
  const red = { id: 11, check_suite: { id: 501 }, name: 'review-gate', status: 'completed', conclusion: 'failure', started_at: redAt, completed_at: redAt }
  const green = { id: 12, check_suite: { id: 502 }, name: 'review-gate', status: 'completed', conclusion: 'success', started_at: '2026-11-12T02:43:11Z', completed_at: '2026-11-12T02:43:11Z' }
  const run = {
    name: 'Review gate',
    path: '.github/workflows/review-gate.yml',
    id: 43127471719,
    status: options.runStatus ?? 'completed',
    run_attempt: 3,
    conclusion: (options.runStatus ?? 'completed') === 'completed' ? 'failure' : null,
    check_suite_id: 501,
    created_at: '2026-11-12T01:20:00Z',
  }
  return {
    expected: 'success' as const,
    checkRuns: [red, green],
    runs: [run],
    jobsFor: () => failedGateJob,
    currentRunId: '900',
    ...(options.verdictAt === undefined && 'verdictAt' in options ? {} : { verdictAt: options.verdictAt ?? REPAIR_VERDICT_AT }),
    ...(options.verdictRequired === undefined ? {} : { verdictRequired: options.verdictRequired }),
  }
}

test('#341: an above-cap run whose red predates the verdict is repainted exactly once', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture())
  assert.equal(plan.action, 'repaint')
  assert.deepEqual(plan.ids, [43127471719], 'exactly one run id, the one whose suite owns the red')
})

test('#341: a red that postdates the verdict blocks and names the run and its attempt', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture({ redAt: '2026-11-12T03:00:00Z' }))
  assert.equal(plan.action, 'blocked')
  assert.deepEqual(plan.ids, [])
  assert.match(plan.reason, /43127471719/, 'the reason names the run')
  assert.match(plan.reason, /attempt 3/, 'and the attempt count')
  assert.match(plan.reason, /a new commit/)
})

test('#341: a red completed at the verdict instant is repaint, so the boundary never drifts into blocked', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture({ redAt: REPAIR_VERDICT_AT }))
  assert.equal(plan.action, 'repaint')
})

test('#341: an attempt still in flight is wait, with no ids and no blocked', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture({ runStatus: 'in_progress' }))
  assert.equal(plan.action, 'wait')
  assert.deepEqual(plan.ids, [])
  assert.match(plan.reason, /43127471719/, 'the reason names the live run')
  assert.doesNotMatch(JSON.stringify(plan), /blocked/)
})

test('#341: a plan without a verdict timestamp fails closed instead of comparing against undefined', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture({ verdictAt: undefined }))
  assert.equal(plan.action, 'blocked')
  assert.deepEqual(plan.ids, [], 'no repaint may be posted on a comparison it cannot make')
})

// --- #1425: a tier with no PASS has no verdict, and that is not a missing input
//
// `review-gate.mjs` answers `ok: true` for T0/T1 without a `verdictAt`, and the
// repair planner treated that legal shape as a caller error ("no verdict
// timestamp was supplied"). The two sources have to be told apart: a caller who
// forgot the timestamp still fails closed with that sentence, while a tier that
// needs no verdict names the state and the one step that can clear it.
test('#1425: a no-PASS tier names the absent verdict instead of a missing timestamp', async () => {
  const { repairPlan } = await import('../scripts/lib/gate-repair.mjs')
  const plan = repairPlan(blockingFixture({ verdictAt: undefined, verdictRequired: false }))
  assert.equal(plan.action, 'blocked', 'the red is still not repainted')
  assert.deepEqual(plan.ids, [], 'no run id reaches the caller\'s rerun loop')
  assert.match(plan.reason, /needs no verdict/, 'the reason says this tier has no standing decision')
  assert.match(plan.reason, /43127471719/, 'and names the run that is stuck')
  assert.match(plan.reason, /attempt 3/)
  assert.match(plan.reason, /a new commit/, 'with the one step that can clear it')
  assert.doesNotMatch(plan.reason, /no verdict timestamp was supplied/, 'a timestamp nobody can supply is not the diagnosis')
})

test('#1425: the T0 gate outcome says no verdict is required, so the planner can read it', async () => {
  const state = initialState()
  state.files = ['docs/deploy.md']
  const outcome = await evaluateGate({ api: fakeGateApi(state), threads: async () => state.threads, repo: 'o/r', policy: JSON.parse(state.policy), prNumber: 7, tier: 'T0' })
  assert.equal(outcome.ok, true, 'a T0 tip still passes without a verdict')
  assert.equal((outcome as { verdictRequired?: boolean }).verdictRequired, false, 'the outcome carries the reason the timestamp is absent')
  assert.equal((outcome as { verdictAt?: string }).verdictAt, undefined, 'and still has no timestamp to compare against')
})

// --- #144: a PASS is not independent when a reviewer identity authored the tip
//
// The gate compared the verdict's `Written-by` to `pr.user.login` and never read
// the commits under the tip. On 2026-11-09 `#104` and `#112` merged that way: the
// PR author was `HugoXK`, the tip's commit was authored by `HugoXK-bot`, and the
// PASS came from `HugoXK-bot` — one shared address resolves both accounts, so the
// old check was satisfied by the author field alone.
function reviewerCommit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sha: SHA,
    author: { login: 'HugoXK-bot' },
    commit: { author: { name: 'HugoXK', email: 'reviewer@example.invalid' } },
    ...overrides,
  }
}

function reviewerPass(login = 'HugoXK-bot'): Record<string, unknown> {
  return { body: PASS_BODY, state: 'APPROVED', submitted_at: '2026-11-09T07:00:00Z', user: { login }, author_association: 'COLLABORATOR' }
}

function shippedPolicy(): string {
  return readFileSync(fileURLToPath(new URL('../.github/agent/review-policy.json', import.meta.url)), 'utf8')
}

test('#144: a PASS at a tip whose commit carries the reviewer login is refused', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  state.commits = [reviewerCommit()]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'a PASS cannot make a reviewer-authored tip independently reviewed')
    assert.match(result.stderr, /authored by reviewer identity hugoxk-bot/)
  })
})

test('#144: an unlinked commit that declares the reviewer name is refused', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  // The address fallback is gone (#1633); the remaining binding for an unlinked
  // commit is a name the base policy already publishes. A reviewer name is still
  // the reviewer identity, so the tip cannot pass.
  state.commits = [reviewerCommit({ author: null, commit: { author: { name: 'HugoXK-bot', email: 'pusher@example.invalid' } } })]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'an unlinked reviewer name must not pass')
    assert.match(result.stderr, /authored by reviewer identity hugoxk-bot/)
  })
})

test('#144: an unreadable commit list fails the gate, it does not pass it', async () => {
  const state = initialState()
  state.author = 'HugoXK'
  state.failPaths = ['/repos/o/r/pulls/7/commits']
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, '"could not read" is never "no reviewer commits"')
    assert.match(result.stderr, /cannot read the pull request commits, so the tip cannot be called independently reviewed/)
  })
})

test('#144: a reviewer-authored commit past the first page is still caught', async () => {
  const state = initialState()
  state.author = 'HugoXK'
  // The helper pages at per_page=100, so a 31-commit list never leaves page 1.
  // Page 1 is full and clean; the reviewer commit is the only entry on page 2.
  const filler = Array.from({ length: 100 }, (_, index) => ({
    sha: `f${index}`,
    author: { login: `dev-${index}` },
    commit: { author: { name: 'Dev', email: `dev${index}@example.com` } },
  }))
  state.commits = [...filler, reviewerCommit()]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'the page-2 commit must be read')
    assert.match(result.stderr, /authored by reviewer identity hugoxk-bot/)
  })
})

test('#144: a normal Dev-authored tip still passes with a reviewer PASS', async () => {
  const state = initialState()
  state.commits = [{ sha: SHA, author: { login: 'HugoXK' }, commit: { author: { name: 'Fledge Platform Dev-3', email: 'dev3@fledge.local' } } }]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /PASS/)
  })
})

test('#1633: a tip commit no account or admitted name can be attributed to is refused', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  // `author` is null (no linked account) and the name is not in `authors`, so no
  // identity in the policy can attribute it: the check fails closed instead of
  // treating "not the reviewer" and "unknown" as the same answer.
  state.commits = [{ sha: SHA, author: null, commit: { author: { name: 'Day Dreamer', email: 'nobody@example.invalid' } } }]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'an unattributable author is never independently reviewed')
    assert.match(result.stderr, /cannot be attributed to an account/)
    assert.match(result.stderr, /cannot make it independently reviewed/)
  })
})

test('#1633: the removed reviewer address no longer turns an unlinked commit into a reviewer commit', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  // The old fallback compared this exact address; shape (b) keeps the binding on
  // an admitted name instead, and a name nobody admitted is refused.
  state.commits = [{ sha: SHA, author: null, commit: { author: { name: 'Day Dreamer', email: 'reviewer@example.invalid' } } }]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /cannot be attributed to an account/)
  })
})

test('#1633: a Dev tip GitHub cannot link keeps passing through its admitted name', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  state.commits = [{ sha: SHA, author: null, commit: { author: { name: 'Fledge Platform Dev-1', email: 'dev1@fledge.invalid' } } }]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /PASS/)
  })
})

test('#1633: a commit that declares a reviewer name without a linked account is still refused', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.author = 'HugoXK'
  state.commits = [{ sha: SHA, author: null, commit: { author: { name: 'HugoXK-bot', email: 'dev1@fledge.invalid' } } }]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0, 'a reviewer name must not slip through the name binding')
    assert.match(result.stderr, /authored by reviewer identity hugoxk-bot/)
  })
})

test('#144: every login named in policy.reviewers is refused, not only requiredPass', async () => {
  const state = initialState()
  state.policy = JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot', 'HugoXK-helper'] })
  state.commits = [reviewerCommit({ author: { login: 'HugoXK-helper' }, commit: { author: { name: 'Helper', email: 'helper@example.com' } } })]
  state.reviews = [reviewerPass()]
  await withFakeGitHub(state, async (env) => {
    const result = await runScript(gateScript, ['--pr', '7'], env)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /authored by reviewer identity hugoxk-helper/)
  })
})

// --- #1581: a T3 seat is a declared `Reviewer:` attestation, not a login -----
//
// The policy can reach two seats through one login (Owner ruling 2026-12-05,
// Chief's option 2), which the merge helper `check-verdict.sh` already counts by
// declared `Reviewer:` name. The fixtures below read the shipped policy file, so
// a policy edit that drifts from the gate is red here.

function t3State(policy = shippedPolicy()): FakeState {
  const state = initialState()
  state.files = ['scripts/lib/risk.mjs']
  state.policy = policy
  state.author = 'Fledge Platform Dev-1'
  return state
}

// #1581: the shipped policy asks for one declared seat, so the two-seat rule is
// exercised through an explicit fixture; the shipped-policy test below pins the
// value the repository actually carries.
const TWO_SEAT_POLICY = JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot'], t3Seats: 2 })

function declaredSeat(seat: string, at: string, login = 'HugoXK-bot', extra = ''): Record<string, unknown> {
  const tail = extra === '' ? '' : `\n${extra}`
  const body = `Verdict: PASS at ${SHA}\nWritten-by: HugoXK-bot\nAuthor: ${seat}\nReviewer: ${seat}${tail}\n\nRan:\n- \`npm run check\` — pass\n\nNot run: Docker image\n`
  return { body, state: 'APPROVED', submitted_at: at, user: { login }, author_association: 'COLLABORATOR' }
}

function undeclaredPass(at: string, login = 'HugoXK-bot'): Record<string, unknown> {
  return { body: TWO_LINE_PASS, state: 'APPROVED', submitted_at: at, user: { login }, author_association: 'COLLABORATOR' }
}

const MIDNIGHT = Date.parse('2026-11-09T09:00:00Z')

test('#1581: the shipped policy asks for one declared seat and cites the Owner ratification', () => {
  const policy = JSON.parse(shippedPolicy()) as { t3Seats?: number; reviewers?: string[]; note?: string }
  assert.equal(policy.t3Seats, 1, 'the shipped policy must ask for the one declared seat the Owner ratified')
  assert.deepEqual(policy.reviewers, ['HugoXK-bot'])
  assert.match(String(policy.note), /distinct declared/)
  assert.match(String(policy.note), /Reviewer:/)
  assert.match(String(policy.note), /7480323201/, 'the note must cite the Owner ratification comment')
  assert.doesNotMatch(String(policy.note), /must not exceed the number of logins/)
  assert.doesNotMatch(String(policy.note), /one account cannot occupy two seats/)
  assert.doesNotMatch(String(policy.note), /proposal \(rejected/)
  assert.doesNotMatch(String(policy.note), /Do not merge this branch/)
})

test('#1581: a T3 tip with one attested seat is refused when the policy asks for two', async () => {
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z')]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'one seat satisfied a two-seat T3 rule')
  assert.equal(outcome.kind, 'verdict')
  assert.match(outcome.message, /T3 needs 2 distinct declared reviewer seats/)
  assert.match(outcome.message, /found 1: fledge reviewer 1/)
})

test('#1581: two attested declared seats from the one admitted login pass a two-seat T3 rule', async () => {
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [
    declaredSeat('Fledge Reviewer 1', '2026-11-09T07:00:00Z'),
    declaredSeat('Fledge Reviewer 2', '2026-11-09T08:00:00Z'),
  ]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, true, `one login cannot hold two declared seats: ${outcome.message}`)
  assert.match(outcome.message, /T3 PASS/)
  assert.doesNotMatch(outcome.message, /policy names 1/)
})

test('#1581: the same declared seat twice is one seat', async () => {
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [
    declaredSeat('Fledge Reviewer 1', '2026-11-09T07:00:00Z'),
    declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z'),
  ]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'two bodies declaring one seat were counted twice')
  assert.match(outcome.message, /found 1: fledge reviewer 1/)
})

test('#1581: an undeclared PASS is one seat for its login, never two', async () => {
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [undeclaredPass('2026-11-09T07:00:00Z'), undeclaredPass('2026-11-09T08:00:00Z')]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'two bodies from one login were counted as two seats without declaring either')
  assert.match(outcome.message, /found 1: hugoxk-bot/)
})

test('#1581: a declared seat paired with an undeclared body is two seats, not a free third', async () => {
  // The declaration names the seat; the undeclared body sits in the login's one
  // implicit seat. Two seats are therefore reachable from one login only by
  // declaring one of them, which is the Owner's ruling and no wider.
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [undeclaredPass('2026-11-09T07:00:00Z'), declaredSeat('Fledge Reviewer 2', '2026-11-09T08:00:00Z')]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, true, outcome.message)
})

test('#1581: a Seat: line adds no seat, and the count comes from the policy file', async () => {
  const state = t3State(JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot'], t3Seats: 3 }))
  state.reviews = [
    declaredSeat('Fledge Reviewer 1', '2026-11-09T07:00:00Z'),
    declaredSeat('Fledge Reviewer 2', '2026-11-09T08:00:00Z', 'HugoXK-bot', 'Seat: 3 of 3 (T3)'),
  ]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'a Seat: line was read as the third seat')
  assert.match(outcome.message, /T3 needs 3 distinct declared reviewer seats/, 'the count must come from the policy, not a constant')
  assert.match(outcome.message, /found 2: fledge reviewer 1, fledge reviewer 2/)
})

test('#1581: a declared seat from a login the policy does not admit counts nothing', async () => {
  const state = t3State(TWO_SEAT_POLICY)
  state.reviews = [
    declaredSeat('Fledge Reviewer 1', '2026-11-09T07:00:00Z', 'HugoXK'),
    declaredSeat('Fledge Reviewer 2', '2026-11-09T08:00:00Z'),
  ]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'a login outside the policy seated a T3')
  assert.match(outcome.message, /found 1: fledge reviewer 2/)
  assert.match(outcome.message, /hugoxk, which the policy does not admit as seat holders/)
})

test('#1581: the pull request author is never its own second seat', async () => {
  const policy = JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot'], seatLogins: ['HugoXK-bot', 'HugoXK'], t3Seats: 2 })
  const state = t3State(policy)
  state.author = 'HugoXK'
  state.reviews = [
    declaredSeat('Fledge Reviewer 1', '2026-11-09T07:00:00Z', 'HugoXK'),
    declaredSeat('Fledge Reviewer 2', '2026-11-09T08:00:00Z'),
  ]
  const outcome = await runGateDirect(state, MIDNIGHT)
  assert.equal(outcome.ok, false, 'the author PASS counted as the second seat')
  assert.match(outcome.message, /found 1: fledge reviewer 2/)
})

test('#1581: a base policy that predates t3Seats keeps one seat and still fails closed', async () => {
  // The key cannot exist on the base of the pull request that adds it, so its
  // absence has to mean the rule the gate already applied — one seat — rather
  // than an unreadable policy. The count stays fail-closed: no PASS, no seat.
  const policy = JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot'] })
  const seated = t3State(policy)
  seated.reviews = [declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z')]
  const seatedOutcome = await runGateDirect(seated, MIDNIGHT)
  assert.equal(seatedOutcome.ok, true, `a legacy policy stopped deciding its T3 tips: ${seatedOutcome.message}`)
  const empty = t3State(policy)
  empty.reviews = []
  const emptyOutcome = await runGateDirect(empty, MIDNIGHT)
  assert.equal(emptyOutcome.ok, false, 'a legacy policy passed a T3 tip with no verdict at all')
})

test('#1581: a seat refusal is a verdict, not an unreadable gate, so the repair plan still sees it', async () => {
  // `scripts/gate-repair.mjs:107` steps aside on kind 'error' or 'hold' and then
  // reports "nothing to do" without re-reading the head. A policy that cannot
  // seat a T3 is a decision about the tip, not a gate that could not be read, so
  // it must carry the ordinary verdict kind — otherwise the freeze is invisible
  // to the repair plan that exists to report it.
  const unreadable = t3State(JSON.stringify({ writers: ['HugoXK', 'HugoXK-bot'], requiredPass: 'HugoXK-bot', reviewers: ['HugoXK-bot'], t3Seats: 'two' }))
  unreadable.reviews = [declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z')]
  const unreadableOutcome = await runGateDirect(unreadable, MIDNIGHT)
  assert.equal(unreadableOutcome.ok, false)
  assert.equal(unreadableOutcome.kind, 'verdict', `an unusable t3Seats must not read as an unreadable gate: ${unreadableOutcome.message}`)
  const short = t3State(TWO_SEAT_POLICY)
  short.reviews = [declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z')]
  const shortOutcome = await runGateDirect(short, MIDNIGHT)
  assert.equal(shortOutcome.ok, false)
  assert.equal(shortOutcome.kind, 'verdict', `a short seat set must not read as an unreadable gate: ${shortOutcome.message}`)
})

test('#1581: a T2 tip still needs one PASS, so the rule is scoped to T3', async () => {
  const state = initialState()
  state.policy = shippedPolicy()
  state.files = ['src/app.ts']
  state.reviews = [declaredSeat('Fledge Reviewer 1', '2026-11-09T08:00:00Z')]
  const outcome = await runGateDirect(state, MIDNIGHT, 'T2')
  assert.equal(outcome.ok, true, outcome.message)
})
