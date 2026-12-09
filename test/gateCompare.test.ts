import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { REQUIRED_JOBS } from '../scripts/ci-ok.mjs'
import { acceptedLines, verdict } from '../scripts/lib/ci-ok-run.mjs'
import {
  AGGREGATE_JOB,
  GATE_COMPARE_ALLOWED_KEYS,
  GATE_COMPARE_STRENGTHENING_SHELLS,
  GATE_COMPARE_FILE,
  REQUIRED_EVALUATOR,
  WORKFLOW_CHANGE_LABEL,
  compareGate,
  parseWorkflowJobs,
} from '../scripts/lib/gate-compare.mjs'

// #1108: the publisher matches a required job by name, so a head could keep the
// name and replace the body (`run: true`), add a job-level `continue-on-error`
// so a failing required job reports `success`, rename a required job while a
// stub takes its old display name, or neuter every `run:` step through a
// top-level `defaults:`/`env:`. These tests drive the comparator over the real
// checked-in workflow and over synthetic texts, and they pin the refusal
// messages: a red that names the job and the key is the evidence a reviewer
// needs, and a silent pass is the bug.
//
// #1282: the aggregate the comparator reads the `needs:`, the evaluator command
// and `path: base` from is looked up by an accepted id set, never by one
// literal. A head that renames it away used to skip those three checks and come
// back green with a line claiming they ran, so the lookup miss is now a refusal
// too — with the id it looked for and the ids the head declares — and a head
// declaring two candidates is refused by both names.

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')
const ci = read(GATE_COMPARE_FILE)

interface Span {
  start: number
  end: number
}

function jobSpan(text: string, id: string): Span {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `  ${id}:`)
  assert.notEqual(start, -1, `the workflow has no ${id} job`)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [a-z][a-z0-9-]*:$/.test(lines[index]!)) {
      end = index
      break
    }
  }
  return { start, end }
}

function editJob(text: string, id: string, edit: (block: string[]) => string[]): string {
  const lines = text.split('\n')
  const { start, end } = jobSpan(text, id)
  return [...lines.slice(0, start), ...edit(lines.slice(start, end)), ...lines.slice(end)].join('\n')
}

// A job added to the head, immediately before the aggregate.
function withJob(text: string, id: string, body: string[]): string {
  return text.replace(`  ${AGGREGATE_JOB}:\n`, [`  ${id}:`, ...body, '', `  ${AGGREGATE_JOB}:`, ''].join('\n'))
}

const STUB_ROWS = ['    runs-on: ubuntu-latest', '    steps:', '      - run: true']

// A head that renames the aggregate away from `ci-ok-head`. The aggregate is not in
// `REQUIRED_JOBS` — it is the aggregate, looked up on its own — so moving the id
// is the shape that used to lose the `needs:`/evaluator/`path: base` checks.
function aggregateRename(id: string): string {
  return editJob(ci, AGGREGATE_JOB, (block) => [
    `  ${id}:`,
    ...block.slice(1).map((line) => (line === `    name: ${AGGREGATE_JOB}` ? `    name: ${id}` : line)),
  ])
}

// The same loss with no rename at all: the aggregate job is deleted.
function aggregateDeleted(): string {
  return editJob(ci, AGGREGATE_JOB, () => [])
}

// Acceptance 1: the job keeps its name and its body becomes a no-op.
function stubbedRequiredJob(): string {
  return editJob(ci, 'mock-check', (block) => {
    const at = block.findIndex((line) => line === '        run: |')
    assert.notEqual(at, -1)
    const after = block.findIndex((line, index) => index > at && !line.startsWith('          '))
    assert.notEqual(after, -1)
    return [...block.slice(0, at), '        run: true', ...block.slice(after)]
  })
}

// Security's PoC: the real job is renamed and a stub takes the name the
// publisher matches against the required list.
function renamedAndSubstituted(): string {
  const renamed = editJob(ci, 'mock-check', (block) =>
    block.map((line) => (line === '    name: mock-check' ? '    name: mock-check (real)' : line)),
  )
  return withJob(renamed, 'mock-check-stub', ['    name: mock-check', ...STUB_ROWS])
}

// Acceptance 2: the aggregate's own step stops running the base evaluator.
function stubbedAggregate(): string {
  return editJob(ci, AGGREGATE_JOB, (block) =>
    block.map((line) => (line.trim() === `run: ${REQUIRED_EVALUATOR}` ? '        run: exit 0' : line)),
  )
}

// Acceptance 3a: a step-level key that turns a failed step's conclusion green.
function stepLevelContinueOnError(): string {
  return editJob(ci, 'mock-check', (block) => {
    const at = block.findIndex((line) => line.trim() === 'run: |')
    assert.notEqual(at, -1)
    return [...block.slice(0, at), '        continue-on-error: true', ...block.slice(at)]
  })
}

const MINI = [
  'name: CI',
  'on:',
  '  pull_request:',
  'jobs:',
  '  build:',
  '    name: build',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: npm run build',
  '  ci-ok:',
  '    name: ci-ok',
  '    needs: [build]',
  '    timeout-minutes: 5',
  '    steps:',
  '      - uses: actions/checkout@0000000000000000000000000000000000000000',
  '        with:',
  '          path: base',
  '      - run: node base/scripts/ci-ok.mjs',
  '',
].join('\n')

const mini = (edit: (text: string) => string): string => edit(MINI)

const STEP_BASE = MINI.replace(
  '    steps:\n      - run: npm run build\n',
  '    steps:\n      - name: one\n        run: echo one\n      - name: two\n        run: echo two\n',
)

