#!/usr/bin/env node
// Which release-slot day failed to ship, and the one card that says so (#941).
//
// Pure: the caller supplies the clock reading, the releases, the workflow runs
// and the recent issues, so every decision is executable in the suite without a
// token, a repository or a clock. The driver reads `now` from the API `Date`
// response header, never from the host: the box clock has been wrong before and
// a subtraction from it would place the slot on the wrong day.
//
// Invariants:
//   - the slot is Friday 12:00Z (Friday 20:00 Asia/Shanghai, ADR 0030); a
//     reading before that boundary belongs to the previous week's slot, which is
//     what lets a tick before Friday noon keep judging last week rather than
//     this one.
//   - nothing is said before the grace window ends. A release that is merely
//     late is the workflow's business; the card is for a week that has no release
//     after the window.
//   - a release counts only when `published_at` falls in [slot, slot + 7 days).
//     A release published before the boundary belongs to the previous week, and
//     the manual dispatch the card's evidence names is exactly that shape.
//   - one card per slot, ever: the card carries a marker built from the slot,
//     and the planner refuses when any issue (open or closed) already carries
//     it. A rerun of the same day is therefore a no-op, not a second card.
//   - three nights, three statements (#1222). A planner that declined is not a
//     miss: the `daily-release` run succeeded and its `release-plan` artifact
//     says `shouldRelease: false`, so the slot is `declined` and opens no card.
//     A run that failed, and no run at all, are both `missed` — the two alarms
//     the card names separately. A successful run whose plan cannot be read is
//     still `missed`: silence would hide a real miss, so the alarm is the safe
//     direction.
//   - a no-run tick is not a verdict while a late run may still land (#2101):
//     after grace the slot waits NO_RUN_SETTLE_MINUTES before saying no run, so
//     the 12-18 runs (4h58m and 5h59m late) and the 12-11 run (16h37m late) are
//     read before the card calls it no-run. The card records what its tick
//     measured, "no run observed as of <time>", not that the workflow never ran.
//   - a run that has not finished has not missed anything (#1439). While any
//     observed run is not `completed` its conclusion is empty, and a card that
//     called that a failure would say "concluded `no conclusion`" about a night
//     that was still running. The slot therefore `defer`s — the tick names the
//     run it is waiting for and opens nothing — and it must do so before the
//     decline test, whose `failed.length === 0` would otherwise read one green
//     run plus one live run as "the planner declined".
//   - the detector is read-only except for the card. It dispatches nothing,
//     creates no tag or release, and writes no file.

import { inflateRawSync } from 'node:zlib'

import { readReleaseDecision } from './release-decision.mjs'

export const SLOT_WEEKDAY_UTC = 5
export const SLOT_HOUR_UTC = 12
export const GRACE_MINUTES = 60
// #2101: late runs are normal. The 12-18 runs arrived 4h58m and 5h59m after the
// slot; the 12-11 run arrived 16h37m late. A full day after grace keeps the
// no-run card from freezing a cause that the next tick would contradict.
export const NO_RUN_SETTLE_MINUTES = 24 * 60
export const SLOT_MARKER_PREFIX = 'release-slot-watchdog'

const MINUTE_MS = 60_000
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const NO_RUN_SETTLE_MS = NO_RUN_SETTLE_MINUTES * MINUTE_MS

function parseTime(value) {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** The slot governing `now`, its week and the instant its grace window ends. */
export function slotFor(now, graceMinutes = GRACE_MINUTES) {
  const ms = parseTime(String(now ?? ''))
  if (ms === null) return null
  const at = new Date(ms)
  const back = (at.getUTCDay() - SLOT_WEEKDAY_UTC + 7) % 7
  let slotMs = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - back, SLOT_HOUR_UTC, 0, 0, 0)
  // A reading before this Friday's boundary still belongs to last week's slot:
  // the slot's window runs Friday 12:00Z to the next Friday, so an early Friday
  // tick is the last chance to catch last week, not a too-early look at this one.
  if (ms < slotMs) slotMs -= WEEK_MS
  const slot = iso(slotMs)
  return { slot, day: slot.slice(0, 10), graceEnds: iso(slotMs + graceMinutes * MINUTE_MS) }
}

