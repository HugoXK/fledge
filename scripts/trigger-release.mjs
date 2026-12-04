#!/usr/bin/env node
// Dispatch the weekly release workflow from a reliable scheduler.
//
// GitHub's `schedule` event is best-effort and can arrive hours late. This
// script is the external trigger: a host cron or a Cloudflare Worker calls it
// at Friday 12:00Z (Friday 20:00 Asia/Shanghai), and GitHub's own schedule
// remains the fallback. It only calls the workflow_dispatch endpoint; the
// workflow's `release-trigger` predicate still decides whether the slot needs
// filling, so a late schedule after this run is a no-op.
//
// The token is read from GITHUB_TOKEN, never from argv, and is never printed.
// GITHUB_REPOSITORY must be owner/name.
//
// #1035: the promise is checked, not assumed. A dispatch reads back the run it
// created, and `--check-slot` fails when no workflow_dispatch run exists by
// 12:05Z on Friday, so a scheduled fallback is named as a fallback rather than
// counted as the slot. A GitHub read that fails is reported as unreadable,
// never as a missed slot: "we could not look" is a different fact from "nobody
// came".

import { slotFor } from './lib/release-slot-watchdog.mjs'

const WORKFLOW = 'daily-release.yml'
const SLOT_WEEKDAY_UTC = 5
const SLOT_HOUR_UTC = 12
const DEADLINE_MINUTES = 5
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
/** One page of the runs API is 50 here, and a full page is refused rather than
 * read as the whole window: a silently truncated read would answer a slot from
 * half its runs. */
const PER_PAGE = 50
const MINUTE_MS = 60_000

function fail(message) {
  process.stderr.write(`trigger-release: ${message}\n`)
  process.exit(1)
}

const headers = (token) => ({
  accept: 'application/vnd.github+json',
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  'user-agent': 'fledge-trigger',
})

export async function dispatchRelease({ repo, token, fetchImpl = globalThis.fetch, ref = 'main', workflow = WORKFLOW, clock = () => new Date().toISOString() }) {
  if (!/^[^/\s]+\/[^/\s]+$/.test(String(repo ?? ''))) throw new Error('GITHUB_REPOSITORY must be owner/name')
  if (typeof token !== 'string' || token === '') throw new Error('GITHUB_TOKEN is required')
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation')
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ ref, inputs: { dry_run: 'false' } }),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`workflow dispatch answered ${String(response.status)}${text === '' ? '' : `: ${text.slice(0, 200)}`}`)
  }
  return { ok: true, at: clock(), repo, workflow, ref }
}

/** The most recent runs of the release workflow, newest first. A failed read
 * throws: the caller must be able to tell "unreadable" from "nobody came". */
function runOf(entry) {
  return typeof entry?.id === 'number' && typeof entry?.created_at === 'string'
    ? [{ id: entry.id, event: typeof entry.event === 'string' ? entry.event : '', createdAt: entry.created_at, conclusion: typeof entry.conclusion === 'string' ? entry.conclusion : null }]
    : []
}

/** The most recent runs of the release workflow inside `[sinceIso, untilIso)`,
 * plus whether that page can be the whole window. `complete: false` means the
 * window returned a full page, so the caller must refuse to answer rather than
 * read a truncated list as all of it (#1325 AC2). A failed read throws: the
 * caller must be able to tell "unreadable" from "nobody came". */
