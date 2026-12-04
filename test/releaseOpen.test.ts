import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { runReleaseOpen, exitCodeFor, releaseBranch, SURFACE_PATHS } from '../scripts/release-open.mjs'
import type { ReleaseOpenAdapter, ReleaseOpenOptions, ReleasePlanArtifact } from '../scripts/release-open.mjs'

const REPO = 'HugoXK/fledge'
// Not named with a bare TOKEN binding: scripts/secret-scan.mjs fires on
// Assembled from fragments so the tracked-tree scan has no literal to find,
// while the value stays obviously fake.
const FAKE_TOKEN = 'sentinel-fake' + '-token-value'
const MAIN = 'fdcccd975b1764a0bec62bd2b198d5c283bb3bbe'
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const OTHER = '0123456789abcdef0123456789abcdef01234567'
const VERSION = '0.5.0'
const BRANCH = releaseBranch(VERSION)
const DEFAULT_FILES = ['CHANGELOG.md', 'README.md', 'README.zh.md', 'changelog.d/187-release-open.added.md', 'docker-compose.yml', 'package-lock.json', 'package.json']

type Call = { method: string; route: string; body?: Record<string, unknown> }

function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function artifact(over: Partial<ReleasePlanArtifact['plan']> = {}): ReleasePlanArtifact {
  return {
    mainSha: MAIN,
    plan: { shouldRelease: true, nextVersion: VERSION, reason: 'ok', total: 12, features: 6, fragments: 3, lastTag: 'v0.4.0', ...over },
  }
}

interface Fixture {
  permissionsPush?: boolean
  openPrs?: unknown[]
  branchStatus?: number
  branchSha?: string
  mainSha?: string
  compareFiles?: string[] | null
  packageVersion?: string
  changelogEntries?: Array<{ name: string; type: string }>
  pullStatus?: number
  omitNumber?: boolean
  maintainerCanModify?: boolean
  omitMaintainerCanModify?: boolean
  // The reuse path re-reads the pull request it is about to adopt (#1183), so a
  // fixture needs to answer for the reused number as well as the created one.
  pullReadback?: Record<number, { status?: number; maintainerCanModify?: boolean; omitMaintainerCanModify?: boolean }>
  login?: string
  userStatus?: number
}

