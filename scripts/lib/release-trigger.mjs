// Which runs may plan the daily minor release (#315).
//
// The rule used to be carried by the event name alone: the `release` job ran on
// `schedule` and `workflow_dispatch`, and an ordinary merge to `main` was not
// allowed to plan. That made the scheduler the only dependable delivery path, and
// GitHub delivered `schedule` once in 68 runs — 6h27m late. The quantity the
// release rule counts (merged pull requests since the tag) changes only on a push
// to `main`, so a push can fill an open slot; since #548 the workflow only feeds
// this predicate a push that touched a release-shaped path, plus the two
// scheduled slots and a manual dispatch. The policy here is unchanged: an
// ordinary feature merge no longer pays for a full plan, and any run that does
// arrive still uses the same one-slot rule.
//
// Pure: no clock, no network, no environment. The workflow passes `now` and the
// state it already fetches; every decision is testable without a night.
//
// A slot ships at most once. Its marker is remote state, not run history: after a
// plan the `release/v<next>` branch exists, and after the merge the tag is newer
// than the boundary. So nothing has to remember that an earlier run planned.
//
// An orphan branch (`release/v<next>` with no pull request and no tag) is #333's
// subject: the drive reports it red by name. Here the same branch is a plain
// `branch-exists` no-plan, because the drive keeps its own red and this module
// must never be the thing that turns a wedged slot green.

/**
 * The weekly boundary in UTC: Friday 12:00Z, which is Friday 20:00 in
 * Asia/Shanghai. One release per week, on the evening the owner picked.
 *
 * The old slot was daily at 02:00Z (10:00 Asia/Shanghai). ADR 0030 records the
 * change and why: the daily cadence produced a release PR every day, most of
 * which the rule declined, and the owner now wants one update a week.
 */
export const BOUNDARY = '12:00Z Friday'
export const SLOT_WEEKDAY = 5
const BOUNDARY_HOUR = 12
const BOUNDARY_MINUTE = 0
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
// The production host's clock runs ~28 minutes ahead (#758), so a release that
// fills the slot can carry a commit time just before 12:00Z. The tag counts for
// the slot from an hour before the boundary; without this a fast clock releases
// the same week twice.
const EARLY_MS = 60 * 60 * 1000

const VERSION = /^\d+\.\d+\.\d+$/
const EVENTS = new Set(['push', 'schedule', 'workflow_dispatch'])

/**
 * The most recent Friday 12:00Z at or before `now`, as an ISO string, or null
 * when the clock cannot be read. A Saturday push therefore compares against the
 * Friday slot that just passed, which is what makes a dropped slot catch up.
 */
export function latestBoundary(now) {
  const at = now instanceof Date ? now : new Date(String(now ?? ''))
  const ms = at.getTime()
  if (Number.isNaN(ms)) return null
  let slot = slotOfUtcWeek(at)
  if (slot > ms) slot -= WEEK_MS
  return new Date(slot).toISOString()
}

/** The Friday 12:00Z of the UTC week that contains `at`, in milliseconds. */
function slotOfUtcWeek(at) {
  const back = (at.getUTCDay() - SLOT_WEEKDAY + 7) % 7
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - back, BOUNDARY_HOUR, BOUNDARY_MINUTE, 0, 0)
}

function branchNames(branches) {
  if (!Array.isArray(branches)) return []
  return branches
    .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
    .filter((name) => typeof name === 'string' && name !== '')
}

function no(reason, boundary) {
  return { plan: false, catchUp: false, boundary: boundary ?? null, reason }
}

// #1204: a night held by an open release pull request has one question worth
// reporting — is that pull request red? — and the answer lives on its head, so
// the reason names the head and the `ci-ok` conclusion whenever the caller
// collected them. A caller that passes only the number keeps the old reason;
// nothing here may turn a red tip into a green night, it only says what it saw.
function openPrReason(open) {
  const number = Number(open?.number ?? 0)
  const head = String(open?.headSha ?? '')
  const conclusion = String(open?.ciOk ?? '')
  const failed = Array.isArray(open?.failedChecks)
    ? open.failedChecks.map(String).filter((name) => name !== '')
    : []
  let reason = `open-pr: #${number} is the open release pull request`
  if (head === '' && conclusion === '') return reason
  if (head !== '') reason += ` at ${head.slice(0, 7)}`
  if (conclusion !== '') reason += `, ci-ok ${conclusion}`
  if (conclusion !== '' && conclusion !== 'success' && failed.length > 0) {
    reason += ` (failing: ${failed.join(', ')})`
  }
  return reason
}

