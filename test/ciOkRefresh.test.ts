import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { closurePolicyIdentity, jobsOf, policyIdentity, parsePolicyIdentity, refreshDecision, verdictJudged, verdictStartedAt } from '../scripts/lib/ci-ok-refresh.mjs'
import { importSpecifiers, moduleClosure } from '../scripts/lib/module-closure.mjs'
import { freshnessRefusal } from '../scripts/lib/ci-freshness.mjs'
import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'
import { checkRunPayload } from '../scripts/lib/ci-ok-run.mjs'

// #1116: a green `ci-ok` is a statement about the policy of the moment it was
// computed. Nothing recomputes it when the required set grows, so a merge can use
// a verdict that outlived its policy — and a head that renames `name: CI` never
// gets a publisher verdict at all (#1108 hole 2). The out-of-band scanner on
// `push: [main]` answers both: it enumerates open pull request heads and
// publishes a red `ci-ok` where the newest *published* verdict was computed under
// a different policy, or where a finished CI run has no published verdict at all.
//
// The fixture is the measured `#1016` shape: head `c5f7860b…` carries a green
// `ci-ok` computed when `mock-check` did not exist, and `mock-check` is required
// now.
//
// The tree the fixtures describe is the live one: `.github/workflows/ci.yml:808`
// still declares a job named `ci-ok`, so two check runs can carry that name after
// CI completes — the in-run aggregate (no policy line, no job list, and not
// evidence since #855) and the verdict `ci-ok-publish.yml` writes. That verdict
// comes in two shapes: the current one names its policy line, and the legacy one
// (`legacy()` below, measured on `#1138` head `389aee35…`) predates the line and
// carries only its job list. Both are verdicts; only the second is judged by the
// jobs it lists rather than by identity.

const GATE = '0123456789abcdef0123456789abcdef01234567'
// The required list as it stood when that verdict was computed: everything but
// `mock-check`, which reached `main` afterwards.
const BEFORE = REQUIRED_JOBS.filter((name) => name !== 'mock-check')

function identity(required = REQUIRED_JOBS, gateSha = GATE) {
  return policyIdentity({ required, gateSha })
}

function summaryOf(policy: { text: string }, required: string[] = REQUIRED_JOBS) {
  return [
    "Verdict computed from the default branch's copy of the gate, not from the pull request's `ci.yml` (run #134914778359).",
    '',
    policy.text,
    '',
    '```',
    ...required.map((name) => `${name}: success`),
    '```',
  ].join('\n')
}

/** A verdict published by `ci-ok-publish.yml`: it names the policy it used. */
function check(over = {}) {
  return {
    name: 'ci-ok',
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-11-18T15:31:14Z',
    output: { title: 'every required job passed (19 required)', summary: summaryOf(identity(BEFORE), BEFORE) },
    ...over,
  }
}

/**
 * The aggregate job in `.github/workflows/ci.yml`: a second producer of the same
 * check name, finished before the publisher, with no policy line (#855 removed
 * it as evidence; the publisher's verdict is the only verdict).
 */
function aggregate(over = {}) {
  return {
    name: 'ci-ok',
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-11-18T15:30:40Z',
    output: { title: 'ci-ok', summary: '' },
    ...over,
  }
}

/**
 * The legacy verdict shape, measured on `#1138` head `389aee35…` (`ci-ok` run
 * `136041728314`, "every required job passed (20 required)"): the publisher wrote
 * this before it named its policy, so it carries no `policy:` line — but it does
 * carry the job list it judged, which is what makes it a verdict and not the
 * aggregate.
 */
function legacy(over: { jobs?: string[]; conclusion?: string; completed_at?: string } = {}) {
  const jobs = over.jobs ?? [...REQUIRED_JOBS]
  return {
    name: 'ci-ok',
    status: 'completed',
    conclusion: over.conclusion ?? 'success',
    completed_at: over.completed_at ?? '2026-11-20T02:35:15Z',
    output: {
      title: `every required job passed (${String(jobs.length)} required)`,
      summary: [
        "Verdict computed from the default branch's copy of the gate, not from the pull request's `ci.yml` (run #44659002955).",
        '',
        '```',
        ...jobs.map((name) => `${name}: success`),
        '```',
      ].join('\n'),
    },
  }
}

