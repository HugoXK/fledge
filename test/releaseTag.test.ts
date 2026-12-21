import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { GithubError } from '../src/repos/github.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { compareVersions, createAnnotatedTag, hasTagTriggeredWorkflow, parseVersion, planRelease, releasePreflight, suggestHigher } from '../src/releases/release.js'
import { flashCookie, flashOf, formBody, json, makeUser, MemoryMailer, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

// A release request is a maintainer-supplied version and a fixed full SHA. These
// tests pin the two properties that keep it from becoming an automatic release
// bot: a version is never guessed, and a refusal happens before any write.

test('a version must be strict SemVer, and the comparison is SemVer precedence', () => {
  assert.deepEqual(parseVersion('v1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [], build: '' })
  assert.deepEqual(parseVersion('1.2.3-beta.1+sha.abc'), { major: 1, minor: 2, patch: 3, prerelease: ['beta', '1'], build: 'sha.abc' })
  for (const bad of ['1.2', 'v1', 'release-1.2.3', '1.2.3.4', '1.2.3-', '01.2.3', '']) {
    assert.equal(parseVersion(bad), null, `${bad} is not SemVer`)
  }
  assert.ok(compareVersions('v1.10.0', 'v1.9.9') > 0)
  assert.ok(compareVersions('v1.2.3', 'v1.2.3') === 0)
  assert.ok(compareVersions('v1.2.3-beta.1', 'v1.2.3') < 0, 'a prerelease is lower than its release')
  assert.equal(suggestHigher('v1.2.3'), 'v1.2.4')
  assert.equal(suggestHigher('v1.2.3-beta.1'), 'v1.2.3')
})

const target = 'a'.repeat(40)

function tags(...entries: Array<{ name: string; ahead: number | null }>) {
  return entries.map((entry) => ({ name: entry.name, sha: 'b'.repeat(40), targetCommitsAhead: entry.ahead }))
}

test('nothing to release is refused and names the previous tag', () => {
  const result = planRelease({
    requestedVersion: 'v1.4.0',
    targetSha: target,
    tags: tags({ name: 'v1.3.0', ahead: 0 }),
    tagExists: false,
    releaseWorkflow: true,
    gateOnboarded: true,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'no_new_commits')
  assert.match(result.message, /v1\.3\.0/)
})

test('an equal or lower version is refused with a higher suggestion', () => {
  for (const requestedVersion of ['v1.3.0', 'v1.2.0']) {
    const result = planRelease({
      requestedVersion,
      targetSha: target,
      tags: tags({ name: 'v1.3.0', ahead: 4 }),
      tagExists: false,
      releaseWorkflow: true,
      gateOnboarded: true,
    })
    assert.equal(result.ok, false, requestedVersion)
    assert.equal(result.code, 'not_higher')
    assert.equal(result.suggestion, 'v1.3.1')
  }
})

test('the previous tag is the nearest reachable one by ancestry, not by name or order', () => {
  const result = planRelease({
    requestedVersion: 'v2.0.0',
    targetSha: target,
    // v9.0.0 is listed first and is not an ancestor; v1.4.0 is the reachable one.
    tags: tags({ name: 'v9.0.0', ahead: null }, { name: 'v1.4.0', ahead: 3 }),
    tagExists: false,
    releaseWorkflow: true,
    gateOnboarded: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.previousTag, 'v1.4.0')
  assert.equal(result.commitsAfter, 3)
})

test('an existing tag is refused before anything is created', () => {
  const result = planRelease({
    requestedVersion: 'v1.5.0',
    targetSha: target,
    tags: tags({ name: 'v1.4.0', ahead: 2 }),
    tagExists: true,
    releaseWorkflow: true,
    gateOnboarded: true,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'tag_exists')
})

test('a repository without a gate or a tag-triggered release workflow is refused with the exact reason', () => {
  const base = { requestedVersion: 'v1.5.0', targetSha: target, tags: tags({ name: 'v1.4.0', ahead: 2 }), tagExists: false }
  const refusal = (result: { ok: boolean }) => (result as { code?: string }).code
  assert.equal(refusal(planRelease({ ...base, releaseWorkflow: false, gateOnboarded: true })), 'missing_release_workflow')
  assert.equal(refusal(planRelease({ ...base, releaseWorkflow: true, gateOnboarded: false })), 'missing_gate')
})

test('a legal release is planned with its version, target and previous tag', () => {
  const result = planRelease({
    requestedVersion: 'v1.5.0-rc.1',
    targetSha: target,
    tags: tags({ name: 'v1.4.0', ahead: 7 }),
    tagExists: false,
    releaseWorkflow: true,
    gateOnboarded: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.version, 'v1.5.0-rc.1')
  assert.equal(result.tagName, 'v1.5.0-rc.1')
  assert.equal(result.targetSha, target)
  assert.equal(result.prerelease, true)
  assert.equal(result.previousTag, 'v1.4.0')
})

function fakeClient(overrides: Record<string, unknown> = {}) {
  const calls: string[] = []
  const client = {
    calls,
    async createAnnotatedTag(_owner: string, _name: string, input: { tag: string; target: string }) {
      calls.push(`tag:${input.tag}@${input.target}`)
      return { sha: 'c'.repeat(40) }
    },
    async createTagRef(_owner: string, _name: string, input: { ref: string; sha: string }) {
      calls.push(`ref:${input.ref}@${input.sha}`)
      if (overrides.refuse === true) return { ok: false as const, status: 422, message: 'Reference already exists' }
      return { ok: true as const }
    },
    ...overrides,
  }
  return client
}

test('tag creation writes an annotated tag object and then its ref, and a 422 is a refusal', async () => {
  const client = fakeClient()
  const plan = { ok: true as const, tagName: 'v1.5.0', version: 'v1.5.0', targetSha: target, prerelease: false, previousTag: null, commitsAfter: null, message: 'release v1.5.0' }
  const created = await createAnnotatedTag(client as never, { owner: 'acme', name: 'widget', plan })
  assert.equal(created.ok, true)
  assert.equal(created.tagObjectSha, 'c'.repeat(40))
  assert.deepEqual(client.calls, [`tag:v1.5.0@${target}`, `ref:refs/tags/v1.5.0@${'c'.repeat(40)}`])

  const refused = await createAnnotatedTag(fakeClient({ refuse: true }) as never, { owner: 'acme', name: 'widget', plan })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'tag_exists')
})

test('a non-422 ref refusal names only the HTTP status, never the upstream message', async () => {
  const plan = { ok: true as const, tagName: 'v1.5.0', version: 'v1.5.0', targetSha: target, prerelease: false, previousTag: null, commitsAfter: null, message: 'release v1.5.0' }
  const upstream = 'Protected branch update failed for refs/tags/v1.5.0'
  const client = {
    async createAnnotatedTag() { return { sha: 'c'.repeat(40) } },
    async createTagRef() { return { ok: false as const, status: 500, message: upstream } },
  }
  const created = await createAnnotatedTag(client as never, { owner: 'acme', name: 'widget', plan })
  assert.equal(created.ok, false)
  assert.equal((created as { code?: string }).code, 'tag_ref_failed')
  const message = (created as { message: string }).message
  assert.match(message, /tag reference was refused by GitHub \(HTTP 500\); nothing was moved or deleted/)
  assert.doesNotMatch(message, new RegExp(upstream))
})

test('only a tags: entry inside the on: block counts as a tag-triggered workflow', async () => {
  assert.equal(hasTagTriggeredWorkflow('on:\n  push:\n    tags: [\'v*\']\n'), true)
  assert.equal(hasTagTriggeredWorkflow('on: { push: { tags: [\'v*\'] } }\n'), true)
  assert.equal(hasTagTriggeredWorkflow('on:\n  workflow_dispatch:\n  push:\n    branches: [main]\n'), false, 'a branch filter is not a tag trigger')
  assert.equal(hasTagTriggeredWorkflow('jobs:\n  release:\n    with:\n      tags: x\n'), false, 'a tags: outside on: does not trigger')
  // A filter is a direct child of its event key. `workflow_dispatch.inputs.tags`
  // is a field name one level deeper, and reading it as a trigger would write an
  // irreversible tag whose release workflow never runs.
  assert.equal(hasTagTriggeredWorkflow('on:\n  workflow_dispatch:\n    inputs:\n      tags:\n        description: version selector\n'), false, 'workflow_dispatch.inputs.tags is not a tag trigger')
  assert.equal(hasTagTriggeredWorkflow('on: { workflow_dispatch: { inputs: { tags: { description: x } } } }\n'), false, 'the flow form of an input named tags is not a tag trigger')
  // `tags-ignore` is a tag filter too, but it cannot be judged against the
  // version about to be created, so it is not a positive answer.
  assert.equal(hasTagTriggeredWorkflow('on:\n  push:\n    tags-ignore: [\'v*-beta\']\n'), false, 'tags-ignore does not prove the tag will fire the workflow')
  assert.equal(hasTagTriggeredWorkflow('on:\n    push:\n        tags: [\'v*\']\n'), true, 'a four-space block is read at its own depth')
  assert.equal(hasTagTriggeredWorkflow('on:\n  push:\n'), true, 'a bare push has no filter, so a tag push fires it')

  const client = {
    async commitExists() { return true },
    async listTags() { return [{ name: 'v1.0.0', sha: 'b'.repeat(40) }, { name: 'nightly', sha: 'd'.repeat(40) }] },
    async compareCommits(_owner: string, _name: string, base: string) { return base === 'main' ? { status: 'behind', aheadBy: 0 } : { status: 'ahead', aheadBy: 5 } },
    async getRepoFile() { return 'on:\n  push:\n    tags: [\'v*\']\n' },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
  const plan = await releasePreflight(client, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.0', targetSha: 'a'.repeat(40) })
  assert.equal(plan.ok, true)
  assert.equal(plan.previousTag, 'v1.0.0')

  const unknownTag = await releasePreflight({ ...client, async listTags() { return [{ name: 'nightly', sha: 'd'.repeat(40) }] } }, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.0', targetSha: 'a'.repeat(40) })
  assert.equal(unknownTag.ok, true, 'a non-SemVer tag is never used as the previous version')
  assert.equal(unknownTag.previousTag, null)

  const blockForm = await releasePreflight({ ...client, async getRepoFile() { return 'on:\n  - push\n' } }, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.0', targetSha: 'a'.repeat(40) })
  assert.equal(blockForm.ok, true, 'a block-sequence push is a release workflow')

  const flowForm = await releasePreflight({ ...client, async getRepoFile() { return 'on: [push]\n' } }, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.0', targetSha: 'a'.repeat(40) })
  assert.equal(flowForm.ok, true, 'a flow-sequence push is a release workflow')

  const commentForm = await releasePreflight({ ...client, async getRepoFile() { return 'on: # tag release\n  push:\n    tags: [\'v*\']\n' } }, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.0', targetSha: 'a'.repeat(40) })
  assert.equal(commentForm.ok, true, 'a line-end on: comment does not hide the push block')
})

test('the on: event list accepts flow sequence, block sequence and a line-end comment', () => {
  const cases: Array<[string, string, boolean]> = [
    ['flow sequence', 'on: [push]\n', true],
    ['flow sequence with another event', 'on: [pull_request, push]\n', true],
    ['flow sequence with a trailing comment', 'on: [push] # tag release\n', true],
    ['block sequence', 'on:\n  - push\n', true],
    ['block sequence with another event', 'on:\n  - pull_request\n  - push\n', true],
    ['comment before a push block', 'on: # tag release\n  push:\n    tags: [\'v*\']\n', true],
    ['comment before a bare push', 'on: # tag release\n  push:\n', true],
    ['flow sequence without push', 'on: [pull_request]\n', false],
    ['flow sequence without push, with a push comment', 'on: [pull_request] # push\n', false],
    ['block sequence without push', 'on:\n  - pull_request\n', false],
    ['comment says push, block is another event', 'on: # push\n  pull_request:\n', false],
  ]
  for (const [name, text, expected] of cases) assert.equal(hasTagTriggeredWorkflow(text), expected, name)
})

test('a target SHA that is not a commit is refused by name, before any tag is written', async () => {
  const client = {
    async commitExists() { return false },
    async listTags() { return [] },
    async compareCommits() { return { status: 'ahead', aheadBy: 1 } },
    async getRepoFile() { return "on:\n  push:\n    tags: ['v*']\n" },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
  const plan = await releasePreflight(client, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.4.0', targetSha: target })
  assert.equal(plan.ok, false)
  assert.equal((plan as { code?: string }).code, 'target_missing')
  assert.match((plan as { message: string }).message, /not a commit/)
})

function ancestryClient(options: { status: string | 'throw'; tagStatus?: string; tags?: number }): { client: never; compares: () => number } {
  let compares = 0
  const tagStatus = options.tagStatus ?? 'ahead'
  const count = options.tags ?? 1
  const client = {
    async commitExists() { return true },
    async listTags() {
      return Array.from({ length: count }, (_, index) => ({ name: `v1.${String(index)}.0`, sha: 'b'.repeat(40) }))
    },
    async compareCommits(_owner: string, _name: string, base: string) {
      compares += 1
      if (base === 'main') {
        if (options.status === 'throw') throw new GithubError(500, 'compare unavailable')
        return { status: options.status, aheadBy: options.status === 'ahead' ? 3 : 0 }
      }
      return { status: tagStatus, aheadBy: tagStatus === 'ahead' ? 2 : 0 }
    },
    async getRepoFile() { return "on:\n  push:\n    tags: ['v*']\n" },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
  return { client: client as never, compares: () => compares }
}

// #893: GitHub's compare is `base...head`, so on
// `compare/{defaultBranch}...{target}` `behind` means the target is behind the
// default branch — an ancestor of it, which the default branch therefore
// contains — and `ahead` means the target carries commits the default branch
// lacks. Measured on this repository while this was reviewed:
//   compare/3672754c...b3d5415a -> { status: 'behind', behind_by: 4 }
//   compare/b3d5415a...3672754c -> { status: 'ahead', ahead_by: 4 }
// Those two readings are the fixtures below, so the direction cannot invert
// again silently: the same pair is one contained target and one unmerged one.
const LIVE_CONTAINED = { status: 'behind', aheadBy: 0 } // behind_by 4 in the live pair
const LIVE_UNMERGED = { status: 'ahead', aheadBy: 4 } // ahead_by 4 in the live pair

function containmentClient(containment: { status: string; aheadBy: number }) {
  return {
    async commitExists() { return true },
    async listTags() { return [{ name: 'v1.0.0', sha: 'b'.repeat(40) }] },
    async compareCommits(_owner: string, _name: string, base: string) {
      return base === 'main' ? containment : { status: 'ahead', aheadBy: 2 }
    },
    async getRepoFile() { return "on:\n  push:\n    tags: ['v*']\n" },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
}

// #893: a tag is a ref write, and the tagged tree's workflows run when the tag
// is pushed. A target the default branch never contained must be refused before
// anything is written, not after the tag exists.
test('a target the default branch does not contain is refused', async () => {
  // `ahead` is the live reverse of the live `behind`: the target holds commits
  // the default branch does not, which is the unmerged branch this guard stops.
  for (const containment of [LIVE_UNMERGED, { status: 'diverged', aheadBy: 0 }]) {
    const plan = await releasePreflight(containmentClient(containment) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.50.0', targetSha: target })
    assert.equal(plan.ok, false, `${containment.status} must be refused`)
    assert.equal((plan as { code?: string }).code, 'target_not_on_default')
  }
})

test('a target the default branch contains still releases', async () => {
  for (const containment of [LIVE_CONTAINED, { status: 'identical', aheadBy: 0 }]) {
    const plan = await releasePreflight(containmentClient(containment) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.50.0', targetSha: target })
    assert.equal(plan.ok, true, `${containment.status} is a legal release target`)
  }
})

test('an ancestry compare that cannot be read refuses the release instead of passing it', async () => {
  const { client } = ancestryClient({ status: 'throw' })
  const plan = await releasePreflight(client, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.50.0', targetSha: target })
  assert.equal(plan.ok, false, 'an unreadable compare must fail closed')
  assert.equal((plan as { code?: string }).code, 'ancestry_unreadable')
})

// #893 review: the previous release of an old target sits outside the newest
// tags. Here the target is at or just past v1.2.0's commit and v1.3.0..v1.20.0
// are newer, so none of them is an ancestor of it.
const OLD_TARGET_TAGS = Array.from({ length: 21 }, (_, index) => `v1.${String(index)}.0`)

function oldTargetClient(options: { commitsAfterPrevious: number }) {
  const position = (name: string) => OLD_TARGET_TAGS.indexOf(name)
  const targetPosition = position('v1.2.0')
  return {
    async commitExists() { return true },
    async listTags() { return OLD_TARGET_TAGS.map((name) => ({ name, sha: 'b'.repeat(40) })) },
    async compareCommits(_owner: string, _name: string, base: string) {
      if (base === 'main') return { status: 'behind', aheadBy: 0 }
      const distance = position(base) - targetPosition
      if (distance > 0) return { status: 'behind', aheadBy: 0 } // newer than the target: not its ancestor
      if (distance === 0) {
        return options.commitsAfterPrevious === 0
          ? { status: 'identical', aheadBy: 0 }
          : { status: 'ahead', aheadBy: options.commitsAfterPrevious }
      }
      return { status: 'ahead', aheadBy: 2 } // an older tag, an ancestor of the target
    },
    async getRepoFile() { return "on:\n  push:\n    tags: ['v*']\n" },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
}

test('a target older than the newest tags still refuses a downgrade', async () => {
  const downgrade = await releasePreflight(oldTargetClient({ commitsAfterPrevious: 2 }) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.1.5', targetSha: target })
  assert.equal(downgrade.ok, false, 'the previous release is v1.2.0, which is not one of the ten newest tags')
  assert.equal((downgrade as { code?: string }).code, 'not_higher')
  const same = await releasePreflight(oldTargetClient({ commitsAfterPrevious: 0 }) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v1.2.1', targetSha: target })
  assert.equal(same.ok, false, 'the target already carries the previous release')
  assert.equal((same as { code?: string }).code, 'no_new_commits')
})

// #946: a target older than every tag is not a first release. The repository
// does have releases; none of them is an ancestor of this commit, so the walk
// keeps no candidate, and the plan fell through to the first-release branch
// where both version guards are skipped — any free name passed, a downgrade
// wearing a new name included.
function beforeEveryTagClient(tagNames: string[]) {
  return {
    async commitExists() { return true },
    async listTags() { return tagNames.map((name) => ({ name, sha: 'b'.repeat(40) })) },
    async compareCommits() {
      // The target is an ancestor of the default branch, and every tag is newer
      // than it, so no tag is reachable from it.
      return { status: 'behind', aheadBy: 0 }
    },
    async getRepoFile() { return "on:\n  push:\n    tags: ['v*']\n" },
    async getBranchProtection() { return { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 } },
  }
}

test('a target older than every tag is refused instead of planned as a first release', async () => {
  const tagNames = ['v1.0.0', 'v1.1.0', 'v1.20.0']
  for (const requestedVersion of ['v0.5.0', 'v1.21.0']) {
    const plan = await releasePreflight(beforeEveryTagClient(tagNames) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion, targetSha: target })
    assert.equal(plan.ok, false, `${requestedVersion} must not be planned for a commit that predates every release`)
    assert.equal((plan as { code?: string }).code, 'target_before_releases')
    assert.match((plan as { message: string }).message, /v1\.20\.0/, 'the refusal names a tag the target never reaches')
  }
})

test('a repository with no tags at all is still a legal first release', async () => {
  const plan = await releasePreflight(beforeEveryTagClient([]) as never, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v0.1.0', targetSha: target })
  assert.equal(plan.ok, true, 'a repository with no releases has a genuine first release')
  assert.equal((plan as { previousTag: string | null }).previousTag, null)
})

test('the version scan stops at the newest reachable tag', async () => {
  const { client, compares } = ancestryClient({ status: 'behind', tagStatus: 'ahead', tags: 25 })
  await releasePreflight(client, { owner: 'acme', name: 'widget', defaultBranch: 'main', requestedVersion: 'v2.0.0', targetSha: target })
  assert.equal(compares(), 2, 'one ancestry compare and one tag compare: the newest reachable tag is the previous release')
})

test('a 422 from the tag-object write is a refusal value, never an exception', async () => {
  const plan = { ok: true as const, tagName: 'v1.5.0', version: 'v1.5.0', targetSha: target, prerelease: false, previousTag: null, commitsAfter: null, message: 'release v1.5.0' }
  const client = {
    async createAnnotatedTag() { throw new GithubError(422, 'Object does not exist') },
    async createTagRef() { throw new Error('the ref must not be attempted when the tag object was refused') },
  }
  const created = await createAnnotatedTag(client as never, { owner: 'acme', name: 'widget', plan })
  assert.equal(created.ok, false)
  assert.equal((created as { code?: string }).code, 'target_missing')
  assert.match((created as { message: string }).message, /not a commit/)
})

// The route is the only surface a maintainer sees. These tests post the form to
// the real app against a fake GitHub API, because the refusal text and the
// suggestion that never reached the page were invisible to a unit test.
const ROUTE_TARGET = 'a'.repeat(40)
const ROUTE_TAG_OBJECT = 'e'.repeat(40)
const ROUTE_WORKFLOW = "on:\n  push:\n    tags: ['v*']\n"

interface ReleaseRouteOptions {
  tags?: Array<{ name: string; sha: string; commit: { sha: string } }>
  tagWriteStatus?: number
  refWriteStatus?: number
  refWriteBody?: unknown
  refWriteRaw?: string
  refWriteContentType?: string
  commitStatus?: number
  // The first observation after a tag write reads the tag's Release and its run;
  // a test that cares about the tracked row supplies them here.
  existingRelease?: Record<string, unknown>
  runs?: Array<Record<string, unknown>>
  jobs?: Array<Record<string, unknown>>
}

async function releaseRouteHarness(options: ReleaseRouteOptions = {}) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
  const server = await startFakeServer(async (request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    const raw = await readBody(request)
    let body: Record<string, unknown> | null = null
    try {
      body = raw.length === 0 ? null : JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    } catch {
      body = null
    }
    calls.push({ method, url, body })
    if (method === 'GET' && url.startsWith('/repos/o/r/commits/')) {
      return json(response, options.commitStatus ?? 200, (options.commitStatus ?? 200) === 200 ? { sha: ROUTE_TARGET } : { message: 'No commit found for SHA' })
    }
    if (method === 'GET' && url.startsWith('/repos/o/r/branches/main/protection')) {
      return json(response, 200, { required_status_checks: { contexts: ['ci-ok'] }, required_pull_request_reviews: { required_approving_review_count: 1 } })
    }
    if (method === 'GET' && url.startsWith('/repos/o/r/contents/.github/workflows/release.yml')) {
      return json(response, 200, { content: Buffer.from(ROUTE_WORKFLOW).toString('base64') })
    }
    if (method === 'GET' && url.startsWith('/repos/o/r/tags')) return json(response, 200, options.tags ?? [])
    if (method === 'GET' && url.startsWith('/repos/o/r/compare/')) {
      // compare/main...{target} is the containment read, and `behind` is what
      // GitHub answers when the default branch contains the target. The tag
      // reads put a tag on the left of the `...`.
      // A real compare carries both counters; the client refuses a body whose
      // `ahead_by` is missing, because a missing counter is a short read.
      return url.includes('compare/main...')
        ? json(response, 200, { status: 'behind', behind_by: 3, ahead_by: 0 })
        : json(response, 200, { status: 'ahead', ahead_by: 3, behind_by: 0 })
    }
    if (method === 'GET' && url.startsWith('/repos/o/r/releases/tags/')) {
      return options.existingRelease === undefined
        ? json(response, 404, { message: 'Not Found' })
        : json(response, 200, options.existingRelease)
    }
    if (options.runs !== undefined && method === 'GET' && url.startsWith('/repos/o/r/actions/runs?')) {
      return json(response, 200, { total_count: options.runs.length, workflow_runs: options.runs })
    }
    if (options.jobs !== undefined && method === 'GET' && /\/repos\/o\/r\/actions\/runs\/\d+\/jobs/.test(url)) {
      return json(response, 200, { total_count: options.jobs.length, jobs: options.jobs })
    }
    if (method === 'POST' && url === '/repos/o/r/git/tags') {
      const status = options.tagWriteStatus ?? 201
      return json(response, status, status === 201 ? { sha: ROUTE_TAG_OBJECT } : { message: 'Object does not exist' })
    }
    if (method === 'POST' && url === '/repos/o/r/git/refs') {
      const status = options.refWriteStatus ?? 201
      if (status === 201) return json(response, 201, { ref: 'refs/tags/v1.4.0' })
      if (options.refWriteRaw !== undefined) {
        response.writeHead(status, { 'content-type': options.refWriteContentType ?? 'text/plain' })
        response.end(options.refWriteRaw)
        return
      }
      return json(response, status, options.refWriteBody ?? { message: 'Reference already exists' })
    }
    return json(response, 404, { message: 'Not Found' })
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: server.url } })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'release-route-user', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_release_route',
    userId: user.id,
    owner: 'o',
    name: 'r',
    defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey),
    permission: 'admin',
    repoRole: 'maintainer',
    autoMerge: false,
    roleCheckedAt: new Date().toISOString(),
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  const session = sessionFor(built, user)
  const post = (values: Record<string, string | number | undefined> = {}) => built.app.inject({
    method: 'POST',
    url: `/repos/${repo.id}/release`,
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf: session.csrf, version: 'v1.4.0', sha: ROUTE_TARGET, confirm: '1', ...values }),
  })
  return {
    built,
    store,
    repo,
    session,
    calls,
    post,
    page: async (location: string, extraCookie = '') => built.app.inject({ method: 'GET', url: location, headers: { cookie: extraCookie === '' ? session.cookie : `${session.cookie}; ${extraCookie}` } }),
    close: async () => { await built.close(); await server.close() },
  }
}

test('a refusal reaches the page with a marker, the reason and the next legal version', async () => {
  const h = await releaseRouteHarness({ tags: [{ name: 'v1.5.0', sha: 'b'.repeat(40), commit: { sha: 'b'.repeat(40) } }] })
  try {
    // #472 slice 3: the outcome is one-shot. A hand-typed address must render
    // nothing; only the redirect that produced it may deliver the message.
    const marker = 'REFUSAL-MARKER-9e7c'
    const direct = await h.page(`/repos/${h.repo.id}?release=1&refused=${encodeURIComponent(marker)}`)
    assert.equal(direct.statusCode, 200)
    assert.doesNotMatch(direct.body, /id="release-refused"/)
    assert.doesNotMatch(direct.body, new RegExp(marker))
    assert.doesNotMatch(direct.body, /No tag was created/)

    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /refused=/, 'the refusal must leave the address bar')
    assert.doesNotMatch(location, /tagged=/)
    const flashed = flashOf(posted)
    assert.equal(flashed?.outcome?.key, 'refused')
    assert.match(flashed?.outcome?.text ?? '', /v1\.5\.1/, 'the refusal names the next legal version')
    assert.equal(h.store.listReleasesForRepo(h.repo.id).length, 0, 'a refusal writes no release row')

    const page = await h.page(location, flashCookie(posted) ?? '')
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /v1\.5\.1/, 'the suggestion reaches the returned HTML')
    assert.match(page.body, /is not higher than v1\.5\.0/, 'the reason reaches the returned HTML')
  } finally {
    await h.close()
  }
})

test('a 422 from the tag write is a rendered refusal and not a crash page', async () => {
  const h = await releaseRouteHarness({ tagWriteStatus: 422 })
  try {
    const posted = await h.post()
    assert.equal(posted.statusCode, 302, 'an unhandled 422 used to be a 500')
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /refused=/)
    assert.equal(flashOf(posted)?.outcome?.key, 'refused')
    assert.equal(h.store.listReleasesForRepo(h.repo.id).length, 0)
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1, 'only the refused tag object write was attempted')

    const page = await h.page(location, flashCookie(posted) ?? '')
    assert.match(page.body, /id="release-refused"/)
    assert.match(page.body, /is not a commit in this repository/)
    assert.doesNotMatch(page.body, /id="release-tagged"/)
  } finally {
    await h.close()
  }
})

test('a successful tag is confirmed on the page and the ref points at the tag object', async () => {
  const h = await releaseRouteHarness()
  try {
    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /tagged=/)
    assert.deepEqual(flashOf(posted)?.outcome, { text: 'v1.4.0', key: 'tagged' })

    const writes = h.calls.filter((call) => call.method === 'POST')
    assert.deepEqual(writes.map((call) => call.url), ['/repos/o/r/git/tags', '/repos/o/r/git/refs'])
    assert.equal(writes[1]?.body?.sha, ROUTE_TAG_OBJECT, 'refs/tags points at the annotated tag object, not the commit')
    assert.equal(writes[1]?.body?.ref, 'refs/tags/v1.4.0')

    const releases = h.store.listReleasesForRepo(h.repo.id)
    assert.equal(releases.length, 1)
    assert.equal(releases[0]?.tag_object_sha, ROUTE_TAG_OBJECT)

    const marker = 'TAGGED-MARKER-9e7c'
    const direct = await h.page(`/repos/${h.repo.id}?release=1&tagged=${encodeURIComponent(marker)}`)
    assert.doesNotMatch(direct.body, /id="release-tagged"/)
    assert.doesNotMatch(direct.body, new RegExp(marker))

    // Following the real redirect confirms the tag that was created.
    const followed = await h.page(location, flashCookie(posted) ?? '')
    assert.match(followed.body, /id="release-tagged">[\s\S]{0,200}v1\.4\.0/, 'the success banner names the tag')
  } finally {
    await h.close()
  }
})

test('a re-tag updates the recorded row and is confirmed as an existing tag, not a refusal', async () => {
  const h = await releaseRouteHarness()
  try {
    const OLD_TARGET = 'b'.repeat(40)
    const OLD_TAG_OBJECT = 'd'.repeat(40)
    const oldAt = '2026-01-02T03:04:05.000Z'
    h.store.recordRelease({ repoId: h.repo.id, userId: h.repo.user_id, version: 'v1.4.0', tagName: 'v1.4.0', targetSha: OLD_TARGET, tagObjectSha: OLD_TAG_OBJECT, previousTag: null, actor: 'release-route-user' })
    h.store.run('UPDATE repo_releases SET created_at = ?, updated_at = ? WHERE repo_id = ? AND tag_name = ?', oldAt, oldAt, h.repo.id, 'v1.4.0')
    h.store.audit(h.repo.user_id, 'release.tagged', `${h.repo.id}: v1.4.0@${OLD_TARGET}`)

    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /tagged=/)
    assert.doesNotMatch(location, /refused=/)
    assert.deepEqual(flashOf(posted)?.outcome, { text: 'v1.4.0', key: 'retagged' }, 'the page distinguishes a re-tag from a created tag')

    const releases = h.store.listReleasesForRepo(h.repo.id)
    assert.equal(releases.length, 1, 'a re-tag keeps exactly one row for the tag name')
    const row = releases[0]!
    assert.equal(row.tag_name, 'v1.4.0')
    assert.equal(row.target_sha, ROUTE_TARGET)
    assert.equal(row.tag_object_sha, ROUTE_TAG_OBJECT)
    assert.equal(row.status, 'tagged')
    assert.ok(row.updated_at > oldAt, 'the row is updated after the one it replaces')
    assert.equal(row.created_at, oldAt, 'the original row is updated, not replaced')

    const page = await h.page(location, flashCookie(posted) ?? '')
    assert.equal(page.statusCode, 200)
    assert.doesNotMatch(page.body, /No tag was created/)
    assert.doesNotMatch(page.body, /没有打标签/)
    assert.match(page.body, /id="release-retagged"/)
    assert.match(page.body, /already existed/i)
    assert.match(page.body, /updated/i)
    assert.match(page.body, new RegExp(ROUTE_TARGET.slice(0, 12)), 'the page shows where the re-tag now points')
    assert.doesNotMatch(page.body, /id="release-refused"/)

    const audits = h.store.listAudit().filter((entry) => entry.action === 'release.tagged')
    assert.equal(audits.length, 2, 'the earlier audit row stays and the re-tag adds one')
    assert.ok(audits.some((entry) => entry.detail?.includes(OLD_TARGET)), 'the earlier release.tagged row is kept')
    assert.ok(audits.some((entry) => entry.detail?.includes(ROUTE_TARGET)), 'the new audit row names the new SHA')
  } finally {
    await h.close()
  }
})

test('a re-tag keeps the pointer when the Release this row prepared is already published', async () => {
  // Finding 2 of the review, on the re-tag path: the first observation used to
  // pass a null pointer, so the row recorded its own published Release as
  // external and dropped the link the page shows.
  const RELEASE_URL = 'https://github.com/o/r/releases/500'
  const h = await releaseRouteHarness({
    existingRelease: { id: 500, tag_name: 'v1.4.0', draft: false, prerelease: false, html_url: RELEASE_URL },
  })
  try {
    const recorded = h.store.recordRelease({ repoId: h.repo.id, userId: h.repo.user_id, version: 'v1.4.0', tagName: 'v1.4.0', targetSha: 'b'.repeat(40), tagObjectSha: 'd'.repeat(40), previousTag: null, actor: 'release-route-user' })
    assert.ok(recorded)
    h.store.run('UPDATE repo_releases SET draft_release_id = ?, draft_url = ? WHERE id = ?', '500', RELEASE_URL, recorded.id)

    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    assert.equal(flashOf(posted)?.outcome?.key, 'retagged')
    assert.deepEqual(flashOf(posted)?.outcome?.text, 'v1.4.0')

    const row = h.store.releaseById(recorded.id)
    assert.equal(row?.status, 'draft_published', 'the re-tag reads its own published Release as its own')
    assert.equal(row?.draft_release_id, '500', 'the pointer to our own Release survives the re-tag')
    assert.equal(row?.draft_url, RELEASE_URL)
    assert.equal(row?.external_release_id, null, 'our own Release is never recorded as someone else’s')
  } finally {
    await h.close()
  }
})

test('a 500 from the ref write names the HTTP status and never quotes the upstream body', async () => {
  const upstream = 'Protected branch update failed for refs/tags/v1.4.0'
  const h = await releaseRouteHarness({ refWriteStatus: 500, refWriteBody: { message: upstream } })
  try {
    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /refused=/, 'the refusal must leave the address bar')
    const flashed = flashOf(posted)?.outcome
    assert.equal(flashed?.key, 'refused')
    assert.match(flashed?.text ?? '', /tag reference was refused by GitHub \(HTTP 500\)/)
    assert.doesNotMatch(flashed?.text ?? '', new RegExp(upstream))
    assert.equal(h.store.listReleasesForRepo(h.repo.id).length, 0, 'a refused ref writes no release row')

    const page = await h.page(location, flashCookie(posted) ?? '')
    assert.match(page.body, /tag reference was refused by GitHub \(HTTP 500\)/)
    assert.doesNotMatch(page.body, new RegExp(upstream))
  } finally {
    await h.close()
  }
})

test('a non-JSON 403 from the ref write names the permission it needs and leaks no body excerpt', async () => {
  // #546 slice 2: a 403 on the ref write is the installation lacking Contents:
  // write, not a refused name, so the sentence names the permission. What the
  // upstream body must never do is reach the page, and that rule is unchanged.
  const upstream = 'PROXY-BODY-9e7c-must-not-render'
  const h = await releaseRouteHarness({ refWriteStatus: 403, refWriteRaw: `<html><body>${upstream}</body></html>`, refWriteContentType: 'text/html' })
  try {
    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    const location = String(posted.headers.location)
    assert.doesNotMatch(location, /refused=/, 'the refusal must leave the address bar')
    const flashed = flashOf(posted)?.outcome
    assert.equal(flashed?.key, 'refused')
    assert.match(flashed?.text ?? '', /needs Contents: write/)
    assert.match(flashed?.text ?? '', /\(HTTP 403\)/)
    assert.doesNotMatch(flashed?.text ?? '', new RegExp(upstream))

    const page = await h.page(location, flashCookie(posted) ?? '')
    assert.match(page.body, /needs Contents: write/)
    assert.doesNotMatch(page.body, new RegExp(upstream))
  } finally {
    await h.close()
  }
})

test('a 422 from the ref write stays the tag_exists sentence, not the fixed ref refusal', async () => {
  const h = await releaseRouteHarness({ refWriteStatus: 422 })
  try {
    const posted = await h.post()
    assert.equal(posted.statusCode, 302)
    assert.doesNotMatch(String(posted.headers.location), /refused=/, 'the refusal must leave the address bar')
    const flashed = flashOf(posted)?.outcome
    assert.match(flashed?.text ?? '', /tag v1\.4\.0 already exists; nothing was moved or deleted/)
    assert.doesNotMatch(flashed?.text ?? '', /tag reference was refused by GitHub/)
    assert.equal(h.store.listReleasesForRepo(h.repo.id).length, 0)
  } finally {
    await h.close()
  }
})

// #665: the retag path used to carry only the new SHAs, so the row kept the
// first tagger and the first preflight while it pointed at someone else's
// commit. A row has to describe the action that produced the state it shows.
test('a re-tag records the new tagger and the new preflight, not the first ones', () => {
  const store = new Store(':memory:')
  try {
    const alice = makeUser(store, { login: 'retag-alice', status: 'approved' })
    const bob = makeUser(store, { login: 'retag-bob', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_retag_attribution', userId: alice.id, owner: 'o', name: 'retag', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const FIRST_TARGET = '1'.repeat(40)
    const SECOND_TARGET = '2'.repeat(40)

    const first = store.recordRelease({ repoId: repo.id, userId: alice.id, version: 'v1.4.0', tagName: 'v1.4.0', targetSha: FIRST_TARGET, tagObjectSha: '3'.repeat(40), previousTag: 'v1.3.0', actor: alice.login })
    assert.ok(first)
    const createdAt = first.created_at

    const second = store.recordRelease({ repoId: repo.id, userId: bob.id, version: 'v1.4.0', tagName: 'v1.4.0', targetSha: SECOND_TARGET, tagObjectSha: '4'.repeat(40), previousTag: 'v1.3.0', actor: bob.login })
    assert.ok(second)
    assert.equal(second.id, first.id, 'the re-tag updates the one row for the tag name')
    assert.equal(second.user_id, bob.id, 'the row names the user who performed the re-tag')
    assert.equal(second.target_sha, SECOND_TARGET)
    assert.deepEqual(JSON.parse(String(second.preflight_json)), { previousTag: 'v1.3.0', actor: bob.login }, 'the preflight names the re-tagging actor')
    assert.equal(second.created_at, createdAt, 'the first release time is kept')
    assert.ok(second.updated_at > createdAt, 'the update time moves forward')

    const row = store.releaseByTag(repo.id, 'v1.4.0')
    assert.equal(row?.user_id, bob.id, 'the stored row, not only the returned copy, names the re-tagger')
    assert.deepEqual(JSON.parse(String(row?.preflight_json)), { previousTag: 'v1.3.0', actor: bob.login })
  } finally {
    store.close()
  }
})

// #2015: version fields are JS numbers here, so a numeric identifier above
// Number.MAX_SAFE_INTEGER would be rounded and two different versions compare
// equal. Such a version is refused, not silently rounded.
test('#2015 a version with a numeric identifier above MAX_SAFE_INTEGER is refused', () => {
  for (const bad of [
    'v9007199254740993.0.0',
    'v1.9007199254740993.0',
    'v1.2.9007199254740993',
    'v1.2.3-9007199254740993',
    'v1.2.3-alpha.9007199254740993',
  ]) {
    assert.equal(parseVersion(bad), null, `${bad} exceeds the safe integer range`)
  }
  assert.throws(() => compareVersions('v9007199254740993.0.0', 'v1.0.0'), /not a SemVer version/)
  assert.deepEqual(parseVersion('v9007199254740991.0.0'), { major: 9007199254740991, minor: 0, patch: 0, prerelease: [], build: '' })
  assert.ok(compareVersions('v9007199254740991.0.0', 'v9007199254740990.999.999') > 0)
  assert.notEqual(parseVersion('v1.2.3-9007199254740991'), null, 'the largest safe identifier is still accepted')
})

test('#2015 suggestHigher never returns a version that parseVersion would refuse', () => {
  assert.equal(suggestHigher('v1.2.9007199254740991'), '')
  assert.equal(suggestHigher('v1.2.3'), 'v1.2.4')
  assert.equal(suggestHigher('v1.2.3-beta.1'), 'v1.2.3')
})

test('#2015 planRelease refuses an unsafe version as invalid_version before comparing tags', () => {
  const result = planRelease({
    requestedVersion: 'v9007199254740993.0.0',
    targetSha: target,
    tags: [{ name: 'v1.0.0', sha: 'b'.repeat(40), targetCommitsAhead: 2 }],
    tagExists: false,
    releaseWorkflow: true,
    gateOnboarded: true,
  })
  assert.equal(result.ok, false)
  assert.equal((result as { code: string }).code, 'invalid_version')
})
