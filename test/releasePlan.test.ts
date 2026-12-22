import test from 'node:test'
import assert from 'node:assert/strict'
import { MIN_FEATURES, MIN_PRS, PUBLISH_IN_FLIGHT_MS, planRelease } from '../scripts/release-plan.mjs'
import type { ReleasePlanInput, ReleasePlanPr } from '../scripts/release-plan.mjs'

function merged(number: number, title: string, labels: string[] = [], mergedAt = '2026-11-07T00:00:00Z'): ReleasePlanPr {
  return { number, title, labels, mergedAt }
}

function feat(number: number): ReleasePlanPr {
  return merged(number, `feat: thing ${number}`)
}

function fix(number: number): ReleasePlanPr {
  return merged(number, `fix: thing ${number}`)
}

function input(over: Partial<ReleasePlanInput> = {}): ReleasePlanInput {
  return {
    lastTag: 'v0.2.4',
    packageVersion: '0.2.4',
    prs: [],
    fragments: 1,
    openReleasePr: false,
    existingTags: ['v0.2.4'],
    crossCheck: { logPrNumbers: [] },
    ...over,
  }
}

test('9 merged PRs with 5 features is one short and does not release', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9)] }))
  assert.equal(plan.total, 9)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, false)
})

test('10 merged PRs with 5 features releases the next minor', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)] }))
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 5)
  assert.equal(plan.nextVersion, '0.3.0')
  assert.equal(plan.shouldRelease, true)
  assert.equal(MIN_PRS, 10)
  assert.equal(MIN_FEATURES, 5)
})

test('4 features in 10 merged PRs does not release', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), fix(5), fix(6), fix(7), fix(8), fix(9), fix(10)] }))
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 4)
  assert.equal(plan.shouldRelease, false)
})

test('scoped feature titles and the enhancement label both count as features', () => {
  const plan = planRelease(
    input({
      prs: [
        merged(1, 'feat(ui): stack the job table'),
        merged(2, 'feature: daily release'),
        merged(3, 'feature(api): expose the plan'),
        merged(4, 'docs: rewrite the guide', ['enhancement']),
        merged(5, 'feat: another one'),
        fix(6),
        fix(7),
        fix(8),
        fix(9),
        fix(10),
      ],
    }),
  )
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, true)
})

test('no changelog fragment blocks the release and the count is still reported', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)], fragments: 0 }))
  assert.equal(plan.fragments, 0)
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'no-fragments')
})

test('a malformed fragment count counts as zero instead of reaching the body', () => {
  // `NaN` used to travel through the plan into "changelog fragments: **NaN**".
  // The planner now refuses the night, which is the safe answer.
  for (const fragments of [Number.NaN, 1.5, -3]) {
    const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)], fragments }))
    assert.equal(plan.fragments, 0, `${fragments} is not a count`)
    assert.equal(plan.reason, 'no-fragments')
    assert.equal(plan.shouldRelease, false)
  }
})

test('an open release PR blocks a second one', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)], openReleasePr: true }))
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'open-release-pr')
})

test('a duplicated PR number is counted once', () => {
  const plan = planRelease(input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(9)] }))
  assert.equal(plan.total, 9)
  assert.equal(plan.shouldRelease, false)
})

test('a repeated PR number keeps its first sighting, so the feature count is stable', () => {
  const plan = planRelease(
    input({
      prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10), merged(1, 'fix: the same PR seen again')],
    }),
  )
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, true)
})

test('a revert-only PR counts in the total and not in the features', () => {
  const plan = planRelease(
    input({
      prs: [
        feat(1),
        feat(2),
        feat(3),
        feat(4),
        feat(5),
        fix(6),
        fix(7),
        fix(8),
        fix(9),
        merged(10, 'revert: undo the thing'),
        merged(11, 'Revert "feat: thing 1"'),
      ],
    }),
  )
  assert.equal(plan.total, 11)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, true)
})

test('reverting a feature does not free its feature slot', () => {
  const plan = planRelease(
    input({
      prs: [feat(1), feat(2), feat(3), feat(4), fix(5), fix(6), fix(7), fix(8), fix(9), merged(10, 'revert: undo feat 1')],
    }),
  )
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 4)
  assert.equal(plan.shouldRelease, false)
})

