// The one record that says a tag with no GitHub Release is a failed publish
// (#1318).
//
// `refs/tags/v0.5.1` named commit `9343a5d9`, its publish run `46105511625`
// failed at step `Run npm run check`, and `GET /releases/tags/v0.5.1` answered
// 404. The tag gate failing is correct — that tag must not publish from that
// commit — but the whole record was a red run nobody watches, so a release that
// was never finished read as an ordinary bad night.
//
// This module is pure: the caller reads the tagged commit, the step that failed
// in the run and the records already on `#80`, and passes them in. Everything the
// suite can check — the text, the marker and the replay answer — is decided
// here, so the workflow step has no branch of its own to drift from:
//
//   post             no record for this tag yet: post the one line naming it;
//   already-reported the tag already has a record, so a second failed attempt
//                    for it posts nothing. One tag, one record, however many
//                    attempts fail — the record is about the tag, not the run.
//
// A tag that is missing, a commit that is missing and a step that is missing are
// caller bugs and throw: the record exists to name those three things, so a
// record that cannot is not quietly written with a blank where a fact belongs.

export const RELEASE_FAILURE_MARKER_PREFIX = 'release-failure'

// The step name is read from the run's jobs API. An empty answer is not a reason
// to stay silent — a tag with no release is worth a record even when the run's
// own job list could not be read — but the record must say which fact is missing
// rather than leave the sentence looking complete.
export const RELEASE_FAILURE_UNKNOWN_STEP = 'unknown (the run did not report a failed step)'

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

function failureRecordBody({ tag, commit, failingStep }) {
  return [
    releaseFailureMarker(tag),
    'Written-by: HugoXK',
    '',
    `\`${tag}\` is a tag with no GitHub Release: \`refs/tags/${tag}\` names commit \`${commit}\`, and the publish run failed at step \`${failingStep}\`.`,
    '',
    `The tag gate is right to refuse that commit, but a red run was the whole record, and a tag that exists with nothing published behind it is a release nobody finished. This line is posted once per tag by the \`if: failure()\` job in \`.github/workflows/release.yml\`; a second failed attempt for \`${tag}\` posts nothing (#1318).`,
    '',
    `Recovery is the one the release path already has: fix what \`${failingStep}\` names, and the next \`daily-release\` run finds the tag with no release and publishes at the existing tag — the tag is not deleted and not re-pointed (docs/deploy.md, "Finishing a half-made release").`,
  ].join('\n')
}

export function planReleaseFailure({ tag, commit, failingStep, comments = [] } = {}) {
  const cleanTag = requireText(tag, 'tag')
  const cleanCommit = requireText(commit, 'commit')
  const cleanStep = requireText(failingStep, 'failingStep')
  const marker = releaseFailureMarker(cleanTag)
  if (reportedReleaseFailureTags(comments).includes(cleanTag)) {
    return { post: false, marker, body: '', reason: `already-reported ${cleanTag}` }
  }
  const body = failureRecordBody({ tag: cleanTag, commit: cleanCommit, failingStep: cleanStep })
  return { post: true, marker, body, reason: `no record for ${cleanTag} yet` }
}