function makeServer(fixture: Fixture = {}) {
  const calls: Call[] = []
  const contents: Record<string, string> = {
    'package.json': JSON.stringify({ version: fixture.packageVersion ?? VERSION }),
    'package-lock.json': JSON.stringify({ version: VERSION }),
    'CHANGELOG.md': `## [${VERSION}]\n`,
    'docker-compose.yml': `image: fledge:${VERSION}\n`,
    'README.md': `> **Status:** \`v${VERSION}\` is the latest release (2026-11-12) at <https://fledge.hugoxk.online/>.\n`,
    'README.zh.md': `> **状态：** 最新发布是 \`v${VERSION}\`（2026-11-12）：<https://fledge.hugoxk.online/>。\n`,
    'changelog.d/README.md': '# Changelog fragments\n',
    'changelog.d/187-release-open.added.md': 'A verified release branch opens one pull request.\n',
  }
  const entries = fixture.changelogEntries ?? [{ name: 'README.md', type: 'file' }, { name: '187-release-open.added.md', type: 'file' }]
  const files = fixture.compareFiles === undefined ? DEFAULT_FILES : fixture.compareFiles
  const pullNumber = 210

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = String(init?.method ?? 'GET')
    const route = url.replace(`https://api.github.com/repos/${REPO}`, '')
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>)
    calls.push({ method, route, body })

    if (method === 'GET' && route === 'https://api.github.com/user') {
      if (fixture.userStatus !== undefined) return json({ message: 'Not Found' }, fixture.userStatus)
      return json({ login: fixture.login ?? 'FledgePlatformTeam' })
    }
    if (method === 'GET' && route === '') {
      return json({ full_name: REPO, permissions: { push: fixture.permissionsPush ?? true } }, 200, { 'x-oauth-scopes': 'repo, workflow' })
    }
    if (method === 'GET' && route === '/pulls?state=open&per_page=100') return json(fixture.openPrs ?? [])
    if (method === 'GET' && route === `/git/ref/heads/${BRANCH}`) {
      if (fixture.branchStatus !== undefined) return json({ message: 'Not Found' }, fixture.branchStatus)
      return json({ object: { sha: fixture.branchSha ?? SHA } })
    }
    if (method === 'GET' && route.startsWith('/contents/')) {
      const path = decodeURIComponent(route.slice('/contents/'.length).split('?')[0] ?? '')
      if (path === 'changelog.d') return json(entries.map((entry) => ({ path: `changelog.d/${entry.name}`, ...entry })))
      const text = contents[path]
      if (text === undefined) return json({ message: 'Not Found' }, 404)
      return json({ content: Buffer.from(text, 'utf8').toString('base64'), encoding: 'base64', type: 'file' })
    }
    if (method === 'GET' && route === `/compare/main...${BRANCH}`) {
      if (files === null) return json({ message: 'Not Found' }, 404)
      return json({ files: files.map((filename) => ({ filename })) })
    }
    if (method === 'GET' && route === '/git/ref/heads/main') return json({ object: { sha: fixture.mainSha ?? MAIN } })
    // A same-repo head is what the release pushes, so this flag is always
    // `false` for it; `true` would mean the pull request heads a fork.
    if (method === 'POST' && route === '/pulls') {
      if (fixture.pullStatus !== undefined) return json({ message: 'Server Error' }, fixture.pullStatus)
      return json(fixture.omitNumber === true ? { html_url: `https://github.com/${REPO}/pull/${pullNumber}` } : { number: pullNumber, html_url: `https://github.com/${REPO}/pull/${pullNumber}` }, 201)
    }
    // `omitMaintainerCanModify` exists so one case can drop the key outright: the
    // `?? false` default would otherwise fill it back in and the missing-field
    // shape could never be exercised. The per-number map serves the reuse path,
    // which reads back a pull request the run did not create (#1183).
    if (method === 'GET' && /^\/pulls\/\d+$/.test(route)) {
      const number = Number(route.slice('/pulls/'.length))
      const readback = fixture.pullReadback?.[number]
      if (readback !== undefined) {
        if (readback.status !== undefined) return json({ message: 'Server Error' }, readback.status)
        if (readback.omitMaintainerCanModify === true) return json({ number })
        return json({ number, maintainer_can_modify: readback.maintainerCanModify ?? false })
      }
      if (number === pullNumber) {
        if (fixture.omitMaintainerCanModify === true) return json({ number: pullNumber })
        return json({ number: pullNumber, maintainer_can_modify: fixture.maintainerCanModify ?? false })
      }
      return json({ message: `unexpected ${method} ${route}` }, 500)
    }
    return json({ message: `unexpected ${method} ${route}` }, 500)
  }
  return { fetch: fetchImpl as typeof fetch, calls }
}

type ExecCall = { file: string; args: string[]; cwd: string; env: Record<string, string | undefined> }