test('a revert carrying the enhancement label still counts as a revert, not a feature', () => {
  const plan = planRelease(
    input({
      prs: [feat(1), feat(2), feat(3), feat(4), fix(5), fix(6), fix(7), fix(8), fix(9), merged(10, 'revert: undo the rollout', ['enhancement'])],
    }),
  )
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 4)
  assert.equal(plan.shouldRelease, false)
})

test('the previous release PR is not counted in the total', () => {
  const plan = planRelease(
    input({
      lastTag: 'v0.2.4',
      prs: [merged(1, 'release: v0.2.4'), feat(2), feat(3), feat(4), feat(5), feat(6), fix(7), fix(8), fix(9), fix(10)],
    }),
  )
  assert.equal(plan.total, 9)
  assert.equal(plan.shouldRelease, false)
})

test('a package version that disagrees with the last tag fails closed', () => {
  const plan = planRelease(input({ packageVersion: '0.2.5', prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)] }))
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'version-tag-mismatch')
})

test('a log/API disagreement adds a reason line and does not block the night', () => {
  const plan = planRelease(
    input({
      prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)],
      crossCheck: { logPrNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 99] },
    }),
  )
  assert.equal(plan.shouldRelease, true)
  assert.match(plan.reason, /log-only-prs=99/)
})

test('PRs merged before the last tag are ignored when the tag time is known', () => {
  const plan = planRelease(
    input({
      lastTagCommittedAt: '2026-11-06T00:00:00Z',
      prs: [merged(1, 'feat: before the tag', [], '2026-11-05T00:00:00Z'), feat(2), feat(3), feat(4), feat(5), feat(6), fix(7), fix(8), fix(9), fix(10)],
    }),
  )
  assert.equal(plan.total, 9)
  assert.equal(plan.shouldRelease, false)
})

test('an existing next version tag blocks the release', () => {
  const plan = planRelease(
    input({
      prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)],
      existingTags: ['v0.2.4', 'v0.3.0'],
    }),
  )
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'tag-exists')
})

test('an unparsable package version fails closed instead of guessing', () => {
  const plan = planRelease(input({ lastTag: 'v0.3', packageVersion: '0.3' }))
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'invalid-version')
})

test('the same ISO week bumps the patch, a new week bumps the minor', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const sameWeek = planRelease(input({
    lastTag: 'v0.3.0', packageVersion: '0.3.0', existingTags: ['v0.3.0'],
    lastTagCommittedAt: '2026-11-09T16:23:33Z', releaseAt: '2026-11-10T14:30:00Z', prs: ten,
  }))
  assert.equal(sameWeek.nextVersion, '0.3.1')
  assert.equal(sameWeek.bump, 'patch')

  const nextWeek = planRelease(input({
    lastTag: 'v0.3.0', packageVersion: '0.3.0', existingTags: ['v0.3.0'],
    lastTagCommittedAt: '2026-11-09T16:23:33Z', releaseAt: '2026-11-16T14:30:00Z', prs: ten,
  }))
  assert.equal(nextWeek.nextVersion, '0.4.0')
  assert.equal(nextWeek.bump, 'minor')

  const noDates = planRelease(input({ lastTag: 'v1.9.3', packageVersion: '1.9.3', existingTags: ['v1.9.3'], prs: ten }))
  assert.equal(noDates.nextVersion, '1.10.0')
  assert.equal(noDates.bump, 'minor')
})

test('an existing patch tag blocks the same-week release instead of repeating it', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({
    lastTag: 'v0.3.0', packageVersion: '0.3.0', existingTags: ['v0.3.0', 'v0.3.1'],
    lastTagCommittedAt: '2026-11-09T16:23:33Z', releaseAt: '2026-11-10T14:30:00Z', prs: ten,
  }))
  assert.equal(plan.nextVersion, '0.3.1')
  assert.equal(plan.reason, 'tag-exists')
})