/** The marker that makes a card belong to exactly one slot. */
export function markerFor(slot) {
  return `<!-- ${SLOT_MARKER_PREFIX}:slot=${String(slot ?? '')} -->`
}

function releaseOf(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const published = parseTime(String(entry.published_at ?? ''))
  if (published === null) return null
  return { tag: String(entry.tag_name ?? ''), publishedAt: iso(published), published }
}

function runsOf(runs, fromMs, toMs) {
  const out = []
  for (const entry of Array.isArray(runs) ? runs : []) {
    if (entry === null || typeof entry !== 'object') continue
    const created = parseTime(String(entry.created_at ?? ''))
    if (created === null || created < fromMs || created >= toMs) continue
    out.push({
      id: Number(entry.id ?? 0),
      event: String(entry.event ?? ''),
      status: String(entry.status ?? ''),
      conclusion: String(entry.conclusion ?? ''),
      createdAt: iso(created),
      headSha: String(entry.head_sha ?? ''),
    })
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id))
}

function runLine(run) {
  const conclusion = run.conclusion === '' ? 'no conclusion' : run.conclusion
  const sha = run.headSha === '' ? '' : `, head ${run.headSha.slice(0, 12)}`
  return `- run ${run.id}: event \`${run.event}\`, ${run.status}, ${conclusion}, created ${run.createdAt}${sha}`
}

/**
 * Which alarm a missed night is (#1222): the workflow failed, it never ran, its
 * plan could not be read, or it said release and shipped nothing. The card says
 * which one in its body, so a reader does not need the workflow log.
 */
export const ALARMS = ['workflow-failed', 'no-run', 'plan-unavailable', 'release-not-shipped', 'blocked-missing-ci-ok']

function alarmText(alarm, observed, planReason = '', checkedAt = '', decisionReason = '') {
  if (alarm === 'no-run') {
    return `no run observed as of ${checkedAt}: this tick sees no \`daily-release\` run in the slot's window, and a late run may still arrive.`
  }
  if (alarm === 'workflow-failed') {
    const failed = observed.filter((run) => run.conclusion !== 'success')
    const named = failed
      .map((run) => `run ${run.id} concluded \`${run.conclusion === '' ? 'no conclusion' : run.conclusion}\``)
      .join(', ')
    const decide = decisionReason === ''
      ? ''
      : ` Its \`Decide\` step recorded \`failed\`: ${decisionReason}.`
    return `the \`daily-release\` workflow ran for this slot and did not finish green: ${named}.${decide} The gate may never have been asked, so this is the workflow, not the rule.`
  }
  if (alarm === 'blocked-missing-ci-ok') {
    return 'the `daily-release` workflow ran for this slot and its own `Decide` step recorded `blocked-missing-ci-ok`: the rule was met, but the run waited for a `ci-ok` conclusion that never settled, so nothing was pushed. The gate was never asked; the planner did not decline.'
  }
  if (alarm === 'plan-unavailable') {
    return 'the `daily-release` workflow ran successfully, but its `release-plan` artifact could not be read — so a declined night cannot be told from a miss, and the miss is reported.'
  }
  if (planReason !== '' && !isQuietPlanReason(planReason)) {
    return `the \`daily-release\` workflow ran successfully and the planner refused this slot: ${planReason}. The refusal is not a quiet week: no release can ship until it is cleared, so the slot is a miss.`
  }
  return 'the `daily-release` workflow ran successfully and the planner said release, yet no release was published inside the window.'
}

/**
 * The only plan reasons that mean "this week had nothing worth a release"
 * (`scripts/release-plan.mjs:139-141`). Every other `shouldRelease: false`
 * reason is a refusal the planner recorded — an unpublished tag, an open release
 * pull request, a version/tag mismatch — and must not be read as a quiet week:
 * #1534 was a tag that stayed unpublished while every slot reported `declined`.
 */