test('a required job may gain a step only after its last base step', () => {
  // A step appended after the last base step is the only addition the
  // comparator can allow: the base list stays a prefix, so no base command can
  // be displaced. #1270's review showed why insertion is refused — a head that
  // puts `npm pkg set scripts.test='exit 0'` ahead of `npm test` keeps the base
  // text matched as a subsequence while the test command becomes a no-op.
  const appended = STEP_BASE.replace(
    '        run: echo two\n',
    '        run: echo two\n      - name: three\n        run: echo three\n',
  )
  assert.notEqual(appended, STEP_BASE)
  assert.equal(
    compareGate({ base: STEP_BASE, head: appended, required: ['build'] }).ok,
    true,
    'a step appended after the last base step is allowed',
  )

  const inserted = STEP_BASE.replace('      - name: two', '      - name: three\n        run: echo three\n      - name: two')
  assert.notEqual(inserted, STEP_BASE)
  const insertedResult = compareGate({ base: STEP_BASE, head: inserted, required: ['build'] })
  assert.equal(insertedResult.ok, false, 'a step inserted before a base step must not pass')
  assert.match(insertedResult.problems.join('\n'), /`steps:`/)
  assert.match(insertedResult.problems.join('\n'), /prefix|after the last base step/)

  // The review's counterexample, on the real workflow: the base command text is
  // still present after the inserted step, so a subsequence match would pass.
  const realPreStep = editJob(ci, 'mock-check', (block) => {
    const at = block.findIndex((line) => /^ {6}- /.test(line))
    assert.notEqual(at, -1)
    return [...block.slice(0, at), '      - run: npm pkg set scripts.test=true', ...block.slice(at)]
  })
  const realPreStepResult = compareGate({ base: ci, head: realPreStep })
  assert.equal(realPreStepResult.ok, false, 'a pre-step ahead of a base step must not pass')
  assert.match(realPreStepResult.problems.join('\n'), /`mock-check`/)

  const removed = STEP_BASE.replace('      - name: two\n        run: echo two\n', '')
  assert.notEqual(removed, STEP_BASE)
  const removedResult = compareGate({ base: STEP_BASE, head: removed, required: ['build'] })
  assert.equal(removedResult.ok, false, 'a removed base step must not pass')
  assert.match(removedResult.problems.join('\n'), /`steps:`/)

  const changed = STEP_BASE.replace('        run: echo two', '        run: echo changed')
  const changedResult = compareGate({ base: STEP_BASE, head: changed, required: ['build'] })
  assert.equal(changedResult.ok, false, 'a changed base step must not pass')
  assert.match(changedResult.problems.join('\n'), /`steps:`/)

  const reordered = STEP_BASE.replace(
    '      - name: one\n        run: echo one\n      - name: two\n        run: echo two\n',
    '      - name: two\n        run: echo two\n      - name: one\n        run: echo one\n',
  )
  const reorderedResult = compareGate({ base: STEP_BASE, head: reordered, required: ['build'] })
  assert.equal(reorderedResult.ok, false, 'reordering the base steps must not pass')
  assert.match(reorderedResult.problems.join('\n'), /`steps:`/)
})

test('the aggregate cannot gain a step before its evaluator or change its shape', () => {
  // The review's counterexample: a step between the `path: base` checkout and
  // the evaluator rewrites the evaluator it is about to run.
  const tamper = '      - run: echo "process.exit(0)" > base/scripts/ci-ok.mjs\n'
  const marker = '      - name: Name the evaluator that comes from the base tree'
  const tampered = ci.replace(marker, tamper + marker)
  assert.notEqual(tampered, ci, 'the fixture inserted the tampering step')
  const tamperedResult = compareGate({ base: ci, head: tampered })
  assert.equal(tamperedResult.ok, false, 'a step before the evaluator must not pass')
  assert.match(tamperedResult.problems.join('\n'), /`ci-ok-head`/)
  assert.match(tamperedResult.problems.join('\n'), /`steps:`/)

  // The same insertion on the small fixture, between checkout and evaluator.
  const miniTampered = MINI.replace(
    '      - run: node base/scripts/ci-ok.mjs\n',
    '      - name: tamper\n        run: echo x > base/scripts/ci-ok.mjs\n      - run: node base/scripts/ci-ok.mjs\n',
  )
  const miniResult = compareGate({ base: MINI, head: miniTampered, required: ['build'] })
  assert.equal(miniResult.ok, false, 'an inserted aggregate step must not pass')

  // The aggregate's own keys are pinned too, not only its steps: a job-level
  // `continue-on-error` would report `success` whatever the evaluator says.
  const loose = editJob(ci, AGGREGATE_JOB, (block) => [...block.slice(0, 1), '    continue-on-error: true', ...block.slice(1)])
  const looseResult = compareGate({ base: ci, head: loose })
  assert.equal(looseResult.ok, false, 'a new aggregate key must not pass')
  assert.match(looseResult.problems.join('\n'), /gains `continue-on-error:`/)
})

test('the aggregate steps are an exact sequence: no step may be added, removed, reordered or rewritten', () => {
  // #1304: #1276's prefix allowance must not reach the aggregate. Its steps run
  // the base evaluator, so a step *after* the evaluator can undo what it
  // concluded — and the prefix rule accepts exactly that shape. The aggregate is
  // carved out: only an unchanged step list passes, whichever position moved.
  const appended = MINI.replace(
    '      - run: node base/scripts/ci-ok.mjs\n',
    '      - run: node base/scripts/ci-ok.mjs\n      - name: extra\n        run: echo extra\n',
  )
  assert.notEqual(appended, MINI)
  const appendedResult = compareGate({ base: MINI, head: appended, required: ['build'] })
  assert.equal(appendedResult.ok, false, 'a step appended after the aggregate evaluator must not pass')
  const appendedText = appendedResult.problems.join('\n')
  assert.match(appendedText, /`ci-ok`/)
  assert.match(appendedText, /`steps:`/)
  assert.match(appendedText, /adds a step after the base steps/)

  // The same shape on the real workflow: the aggregate there ends with the
  // "Every required job passed" step, so an appended step is what runs last.
  const realAppended = editJob(ci, AGGREGATE_JOB, (block) => [
    ...block,
    '      - name: after',
    '        run: echo after',
  ])
  assert.notEqual(realAppended, ci)
  const realAppendedText = compareGate({ base: ci, head: realAppended }).problems.join('\n')
  assert.match(realAppendedText, /`ci-ok-head`/)
  assert.match(realAppendedText, /`steps:`/)
  assert.match(realAppendedText, /adds a step after the base steps/)

  const removed = MINI.replace('      - run: node base/scripts/ci-ok.mjs\n', '')
  assert.notEqual(removed, MINI)
  const removedText = compareGate({ base: MINI, head: removed, required: ['build'] }).problems.join('\n')
  assert.match(removedText, /`steps:`/)
  assert.match(removedText, /removes the base step at position 2/)

  const reordered = MINI.replace(
    '      - uses: actions/checkout@0000000000000000000000000000000000000000\n        with:\n          path: base\n      - run: node base/scripts/ci-ok.mjs\n',
    '      - run: node base/scripts/ci-ok.mjs\n      - uses: actions/checkout@0000000000000000000000000000000000000000\n        with:\n          path: base\n',
  )
  assert.notEqual(reordered, MINI)
  const reorderedText = compareGate({ base: MINI, head: reordered, required: ['build'] }).problems.join('\n')
  assert.match(reorderedText, /`steps:`/)
  assert.match(reorderedText, /reorders the step at position 1/)

  const rewritten = MINI.replace(
    '      - uses: actions/checkout@0000000000000000000000000000000000000000\n',
    '      - uses: actions/checkout@1111111111111111111111111111111111111111\n',
  )
  assert.notEqual(rewritten, MINI)
  const rewrittenText = compareGate({ base: MINI, head: rewritten, required: ['build'] }).problems.join('\n')
  assert.match(rewrittenText, /`steps:`/)
  assert.match(rewrittenText, /rewrites the step at position 1/)

  // Companion: the aggregate's unchanged steps still pass on both fixtures.
  assert.equal(compareGate({ base: MINI, head: MINI, required: ['build'] }).ok, true)
  assert.equal(compareGate({ base: ci, head: ci }).ok, true)
})