// #1502: the version is allocated from the tag list, so a tag whose publish
// failed still consumes its number. Reading only tags is how v0.5.1 and v0.6.0
// vanished from the feed without a record. The planner now demands that the
// highest tag is either published or recorded as abandoned.
test('a last tag without a GitHub Release fails closed and names the tag', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({
    lastTag: 'v0.5.1', packageVersion: '0.5.1', existingTags: ['v0.5.0', 'v0.5.1'],
    publishedTags: ['v0.5.0'], abandonedTags: [], prs: ten,
  }))
  assert.equal(plan.shouldRelease, false)
  assert.match(plan.reason, /^unreleased-tag: v0\.5\.1/)
  assert.match(plan.reason, /docs\/releases\/abandoned\.json/)
})

test('a published last tag does not need a ledger entry', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({ publishedTags: ['v0.2.4'], abandonedTags: [], prs: ten }))
  assert.equal(plan.shouldRelease, true)
  assert.deepEqual(plan.supersedes, [])
})

test('an abandoned tag is a recorded decision, and the next release names what it carries past', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({
    lastTag: 'v0.6.1', packageVersion: '0.6.1', existingTags: ['v0.6.0', 'v0.6.1'],
    publishedTags: ['v0.6.1'], abandonedTags: ['v0.6.0'], prs: ten,
  }))
  assert.equal(plan.shouldRelease, true)
  assert.deepEqual(plan.supersedes, ['v0.6.0'], 'the body can say the version its changes shipped in')
  assert.equal(plan.reason, 'ok')
})

test('supersedes lists abandoned versions oldest first, and drops one that is already published', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({
    lastTag: 'v0.7.0', packageVersion: '0.7.0', existingTags: ['v0.5.1', 'v0.6.0', 'v0.6.5', 'v0.7.0'],
    publishedTags: ['v0.6.5', 'v0.7.0'], abandonedTags: ['v0.6.0', 'v0.5.1', 'v0.6.5'], prs: ten,
  }))
  assert.deepEqual(plan.supersedes, ['v0.5.1', 'v0.6.0'], 'oldest first, and a tag that did publish is not superseded')
})

test('an abandoned tag that a later release already shipped is not carried past again', () => {
  const ten = [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)]
  const plan = planRelease(input({
    lastTag: 'v0.7.0', packageVersion: '0.7.0', existingTags: ['v0.5.1', 'v0.6.0', 'v0.7.0'],
    publishedTags: ['v0.7.0'], abandonedTags: ['v0.5.1', 'v0.6.0'],
    supersededTags: ['v0.5.1', 'v0.6.0'], prs: ten,
  }))
  assert.equal(plan.shouldRelease, true)
  assert.deepEqual(plan.supersedes, [], 'the ledger keeps the evidence, but the next body must not claim them')
})

// #2134: an abandoned tag consumes its version but did not ship. Counting from
// its commit made the release that carries its changes past count only what
// landed since the failure, so the features already waiting for that release
// vanished. The count window starts at the newest tag with a GitHub Release; the
// refusal still reads the newest tag.
const ABANDONED_WINDOW: Partial<ReleasePlanInput> = {
  lastTag: 'v0.7.0',
  packageVersion: '0.7.0',
  existingTags: ['v0.6.2', 'v0.7.0'],
  publishedTags: ['v0.6.2'],
  abandonedTags: ['v0.7.0'],
  lastTagCommittedAt: '2026-12-15T14:51:00Z',
  releaseAt: '2026-12-18T12:00:00Z',
  prs: [
    ...[1, 2, 3, 4, 5].map((number) => merged(number, `feat: thing ${number}`, [], '2026-12-10T00:00:00Z')),
    ...[6, 7, 8, 9, 10].map((number) => merged(number, `fix: thing ${number}`, [], '2026-12-11T00:00:00Z')),
    ...[11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((number) => merged(number, `fix: thing ${number}`, [], '2026-12-16T00:00:00Z')),
  ],
}

test('an abandoned newest tag counts from the last published tag', () => {
  const plan = planRelease(input({ ...ABANDONED_WINDOW, windowFrom: '2026-12-04T20:07:54Z' }))
  assert.equal(plan.total, 20, 'the five features before the abandoned tag are counted again')
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, true, 'the release that carries v0.7.0 past now sees its features')
  assert.equal(plan.nextVersion, '0.7.1')
  assert.equal(plan.bump, 'patch')
  assert.deepEqual(plan.supersedes, ['v0.7.0'], 'the abandoned tag is still named')
  assert.equal(plan.reason, 'ok')
})

