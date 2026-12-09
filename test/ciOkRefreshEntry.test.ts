import test from 'node:test'
import assert from 'node:assert/strict'

import { readFileSync } from 'node:fs'

import { judgedRefusal, recomputeVerdict, changesFromCompare, judgeableRuns, gatePathsSince } from '../scripts/ci-ok-refresh.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'
import { policyIdentity, refreshDecision } from '../scripts/lib/ci-ok-refresh.mjs'
import { allGateChanges, classifyChanges } from '../scripts/lib/ciChanges.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'

// The class this pins: an entrypoint that calls something it never imported.
// `main` on `d775f95` published no verdict because `scripts/ci-ok-refresh.mjs`
// called `verdictJudged(...)` while the import line did not name it — the lib had
// the export, so every lib-level suite stayed green and CI could not see the
// missing import. This test imports the entry itself and calls the decision the
// sweep calls, so the same defect fails here.

const GATE = { commit: 'e'.repeat(40), at: '2026-11-28T08:03:27Z', path: '.github/workflows/ci.yml' }
const RESULT = { needs: {}, lines: ['lint: success'], problems: [], ok: true }

function summaryOf(judgedBase: string, runStartedAt = '2026-11-28T09:00:00Z'): string {
  return checkRunPayload({ headSha: 'a'.repeat(40), result: RESULT, runId: 42, runStartedAt, judgedBase }).output.summary
}

test('the entrypoint imports the freshness decision it calls', () => {
  const oldBase = judgedRefusal({ summary: summaryOf('c'.repeat(40)), gate: GATE, contains: () => false })
  assert.match(oldBase ?? '', /which does not contain the gate change eeeeeeee/)

  const current = judgedRefusal({ summary: summaryOf('d'.repeat(40)), gate: GATE, contains: () => true })
  assert.equal(current, null, 'the same timestamp is fresh when the judged base contains the gate change')

  const missing = judgedRefusal({ summary: 'Verdict computed from the default branch, run #7.', gate: GATE, contains: () => true })
  assert.match(missing ?? '', /carries no judged run start and base/)
})

// Owner item 6 (2026-12-09): a head whose published verdict predates the base
// gate change is *recomputed* under the default branch's current gate instead of
// being reddened. A red at an unchanged head is permanent — every check run at the
// head sha counts, so the publisher's later green cannot retire it (#1763) — so
// the sweep publishes the conclusion it computes. When the run cannot be
// recomputed it keeps today's fail-closed refusal, and `stale-policy` is untouched.
const WORKFLOW = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
const POLICY = policyIdentity({ required: REQUIRED_JOBS, gateSha: 'e'.repeat(40) })
const BASE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)
// The gate inputs the sweep can re-apply: `ci.yml` is re-compared at the head sha
// (`compareGate`), and the rest of `GATE_PATHS` is logic this process runs from
// its own default-branch checkout. Two entries are not: see the arch test below.
const CI_WORKFLOW = '.github/workflows/ci.yml'
const ARCH_TEST = 'test/archBoundaries.test.ts'
const ARCH_MODULES = 'scripts/lib/arch-boundaries.mjs'

function jobsAll(): Array<Record<string, unknown>> {
  return REQUIRED_JOBS.map((name, index) => ({
    id: 1000 + index,
    name,
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-12-09T06:10:00Z',
  }))
}

// The job set a real `pull_request` run produces: every conditional job the diff
// does not reach comes back `skipped`. `jobsAll()` is a shape no run ever
// produces, and it is exactly why the all-true classifier bug stayed invisible.
function jobsSkipping(skipped: readonly string[]): Array<Record<string, unknown>> {
  const skip = new Set(skipped)
  return jobsAll().map((job) => (skip.has(String(job.name)) ? { ...job, conclusion: 'skipped' } : job))
}

// A src-only diff: `docker` still runs, because the image copies `src/`, so only
// the seven category jobs are skipped. A docs-only diff skips the three jobs
// bound to `source`, `docker`, and CodeQL as well.
const SOURCE_SKIPPED = ['visual', 'audit', 'restore-drill', 'action-pins', 'workflow-lint', 'reserved-contexts', 'deploy-check'] as const
const DOCS_SKIPPED = ['lint', 'typecheck', 'build', 'codeql-required', 'visual', 'docker', 'audit', 'restore-drill', 'action-pins', 'workflow-lint', 'reserved-contexts', 'deploy-check'] as const

const SOURCE_ONLY = classifyChanges(['src/jobs/enqueue.ts'])
const DOCS_ONLY = classifyChanges(['docs/api.md'])

function runOf(): Record<string, unknown> {
  return {
    id: 42,
    path: '.github/workflows/ci.yml',
    head_sha: HEAD,
    event: 'pull_request',
    status: 'completed',
    created_at: '2026-12-09T06:00:00Z',
    run_started_at: '2026-12-09T06:00:00Z',
    html_url: 'https://github.com/HugoXK/fledge/actions/runs/42',
    pull_requests: [{ base: { sha: BASE } }],
  }
}

