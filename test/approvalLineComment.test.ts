import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { pullRequestNumber } from '../scripts/lib/gate-env.mjs'
import { APPROVAL_LINE_CONTEXT, approvalLineRepaintPlan, approvalLineRunsToRerun } from '../scripts/lib/gate-repair.mjs'
import type { GateWorkflowRun } from '../scripts/lib/gate-repair.mjs'
import { json, startFakeServer } from './helpers.js'

// #1760: `approval-line` judges the comment timeline, and a comment starts no
// pull request run, so a row posted on a red tip left the check red at the head
// and the merge waited on nothing (`#1758`). The repaint path is two halves: the
// pull request number the comment payload carries, and the one run the comment
// job re-runs at the head. Both are pinned here, plus the workflow that wires them.

const execFileAsync = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/approval-line-comment.mjs', import.meta.url))
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SHA = '0123456789abcdef0123456789abcdef01234567'

const APPROVAL_RUN = (over: Partial<GateWorkflowRun> = {}): GateWorkflowRun => ({
  id: 900,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure',
  created_at: '2026-12-08T10:00:00Z',
  name: 'Approval line',
  path: '.github/workflows/approval-line.yml',
  ...over,
})

// --- AC3: the number a comment payload carries -------------------------------

test('#1760 AC3: an issue_comment payload names the pull request on the issue', () => {
  // The workflow passes `--pr` itself; this half is what keeps the script honest
  // when it has to read the event instead (a manual run, or a caller that
  // forgets the flag): `github.event.pull_request` does not exist for a comment.
  const event = { issue: { number: 42, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/42' } }, comment: { body: 'row' } }
  assert.equal(pullRequestNumber(event, undefined), 42)
})

test('#1760 AC3: a comment on a plain issue is not a pull request', () => {
  // `issue.number` is the only number in the payload, and reading it without the
  // `pull_request` marker would judge issue 42 as pull request 42.
  //
  // CI runs this suite with `GITHUB_REF=refs/pull/<n>/merge` for the pull request
  // the run belongs to, so an unguarded `GITHUB_REF` fallback answers that `n`
  // for a plain issue too (`#1774`: issue 42 resolved to 1774). Set it here so
  // the suite fails on the code that falls through, not only when it is unset.
  const saved = process.env.GITHUB_REF
  process.env.GITHUB_REF = 'refs/pull/1774/merge'
  try {
    assert.equal(pullRequestNumber({ issue: { number: 42 }, comment: { body: 'row' } }, undefined), 0)
  } finally {
    if (saved === undefined) delete process.env.GITHUB_REF
    else process.env.GITHUB_REF = saved
  }
})

test('#1760 AC3: --pr still wins and a pull_request event still resolves', () => {
  assert.equal(pullRequestNumber({ issue: { number: 42, pull_request: {} } }, '7'), 7)
  assert.equal(pullRequestNumber({ pull_request: { number: 12 } }, undefined), 12)
})

test('#1760 AC3: a comment with no number resolves to 0 rather than to GITHUB_REF', () => {
  const saved = process.env.GITHUB_REF
  process.env.GITHUB_REF = 'refs/heads/main'
  try {
    assert.equal(pullRequestNumber({ issue: { pull_request: {} } }, undefined), 0)
  } finally {
    if (saved === undefined) delete process.env.GITHUB_REF
    else process.env.GITHUB_REF = saved
  }
})

// --- AC4: which run the comment job re-runs ----------------------------------

test('#1760 AC4: the newest completed Approval line run at the head is the target', () => {
  const runs = [
    APPROVAL_RUN({ id: 900, created_at: '2026-12-08T10:00:00Z' }),
    APPROVAL_RUN({ id: 904, created_at: '2026-12-08T11:00:00Z' }),
    APPROVAL_RUN({ id: 902, created_at: '2026-12-08T10:30:00Z' }),
  ]
  assert.deepEqual(approvalLineRunsToRerun(runs, '999').map((run) => run.id), [904, 902, 900])
  const plan = approvalLineRepaintPlan(runs, '999')
  assert.equal(plan.action, 'rerun')
  assert.equal(plan.action === 'rerun' ? plan.runId : undefined, 904)
})

test("#1760 AC4: another workflow's run is never re-run", () => {
  const runs = [APPROVAL_RUN({ id: 905, name: 'Review gate', path: '.github/workflows/review-gate.yml' })]
  assert.deepEqual(approvalLineRunsToRerun(runs, '999'), [])
  const plan = approvalLineRepaintPlan(runs, '999')
  assert.equal(plan.action, 'none')
})

test('#1760 AC4: a run still executing at the head is waited on, never re-run', () => {
  // `POST /actions/runs/<id>/rerun` answers 409 while the run is live, and that
  // run will publish its own conclusion for the comment that woke this job.
  const plan = approvalLineRepaintPlan([APPROVAL_RUN({ id: 906, status: 'in_progress', conclusion: null })], '999')
  assert.equal(plan.action, 'wait')
})

// #1904: an older completed run at the head must not be re-run while a newer
// run of the same workflow is still executing; waiting lets the live run answer
// the comment, and a rerun of the older run would write a stale repaint.
test('#1904: a newer live run at the head is waited on even when an older completed run exists', () => {
  const runs = [
    APPROVAL_RUN({ id: 1, created_at: '2026-12-08T10:00:00Z', status: 'completed', conclusion: 'failure' }),
    APPROVAL_RUN({ id: 2, created_at: '2026-12-08T11:00:00Z', status: 'in_progress', conclusion: null }),
  ]
  const plan = approvalLineRepaintPlan(runs, '999')
  assert.equal(plan.action, 'wait')
})

test('#1904: the newer live run is selected even when the fixture carries only ids', () => {
  const runs = [
    { id: 1, name: 'Approval line', path: '.github/workflows/approval-line.yml', status: 'completed', run_attempt: 1, conclusion: 'failure' },
    { id: 2, name: 'Approval line', path: '.github/workflows/approval-line.yml', status: 'in_progress', run_attempt: 1, conclusion: null },
  ]
  assert.equal(approvalLineRepaintPlan(runs, '999').action, 'wait')
})

test('#1904: a completed newest run still reruns the newest completed run', () => {
  const runs = [
    APPROVAL_RUN({ id: 1, created_at: '2026-12-08T10:00:00Z', status: 'completed', conclusion: 'failure' }),
    APPROVAL_RUN({ id: 2, created_at: '2026-12-08T11:00:00Z', status: 'completed', conclusion: 'failure' }),
  ]
  const plan = approvalLineRepaintPlan(runs, '999')
  assert.equal(plan.action, 'rerun')
  assert.equal(plan.action === 'rerun' ? plan.runId : undefined, 2)
})

test('#1904: an empty run list still plans nothing', () => {
  assert.equal(approvalLineRepaintPlan([], '999').action, 'none')
})

test('#1904: the live run is ignored when it is the current run, and the rest decide', () => {
  const runs = [
    APPROVAL_RUN({ id: 1, created_at: '2026-12-08T10:00:00Z', status: 'completed', conclusion: 'failure' }),
    APPROVAL_RUN({ id: 2, created_at: '2026-12-08T11:00:00Z', status: 'in_progress', conclusion: null }),
  ]
  const plan = approvalLineRepaintPlan(runs, '2')
  assert.equal(plan.action, 'rerun')
  assert.equal(plan.action === 'rerun' ? plan.runId : undefined, 1)
})

test('#1760 AC4: the comment job never re-runs the run that is itself', () => {
  assert.deepEqual(approvalLineRunsToRerun([APPROVAL_RUN({ id: 907 })], '907'), [])
  assert.equal(approvalLineRepaintPlan([APPROVAL_RUN({ id: 907 })], '907').action, 'none')
})

test('#1760 AC4: a third correction still repaints, because a person posts it', () => {
  // `MAX_REPAIR_ATTEMPT` bounds the automatic gate repair, where nothing human
  // stops the loop. Here every re-run is started by a comment, so applying the
  // cap would refuse the third correction of a row and leave the tip blocked —
  // the dead end the card exists to remove.
  const plan = approvalLineRepaintPlan([APPROVAL_RUN({ id: 908, run_attempt: 3 })], '999')
  assert.equal(plan.action, 'rerun')
})

test('#1760 AC4: the context names the workflow that owns the check', () => {
  assert.equal(APPROVAL_LINE_CONTEXT.context, 'approval-line')
  assert.equal(APPROVAL_LINE_CONTEXT.workflowName, 'Approval line')
  assert.equal(APPROVAL_LINE_CONTEXT.workflowPath, '.github/workflows/approval-line.yml')
})

// --- AC1/AC2: the workflow that wires them ----------------------------------

test('#1760 AC1: a comment starts the repaint job, on pull requests only, keyed on the issue', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'approval-line-comment.yml'), 'utf8')
  assert.match(workflow, /^on:\n {2}issue_comment:\n {4}types: \[created\]$/m)
  assert.ok(
    workflow.includes('github.event.issue.pull_request != null'),
    'a comment on a plain issue must not start the job',
  )
  assert.ok(
    workflow.includes(`contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)`),
    'a stranger\'s comment must not start an `actions: write` job',
  )
  assert.ok(
    workflow.includes('group: approval-line-comment-${{ github.event.issue.number }}'),
    'the concurrency group must key on the issue number; without it every comment collapses to one empty key',
  )
  assert.match(workflow, /cancel-in-progress: false/)
  assert.match(workflow, /permissions:\n {6}contents: read\n {6}pull-requests: read\n {6}actions: write/)
})