test('#1116: the policy identity is the required list and the gate blob, and it round-trips', () => {
  const policy = identity()
  assert.match(policy.text, /^policy: required=[0-9a-f]{12} gate=0123456789abcdef0123456789abcdef01234567$/)
  assert.deepEqual(parsePolicyIdentity(policy.text), { requiredHash: policy.requiredHash, gateSha: GATE })
  // The same list in a different order is a different policy: order is the
  // publisher's own, and a reorder changes which job the reader sees first.
  const reordered = identity([...REQUIRED_JOBS].reverse())
  assert.notEqual(reordered.requiredHash, policy.requiredHash)
  // Adding a required job changes it; that is the whole point of the hash.
  assert.notEqual(identity([...REQUIRED_JOBS, 'extra-check']).requiredHash, policy.requiredHash)
  assert.equal(parsePolicyIdentity('no policy line here'), null)
})

test('#1116: a verdict computed before mock-check became required stops being satisfying', () => {
  const decision = refreshDecision({
    headSha: 'c5f7860b103f8fb2e43c0c323318db42e945f01f',
    policy: identity(),
    checks: [check()],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, true)
  assert.equal(decision.reason, 'stale-policy')
  assert.match(decision.detail, /mock-check/, 'the detail names the job the stale verdict never ran')
  assert.match(decision.detail, new RegExp(identity().requiredHash))
  assert.match(decision.detail, new RegExp(identity(BEFORE).requiredHash))
})

test('#1116: a legacy verdict that already lists every required job is current, so a legal head is not reddened', () => {
  // `#1138` head `389aee35…` as it stood when the scanner landed: the publisher
  // had written a 20-of-20 green before this branch added the policy line, and the
  // in-run aggregate sits beside it with an empty summary. Judging the missing line
  // as "no verdict" would redden a mergeable release pull request, permanently, and
  // a dummy commit is not an acceptable price for shipping this.
  const decision = refreshDecision({
    headSha: '389aee359241365b0a871dc40d8c1a6b689f84b1',
    policy: identity(),
    checks: [aggregate({ completed_at: '2026-11-20T02:34:48Z' }), legacy()],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, false, 'a legacy verdict that covers the current required set must not be recomputed')
  assert.equal(decision.reason, 'legacy-current')
  assert.match(decision.detail, /before the policy line existed/)
})

test('#1116: a legacy verdict missing a required job is the stale answer and names that job (#1016)', () => {
  // The issue's own example: head `c5f7860b…` carries the publisher's 19-job green
  // (`ci-ok` run `134914778359`, `every required job passed (19 required)`) and a
  // newer in-run aggregate. `mock-check` reached `main` afterwards, so the verdict
  // is stale — red is the right answer, and the reason has to say which job is
  // missing rather than call the whole thing unreadable.
  const decision = refreshDecision({
    headSha: 'c5f7860b103f8fb2e43c0c323318db42e945f01f',
    policy: identity(),
    checks: [aggregate({ completed_at: '2026-11-20T02:34:48Z' }), legacy({ jobs: BEFORE })],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, true)
  assert.equal(decision.reason, 'stale-policy')
  assert.match(decision.detail, /mock-check/, 'the detail names the job the legacy verdict never ran')
  // The counts move with REQUIRED_JOBS; the fixture is derived from it, so a new
  // required job must not turn this into a red herring about the sentence.
  assert.match(decision.detail, new RegExp(`lists ${String(BEFORE.length)} of the ${String(REQUIRED_JOBS.length)} jobs required now`))
  // The aggregate is newer than the verdict and still decides nothing: it lists no
  // job, so it cannot outrank the verdict it shadows.
  assert.equal(jobsOf(aggregate().output.summary).length, 0)
})

test('#1116: a verdict computed against the current policy stays green, with no red published', () => {
  const decision = refreshDecision({
    headSha: 'aa11bb22cc33dd44ee55ff66aa77bb88cc99dd00',
    policy: identity(),
    checks: [check({ output: { title: 'every required job passed (20 required)', summary: summaryOf(identity()) } })],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'current-policy')
})

test('#1116: the aggregate alone is not a verdict while the publisher is queued, so a legal head is left alone', () => {
  // The window the seat reproduced: CI has completed (so the aggregate exists)
  // and `ci-ok-publish.yml` has not written its verdict yet. The aggregate is the
  // newest `ci-ok`, but it names no policy and is not evidence, so judging it
  // would redden a head that is doing exactly the right thing.
  const decision = refreshDecision({
    headSha: '7c88dc7d19a6299bb7292a1a43c416c38fe9d86a',
    policy: identity(),
    checks: [aggregate()],
    ciCompleted: true,
    publisherPending: true,
  })
  assert.equal(decision.publish, false, 'no red may be published while the publisher run is queued or in progress')
  assert.equal(decision.reason, 'publisher-pending')
  assert.match(decision.detail, /queued or in progress/)
})

test('#1116: the aggregate is not a verdict, so a head the publisher never reaches is a missing verdict (#1108 hole 2)', () => {
  // The head renamed `name: CI`: `ci-ok-publish.yml` never matched it, no
  // publisher run is queued, and the only `ci-ok` is the in-run aggregate. That
  // is a missing verdict, not a head still warming up — and it is reachable at
  // the live tree rather than only after a `ci-ok-head` rename.
  const decision = refreshDecision({
    headSha: 'bb22cc33dd44ee55ff66aa77bb88cc99dd00ee11',
    policy: identity(),
    checks: [aggregate()],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, true)
  assert.equal(decision.reason, 'no-published-verdict')
  assert.match(decision.detail, /in-run aggregate/, 'the detail says why the ci-ok it found is not a verdict')
})

test('#1116: a head with no ci-ok at all and no pending publisher is the same missing verdict', () => {
  const decision = refreshDecision({
    headSha: 'bb22cc33dd44ee55ff66aa77bb88cc99dd00ee12',
    policy: identity(),
    checks: [],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, true)
  assert.equal(decision.reason, 'no-published-verdict')
})

test('#1116: a head whose CI has not finished yet is left alone', () => {
  const decision = refreshDecision({
    headSha: 'cc33dd44ee55ff66aa77bb88cc99dd00ee11ff22',
    policy: identity(),
    checks: [],
    ciCompleted: false,
    publisherPending: false,
  })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'awaiting-ci')
})

test('#1116: the newest verdict that names a policy is the one judged, not a newer aggregate', () => {
  // After a second CI run its aggregate can be newer than the verdict published
  // for the first run. Filtering by policy line keeps the comparison on the
  // evidence, so a current-policy verdict is not outranked by a policy-less one.
  const decision = refreshDecision({
    headSha: 'dd44ee55ff66aa77bb88cc99dd00ee11ff223344',
    policy: identity(),
    checks: [
      check({ completed_at: '2026-11-18T15:31:14Z', output: { title: 'current', summary: summaryOf(identity()) } }),
      aggregate({ completed_at: '2026-11-19T09:00:00Z' }),
    ],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'current-policy')
})

test('#1116: the scanner is idempotent: its own red already carries the current policy', () => {
  const decision = refreshDecision({
    headSha: 'ee55ff66aa77bb88cc99dd00ee11ff2233445566',
    policy: identity(),
    checks: [
      check({
        conclusion: 'failure',
        completed_at: '2026-11-19T12:00:00Z',
        output: { title: 'computed under a superseded required set', summary: summaryOf(identity()) },
      }),
    ],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(decision.publish, false)
  assert.equal(decision.reason, 'already-refreshed')
})

// #1769: a red verdict computed under the current policy is never re-examined —
// `already-refreshed` and nothing else, for ever. When the judged CI run is rerun
// and goes green, or cannot be rerun at all, the head can only escape by a new
// commit, which voids every review PASS and every Owner row bound to the sha. A
// maintainer-triggered dispatch asks for exactly one recomputation at that head;
// without the request the idempotence rule stands unchanged.
test('#1769: a dispatch asks for one recomputation of a red under the current policy', () => {
  const checked = [
    check({
      conclusion: 'failure',
      completed_at: '2026-12-08T16:00:00Z',
      output: { title: 'computed under the current policy and red', summary: summaryOf(identity()) },
    }),
  ]
  const red = { headSha: 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12', policy: identity(), checks: checked, ciCompleted: true, publisherPending: false }

  const requested = refreshDecision({ ...red, recomputeRequested: true })
  assert.equal(requested.publish, true, 'the dispatch must be able to ask for a recomputation of a current-policy red')
  assert.equal(requested.reason, 'recompute-requested')

  const idle = refreshDecision({ ...red, recomputeRequested: false })
  assert.equal(idle.publish, false, 'without a request the scanner keeps its idempotence')
  assert.equal(idle.reason, 'already-refreshed')
})

test('#1116: the publisher writes the policy it computed under, so a later change is a hash mismatch', () => {
  const result = { needs: {}, lines: ['lint: success'], problems: [], ok: true }
  const withPolicy = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 7, policy: identity() , runStartedAt: '2026-11-28T08:00:00Z', judgedBase: 'f'.repeat(40)})
  assert.match(withPolicy.output.summary, new RegExp(`^${identity().text}$`, 'm'))
  assert.deepEqual(parsePolicyIdentity(withPolicy.output.summary), { requiredHash: identity().requiredHash, gateSha: GATE })
  // A verdict that names no policy is still publishable (the field is optional for
  // the legacy producers), but the scanner does not treat it as a verdict.
  const withoutPolicy = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 8 , runStartedAt: '2026-11-28T08:00:00Z', judgedBase: 'f'.repeat(40)})
  assert.equal(parsePolicyIdentity(withoutPolicy.output.summary), null)
  assert.throws(() => checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 9, runStartedAt: '2026-11-28T08:00:00Z', judgedBase: 'f'.repeat(40), policy: { requiredHash: 'deadbeefcafe', gateSha: GATE, text: 'policy: nonsense' } }), /well-formed policy line/)
})

test('#1116: the scanner is out of band on push-to-main, least privilege, and runs the tested script', () => {
  const workflow = readFileSync('.github/workflows/ci-ok-refresh.yml', 'utf8')
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:/m)
  assert.doesNotMatch(workflow, /pull_request_target/)
  assert.match(workflow, /checks: write/)
  assert.match(workflow, /run: node scripts\/ci-ok-refresh\.mjs --repo \./)
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/, 'the gate is the default branch, never the pull request tree')
  // #1828: the anchor matters — `statuses: write` contains the characters
  // `uses:` and an unanchored pattern read that permission as an action ref.
  const unpinned = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].filter((match) => !/@[0-9a-f]{40}$/.test(match[1] ?? ''))
  assert.deepEqual(unpinned.map((match) => match[1]), [], 'every action is pinned to a full commit sha')

  const script = readFileSync('scripts/ci-ok-refresh.mjs', 'utf8')
  assert.match(script, /CI_WORKFLOW_PATH = '\.github\/workflows\/ci\.yml'/, 'the workflow is recognised by path, because its name is the head\'s to change')
  assert.match(script, /PUBLISH_WORKFLOW_PATH = '\.github\/workflows\/ci-ok-publish\.yml'/, 'the publisher is recognised by the same path rule')
  assert.match(script, /check-runs\?check_name=ci-ok/, 'the head is judged on its published ci-ok runs')
  assert.match(script, /publisherPending/, 'the sweep tells the decision whether a publisher run is in flight')
  assert.match(script, /method: 'POST', body: JSON\.stringify\(payload\)/, 'the sweep publishes the check run itself')
  // #1828: and the required context's second channel, through the one shared
  // path the verdict publisher uses — a red that only one channel carried could
  // stand beside a green the other channel still held.
  assert.match(script, /publishStatus\(\{/)
  assert.doesNotMatch(script, /\/statuses\/\$\{/, 'the sweep does not hand-roll the status POST')
  assert.doesNotMatch(script, /--force|git push|pulls\/\$\{[^}]*\}\/merge/, 'it must not push or merge')
})

// #1344 Security finding (comment 7251231628, and the Lead's terms): timing alone
// cannot carry the rule — an honest timestamp on an old tree must still refuse.
// Both sides are built through `checkRunPayload` (the real source of the fields),
// at the identical `started_at`, so dropping either the start or the base from the
// payload fails this test.
test('#1344: at the same judged start, an old base is refused and a base containing the gate change passes', () => {
  const gate = { commit: 'e'.repeat(40), at: '2026-11-28T08:03:27Z', path: '.github/workflows/ci.yml' }
  const judgedAt = '2026-11-28T09:00:00Z'
  const result = { needs: {}, lines: ['lint: success'], problems: [], ok: true }
  const oldBase = 'c'.repeat(40)
  const currentBase = 'd'.repeat(40)
  const contains = (ancestor: string, descendant: string) => ancestor === 'e'.repeat(40) && descendant === currentBase

  const oldRun = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 42, runStartedAt: judgedAt, judgedBase: oldBase })
  assert.equal(oldRun.started_at, judgedAt, 'the payload carries the judged run start, not the publish time')
  assert.deepEqual(verdictJudged(oldRun.output.summary), { startedAt: judgedAt, base: oldBase })
  assert.equal(
    freshnessRefusal({ checkName: 'ci-ok', startedAt: judgedAt, base: gate, judgedBase: oldBase, contains }),
    `freshness: ci-ok was judged against cccccccc, which does not contain the gate change eeeeeeee changed .github/workflows/ci.yml on 2026-11-28T08:03:27Z; refusing`,
  )

  // The attacker path Security named: `ci-ok-publish` re-run on the same old run
  // later. The verdict is re-dated at the check run, the judged start and base are
  // not, so the re-published verdict is still refused.
  const republished = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 42, runStartedAt: judgedAt, judgedBase: oldBase })
  assert.equal(republished.started_at, judgedAt)
  assert.deepEqual(verdictJudged(republished.output.summary), { startedAt: judgedAt, base: oldBase })

  // The same timestamp passes when the judged base contains the gate change.
  const currentRun = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 43, runStartedAt: judgedAt, judgedBase: currentBase })
  assert.deepEqual(verdictJudged(currentRun.output.summary), { startedAt: judgedAt, base: currentBase })
  assert.equal(
    freshnessRefusal({ checkName: 'ci-ok', startedAt: judgedAt, base: gate, judgedBase: currentBase, contains }),
    null,
    'the same timestamp is fresh only when the judged base contains the gate change',
  )

  // A run that started before the gate change is refused on the time alone.
  const early = checkRunPayload({ headSha: 'a'.repeat(40), result, runId: 44, runStartedAt: '2026-11-23T08:38:07Z', judgedBase: currentBase })
  assert.match(
    freshnessRefusal({ checkName: 'ci-ok', startedAt: '2026-11-23T08:38:07Z', base: gate, judgedBase: currentBase, contains }) ?? '',
    /^freshness: ci-ok started 2026-11-23T08:38:07Z, before eeeeeeee changed/,
  )
  assert.equal(verdictJudged(early.output.summary)?.base, currentBase)
})