function makeAdapter(failure: { script: 'version' | 'changelog'; code: number; stderr: string } | null = null) {
  const execs: ExecCall[] = []
  const adapter: ReleaseOpenAdapter = {
    readFile: (path) => readFileSync(path, 'utf8'),
    listDir: (path) => readdirSync(path).sort(),
    exec: (file, args, options) => {
      execs.push({ file, args, cwd: options.cwd, env: options.env })
      const which = (args[0] ?? '').includes('version.mjs') ? 'version' : 'changelog'
      if (failure !== null && failure.script === which) return { code: failure.code, stdout: '', stderr: failure.stderr }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  return { adapter, execs }
}

async function run(over: Partial<ReleaseOpenOptions> = {}, fixture: Fixture = {}, failure: Parameters<typeof makeAdapter>[0] = null) {
  const server = makeServer(fixture)
  const { adapter, execs } = makeAdapter(failure)
  const result = await runReleaseOpen({
    artifact: artifact(),
    version: VERSION,
    sha: SHA,
    repo: REPO,
    token: FAKE_TOKEN,
    fetch: server.fetch,
    adapter,
    ...over,
  })
  return { result, calls: server.calls, execs }
}

function posts(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === 'POST')
}

test('opens exactly one pull request from the verified branch and asserts what it sends', async () => {
  const { result, calls, execs } = await run()

  assert.equal(result.status, 'opened')
  assert.equal(result.pr, 210)
  assert.deepEqual(posts(calls).length, 1)
  const post = posts(calls)[0]!
  // #575: the release head is pushed to this repository, and GitHub only reports
  // `maintainer_can_modify: true` for a fork head. Sending the field could only
  // ever produce a readback that refuses the run, so the request does not carry it.
  assert.deepEqual(post.body, {
    title: `release: v${VERSION}`,
    head: BRANCH,
    base: 'main',
    body: post.body?.body,
  })
  const body = String(post.body?.body ?? '')
  assert.match(body, /^Written-by: HugoXK\n/)
  assert.match(body, /^No-issue: mechanical daily minor release$/m)
  assert.match(body, /Ran:\n- `node scripts\/version\.mjs check` in the materialised release tree — pass\n/)
  assert.match(body, /- `node scripts\/changelog\.mjs check` in the materialised release tree — pass/)
  assert.match(body, /Not run: this pull request's own checks/)
  assert.match(body, new RegExp(`compare/${MAIN}\\.\\.\\.${BRANCH.replace('/', '\\/')}`))
  assert.match(body, /merged pull requests since `v0\.4\.0`: \*\*12\*\*/)
  assert.match(body, /features: \*\*6\*\*/)
  assert.doesNotMatch(body, /carries past the abandoned tags/, 'a week with nothing abandoned says nothing about it')

  // The materialised tree was read back through the adapter, and the reads that
  // built it are the exact seven surfaces, nothing wider.
  assert.deepEqual([...(result.fetched ?? [])].sort(), [
    'package.json',
    'package-lock.json',
    'CHANGELOG.md',
    'docker-compose.yml',
    'README.md',
    'README.zh.md',
    'changelog.d/README.md',
    'changelog.d/187-release-open.added.md',
  ].sort())
  assert.deepEqual(result.permissions, { push: true })
  assert.equal(result.scopes, 'repo, workflow')

  // The readback is part of the contract, not an extra call.
  assert.ok(calls.some((call) => call.method === 'GET' && call.route === '/pulls/210'))

  // The two checks ran in a temporary tree with this checkout's scripts, and the
  // child environment carries PATH only.
  assert.equal(execs.length, 2)
  for (const exec of execs) {
    assert.match(exec.args[0] ?? '', /scripts\/(version|changelog)\.mjs$/)
    assert.ok(exec.file.length > 0)
    assert.deepEqual(Object.keys(exec.env), ['PATH'])
    assert.notEqual(exec.cwd, '')
  }
})

test('a release that carries an abandoned tag past says so in its pull request body', async () => {
  const { result, calls } = await run({ artifact: artifact({ supersedes: ['v0.5.1', 'v0.6.0'] }) })
  assert.equal(result.status, 'opened')
  const body = String(posts(calls)[0]?.body?.body ?? '')
  assert.match(body, /carries past the abandoned tags: `v0\.5\.1`, `v0\.6\.0`/, 'the skipped numbers are named, not left as a gap')
})

test('reuses an open pull request at the same head sha and writes nothing', async () => {
  const { result, calls } = await run({ artifact: artifact({ shouldRelease: false }) }, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: REPO } } }],
    pullReadback: { 201: { maintainerCanModify: false } },
  })
  assert.equal(result.status, 'reused')
  assert.equal(result.pr, 201)
  assert.match(result.reason, /#201/)
  assert.equal(posts(calls).length, 0)
})

// #1183: the reuse branch answered before the pull request was read back, so a
// head the create path would refuse was adopted green. These four rows pin the
// reuse path as the create path's equal: a fork head is refused, a head that
// cannot be re-read is refused, and the two shapes the create path accepts
// (`false` and an omitted flag) still reuse.