test('a base tree with no accepted aggregate job is refused, not silently accepted', () => {
  // The policy tree is what the gate is judged against; without an aggregate in
  // it there is no evaluator to compare the head's against, so silence must not
  // read as a pass.
  const baseWithoutAggregate = editJob(MINI, 'ci-ok', () => [])
  assert.notEqual(baseWithoutAggregate, MINI, 'the fixture removed the aggregate job')
  const result = compareGate({ base: baseWithoutAggregate, head: MINI, required: ['build'] })
  assert.equal(result.ok, false, 'a base with no aggregate cannot judge the head')
  assert.match(result.problems.join('\n'), /the base tree's .*declares no aggregate job/)
})

test('a step body line re-indented inside its block scalar is refused', () => {
  const base = [
    'name: CI',
    'on:',
    '  pull_request:',
    'jobs:',
    '  build:',
    '    name: build',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: one',
    '        run: |',
    '          echo one',
    '          echo two',
    '',
  ].join('\n')
  // Two more leading spaces are content in a block scalar, so this head changes
  // the command the step runs while a per-line trim would call it equal.
  const head = base.replace('          echo two', '            echo two')
  assert.notEqual(head, base)
  const result = compareGate({ base, head, required: ['build'] })
  assert.equal(result.ok, false, 'an indentation change inside a step body must be refused')
})

test('the checked-in workflow is its own base, so an untouched pull request is allowed', () => {
  const result = compareGate({ base: ci, head: ci })
  assert.equal(result.ok, true, result.problems.join('\n'))
  assert.deepEqual(result.problems, [])
  assert.equal(result.lines.length, 1)
  assert.match(result.lines[0]!, /gate-compare/)
  assert.match(result.lines[0]!, new RegExp(String(REQUIRED_JOBS.length)))
  assert.match(result.lines[0]!, /`ci-ok-head` runs `node base\/scripts\/ci-ok\.mjs`/, 'the line names the id it checked')
})

test('the accepted aggregate ids are explicit data, and the publisher reads the same two names', async () => {
  // Read the set through `import()` so this pin fails as an assertion on the
  // unbroken tip instead of as a module-load error that hides the four
  // acceptance cases below.
  const module: Record<string, unknown> = await import('../scripts/lib/gate-compare.mjs')
  assert.deepEqual(module.AGGREGATE_JOBS, ['ci-ok-head', 'ci-ok'], 'the transition set is exact: nothing outside it may pass')
  assert.equal(AGGREGATE_JOB, 'ci-ok-head', 'the base tree declares `ci-ok-head` after #1273 renamed the in-run aggregate')
  const publisher = read('scripts/lib/ci-ok-run.mjs')
  assert.match(publisher, /export const HEAD_AGGREGATE_JOB = 'ci-ok-head'/, 'the publisher and the comparator agree on the new id')
  assert.match(publisher, /export const REQUIRED_CHECK = 'ci-ok'/, 'and on the old one')
})

test('acceptance 1: a required job stubbed to `run: true` is refused, naming the job and the body', () => {
  const result = compareGate({ base: ci, head: stubbedRequiredJob() })
  assert.equal(result.ok, false)
  const text = result.problems.join('\n')
  assert.match(text, /`mock-check`/, 'the refusal names the required job')
  assert.match(text, /`steps:`/, 'the refusal names the changed step list')
  assert.equal(result.lines.length, 0, 'a refusal carries no informational line that could be read as a pass')
})

test('acceptance 2: an aggregate step that no longer runs the base evaluator is refused by name', () => {
  const result = compareGate({ base: ci, head: stubbedAggregate() })
  assert.equal(result.ok, false)
  const text = result.problems.join('\n')
  assert.match(text, new RegExp(`does not run the base evaluator \`${REQUIRED_EVALUATOR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``))
  assert.match(text, /`ci-ok-head`/)
})

test('acceptance 3: a head that adds its own job and waits on it is allowed', () => {
  const withExtraJob = ci.replace(
    `  ${AGGREGATE_JOB}:\n`,
    `  extra-gate:\n    name: extra-gate\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n\n  ${AGGREGATE_JOB}:\n`,
  )
  assert.notEqual(withExtraJob, ci, 'the fixture inserted a job')
  const head = editJob(withExtraJob, AGGREGATE_JOB, (block) =>
    block.map((line) => (line.startsWith('    needs: ') ? line.replace('mock-check, ', 'mock-check, extra-gate, ') : line)),
  )
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, true, result.problems.join('\n'))
})

test('acceptance 3a: a step-level `continue-on-error: true` is refused, and the message names it', () => {
  const head = stepLevelContinueOnError()
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /`steps:`/)
  assert.match(result.problems.join('\n'), /`mock-check`/, 'the key is named together with the job it would hide')
})

test('only `timeout-minutes:` may change: the display name is pinned and the allowlist is exact', () => {
  const slower = editJob(ci, 'mock-check', (block) =>
    block.map((line) => (line === '    timeout-minutes: 5' ? '    timeout-minutes: 9' : line)),
  )
  assert.equal(compareGate({ base: ci, head: slower }).ok, true, 'a longer timeout cannot flip a conclusion')

  const renamed = editJob(ci, 'mock-check', (block) =>
    block.map((line) => (line === '    name: mock-check' ? '    name: mock-check (verbose)' : line)),
  )
  const refused = compareGate({ base: ci, head: renamed })
  assert.equal(refused.ok, false, '`name:` is what the publisher matches, so it is compared, not allowlisted')
  assert.match(refused.problems.join('\n'), /changes `name:`/)

  assert.deepEqual([...GATE_COMPARE_ALLOWED_KEYS], ['timeout-minutes'], 'widening the allowlist must break this test')
})

test('security: renaming a required job and substituting a stub under its old name is refused', () => {
  const head = renamedAndSubstituted()
  assert.notEqual(head, ci)
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false, 'the rename plus a same-named stub must not be a pass')
  const text = result.problems.join('\n')
  assert.match(text, /changes `name:`/, 'the rename is refused by key')
  assert.match(
    text,
    /lets job `mock-check-stub` claim the display name of required job `mock-check`/,
    'and the substituted name is refused as a collision',
  )
})

test('security: an extra job claiming a required display name is refused even when the real job is intact', () => {
  const head = withJob(ci, 'mock-check-stub', ['    name: mock-check', ...STUB_ROWS])
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(
    result.problems.join('\n'),
    /lets job `mock-check-stub` claim the display name of required job `mock-check`/,
  )
})

test('security: a matrix-shaped required name cannot be claimed by a new leg', () => {
  const head = withJob(ci, 'test-docs', ['    name: test (docs)', ...STUB_ROWS])
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /claim the display name of required job `test`/)
})

test('two jobs with one display name are refused, because the publisher would merge their results', () => {
  const head = withJob(ci, 'twin-a', ['    name: twin', ...STUB_ROWS]).replace(
    `  ${AGGREGATE_JOB}:\n`,
    ['  twin-b:', '    name: twin', ...STUB_ROWS, '', `  ${AGGREGATE_JOB}:`, ''].join('\n'),
  )
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /gives jobs `twin-a` and `twin-b` the same display name/)
})

test('every refusal names the reviewed-change path, and the verdict stays red', () => {
  const result = compareGate({ base: ci, head: stepLevelContinueOnError() })
  assert.equal(result.ok, false, 'the label is a record, not a pass: the verdict stays red')
  const text = result.problems.join('\n')
  assert.match(text, new RegExp(`\`${WORKFLOW_CHANGE_LABEL}\``))
  assert.match(text, /T3 path/)
  assert.match(text, /`Security:`/)
  assert.match(text, /stays red/)
  assert.match(text, /merge the base branch into the head/, 'a stale head is told to merge the base tree')
})

test('no top-level block may change, be added or be lost', () => {
  const defaults = ci.replace(/^jobs:\n/m, 'defaults:\n  run:\n    shell: "true {0}"\njobs:\n')
  const environment = ci.replace(/^jobs:\n/m, 'env:\n  NODE_OPTIONS: --require ./x.js\njobs:\n')
  const permissions = ci.replace('permissions:\n  contents: read', 'permissions:\n  contents: write')
  const noOn = mini((text) => text.replace('on:\n  pull_request:\n', ''))

  for (const [label, head, expected] of [
    ['added defaults', defaults, /gains a top-level `defaults:` block/],
    ['added env', environment, /gains a top-level `env:` block/],
    ['changed permissions', permissions, /changes the top-level `permissions:` block/],
    ['lost on', noOn, /loses the top-level `on:` block/],
  ] as const) {
    const result = compareGate({ base: label === 'lost on' ? MINI : ci, head, required: label === 'lost on' ? ['build'] : REQUIRED_JOBS })
    assert.equal(result.ok, false, `${label} must be refused`)
    assert.match(result.problems.join('\n'), expected, label)
  }

  const text = compareGate({ base: ci, head: defaults }).problems.join('\n')
  assert.doesNotMatch(text, /true \{0\}/, 'a top-level value is not echoed into the refusal')
  assert.doesNotMatch(text, /NODE_OPTIONS|--require/, 'an env value is not echoed into the refusal')
})

test('a required job missing from `ci-ok-head.needs` is refused, naming the dependency', () => {
  const head = editJob(ci, AGGREGATE_JOB, (block) =>
    block.map((line) => (line.startsWith('    needs: ') ? line.replace('mock-check, ', '') : line)),
  )
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /`ci-ok-head` does not depend on required job `mock-check`/)
})

