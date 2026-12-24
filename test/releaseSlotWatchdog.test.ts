import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { crc32, deflateRawSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { startFakeServer, readBody } from './helpers.js'
import {
  GRACE_MINUTES,
  SLOT_MARKER_PREFIX,
  decideSlotWatchdog,
  markerFor,
  slotFor,
} from '../scripts/lib/release-slot-watchdog.mjs'
import type { SlotIssue, SlotRelease, SlotRun, SlotWatchdogAction } from '../scripts/lib/release-slot-watchdog.mjs'

const execFileAsync = promisify(execFile)
const driverScript = fileURLToPath(new URL('../scripts/release-slot-watchdog.mjs', import.meta.url))

// The slot's week window at the boundary the workflow uses: Friday 12:00Z,
// Friday 20:00 Asia/Shanghai (ADR 0030).
const NOW = '2026-11-20T20:10:00.000Z'
const SLOT = '2026-11-20T12:00:00.000Z'
const GRACE_ENDS = '2026-11-20T13:00:00.000Z'
// #2101: the no-run alarm waits one day after grace so a late run is read before
// the slot is called "no run". These dates stay inside the same Friday slot.
const SETTLED_NOW = '2026-11-21T13:00:00.000Z'

function release(publishedAt: string, tag = 'v0.4.2'): SlotRelease {
  return { tag_name: tag, published_at: publishedAt, html_url: `https://github.com/o/r/releases/tag/${tag}` }
}

function run(id: number, event: string, createdAt: string): SlotRun {
  return { id, event, created_at: createdAt, status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40) }
}

function issue(body: string, number = 900): SlotIssue {
  return { number, state: 'open', body }
}

// ---------------------------------------------------------------- the clock

test('the slot is the Friday 12:00Z boundary of the current UTC week', () => {
  assert.deepEqual(slotFor(NOW), { slot: SLOT, day: '2026-11-20', graceEnds: GRACE_ENDS })
})

test('a time before the boundary still belongs to the previous slot', () => {
  assert.deepEqual(slotFor('2026-11-20T11:30:00.000Z'), {
    slot: '2026-11-13T12:00:00.000Z',
    day: '2026-11-13',
    graceEnds: '2026-11-13T13:00:00.000Z',
  })
})

test('an unreadable clock refuses instead of guessing', () => {
  assert.equal(slotFor('not-a-date'), null)
  const decision = decideSlotWatchdog({ now: 'not-a-date' })
  assert.equal(decision.action, 'invalid-clock')
})

// ------------------------------------------------------------ the decision

test('a week that shipped a release opens no card', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [release('2026-11-20T12:41:00Z')],
    runs: [run(437, 'schedule', '2026-11-20T12:00:11Z')],
    issues: [],
  })
  assert.equal(decision.action, 'shipped')
  assert.equal(decision.release?.tag, 'v0.4.2')
  assert.equal(decision.issue, undefined)
})

test('a release published before the slot does not cover the week', () => {
  // 11:17Z is the manual dispatch that produced v0.4.0 on 2026-11-20 in the
  // card's evidence; it belongs to the previous slot's day.
  const decision = decideSlotWatchdog({
    now: SETTLED_NOW,
    releases: [release('2026-11-20T11:17:44Z', 'v0.4.0')],
    runs: [run(43785416662, 'workflow_dispatch', '2026-11-20T11:17:44Z')],
    issues: [],
  })
  assert.equal(decision.action, 'missed')
})

test('a missed week opens exactly one card naming the week, the slot, the grace window, the runs and this card', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [
      run(43785416662, 'workflow_dispatch', '2026-11-20T11:17:44Z'),
      run(43847068818, 'schedule', '2026-11-20T19:14:39Z'),
    ],
    issues: [],
  })
  assert.equal(decision.action, 'missed')
  const body = decision.issue?.body ?? ''
  assert.match(decision.issue?.title ?? '', /2026-11-20/)
  assert.match(body, /2026-11-20T12:00:00\.000Z/)
  assert.match(body, /grace window: 60 minutes/i)
  assert.match(body, /2026-11-20T13:00:00\.000Z/)
  assert.match(body, /43847068818/)
  assert.match(body, /`schedule`/)
  assert.match(body, /Refs #941/)
  assert.match(body, new RegExp(`<!-- ${SLOT_MARKER_PREFIX}:slot=2026-11-20T12:00:00\\.000Z -->`))
})