test('#1344: a verdict with no judged start or no judged base cannot prove freshness', () => {
  const gate = { commit: 'e'.repeat(40), at: '2026-11-28T08:03:27Z', path: '.github/workflows/ci.yml' }
  assert.equal(verdictStartedAt('Verdict computed from the default branch, run #7.'), null)
  assert.equal(verdictJudged('Verdict computed from the default branch, run #7.'), null)
  assert.equal(
    freshnessRefusal({ checkName: 'ci-ok', startedAt: '2026-11-28T09:00:00Z', base: gate }),
    'freshness: ci-ok carries no judged base, so freshness cannot be proven; refusing',
  )
})

// #1767: the identity used to hash `scripts/ci-ok.mjs` alone — a file that imports
// nothing and decides nothing. A change to `gate-compare.mjs` changed what a
// verdict meant while the identity stayed byte-identical, so every open head kept
// a verdict labelled current and the refresh sweep republished nothing. These pin
// the closure the identity is now computed over, and the three modules that used
// to move it without moving the identity.

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function treeRead() {
  const cache = new Map<string, string>()
  const read = (path: string) => {
    const hit = cache.get(path)
    if (hit !== undefined) return hit
    const text = readFileSync(join(ROOT, path), 'utf8')
    cache.set(path, text)
    return text
  }
  return { read, cache }
}

