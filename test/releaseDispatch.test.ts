import test from 'node:test'
import assert from 'node:assert/strict'
import { planRelease } from '../scripts/release-plan.mjs'
import { latestTagOf, previewRelease, previewAndDispatch } from '../src/lib/releaseDispatch.js'
import type { ReleaseDispatchOptions } from '../src/lib/releaseDispatch.js'

const MAIN = 'a'.repeat(40)
const TAG_SHA = 'b'.repeat(40)
const base64 = (value: string): string => Buffer.from(value).toString('base64')
const TAG_TIME = '2026-11-16T01:20:00Z'

interface Merge { number: number; title: string; labels: Array<{ name: string }>; merged_at: string }

// Per-endpoint malformed responses for the shapes previewRelease consumes.
interface BadPayloads {
  main?: unknown
  refs?: unknown
  latest?: unknown
  checks?: unknown
  openPulls?: unknown
  closedPulls?: unknown
}

// One entry per merged pull request, the shape `GET /pulls?state=closed` answers.
function mergeFixture(titles: string[], labelled: string[] = []): Merge[] {
  return titles.map((title, index) => ({
    number: index + 1,
    title,
    labels: labelled.includes(title) ? [{ name: 'enhancement' }] : [],
    merged_at: '2026-11-16T02:00:00Z',
  }))
}

const DEFAULT_MERGES: Merge[] = mergeFixture([
  'fix(a): one (#1)',
  'fix(b): two (#2)',
  'fix(c): three (#3)',
  'fix(d): four (#4)',
  'fix(e): five (#5)',
  'fix(f): six (#6)',
  'feat(a): one (#7)',
  'feat(b): two (#8)',
  'feat(c): three (#9)',
  'feat(d): four (#10)',
  'feat(e): five (#11)',
  'docs: one (#12)',
])

// The preview asks for page 1 first and stops on an empty page, so the fixture
// answers everything on page 1.
function pageOf(url: string, rows: Merge[]): Merge[] {
  const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? '1')
  return page === 1 ? rows : []
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function fakeFetch(overrides: { ci?: string; pulls?: unknown[]; merges?: Merge[]; fragments?: number | null; tags?: string[]; packageContent?: string; refuseAt?: string; bad?: BadPayloads } = {}): { fetch: typeof globalThis.fetch; calls: Array<{ url: string; method: string; body: string }> } {
  const calls: Array<{ url: string; method: string; body: string }> = []
  const bad = overrides.bad ?? {}
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push({ url, method: String(init?.method ?? 'GET'), body: String(init?.body ?? '') })
    // A fine-grained token with only Actions: write answers 403 with this body;
    // the message under test must not lean on GitHub's wording.
    if (overrides.refuseAt !== undefined && url.includes(overrides.refuseAt)) {
      return json({ message: 'Resource not accessible by personal access token' }, 403)
    }
    if (url.endsWith('/repos/o/r/commits/main')) return json('main' in bad ? bad.main : { sha: MAIN, commit: { committer: { date: '2026-11-16T07:00:00Z' } } })
    if (url.endsWith('/repos/o/r/git/matching-refs/tags/v')) return json('refs' in bad ? bad.refs : (overrides.tags ?? ['v0.4.0']).map((tag) => ({ ref: `refs/tags/${tag}` })))
    if (url.endsWith('/repos/o/r/commits/v0.4.0')) return json('latest' in bad ? bad.latest : { sha: TAG_SHA, commit: { committer: { date: TAG_TIME } } })
    // The old counting path reads the compare range, whose commit messages are
    // the merged pull requests' titles; the fix reads the merged pull requests
    // themselves.
    if (url.includes('/repos/o/r/compare/v0.4.0...')) {
      const messages = (overrides.merges ?? DEFAULT_MERGES).map((merge) => merge.title)
      return json({ total_commits: messages.length, commits: messages.map((message, index) => ({ sha: (index + 1).toString(16).padStart(40, '0'), commit: { message } })) })
    }
    if (url.includes('/repos/o/r/pulls?state=closed')) return json('closedPulls' in bad ? bad.closedPulls : pageOf(url, overrides.merges ?? DEFAULT_MERGES))
    if (url.includes('/repos/o/r/contents/package.json')) return json({ encoding: 'base64', content: base64(overrides.packageContent ?? JSON.stringify({ version: '0.4.0' })) })
    if (url.includes('/repos/o/r/contents/changelog.d')) {
      if (overrides.fragments === null) return json({ message: 'not a directory' })
      const count = overrides.fragments ?? 2
      return json(Array.from({ length: count }, (_, index) => ({ name: `f${index}.fixed.md`, type: 'file' })).concat([{ name: 'README.md', type: 'file' }]))
    }
    if (url.includes('/repos/o/r/commits/') && url.includes('/check-runs')) {
      return json('checks' in bad ? bad.checks : { check_runs: [{ id: 3, name: 'ci-ok', status: 'completed', conclusion: overrides.ci ?? 'success' }] })
    }
    if (url.includes('/repos/o/r/pulls?state=open')) return json('openPulls' in bad ? bad.openPulls : overrides.pulls ?? [])
    if (url.includes('/repos/o/r/git/ref/heads/release/')) return new Response('', { status: 404 })
    if (url.includes('/repos/o/r/actions/workflows/daily-release.yml/dispatches')) return new Response('', { status: 202 })
    throw new Error(`unexpected fetch ${url}`)
  }
  return { fetch: fetcher as typeof globalThis.fetch, calls }
}