export async function readReleaseWindow({ repo, token, fetchImpl = globalThis.fetch, workflow = WORKFLOW, sinceIso, untilIso }) {
  if (typeof token !== 'string' || token === '') throw new Error('GITHUB_TOKEN is required')
  const query = `per_page=${String(PER_PAGE)}${sinceIso === undefined ? '' : `&created=${encodeURIComponent(`>=${sinceIso}`)}`}`
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?${query}`, {
    method: 'GET',
    headers: headers(token),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`run list answered ${String(response.status)}${text === '' ? '' : `: ${text.slice(0, 200)}`}`)
  }
  const body = JSON.parse(await response.text())
  const entries = Array.isArray(body?.workflow_runs) ? body.workflow_runs : []
  const from = sinceIso === undefined ? Number.NEGATIVE_INFINITY : Date.parse(String(sinceIso))
  const until = untilIso === undefined ? Number.POSITIVE_INFINITY : Date.parse(String(untilIso))
  const runs = entries.flatMap(runOf).filter((entry) => {
    const at = Date.parse(entry.createdAt)
    return at >= from && at < until
  })
  return { runs, complete: entries.length < PER_PAGE }
}

/** The most recent runs of the release workflow, newest first. */
export async function readReleaseRuns({ repo, token, fetchImpl = globalThis.fetch, workflow = WORKFLOW, sinceIso }) {
  const { runs } = await readReleaseWindow({ repo, token, fetchImpl, workflow, sinceIso })
  return runs
}

/** Whether a dispatch at `now` is allowed: this week's Friday 12:00Z boundary
 * must have passed. #881: the scheduler host's clock runs ~28 minutes ahead
 * (#758), so a `0 12 * * 5` cron reaches the API before the boundary; a
 * dispatch then creates a release commit for the previous week's slot and that
 * slot ships twice. GitHub's `schedule` stays the fallback for the slot the
 * host misses. A dispatch on any other weekday is a deliberate manual cut and
 * is allowed. */
export function dispatchWindow(now) {
  const at = Date.parse(String(now))
  if (!Number.isFinite(at)) {
    return { dispatch: false, boundary: '', reason: `before-boundary: ${String(now)} cannot be placed against the Friday 12:00Z boundary` }
  }
  const date = new Date(at)
  // This week's Friday, even when it is still ahead: `slotWindow` moves a
  // pre-boundary reading back a week, which is right for judging a slot but
  // wrong for refusing an early dispatch.
  const back = (date.getUTCDay() - SLOT_WEEKDAY_UTC + 7) % 7
  const friday = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - back, SLOT_HOUR_UTC, 0, 0, 0)
  if (date.getUTCDay() === SLOT_WEEKDAY_UTC && at < friday) {
    return { dispatch: false, boundary: iso(friday), reason: `before-boundary: ${String(now)} is before this week's ${iso(friday)} boundary` }
  }
  const boundary = at < friday ? friday - WEEK_MS : friday
  return { dispatch: true, boundary: iso(boundary), reason: '' }
}

/** Dispatch, then read back the run it created. The dispatch is the result; the
 * read-back is proof, so a read failure returns `run: null` instead of turning a
 * real dispatch into an error. A dispatch before the boundary makes no request at
 * all: `ok: false` with the reason names it. */
export async function dispatchWithProof({ repo, token, fetchImpl = globalThis.fetch, ref = 'main', workflow = WORKFLOW, clock = () => new Date().toISOString() }) {
  const at = clock()
  const window = dispatchWindow(at)
  if (!window.dispatch) {
    return { ok: false, reason: window.reason, at, boundary: window.boundary, repo, workflow, ref, run: null }
  }
  const dispatched = await dispatchRelease({ repo, token, fetchImpl, ref, workflow, clock: () => at })
  let run = null
  try {
    const since = new Date(Date.parse(dispatched.at) - 120_000).toISOString()
    const runs = await readReleaseRuns({ repo, token, fetchImpl, workflow, sinceIso: since })
    const created = runs.find((entry) => entry.event === 'workflow_dispatch' && Date.parse(entry.createdAt) >= Date.parse(dispatched.at) - 120_000)
    run = created === undefined ? null : { id: created.id, event: created.event, createdAt: created.createdAt, conclusion: created.conclusion }
  } catch {
    run = null
  }
  return { ...dispatched, run }
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** The Friday 12:00Z boundary of the UTC week that contains `now`, and its
 * 12:05Z deadline. A reading after Friday 12:00 belongs to that Friday; a
 * reading before it belongs to the week that just ended. */
export function slotWindow(now) {
  const at = new Date(now)
  const back = (at.getUTCDay() - SLOT_WEEKDAY_UTC + 7) % 7
  let boundary = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - back, SLOT_HOUR_UTC, 0, 0, 0)
  if (boundary > at.getTime()) boundary -= WEEK_MS
  return { boundary: iso(boundary), deadline: iso(boundary + DEADLINE_MINUTES * 60_000) }
}

/** One slot's boundary, deadline and read window. The read window runs from five
 * minutes before this slot's boundary to five minutes before the next slot's, so
 * adjacent windows abut: every run belongs to exactly one slot, and a dispatch a
 * few seconds early is named once, by the slot it precedes (#1325 AC2). */
export function slotBounds(slot) {
  const slotMs = Date.parse(String(slot))
  const lead = DEADLINE_MINUTES * MINUTE_MS
  return {
    slotMs,
    boundary: iso(slotMs),
    deadline: iso(slotMs + lead),
    readFrom: iso(slotMs - lead),
    readUntil: iso(slotMs + WEEK_MS - lead),
  }
}