test('without a window start, the abandoned tag still bounds the count', () => {
  const plan = planRelease(input(ABANDONED_WINDOW))
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 0)
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'not-enough-features')
})

test('a published newest tag keeps counting from its own commit', () => {
  const plan = planRelease(input({
    lastTag: 'v0.6.2',
    packageVersion: '0.6.2',
    existingTags: ['v0.6.1', 'v0.6.2'],
    publishedTags: ['v0.6.1', 'v0.6.2'],
    abandonedTags: [],
    lastTagCommittedAt: '2026-12-04T20:07:54Z',
    prs: [
      merged(1, 'feat: before the tag', [], '2026-12-04T20:00:00Z'),
      ...[2, 3, 4, 5, 6].map((number) => merged(number, `feat: thing ${number}`, [], '2026-12-10T00:00:00Z')),
      ...[7, 8, 9, 10, 11].map((number) => merged(number, `fix: thing ${number}`, [], '2026-12-11T00:00:00Z')),
    ],
  }))
  assert.equal(plan.total, 10)
  assert.equal(plan.features, 5)
  assert.equal(plan.shouldRelease, true)
})

test('a window start does not bypass an unpublished newest tag', () => {
  const plan = planRelease(input({
    ...ABANDONED_WINDOW,
    abandonedTags: [],
    windowFrom: '2026-12-04T20:07:54Z',
    prs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => merged(number, `feat: thing ${number}`, [], '2026-12-16T00:00:00Z')),
  }))
  assert.equal(plan.shouldRelease, false)
  assert.match(plan.reason, /^unreleased-tag: v0\.7\.0 /)
})

test('an abandoned newest tag with no published tag fails closed', () => {
  const plan = planRelease(input({
    ...ABANDONED_WINDOW,
    publishedTags: [],
    existingTags: ['v0.7.0'],
    windowFrom: '',
    prs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => merged(number, `feat: thing ${number}`, [], '2026-12-16T00:00:00Z')),
  }))
  assert.equal(plan.total, 0, 'no published tag means no window to count from')
  assert.equal(plan.features, 0)
  assert.equal(plan.shouldRelease, false)
  assert.equal(plan.reason, 'not-enough-prs')
})

test('the plan is pure: the same input twice gives the same output and the input is not mutated', () => {
  const source = input({ prs: [feat(1), feat(2), feat(3), feat(4), feat(5), fix(6), fix(7), fix(8), fix(9), fix(10)] })
  const snapshot = JSON.stringify(source)
  const first = planRelease(source)
  const second = planRelease(source)
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(source), snapshot)
})

// #1557: on a release merge the same workflow run writes the tag in the `tag`
// job and dispatches `release.yml` at it. The plan job then reads the tag list
// seconds later, before the GitHub Release exists, and reported `unreleased-tag`
// for the publish its own run had just started. Measured on v0.6.2 (run
// 47415400357): tag written 20:07:54Z, plan red 20:08:07Z, Release published
// 20:12:39Z — 76 minutes of false red until a scheduled run re-evaluated the
// same head. A publish run that is still in flight is the evidence the chain is
// not broken; the tag's own age is not, because a tag pushed and never
// published looks exactly the same.
const V062_SHAPE: Partial<ReleasePlanInput> = {
  lastTag: 'v0.6.2',
  packageVersion: '0.6.2',
  existingTags: ['v0.6.1', 'v0.6.2'],
  publishedTags: ['v0.6.1'],
  abandonedTags: [],
  prs: [],
}

