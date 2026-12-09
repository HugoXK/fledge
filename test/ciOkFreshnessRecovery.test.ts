import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { freshnessPayload, freshnessRefusal, RECOVERY_PATHS, RECOVERY_SUMMARY } from '../scripts/lib/ci-freshness.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'
import { policyIdentity, refreshDecision } from '../scripts/lib/ci-ok-refresh.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'

// #1719: the refusal summary tells an operator which actions clear the red. It
// named three paths — a new push, a close/reopen, an empty commit — the policy
// paragraph in docs/autonomous-dev.md named the same three, and no test pinned
// any of them, so the sentence could drift from both the code and the docs
// without turning a run red (`grep -rn "close/reopen" test/` had 0 hits).
//
// What clears a red is not the sweep (it only publishes): it is a new `CI` run
// at the head, which `ci-ok-publish.yml` turns into a fresh verdict whose
// `Judge base` is the base current at that run (`range()` in
// `scripts/ci-ok-run.mjs` reads the pull request's base sha from the run
// payload). A push to a new head, a close/reopen at the same head and an empty
// commit all start such a run, so all three clear it and the sweep then skips
// the head as `current-policy`.

const GATE = '93307f5b7c2b0a5b9a4d3f2e1c0b9a8f7e6d5c4b'
const CURRENT_BASE = 'a'.repeat(40)
const OLD_HEAD = '1'.repeat(40)
const NEW_HEAD = '2'.repeat(40)
const GATE_CHANGE = { commit: GATE, at: '2026-11-24T14:45:35Z', path: 'test/archBoundaries.test.ts' }
const REFUSAL =
  'freshness: ci-ok started 2026-11-23T08:34:56Z, before 93307f5b changed test/archBoundaries.test.ts on 2026-11-24T14:45:35Z'

/** The three paths the summary and the policy paragraph must both name. */
const PATHS = ['a push to a new head', 'a close/reopen', 'an empty commit']

function currentPolicy() {
  return policyIdentity({ required: REQUIRED_JOBS, gateSha: GATE })
}

function staleVerdict(headSha = OLD_HEAD) {
  return {
    name: 'ci-ok',
    head_sha: headSha,
    status: 'completed',
    conclusion: 'failure',
    completed_at: '2026-12-01T00:05:00Z',
    output: freshnessPayload({
      headSha,
      policy: { text: `policy: required=${currentPolicy().requiredHash} gate=${GATE}` },
      refusal: REFUSAL,
    }).output,
  }
}

/** A green verdict as `ci-ok-publish.yml` writes it for a run at `headSha`. */
function greenVerdict({ headSha, runStartedAt, judgedBase, completedAt }: { headSha: string; runStartedAt: string; judgedBase: string; completedAt: string }) {
  const body = checkRunPayload({
    headSha,
    result: { needs: {}, ok: true, problems: [], lines: REQUIRED_JOBS.map((name) => `${name}: success`), seen: [] },
    runId: 47938436182,
    runStartedAt,
    judgedBase,
    required: REQUIRED_JOBS,
    policy: currentPolicy(),
  })
  return {
    name: body.name,
    head_sha: body.head_sha,
    status: body.status,
    conclusion: body.conclusion,
    completed_at: completedAt,
    output: body.output,
  }
}

function summaryOfFirstRed() {
  return staleVerdict().output.summary
}

/** The paragraph that states the policy rule, located by its first sentence. */
function docsParagraph() {
  const text = readFileSync(new URL('../docs/autonomous-dev.md', import.meta.url), 'utf8')
  const start = text.indexOf('A stale head is cleared')
  assert.ok(start >= 0, 'docs/autonomous-dev.md carries the recovery paragraph')
  const end = text.indexOf('\n\n', start)
  return text.slice(start, end === -1 ? undefined : end)
}

/** The activity types `ci.yml` runs on for a pull request; empty means the
 *  GitHub default set, which includes `reopened`. */
function pullRequestTypes() {
  const lines = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').split('\n')
  const start = lines.findIndex((line) => /^ {2}pull_request:/.test(line))
  assert.ok(start >= 0, 'ci.yml declares a pull_request trigger')
  assert.equal(String(lines[start]).replace('  pull_request:', '').trim(), '', 'the pull_request trigger is a block mapping')
  const types: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = String(lines[index])
    if (/^\S/.test(line) || /^ {2}\S/.test(line)) break
    const match = /^\s+types:\s*(.*)$/.exec(line)
    if (match === null) continue
    const rest = String(match[1]).trim()
    if (rest.startsWith('[')) {
      types.push(...rest.replace(/[[\]]/g, '').split(',').map((item) => item.trim()).filter((item) => item !== ''))
      continue
    }
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      const item = /^\s+-\s*(\S+)\s*$/.exec(String(lines[inner]))
      if (item === null) break
      types.push(String(item[1]))
    }
  }
  return types
}