test('the card records the API Date it used instead of a host clock reading', () => {
  const decision = decideSlotWatchdog({ now: SETTLED_NOW, releases: [], runs: [], issues: [] })
  assert.equal(decision.action, 'missed')
  assert.match(decision.issue?.body ?? '', /API Date used: 2026-11-21T13:00:00\.000Z/)
  assert.notEqual(decision.checkedAt, undefined)
  assert.equal(decision.checkedAt, SETTLED_NOW)
})

test('a rerun of the same week opens no second card', () => {
  const first = decideSlotWatchdog({ now: SETTLED_NOW, releases: [], runs: [], issues: [] })
  const marker = markerFor(SLOT)
  const again = decideSlotWatchdog({
    now: '2026-11-21T14:00:00.000Z',
    releases: [],
    runs: [],
    issues: [issue(`${first.issue?.body ?? ''}`)],
  })
  assert.equal(again.action, 'already-open')
  assert.equal(again.existingIssueNumber, 900)
  assert.equal(again.issue, undefined)
  assert.match(marker, /2026-11-20T12:00:00\.000Z/)
})

test('a no-run tick before the settle window defers instead of freezing a no-run card', () => {
  const decision = decideSlotWatchdog({ now: NOW, releases: [], runs: [], issues: [] })
  assert.equal(decision.action, 'defer')
  assert.equal(decision.issue, undefined)
  assert.equal(decision.alarm, undefined)
  assert.match(decision.reason, /no run observed as of 2026-11-20T20:10:00\.000Z/)
  assert.match(decision.reason, /2026-11-21T13:00:00\.000Z/)
})

test('a no-run tick followed by late failing runs names the runs and the failed Decide step, and still opens one card', () => {
  // #2101: the 12-18 slot ticked before its late runs arrived. The first tick
  // must stay open; the later tick must name the runs and why `Decide` failed.
  const first = decideSlotWatchdog({ now: '2026-12-18T14:37:00.000Z', releases: [], runs: [], issues: [] })
  assert.equal(first.action, 'defer')
  assert.equal(first.issue, undefined)

  const lateRuns: SlotRun[] = [
    { ...run(50344033467, 'schedule', '2026-12-18T16:58:35Z'), conclusion: 'failure', head_sha: 'ffae70cd11cc' },
    { ...run(50355403545, 'schedule', '2026-12-18T17:59:24Z'), conclusion: 'failure', head_sha: 'ffae70cd11cc' },
  ]
  const failedDecide = {
    decision: 'failed',
    shouldRelease: true,
    ciOkReads: [],
    reason: 'report-blocked: release PR #1837 is not the mechanical release: release PR #1837 has no file list to judge',
  }
  const late = decideSlotWatchdog({
    now: '2026-12-18T18:10:00.000Z',
    releases: [],
    runs: lateRuns,
    issues: [],
    decision: failedDecide,
  })
  assert.equal(late.action, 'missed')
  assert.equal(late.alarm, 'workflow-failed')
  const body = late.issue?.body ?? ''
  assert.match(body, /50344033467/)
  assert.match(body, /50355403545/)
  assert.match(body, /`Decide` step recorded `failed`: report-blocked: release PR #1837/)
  assert.match(body, /#1837/)
  assert.doesNotMatch(body, /did not run for this slot/)

  const again = decideSlotWatchdog({
    now: '2026-12-18T19:10:00.000Z',
    releases: [],
    runs: lateRuns,
    issues: [issue(body, 1200)],
    decision: failedDecide,
  })
  assert.equal(again.action, 'already-open')
  assert.equal([first.issue, late.issue, again.issue].filter(Boolean).length, 1, 'one card for the slot')
})

test('#1325 AC7 — the early-read shape is a fixture, not a story', () => {
  // `#1515`: the detector read on a Saturday, nothing inside the week's
  // `Friday 12:00Z`–`12:05Z` promise, and `release-slot` had delivered early.
  const decision = decideSlotWatchdog({ now: '2026-12-05T15:32:28.000Z', releases: [], runs: [], issues: [] })
  assert.equal(decision.action, 'missed')
  assert.equal(decision.alarm, 'no-run')
  assert.match(decision.issue?.body ?? '', /slot=2026-12-04T12:00:00\.000Z/)
  const again = decideSlotWatchdog({
    now: '2026-12-05T16:32:28.000Z',
    releases: [],
    runs: [],
    issues: [issue(decision.issue?.body ?? '')],
  })
  assert.equal(again.action, 'already-open', 'one card per slot, so the instance cannot open a second')
})

test('a closed card for the same slot still counts as the one record', () => {
  const marker = markerFor(SLOT)
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [],
    issues: [{ number: 901, state: 'closed', body: `old card\n\n${marker}\n` }],
  })
  assert.equal(decision.action, 'already-open')
  assert.equal(decision.existingIssueNumber, 901)
})