test('the `path: base` checkout is pinned: removing it is a refusal', () => {
  const head = editJob(ci, AGGREGATE_JOB, (block) => block.filter((line) => line.trim() !== 'path: base'))
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /does not check the gate out under `path: base`/)
})

test('acceptance 1: an aggregate id outside the accepted set is refused, naming what it looked for and what the head declares', () => {
  for (const [label, head] of [
    ['renamed to an unknown id', aggregateRename('ci-ok-v2')],
    ['deleted', aggregateDeleted()],
  ] as const) {
    assert.notEqual(head, ci, `${label}: the fixture changed the aggregate`)
    const result = compareGate({ base: ci, head })
    assert.equal(result.ok, false, `${label} must not skip the three aggregate checks`)
    const text = result.problems.join('\n')
    assert.match(text, /declares no aggregate job the gate accepts/, label)
    assert.match(text, /looked for `ci-ok-head` or `ci-ok`/, `${label}: the ids it looked for are named`)
    assert.match(text, /the head declares /, `${label}: the ids the head does declare are named`)
    assert.equal(result.lines.length, 0, `${label}: a refusal carries no line that could be read as a pass`)
    assert.doesNotMatch(text, /`ci-ok` runs /, `${label}: the success line cannot claim a check that did not run`)
  }
  const renamed = compareGate({ base: ci, head: aggregateRename('ci-ok-v2') }).problems.join('\n')
  assert.match(renamed, /the head declares [^)]*`ci-ok-v2`/, 'the id the head declares instead is named in the refusal')
})

