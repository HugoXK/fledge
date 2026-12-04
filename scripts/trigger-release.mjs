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

const WORKFLOW = 'daily-release.yml'
const SLOT_WEEKDAY_UTC = 5
const SLOT_HOUR_UTC = 12
const DEADLINE_MINUTES = 5
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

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
export async function readReleaseRuns({ repo, token, fetchImpl = globalThis.fetch, workflow = WORKFLOW, sinceIso }) {
  if (typeof token !== 'string' || token === '') throw new Error('GITHUB_TOKEN is required')
  const query = `per_page=50${sinceIso === undefined ? '' : `&created=${encodeURIComponent(`>=${sinceIso}`)}`}`
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?${query}`, {
    method: 'GET',
    headers: headers(token),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`run list answered ${String(response.status)}${text === '' ? '' : `: ${text.slice(0, 200)}`}`)
  }
  const body = JSON.parse(await response.text())
  const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : []
  return runs.flatMap((entry) => (typeof entry?.id === 'number' && typeof entry?.created_at === 'string'
    ? [{ id: entry.id, event: typeof entry.event === 'string' ? entry.event : '', createdAt: entry.created_at, conclusion: typeof entry.conclusion === 'string' ? entry.conclusion : null }]
    : []))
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

/**
 * What the slot looks like, from the runs and the clock:
 * - `slot-dispatched` — a workflow_dispatch run landed inside [12:00Z, 12:05Z];
 * - `slot-pending` — the deadline has not passed yet, so nothing has failed;
 * - `slot-late` — no dispatch, but a run filled the slot later: the fallback,
 *   named as such rather than counted as the promise kept;
 * - `slot-missed` — no dispatch and no run at all: nobody came.
 */
export function releaseSlotVerdict({ runs, now, deadlineMinutes = DEADLINE_MINUTES }) {
  const nowMs = Date.parse(String(now))
  const { boundary } = slotWindow(now)
  const boundaryMs = Date.parse(boundary)
  const deadlineMs = boundaryMs + deadlineMinutes * 60_000
  const list = Array.isArray(runs) ? runs : []
  const created = (run) => Date.parse(String(run?.createdAt))
  const dispatch = list.find((run) => run.event === 'workflow_dispatch' && Number.isFinite(created(run)) && created(run) >= boundaryMs && created(run) <= deadlineMs)
  if (dispatch !== undefined) {
    return { state: 'slot-dispatched', event: 'workflow_dispatch', boundary: iso(boundaryMs), deadline: iso(deadlineMs), run: dispatch }
  }
  if (nowMs < deadlineMs) {
    return { state: 'slot-pending', event: null, boundary: iso(boundaryMs), deadline: iso(deadlineMs), run: null }
  }
  const fallback = list.find((run) => Number.isFinite(created(run)) && created(run) >= boundaryMs)
  if (fallback !== undefined) {
    return { state: 'slot-late', event: fallback.event, boundary: iso(boundaryMs), deadline: iso(deadlineMs), run: fallback }
  }
  return { state: 'slot-missed', event: null, boundary: iso(boundaryMs), deadline: iso(deadlineMs), run: null }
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

async function main() {
  const repo = String(process.env.GITHUB_REPOSITORY ?? '')
  const token = String(process.env.GITHUB_TOKEN ?? '')
  if (repo === '') fail('GITHUB_REPOSITORY is not set')
  if (token === '') fail('GITHUB_TOKEN is not set')
  if (process.argv.includes('--check-slot')) {
    const now = new Date().toISOString()
    // The slot is weekly, so a reading on any day of the week must still see the
    // Friday dispatch that opened it. 24 hours was enough for a daily slot and
    // would make a midweek check call a kept promise a miss.
    const sinceIso = new Date(Date.parse(now) - 8 * 24 * 60 * 60 * 1000).toISOString()
    let runs
    try {
      runs = await readReleaseRuns({ repo, token, sinceIso })
    } catch (error) {
      process.stdout.write(`release-slot: unreadable ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(2)
    }
    const verdict = releaseSlotVerdict({ runs, now })
    const line = { state: verdict.state, boundary: verdict.boundary, deadline: verdict.deadline, event: verdict.event, run: verdict.run === null ? null : verdict.run.id }
    process.stdout.write(`release-slot: ${JSON.stringify(line)}\n`)
    const recovery = slotRecovery(verdict)
    if (recovery !== null) process.stdout.write(`${recovery}\n`)
    process.exit(verdict.state === 'slot-dispatched' || verdict.state === 'slot-pending' ? 0 : 1)
  }
  try {
    const result = await dispatchWithProof({ repo, token })
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
