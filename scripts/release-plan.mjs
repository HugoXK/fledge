#!/usr/bin/env node
// Daily minor release planner (issue #80).
//
// Pure: no file system, no network, no clock, no environment. The workflow
// collects the inputs and prints the result; every decision lives here so it can
// be tested without a repository, a token or a night.
//
// Anything ambiguous fails closed: an unparsable version, a version that does
// not match the last tag, or a count that cannot be trusted never releases.

import { nextReleaseVersion } from './lib/release-version.mjs'

export const MIN_PRS = 10
export const MIN_FEATURES = 5
// #1557: how recently a publish run must have been created to still be the
// release this run is watching. Long enough for a queued run to start, short
// enough that a run hung overnight cannot turn the broken-chain guard off.
export const PUBLISH_IN_FLIGHT_MS = 15 * 60 * 1000

// The statuses a workflow run reports while it has not finished. `release.yml`
// is dispatched with `--ref <tag>`, so a run's head branch is the tag it
// publishes; only a run for this tag, still in one of these states and created
// inside the window, explains an absent Release. A finished run that produced no
// Release is the failed publish the planner's refusal exists for.
const PUBLISH_IN_FLIGHT = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending'])

function inFlightPublish(runs, tag, now) {
  if (!Array.isArray(runs) || typeof tag !== 'string' || tag === '') return null
  // The planner has no clock. A caller that does not say when "now" is cannot
  // judge the run's age, so it gets the conservative answer: no in-flight
  // publish, and the tag keeps its refusal.
  const at = Date.parse(typeof now === 'string' ? now : '')
  if (Number.isNaN(at)) return null
  for (const run of runs) {
    if (String(run?.tag ?? '') !== tag) continue
    if (!PUBLISH_IN_FLIGHT.has(String(run?.status ?? ''))) continue
    const createdAt = String(run?.createdAt ?? '')
    const created = Date.parse(createdAt)
    if (Number.isNaN(created) || at - created > PUBLISH_IN_FLIGHT_MS) continue
    return { status: String(run.status), createdAt }
  }
  return null
}