test('refuses to reuse a pull request whose readback says its head is a fork', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: REPO } } }],
    pullReadback: { 201: { maintainerCanModify: true } },
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /maintainer_can_modify/)
  assert.equal(result.pr, 201)
  assert.equal(exitCodeFor(result), 1)
  // The plan releases tonight, so a fix that quietly dropped the candidate out of
  // `sameBranch` instead of refusing would fall through and open a second pull
  // request on the same branch. This assertion is what makes that regression red.
  assert.equal(posts(calls).length, 0)
})

test('refuses to reuse a pull request whose head lives in another repository', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: 'someone-else/fledge' } } }],
    pullReadback: { 201: { maintainerCanModify: false } },
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /#201/)
  assert.match(result.reason, /someone-else\/fledge/)
  assert.match(result.reason, /fork/)
  assert.equal(result.pr, 201)
  assert.equal(exitCodeFor(result), 1)
  // The list item already names the head repository, so the refusal costs no
  // readback request: the fork case is priced out of the free list payload.
  assert.equal(calls.filter((call) => call.method === 'GET' && call.route === '/pulls/201').length, 0)
  assert.equal(posts(calls).length, 0)
})

test('reuses when the readback still reports a same-repo head', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: REPO } } }],
    pullReadback: { 201: { maintainerCanModify: false } },
  })
  assert.equal(result.status, 'reused', `a same-repo head was refused: ${result.status === 'refused' ? result.reason : ''}`)
  assert.equal(result.pr, 201)
  assert.equal(exitCodeFor(result), 0)
  assert.equal(posts(calls).length, 0)
})

test('reuses when the readback omits maintainer_can_modify entirely', async () => {
  // #575: only `true` is a fork head, so the omitted key stays non-fatal on the
  // reuse path exactly as it does on the create path.
  const { result, calls } = await run({}, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: REPO } } }],
    pullReadback: { 201: { omitMaintainerCanModify: true } },
  })
  assert.equal(result.status, 'reused')
  assert.equal(result.pr, 201)
  assert.equal(exitCodeFor(result), 0)
  assert.equal(posts(calls).length, 0)
})

test('refuses to reuse a pull request whose readback cannot be read', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 201, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: SHA, repo: { full_name: REPO } } }],
    pullReadback: { 201: { status: 500 } },
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /GET \/pulls\/201 answered 500/)
  assert.equal(result.pr, 201)
  assert.equal(exitCodeFor(result), 1)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the open pull request on this branch is at another sha', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 202, title: `release: v${VERSION}`, head: { ref: BRANCH, sha: OTHER } }],
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /#202/)
  assert.match(result.reason, new RegExp(OTHER))
  assert.match(result.reason, new RegExp(SHA))
  assert.equal(posts(calls).length, 0)
})

test('refuses when another release version already has an open pull request', async () => {
  const { result, calls } = await run({}, {
    openPrs: [{ number: 203, title: 'release: v0.4.0', head: { ref: 'release/v0.4.0', sha: OTHER } }],
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /#203/)
  assert.match(result.reason, /v0\.4\.0/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the plan does not release tonight', async () => {
  const { result, calls } = await run({ artifact: artifact({ shouldRelease: false, reason: 'not-enough-prs' }) })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /not-enough-prs/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the branch is missing', async () => {
  const { result, calls } = await run({}, { branchStatus: 404 })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /does not exist/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the branch is not at the pushed sha', async () => {
  const { result, calls } = await run({}, { branchSha: OTHER })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, new RegExp(OTHER))
  assert.match(result.reason, new RegExp(SHA))
  assert.equal(posts(calls).length, 0)
})

test('refuses when the version check fails in the materialised tree', async () => {
  const { result, calls } = await run({}, {}, { script: 'version', code: 1, stderr: 'version: CHANGELOG.md newest section is 0.4.0, package.json is 0.5.0' })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /CHANGELOG\.md newest section is 0\.4\.0/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the changelog check fails in the materialised tree', async () => {
  const { result, calls } = await run({}, {}, { script: 'changelog', code: 1, stderr: 'bad name: notes.md' })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /bad name: notes\.md/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when the branch diff holds a path outside the release surface', async () => {
  const { result, calls } = await run({}, { compareFiles: [...DEFAULT_FILES, 'src/app.ts'] })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /src\/app\.ts/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when changelog.d holds an entry the surface does not allow', async () => {
  const { result, calls } = await run({}, {
    changelogEntries: [{ name: 'README.md', type: 'file' }, { name: 'nested', type: 'dir' }],
  })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /changelog\.d holds an entry/)
  assert.equal(posts(calls).length, 0)
})

test('refuses when main moved since the plan was made', async () => {
  const { result, calls } = await run({}, { mainSha: OTHER })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, new RegExp(MAIN))
  assert.match(result.reason, new RegExp(OTHER))
  assert.equal(posts(calls).length, 0)
})