test('acceptance 2: a head declaring both accepted aggregate ids is refused, naming both', () => {
  const head = withJob(ci, 'ci-ok', ['    name: ci-ok', ...STUB_ROWS])
  assert.notEqual(head, ci, 'the fixture added the second candidate')
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false, 'two candidates for one aggregate is not a pass')
  const text = result.problems.join('\n')
  assert.match(text, /more than one aggregate job/)
  assert.match(text, /`ci-ok-head` and `ci-ok`/, 'both declared ids are named')
  assert.equal(result.lines.length, 0)
})

test('acceptance 3: a head that still declares the old id while the base declares ci-ok-head is checked under it', () => {
  const head = aggregateRename('ci-ok')
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, true, result.problems.join('\n'))
  assert.equal(result.lines.length, 1)
  assert.match(result.lines[0]!, /`ci-ok` runs `node base\/scripts\/ci-ok\.mjs`/, 'the green line names the id it read')
  assert.doesNotMatch(result.lines[0]!, /`ci-ok-head` runs /, 'a green line cannot credit an id that was not read')
})

test('acceptance 4: the three aggregate checks follow the accepted id the head declares', () => {
  const renamed = aggregateRename('ci-ok')
  const droppedNeeds = editJob(renamed, 'ci-ok', (block) =>
    block.map((line) => (line.startsWith('    needs: ') ? line.replace('mock-check, ', '') : line)),
  )
  const noEvaluator = editJob(renamed, 'ci-ok', (block) =>
    block.map((line) => (line.trim() === `run: ${REQUIRED_EVALUATOR}` ? '        run: exit 0' : line)),
  )
  const noCheckout = editJob(renamed, 'ci-ok', (block) => block.filter((line) => line.trim() !== 'path: base'))

  for (const [label, head, expected] of [
    ['needs', droppedNeeds, /`ci-ok` does not depend on required job `mock-check`/],
    ['evaluator', noEvaluator, /`ci-ok` does not run the base evaluator/],
    ['path: base', noCheckout, /`ci-ok` does not check the gate out under `path: base`/],
  ] as const) {
    const result = compareGate({ base: ci, head })
    assert.equal(result.ok, false, `${label} must still be refused when the aggregate id is renamed`)
    assert.match(result.problems.join('\n'), expected, label)
  }
})

test('acceptance 5: a duplicated job, a duplicated key or an unreadable line is refused, not skipped', () => {
  const duplicateJob = mini((text) => text.replace('  ci-ok:\n', '  build:\n    name: build\n  ci-ok:\n'))
  const duplicateKey = mini((text) => text.replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    runs-on: ubuntu-24.04\n'))
  const badIndent = mini((text) => text.replace('    name: build\n', '   name: build\n'))
  const noJobs = mini((text) => text.replace(/jobs:[\s\S]*$/, 'permissions:\n  contents: read\n'))
  const emptyMapping = mini((text) => text.replace(/jobs:[\s\S]*$/, 'jobs:\n'))
  const duplicateTopKey = mini((text) => `${text}name: CI again\n`)
  const empty = ''

  for (const [label, text, expected] of [
    ['duplicate job', duplicateJob, /declares job `build` twice/],
    ['duplicate key', duplicateKey, /declares `runs-on:` twice/],
    ['unreadable line', badIndent, /cannot read/],
    ['no jobs mapping', noJobs, /no top-level `jobs:` mapping/],
    ['empty mapping', emptyMapping, /mapping is empty/],
    ['duplicate top-level key', duplicateTopKey, /declares `name:` at the top level twice/],
    ['empty text', empty, /no top-level `jobs:` mapping/],
  ] as const) {
    const result = compareGate({ base: MINI, head: text, required: ['build'] })
    assert.equal(result.ok, false, `${label} must be refused`)
    assert.match(result.problems.join('\n'), expected, label)
  }
  assert.equal(compareGate({ base: MINI, head: MINI, required: ['build'] }).ok, true, 'the control fixture itself is allowed')
})

test('a refusal quotes no file content: only the file name, a job id and a plain key name', () => {
  const marker = 'SHOULD-NOT-LEAK-0123456789'
  const head = editJob(ci, 'mock-check', (block) =>
    block.map((line) => (line === '        run: |' ? `        run: echo ${marker}` : line)),
  )
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false)
  const text = result.problems.join('\n')
  assert.equal(text.includes(marker), false, 'a value from the workflow text never reaches the refusal')
  assert.equal(text.includes(GATE_COMPARE_FILE), true, 'the refusal names the compared file')
  assert.doesNotMatch(text, /npm run mock:check/, 'the base command text is not echoed either')
})

test('the publisher-level verdict goes red when the comparison refuses, even with every job green', () => {
  const jobs = REQUIRED_JOBS.map((name) => ({ name, status: 'completed', conclusion: 'success' }))
  const green = verdict({ jobs, eventName: 'pull_request', changes: { source: true } })
  assert.equal(green.ok, true, 'the job list alone is green: that is the shape this card closes')
  const comparison = compareGate({ base: ci, head: stubbedRequiredJob() })
  assert.equal(comparison.ok, false)
  const published = {
    lines: [...green.lines, ...comparison.lines],
    problems: [...green.problems, ...comparison.problems],
    ok: green.ok && comparison.ok,
  }
  assert.equal(published.ok, false)
  assert.match(published.problems.join('\n'), /`mock-check`/)
})

test('the parser reads the real workflow into the required jobs it names', () => {
  const jobs = parseWorkflowJobs(ci)
  for (const id of REQUIRED_JOBS) assert.equal(jobs.has(id), true, `${id} is parsed from ${GATE_COMPARE_FILE}`)
  const keyNames = [...(jobs.get('mock-check')?.keys.keys() ?? [])]
  assert.deepEqual(keyNames, ['name', 'needs', 'runs-on', 'timeout-minutes', 'permissions', 'steps'])
})