/**
 * Decide whether this run plans the night.
 *
 * Returns `{ plan, catchUp, boundary, reason }`. The reason starts with a stable
 * token (`slot-open`, `catch-up`, `guard`, `open-pr`, `branch-exists`,
 * `tag-exists`, `slot-shipped`, `invalid-*`, `unknown-event`) so the job summary
 * and a test can both name the real blocker.
 */
export function decideTrigger(input = {}) {
  const {
    event,
    now,
    tags = [],
    branches = [],
    openReleasePullRequests = [],
    nextVersion = '',
    lastTagCommittedAt = '',
    guardsPass = true,
    guardReason = '',
  } = input

  if (!EVENTS.has(event)) {
    return no(`unknown-event: ${String(event)} is not a trigger this routine plans on`)
  }
  // The planner's guards come first: a night the rule refuses has no version to
  // judge and no slot to fill.
  if (guardsPass !== true) {
    return no(`guard: ${String(guardReason) === '' ? 'the planner refused the night' : String(guardReason)}`)
  }
  const version = String(nextVersion ?? '')
  if (!VERSION.test(version)) {
    return no(`invalid-version: ${version === '' ? 'the planner returned no next version' : `${version} is not X.Y.Z`}`)
  }
  const boundary = latestBoundary(now)
  if (boundary === null) {
    return no(`invalid-clock: ${String(now)} cannot be placed against the ${BOUNDARY} boundary`)
  }

  // #881: the external trigger runs on a host whose clock is ~28 minutes ahead
  // (#758), so a `0 12 * * 5` cron reaches the API before the boundary. A
  // dispatch before its own Friday's boundary can only create a release commit
  // for the previous week's slot, so it is refused here as well as in the
  // trigger script; the scheduled run remains the fallback for the slot. A
  // dispatch on any other weekday is still judged against that week's boundary:
  // before the week shipped it is the catch-up, and after it shipped the
  // `slot-shipped` check below refuses a second release.
  const at = new Date(String(now))
  const todayBoundary = slotOfUtcWeek(at)
  const today = new Date(todayBoundary).toISOString()
  if (event === 'workflow_dispatch' && at.getUTCDay() === SLOT_WEEKDAY && at.getTime() < todayBoundary) {
    return no(`before-boundary: a dispatch at ${String(now)} is before today's ${today} boundary`, boundary)
  }

  const tag = `v${version}`
  if (Array.isArray(tags) && tags.map(String).includes(tag)) {
    return no(`tag-exists: ${tag} is already tagged, so that slot shipped`, boundary)
  }
  const open = Array.isArray(openReleasePullRequests)
    ? openReleasePullRequests.find((pr) => pr !== null && pr !== undefined)
    : undefined
  if (open !== undefined) {
    return no(openPrReason(open), boundary)
  }
  const branch = `release/v${version}`
  if (branchNames(branches).includes(branch)) {
    return no(`branch-exists: ${branch} is already on the remote`, boundary)
  }

  const committedAt = String(lastTagCommittedAt ?? '')
  if (committedAt !== '') {
    const committed = Date.parse(committedAt)
    if (Number.isNaN(committed)) {
      return no(`invalid-tag-time: ${committedAt} cannot be read, so the slot cannot be judged`, boundary)
    }
    // #881: a tag counts for the slot from an hour before its boundary, not from
    // the boundary instant. The production host's clock is ~28 minutes ahead
    // (#758), so the slot's release commit can carry 11:32Z on the boundary day;
    // compared against 12:00Z it read as unshipped and released the same week
    // twice.
    if (committed >= Date.parse(boundary) - EARLY_MS) {
      return no(`slot-shipped: the newest tag was committed at ${committedAt}, inside the ${boundary} slot`, boundary)
    }
  }

  // A push on any day other than the slot's own Friday, after a slot that went
  // unreleased, is the catch-up: a dropped Friday must not cost a whole week.
  const slotDay = boundary.slice(0, 10)
  const currentDay = new Date(at.getTime()).toISOString().slice(0, 10)
  if (event === 'push' && currentDay !== slotDay) {
    return { plan: true, catchUp: true, boundary, reason: `catch-up: the ${boundary} boundary went unreleased and this push is after it` }
  }
  return { plan: true, catchUp: false, boundary, reason: `slot-open: the ${boundary} boundary has not shipped` }
}