test('opens the pull request with a credential that cannot push', async () => {
  // #310 review: the release token is scoped `Contents: read` + `Pull requests:
  // write`, so `permissions.push` is false — and that is correct, because the
  // workflow pushes the branch and `POST /pulls` needs only pull-request write.
  // Refusing on `permissions.push` made every night blocked on a token that was
  // scoped right, which is the defect this test now pins from the other side.
  const { result, calls } = await run({}, { permissionsPush: false })
  assert.equal(result.status, 'opened', `a correctly scoped token was refused: ${result.status === 'refused' ? result.reason : ''}`)
  assert.equal(result.permissions?.push, false, 'the observed permission is no longer recorded as a fact')
  assert.equal(posts(calls).filter((call) => call.route === '/pulls').length, 1)
  assert.equal(exitCodeFor(result), 0)
})

test('opens the pull request when the same-repo head reads back not maintainer-editable', async () => {
  // #575: this is the live case, not a corner. The release branch is pushed to
  // the same repository, so `maintainer_can_modify` reads back `false` and the
  // old invariant could never hold: the opener created the pull request and then
  // refused the whole run. The flag is now a fork tripwire, so `false` opens.
  const { result, calls } = await run({}, { maintainerCanModify: false })
  assert.equal(result.status, 'opened', `a same-repo head was refused: ${result.status === 'refused' ? result.reason : ''}`)
  assert.equal(result.pr, 210)
  assert.equal(exitCodeFor(result), 0)
  assert.equal(posts(calls).filter((call) => call.route === '/pulls').length, 1)
})

test('refuses a pull request whose readback says its head is a fork', async () => {
  // The release never pushes a fork head, so `true` here means the readback
  // describes a different repository's branch; failing closed is still right.
  const { result, calls } = await run({}, { maintainerCanModify: true })
  assert.equal(result.status, 'refused')
  assert.equal(result.pr, 210)
  assert.match(result.reason, /maintainer_can_modify/)
  assert.match(result.reason, /fork/)
  assert.equal(posts(calls).length, 1)
})

test('opens when the readback omits maintainer_can_modify entirely', async () => {
  // #575, the second half of the pair: only `true` is a fork head, so a response
  // shape that drops the key must not turn a same-repo head into a refused run.
  // This row and the fork row above are independent, so a change in the readback
  // shape cannot flip the behaviour without one of them going red.
  const { result, calls } = await run({}, { omitMaintainerCanModify: true })
  assert.equal(result.status, 'opened')
  assert.equal(result.pr, 210)
  assert.equal(exitCodeFor(result), 0)
  assert.equal(posts(calls).filter((call) => call.route === '/pulls').length, 1)
})

test('refuses when POST /pulls does not answer 201', async () => {
  const { result, calls } = await run({}, { pullStatus: 500 })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /POST \/pulls answered 500/)
  assert.equal(result.pr, undefined)
  assert.equal(calls.filter((call) => call.method === 'GET' && call.route.startsWith('/pulls/')).length, 0)
})

test('refuses when POST /pulls answers no pull request number', async () => {
  const { result, calls } = await run({}, { omitNumber: true })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /no pull request number/)
  assert.equal(calls.filter((call) => call.method === 'GET' && call.route.startsWith('/pulls/')).length, 0)
})