// "feat: x", "feat(ui): x", "feature: x", "feature(scope): x". A conventional
// `feat!:` is deliberately not matched: the rule names those two prefixes, and
// under-counting a feature is the conservative direction.
const FEATURE_TITLE = /^(?:feat|feature)(?:\([^)]*\))?:/
const REVERT_TITLE = /^(?:revert:|revert ")/i
const RELEASE_PR_TITLE = /^release:/

function titleOf(pr) {
  return typeof pr?.title === 'string' ? pr.title : ''
}

function labelsOf(pr) {
  return Array.isArray(pr?.labels) ? pr.labels : []
}

function isRevert(pr) {
  return REVERT_TITLE.test(titleOf(pr))
}

function isFeature(pr) {
  if (isRevert(pr)) return false
  return FEATURE_TITLE.test(titleOf(pr)) || labelsOf(pr).includes('enhancement')
}

function isReleasePr(pr) {
  return RELEASE_PR_TITLE.test(titleOf(pr))
}

// mergedAt is authoritative, so a PR whose timestamp cannot be read is dropped
// once a window start is known rather than counted: fewer counted merges can
// only make a release less likely. `windowFrom` is separate from the newest
// tag's commit time: when the newest tag is recorded abandoned, the changes that
// release carries past already landed before it (#2134).
function windowOf(prs, windowFrom) {
  if (windowFrom === undefined || windowFrom === null) return prs
  const threshold = Date.parse(windowFrom)
  if (Number.isNaN(threshold)) return []
  return prs.filter((pr) => {
    const at = Date.parse(pr?.mergedAt)
    return !Number.isNaN(at) && at > threshold
  })
}

function crossCheckLines(apiNumbers, logPrNumbers) {
  const api = new Set(apiNumbers)
  const log = new Set(Array.isArray(logPrNumbers) ? logPrNumbers : [])
  // An empty log set means the cross-check did not run; reporting every API PR
  // as api-only on every night would be noise, not a finding.
  if (log.size === 0) return []
  const logOnly = [...log].filter((number) => !api.has(number)).sort((a, b) => a - b)
  const apiOnly = [...api].filter((number) => !log.has(number)).sort((a, b) => a - b)
  const lines = []
  if (logOnly.length > 0) lines.push(`log-only-prs=${logOnly.join(',')}`)
  if (apiOnly.length > 0) lines.push(`api-only-prs=${apiOnly.join(',')}`)
  return lines
}

/**
 * Plan one night. See scripts/release-plan.d.mts for the shapes.
 */
export function planRelease(input) {
  const {
    lastTag,
    packageVersion,
    prs,
    fragments,
    openReleasePr,
    existingTags,
    publishedTags,
    abandonedTags,
    supersededTags,
    crossCheck,
    lastTagCommittedAt,
    windowFrom,
    releaseAt,
    publishRuns,
    now,
  } = input ?? {}

  // The planner is told how many fragments exist, not what they are called. The
  // contract is a count and nothing else: a malformed value is zero, so the
  // night is refused as `no-fragments` instead of printing `NaN` in the body.
  const fragmentCount = Number.isInteger(fragments) && fragments > 0 ? fragments : 0
  const tags = Array.isArray(existingTags) ? existingTags : []
  // `publishedTags` is the tags that carry a GitHub Release. A caller that does
  // not supply it keeps the old behaviour (no tag has to be published), so the
  // pure planner stays usable in a fixture that has no release feed. The
  // workflow always supplies it.
  const published = Array.isArray(publishedTags) ? new Set(publishedTags.map(String)) : null
  const abandoned = new Set(Array.isArray(abandonedTags) ? abandonedTags.map(String) : [])
  // An abandoned tag whose changes already shipped in a later published
  // release is history, not something the next release still carries past.
  // The ledger records `supersededBy`; without it every future release would
  // claim v0.5.1 and v0.6.0 forever.
  const superseded = new Set(Array.isArray(supersededTags) ? supersededTags.map(String) : [])
  const windowed = windowOf(Array.isArray(prs) ? prs : [], windowFrom ?? lastTagCommittedAt)

  // One PR is one merge even if the API page set repeats it.
  const byNumber = new Map()
  for (const pr of windowed) {
    if (typeof pr?.number !== 'number') continue
    if (!byNumber.has(pr.number)) byNumber.set(pr.number, pr)
  }
  const apiNumbers = [...byNumber.keys()]
  const counted = [...byNumber.values()].filter((pr) => !isReleasePr(pr))
  const total = counted.length
  const features = counted.filter(isFeature).length

  const next = nextReleaseVersion({
    packageVersion: typeof packageVersion === 'string' ? packageVersion : '',
    lastTagCommittedAt,
    releaseAt,
  })
  const nextVersion = next.version

  // #1557: the tag job of this same workflow run writes the tag and dispatches
  // `release.yml` at it, so the plan job reads the tag list before the Release
  // exists. An absent Release is only a broken chain when nothing is publishing
  // that tag; a run still in flight is the publish, not the defect.
  const lastTagUnreleased =
    typeof lastTag === 'string' && lastTag !== '' && published !== null && !published.has(lastTag) && !abandoned.has(lastTag)
  const publish = lastTagUnreleased ? inFlightPublish(publishRuns, lastTag, now) : null

  const tokens = []
  if (nextVersion === '') tokens.push('invalid-version')
  else if (lastTag !== `v${packageVersion}`) tokens.push('version-tag-mismatch')
  // A tag whose publish failed still consumes its number, because the planner
  // reads the tag list. Advancing past it silently is how v0.5.1 and v0.6.0
  // vanished from the release feed. The tag is either published or recorded as
  // abandoned in `docs/releases/abandoned.json`; anything else fails closed and
  // names the tag, so the gap is a decision rather than an accident.
  else if (lastTagUnreleased) {
    if (publish === null) {
      tokens.push(`unreleased-tag: ${lastTag} has no GitHub Release; publish it or record it abandoned in docs/releases/abandoned.json`)
    } else {
      tokens.push(`publishing-tag: ${lastTag} has no GitHub Release yet; its publish run is ${publish.status} (created ${publish.createdAt})`)
    }
  }
  else if (tags.includes(`v${nextVersion}`)) tokens.push('tag-exists')
  else if (openReleasePr === true) tokens.push('open-release-pr')
  else if (total < MIN_PRS) tokens.push('not-enough-prs')
  else if (features < MIN_FEATURES) tokens.push('not-enough-features')
  else if (fragmentCount === 0) tokens.push('no-fragments')
  else tokens.push('ok')

  tokens.push(...crossCheckLines(apiNumbers, crossCheck?.logPrNumbers))

  // The release notes say which earlier versions this one carries past: a tag
  // whose gate failed is never republished, so the next release is where its
  // changes actually ship. Sorted oldest first so the sentence stays stable.
  const supersedes = [...abandoned]
    .filter((tag) => tag !== '' && !superseded.has(tag) && (published === null || !published.has(tag)))
    .sort(compareVersions)

  return {
    total,
    features,
    fragments: fragmentCount,
    nextVersion,
    bump: next.bump,
    supersedes,
    reason: tokens.join('; '),
    shouldRelease: tokens[0] === 'ok',
  }
}

function compareVersions(left, right) {
  const a = left.replace(/^v/, '').split('.').map(Number)
  const b = right.replace(/^v/, '').split('.').map(Number)
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}