test('before the grace window ends the watchdog is silent, even with no release', () => {
  const decision = decideSlotWatchdog({ now: '2026-11-20T12:15:00.000Z', releases: [], runs: [], issues: [] })
  assert.equal(decision.action, 'too-early')
  assert.equal(decision.issue, undefined)
})

test('the grace window is the module constant and is named in the card', () => {
  assert.equal(GRACE_MINUTES, 60)
  const decision = decideSlotWatchdog({ now: NOW, releases: [], runs: [], issues: [] })
  assert.equal(decision.graceEnds, GRACE_ENDS)
})

// ------------------------------------------------- the driver, end to end

interface Recorded {
  posts: { title: string; body: string }[]
}

async function serve(
  recorded: Recorded,
  options: { releases?: SlotRelease[]; issues?: SlotIssue[]; runs?: SlotRun[]; date?: string; planZip?: Buffer },
) {
  const served = {
    releases: options.releases ?? [],
    issues: options.issues ?? [],
    runs: options.runs ?? [],
    date: options.date ?? 'Fri, 20 Nov 2026 20:10:00 GMT',
    planZip: options.planZip ?? null,
  }
  return startFakeServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = String(request.url ?? '')
    const headers = { date: served.date }
    if (request.method === 'POST' && url === '/repos/owner/repo/issues') {
      const payload = JSON.parse((await readBody(request)).toString('utf8')) as { title: string; body: string }
      recorded.posts.push(payload)
      response.writeHead(201, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify({ number: 1200, ...payload }))
      return
    }
    if (url === '/repos/owner/repo/actions/artifacts/7/zip') {
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(served.planZip?.length ?? 0), ...headers })
      response.end(served.planZip ?? Buffer.alloc(0))
      return
    }
    if (/^\/repos\/owner\/repo\/actions\/runs\/\d+\/artifacts\?per_page=100$/.test(url)) {
      const artifacts =
        served.planZip === null
          ? []
          : [{ id: 7, name: 'release-plan', expired: false, size_in_bytes: served.planZip.length, archive_download_url: `${url.split('/actions/')[0]}/actions/artifacts/7/zip` }]
      response.writeHead(200, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify({ total_count: artifacts.length, artifacts }))
      return
    }
    let body: unknown = null
    if (url === '/repos/owner/repo/releases?per_page=100') body = served.releases
    else if (url === '/repos/owner/repo/actions/workflows/daily-release.yml/runs?per_page=100') body = { workflow_runs: served.runs }
    else if (url.startsWith('/repos/owner/repo/issues?')) body = served.issues
    else {
      response.writeHead(404, { 'content-type': 'application/json', ...headers })
      response.end('{}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))), ...headers })
    response.end(JSON.stringify(body))
  })
}

async function drive(url: string, extra: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [driverScript, ...extra], {
      env: {
        ...process.env,
        // A short fixture value on purpose: `npm run secret:scan` flags any
        // TOKEN assignment whose value is 16 characters or longer, and this
        // line is a test double, not a credential.
        GITHUB_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: url,
      },
      timeout: 20_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: Number(failed.code ?? 1), stdout: String(failed.stdout ?? ''), stderr: String(failed.stderr ?? '') }
  }
}