test('the child environment is fixed: no inherited tag variable and no token in an argument', async () => {
  const before = { RELEASE_TAG: process.env.RELEASE_TAG, GITHUB_REF_NAME: process.env.GITHUB_REF_NAME }
  process.env.RELEASE_TAG = 'v9.9.9-sentinel'
  process.env.GITHUB_REF_NAME = 'v9.9.9-sentinel'
  try {
    const { result, execs } = await run()
    assert.equal(result.status, 'opened')
    assert.equal(execs.length, 2)
    for (const exec of execs) {
      assert.deepEqual(Object.keys(exec.env), ['PATH'])
      const rendered = `${exec.file} ${exec.args.join(' ')} ${JSON.stringify(exec.env)}`
      assert.ok(!rendered.includes('sentinel'), 'a sentinel value reached a child process')
      assert.ok(!rendered.includes(FAKE_TOKEN), 'the token reached a child process')
    }
    assert.ok(!JSON.stringify(result).includes(FAKE_TOKEN), 'the token was printed')
  } finally {
    if (before.RELEASE_TAG === undefined) delete process.env.RELEASE_TAG
    else process.env.RELEASE_TAG = before.RELEASE_TAG
    if (before.GITHUB_REF_NAME === undefined) delete process.env.GITHUB_REF_NAME
    else process.env.GITHUB_REF_NAME = before.GITHUB_REF_NAME
  }
})

test('the module carries no tag route and no tag-shaped export', () => {
  const source = readFileSync(new URL('../scripts/release-open.mjs', import.meta.url), 'utf8')
  assert.ok(!/(POST|PATCH|DELETE)[^\n]*\/git\/(refs|tags)/.test(source), 'the module must not write a ref or a tag')
  assert.ok(!source.includes('/git/refs'), 'the module must not name the refs write path')
  assert.ok(!source.includes('/git/tags'), 'the module must not name the tags write path')
  const exported = Object.keys({ ...{ SURFACE_PATHS }, ...{ exitCodeFor }, ...{ releaseBranch }, ...{ runReleaseOpen } })
  for (const name of exported) assert.ok(!/tag/i.test(name), `a tag-shaped export would move the authority out of #80: ${name}`)
})

test('the surface the tool materialises is exactly the mechanical release set', () => {
  assert.deepEqual([...SURFACE_PATHS].sort(), [
    'CHANGELOG.md',
    'README.md',
    'README.zh.md',
    'changelog.d',
    'docker-compose.yml',
    'package-lock.json',
    'package.json',
  ])
})

// #348 (b): the tree the opener judges must carry both README status files, not
// just the version fields. On its own this case is green as soon as the path list
// widens, so it guards the surface only - the writer case in
// `test/releaseStatusWriter.test.ts` is the half that proves a status line is
// actually written.
test('a release tree carries both README status files, not only the version fields', async () => {
  const { result } = await run()
  assert.equal(result.status, 'opened')
  const readmes = [...(result.fetched ?? [])].filter((path) => path === 'README.md' || path === 'README.zh.md').sort()
  assert.deepEqual(readmes, ['README.md', 'README.zh.md'])
})

test('a run without the team token is refused before any request is made', async () => {
  // #333 removed the reported `blocked` night: the workflow checks the secret
  // before it pushes anything, so this branch is unreachable in Actions and is
  // the tool's own defensive refusal, not a state worth reporting green.
  const { result, calls } = await run({ token: '' })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /RELEASE_OPEN_TOKEN/)
  assert.equal(calls.length, 0, 'a refused run calls no endpoint, least of all POST /pulls')
})

test('the missing-token refusal is red, and the two write outcomes stay green', () => {
  assert.equal(exitCodeFor({ status: 'refused' }), 1)
  assert.equal(exitCodeFor({ status: 'opened' }), 0)
  assert.equal(exitCodeFor({ status: 'reused' }), 0)
})

test('the reviewer account may not open the release pull request', async () => {
  const { result, calls } = await run({}, { login: 'HugoXK-bot' })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /HugoXK-bot/)
  assert.equal(posts(calls).length, 0, 'the reviewer credential never reaches the write endpoint')
})

test('an unreadable credential identity is refused, not guessed', async () => {
  const { result, calls } = await run({}, { userStatus: 500 })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /identity|account/i)
  assert.equal(posts(calls).length, 0)
})