test('#1760 AC1: the workflow that owns approval-line still never runs on a comment', () => {
  // #1350: a check run started by `issue_comment` resolves against the default
  // branch, and a skipped job still publishes its check. Adding the trigger to
  // `approval-line.yml` would repaint `main`'s head instead of the pull request.
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'approval-line.yml'), 'utf8')
  assert.doesNotMatch(workflow, /^ {2}issue_comment:/m)
})

// --- The command the job runs ------------------------------------------------

interface Outcome {
  code: number
  stdout: string
  posts: string[]
  reads: string[]
}

async function runCommentJob(event: unknown, argv: string[] = ['--pr', '42']): Promise<Outcome> {
  const posts: string[] = []
  const reads: string[] = []
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    reads.push(`${request.method ?? 'GET'} ${url.pathname}${url.search}`)
    if (request.method !== 'GET') {
      posts.push(url.pathname)
      response.writeHead(204).end()
      return
    }
    if (url.pathname === '/repos/o/r/pulls/42') {
      json(response, 200, { number: 42, head: { sha: SHA } })
      return
    }
    if (url.pathname === '/repos/o/r/actions/runs') {
      json(response, 200, {
        total_count: 2,
        workflow_runs: [
          APPROVAL_RUN({ id: 901, run_attempt: 2, created_at: '2026-12-08T11:00:00Z' }),
          APPROVAL_RUN({ id: 900, created_at: '2026-12-08T10:00:00Z' }),
        ],
      })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-1760-'))
  writeFileSync(join(dir, 'event.json'), JSON.stringify(event))
  try {
    const result = await execFileAsync(process.execPath, [script, ...argv], {
      env: {
        PATH: process.env.PATH ?? '',
        GITHUB_TOKEN: 'x',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: server.url,
        GITHUB_EVENT_PATH: join(dir, 'event.json'),
      },
    })
    return { code: 0, stdout: result.stdout, posts, reads }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string }
    return { code: Number(failed.code ?? 1), stdout: String(failed.stdout ?? ''), posts, reads }
  } finally {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('#1760 AC4: a comment re-runs the newest Approval line run at the current head', async () => {
  const outcome = await runCommentJob({ issue: { number: 42, pull_request: {} }, comment: { body: 'row' } })
  assert.equal(outcome.code, 0, outcome.stdout)
  assert.deepEqual(outcome.posts, ['/repos/o/r/actions/runs/901/rerun'])
  assert.ok(outcome.reads.includes(`GET /repos/o/r/actions/runs?head_sha=${SHA}&per_page=100&page=1`), outcome.reads.join('\n'))
})

test('#1760 AC3: a comment on a plain issue exits 0 and writes nothing', async () => {
  // No `--pr`: the workflow's `if:` keeps a plain-issue comment from starting the
  // job, and a manual run of the same event has no pull request to repaint.
  const outcome = await runCommentJob({ issue: { number: 42 }, comment: { body: 'row' } }, [])
  assert.equal(outcome.code, 0, outcome.stdout)
  assert.deepEqual(outcome.posts, [])
})