/** A slot the caller named, or null when the name is not a slot boundary. The
 * rule stays `slotFor`'s: a name is checked against it, never re-derived here. */
function namedSlot(value) {
  const at = Date.parse(String(value ?? ''))
  if (!Number.isFinite(at)) return null
  const placed = slotFor(iso(at))
  return placed !== null && Date.parse(placed.slot) === at ? placed : null
}

/** The exit contract (#1325 AC8): 0 = the slot passed, 1 = it failed, 2 = no
 * judgement — an unreadable read, a truncated window, an unplaceable name, or a
 * named slot that has not opened yet. The stdout state string tells them apart. */
export const SLOT_EXIT_CODES = {
  'slot-dispatched': 0,
  'slot-pending': 0,
  'slot-future': 2,
  'slot-late': 1,
  'slot-missed': 1,
}

/**
 * What one slot looks like, from the runs and the clock (#1325). The rows are
 * read in this order and the first match decides:
 * - `slot-dispatched` — a workflow_dispatch run landed inside [S − 5min, S + 5min];
 * - `slot-future` — no dispatch, and the slot has not opened: no judgement, and
 *   not a pass either, so an unborn slot can never read as a miss;
 * - `slot-pending` — no dispatch, the slot has opened, its deadline has not passed;
 * - `slot-late` — no dispatch, the deadline has passed, and a run filled the read
 *   window later: the fallback, named by its **earliest** run rather than counted
 *   as the promise kept;
 * - `slot-missed` — no dispatch and no run anywhere in the window: nobody came.
 *
 * The window comes from the slot — `slotFor(now).slot` when the caller names
 * none — so a host clock offset (#758) may only change whether the slot is still
 * `slot-future`, never whether a real dispatch landed. `deadlineMinutes` is the
 * five-minute promise, not a tolerance: it moves the deadline and row 3, and
 * leaves the read window alone.
 */
export function releaseSlotVerdict({ runs, now, slot, deadlineMinutes = DEADLINE_MINUTES }) {
  const nowMs = Date.parse(String(now))
  const placed = slot === undefined || slot === null ? slotFor(String(now)) : namedSlot(slot)
  if (placed === null || !Number.isFinite(nowMs)) {
    throw new Error(`cannot place ${slot === undefined || slot === null ? String(now) : String(slot)} against a Friday 12:00Z slot`)
  }
  const bounds = slotBounds(placed.slot)
  const deadlineMs = bounds.slotMs + deadlineMinutes * MINUTE_MS
  const lead = DEADLINE_MINUTES * MINUTE_MS
  const list = Array.isArray(runs) ? runs : []
  const created = (entry) => Date.parse(String(entry?.createdAt))
  // The read window is half-open at both ends; the dispatch predicate is closed
  // at the deadline, which is the five-minute promise read literally.
  const inReadWindow = (entry) => {
    const at = created(entry)
    return Number.isFinite(at) && at >= bounds.slotMs - lead && at < bounds.slotMs + WEEK_MS - lead
  }
  const inDispatchWindow = (entry) => {
    const at = created(entry)
    return Number.isFinite(at) && at >= bounds.slotMs - lead && at <= deadlineMs
  }
  const dispatch = list.find((entry) => entry.event === 'workflow_dispatch' && inDispatchWindow(entry))
  if (dispatch !== undefined) {
    return { state: 'slot-dispatched', event: 'workflow_dispatch', boundary: bounds.boundary, deadline: iso(deadlineMs), run: dispatch }
  }
  if (nowMs < bounds.slotMs) {
    return { state: 'slot-future', event: null, boundary: bounds.boundary, deadline: iso(deadlineMs), run: null }
  }
  if (nowMs < deadlineMs) {
    return { state: 'slot-pending', event: null, boundary: bounds.boundary, deadline: iso(deadlineMs), run: null }
  }
  const filled = list
    .filter(inReadWindow)
    .reduce((earliest, entry) => (earliest === null || created(entry) < created(earliest) ? entry : earliest), null)
  if (filled !== null) {
    return { state: 'slot-late', event: filled.event, boundary: bounds.boundary, deadline: iso(deadlineMs), run: filled }
  }
  return { state: 'slot-missed', event: null, boundary: bounds.boundary, deadline: iso(deadlineMs), run: null }
}

