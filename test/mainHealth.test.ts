import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  decision,
  MAIN_REF,
  RED_LABEL,
  RED_LABEL_COLOR,
  RED_LABEL_DESCRIPTION,
  RED_TITLE,
} from '../scripts/lib/main-health.mjs'
import * as health from '../scripts/lib/main-health.mjs'

// #305: a red `main` was invisible. `ci-ok` computed the commit's health and
// stopped; nothing opened a card, commented or notified anyone, and on
// 2026-11-11 the default branch was red for 83 minutes with nothing in the
// repository saying so. The reporter's whole decision lives in
// `scripts/lib/main-health.mjs` as a pure function so it can be driven from
// fixtures here; the workflow only gathers the input and applies the action.
//
// The eight behavioural cases are the ones the issue lists. The shape assertions
// at the end are not decoration: a behavioural suite alone would still pass for
// a workflow that hands `issues: write` to every job, so the least-privilege and
// pinning claims are pinned as text too.

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function read(relative: string): string {
  return readFileSync(join(repoRoot, relative), 'utf8')
}

function jobBlock(workflow: string, job: string): string {
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => line === `  ${job}:`)
  assert.ok(start !== -1, `job ${job} must exist in the workflow`)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (/^  [a-z][a-z0-9-]*:$/.test(line) || /^\S/.test(line)) {
      end = index
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

const SHA = 'a'.repeat(40)
const RUN_URL = 'https://github.com/HugoXK/fledge/actions/runs/1'
const CLEARING_SHA = 'b'.repeat(40)

// The body names the run on its own `Run:` line. Comparing that line to the
// expected value is exact equality; asking whether the body *contains* a URL is
// the substring check CodeQL flags, because it also passes for an arbitrary host
// that happens to carry the URL in a query string.
function field(body: string, name: string): string | undefined {
  return body
    .split('\n')
    .find((line) => line.startsWith(`${name}: `))
    ?.slice(name.length + 2)
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    conclusion: 'failure',
    eventName: 'push',
    ref: MAIN_REF,
    sha: SHA,
    failingJobs: ['test (24)'],
    runUrl: RUN_URL,
    openTrackers: [],
    ...overrides,
  }
}

const tracker = { number: 41, title: 'renamed by a human', createdAt: '2026-11-11T09:00:00Z' }

test('red on main with no open tracker opens one', () => {
  const result = decision(input())
  assert.equal(result.action, 'create')
  assert.equal(result.issue?.labels[0], RED_LABEL)
  assert.equal(result.issue?.title, RED_TITLE)
  const body = String(result.issue?.body ?? '')
  assert.ok(body.includes(SHA), 'the body names the head sha')
  assert.ok(body.includes('test (24)'), 'the body names the failing job')
  assert.equal(field(body, 'Run'), RUN_URL, 'the body names the run on its own line')
})

test('red with an open tracker comments on it and does not open a second issue', () => {
  const result = decision(input({ openTrackers: [tracker] }))
  assert.equal(result.action, 'comment')
  assert.equal(result.tracker?.number, tracker.number)
  assert.equal(result.issue, undefined)
  assert.ok(String(result.body ?? '').includes(SHA))
})

test('a second red run in the same red state still comments, never creates', () => {
  const first = decision(input({ openTrackers: [tracker] }))
  const second = decision(input({ openTrackers: [tracker], sha: 'c'.repeat(40) }))
  assert.equal(first.action, 'comment')
  assert.equal(second.action, 'comment')
  assert.equal(second.tracker?.number, tracker.number)
  assert.equal(second.issue, undefined)
})

test('a green main closes the tracker with the clearing sha and the run', () => {
  const result = decision(input({ conclusion: 'success', sha: CLEARING_SHA, failingJobs: [], openTrackers: [tracker] }))
  assert.equal(result.action, 'close')
  assert.equal(result.tracker?.number, tracker.number)
  const body = String(result.body ?? '')
  assert.ok(body.includes(CLEARING_SHA), 'the close names the sha that returned main to green')
  assert.equal(field(body, 'Run'), RUN_URL, 'the close names the run that cleared it')
})

