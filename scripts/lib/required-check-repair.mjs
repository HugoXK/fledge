#!/usr/bin/env node
// Which required status check at a pull request head stopped reporting although
// it was green there, and which workflow run restores it (#1416).
//
// GitHub keys the merge box on the *newest* check suite for a context. When a
// later attempt at the same head completes `startup_failure` — an Actions
// incident, a workflow-file parse error — that suite carries no check run at
// all, so the context reads as `expected` and the merge API answers
// `405 Required status check "<ctx>" is expected.` even though an older suite at
// the same head holds a green check run for it (#1705, 19:21:44Z → 19:48:03Z).
//
// The repair is a rerun of the run whose suite superseded the green one. It
// publishes no check itself, so it cannot turn a red context green, and it never
// merges, labels, comments or edits protection. In the `#1705` incident the
// context came back on its own: a fresh `pull_request` run (`47903558543`,
// attempt 1) reported at `19:48:03Z`, and the superseding run was never rerun —
// so the POST path is proven against a fixture, not against GitHub.
//
// Pure on purpose: the caller supplies what it read, so the suite can execute
// every decision without a token, a repository or a clock.

const SUPERSEDING = new Set(['startup_failure', 'cancelled'])

function timeOf(value) {
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function newestRow(rows) {
  let best = null
  for (const row of rows) {
    if (best === null) {
      best = row
      continue
    }
    const rowTime = timeOf(row?.startedAt)
    const bestTime = timeOf(best?.startedAt)
    if (rowTime > bestTime) best = row
    else if (rowTime === bestTime && Number(row?.id ?? 0) > Number(best?.id ?? 0)) best = row
  }
  return best
}

function identityOf(run) {
  if (run === null || run === undefined) return ''
  const path = String(run.path ?? '')
  if (path !== '') return path
  return String(run.name ?? '')
}

function decide(requirement, { checkRuns, suites, runs }) {
  const context = String(requirement?.context ?? '')
  // `appId: 0` is the older protection shape: it names contexts only, so a
  // suite from any app may be the one that superseded them.
  const appId = Number(requirement?.appId ?? 0)
  const rows = checkRuns.filter((entry) => String(entry?.name ?? '') === context)
  if (rows.length === 0) return { context, state: 'absent' }

  const newest = newestRow(rows)
  const status = String(newest?.status ?? '')
  if (status !== 'completed') return { context, state: status === '' ? 'pending' : status }
  if (String(newest?.conclusion ?? '') !== 'success') {
    return { context, state: String(newest?.conclusion ?? '') === '' ? 'no-conclusion' : String(newest.conclusion) }
  }

  // Green at the head: the only question left is whether a later suite from the
  // run's workflow superseded it without reporting.
  const greenSuite = suites.find((entry) => Number(entry?.id ?? 0) === Number(newest?.suiteId ?? 0))
  if (greenSuite === undefined) return { context, state: 'ok' }
  const greenRun = runs.find((entry) => Number(entry?.suiteId ?? 0) === Number(greenSuite.id))
  const identity = identityOf(greenRun)
  if (identity === '') return { context, state: 'ok' }

  const superseded = suites
    .filter((entry) => appId === 0 || Number(entry?.appId ?? 0) === appId)
    .filter((entry) => String(entry?.status ?? '') === 'completed' && SUPERSEDING.has(String(entry?.conclusion ?? '')))
    .filter((entry) => timeOf(entry?.createdAt) > timeOf(greenSuite.createdAt))
    .map((entry) => ({ suite: entry, run: runs.find((run) => Number(run?.suiteId ?? 0) === Number(entry?.id ?? 0)) }))
    // Only a suite whose owning workflow run is readable and is the same
    // workflow as the green run counts: a `startup_failure` suite carries no
    // check to attribute, so app identity alone would blame the wrong workflow.
    .filter((entry) => entry.run !== undefined && identityOf(entry.run) === identity)
    .sort((a, b) => timeOf(b.suite?.createdAt) - timeOf(a.suite?.createdAt))

  if (superseded.length === 0) return { context, state: 'ok' }
  const [{ suite, run }] = superseded

  // A rerun already queued or running for this workflow at the head is the
  // repair in progress: rerunning again answers 409 and would loop on every tick.
  const active = runs.some(
    (entry) =>
      identityOf(entry) === identity &&
      String(entry?.status ?? '') !== 'completed' &&
      timeOf(entry?.createdAt) >= timeOf(greenSuite.createdAt),
  )
  if (active) return { context, state: 'repair-in-flight' }

  return { context, state: 'superseded', suiteId: Number(suite?.id ?? 0), runId: Number(run?.id ?? 0) }
}

export function planRequiredCheckRepair({ required = [], checkRuns = [], suites = [], runs = [] } = {}) {
  const requirements = Array.isArray(required) ? required : []
  const checkList = Array.isArray(checkRuns) ? checkRuns : []
  const suiteList = Array.isArray(suites) ? suites : []
  const runList = Array.isArray(runs) ? runs : []

  const decisions = requirements.map((requirement) => decide(requirement, { checkRuns: checkList, suites: suiteList, runs: runList }))
  const repairs = decisions
    .filter((entry) => entry.state === 'superseded' && Number(entry.runId ?? 0) > 0)
    .map((entry) => ({ context: entry.context, runId: entry.runId, suiteId: entry.suiteId }))
  // `repair-in-flight` is not blocked — the rerun that restores the context is
  // already queued at this head — but it is not `CLEAN` either: the context the
  // merge box reads is still the superseding suite until that rerun reports, so
  // the caller reports it separately and must not merge on it.
  const blocked = decisions
    .filter((entry) => entry.state !== 'ok' && entry.state !== 'repair-in-flight')
    .filter((entry) => !(entry.state === 'superseded' && Number(entry.runId ?? 0) > 0))
    .map((entry) => ({ context: entry.context, state: entry.state }))
  const waiting = decisions
    .filter((entry) => entry.state === 'repair-in-flight')
    .map((entry) => ({ context: entry.context, state: entry.state }))

  return { decisions, repairs, blocked, waiting }
}