test('the driver opens exactly one card when the day shipped nothing, and none on a rerun', async () => {
  const recorded: Recorded = { posts: [] }
  const first = await serve(recorded, { runs: [run(43847068818, 'schedule', '2026-11-20T19:14:39Z')] })
  try {
    const once = await drive(first.url)
    assert.equal(once.code, 0, once.stderr)
    assert.equal(recorded.posts.length, 1)
    assert.match(recorded.posts[0]?.body ?? '', /Refs #941/)

    // The same API now lists the card the first pass opened.
    const second = await serve(recorded, {
      issues: [{ number: 1200, state: 'open', body: recorded.posts[0]?.body ?? '' }],
    })
    try {
      const twice = await drive(second.url)
      assert.equal(twice.code, 0, twice.stderr)
      assert.equal(recorded.posts.length, 1)
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
  }
})

test('the driver posts nothing on a day that shipped, and nothing on a dry run', async () => {
  const recorded: Recorded = { posts: [] }
  const shipped = await serve(recorded, { releases: [release('2026-11-20T12:41:00Z')] })
  try {
    const result = await drive(shipped.url)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 0)
  } finally {
    await shipped.close()
  }

  const empty = await serve(recorded, {
    runs: [{ ...run(45006001541, 'schedule', '2026-11-20T12:00:30Z'), conclusion: 'failure' }],
  })
  try {
    const result = await drive(empty.url, ['--dry-run'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 0)
    assert.match(result.stdout, /missed/)
  } finally {
    await empty.close()
  }
})

test('the driver posts nothing while the no-run settle window is open (#2101)', async () => {
  const recorded: Recorded = { posts: [] }
  const server = await serve(recorded, {})
  try {
    const result = await drive(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 0)
    assert.match(result.stdout, /defer/)
    assert.match(result.stdout, /no run observed as of 2026-11-20T20:10:00\.000Z/)
  } finally {
    await server.close()
  }
})

test('the driver reads a midweek catch-up plan: a declined week is declined, not called a miss', async () => {
  const recorded: Recorded = { posts: [] }
  const zip = zipOf({ 'release-plan.json': `${JSON.stringify(PUBLISHED_DECLINED)}\n` })
  // Tuesday after the Friday slot: the catch-up run is inside the week, not
  // inside the first 24 hours. A one-day read window dropped it, so the plan
  // came back null and the week was reported as a miss.
  const server = await serve(recorded, {
    date: 'Tue, 24 Nov 2026 03:42:41 GMT',
    runs: [run(45311131982, 'push', '2026-11-24T02:16:15Z')],
    planZip: zip,
  })
  try {
    const result = await drive(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /declined/)
    assert.match(result.stdout, /not-enough-features/)
    assert.equal(recorded.posts.length, 0)
  } finally {
    await server.close()
  }
})

test('the driver refuses to run without an API Date and never falls back to the host clock', async () => {
  const recorded: Recorded = { posts: [] }
  const server = await startFakeServer((request: IncomingMessage, response: ServerResponse) => {
    const url = String(request.url ?? '')
    if (url === '/repos/owner/repo/releases?per_page=100') {
      // No `date` header: an unreadable answer.
      response.writeHead(200, { 'content-type': 'application/json', date: '' })
      response.end('[]')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json', date: '' })
    response.end(url.includes('runs') ? '{"workflow_runs":[]}' : '[]')
  })
  try {
    const result = await drive(server.url)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /API Date/i)
    assert.equal(recorded.posts.length, 0)
  } finally {
    await server.close()
  }
})

test('the workflow runs the driver from the existing watchdog path with the issue write it needs', () => {
  const workflow = readFileSync('.github/workflows/ci-watchdog.yml', 'utf8')
  assert.match(workflow, /scripts\/release-slot-watchdog\.mjs/)
  assert.match(workflow, /issues: write/)
  // The card is the only write: no workflow dispatch, no tag or release call.
  assert.match(workflow, /permissions:\n(?:.|\n)*?contents: read/)
})

// ------------------- a declined night is not a missed one (#1222)

// The plan the daily-release run publishes as the `release-plan` artifact: the
// gate's own answer, which the watchdog could not read before #1222.
const DECLINED_FEATURES = { shouldRelease: false, reason: 'not-enough-features', total: 11, features: 1, fragments: 12 }
const DECLINED_PRS = { shouldRelease: false, reason: 'not-enough-prs', total: 0, features: 0, fragments: 3 }
const SAID_RELEASE = { shouldRelease: true, reason: 'ok', total: 12, features: 6, fragments: 2 }

test('a night the planner declined is declined on either count, and opens no card', () => {
  for (const plan of [DECLINED_FEATURES, DECLINED_PRS]) {
    const decision = decideSlotWatchdog({
      now: NOW,
      releases: [],
      runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
      issues: [],
      plan,
    })
    assert.equal(decision.action, 'declined')
    assert.equal(decision.issue, undefined)
    assert.match(decision.reason, new RegExp(plan.reason))
    assert.equal(decision.planReason, plan.reason)
  }
})

// #1534: `unreleased-tag` is a refusal the planner records, but the declined path
// swallowed it: `decideRelease` maps every `shouldRelease: false` to
// `declined-no-fragments`, the run stays green, and the slot watchdog reads that as
// a quiet week. Only the three quiet tokens may answer `declined`.
const UNRELEASED_TAG = {
  shouldRelease: false,
  reason: 'unreleased-tag: v0.5.0 has no GitHub Release; publish it or record it abandoned in docs/releases/abandoned.json',
  total: 12,
  features: 6,
  fragments: 2,
}

test('an unpublished tag is a miss with a card that still names the tag, not a quiet week', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
    issues: [],
    plan: UNRELEASED_TAG,
  })
  assert.equal(decision.action, 'missed')
  assert.notEqual(decision.issue, undefined)
  assert.match(decision.issue?.title ?? '', /shipped no release/)
  assert.ok((decision.issue?.body ?? '').trim() !== '', 'the miss must carry a card body')
  assert.match(decision.issue?.body ?? '', /unreleased-tag: v0\.5\.0/, 'a miss that loses the tag is no better than the silence')
  assert.equal(decision.planReason, UNRELEASED_TAG.reason)
})