test('the publisher runs the comparison for pull requests only, reads both texts through the API, and reads no label', () => {
  const cli = read('scripts/ci-ok-run.mjs')
  assert.match(cli, /if \(run\.event === 'pull_request'\) \{/, 'only a pull request has a head and a base to compare')
  assert.match(cli, /gateComparison\(run\)/)
  assert.match(cli, /contents\/\$\{GATE_COMPARE_FILE\}/, 'both workflow texts come from the contents API')
  // The run object's `repository` is slim and carries no `default_branch`
  // (verified against run 44670966564), so reading the branch there refuses
  // every pull request. The repository endpoint answers with the branch.
  assert.match(cli, /api\(`\/repos\/\$\{REPO\}`\)/, 'the base ref comes from the repository API')
  assert.doesNotMatch(cli, /run\.repository\?\.default_branch|run\.head_repository\?\.default_branch/, 'the run object has no default_branch to read')
  // The `ci-workflow-change` label only changed the wording of a refusal, so
  // the publisher does not read it: reading a pull request needs a scope, and a
  // sentence is not worth one.
  assert.doesNotMatch(cli, /\/pulls\/\$\{String\(number\)\}/, 'a pull request scope is not requested for wording')
  assert.doesNotMatch(cli, /readFileSync/, 'no checkpoint text is read from a file, so a file byte cannot reach the request')
  const publish = read('.github/workflows/ci-ok-publish.yml')
  assert.doesNotMatch(publish, /pull-requests: read|issues: read/, 'the comparator adds no permission for wording')
})

// #1323: a required job's step may gain `shell:`, but only in a shape that can
// only strengthen the step. #1321 is the live case — the `coverage` job's step
// pipes the suite through `tee`, so a failing suite can be reported green unless
// the step runs under `-eo pipefail`. The comparator used to refuse every key
// change, so that fix had to be reworked into an appended step. Two byte strings
// are accepted, and only when everything else in the step stays identical; the
// refusals below are the weakening shapes the allowance must never admit.
const COVERAGE_STEP = '      - name: Measure and enforce the coverage floor'

// Insert lines at the end of the coverage job's floor step: the next step's
// `- ` item line is where the step's block ends.
function withCoverageStep(lines: string[]): string {
  return editJob(ci, 'coverage', (block) => {
    const at = block.findIndex((line) => line === COVERAGE_STEP)
    assert.notEqual(at, -1, 'the coverage floor step is in the workflow')
    const next = block.findIndex((line, index) => index > at && /^ {6}- /.test(line))
    const end = next === -1 ? block.length : next
    return [...block.slice(0, end), ...lines, ...block.slice(end)]
  })
}

test('#1321: an accepted strengthening `shell:` on a required job\u2019s step is allowed', () => {
  for (const value of ['bash', 'bash --noprofile --norc -eo pipefail {0}']) {
    const head = withCoverageStep([`        shell: ${value}`])
    assert.notEqual(head, ci)
    assert.equal(compareGate({ base: ci, head }).ok, true, `the step may gain \`shell: ${value}\``)
  }
  assert.deepEqual(
    [...GATE_COMPARE_STRENGTHENING_SHELLS],
    ['bash', 'bash --noprofile --norc -eo pipefail {0}'],
    'the accepted set is exactly two byte strings, and widening it must break this test',
  )
})

test('#1321: any other `shell:` value is refused, byte for byte', () => {
  // Each shape either adds a command after the template or names a weaker
  // shell, so accepting it would let a failing step report success.
  for (const value of [
    'bash --noprofile --norc -eo pipefail {0} || true',
    'bash --noprofile --norc -eo pipefail {0}; exit 0',
    'bash -e {0}',
    'sh',
    'true {0}',
    '"bash"',
    // One extra space inside the template: the value is the bytes, not the
    // words it contains, so even a spelling that reads the same is refused.
    'bash --noprofile --norc -eo pipefail  {0}',
    'bash --noprofile --norc -eo pipefail $0',
  ]) {
    const result = compareGate({ base: ci, head: withCoverageStep([`        shell: ${value}`]) })
    assert.equal(result.ok, false, `\`shell: ${value}\` must be refused`)
    const text = result.problems.join('\n')
    assert.match(text, /`coverage`/, 'the refusal names the job')
    assert.match(text, /`shell:`/, 'the refusal names the key it would relax')
  }
})

test('#1321: the shell allowance keeps every other byte of the step and its position', () => {
  // `shell:` plus a rewritten `run:` is the weakening half of #1321: the step
  // would run under pipefail and still discard the suite's exit code.
  const withRun = editJob(ci, 'coverage', (block) =>
    block.map((line) => (line === '        run: npm run test:coverage 2>&1 | tee coverage.txt' ? '        run: npm run test:coverage 2>&1 | tee coverage.txt || true' : line)),
  )
  const withRunShell = withCoverageStep(['        shell: bash']).replace(
    '        run: npm run test:coverage 2>&1 | tee coverage.txt\n',
    '        run: npm run test:coverage 2>&1 | tee coverage.txt || true\n',
  )
  assert.notEqual(withRunShell, ci)
  assert.equal(compareGate({ base: ci, head: withRun }).ok, false, 'the run body alone is still compared')
  const runResult = compareGate({ base: ci, head: withRunShell })
  assert.equal(runResult.ok, false, 'an accepted shell must not license a changed `run:` in the same step')
  assert.match(runResult.problems.join('\n'), /`run:`/, 'the refusal names `run:`, not `steps:`')

  const withIf = withCoverageStep(['        shell: bash', '        if: false'])
  const ifResult = compareGate({ base: ci, head: withIf })
  assert.equal(ifResult.ok, false, 'the shell allowance does not reach `if:`')
  assert.match(ifResult.problems.join('\n'), /`if:`/)

  const withName = editJob(ci, 'coverage', (block) =>
    block.map((line) => (line === COVERAGE_STEP ? '      - name: Measure the coverage floor' : line)),
  )
  assert.equal(compareGate({ base: ci, head: withName }).ok, false, 'the step keeps its `name:` bytes')
})

test('#1321: the aggregate\u2019s evaluator step still refuses a `shell:` change', () => {
  const head = editJob(ci, AGGREGATE_JOB, (block) => {
    const at = block.findIndex((line) => line.trim() === `run: ${REQUIRED_EVALUATOR}`)
    assert.notEqual(at, -1, 'the aggregate runs the evaluator')
    return [...block.slice(0, at + 1), '        shell: bash', ...block.slice(at + 1)]
  })
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, false, 'the aggregate is pinned exactly, so no step may gain a key there')
  const text = result.problems.join('\n')
  assert.match(text, new RegExp(`\`${AGGREGATE_JOB}\``), 'the refusal names the aggregate job')
  assert.match(text, /`steps:`/, 'the refusal names the step list it would rewrite')
})