test('a green main with no tracker does nothing', () => {
  assert.equal(decision(input({ conclusion: 'success', failingJobs: [], openTrackers: [] })).action, 'none')
})

test('a red branch that is not main does nothing', () => {
  for (const ref of ['refs/heads/dev1/305-main-health', 'refs/heads/gh-readonly-queue/main/pr-1-abc']) {
    const result = decision(input({ ref }))
    assert.equal(result.action, 'none', `${ref} must not open an issue`)
  }
})

test('a red pull request merge ref does nothing', () => {
  assert.equal(decision(input({ ref: 'refs/pull/123/merge', eventName: 'pull_request' })).action, 'none')
})

test('the nightly run on main is the same event as a push', () => {
  const result = decision(input({ eventName: 'schedule' }))
  assert.equal(result.action, 'create')
})

test('the newest tracker is the one commented on and closed', () => {
  const older = { number: 7, createdAt: '2026-11-11T08:00:00Z' }
  const newest = { number: 9, createdAt: '2026-11-11T09:00:00Z' }
  assert.equal(decision(input({ openTrackers: [older, newest] })).tracker?.number, newest.number)
  assert.equal(decision(input({ conclusion: 'success', openTrackers: [older, newest] })).tracker?.number, newest.number)
})

// --- #1752: the run's sha says what it tested, not what the branch is --------
//
// A run queued behind a red main's backlog finishes hours later, and its
// `GITHUB_SHA` is the commit it tested, not the head. Applied blindly, that
// decision closed the tracker for `af6f747e` while `8cc2320c` was red (#1748);
// the inverse opens a tracker against a head that is already green. The decision
// now takes the live head and, when the two differ, writes nothing and says
// which sha the branch actually holds.

const STALE_HEAD = 'd'.repeat(40)

test('a green run whose sha is not the head closes nothing', () => {
  const result = decision(
    input({ conclusion: 'success', sha: CLEARING_SHA, failingJobs: [], openTrackers: [tracker], headSha: STALE_HEAD }),
  )
  assert.equal(result.action, 'none')
  assert.match(String(result.reason), new RegExp(`stale run, head is ${STALE_HEAD}`))
  assert.equal(result.tracker, undefined, 'a stale run names no tracker to close')
})

test('a red run on a superseded commit opens no tracker and comments on nothing', () => {
  assert.equal(decision(input({ headSha: STALE_HEAD })).action, 'none', 'a stale red run must not open a tracker')
  assert.equal(
    decision(input({ headSha: STALE_HEAD, openTrackers: [tracker] })).action,
    'none',
    'a stale red run must not comment on the open tracker either',
  )
})

test('a run that is the head keeps its green and red decisions', () => {
  const green = decision(
    input({ conclusion: 'success', sha: CLEARING_SHA, headSha: CLEARING_SHA, failingJobs: [], openTrackers: [tracker] }),
  )
  assert.equal(green.action, 'close')
  assert.equal(decision(input({ sha: SHA, headSha: SHA })).action, 'create')
})

test('an unreadable head keeps today’s decision instead of inventing a stale one', () => {
  assert.equal(decision(input({ headSha: '' })).action, 'create')
})

test('a run that cannot name its own sha writes nothing', () => {
  assert.equal(decision(input({ sha: '', headSha: STALE_HEAD })).action, 'none')
})

// --- The two things that stopped the reporter doing its job ----------------
//
// The first review found both: (a) `gh issue create --label ci:main-red` against
// a repository that has no such label is rejected before the issue exists, so
// the first red main — the only case the feature exists for — opened nothing;
// (b) `needs: [ci-ok]` meant the reporter could only ever see the aggregate, so
// every tracker said "ci-ok did not report success" and never named a job.

test('the reporter selection names failures and ignores the aggregate', () => {
  const needs = {
    'ci-ok-head': { result: 'failure' },
    lint: { result: 'success' },
    test: { result: 'failure' },
    coverage: { result: 'cancelled' },
    'dependency-review': { result: 'skipped' },
  }
  assert.deepEqual(
    health.failingJobsFrom(needs),
    ['test', 'coverage'],
    'a skipped job did not fail; a cancelled job did',
  )
  assert.deepEqual(health.failingJobsFrom({}), [], 'no needs means no names, not a crash')
})