test('the three quiet tokens still decline, and a reason that merely starts with one is not one of them', () => {
  const quiet = ['not-enough-prs', 'not-enough-features', 'no-fragments']
  for (const reason of quiet) {
    const decision = decideSlotWatchdog({
      now: NOW,
      releases: [],
      runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
      issues: [],
      plan: { shouldRelease: false, reason, total: 0, features: 0, fragments: 0 },
    })
    assert.equal(decision.action, 'declined', `${reason} is a quiet week`)
    assert.equal(decision.issue, undefined)
  }
  for (const reason of ['tag-exists', 'open-release-pr', 'invalid-version', 'version-tag-mismatch']) {
    const decision = decideSlotWatchdog({
      now: NOW,
      releases: [],
      runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
      issues: [],
      plan: { shouldRelease: false, reason, total: 12, features: 6, fragments: 2 },
    })
    assert.equal(decision.action, 'missed', `${reason} is a refusal, not a quiet week`)
    assert.match(decision.planReason ?? '', new RegExp(reason))
  }
})

test('a night the planner said release is still a miss, with a card', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
    issues: [],
    plan: SAID_RELEASE,
  })
  assert.equal(decision.action, 'missed')
  assert.match(decision.issue?.title ?? '', /shipped no release/)
  assert.match(decision.issue?.body ?? '', /the planner said release/i)
})

test('a failed run and no run at all are two alarms, told apart in the decision and in the card', () => {
  const failedRun = { ...run(45006001541, 'schedule', '2026-11-20T12:00:30Z'), conclusion: 'failure' }
  const failed = decideSlotWatchdog({ now: NOW, releases: [], runs: [failedRun], issues: [] })
  assert.equal(failed.action, 'missed')
  assert.equal(failed.alarm, 'workflow-failed')
  assert.match(failed.issue?.body ?? '', /45006001541/)
  assert.match(failed.issue?.body ?? '', /failure/)
  assert.match(failed.issue?.body ?? '', /[Aa]larm/)

  const silent = decideSlotWatchdog({ now: SETTLED_NOW, releases: [], runs: [], issues: [] })
  assert.equal(silent.action, 'missed')
  assert.equal(silent.alarm, 'no-run')
  assert.match(silent.issue?.body ?? '', /no run observed as of 2026-11-21T13:00:00\.000Z/)
  assert.doesNotMatch(silent.issue?.body ?? '', /did not run for this slot/)
  assert.match(silent.issue?.body ?? '', /[Aa]larm/)
  assert.notEqual(silent.issue?.body, failed.issue?.body)
})