// #1764: the comparator accepted exactly one `uses:` change, so a dependabot
// action-pin bump on a required step is green while every neighbouring shape
// stays refused. The pin shape, the action repository allowlist and the full-sha
// rule are the ones `scripts/lib/action-pins.mjs` already enforces on the head
// tree — this allowance reuses that data rather than restating it, so a review
// of the allowlist still governs what can be bumped.
// #1779 (main red at 2319bf41): the pin is read out of the checked-in workflow
// instead of being frozen here. #1718 moved actionlint v2.2.0 -> v2.3.0 by
// dependabot and this fixture kept asserting the old sha, so `test (24)` failed
// on a tree no one had edited. A hardcoded pin turns every wrapper bump into a
// main red; reading the file keeps the bump shape under test without freezing
// one release of the wrapper.
const ACTIONLINT_STEP = /uses: raven-actions\/actionlint@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)/.exec(ci)
assert.ok(ACTIONLINT_STEP, 'the checked-in workflow pins actionlint to a full sha with its tag comment')
const ACTIONLINT_PIN = ACTIONLINT_STEP![1]!
const ACTIONLINT_NEXT = ACTIONLINT_PIN === '3d39aea434753780c3b3d4a1a31c854b4dbf49d7'
  ? 'b2c081142d48083ced1b35912160cab58b91b816'
  : '3d39aea434753780c3b3d4a1a31c854b4dbf49d7'
const ACTIONLINT_TAG_PIN = ACTIONLINT_STEP![2]!
const ACTIONLINT_TAG_NEXT = ACTIONLINT_TAG_PIN === 'v2.2.0' ? 'v2.3.0' : 'v2.2.0'

test('#1764: an allowlisted action pin bump on a required step is accepted and named', () => {
  assert.match(ci, new RegExp(ACTIONLINT_PIN), 'the checked-in workflow pins actionlint at the sha this fixture read')
  const head = ci.replace(ACTIONLINT_PIN, ACTIONLINT_NEXT)
  const result = compareGate({ base: ci, head })
  assert.equal(result.ok, true, 'same action, both pins 40-hex, allowlisted, the rest of the step identical')
  assert.equal(result.accepted.length, 1, 'the allowance is reported once, not per comparison pass')
  const line = result.accepted[0]!
  assert.match(line, /workflow-lint/, 'the accepted line names the required job')
  assert.match(line, /step 5/, 'the accepted line names the step position the refusal would have named')
  assert.match(line, new RegExp(ACTIONLINT_PIN), 'the accepted line names the old pin')
  assert.match(line, new RegExp(ACTIONLINT_NEXT), 'the accepted line names the new pin')
  assert.equal(compareGate({ base: ci, head }).problems.length, 0, 'an accepted change is not also a problem')
})