/**
 * The recovery a failing slot verdict can actually act on (#1374).
 *
 * The check reads one five-minute window, so a re-run of it can never fill a
 * slot that has already passed: telling an operator to "re-dispatch the slot
 * check" is an instruction that cannot succeed, which is what two retries at
 * 16:07Z on 2026-11-30 were. The verdict stays strict — the 2026-11-30 ruling
 * keeps `slot-late` a failure — and the recovery names the one path that closes
 * the red.
 *
 * Returns null for the two states that are not failures.
 */
export function slotRecovery(verdict) {
  const state = String(verdict?.state ?? '')
  if (state !== 'slot-late' && state !== 'slot-missed') return null
  const closed = `a re-run of this check reads the same [${String(verdict?.boundary ?? '')}, ${String(verdict?.deadline ?? '')}] window and cannot pass; the slot is closed`
  if (state === 'slot-late') {
    return `release-slot-recovery: ${closed}. The release shipped late, so this red belongs to this week's slot only: the next 12:10Z Friday schedule judges the next slot and clears \`main\`.`
  }
  return `release-slot-recovery: ${closed}. Recover the release with a catch-up dispatch for this week — the 13:00Z Friday schedule is the workflow's catch-up cron, or dispatch it by hand with \`workflow_dispatch\`; the red clears at the next 12:10Z Friday schedule, which judges the next slot.`
}

/** The `--check-slot` read for one slot: the slot the caller named, or the one
 * that governs `now`. `payload` is the stdout line; `message` is set instead
 * when the slot could not be judged at all, because a verdict and "we could not
 * look" are different facts and both keep exit 2 apart from a red slot. */
export async function checkSlot({ repo, token, fetchImpl = globalThis.fetch, now = new Date().toISOString(), slot }) {
  const placed = slot === undefined || slot === null ? slotFor(String(now)) : namedSlot(slot)
  if (placed === null) {
    return { exitCode: 2, payload: null, verdict: null, recovery: null, message: `${slot === undefined || slot === null ? String(now) : String(slot)} is not a Friday 12:00Z slot boundary` }
  }
  const bounds = slotBounds(placed.slot)
  let read
  try {
    read = await readReleaseWindow({ repo, token, fetchImpl, sinceIso: bounds.readFrom, untilIso: bounds.readUntil })
  } catch (error) {
    return { exitCode: 2, payload: null, verdict: null, recovery: null, message: error instanceof Error ? error.message : String(error) }
  }
  if (!read.complete) {
    return {
      exitCode: 2,
      payload: null,
      verdict: null,
      recovery: null,
      message: `the [${bounds.readFrom}, ${bounds.readUntil}) window returned a full page of ${String(PER_PAGE)} runs, so the read may be truncated`,
    }
  }
  const verdict = releaseSlotVerdict({ runs: read.runs, now, slot: placed.slot })
  return {
    exitCode: SLOT_EXIT_CODES[verdict.state],
    payload: { state: verdict.state, boundary: verdict.boundary, deadline: verdict.deadline, event: verdict.event, run: verdict.run === null ? null : verdict.run.id },
    verdict,
    recovery: slotRecovery(verdict),
    message: null,
  }
}

/** The `--slot <ISO>` value, or undefined when the flag is absent. A flag with
 * no value is named rather than defaulting to `now`'s slot. */
function namedSlotArgument() {
  const index = process.argv.indexOf('--slot')
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

async function main() {
  const repo = String(process.env.GITHUB_REPOSITORY ?? '')
  const token = String(process.env.GITHUB_TOKEN ?? '')
  if (repo === '') fail('GITHUB_REPOSITORY is not set')
  if (token === '') fail('GITHUB_TOKEN is not set')
  if (process.argv.includes('--check-slot')) {
    const slot = namedSlotArgument()
    if (slot === null) {
      process.stdout.write('release-slot: unreadable --slot needs an ISO instant\n')
      process.exit(2)
    }
    const now = new Date().toISOString()
    const result = await checkSlot({ repo, token, now, slot })
    if (result.message !== null) process.stdout.write(`release-slot: unreadable ${result.message}\n`)
    else process.stdout.write(`release-slot: ${JSON.stringify(result.payload)}\n`)
    if (result.recovery !== null) process.stdout.write(`${result.recovery}\n`)
    process.exit(result.exitCode)
  }
  try {
    const result = await dispatchWithProof({ repo, token })
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