test('a successful run whose plan cannot be read is still a miss, not a decline', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
    issues: [],
    plan: null,
  })
  assert.equal(decision.action, 'missed')
  assert.equal(decision.alarm, 'plan-unavailable')
  assert.match(decision.issue?.body ?? '', /45006001540/)
})

// --------------------- a run still in flight defers the slot (#1439)

// The shape #1432 hit: its card was opened at 10:59Z while run 46403565357 was
// still `in_progress` with no conclusion, and the body read "concluded `no
// conclusion`" about a run that went green later that hour.
const IN_FLIGHT: SlotRun = {
  id: 46403565357,
  event: 'schedule',
  created_at: '2026-11-20T12:00:11Z',
  status: 'in_progress',
  conclusion: null,
  head_sha: 'b'.repeat(40),
}

// Typed as the union member on purpose: `npm run typecheck` proves `defer` is an
// answer the decision can give, not just a string this suite compares.
const DEFER: SlotWatchdogAction = 'defer'

test('a run still in flight defers the slot instead of opening a card', () => {
  const decision = decideSlotWatchdog({ now: NOW, releases: [], runs: [IN_FLIGHT], issues: [], plan: null })
  assert.equal(decision.action, DEFER)
  assert.equal(decision.alarm, undefined)
  assert.equal(decision.issue, undefined)
  assert.match(decision.reason, /46403565357/)
  assert.match(decision.reason, /in_progress/)
  assert.equal(decision.observedRuns?.length, 1)
})

test('a run still queued defers too, naming the state rather than guessing', () => {
  const queued = { ...IN_FLIGHT, status: 'queued' }
  const decision = decideSlotWatchdog({ now: NOW, releases: [], runs: [queued], issues: [] })
  assert.equal(decision.action, DEFER)
  assert.match(decision.reason, /queued/)
  assert.equal(decision.issue, undefined)
})

test('defer outranks a decline: one green run beside a live one is not a declined night', () => {
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z'), IN_FLIGHT],
    issues: [],
    plan: DECLINED_FEATURES,
  })
  assert.equal(decision.action, DEFER)
  assert.equal(decision.issue, undefined)
  assert.equal(decision.planReason, undefined)
})

test('a completed failure beside a live run still defers, and the slot is judged after it concludes', () => {
  const red = { ...run(45006001541, 'schedule', '2026-11-20T12:00:30Z'), conclusion: 'failure' }
  const waiting = decideSlotWatchdog({ now: NOW, releases: [], runs: [red, IN_FLIGHT], issues: [] })
  assert.equal(waiting.action, DEFER)
  assert.equal(waiting.issue, undefined)
  // Only the live run is named: the failed one is judged on the next tick, when
  // nothing is in flight and the card is the honest one (`workflow-failed`).
  assert.doesNotMatch(waiting.reason, /45006001541/)

  const concluded = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [red, { ...IN_FLIGHT, status: 'completed', conclusion: 'failure' }],
    issues: [],
  })
  assert.equal(concluded.action, 'missed')
  assert.equal(concluded.alarm, 'workflow-failed')
  assert.match(concluded.issue?.body ?? '', /46403565357/)
  assert.match(concluded.issue?.body ?? '', /45006001541/)
})

test('the night is judged normally once the live run concludes', () => {
  const finished = { ...IN_FLIGHT, status: 'completed', conclusion: 'success' }
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z'), finished],
    issues: [],
    plan: DECLINED_FEATURES,
  })
  assert.equal(decision.action, 'declined')
  assert.equal(decision.issue, undefined)
})

test('a card that already records the slot still wins over a declined plan', () => {
  const marker = markerFor(SLOT)
  const decision = decideSlotWatchdog({
    now: NOW,
    releases: [],
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
    issues: [{ number: 902, state: 'open', body: `card\n\n${marker}\n` }],
    plan: DECLINED_FEATURES,
  })
  assert.equal(decision.action, 'already-open')
  assert.equal(decision.existingIssueNumber, 902)
})

// ------------------------------------------------------- the plan artifact

/**
 * A real (deflate-compressed) zip, built here so the reader is exercised against
 * the format GitHub's artifact download answers instead of against a mock.
 */
function zipOf(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name)
    const raw = Buffer.from(content)
    const data = deflateRawSync(raw)
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