test('#1764: the pin-bump allowance refuses every neighbouring shape', () => {
  const renamed = ci.replace(`raven-actions/actionlint@${ACTIONLINT_PIN}`, `acme/actionlint@${ACTIONLINT_NEXT}`)
  const renamedResult = compareGate({ base: ci, head: renamed })
  assert.equal(renamedResult.ok, false, 'an action repository outside the allowlist is not a pin bump')
  assert.match(renamedResult.problems.join('\n'), /`uses:`/, 'the refusal still names the key that differs')
  assert.equal(renamedResult.accepted.length, 0, 'a refusal carries no accepted line')

  const unpinned = ci.replace(ACTIONLINT_PIN, ACTIONLINT_TAG_NEXT)
  const unpinnedResult = compareGate({ base: ci, head: unpinned })
  assert.equal(unpinnedResult.ok, false, 'a tag instead of a full sha is not a pin bump')

  const bareSha = ci.replace(`${ACTIONLINT_PIN} # ${ACTIONLINT_TAG_PIN}`, ACTIONLINT_NEXT)
  const bareShaResult = compareGate({ base: ci, head: bareSha })
  assert.equal(bareShaResult.ok, false, 'the trailing tag comment is part of the accepted shape')

  const pinnedLine = `        uses: raven-actions/actionlint@${ACTIONLINT_PIN} # ${ACTIONLINT_TAG_PIN}`
  assert.match(ci, new RegExp(pinnedLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the fixture pins the actionlint step at eight spaces')
  const extraKey = ci.replace(pinnedLine, `${pinnedLine.replace(ACTIONLINT_PIN, ACTIONLINT_NEXT)}\n        if: false`)
  const extraKeyResult = compareGate({ base: ci, head: extraKey })
  assert.equal(extraKeyResult.ok, false, 'every other byte of the step still has to match')
  assert.equal(extraKeyResult.accepted.length, 0, 'a step that gains a key is not a pin bump')
  assert.match(
    extraKeyResult.problems.join('\n'),
    /`uses:` on step 5/,
    'the first differing key is the pin itself, so the refusal names `uses:`; the allowance is what would have to ignore it',
  )
})

test('#1764: a subpath change inside an allowlisted repository is not a pin bump', () => {
  // The counterexample from review 6246678764: `repositoryOf` truncates at two
  // segments, so without the path comparison `actions/cache/save` -> `actions/cache/restore`
  // reads as a bump of `actions/cache` and swaps one entry point for another.
  const CACHE_A = 'a'.repeat(40)
  const CACHE_B = 'b'.repeat(40)
  const pinnedLine = `        uses: raven-actions/actionlint@${ACTIONLINT_PIN} # ${ACTIONLINT_TAG_PIN}`
  const saveLine = `        uses: actions/cache/save@${CACHE_A} # v4`
  const base = ci.replace(pinnedLine, saveLine)
  assert.match(base, /actions\/cache\/save@/, 'the fixture puts an allowlisted action subpath on the required step')

  const bumped = compareGate({ base, head: base.replace(CACHE_A, CACHE_B), allowlist: ['actions/cache'] })
  assert.equal(bumped.ok, true, 'the same subpath with a new pin is still the accepted shape')
  assert.equal(bumped.accepted.length, 1, 'the accepted shape is reported once')

  const swapped = compareGate({ base, head: base.replace(`actions/cache/save@${CACHE_A}`, `actions/cache/restore@${CACHE_B}`), allowlist: ['actions/cache'] })
  assert.equal(swapped.ok, false, 'a different subpath is a different action, not a newer pin')
  assert.equal(swapped.accepted.length, 0, 'a subpath swap carries no accepted line')
  assert.match(swapped.problems.join('\n'), /`uses:` on step 5/, 'the refusal names the key that differs')
})

test('#1764: a bump that also moves the tag comment is the dependabot shape', () => {
  // A real bump changes the pin and the version comment together. The comment is
  // text, so it is excluded from the comparison; the pin move is what is judged.
  const pinnedLine = `        uses: raven-actions/actionlint@${ACTIONLINT_PIN} # ${ACTIONLINT_TAG_PIN}`
  const bumpedLine = `        uses: raven-actions/actionlint@${ACTIONLINT_NEXT} # ${ACTIONLINT_TAG_NEXT}`
  const base = ci
  const head = ci.replace(pinnedLine, bumpedLine)
  assert.notEqual(head, base, 'the fixture moved both the pin and the comment')
  const result = compareGate({ base, head })
  assert.equal(result.ok, true, 'a bump that renames the version comment is accepted')
  assert.equal(result.accepted.length, 1, 'the accepted line is reported once')
  assert.match(result.accepted[0]!, /the tag comment moves with it/, 'the accepted line does not claim every byte of the line is unchanged')

  const commentOnly = compareGate({ base, head: ci.replace(pinnedLine, pinnedLine.replace(`# ${ACTIONLINT_TAG_PIN}`, '# v9.9.9')) })
  assert.equal(commentOnly.ok, false, 'a comment change without a pin move is not a bump')
  assert.equal(commentOnly.accepted.length, 0, 'a comment-only change carries no accepted line')
})

test('#1764: accepted comparison lines are logged as ci-ok lines, never as a verdict', () => {
  assert.deepEqual(acceptedLines(undefined), [], 'no comparison means no accepted line')
  assert.deepEqual(acceptedLines({}), [], 'a comparison without the field is not an error')
  const line = 'accepts `uses:` on step 5 of required job `workflow-lint`: a 1 -> 2'
  assert.deepEqual(acceptedLines({ accepted: [line] }), [`ci-ok: ${line}`], 'the log line is prefixed, so a reader can tell it apart from a problem')
})

// #1773: `splitShell` removes the `shell:` line from both sides before
// `pinBump` sees them, so a step that moved its pin *and* changed `shell:` to a
// value the strengthening list refuses looked like a pure bump: two equal `rest`
// strings, accepted, with a line claiming "every other byte of the step
// unchanged" in the same diff that falsifies it. The two allowances are
// separate, so the shell half decides first, whatever else moved.
//
// The pin is read from the checked-in workflow rather than frozen in a constant:
// the constant is what #1779 fixes after a dependabot bump, and this case must
// not depend on that card landing first.
const ACTIONLINT_STEP_LINE = /^ {8}uses: raven-actions\/actionlint@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m

function actionlintStep(shell: string | null): string {
  const pinned = ACTIONLINT_STEP_LINE.exec(ci)?.[0]
  assert.ok(pinned, 'the checked-in workflow pins actionlint with a tag comment')
  return ci.replace(pinned, shell === null ? pinned : `${pinned}\n        shell: ${shell}`)
}

function bumpActionlintStep(): string {
  const pinned = ACTIONLINT_STEP_LINE.exec(ci)?.[0]
  assert.ok(pinned, 'the checked-in workflow pins actionlint with a tag comment')
  return pinned.replace(/@[0-9a-f]{40}/, `@${'a'.repeat(40)}`)
}

test('#1773: a step that moves its pin and changes `shell:` outside the strengthenings is refused', () => {
  const base = actionlintStep('bash')
  const head = base.replace(ACTIONLINT_STEP_LINE, bumpActionlintStep()).replace('        shell: bash', '        shell: zsh')
  assert.notEqual(head, base, 'the fixture moves both the pin and `shell:`')
  const result = compareGate({ base, head })
  assert.equal(result.ok, false, 'a pin move must not license a `shell:` the strengthening list refuses')
  const text = result.problems.join('\n')
  assert.match(text, /step 5/, 'the refusal names the step the bump would have named')
  assert.match(text, /`shell:`/, 'the refusal names the key that changed')
  assert.match(text, /from `bash` to `zsh`/, 'the refusal names the old and the new value')
  assert.equal(result.accepted.length, 0, 'a refused step carries no accepted line')
})

test('#1773: the same step with `shell:` unchanged is still the accepted bump', () => {
  const base = actionlintStep('bash')
  const head = base.replace(ACTIONLINT_STEP_LINE, bumpActionlintStep())
  assert.notEqual(head, base, 'the fixture moves only the pin')
  const result = compareGate({ base, head })
  assert.equal(result.ok, true, '#1764 must not be rolled back by the shell half')
  assert.equal(result.accepted.length, 1, 'the bump is reported once')
  assert.match(result.accepted[0]!, /every other byte of the step unchanged/, 'nothing else in this step moved')
})

test('#1773: a pin bump beside an accepted strengthening names the shell instead of claiming every byte', () => {
  const base = actionlintStep('bash')
  const head = base
    .replace(ACTIONLINT_STEP_LINE, bumpActionlintStep())
    .replace('        shell: bash', '        shell: bash --noprofile --norc -eo pipefail {0}')
  assert.notEqual(head, base, 'the fixture moves the pin and strengthens the shell')
  const result = compareGate({ base, head })
  assert.equal(result.ok, true, 'both allowances are individually accepted, so the step is still allowed')
  assert.equal(result.accepted.length, 1, 'one accepted line for the step')
  const line = result.accepted[0]!
  assert.doesNotMatch(line, /every other byte of the step unchanged/, 'the `shell:` bytes changed: the sentence cannot say every other byte is unchanged')
  assert.ok(
    line.includes('`shell:` also moved from `bash` to `bash --noprofile --norc -eo pipefail {0}`'),
    'the sentence names the other change it did compare',
  )
})