test('a stale head is recomputed under the current gate rather than reddened', () => {
  const out = recomputeVerdict({ run: runOf(), jobs: jobsAll(), baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY, changes: SOURCE_ONLY, gatePaths: [CI_WORKFLOW] })
  assert.equal(out.refusal, null)
  assert.equal(out.payload?.conclusion, 'success', 'the recompute publishes the conclusion it computed, not a red')
  const summary = String(out.payload?.output.summary ?? '')
  assert.match(summary, new RegExp(`Judged base ${BASE}`), 'the verdict names the base it judged')
  assert.ok(summary.includes(POLICY.text), 'the recomputed verdict names the current policy')
})

// Review Lead's blocker: `allGateChanges()` reports every category as present,
// and the evaluator forgives a skipped conditional job only when its flag is
// false. On a real src-only run that turned eight skipped jobs into eight
// problems and made the green branch unreachable — the false-red class this step
// exists to remove. Both halves are pinned here so neither can regress quietly.
test('a src-only diff excuses the skipped conditional jobs and publishes green', () => {
  const out = recomputeVerdict({
    run: runOf(),
    jobs: jobsSkipping(SOURCE_SKIPPED),
    baseWorkflow: WORKFLOW,
    headWorkflow: WORKFLOW,
    policy: POLICY,
    changes: SOURCE_ONLY,
    gatePaths: [CI_WORKFLOW],
  })
  assert.equal(out.refusal, null)
  assert.equal(out.payload?.conclusion, 'success', 'the skipped jobs are inapplicable, not failed')
  const summary = String(out.payload?.output.summary ?? '')
  assert.ok(!summary.includes('required job did not succeed'), 'no skipped job is written as a failure')

  const guessed = recomputeVerdict({
    run: runOf(),
    jobs: jobsSkipping(SOURCE_SKIPPED),
    baseWorkflow: WORKFLOW,
    headWorkflow: WORKFLOW,
    policy: POLICY,
    changes: allGateChanges(),
    gatePaths: [CI_WORKFLOW],
  })
  assert.equal(guessed.payload?.conclusion, 'failure', 'the all-true guess is the red this fix removes')
  const guessedSummary = String(guessed.payload?.output.summary ?? '')
  assert.equal(
    (guessedSummary.match(/required job did not succeed/g) ?? []).length,
    SOURCE_SKIPPED.length,
    'every skipped job is written as a problem under the all-true classifier',
  )
})

test('a docs-only diff excuses the skipped source jobs too', () => {
  const out = recomputeVerdict({
    run: runOf(),
    jobs: jobsSkipping(DOCS_SKIPPED),
    baseWorkflow: WORKFLOW,
    headWorkflow: WORKFLOW,
    policy: POLICY,
    changes: DOCS_ONLY,
    gatePaths: [CI_WORKFLOW],
  })
  assert.equal(out.refusal, null)
  assert.equal(out.payload?.conclusion, 'success', 'a docs-only diff runs no source gate and that is not a red')
  assert.ok(!String(out.payload?.output.summary ?? '').includes('required job did not succeed'))
})

test('a run whose required jobs are unsettled keeps the refusal instead of inventing a verdict', () => {
  const jobs = jobsAll().map((job) => (job.name === 'test' ? { ...job, status: 'in_progress', conclusion: '' } : job))
  const out = recomputeVerdict({ run: runOf(), jobs, baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY, changes: SOURCE_ONLY, gatePaths: [CI_WORKFLOW] })
  assert.equal(out.payload, null, 'no payload is built for an unsettled run')
  assert.match(out.refusal ?? '', /unsettled required job\(s\): test/)
})

test('stale-policy still publishes its red: the #1116 guard is not weakened', () => {
  const oldPolicyVerdict = {
    name: 'ci-ok',
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-12-09T07:00:00Z',
    output: { summary: `policy: required=${'0'.repeat(12)} gate=${'d'.repeat(40)}` },
  }
  const decision = refreshDecision({ headSha: HEAD, policy: POLICY, checks: [oldPolicyVerdict], ciCompleted: true, publisherPending: false })
  assert.equal(decision.reason, 'stale-policy')
  assert.equal(decision.publish, true)
})

// The sweep has no checkout, so the diff comes from the compare API. If that read
// is missing, malformed or truncated, the categories are unknown — and a guess in
// either direction is wrong (all-true reddens skipped jobs, all-false turns gates
// off). The head keeps today's fail-closed refusal instead.
test('an unreadable compare keeps the refusal rather than guessing the categories', () => {
  assert.match(changesFromCompare(null).refusal ?? '', /served no diff/)
  assert.match(changesFromCompare({ files: 'nope' }).refusal ?? '', /served no file list/)
  assert.match(changesFromCompare({ files: [] }).refusal ?? '', /empty file list/)
  assert.match(changesFromCompare({ files: [{ filename: '' }] }).refusal ?? '', /without a path/)
  const truncated = { files: Array.from({ length: 300 }, (_, index) => ({ filename: `src/file-${String(index)}.ts` })) }
  assert.match(changesFromCompare(truncated).refusal ?? '', /truncates at 300/)

  const readable = changesFromCompare({ files: [{ filename: 'src/jobs/enqueue.ts' }] })
  assert.equal(readable.refusal, null)
  assert.deepEqual(readable.changes, SOURCE_ONLY, 'the compare list is classified by the shipped classifier')

  const noChanges = recomputeVerdict({ run: runOf(), jobs: jobsAll(), baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY, changes: null, gatePaths: [CI_WORKFLOW] })
  assert.equal(noChanges.payload, null, 'no verdict is published without a classified diff')
  assert.match(noChanges.refusal ?? '', /changed paths could not be classified/)
})