function options(fetch: typeof globalThis.fetch): ReleaseDispatchOptions {
  return {
    fetch,
    token: 'test-token',
    repo: 'o/r',
    workflow: 'daily-release.yml',
    ref: 'main',
    now: Date.parse('2026-11-16T07:30:00Z'),
  }
}

test('picks the highest semver tag', () => {
  assert.equal(latestTagOf(['v0.9.0', 'v0.10.0', 'not-a-tag', 'v0.3.9']), 'v0.10.0')
})

// #985: the one-click action is enabled "only when the normal rule is met", so
// the preview has to decide with `planRelease` itself. It used to count commit
// messages of its own: `feature: …` was "other" even though the planner's own
// test pins it as a feature, and the `enhancement` label was never read at all.
// Each row feeds one fixture through both readers; a test that only asserted the
// preview's own numbers would stay green and prove nothing.
test('the preview decides with the planner rule, not with its own commit counts', async () => {
  const rows = [
    {
      name: 'feature: titles and an enhancement label reach the rule',
      titles: [
        'feature: daily release',
        'feature(api): expose the plan',
        'feat(ui): stack the job table',
        'feat: another one',
        'docs: rewrite the guide',
        'fix: a',
        'fix: b',
        'fix: c',
        'fix: d',
        'fix: e',
      ],
      labelled: ['docs: rewrite the guide'],
      shouldRelease: true,
    },
    {
      name: 'nine merges are short of the ten the rule counts',
      titles: ['feat: a', 'feat: b', 'feat: c', 'feat: d', 'feat: e', 'fix: a', 'fix: b', 'fix: c', 'fix: d'],
      labelled: [],
      shouldRelease: false,
    },
    {
      name: 'ten merges with four features are short of five',
      titles: ['feat: a', 'feat: b', 'feat: c', 'docs: rewrite the guide', 'fix: a', 'fix: b', 'fix: c', 'fix: d', 'fix: e', 'fix: f'],
      labelled: ['docs: rewrite the guide'],
      shouldRelease: false,
    },
  ] as const

  for (const row of rows) {
    const merges = mergeFixture([...row.titles], [...row.labelled])
    const preview = await previewRelease(options(fakeFetch({ merges }).fetch))
    const plan = planRelease({
      lastTag: 'v0.4.0',
      packageVersion: '0.4.0',
      prs: merges.map((merge) => ({
        number: merge.number,
        title: merge.title,
        labels: merge.labels.map((label) => label.name),
        mergedAt: merge.merged_at,
      })),
      fragments: 2,
      openReleasePr: false,
      existingTags: ['v0.4.0'],
      lastTagCommittedAt: TAG_TIME,
      releaseAt: '2026-11-16T07:30:00Z',
    })
    assert.equal(plan.shouldRelease, row.shouldRelease, `${row.name}: the fixture is what the row claims`)
    assert.equal(preview.eligible, plan.shouldRelease, `${row.name}: the button and the night agree`)
    assert.equal(preview.features, plan.features, `${row.name}: the feature count is the rule's`)
    assert.equal(preview.aheadMerges, plan.total, `${row.name}: the merge count is the rule's`)
  }
})

test('preview reads the current state and is eligible when the rule is met', async () => {
  const fake = fakeFetch()
  const preview = await previewRelease(options(fake.fetch))
  assert.equal(preview.mainSha, MAIN)
  assert.equal(preview.latestTag, 'v0.4.0')
  assert.equal(preview.nextVersion, '0.4.1')
  assert.equal(preview.aheadMerges, 12)
  assert.equal(preview.features, 5)
  assert.equal(preview.fragments, 2)
  assert.equal(preview.ciOk, 'success')
  assert.equal(preview.openReleasePr, null)
  assert.equal(preview.eligible, true)
  assert.equal(preview.reason, '')
})

test('preview names the real blocker when a release is not eligible', async () => {
  const fake = fakeFetch({ ci: 'failure' })
  const preview = await previewRelease(options(fake.fetch))
  assert.equal(preview.eligible, false)
  assert.match(preview.reason, /ci-ok-failure/)
})