test('the refusal summary names the three paths that clear it, and says an empty commit clears', () => {
  assert.deepEqual(RECOVERY_PATHS, PATHS, 'the exported path set is the decision this suite pins')
  const summary = summaryOfFirstRed()
  assert.equal(summary.split('\n').at(-1), RECOVERY_SUMMARY, 'the summary closes on the shared sentence')
  for (const path of PATHS) assert.ok(summary.includes(path), `the summary names ${path}`)
  assert.doesNotMatch(
    summary,
    /\bnot\b[^.\n]*empty commit/,
    'an empty commit is a push: the summary may not say it fails to clear',
  )
})

test('docs/autonomous-dev.md names the same three paths with the same polarity', () => {
  const paragraph = docsParagraph()
  for (const path of PATHS) assert.ok(paragraph.includes(path), `the policy paragraph names ${path}`)
  assert.doesNotMatch(paragraph, /\bnot\b[^.\n]*empty commit/, 'the paragraph may not say an empty commit fails to clear')
  assert.doesNotMatch(paragraph, /empty commit\s+does not clear/)
})

test('a push to a new head publishes a green ci-ok judged against a base that contains the gate commit', () => {
  const stale = staleVerdict()
  assert.equal(stale.conclusion, 'failure', 'the head starts red on the recorded stale shape')

  const green = greenVerdict({ headSha: NEW_HEAD, runStartedAt: '2026-12-05T00:00:00Z', judgedBase: CURRENT_BASE, completedAt: '2026-12-05T00:05:00Z' })
  assert.equal(green.conclusion, 'success')
  assert.match(green.output.summary, new RegExp(`Judged base ${CURRENT_BASE}`))

  assert.equal(
    freshnessRefusal({ startedAt: '2026-12-05T00:00:00Z', base: GATE_CHANGE, judgedBase: CURRENT_BASE, contains: () => true }),
    null,
    'the new run is after the gate change and its judged base contains the gate commit',
  )
  const decision = refreshDecision({ headSha: NEW_HEAD, policy: currentPolicy(), checks: [green], ciCompleted: true })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'current-policy', 'the sweep leaves a fresh green alone, so the red is cleared')
})

test('a close/reopen at the same head starts a run that the trigger list includes and clears the red', () => {
  const types = pullRequestTypes()
  assert.ok(
    types.length === 0 || types.includes('reopened'),
    `the pull_request trigger must include reopened (idx list: ${types.join(',') || 'default set'})`,
  )

  const green = greenVerdict({ headSha: OLD_HEAD, runStartedAt: '2026-12-05T00:00:00Z', judgedBase: CURRENT_BASE, completedAt: '2026-12-05T00:05:00Z' })
  assert.equal(
    freshnessRefusal({ startedAt: '2026-12-05T00:00:00Z', base: GATE_CHANGE, judgedBase: CURRENT_BASE, contains: () => true }),
    null,
    'a reopened run is judged at run time, so the same head gets a fresh base',
  )
  const decision = refreshDecision({ headSha: OLD_HEAD, policy: currentPolicy(), checks: [staleVerdict(), green], ciCompleted: true })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'current-policy', 'the newest verdict is the reopened run, and the sweep leaves it alone')
})

test('an empty commit is decided: it is a push, the verdict carries no tree, and the texts say so', () => {
  const green = greenVerdict({ headSha: NEW_HEAD, runStartedAt: '2026-12-05T00:00:00Z', judgedBase: CURRENT_BASE, completedAt: '2026-12-05T00:05:00Z' })
  // The freshness rule receives the run start, the base gate change and the
  // judged base — nothing that could tell an empty commit from any other push,
  // which is why the sentence must not claim it fails to clear.
  assert.equal('tree' in green, false)
  assert.equal('tree' in green.output, false)
  assert.equal(freshnessRefusal({ startedAt: '2026-12-05T00:00:00Z', base: GATE_CHANGE, judgedBase: CURRENT_BASE, contains: () => true }), null)
  assert.ok(summaryOfFirstRed().includes('an empty commit'), 'the summary decides the case explicitly')
  assert.ok(docsParagraph().includes('an empty commit'), 'the policy paragraph decides the same case')
})