test('#1767: the gate closure reaches every module a verdict is produced by, and nothing else', () => {
  const { read } = treeRead()
  const closure = moduleClosure({ read })
  for (const path of [
    'scripts/ci-ok-run.mjs',
    'scripts/ci-ok-refresh.mjs',
    'scripts/lib/gate-compare.mjs',
    'scripts/lib/ci-freshness.mjs',
    'scripts/lib/ciChanges.mjs',
    'scripts/lib/ci-ok-run.mjs',
    'scripts/ci-changes.mjs',
    'scripts/lib/module-closure.mjs',
  ]) {
    assert.ok(closure.includes(path), `${path} produces or decides a verdict and must be in the closure`)
  }
  assert.equal(closure.includes('docs/api.md'), false, 'a file the gate cannot load is not part of its identity')
  assert.equal(closure.includes('src/app.ts'), false)
  assert.deepEqual(closure, [...closure].sort(), 'the walk is reported in one order')
})

// The named import across lines is the shape the first version of the walk
// missed: `STATIC_FROM` refuses a newline between `import` and `from`, and
// `scripts/ci-ok-run.mjs:66` writes eight names that way. The second half is the
// guard against the tempting fix — widening the whole pattern to `[\s\S]` — which
// would join an unrelated `} from` to an earlier statement.
test('#1767: a named import across lines is an edge, and a stray `} from` is not', () => {
  assert.deepEqual(importSpecifiers("import {\n  a,\n  b,\n} from './a.mjs'\n"), ['./a.mjs'])
  assert.deepEqual(importSpecifiers("import def, { a } from './b.mjs'\n"), ['./b.mjs'])
  assert.deepEqual(importSpecifiers("import type { T } from './t.mjs'\n"), ['./t.mjs'])
  assert.deepEqual(importSpecifiers("import x from 'pkg'\nconst y = 1\n} from './stray.mjs'\n"), [], 'a later brace does not reach back across a specifier')
})