test('a tag whose publish run is in flight reads as publishing, not as a broken chain', () => {
  const plan = planRelease(input({
    ...V062_SHAPE,
    now: '2026-12-04T20:08:07Z',
    publishRuns: [{ tag: 'v0.6.2', status: 'in_progress', createdAt: '2026-12-04T20:07:54Z' }],
  }))
  assert.equal(plan.shouldRelease, false, 'the slot is publishing, so it must not plan a second release')
  assert.match(
    plan.reason,
    /^publishing-tag: v0\.6\.2 has no GitHub Release yet; its publish run is in_progress \(created 2026-12-04T20:07:54Z\)/,
    'the plan is green and names the publish it is waiting on',
  )
  assert.doesNotMatch(plan.reason, /^unreleased-tag/, 'the false refusal is gone from the plan job it went red in')
})

test('a window start does not bypass an in-flight publish on the newest tag', () => {
  const plan = planRelease(input({
    ...V062_SHAPE,
    windowFrom: '2026-11-01T00:00:00Z',
    now: '2026-12-04T20:08:07Z',
    publishRuns: [{ tag: 'v0.6.2', status: 'in_progress', createdAt: '2026-12-04T20:07:54Z' }],
  }))
  assert.equal(plan.shouldRelease, false)
  assert.match(plan.reason, /^publishing-tag: v0\.6\.2 /)
})

test('a queued publish run is in flight too', () => {
  const plan = planRelease(input({
    ...V062_SHAPE,
    now: '2026-12-04T20:08:07Z',
    publishRuns: [{ tag: 'v0.6.2', status: 'queued', createdAt: '2026-12-04T20:07:56Z' }],
  }))
  assert.match(plan.reason, /^publishing-tag: v0\.6\.2 /)
})

test('a genuinely broken chain keeps the red: no run, an old one, a finished one, or another tag', () => {
  const now = '2026-12-04T20:08:07Z'
  const cases: Array<{ why: string; publishRuns?: Array<{ tag: string; status: string; createdAt: string }> }> = [
    { why: 'no publish run was ever dispatched' },
    { why: 'empty run list', publishRuns: [] },
    {
      why: 'the only run is older than the in-flight window',
      publishRuns: [{ tag: 'v0.6.2', status: 'in_progress', createdAt: '2026-12-04T19:40:00Z' }],
    },
    {
      why: 'the run already finished without a Release, which is the failed publish the guard exists for',
      publishRuns: [{ tag: 'v0.6.2', status: 'completed', createdAt: '2026-12-04T20:07:54Z' }],
    },
    {
      why: 'the run publishes another tag',
      publishRuns: [{ tag: 'v0.6.1', status: 'in_progress', createdAt: '2026-12-04T20:07:54Z' }],
    },
  ]
  for (const row of cases) {
    const plan = planRelease(input({ ...V062_SHAPE, now, ...(row.publishRuns === undefined ? {} : { publishRuns: row.publishRuns }) }))
    assert.equal(plan.shouldRelease, false, row.why)
    assert.match(plan.reason, /^unreleased-tag: v0\.6\.2 has no GitHub Release/, `${row.why}: the guard still fires`)
  }
})

test('without a clock the in-flight window cannot be judged, so the red stays', () => {
  const plan = planRelease(input({
    ...V062_SHAPE,
    publishRuns: [{ tag: 'v0.6.2', status: 'in_progress', createdAt: '2026-12-04T20:07:54Z' }],
  }))
  assert.match(plan.reason, /^unreleased-tag: v0\.6\.2 /, 'a caller that omits now gets the old, conservative answer')
})

test('the in-flight window is fifteen minutes and both edges are exact', () => {
  const createdAt = '2026-12-04T20:07:54Z'
  const inside = new Date(Date.parse(createdAt) + PUBLISH_IN_FLIGHT_MS).toISOString()
  const outside = new Date(Date.parse(createdAt) + PUBLISH_IN_FLIGHT_MS + 1).toISOString()
  const at = (now: string): string => planRelease(input({
    ...V062_SHAPE, now,
    publishRuns: [{ tag: 'v0.6.2', status: 'in_progress', createdAt }],
  })).reason
  assert.match(at(inside), /^publishing-tag: /, 'the last millisecond of the window still counts')
  assert.match(at(outside), /^unreleased-tag: /, 'one millisecond past it is a stuck run, not a healthy publish')
})
