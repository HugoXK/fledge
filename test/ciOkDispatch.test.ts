import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { actorRefusal, headRefusal, runTarget, CI_WORKFLOW_PATH } from '../scripts/lib/ci-ok-dispatch.mjs'

// #1769: a red `ci-ok` under the current policy is final unless a maintainer asks
// for it again. The publisher only runs on `workflow_run`, so the manual entry is
// a `workflow_dispatch` on `ci-ok-publish.yml`; it names a head, refuses the
// heads a verdict would be evidence about nothing, and recomputes the rest from
// the default branch's gate. These cases pin the three refusals the card asks
// for, the run the verdict is computed from, and the actor gate.

const REPO = 'HugoXK/fledge'
const HEAD = 'aa11bb22cc33dd44ee55ff66aa77bb88cc99dd00'
const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function pull(over = {}) {
  return { number: 1718, state: 'open', head: { sha: HEAD, repo: { full_name: REPO } }, ...over }
}

function refusalOf(result: ReturnType<typeof runTarget>): string {
  return 'refusal' in result ? result.refusal : ''
}

function run(over = {}) {
  return {
    id: 47955201744,
    path: CI_WORKFLOW_PATH,
    status: 'completed',
    conclusion: 'success',
    run_started_at: '2026-12-08T10:00:00Z',
    ...over,
  }
}

test('#1769: the head must be a 40-character lowercase hex sha', () => {
  assert.match(headRefusal({ head: 'nope', repository: REPO, pulls: [pull()] }) ?? '', /40-character lowercase hex sha/)
  assert.match(headRefusal({ head: HEAD.toUpperCase(), repository: REPO, pulls: [pull()] }) ?? '', /40-character lowercase hex sha/)
  assert.match(headRefusal({ head: undefined, repository: REPO, pulls: [pull()] }) ?? '', /40-character lowercase hex sha/)
  assert.equal(headRefusal({ head: HEAD, repository: REPO, pulls: [pull()] }), null)
})

test('#1769: a head that is not an open pull request tip is refused with one line', () => {
  // No pull request names the sha at all: nothing is waiting to merge on it.
  assert.match(headRefusal({ head: HEAD, repository: REPO, pulls: [] }) ?? '', /not any pull request's tip/)

  // A closed pull request still names the sha; its head is no merge candidate.
  assert.match(
    headRefusal({ head: HEAD, repository: REPO, pulls: [pull({ state: 'closed' })] }) ?? '',
    /not the tip of an open pull request \(#1718 is closed\)/,
  )

  // A pull request that moved on names an older commit, not its tip.
  assert.match(
    headRefusal({ head: HEAD, repository: REPO, pulls: [pull({ head: { sha: 'ff'.repeat(20), repo: { full_name: REPO } } })] }) ?? '',
    /not any pull request's tip/,
  )
})

test('#1769: a fork head is refused rather than judged', () => {
  const fork = pull({ head: { sha: HEAD, repo: { full_name: 'someone/fledge' } } })
  const refusal = headRefusal({ head: HEAD, repository: REPO, pulls: [fork] })
  assert.match(refusal ?? '', /fork's branch \(someone\/fledge\)/)
  // A deleted fork names no repository at all; that is a fork head too.
  assert.match(headRefusal({ head: HEAD, repository: REPO, pulls: [pull({ head: { sha: HEAD, repo: null } })] }) ?? '', /fork's branch/)
})

test('#1769: a head whose CI run has not completed is refused, and no run at all is refused', () => {
  assert.match(
    refusalOf(runTarget({ head: HEAD, runs: [] })),
    /no CI workflow run exists at aa11bb22/,
  )
  assert.match(
    refusalOf(runTarget({ head: HEAD, runs: [run({ status: 'in_progress', conclusion: null })] })),
    /has not completed \(1 run\(s\), in_progress\)/,
  )
  // Only a cancelled run judged nothing: publishing from it would be a no-op.
  assert.match(
    refusalOf(runTarget({ head: HEAD, runs: [run({ conclusion: 'cancelled' })] })),
    new RegExp(`every CI run at ${HEAD} was cancelled`),
  )
})

test('#1769: the newest completed run that actually judged the head is the one recomputed', () => {
  const target = runTarget({
    head: HEAD,
    runs: [
      run({ id: 1, run_started_at: '2026-12-08T09:00:00Z' }),
      run({ id: 2, run_started_at: '2026-12-08T11:00:00Z' }),
      // A cancelled run is newer but judged nothing; it must not be chosen,
      // because `scripts/ci-ok-run.mjs` skips a cancelled run and the dispatch
      // would publish nothing on exactly the shape the card is about.
      run({ id: 3, conclusion: 'cancelled', run_started_at: '2026-12-08T12:00:00Z' }),
      // A run of another workflow at the same head is not CI and cannot judge it.
      run({ id: 4, path: '.github/workflows/pr-lint.yml', run_started_at: '2026-12-08T13:00:00Z' }),
    ],
  })
  assert.deepEqual(target, { runId: 2, superseded: true })

  // Nothing superseded: the same run the publisher would have judged.
  assert.deepEqual(runTarget({ head: HEAD, runs: [run({ id: 7 })] }), { runId: 7, superseded: false })
})

test('#1769: the actor gate passes the owner without a permission read and a maintainer on its permission', () => {
  assert.equal(actorRefusal({ actor: 'HugoXK', owner: 'HugoXK', permission: 'unreadable' }), null, 'the owner needs no API read')
  assert.equal(actorRefusal({ actor: 'SomeMaintainer', owner: 'HugoXK', permission: 'admin' }), null)
  assert.equal(actorRefusal({ actor: 'SomeMaintainer', owner: 'HugoXK', permission: 'maintain' }), null)
  assert.equal(actorRefusal({ actor: 'SomeMaintainer', owner: 'HugoXK', permission: 'write' }), null)
  assert.match(actorRefusal({ actor: 'Stranger', owner: 'HugoXK', permission: 'read' }) ?? '', /not a maintainer/)
  assert.match(actorRefusal({ actor: 'Stranger', owner: 'HugoXK', permission: '' }) ?? '', /permission: unreadable/)
  assert.match(actorRefusal({ actor: '', owner: 'HugoXK', permission: 'admin' }) ?? '', /names no actor/)
})

test('#1769: the publish workflow enters the recompute by dispatch and still restates its two permissions', () => {
  const workflow = read('.github/workflows/ci-ok-publish.yml')
  assert.match(workflow, /^on:\n {2}workflow_run:/m, 'the workflow_run entry stays')
  assert.match(workflow, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}head:\n {8}description: /m, 'a dispatch names the head it recomputes')
  assert.match(workflow, /^ {8}required: true$/m, 'the head input is required, so a dispatch cannot omit it')
  assert.match(workflow, /^ {6}checks: write$/m, 'publishing a check run needs checks: write')
  assert.match(workflow, /^ {6}contents: read$/m, 'the recompute writes no file: contents stay read')
  assert.match(workflow, /^ {4}if: github\.event_name == 'workflow_dispatch'$/m, 'the recompute job is the dispatch job')
  assert.match(workflow, /^ {4}if: github\.event_name == 'workflow_run'$/m, 'the existing job keeps answering finished runs only')
  assert.match(workflow, /node base\/scripts\/ci-ok-recompute\.mjs/, 'the recompute runs the default branch copy')
  assert.doesNotMatch(workflow, /node scripts\/ci-ok-recompute\.mjs/, 'the head copy of the recompute must never run')
})