export const QUIET_PLAN_REASONS = ['not-enough-prs', 'not-enough-features', 'no-fragments']

/** The first token of a plan reason; `release-plan` joins them with `; `. */
function isQuietPlanReason(reason) {
  const first = String(reason ?? '').split(';')[0]?.trim() ?? ''
  return QUIET_PLAN_REASONS.includes(first)
}

/** The plan the daily-release run publishes, or null when it cannot be read. */
function planOf(plan) {
  if (plan === null || typeof plan !== 'object') return null
  if (typeof plan.shouldRelease !== 'boolean') return null
  return {
    shouldRelease: plan.shouldRelease,
    reason: typeof plan.reason === 'string' ? plan.reason : '',
    total: Number.isFinite(Number(plan.total)) ? Number(plan.total) : 0,
    features: Number.isFinite(Number(plan.features)) ? Number(plan.features) : 0,
    fragments: Number.isFinite(Number(plan.fragments)) ? Number(plan.fragments) : 0,
  }
}

/**
 * Read `release-plan.json` out of the zip the artifact download answers (#1222).
 *
 * Pure and dependency-free: the publish job uploads the plan as the
 * `release-plan` artifact, GitHub serves artifacts as a zip, and this is the
 * smallest reader that gets the JSON out of one. Anything unreadable answers
 * null, which the decision treats as "the plan is not known" — a miss, never a
 * silent decline.
 *
 * The job publishes `{ mainSha, plan, drive }`, not the plan object on its own,
 * so the plan is read from `plan`; a bare plan keeps working (#1220). Reading
 * only the top level called every real declined night unreadable and opened a
 * "missed release" card for it.
 */
