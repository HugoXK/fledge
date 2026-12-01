// The one record that says a tag with no GitHub Release is a failed publish
// (#1318).
//
// `refs/tags/v0.5.1` named commit `9343a5d9`, its publish run `46105511625`
// failed at step `Run npm run check`, and `GET /releases/tags/v0.5.1` answered
// 404. The tag gate failing is correct — that tag must not publish from that
// commit — but the whole record was a red run nobody watches, so a release that
// was never finished read as an ordinary bad night.
//
// This module is pure: the caller reads the GitHub Release state for the tag, the
// tagged commit, the step that failed in the run and the records already on
// `#80`, and passes them in. Everything the suite can check — the text, the
// marker and the replay answer — is decided here, so the workflow step has no
// branch of its own to drift from. The answer is three-way, because the release
// state is the one fact the record asserts:
//
//   post   the lookup answered *absent* and no record exists for this tag: post
//          the one line naming it, the commit and the step;
//   skip   the lookup answered *present*, so the release exists and the record
//          would be false (the publish creates the release before it attaches the
//          SBOM and verifies the chain, and either can fail afterwards); or the
//          tag already has a record, so a second failed attempt posts nothing.
//          One tag, one record, however many attempts fail.
//   refuse the lookup answered *unreadable* (403, 5xx, no HTTP status): the
//          caller writes nothing and exits non-zero, because "no release" is the
//          one answer a failed read does not carry.
//
// A tag that is missing, a commit that is missing and a release state that is not
// one of the three names are caller bugs and throw. A *step* that is missing does
// not: the run's own job list can be unreadable, and a tag with no release is
// worth a line either way, so the record names the gap instead of going silent.

export const RELEASE_FAILURE_MARKER_PREFIX = 'release-failure'

// The step name is read from the run's jobs API. An empty answer is not a reason
// to stay silent — a tag with no release is worth a record even when the run's
// own job list could not be read — but the record must say which fact is missing
// rather than leave the sentence looking complete. The planner owns this sentence
// so the step has no copy of it to drift from.
export const RELEASE_FAILURE_UNKNOWN_STEP = 'unknown (the run did not report a failed step)'

// The step whose failure means the tag itself was refused rather than that the
// publish broke halfway. `Run npm run check` is the gate: the commit's own checks
// say this tag must not be published from it. Every other failing step may have
// run after the release existed, so the record must not claim the gate refused it.
export const RELEASE_FAILURE_GATE_STEPS = ['Run npm run check']

const RELEASE_STATES = ['present', 'absent', 'unreadable']

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`planReleaseFailure needs a ${name}`)
  }
  return value.trim()
}

export function releaseFailureMarker(tag) {
  return `<!-- ${RELEASE_FAILURE_MARKER_PREFIX}:tag=${requireText(tag, 'tag')} -->`
}

// The record set is the comment list on `#80`, which is longer than one page and
// whose newest line is rarely the one under test, so every body is read rather
// than the last. The marker is the first line of a record; an ordinary release
// line that happens to quote a marker deeper in its body is not a record.
export function reportedReleaseFailureTags(comments = []) {
  const pattern = new RegExp(`^<!-- ${RELEASE_FAILURE_MARKER_PREFIX}:tag=(.+?) -->$`)
  const tags = []
  for (const comment of comments ?? []) {
    const body = typeof comment === 'string' ? comment : comment?.body
    if (typeof body !== 'string') continue
    const firstLine = (body.split('\n')[0] ?? '').trim()
    const match = pattern.exec(firstLine)
    if (match !== null && !tags.includes(match[1])) tags.push(match[1])
  }
  return tags
}

// The gate sentence is only true when the gate is the step that failed; every
// other failure is worded neutrally, because the publish job creates the release
// before `Attach the SBOM` and `Verify the release chain`, and both can fail after
// publication.
function failureOpening(failingStep) {
  if (RELEASE_FAILURE_GATE_STEPS.includes(failingStep)) {
    return 'The tag gate is right to refuse that commit, but a red run was the whole record'
  }
  return 'The publish did not complete, but a red run was the whole record'
}

function failureRecordBody({ tag, commit, failingStep, runUrl }) {
  const lines = [
    releaseFailureMarker(tag),
    'Written-by: HugoXK',
    '',
    `\`${tag}\` is a tag with no GitHub Release: \`refs/tags/${tag}\` names commit \`${commit}\`, and the publish run failed at step \`${failingStep}\`.`,
    '',
    `${failureOpening(failingStep)}, and a tag that exists with nothing published behind it is a release nobody finished. This line is posted once per tag by the \`if: failure()\` job in \`.github/workflows/release.yml\`, after that job read \`GET /releases/tags/${tag}\` and got 404 — a release that exists is never recorded here; a second failed attempt for \`${tag}\` posts nothing (#1318).`,
  ]
  if (typeof runUrl === 'string' && runUrl.trim() !== '') {
    lines.push('', `The failed run: ${runUrl.trim()}`)
  }
  lines.push(
    '',
    `Recovery is the one the release path already has: fix what \`${failingStep}\` names, and the next \`daily-release\` run finds the tag with no release and publishes at the existing tag — the tag is not deleted and not re-pointed (docs/deploy.md, "Finishing a half-made release").`,
  )
  return lines.join('\n')
}

export function planReleaseFailure({ tag, commit, failingStep, releaseState, runUrl, comments = [] } = {}) {
  const cleanTag = requireText(tag, 'tag')
  const marker = releaseFailureMarker(cleanTag)
  if (!RELEASE_STATES.includes(releaseState)) {
    throw new TypeError('planReleaseFailure needs a releaseState of present, absent or unreadable')
  }
  if (releaseState === 'unreadable') {
    return { decision: 'refuse', marker, body: '', reason: `release-unreadable ${cleanTag}` }
  }
  if (releaseState === 'present') {
    return { decision: 'skip', marker, body: '', reason: `release-exists ${cleanTag}` }
  }
  const cleanCommit = requireText(commit, 'commit')
  const requestedStep = typeof failingStep === 'string' ? failingStep.trim() : ''
  const cleanStep = requestedStep === '' ? RELEASE_FAILURE_UNKNOWN_STEP : requestedStep
  if (reportedReleaseFailureTags(comments).includes(cleanTag)) {
    return { decision: 'skip', marker, body: '', reason: `already-reported ${cleanTag}` }
  }
  const body = failureRecordBody({ tag: cleanTag, commit: cleanCommit, failingStep: cleanStep, runUrl })
  return { decision: 'post', marker, body, reason: `no record for ${cleanTag} yet` }
}