test('a release PR, missing fragments or an existing tag each block the action', async () => {
  const open = fakeFetch({ pulls: [{ number: 9, title: 'release: v0.4.1', html_url: 'https://github.com/o/r/pull/9', head: { sha: 'c'.repeat(40), ref: 'release/v0.4.1' } }] })
  assert.match((await previewRelease(options(open.fetch))).reason, /open-release-pr/)
  const empty = fakeFetch({ fragments: 0 })
  assert.match((await previewRelease(options(empty.fetch))).reason, /no-fragments/)
})

test('preview handles an unreadable package, no tag and a non-directory fragment listing', async () => {
  const noTag = await previewRelease(options(fakeFetch({ tags: [] }).fetch))
  assert.equal(noTag.nextVersion, '0.5.0')
  assert.match(noTag.reason, /main-is-release/)
  const badPackage = await previewRelease(options(fakeFetch({ packageContent: 'not-json' }).fetch))
  assert.equal(badPackage.packageVersion, '')
  assert.match(badPackage.reason, /package-version-unreadable/)
  const noFragments = await previewRelease(options(fakeFetch({ fragments: null }).fetch))
  assert.equal(noFragments.fragments, 0)
  assert.match(noFragments.reason, /no-fragments/)
})

// #908: the documented credential was "Actions: write only", so the first
// preview read answered 403 and the page showed a bare status. Each refused read
// has to name the scope an operator must add, not echo GitHub's wording.
test('a refused preview read names the permission the release token is missing', async () => {
  const cases = [
    ['/repos/o/r/commits/main', 'Contents: read'],
    ['/repos/o/r/contents/package.json', 'Contents: read'],
    ['/check-runs', 'Checks: read'],
    ['/repos/o/r/pulls?state=open', 'Pull requests: read'],
    ['/git/ref/heads/release/', 'Contents: read'],
  ] as const
  for (const [refuseAt, scope] of cases) {
    const error = await previewRelease(options(fakeFetch({ refuseAt }).fetch)).then(
      () => null,
      (reason: unknown) => reason,
    )
    assert.ok(error instanceof Error, `${refuseAt} must fail the preview`)
    const message = error.message
    assert.match(message, /403/, `${refuseAt} keeps the status: ${message}`)
    assert.ok(message.includes(scope), `${refuseAt} names "${scope}": ${message}`)
    assert.match(message, /RELEASE_DISPATCH_TOKEN/, `${refuseAt} names the setting to change: ${message}`)
    assert.match(message, /o\/r/, `${refuseAt} names the repository: ${message}`)
    assert.doesNotMatch(message, /Resource not accessible/, `${refuseAt} does not echo the GitHub body: ${message}`)
  }
})

test('previewAndDispatch posts dry_run=false only after a fresh eligible preview', async () => {
  const fake = fakeFetch()
  const { preview, result } = await previewAndDispatch(options(fake.fetch))
  assert.equal(preview.nextVersion, '0.4.1')
  assert.equal(result.ok, true)
  const dispatch = fake.calls.find((call) => call.url.includes('/actions/workflows/daily-release.yml/dispatches'))
  assert.ok(dispatch, 'the dispatch request was made')
  assert.equal(dispatch?.method, 'POST')
  assert.deepEqual(JSON.parse(dispatch?.body ?? '{}'), { ref: 'main', inputs: { dry_run: 'false' } })
})

test('previewAndDispatch refuses before writing when the preview is not eligible', async () => {
  const fake = fakeFetch({ ci: 'failure' })
  await assert.rejects(previewAndDispatch(options(fake.fetch)), /release preview refused/)
  assert.equal(fake.calls.some((call) => call.method === 'POST' && call.url.includes('/dispatches')), false)
})

// #984: GitHub runs `daily-release.yml` as it exists at the ref the dispatch
// names, with that workflow's secrets and write scopes, so a misconfigured
// RELEASE_DISPATCH_REF would run another branch's copy with the repository's
// privileges. The refusal has to happen before the first request leaves.
test('a dispatch ref that is not the default branch is refused before any request', async () => {
  for (const ref of ['some-branch', 'dev1/984-release-dispatch-ref', 'v0.4.0']) {
    const fake = fakeFetch()
    const offMain = { ...options(fake.fetch), ref }
    await assert.rejects(previewRelease(offMain), new RegExp(`RELEASE_DISPATCH_REF is not the default branch: ${ref}`))
    await assert.rejects(previewAndDispatch(offMain), new RegExp(`RELEASE_DISPATCH_REF is not the default branch: ${ref}`))
    assert.deepEqual(fake.calls, [], `ref ${ref} must not send a request`)
  }
})