test('the tracker label is created before the first issue', async () => {
  const calls: string[] = []
  const result = await health.ensureTrackerLabel({
    label: RED_LABEL,
    listLabels: async () => {
      calls.push('list')
      return []
    },
    createLabel: async (name: string) => {
      calls.push(`create ${name}`)
    },
  })
  assert.equal(result.created, true)
  assert.deepEqual(calls, ['list', `create ${RED_LABEL}`], 'the label must exist before the create call')
})

test('an existing tracker label is left alone', async () => {
  let created = 0
  const result = await health.ensureTrackerLabel({
    label: RED_LABEL,
    listLabels: async () => ['bug', RED_LABEL],
    createLabel: async () => {
      created += 1
    },
  })
  assert.equal(result.created, false)
  assert.equal(created, 0, 'a label that already exists must not be created again')
})

test('a label created by a concurrent run is not an error', async () => {
  let listed = 0
  const result = await health.ensureTrackerLabel({
    label: RED_LABEL,
    listLabels: async () => {
      listed += 1
      return listed === 1 ? [] : [RED_LABEL]
    },
    createLabel: async () => {
      throw new Error('HTTP 422: Validation Failed (already_exists)')
    },
  })
  assert.equal(result.present, true)
  assert.equal(result.created, false, 'the other run created it; this one reports presence')
})