test('the plan is read out of the artifact zip the daily-release run uploads', async () => {
  const { planFromArtifactZip } = await import('../scripts/lib/release-slot-watchdog.mjs')
  const zip = zipOf({ 'release-plan.json': `${JSON.stringify(DECLINED_FEATURES)}\n` })
  assert.deepEqual(planFromArtifactZip(zip), DECLINED_FEATURES)
})

// #1220: the shape the daily-release job actually uploads, read back from the
// `release-plan` artifact of run 45311131982 (`2026-11-24T02:16:15Z`). The plan
// and the drive record are wrapped, so a reader that only looks at the top level
// calls a real declined night unreadable and opens a "missed release" card.
const PUBLISHED_DECLINED = {
  mainSha: 'effecdea59ee7f4b11aed9f5f4ce2feaacc8e271',
  plan: { shouldRelease: false, reason: 'not-enough-features', total: 11, features: 1, fragments: 12, nextVersion: '0.5.1', bump: 'patch' },
  drive: { action: 'none', reason: 'the rule is not met: not-enough-features', ciOkReads: 1, ciOkWaitedMs: 0 },
}

test('a plan artifact in the published shape is read, not called unreadable', async () => {
  const { planFromArtifactZip } = await import('../scripts/lib/release-slot-watchdog.mjs')
  const zip = zipOf({ 'release-plan.json': `${JSON.stringify(PUBLISHED_DECLINED)}\n` })
  assert.deepEqual(planFromArtifactZip(zip), {
    shouldRelease: false,
    reason: 'not-enough-features',
    total: 11,
    features: 1,
    fragments: 12,
  })
})

test('a declined night read from the published artifact releases the slot instead of opening a card', async () => {
  const { planFromArtifactZip, decideSlotWatchdog } = await import('../scripts/lib/release-slot-watchdog.mjs')
  const zip = zipOf({ 'release-plan.json': `${JSON.stringify(PUBLISHED_DECLINED)}\n` })
  const decision = decideSlotWatchdog({
    now: '2026-11-24T03:42:41.000Z',
    releases: [],
    runs: [run(45311131982, 'push', '2026-11-24T02:16:15Z')],
    issues: [],
    plan: planFromArtifactZip(zip),
  })
  assert.equal(decision.action, 'declined')
  assert.equal(decision.alarm, undefined)
  assert.equal(decision.issue, undefined)
  assert.equal(decision.planReason, 'not-enough-features')
})

test('an artifact zip without a plan file answers null instead of guessing', async () => {
  const { planFromArtifactZip } = await import('../scripts/lib/release-slot-watchdog.mjs')
  const zip = zipOf({ 'other.json': '{"shouldRelease":false}' })
  assert.equal(planFromArtifactZip(zip), null)
  assert.equal(planFromArtifactZip(Buffer.from('not a zip at all')), null)
})

test('the driver reads the run\'s release-plan artifact and opens nothing on a declined night', async () => {
  const recorded: Recorded = { posts: [] }
  const planZip = zipOf({ 'release-plan.json': `${JSON.stringify(DECLINED_PRS)}\n` })
  const server = await serve(recorded, {
    runs: [run(45006001540, 'schedule', '2026-11-20T12:00:30Z')],
    planZip,
  })
  try {
    const result = await drive(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 0)
    assert.match(result.stdout, /declined/)
  } finally {
    await server.close()
  }
})

test('the driver opens no card while the slot\'s run is still in flight (#1439)', async () => {
  const recorded: Recorded = { posts: [] }
  const server = await serve(recorded, { runs: [IN_FLIGHT] })
  try {
    const result = await drive(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 0)
    assert.match(result.stdout, /defer/)
    assert.match(result.stdout, /46403565357/)
  } finally {
    await server.close()
  }
})

test('the driver still opens the card when the run failed, and says so in the body', async () => {
  const recorded: Recorded = { posts: [] }
  const server = await serve(recorded, {
    runs: [{ ...run(45006001541, 'schedule', '2026-11-20T12:00:30Z'), conclusion: 'failure' }],
  })
  try {
    const result = await drive(server.url)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(recorded.posts.length, 1)
    assert.match(recorded.posts[0]?.body ?? '', /45006001541/)
    assert.match(recorded.posts[0]?.body ?? '', /failure/)
  } finally {
    await server.close()
  }
})