test('a malformed repository or workflow name is refused before any request', async () => {
  const badRepo = fakeFetch()
  await assert.rejects(
    previewRelease({ ...options(badRepo.fetch), repo: 'not-a-repo' }),
    /RELEASE_DISPATCH_REPO is not owner\/name: not-a-repo/,
  )
  assert.deepEqual(badRepo.calls, [], 'a malformed repository must not send a request')

  for (const repo of ['o/../x', '../x', 'o/r/extra']) {
    const fake = fakeFetch()
    await assert.rejects(previewRelease({ ...options(fake.fetch), repo }), /RELEASE_DISPATCH_REPO is not owner\/name/)
    assert.deepEqual(fake.calls, [], `repository ${repo} must not send a request`)
  }

  for (const workflow of ['release', 'daily-release.yaml', '../../x.yml']) {
    const fake = fakeFetch()
    await assert.rejects(
      previewRelease({ ...options(fake.fetch), workflow }),
      /RELEASE_DISPATCH_WORKFLOW is not a workflow file/,
    )
    assert.deepEqual(fake.calls, [], `workflow ${workflow} must not send a request`)
  }
})

test('the default branch still dispatches exactly one dry_run=false request', async () => {
  const fake = fakeFetch()
  const { result } = await previewAndDispatch({ ...options(fake.fetch), ref: 'main' })
  assert.equal(result.ok, true)
  const dispatches = fake.calls.filter((call) => call.method === 'POST' && call.url.includes('/dispatches'))
  assert.equal(dispatches.length, 1)
  assert.deepEqual(JSON.parse(dispatches[0]?.body ?? '{}'), { ref: 'main', inputs: { dry_run: 'false' } })
})

test('malformed GitHub payloads reject as plain Errors that name the endpoint and field', async () => {
  const cases: Array<{ name: string; bad: BadPayloads; path: string; field: string }> = [
    { name: 'commits/main returns null', bad: { main: null }, path: '/repos/o/r/commits/main', field: 'response' },
    { name: 'matching-refs returns an object', bad: { refs: {} }, path: '/repos/o/r/git/matching-refs/tags/v', field: 'response' },
    { name: 'open pulls returns an object', bad: { openPulls: {} }, path: '/repos/o/r/pulls?state=open', field: 'response' },
    { name: 'closed pulls returns an object', bad: { closedPulls: {} }, path: '/repos/o/r/pulls?state=closed', field: 'response' },
    { name: 'check-runs body is null', bad: { checks: null }, path: `/repos/o/r/commits/${MAIN}/check-runs`, field: 'response' },
    { name: 'check_runs is an object', bad: { checks: { check_runs: {} } }, path: '/check-runs', field: 'check_runs' },
    { name: 'latest-tag commit is empty', bad: { latest: {} }, path: '/repos/o/r/commits/v0.4.0', field: 'sha' },
    { name: 'matching-refs contains null', bad: { refs: [null] }, path: '/git/matching-refs/tags/v', field: 'refs[0]' },
    { name: 'open pulls contains null', bad: { openPulls: [null] }, path: '/pulls?state=open', field: 'pulls[0]' },
    { name: 'closed pulls contains null', bad: { closedPulls: [null] }, path: '/pulls?state=closed', field: 'pulls[0]' },
    { name: 'check_runs contains null', bad: { checks: { check_runs: [null] } }, path: '/check-runs', field: 'check_runs[0]' },
  ]
  for (const row of cases) {
    for (const operation of ['preview', 'dispatch'] as const) {
      const fake = fakeFetch({ bad: row.bad })
      const run: Promise<unknown> = operation === 'preview'
        ? previewRelease(options(fake.fetch))
        : previewAndDispatch(options(fake.fetch))
      const error = await run.then(() => null, (reason: unknown) => reason)
      assert.ok(error instanceof Error, `${row.name} (${operation}): the preview fails`)
      assert.notEqual(error.name, 'TypeError', `${row.name} (${operation}): ${error.name}: ${error.message}`)
      assert.ok(error.message.includes(row.path), `${row.name} (${operation}): names ${row.path}: ${error.message}`)
      assert.ok(error.message.includes(row.field), `${row.name} (${operation}): names ${row.field}: ${error.message}`)
      assert.equal(
        fake.calls.some((call) => call.method === 'POST' && call.url.includes('/dispatches')),
        false,
        `${row.name} (${operation}): no dispatch POST`,
      )
    }
  }
})

test('preview still treats null or missing check_runs as missing CI', async () => {
  for (const checks of [{ check_runs: null }, {}]) {
    const preview = await previewRelease(options(fakeFetch({ bad: { checks } }).fetch))
    assert.equal(preview.ciOk, 'missing')
    assert.match(preview.reason, /ci-ok-missing/)
  }
})