test('a label that cannot be created fails by name, not as an unnamed 422', async () => {
  await assert.rejects(
    health.ensureTrackerLabel({
      label: RED_LABEL,
      listLabels: async () => [],
      createLabel: async () => {
        throw new Error('HTTP 403: Resource not accessible by integration')
      },
    }),
    new RegExp(RED_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the failure must name the label so the red job says what is missing',
  )
})

// --- The workflow half -----------------------------------------------------

const ci = read('.github/workflows/ci.yml')

test('only the reporter job holds issues: write', () => {
  const jobsSection = ci.slice(ci.indexOf('\njobs:\n'))
  const jobs = [...jobsSection.matchAll(/^  ([a-z][a-z0-9-]*):$/gm)].map((match) => match[1]!)
  const writers = jobs.filter((job) => /issues: write/.test(jobBlock(ci, job)))
  assert.deepEqual(writers, ['main-health'], `exactly one job may write issues, found ${writers.join(', ') || 'none'}`)
  for (const job of jobs) {
    const block = jobBlock(ci, job)
    assert.match(block, /^ {4}permissions:$/m, `${job} must declare its own permissions block`)
  }
})

test('the reporter is gated to main, depends on the aggregate and is not itself required', () => {
  const block = jobBlock(ci, 'main-health')
  assert.match(block, /^ {4}if: .*refs\/heads\/main/m, 'the condition must name the default branch, not a wildcard')
  assert.match(block, /^ {4}needs: .*\bci-ok-head\b/m, 'the reporter reads the aggregate result')
  assert.doesNotMatch(jobBlock(ci, 'ci-ok-head'), /^ {4}needs:.*\bmain-health\b/m, 'the reporter must never become a required check: a red reporter would block merges')
})

test('the reporter serialises per red state and searches by label', () => {
  const block = jobBlock(ci, 'main-health')
  assert.match(block, /group: ci-main-red/, 'one concurrency group keeps two pushes from both creating')
  assert.match(block, /cancel-in-progress: false/, 'a second push must not cancel the first reporter mid-create')
  assert.match(block, /node scripts\/main-health\.mjs/)
  // #343 moved every argument list into the lib, so the shape is pinned there now.
  const lib = read('scripts/lib/main-health.mjs')
  assert.match(lib, /'--label'[^\n]*RED_LABEL/, 'the search must pass the label constant: a human can edit a title')
  assert.match(lib, /'issue', 'list'/, 'the tracker lookup is a label listing, not a text search')
  assert.doesNotMatch(lib, /'--search'/, 'searching by title would open a duplicate after a rename')
})

test('every action in the reporter is pinned to a full commit sha', () => {
  const block = jobBlock(ci, 'main-health')
  const uses = [...block.matchAll(/uses: (\S+)/g)].map((match) => match[1]!)
  assert.ok(uses.length > 0, 'the reporter must check the repository out')
  for (const value of uses) {
    if (value.startsWith('./') || value.startsWith('docker://')) continue
    assert.match(value, /@[0-9a-f]{40}$/, `${value} must be a full 40-hex pin`)
  }
})

function needsOf(job: string): string[] {
  const line = jobBlock(ci, job).match(/^ {4}needs: \[(.*)\]$/m)?.[1] ?? ''
  return line
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

test('the reporter depends on the jobs it must name, not only the aggregate', () => {
  const required = needsOf('ci-ok-head')
  const reporter = needsOf('main-health')
  assert.ok(required.length > 1, 'ci-ok-head gates on the individual jobs')
  for (const job of required) {
    assert.ok(
      reporter.includes(job),
      `main-health must depend on ${job} to name it as failing; it depends on ${reporter.join(', ')}`,
    )
  }
  assert.ok(reporter.includes('ci-ok-head'), 'the aggregate result still decides green or red')
})

// --- #343: the label bootstrap belongs to the create path -------------------
//
// `main()` bootstrapped `ci:main-red` before it even asked what the run decided,
// so a green `main` — the common case — spent a `gh label create` on a label it
// would never use, and a refused create failed a run that had nothing to report.
// The bootstrap moves onto the create path, and every `gh` argument list moves
// into the lib so a case here can pin it: while `apply()` built its own arrays,
// mutating `'comment'` to `'coment'` changed nothing this file could see.

// The stub logs one line per call, but a body argument spans several lines
// (#929), so every newline inside an argument is written as \x1e and restored
// by the parser below: one log line stays exactly one `gh` call.
const GH_STUB = `#!/bin/sh
{
  for argument in "$@"; do printf '%s|' "$(printf '%s' "$argument" | tr '\\n' '\\036')"; done
  printf '\\n'
} >> "$GH_LOG"
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then printf '%s\\n' "$GH_LIST_JSON"; fi
if [ "$1" = "api" ]; then printf '%s\\n' "$GH_HEAD_SHA"; fi
`

function runReporter(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-main-health-'))
  const bin = join(dir, 'gh')
  const log = join(dir, 'gh.log')
  writeFileSync(bin, GH_STUB, { mode: 0o755 })
  writeFileSync(log, '')
  try {
    const result = spawnSync(process.execPath, ['scripts/main-health.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        GH_LOG: log,
        GH_LIST_JSON: '[]',
        ...env,
      },
    })
    const calls = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.split('|').slice(0, -1).map((argument) => argument.replaceAll('\x1e', '\n')))
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const GREEN_RUN = {
  NEEDS: JSON.stringify({ 'ci-ok-head': { result: 'success' } }),
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: MAIN_REF,
  GITHUB_SHA: CLEARING_SHA,
  GH_HEAD_SHA: CLEARING_SHA,
  GITHUB_REPOSITORY: 'HugoXK/fledge',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_RUN_ID: '1',
}

test('a green main performs no label write and no label read', () => {
  const run = runReporter(GREEN_RUN)
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(
    run.calls,
    [
      health.headRefArgs('HugoXK/fledge'),
      ['issue', 'list', '--label', RED_LABEL, '--state', 'open', '--json', 'number,title,createdAt', '--limit', '100'],
    ],
    'a green run reads the live head and the trackers; it must not list or create the label',
  )
  assert.match(run.stdout, /nothing to report/)
})

test('the runner reads the live head and a stale run writes nothing', () => {
  const run = runReporter({
    ...GREEN_RUN,
    GITHUB_SHA: SHA,
    GH_HEAD_SHA: STALE_HEAD,
    GH_LIST_JSON: JSON.stringify([{ number: 41, title: 'ci: main is red', createdAt: '2026-11-11T09:00:00Z' }]),
  })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(
    run.calls,
    [health.headRefArgs('HugoXK/fledge'), health.issueListArgs()],
    'a stale green run must not close the open tracker, and must not touch the label',
  )
  assert.match(run.stdout, new RegExp(`stale run, head is ${STALE_HEAD}`), 'the log names the sha the branch actually holds')
  assert.match(run.stdout, /nothing to report/)
})

test('neither a green decision nor a close touches the tracker label', async () => {
  const green: string[][] = []
  const noneOutput = await health.apply({ action: 'none', reason: 'main is green' }, (args: string[]) => {
    green.push(args)
    return ''
  })
  assert.deepEqual(green, [], 'a decision with no action has nothing to write')
  assert.match(noneOutput, /nothing to report/)

  const closing: string[][] = []
  await health.apply(
    { action: 'close', reason: 'ci-ok is green again', tracker: { number: 7, title: 'renamed by a human' }, body: 'cleared by cccccccccccc' },
    (args: string[]) => {
      closing.push(args)
      return ''
    },
  )
  assert.deepEqual(closing, [health.issueCloseArgs('7', 'cleared by cccccccccccc')])
  assert.equal(closing.some((args) => args[0] === 'label'), false, 'closing a tracker is not a label write')
})

test('the create path bootstraps the label before it opens the issue', async () => {
  const issue = { title: RED_TITLE, labels: [RED_LABEL], body: 'a red main' }
  const calls: string[][] = []
  const output = await health.apply({ action: 'create', reason: 'ci-ok failed', issue }, (args: string[]) => {
    calls.push(args)
    return args[0] === 'label' && args[1] === 'list' ? '[]' : 'https://github.com/HugoXK/fledge/issues/9'
  })
  assert.deepEqual(
    calls,
    [health.labelListArgs(), health.labelCreateArgs(RED_LABEL), health.issueCreateArgs(issue)],
    'the label has to exist before the create that names it, and only the create path pays for it',
  )
  assert.match(output, /created the ci:main-red label/)
  assert.match(output, /opened https:\/\/github\.com\/HugoXK\/fledge\/issues\/9/)
})

test('an existing tracker label is not created again on the create path', async () => {
  const calls: string[][] = []
  await health.apply({ action: 'create', reason: 'ci-ok failed', issue: { title: RED_TITLE, labels: [RED_LABEL], body: 'b' } }, (args: string[]) => {
    calls.push(args)
    return args[0] === 'label' && args[1] === 'list' ? `[{"name":"${RED_LABEL}"}]` : 'https://github.com/HugoXK/fledge/issues/9'
  })
  assert.deepEqual(calls, [health.labelListArgs(), health.issueCreateArgs({ title: RED_TITLE, labels: [RED_LABEL], body: 'b' })])
})

test('every gh argument list is exact', () => {
  assert.deepEqual(health.labelListArgs(), ['label', 'list', '--json', 'name', '--limit', '100'])
  assert.deepEqual(health.labelCreateArgs(RED_LABEL), [
    'label',
    'create',
    RED_LABEL,
    '--color',
    RED_LABEL_COLOR,
    '--description',
    RED_LABEL_DESCRIPTION,
  ])
  assert.deepEqual(health.issueListArgs(), [
    'issue',
    'list',
    '--label',
    RED_LABEL,
    '--state',
    'open',
    '--json',
    'number,title,createdAt',
    '--limit',
    '100',
  ])
  const issue = { title: RED_TITLE, labels: [RED_LABEL], body: 'b' }
  assert.deepEqual(health.issueCreateArgs(issue), ['issue', 'create', '--title', RED_TITLE, '--label', RED_LABEL, '--body', 'b'])
  // The verb is the assertion: mutating 'comment' to 'coment' inside an inline
  // apply() body used to pass every case in this file.
  assert.deepEqual(health.issueCommentArgs('7', 'b'), ['issue', 'comment', '7', '--body', 'b'])
  assert.deepEqual(health.issueCloseArgs('7', 'b'), ['issue', 'close', '7', '--comment', 'b'])
  // #1752: the live head is read through the same lib, so a suite can pin it.
  assert.deepEqual(health.headRefArgs('HugoXK/fledge'), ['api', 'repos/HugoXK/fledge/git/ref/heads/main', '--jq', '.object.sha'])
})

test('the runner wires the default runner and builds no argument list itself', () => {
  const runner = read('scripts/main-health.mjs')
  assert.match(runner, /apply\(result, gh\)/, 'the runner passes the real gh as the default runner')
  // #1752: the decision needs the live head, and the runner must hand it over.
  assert.match(runner, /headSha: headSha/, 'the runner passes the live head into the decision')
  for (const verb of ["'issue', 'list'", "'issue', 'create'", "'issue', 'comment'", "'issue', 'close'", "'label', 'list'", "'label', 'create'"]) {
    assert.equal(runner.includes(verb), false, `${verb} belongs to scripts/lib/main-health.mjs, not the runner`)
  }
  const lib = read('scripts/lib/main-health.mjs')
  for (const verb of ["'issue', 'list'", "'issue', 'create'", "'issue', 'comment'", "'issue', 'close'", "'label', 'list'", "'label', 'create'"]) {
    assert.ok(lib.includes(verb), `${verb} must be pinned by the builders in the lib`)
  }
})

// --- #929: the reporter's own failure signal ---------------------------------
//
// The tracker above is for a red `main`; this section is for the reporter
// itself failing. `main().catch` printed the error and exited 1, and that was
// all: the job log scrolls away and the tracker the run should have written
// never exists, so a crashed reporter left the same silence the tracker was
// built to end. The fix is one best-effort, label-less issue opened from the
// catch on the default branch — label-less because a labelled create is
// rejected before the issue exists when the label is missing, so it would
// depend on the same bootstrap that can fail the reporter, and nothing ever
// searches for the signal: a human reads it and closes it.

test('a crashed reporter on main opens a label-less failure signal and still fails', () => {
  const run = runReporter({ ...GREEN_RUN, GH_LIST_JSON: 'not json' })
  assert.equal(run.status, 1, 'the crash must still fail the job')
  assert.equal(run.calls.length, 3, 'the head read, the tracker listing, then the signal, and nothing else')
  assert.deepEqual(run.calls[0], health.headRefArgs('HugoXK/fledge'), 'the live head is read before the listing')
  assert.deepEqual(run.calls[1], health.issueListArgs(), 'the normal flow ran before the crash')
  const alert = run.calls[2]!
  assert.deepEqual(
    alert.slice(0, 5),
    ['issue', 'create', '--title', health.REPORTER_ALERT_TITLE, '--body'],
    'the signal is a create with no --label: a labelled create is the bootstrap that can fail the reporter',
  )
  assert.equal(alert.includes('--label'), false)
  const body = String(alert[alert.indexOf('--body') + 1] ?? '')
  assert.ok(body.includes('main-health'), 'the body names the job that failed')
  assert.ok(body.includes(CLEARING_SHA), 'the body names the commit the reporter was reporting on')
  assert.equal(field(body, 'Run'), RUN_URL, 'the body names the run on its own line')
  assert.ok(String(field(body, 'Error') ?? '') !== '', 'the body carries the original error')
  assert.match(run.stderr, /failure-signal/, 'the job log says the signal was opened')
})

test('the failure signal issue and argv are pinned exactly', () => {
  const issue = health.reporterAlertIssue({ ref: MAIN_REF, sha: SHA, runUrl: RUN_URL, error: 'gh refused the write' })
  assert.ok(issue)
  assert.equal(issue.title, health.REPORTER_ALERT_TITLE)
  const args = health.alertIssueCreateArgs(issue)
  assert.deepEqual(args, ['issue', 'create', '--title', health.REPORTER_ALERT_TITLE, '--body', issue.body])
  assert.equal(args.includes('--label'), false, 'the signal carries no label')
  const body = String(issue.body)
  assert.ok(body.includes(SHA), 'the body names the head sha')
  assert.equal(field(body, 'Run'), RUN_URL, 'the body names the run on its own line')
  assert.ok(body.includes('gh refused the write'), 'the body carries the error verbatim')
})

test('a crash off the default branch raises no failure signal', () => {
  assert.equal(health.reporterAlertIssue({ ref: 'refs/heads/dev1/929-alert', sha: SHA, runUrl: RUN_URL, error: 'boom' }), undefined)
  const run = runReporter({ ...GREEN_RUN, GITHUB_REF: 'refs/heads/dev1/929-alert', NEEDS: 'not json' })
  assert.equal(run.status, 1, 'the crash must still fail the job')
  assert.deepEqual(run.calls, [], 'no gh call at all off the default branch: the crash is not a write reason')
})