export function planFromArtifactZip(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  const entry = zipEntry(buffer, 'release-plan.json')
  if (entry === null) return null
  let parsed
  try {
    parsed = JSON.parse(entry.toString('utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return planOf(parsed) ?? planOf(parsed.plan)
}

/**
 * Read `release-decision.json` out of the zip the artifact download answers
 * (#1432). The run records the decision it made; a record that cannot be read is
 * `decision-invalid: <field>` and is never treated as a decline.
 */
export function decisionFromArtifactZip(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  const entry = zipEntry(buffer, 'release-decision.json')
  if (entry === null) return { ok: false, error: 'decision-invalid: artifact' }
  let parsed
  try {
    parsed = JSON.parse(entry.toString('utf8'))
  } catch {
    return { ok: false, error: 'decision-invalid: artifact' }
  }
  return readReleaseDecision(parsed)
}

function zipEntry(buffer, wanted) {
  if (buffer.length < 22) return null
  const floor = Math.max(0, buffer.length - 65_557)
  let eocd = -1
  for (let at = buffer.length - 22; at >= floor; at -= 1) {
    if (buffer.readUInt32LE(at) === 0x06054b50) {
      eocd = at
      break
    }
  }
  if (eocd < 0) return null
  const count = buffer.readUInt16LE(eocd + 10)
  let central = buffer.readUInt32LE(eocd + 16)
  for (let index = 0; index < count; index += 1) {
    if (central + 46 > buffer.length || buffer.readUInt32LE(central) !== 0x02014b50) return null
    const method = buffer.readUInt16LE(central + 10)
    const compressed = buffer.readUInt32LE(central + 20)
    const nameLength = buffer.readUInt16LE(central + 28)
    const extraLength = buffer.readUInt16LE(central + 30)
    const commentLength = buffer.readUInt16LE(central + 32)
    const localAt = buffer.readUInt32LE(central + 42)
    const name = buffer.toString('utf8', central + 46, central + 46 + nameLength)
    if (name === wanted || name.endsWith(`/${wanted}`)) {
      if (localAt + 30 > buffer.length || buffer.readUInt32LE(localAt) !== 0x04034b50) return null
      const start = localAt + 30 + buffer.readUInt16LE(localAt + 26) + buffer.readUInt16LE(localAt + 28)
      const data = buffer.subarray(start, start + compressed)
      if (method === 0) return data
      if (method === 8) return inflateRawSync(data)
      return null
    }
    central += 46 + nameLength + extraLength + commentLength
  }
  return null
}

function cardBody({ window, checkedAt, observed, alarm, planReason = '', decisionReason = '' }) {
  const lines = [
    `release-watchdog: the ${window.day} 12:00Z slot shipped no release`,
    '',
    `No release was published for the week starting \`${window.slot}\` inside its window \`${window.slot}\` → \`${iso(Date.parse(window.slot) + WEEK_MS)}\`.`,
    '',
    `- Week of: ${window.day} (UTC)`,
    `- Expected slot: \`${window.slot}\` (Friday 20:00 Asia/Shanghai, ADR 0030)`,
    `- Grace window: ${GRACE_MINUTES} minutes, ending \`${window.graceEnds}\``,
    `- API Date used: ${checkedAt} (this is the clock reading; no host wall-clock subtraction)`,
    `- Releases seen in the window: none`,
    '',
    '`daily-release` runs observed in the window:',
    ...(observed.length === 0
      ? [`- no run observed as of ${checkedAt}: no \`daily-release\` run in this slot is visible to this tick`]
      : observed.map(runLine)),
    '',
    ...(planReason === '' ? [] : [`- Plan reason: ${planReason}`]),
    '',
    `Alarm: ${alarmText(alarm, observed, planReason, checkedAt, decisionReason)}`,
    '',
    'The detector is read-only: this card is its only write. A rerun of the same week/slot opens no second card because the marker below already exists.',
    '',
    'Refs #941',
    '',
    markerFor(window.slot),
    '',
  ]
  return lines.join('\n')
}

/**
 * Decide what the slot watchdog does.
 *
 * Returns `{ action, reason, slot, day, graceEnds, checkedAt, ... }` with
 * `action` one of `invalid-clock`, `too-early`, `shipped`, `already-open`,
 * `defer`, `declined` or `missed`; only `missed` carries `issue: { title, body }`,
 * and it also names its `alarm` (`workflow-failed`, `no-run`, `plan-unavailable`
 * or `release-not-shipped`). `declined` is a successful run whose `release-plan`
 * said `shouldRelease: false` (#1222). `defer` is a slot that still has a run in
 * flight (#1439), or a slot with no observed run inside the no-run settle
 * window (#2101): it names why it is waiting and opens nothing.
 */
export function decideSlotWatchdog(input = {}) {
  const { now = '', graceMinutes = GRACE_MINUTES, releases = [], runs = [], issues = [], plan = null, decision = null } = input
  const window = slotFor(now, graceMinutes)
  const raw = String(now ?? '')
  if (window === null) {
    return { action: 'invalid-clock', reason: `the clock reading ${raw === '' ? '(empty)' : raw} cannot be read`, checkedAt: raw }
  }
  const nowMs = parseTime(raw)
  const graceMs = Date.parse(window.graceEnds)
  const base = { slot: window.slot, day: window.day, graceEnds: window.graceEnds, checkedAt: iso(nowMs) }

  if (nowMs < graceMs) {
    return {
      ...base,
      action: 'too-early',
      reason: `the grace window for ${window.slot} ends at ${window.graceEnds} and the clock reads ${iso(nowMs)}`,
    }
  }

  const fromMs = Date.parse(window.slot)
  const toMs = fromMs + WEEK_MS
  const shipped = (Array.isArray(releases) ? releases : [])
    .map(releaseOf)
    .filter((entry) => entry !== null)
    .find((entry) => entry.published >= fromMs && entry.published < toMs)
  if (shipped !== undefined) {
    return {
      ...base,
      action: 'shipped',
      reason: `${shipped.tag === '' ? 'a release' : shipped.tag} was published at ${shipped.publishedAt}, inside this slot's week`,
      release: { tag: shipped.tag, publishedAt: shipped.publishedAt },
    }
  }

  const marker = markerFor(window.slot)
  const existing = (Array.isArray(issues) ? issues : []).find(
    (entry) => entry !== null && typeof entry === 'object' && String(entry.body ?? '').includes(marker),
  )
  if (existing !== undefined) {
    return {
      ...base,
      action: 'already-open',
      reason: `issue #${Number(existing.number ?? 0)} already records this slot`,
      existingIssueNumber: Number(existing.number ?? 0),
    }
  }

  const observed = runsOf(runs, fromMs, toMs)
  // #1439: a run that has not finished has no conclusion yet, so the night is
  // not decided. Name the run the tick is waiting for and write nothing; this
  // must precede the decline test below, which counts a live run as a silent
  // one and would read "one success plus one in flight" as a decline.
  const inFlight = observed.filter((run) => run.status !== 'completed')
  if (inFlight.length > 0) {
    const waiting = inFlight
      .map((run) => `run ${run.id} is ${run.status === '' ? 'in an unknown state' : `\`${run.status}\``}`)
      .join(', ')
    return {
      ...base,
      action: 'defer',
      reason: `the ${window.day} slot is not decided yet: ${waiting}`,
      observedRuns: observed,
    }
  }
  // #2101: a quiet window early in the day is not a no-run verdict. A run that
  // lands late still answers this slot, so the alarm waits for the settle window
  // and the card records only what the tick actually saw.
  const settleEndsMs = graceMs + NO_RUN_SETTLE_MS
  if (observed.length === 0 && nowMs < settleEndsMs) {
    return {
      ...base,
      action: 'defer',
      reason: `no run observed as of ${base.checkedAt} for the \`daily-release\` workflow; the slot's no-run settle window ends at ${iso(settleEndsMs)}`,
      observedRuns: observed,
    }
  }
  const failed = observed.filter((run) => run.status === 'completed' && run.conclusion !== 'success')
  const readPlan = planOf(plan)

  // A night the planner declined says so: a successful run whose own plan says
  // `shouldRelease: false` is the gate working, not a release going missing.
  if (observed.length > 0 && failed.length === 0 && readPlan !== null && readPlan.shouldRelease === false && isQuietPlanReason(readPlan.reason)) {
    return {
      ...base,
      action: 'declined',
      reason: `the planner declined this slot: ${readPlan.reason === '' ? 'no reason recorded' : readPlan.reason}`,
      planReason: readPlan.reason,
      observedRuns: observed,
    }
  }

  const baseAlarm =
    observed.length === 0
      ? 'no-run'
      : failed.length > 0
        ? 'workflow-failed'
        : readPlan === null
          ? 'plan-unavailable'
          : 'release-not-shipped'
  // #1432: a run that recorded `blocked-missing-ci-ok` says why it went red, and
  // the card names that decision instead of guessing "the gate may never have
  // been asked". A decision that cannot be read is not a cause, so it changes
  // nothing and the alarm stays what the observed runs say.
  const readDecision = decision === null || decision === undefined ? null : readReleaseDecision(decision)
  // The planner refused: the reason is what the card has to carry, because it is
  // the thing that must be cleared before a release can ship (#1534).
  const refusal = readPlan !== null && readPlan.shouldRelease === false ? readPlan.reason : ''
  const alarm = baseAlarm === 'workflow-failed' && readDecision?.ok === true && readDecision.decision === 'blocked-missing-ci-ok'
    ? 'blocked-missing-ci-ok'
    : baseAlarm
  // A failed `Decide` call has its own reason (the drive refuses to act rather
  // than retry). Carry it so the card names why the workflow went red.
  const decisionReason =
    baseAlarm === 'workflow-failed' && readDecision?.ok === true && readDecision.decision === 'failed'
      ? (readDecision.reason === '' ? 'no reason recorded' : readDecision.reason)
      : ''

  return {
    ...base,
    action: 'missed',
    reason: `no release was published for the ${window.day} UTC slot by ${window.graceEnds}`,
    alarm,
    planReason: readPlan === null ? '' : readPlan.reason,
    observedRuns: observed,
    issue: {
      title: `release-watchdog: the ${window.day} 12:00Z slot shipped no release`,
      body: cardBody({ window, checkedAt: base.checkedAt, observed, alarm, planReason: refusal, decisionReason }),
    },
  }
}