// Reviewer 1 at `6ca24f3a`: the arch ratchet is the one staleness cause this
// sweep cannot re-apply. `compareGate` compares `ci.yml`, and nothing this
// process runs reads `test/archBoundaries.test.ts` or the boundary list, so a
// base commit that tightens a boundary and a head whose old run never saw it
// recomputed to a *green* — a merge admitted by a gate that never ran. Every gate
// input touched between the run's own judged base and the default branch is
// therefore asked, and an unreappliable one keeps today's refusal.
test('a gate input this sweep cannot re-apply keeps the refusal instead of a green', () => {
  const base = { run: runOf(), jobs: jobsAll(), baseWorkflow: WORKFLOW, headWorkflow: WORKFLOW, policy: POLICY, changes: SOURCE_ONLY }

  for (const path of [ARCH_TEST, ARCH_MODULES]) {
    const refused = recomputeVerdict({ ...base, gatePaths: [path] })
    assert.equal(refused.payload, null, `no verdict is published for ${path}`)
    assert.match(refused.refusal ?? '', new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(refused.refusal ?? '', /cannot re-apply/)
  }

  // The ordering case: the base tightened the boundary first and touched `ci.yml`
  // afterwards. The newest gate commit names `ci.yml`, so a check of that one path
  // alone would recompute — the whole range is asked instead.
  const mixed = recomputeVerdict({ ...base, gatePaths: [ARCH_MODULES, CI_WORKFLOW] })
  assert.equal(mixed.payload, null, 'an arch change earlier in the range still keeps the refusal')

  // The reviewed half: a base change to the comparator *is* re-applied, because
  // this process runs `compareGate` from its own checkout, so it still recomputes.
  const comparator = recomputeVerdict({ ...base, gatePaths: [CI_WORKFLOW, 'scripts/lib/gate-compare.mjs'] })
  assert.equal(comparator.refusal, null)
  assert.equal(comparator.payload?.conclusion, 'success')

  const unreadable = recomputeVerdict({ ...base, gatePaths: null })
  assert.equal(unreadable.payload, null, 'an unread gate range publishes nothing')
  assert.match(unreadable.refusal ?? '', /gate inputs since the judged base could not be read/)
})

// The range read is the half that decides both cases above, so its parse is pinned
// here: every gate path in `<judgedBase>..HEAD`, a rename counts on both sides, a
// path outside `GATE_PATHS` is ignored, and an unreadable git throws instead of
// returning an empty list (an empty list would read as "recompute is safe").
test('the gate range names every gate input and an unreadable range throws', () => {
  const log = [
    'M\t.github/workflows/ci.yml',
    'M\ttest/archBoundaries.test.ts',
    'R100\tscripts/lib/old-boundaries.mjs\tscripts/lib/arch-boundaries.mjs',
    'M\tsrc/jobs/enqueue.ts',
  ].join('\n')
  const paths = gatePathsSince(BASE, () => ({ status: 0, stdout: log }))
  assert.deepEqual(
    paths.sort(),
    [CI_WORKFLOW, ARCH_TEST, ARCH_MODULES].sort(),
    'every gate input in the range is named, renames included',
  )
  assert.throws(() => gatePathsSince(BASE, () => ({ status: 128, stdout: '' })), /git log exited 128/)
})

// #1117: the publisher never judges a run GitHub cancelled. The sweep must not
// either — a recomputed verdict about a superseded run is a verdict about work the
// platform threw away, and on a busy head the cancelled run is often the newest.
test('a cancelled run is skipped rather than recomputed into a verdict', async () => {
  const older = { ...runOf(), id: 41, conclusion: 'success', created_at: '2026-12-09T05:00:00Z' }
  const newer = { ...runOf(), id: 43, conclusion: 'cancelled', created_at: '2026-12-09T07:00:00Z' }
  const picked = await judgeableRuns([older, newer])
  assert.deepEqual(picked.map((run) => run.id), [41], 'the cancelled run is superseded, not re-judged')

  const onlyCancelled = await judgeableRuns([newer])
  assert.equal(onlyCancelled.length, 0, 'with no judgeable run left the sweep refuses instead of publishing')

  const merged = { ...runOf(), id: 44, pull_requests: [], created_at: '2026-12-09T08:00:00Z' }
  const withMerged = await judgeableRuns([merged], async () => ({ number: 7, merged_at: '2026-12-09T08:01:00Z' }))
  assert.equal(withMerged.length, 0, 'a run whose base the merge removed has no candidate to judge')
})