test('#1767: a change to verdict-producing code changes the policy identity, and a doc change does not', () => {
  const baseline = treeRead()
  const before = closurePolicyIdentity({ read: baseline.read }).gateSha

  for (const path of [
    'scripts/lib/gate-compare.mjs',
    'scripts/lib/ciChanges.mjs',
    'scripts/lib/ci-freshness.mjs',
    'scripts/ci-changes.mjs',
    'scripts/lib/ci-ok-run.mjs',
  ]) {
    const tree = treeRead()
    const original = tree.read(path)
    tree.cache.set(path, `${original}\n// a change to verdict-producing code\n`)
    const after = closurePolicyIdentity({ read: tree.read }).gateSha
    assert.notEqual(after, before, `editing ${path} must be a new policy`)
  }

  const unrelated = treeRead()
  unrelated.cache.set('docs/api.md', 'rewritten')
  assert.equal(closurePolicyIdentity({ read: unrelated.read }).gateSha, before, 'a file outside the closure is not a policy change')
})

test('#1767: a verdict published under the old closure is stale, and a red under the same closure is not republished', () => {
  const { read } = treeRead()
  const current = closurePolicyIdentity({ read })
  const older = policyIdentity({ required: REQUIRED_JOBS, gateSha: 'f'.repeat(40) })

  const stale = refreshDecision({
    headSha: 'c5f7860b103f8fb2e43c0c323318db42e945f01f',
    policy: current,
    checks: [check({ output: { title: 'every required job passed', summary: summaryOf(older) } })],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(stale.publish, true)
  assert.equal(stale.reason, 'stale-policy')
  assert.match(stale.detail, new RegExp(current.gateSha))

  const sameClosure = refreshDecision({
    headSha: 'c5f7860b103f8fb2e43c0c323318db42e945f01f',
    policy: current,
    checks: [check({ output: { title: 'every required job passed', summary: summaryOf(current) } })],
    ciCompleted: true,
    publisherPending: false,
  })
  assert.equal(sameClosure.publish, false, 'a verdict computed under this closure is current')
  assert.equal(sameClosure.reason, 'current-policy')
})
