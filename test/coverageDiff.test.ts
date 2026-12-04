import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addedLinesFromDiff,
  evaluateChangedLines,
  isMeasuredLine,
  measuredLines,
  parseCoverageReport,
  waiverFromBody,
} from '../scripts/lib/coverage-diff.mjs'
import type { AddedLine } from '../scripts/lib/coverage-diff.mjs'

// The report shape Node's test runner prints, including the nesting it uses for
// directories: `src` at depth 0, `lib` at depth 1, `uncovered.ts` at depth 2. The
// path of a file only exists as the join of those rows, so a parser that reads
// one line in isolation cannot name an uncovered changed line.
const REPORT = `# start of coverage report
# ------------------------------------------------------
# file               | line % | branch % | funcs % | uncovered lines
# ------------------------------------------------------
# src                |        |          |         |
#  lib               |        |          |         |
#   uncovered.ts     |  60.00 |    50.00 |   50.00 | 11-12
#   covered.ts       | 100.00 |   100.00 |  100.00 |
#  app.ts            |  88.53 |    62.85 |   85.92 | 337-339 347
# ------------------------------------------------------
# all files          |  90.59 |    77.11 |   91.63 |
# ------------------------------------------------------
# end of coverage report
`

// A diff that adds an uncovered branch to one file and a covered line to
// another: the two cases the gate has to tell apart.
const DIFF = `diff --git a/src/lib/uncovered.ts b/src/lib/uncovered.ts
index 1111111..2222222 100644
--- a/src/lib/uncovered.ts
+++ b/src/lib/uncovered.ts
@@ -9,0 +10,3 @@ export function f(x: boolean): number {
+  if (x) {
+    return 1
+  }
diff --git a/src/lib/covered.ts b/src/lib/covered.ts
index 3333333..4444444 100644
--- a/src/lib/covered.ts
+++ b/src/lib/covered.ts
@@ -1,2 +1,3 @@
 export const a = 1
+export const b = 2
 export const c = 3
`

const COVERED_DIFF = `diff --git a/src/lib/covered.ts b/src/lib/covered.ts
--- a/src/lib/covered.ts
+++ b/src/lib/covered.ts
@@ -1,2 +1,3 @@
 export const a = 1
+export const b = 2
 export const c = 3
`

const NON_SOURCE_DIFF = `diff --git a/docs/autonomous-dev.md b/docs/autonomous-dev.md
--- a/docs/autonomous-dev.md
+++ b/docs/autonomous-dev.md
@@ -1,0 +2,2 @@
+More prose.
+Another line.
diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -1,0 +2,1 @@
+  # a comment in the workflow
diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,0 +2,1 @@
+  "x": "y",
`

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-diff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// #1318: every CLI spawn in this file is a pull-request run. Inheriting the
// runner's `GITHUB_EVENT_NAME` made the fixtures fail closed under
// `workflow_dispatch` — the guard behaving correctly. A test that wants another
// event passes `--event`, and a caller's `env` overrides this default.
function cliEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, GITHUB_EVENT_NAME: 'pull_request', ...env }
}

// The CLI is spawned by absolute path so a test can run it from a fixture
// directory and see what it reads from the working tree.
const GATE_CLI = fileURLToPath(new URL('../scripts/coverage-diff.mjs', import.meta.url))

function runGate(
  diffFile: string,
  reportFile: string,
  extra: string[] = [],
  env: Record<string, string> = {},
  cwd?: string,
) {
  const result = spawnSync(
    process.execPath,
    [GATE_CLI, '--diff', diffFile, '--report', reportFile, ...extra],
    { encoding: 'utf8', env: cliEnv(env), cwd },
  )
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function linesIn(added: Record<string, AddedLine[]>, path: string): number[] {
  return (added[path] ?? []).map((entry) => entry.line)
}

test('the diff reader keeps added lines under src and drops the rest', () => {
  const added = addedLinesFromDiff(DIFF)
  assert.deepEqual(linesIn(added, 'src/lib/uncovered.ts'), [10, 11, 12])
  // The text travels with the line number: whether the line is code is a
  // question about its content, and the diff body is the only place it exists.
  assert.equal(added['src/lib/uncovered.ts']?.[0]?.text, '  if (x) {')
  assert.deepEqual(linesIn(added, 'src/lib/covered.ts'), [2])
  // A deletion or a context line is not an added line, and `---`/`+++` are
  // headers: a naive `startsWith('+')` counts all three.
  assert.deepEqual(addedLinesFromDiff(NON_SOURCE_DIFF), {})
})

test('the report reader rebuilds nested paths and reads the uncovered ranges', () => {
  const uncovered = parseCoverageReport(REPORT)
  assert.deepEqual(uncovered['src/lib/uncovered.ts'], [11, 12])
  assert.deepEqual(uncovered['src/lib/covered.ts'], [])
  // `337-339 347`: a range and a single line in one cell.
  assert.deepEqual(uncovered['src/app.ts'], [337, 338, 339, 347])
  // A directory row and the `all files` row carry no path of their own.
  assert.equal(Object.hasOwn(uncovered, 'src'), false)
  assert.equal(Object.hasOwn(uncovered, 'all files'), false)
})

test('only code lines are measured: comments, imports, types and punctuation are not', () => {
  assert.equal(isMeasuredLine('  const x = 1'), true)
  assert.equal(isMeasuredLine('  return compute(x)'), true)
  // The three kinds the issue names as unmeasurable.
  assert.equal(isMeasuredLine(''), false)
  assert.equal(isMeasuredLine('  // a comment'), false)
  assert.equal(isMeasuredLine('  /* a block comment */'), false)
  assert.equal(isMeasuredLine('  import { readFileSync } from "node:fs"'), false)
  assert.equal(isMeasuredLine('  interface Shape {'), false)
  assert.equal(isMeasuredLine('  type Id = string'), false)
  // A line holding only punctuation executes nothing a test can cover.
  assert.equal(isMeasuredLine('  }'), false)
  assert.equal(isMeasuredLine('  ),'), false)
})

// #1302's false positive and #1313's false negative, as line-level cases. The
// classifier must tell a declaration member from a value by the right-hand side
// the line carries, and must measure a one-line namespace body and a dynamic
// import call, which the old keyword list dropped.
test('a declaration member is not measured, while a value and executable keywords are', () => {
  assert.equal(isMeasuredLine('  instancesUsed: boolean'), false, 'an interface member is a declaration')
  assert.equal(isMeasuredLine('  readonly token?: string'), false, 'so is an optional readonly member')
  assert.equal(isMeasuredLine('  items: string[]'), false, 'so is an array type member')
  assert.equal(isMeasuredLine('  onSave: (id: string) => void'), false, 'so is a function-typed member')
  assert.equal(isMeasuredLine("  kind: 'a' | 'b'"), false, 'so is a union of literal types')
  assert.equal(isMeasuredLine('  x: readonly string[]'), false, 'so is a readonly array type')
  assert.equal(isMeasuredLine('  x: A<B<C>>'), false, 'nested generic arguments are a type')
  assert.equal(isMeasuredLine('  x: Map<string, number>'), false, 'generic arguments are a type')
  assert.equal(isMeasuredLine("      key: 'instance',"), true, 'a string value is code, not a type')
  assert.equal(isMeasuredLine('  count: 5,'), true, 'a lone number literal is a value')
  assert.equal(isMeasuredLine('  ok: true,'), true, 'a lone boolean literal is a value')
  assert.equal(isMeasuredLine('  handler: () => save()'), true, 'an arrow value returning a call is code')
  assert.equal(isMeasuredLine('  key: SomeConst,'), false, 'a capitalized value is the residual ADR 0029 records')
  assert.equal(isMeasuredLine('      key: other.value,'), true, 'an identifier value is code')
  assert.equal(isMeasuredLine('namespace Hidden { const value = Math.random() }'), true, 'a one-line namespace body carries code')
  assert.equal(isMeasuredLine('namespace Hidden {'), false, 'a namespace header alone declares')
  assert.equal(isMeasuredLine('namespace Hidden { /* comment */ }'), false, 'a comment-only namespace body declares')
  assert.equal(isMeasuredLine('export namespace Hidden {}'), false, 'an exported empty namespace declares')
  assert.equal(isMeasuredLine('export namespace Hidden { const x = 1 }'), true, 'an exported namespace with statements runs code')
  assert.equal(isMeasuredLine("import('./x.js').then((m) => m.run())"), true, 'a dynamic import call runs code')
  assert.equal(isMeasuredLine('import.meta.url'), true, 'import.meta is a value, not a static import')
  assert.equal(isMeasuredLine('  import { readFileSync } from "node:fs"'), false, 'a static import still does not measure')
})

// #1420: a call signature is a declaration too, and the `name: Type` member rule
// above cannot see it — the name is followed by `(`, not `:`. Every method
// declared inside an interface therefore joined the changed-lines denominator,
// and `#1418` read 6/256 for a diff whose added lines are almost all
// declarations. Exempt by member shape, never by "the line sits in a block", and
// keep a line that carries a body measured: a method head with `{` on it runs
// when the method is called.
test('an interface method signature is a declaration, not an executable line', () => {
  assert.equal(isMeasuredLine('  findModelProvider(id: string): Promise<Row>'), false, 'a call signature declares')
  assert.equal(isMeasuredLine('  update(id: string): void'), false, 'a void call signature declares')
  assert.equal(isMeasuredLine('  save(): void;'), false, 'a parameter list may be empty')
  assert.equal(isMeasuredLine('  read?(): Promise<Row>'), false, 'an optional call signature declares')
  assert.equal(isMeasuredLine('  map<T>(value: T): T'), false, 'generic parameters are part of the signature')
  // #1438: the construct-signature guard must cover every spelling of the head,
  // not only the one with a space. `new<` is the same declaration as `new (`; a
  // name that merely starts with `new` is a method, not a construct signature,
  // and neither is a name that continues with `$` (a legal identifier character).
  assert.equal(isMeasuredLine('  new(x: string): Foo'), true, 'a construct signature stays measured')
  assert.equal(isMeasuredLine('  new(): Foo'), true, 'an empty construct signature stays measured')
  assert.equal(isMeasuredLine('  new<T>(x: T): T'), true, 'type parameters do not make it a method')
  assert.equal(isMeasuredLine('  new<T> (x: T): T'), true, 'type parameters then a space stay measured')
  assert.equal(isMeasuredLine('  new<T>(): Foo'), true, 'a generic empty construct signature stays measured')
  assert.equal(isMeasuredLine('  new<T extends object>(x: T): T'), true, 'a type constraint stays measured')
  assert.equal(isMeasuredLine('  newThing(x: string): Foo'), false, 'a method whose name starts with new is exempt')
  assert.equal(isMeasuredLine('  new$(x: string): Row'), false, 'a name continuing with $ is a method, not a construct signature')
  assert.equal(isMeasuredLine('  new?(): Foo'), true, 'an optional construct signature stays measured')
  assert.equal(isMeasuredLine('  new$foo(): void'), false, 'a $-suffixed name with an empty parameter list is a method')
  // The exemption does not move for methods named `get`/`set`.
  assert.equal(isMeasuredLine('  get(key: string): Row'), false, 'a method named get stays exempt')
  assert.equal(isMeasuredLine('  set(value: string): Row'), false, 'a method named set stays exempt')
  assert.equal(
    isMeasuredLine('  on(cb: (row: Row) => void): void'),
    false,
    'a function-typed parameter does not make the line executable',
  )
  assert.equal(isMeasuredLine('  update(id: string): void {'), true, 'a body on the line is executable')
  assert.equal(isMeasuredLine('  update(id: string): void {}'), true, 'an empty body is still a body')
  assert.equal(isMeasuredLine('  m(a: string): number = 0'), true, 'a value after the return type is code')
  assert.equal(isMeasuredLine('  handler: (x: number) => void'), false, 'a function-typed value member is unchanged')
})

// #1437: the type-parameter block nests, and `?` may sit before it. A
// fixed-depth regex such as `<[^<>]*(?:<[^<>]*>[^<>]*)*>` stops silently at two
// levels: the head then reads as measured and a declaration joins the
// changed-lines denominator. The rows below pin the new shapes and the
// `new`/`get`/`set` decisions #1420 and #1438 fixed.
test('a nested or optional type-parameter block is still a declaration head', () => {
  assert.equal(isMeasuredLine('  map<T extends Record<string, number>>(x: T): T'), false, 'one nested level declares')
  assert.equal(isMeasuredLine('  m?<T>(x: T): T'), false, 'a method may be optional before its type parameters')
  assert.equal(isMeasuredLine('  map<T extends Record<string, Array<number>>>(x: T): T'), false, 'three levels declare')
  assert.equal(isMeasuredLine('  mapRows<T extends (x: number) => void>(x: T): T'), false, 'an arrow inside the constraint is not a bracket')
  // The decisions #1420 and #1438 fixed must not move with the new scan.
  assert.equal(isMeasuredLine('  is(x: unknown): x is Foo'), true, 'a type predicate stays measured')
  assert.equal(isMeasuredLine('  get(key: string): Row'), false, 'a method named get stays exempt')
  assert.equal(isMeasuredLine('  set(value: string): Row'), false, 'a method named set stays exempt')
  assert.equal(isMeasuredLine('  new<T>(x: T): T'), true, 'the #1438 pin still holds')
  assert.equal(isMeasuredLine('  new?(): Foo'), true, 'the optional construct signature still holds')
  assert.equal(isMeasuredLine('  new<T extends Record<string, number>>(x: T): T'), true, 'a nested generic construct signature stays measured')
})

// The false negative end to end: a diff of code the report lists as uncovered
// must never become the `skip` path, because `skip` exits 0 on a red report.
test('a diff of a one-line namespace body and a dynamic import is measured, not skipped', () => {
  const hidden = `diff --git a/src/lib/hidden.ts b/src/lib/hidden.ts
--- /dev/null
+++ b/src/lib/hidden.ts
@@ -0,0 +1,2 @@
+namespace Hidden { const value = Math.random() }
+import('./x.js').then((m) => m.run())
`
  const report = `# start of coverage report
# ------------------------------------------------------
# file               | line % | branch % | funcs % | uncovered lines
# ------------------------------------------------------
# src                |        |          |         |
#  lib               |        |          |         |
#   hidden.ts        |  50.00 |    50.00 |   50.00 | 1-2
# ------------------------------------------------------
# all files          |  50.00 |    50.00 |   50.00 |
# ------------------------------------------------------
# end of coverage report
`
  const verdict = evaluateChangedLines({ diff: hidden, report, floor: 80 })
  assert.equal(verdict.code, 'BELOW_FLOOR', 'the executable lines must not fall through to the skip path')
  assert.equal(verdict.measured, 2)
  assert.equal(verdict.covered, 0)
  assert.deepEqual(verdict.violations, [
    { path: 'src/lib/hidden.ts', line: 1 },
    { path: 'src/lib/hidden.ts', line: 2 },
  ])
})

// The defect #641 describes: the total stays above 84% because the tree is large
// and well covered, while the branch in the diff has no test at all. The gate
// must fail this diff and pass the one beside it.
test('an added uncovered branch fails the changed-lines gate', () => {
  const verdict = evaluateChangedLines({ diff: DIFF, report: REPORT, floor: 80 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'BELOW_FLOOR')
  // `}` is punctuation, so it is not measured; `if (x) {` is covered by the
  // fixture and `return 1` is the uncovered line the report names.
  assert.equal(verdict.measured, 3)
  assert.equal(verdict.covered, 2)
  assert.deepEqual(verdict.violations, [{ path: 'src/lib/uncovered.ts', line: 11 }])
  assert.equal(verdict.ratio, 66.7)
})

test('a diff that only adds already-covered lines passes', () => {
  const verdict = evaluateChangedLines({ diff: COVERED_DIFF, report: REPORT, floor: 80 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.code, 'OK')
  assert.equal(verdict.measured, 1)
  assert.equal(verdict.covered, 1)
  assert.deepEqual(verdict.violations, [])
})

// The case my own e2e run found: a new module no test imports is absent from the
// report entirely, and treating silence as "all covered" would pass the one diff
// the gate exists to stop.
test('a changed file the report never lists fails closed', () => {
  const diff = `diff --git a/src/lib/brand-new.ts b/src/lib/brand-new.ts
--- /dev/null
+++ b/src/lib/brand-new.ts
@@ -0,0 +1,3 @@
+export function f(n: number): number {
+  return n + 1
+}
`
  const verdict = evaluateChangedLines({ diff, report: REPORT, floor: 80 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'BELOW_FLOOR')
  assert.deepEqual(verdict.missing, ['src/lib/brand-new.ts'])
  assert.deepEqual(verdict.violations, [
    { path: 'src/lib/brand-new.ts', line: 1 },
    { path: 'src/lib/brand-new.ts', line: 2 },
  ])
})

test('a docs, config or workflow diff is skipped instead of forcing a test', () => {
  const verdict = evaluateChangedLines({ diff: NON_SOURCE_DIFF, report: REPORT, floor: 80 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.code, 'NO_SOURCE_LINES')
  assert.equal(verdict.measured, 0)
  assert.deepEqual(verdict.violations, [])
})

test('generated files and declarations are outside the measurement', () => {
  const diff = `diff --git a/src/lib/types.d.ts b/src/lib/types.d.ts
--- a/src/lib/types.d.ts
+++ b/src/lib/types.d.ts
@@ -1,0 +2,1 @@
+export declare const x: number
diff --git a/src/lib/generated/api.ts b/src/lib/generated/api.ts
--- a/src/lib/generated/api.ts
+++ b/src/lib/generated/api.ts
@@ -1,0 +2,1 @@
+export const y = 1
`
  const verdict = evaluateChangedLines({ diff, report: REPORT, floor: 80 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.code, 'NO_SOURCE_LINES')
})

// The end-to-end half of #1420, in the shape `#1418` actually hit: a diff that
// adds only interface method signatures, and a report that lists every one of
// them as uncovered. No test can execute a declaration, so the diff must reach
// the skip path; before the fix it measured 0/3 and failed the floor, which is
// the 2.3% figure that made a declaration-only change unmergeable.
test('a diff of interface method signatures is skipped, not measured', () => {
  const diff = `diff --git a/src/lib/provider.ts b/src/lib/provider.ts
--- a/src/lib/provider.ts
+++ b/src/lib/provider.ts
@@ -1,0 +2,4 @@
+  findModelProvider(id: string): Promise<Row>
+  update(id: string): void
+  save(): void;
+  on(cb: (row: Row) => void): void
`
  const report = `# start of coverage report
# ------------------------------------------------------
# file               | line % | branch % | funcs % | uncovered lines
# ------------------------------------------------------
# src                |        |          |         |
#  lib               |        |          |         |
#   provider.ts      |   0.00 |     0.00 |    0.00 | 2-5
# ------------------------------------------------------
# all files          |  90.59 |    77.11 |   91.63 |
# ------------------------------------------------------
# end of coverage report
`
  const verdict = evaluateChangedLines({ diff, report, floor: 80 })
  assert.equal(verdict.code, 'NO_SOURCE_LINES', 'a declaration-only diff must reach the skip, not the floor')
  assert.equal(verdict.measured, 0)
  assert.deepEqual(verdict.violations, [])
  assert.deepEqual(verdict.missing, [])
})

test('the waiver is an explicit line in the pull request body, not any mention of it', () => {
  assert.equal(waiverFromBody('Fixes #641\n\nNo-test: the workflow job is the test\n'), 'No-test: the workflow job is the test')
  assert.equal(waiverFromBody('Fixes #641\n\ncoverage:no-test — generated schema only\n'), 'coverage:no-test — generated schema only')
  // A body that talks about the marker without using it must not waive the gate.
  assert.equal(waiverFromBody('Fixes #641\n\nWe did not write a No-test: line.\n'), null)
  assert.equal(waiverFromBody('No-test:\n'), null)
})

test('the CLI fails on the uncovered diff and passes on the covered one', (t) => {
  const dir = tempDir(t)
  const diffFile = join(dir, 'change.diff')
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(diffFile, DIFF)
  writeFileSync(reportFile, REPORT)

  const failed = runGate(diffFile, reportFile)
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /src\/lib\/uncovered\.ts:11/)
  assert.match(failed.stderr, /below the floor/)

  writeFileSync(diffFile, COVERED_DIFF)
  const passed = runGate(diffFile, reportFile)
  assert.equal(passed.code, 0)
  assert.match(passed.stdout, /1\/1 changed lines covered/)
})

test('the CLI reads its waiver from the pull request body it is given', (t) => {
  const dir = tempDir(t)
  const diffFile = join(dir, 'change.diff')
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(diffFile, DIFF)
  writeFileSync(reportFile, REPORT)

  const waived = runGate(diffFile, reportFile, [], { PR_BODY: 'No-test: the branch is unreachable until #700\n' })
  assert.equal(waived.code, 0)
  assert.match(waived.stdout, /waived/)
  // Without the line, the same inputs fail: the waiver is what decided it.
  assert.equal(runGate(diffFile, reportFile).code, 1)
})

test('the CLI takes the diff from git when it is given a base and a head', (t) => {
  const dir = tempDir(t)
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(reportFile, REPORT)
  const git = (args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(['init', '--quiet'])
  git(['checkout', '-b', 'main'])
  // Nine filler lines put the added branch at 10, and the report lists 11-12.
  const target = join(dir, 'src', 'lib', 'uncovered.ts')
  mkdirSync(join(dir, 'src', 'lib'), { recursive: true })
  writeFileSync(target, `${'// filler\n'.repeat(9)}export function a(): number {\n  return 0\n}\n`)
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'base'])
  const base = git(['rev-parse', 'HEAD'])
  writeFileSync(target, `${'// filler\n'.repeat(9)}export function a(): number {\n  if (process.env.X) {\n    return 1\n  }\n  return 0\n}\n`)
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'add an uncovered branch'])
  const head = git(['rev-parse', 'HEAD'])

  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/coverage-diff.mjs', import.meta.url)), '--base', base, '--head', head, '--report', reportFile],
    { cwd: dir, encoding: 'utf8', env: cliEnv() },
  )
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /src\/lib\/uncovered\.ts:11 — added line is not covered/)
})

// The review's finding, and the reason the wiring below matters: the coverage
// job checks out `refs/pull/<N>/merge` (its checkout has no `ref:`, so that is
// what the report is measured on), and `git diff base...head.sha` numbers the
// added lines in the *head* tree. The two agree only while nothing moved
// underneath. Here the base gained five lines at the top of the same file, so
// the same added lines are 11-16 in the head tree and 16-21 in the merge tree:
// the head-sha form reports `ok` for a line the report lists as uncovered.
test('a base that gained lines in the same file is measured in the merge tree', (t) => {
  const dir = tempDir(t)
  const reportFile = join(dir, 'coverage.txt')
  // The uncovered line is 18 in the tree the report describes.
  writeFileSync(reportFile, `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   x.ts             |  90.00 |   100.00 |  100.00 | 18
# end of coverage report
`)
  const git = (args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(['init', '--quiet'])
  git(['checkout', '-b', 'main'])
  const target = join(dir, 'src', 'lib', 'x.ts')
  mkdirSync(join(dir, 'src', 'lib'), { recursive: true })
  const ten = Array.from({ length: 10 }, (_, index) => `export const k${index} = ${index}`).join('\n')
  writeFileSync(target, `${ten}\n`)
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'base'])
  const origin = git(['rev-parse', 'HEAD'])

  // The pull request: six lines appended, and `return 1` is the uncovered one.
  git(['checkout', '-b', 'pr'])
  writeFileSync(target, `${ten}\nexport function f(flag: boolean): number {\n  if (flag) {\n    return 1\n  }\n  return 0\n}\n`)
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'append a branch'])
  const headSha = git(['rev-parse', 'HEAD'])

  // The base moves underneath, in the same file.
  git(['checkout', 'main'])
  writeFileSync(target, `${Array.from({ length: 5 }, (_, index) => `// note ${index}`).join('\n')}\n${ten}\n`)
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'base advanced'])
  const baseTip = git(['rev-parse', 'HEAD'])

  // What the job checks out: GitHub's merge of the head into the base tip.
  git(['merge', '--quiet', 'pr', '-m', 'merge'])
  const merge = git(['rev-parse', 'HEAD'])
  assert.equal(git(['rev-list', '--parents', '-n1', 'HEAD']).split(' ').length, 3, 'the checkout must be the merge, not the head')
  const run = (head: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/coverage-diff.mjs', import.meta.url)), '--base', baseTip, '--head', head, '--report', reportFile],
      { cwd: dir, encoding: 'utf8', env: cliEnv() },
    )

  const checkedOut = run(merge)
  assert.equal(checkedOut.status, 1, checkedOut.stdout)
  assert.match(checkedOut.stderr, /src\/lib\/x\.ts:18 — added line is not covered/)

  // The ancestor case this suite used to cover passes with either sha; the point
  // of the fixture above is that this one does not. `headSha` is only correct
  // when the base has not moved in the file, which is why the workflow must not
  // hand it the head.
  const headTree = run(headSha)
  assert.equal(headTree.status, 0, headTree.stderr)
  assert.match(headTree.stdout, /4\/4 changed lines covered/)
  assert.notEqual(headSha, merge)
  assert.notEqual(origin, baseTip)
})

// The wiring is what the review found wrong, and a library test cannot see it:
// the gate is only as honest as the tree it diffs. Assert the step hands it the
// checked-out commit, and that the pull request's head sha is not passed at all.
test('the workflow measures the checked-out tree, not the head sha', () => {
  const ci = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')
  const step = ci.indexOf('Enforce the changed-lines floor')
  assert.notEqual(step, -1, 'ci.yml must carry the changed-lines step')
  const invocation = ci.indexOf('scripts/coverage-diff.mjs', step)
  assert.notEqual(invocation, -1, 'the step must run scripts/coverage-diff.mjs')
  const block = ci
    .slice(step, ci.indexOf('\n', invocation))
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
  assert.doesNotMatch(block, /pull_request\.head\.sha|PR_HEAD/)
  assert.match(ci.slice(invocation, ci.indexOf('\n', invocation)), /--head\s+HEAD\b/)
})

// #1335: a `workflow_dispatch` run has no pull-request base or body, so the
// changed-lines step was skipped and the job published a green `coverage`
// conclusion at the dispatched sha. That is a paint: a person with workflow-run
// permission could dispatch at a red pull request's head and leave a success
// where `ci-ok` reads. A dispatched run now fails closed, so the only
// conclusion it can publish under that name is one `ci-ok` never accepts.
test('a dispatched coverage run fails closed instead of publishing a green conclusion', (t) => {
  const dir = tempDir(t)
  const diffFile = join(dir, 'change.diff')
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(diffFile, COVERED_DIFF)
  writeFileSync(reportFile, REPORT)

  const dispatch = runGate(diffFile, reportFile, ['--event', 'workflow_dispatch'])
  assert.equal(dispatch.code, 1, 'a dispatched run may not pass the floor it cannot enforce')
  assert.match(dispatch.stdout, /coverage: mode=dispatch-fail-closed/)
  assert.doesNotMatch(`${dispatch.stdout}${dispatch.stderr}`, /coverage-diff: ok/)

  // The same fixture on the pull-request path is green and names its mode.
  const pull = runGate(diffFile, reportFile, ['--event', 'pull_request'])
  assert.equal(pull.code, 0, pull.stderr)
  assert.match(pull.stdout, /coverage: mode=pull_request/)
})

// The script-level refusal is only reached if the job routes a dispatched run
// into it, and the step that does so has to be appended: the comparator refuses
// any rewrite of a required job's own step definitions, so the floor step stays
// byte-for-byte the base tree's and the last step carries the refusal.
test('the coverage job routes a dispatched run through the fail-closed step', () => {
  const ci = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')
  const guard = ci.indexOf('Name the coverage mode and refuse a dispatched run')
  assert.notEqual(guard, -1, 'ci.yml must carry the fail-closed dispatch step')
  const invocation = ci.indexOf('scripts/coverage-diff.mjs', guard)
  assert.notEqual(invocation, -1, 'the step must run scripts/coverage-diff.mjs')
  const line = ci.slice(invocation, ci.indexOf('\n', invocation))
  assert.match(line, /--event/)
  assert.match(line, /--mode-only/)
  assert.ok(
    ci.indexOf('Fail when the suite reported a failure') < guard,
    'the refusal is appended after the existing steps, which #1276 allows',
  )

  // The floor step's own definition is the base tree's: changing it in place is
  // refused by the comparator (a required job's steps may only grow at the end).
  const floor = ci.indexOf('Enforce the changed-lines floor')
  assert.notEqual(floor, -1)
  const floorInvocation = ci.indexOf('scripts/coverage-diff.mjs', floor)
  const floorBlock = ci.slice(floor, ci.indexOf('\n', floorInvocation))
  assert.doesNotMatch(floorBlock, /--event|workflow_dispatch/, 'the floor step must stay as the base tree spells it')
})

// `git diff` C-quotes a path that holds a non-ASCII byte unless it is told not
// to. The quoted name starts with `"`, fails the `src/` test, and the whole file
// disappears — which the gate prints as `skip`, exit 0, not as a refusal. The
// parser unquotes, so a diff produced elsewhere is read the same way.
test('a quoted non-ASCII path is unquoted, not dropped', () => {
  const diff = `diff --git "a/src/lib/\\346\\227\\245.ts" "b/src/lib/\\346\\227\\245.ts"
new file mode 100644
--- /dev/null
+++ "b/src/lib/\\346\\227\\245.ts"
@@ -0,0 +1,2 @@
+export const today = 'x'
+export const tomorrow = 'y'
`
  const added = addedLinesFromDiff(diff)
  assert.deepEqual(Object.keys(added), ['src/lib/日.ts'])
  assert.deepEqual(
    (added['src/lib/日.ts'] ?? []).map((entry: AddedLine) => entry.line),
    [1, 2],
  )
  const report = `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   日.ts            |  50.00 |   100.00 |  100.00 | 2
# end of coverage report
`
  const verdict = evaluateChangedLines({ diff, report, floor: 80 })
  assert.equal(verdict.measured, 2)
  assert.deepEqual(verdict.violations, [{ path: 'src/lib/日.ts', line: 2 }])
})

// The same defect through the CLI and a real repository: with git's default
// quoting the `+++` line is quoted, the file is dropped, and the gate answers
// `skip` for a file whose added line is plainly uncovered. `-c
// core.quotePath=false` is what makes this an exit 1.
test('the CLI measures a non-ASCII path instead of skipping it', (context: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-diff-quote-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(
    reportFile,
    `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   日.ts            |  50.00 |   100.00 |  100.00 | 2
# end of coverage report
`,
  )
  const git = (args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(['init', '--quiet'])
  git(['checkout', '-b', 'main'])
  mkdirSync(join(dir, 'src', 'lib'), { recursive: true })
  writeFileSync(join(dir, 'README.md'), 'base\n')
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'base'])
  const base = git(['rev-parse', 'HEAD'])
  writeFileSync(join(dir, 'src', 'lib', '日.ts'), "export const today = 'x'\nexport const tomorrow = 'y'\n")
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'add a file with a non-ASCII name'])
  const head = git(['rev-parse', 'HEAD'])

  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/coverage-diff.mjs', import.meta.url)), '--base', base, '--head', head, '--report', reportFile],
    { cwd: dir, encoding: 'utf8', env: cliEnv() },
  )
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`)
  assert.doesNotMatch(result.stdout, /skip/)
  assert.match(result.stderr, /src\/lib\/日\.ts:2 — added line is not covered/)
})

// An added line whose text begins with `++ ` prints as `+++ …`. Read as a header
// it resets the path and the rest of the file is dropped, so the file reads as
// untouched and the run prints `skip`. Inside a hunk it is content.
test('an added line that starts with "++ " is content, not a header', () => {
  const diff = `diff --git a/src/lib/counter.ts b/src/lib/counter.ts
--- a/src/lib/counter.ts
+++ b/src/lib/counter.ts
@@ -1,0 +2,3 @@
+++ count
+export const total = 1
+export const doubled = 2
`
  const added = addedLinesFromDiff(diff)
  assert.deepEqual(Object.keys(added), ['src/lib/counter.ts'])
  assert.deepEqual(
    (added['src/lib/counter.ts'] ?? []).map((entry: AddedLine) => entry.line),
    [2, 3, 4],
  )
  const report = `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   counter.ts       |  66.66 |   100.00 |  100.00 | 3
# end of coverage report
`
  const verdict = evaluateChangedLines({ diff, report, floor: 80 })
  assert.equal(verdict.measured, 3)
  assert.deepEqual(verdict.violations, [{ path: 'src/lib/counter.ts', line: 3 }])
})

// #1436: the ADR names the skip location and the two residual shapes in prose
// only. Both drifted: the pointer `coverage-diff.mjs:329-330` was right at the
// base but `#1434` inserted 43 lines above the skip, so it now lands on
// `waiverFromBody`; and the `/^(?:new|get|set)\s/` guard had no test, so
// deleting it kept all 23 tests green while silently widening the exemption.
test('the ADR skip pointer names the line that exits 0, and the residual shapes stay measured', () => {
  const record = readFileSync(new URL('../docs/decisions/0029-coverage-measurement-semantics.md', import.meta.url), 'utf8')
  // The sentence wraps: `measured === 0` ends one line and the pointer opens the
  // next, so the two are matched together rather than line by line.
  const pointer = /still exits 0[\s\S]{0,200}?`?scripts\/lib\/coverage-diff\.mjs:(\d+)-(\d+)`?/.exec(record)
  assert.ok(pointer !== null, 'the record names the skip location')
  const source = readFileSync(new URL('../scripts/lib/coverage-diff.mjs', import.meta.url), 'utf8').split('\n')
  const from = Number(pointer[1])
  const to = Number(pointer[2])
  // The ratio line also contains `measured === 0`; only the two decision lines
  // (`const ok`, `const code`) exit 0, so the window must name those.
  assert.match(
    source.slice(from - 1, to).join('\n'),
    /const ok = measured === 0[\s\S]*const code = measured === 0/,
    `the pointer coverage-diff.mjs:${from}-${to} no longer names the skip decision`,
  )
  // The guard in `isCallSignature` is the only thing holding these out of the exemption.
  assert.equal(isMeasuredLine('  new (x: string): Foo'), true, 'a construct signature stays measured')
  assert.equal(isMeasuredLine('  get value(): string'), true, 'an accessor member stays measured')
})

// #1411: the classifier is line-local, so a declaration head that wraps leaves
// its continuation lines in the changed-lines denominator. `measuredLines`
// carries the declaration state across the lines of one file: a static import
// statement, a wrapped `interface` head, and an open parameter list inside an
// interface or an object initializer are declarations until the line that closes
// them. The same fixture keeps a genuine multi-line expression and a bare
// multi-line call measured, so the exemption is never file-granular.
const DECLARATION_STATE_FIXTURE = `import type {
  FirstRow, SecondRow
} from './rows.js'
export interface Wrapped extends FirstStore,
  SecondStore {
  cleanup(): { retries: number; leaseMs: number }
  daily(since: string): Array<{ day: string }>
  record(input: {
    id: string
    attempt?: { epoch: number; outcome: 'ok' | 'failed' },
  }): void
}
const seam = {
  claimNextQueued(
    store: QueueStore,
    options: { worker: string; leaseMs: number; maxActive: number },
  ): JobRow | undefined {
    const row = store
      .claimQueuedJob(options.worker, options.leaseMs)
    return row
  },
}
export const { claimNextQueued } = seam
function caller(store: QueueStore): JobRow | undefined {
  store.claimQueuedJob(
    'worker',
    60_000,
  )
  return undefined
}
`

test('#1411: a declaration head carries its continuation lines, in one file with real code', () => {
  const lines = DECLARATION_STATE_FIXTURE.split('\n')
  const measured = new Set(measuredLines(DECLARATION_STATE_FIXTURE))
  const measuredOn = (needle: string) => {
    const index = lines.findIndex((line: string) => line.includes(needle))
    assert.notEqual(index, -1, `fixture lost the line containing ${needle}`)
    return measured.has(index + 1)
  }
  // S1: an import statement is a declaration until its `} from '…'` line.
  assert.equal(measuredOn('FirstRow, SecondRow'), false, 'S1 import member continuation')
  assert.equal(measuredOn("} from './rows.js'"), false, 'S1 import closing line')
  // S2: a wrapped `export interface` head and its `extends` continuation.
  assert.equal(measuredOn('export interface Wrapped extends FirstStore,'), false, 'S2 interface head')
  assert.equal(measuredOn('SecondStore {'), false, 'S2 extends continuation')
  // S3: a call signature whose return type is an object literal or an array of one.
  assert.equal(measuredOn('cleanup(): { retries: number; leaseMs: number }'), false, 'S3 inline object type')
  assert.equal(measuredOn('daily(since: string): Array<{ day: string }>'), false, 'S3 array of object type')
  // S4: a call signature whose parameter list is open on the line, and its close.
  assert.equal(measuredOn('record(input: {'), false, 'S4 open parameter list')
  assert.equal(measuredOn("attempt?: { epoch: number; outcome: 'ok' | 'failed' },"), false, 'S4 annotation continuation')
  assert.equal(measuredOn('}): void'), false, 'S4 closing line belongs to the head')
  // S5: the object-literal method head from #1404.
  assert.equal(measuredOn('claimNextQueued('), false, 'S5 method head')
  assert.equal(measuredOn('options: { worker: string; leaseMs: number; maxActive: number },'), false, 'S5 parameter continuation')
  assert.equal(measuredOn('): JobRow | undefined {'), false, 'S5 head close with a body')
  // The lines that do run, in the same file: the value line, the seam body and
  // the destructured export.
  assert.equal(measuredOn('const seam = {'), true, 'an object initializer is import-time code')
  assert.equal(measuredOn('const row = store'), true, 'the method body runs')
  assert.equal(measuredOn('.claimQueuedJob(options.worker, options.leaseMs)'), true, 'a multi-line expression stays measured')
  assert.equal(measuredOn('export const { claimNextQueued } = seam'), true, 'a destructured export is code')
  // (e): a bare call whose argument list spans lines, at statement start inside
  // a function body, is not a declaration head.
  assert.equal(measuredOn("store.claimQueuedJob("), true, 'a multi-line call in a function body stays measured')
  assert.equal(measuredOn('function caller(store: QueueStore): JobRow | undefined {'), true, 'a function head with a body runs')
})

// #1437: the walker reads the same head shape, so a nested type-parameter block
// on an interface method opens the same span as a plain one.
test('#1437: an interface method with nested type parameters carries its parameter continuation', () => {
  const source = `interface Repo {
  mapRows<T extends Record<string, Array<number>>>(
    value: T,
  ): T
  plain(id: string): void
}
`
  const measured = new Set(measuredLines(source))
  assert.equal(measured.has(2), false, 'the nested generic head opens the span')
  assert.equal(measured.has(3), false, 'the parameter continuation belongs to the head')
  assert.equal(measured.has(4), false, 'the closing line belongs to the head')
  assert.equal(measured.has(5), false, 'a plain signature still declares')
})

test('#1411: the walker never measures a line the one-line rule refuses, on live files', () => {
  // The file-aware rule may only drop lines the line-local rule measured; it may
  // never add one. This holds for any content, so a legitimate edit to these
  // files does not turn a coverage-gate test red — the pinned numbers for
  // `911985bf` are evidence in the pull request, not a fixture that moves with
  // the source.
  for (const path of ['../src/store.ts', '../src/jobs/dispatch.ts']) {
    const text = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    const lines = text.split('\n')
    const widened = measuredLines(text).filter((number: number) => !isMeasuredLine(lines[number - 1] ?? ''))
    assert.deepEqual(widened, [], `${path}: the walker measured a line the one-line rule refuses`)
  }
})

test('#1411: the gate classifies a changed line with its file, not by its text alone', () => {
  const source = DECLARATION_STATE_FIXTURE
  const lines = source.split('\n')
  const target = lines.findIndex((line: string) => line.includes('SecondStore {')) + 1
  const diff = `diff --git a/src/lib/seam.ts b/src/lib/seam.ts
--- a/src/lib/seam.ts
+++ b/src/lib/seam.ts
@@ -${target - 1},0 +${target},1 @@
+  SecondStore {
`
  const report = `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   seam.ts          | 100.00 |   100.00 |  100.00 |
# end of coverage report
`
  // Without the file, the line reads as code — the defect this card fixes.
  assert.equal(evaluateChangedLines({ diff, report, floor: 80 }).measured, 1)
  // With the file, the same line is a declaration continuation and the gate passes.
  const withSource = evaluateChangedLines({ diff, report, floor: 80, sources: { 'src/lib/seam.ts': source } })
  assert.equal(withSource.measured, 0)
  assert.equal(withSource.code, 'NO_SOURCE_LINES')
})

// #1411 review: a declaration span ends where its parameter list or import
// closes, not at the end of the line. `): Row { return store.next() },` closes a
// parameter list and then runs a body, and `} from './x.js'; boot()` closes an
// import and then runs a statement. The line-local rule measured both; exempting
// the whole line made the gate print `skip` on a diff whose only added line is a
// call, which is the defect this fixture pins.
const SPAN_TAIL_FIXTURE = `import type {
  FirstRow,
} from './rows.js'; boot()
const svc = {
  record(input: { id: string }): void { save() }
  reset(
    input: { id: string },
  ): void { save() }
  pure(
    input: { id: string },
  ): void
}
`

test('#1411: a span-closing line that carries code after the close is measured', () => {
  const lines = SPAN_TAIL_FIXTURE.split('\n')
  const measured = new Set(measuredLines(SPAN_TAIL_FIXTURE))
  const measuredAt = (text: string) => {
    const index = lines.findIndex((line: string) => line.trim() === text)
    assert.notEqual(index, -1, `fixture lost the line \`${text}\``)
    return measured.has(index + 1)
  }
  // The import closes and `boot()` runs on the same line.
  assert.equal(measuredAt("} from './rows.js'; boot()"), true, 'code after the import close is measured')
  // The parameter list closes and the method body runs on the same line.
  assert.equal(measuredAt('): void { save() }'), true, 'a body after the parameter-list close is measured')
  // A head that opens and closes on one line with a body is measured too.
  assert.equal(measuredAt('record(input: { id: string }): void { save() }'), true, 'a body on a one-line head is measured')
  // The same close with no body stays a declaration.
  assert.equal(measuredAt('): void'), false, 'a pure signature close stays exempt')
  // The span continuations are still exempt.
  assert.equal(measuredAt('input: { id: string },'), false, 'a parameter continuation stays exempt')
})

test('#1411: a changed closing line that carries a statement is refused, not skipped', () => {
  const source = SPAN_TAIL_FIXTURE
  const lines = source.split('\n')
  const target = lines.findIndex((line: string) => line.trim() === '): void { save() }') + 1
  const diff = `diff --git a/src/lib/tail.ts b/src/lib/tail.ts
--- a/src/lib/tail.ts
+++ b/src/lib/tail.ts
@@ -${target - 1},0 +${target},1 @@
+  ): void { save() }
`
  const report = `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   tail.ts          |  90.00 |   100.00 |  100.00 | ${target}
# end of coverage report
`
  const result = evaluateChangedLines({ diff, report, floor: 80, sources: { 'src/lib/tail.ts': source } })
  assert.equal(result.measured, 1, 'the closing line carries a call')
  assert.equal(result.code, 'BELOW_FLOOR')
  assert.deepEqual(result.violations, [{ path: 'src/lib/tail.ts', line: target }])

  // A close with no body on the same line stays a declaration, so the gate has
  // no executable line to refuse.
  const pure = lines.findIndex((line: string) => line.trim() === '): void') + 1
  const pureDiff = `diff --git a/src/lib/tail.ts b/src/lib/tail.ts
--- a/src/lib/tail.ts
+++ b/src/lib/tail.ts
@@ -${pure - 1},0 +${pure},1 @@
+  ): void
`
  const pureReport = report.replace(String(target), String(pure))
  const pureResult = evaluateChangedLines({ diff: pureDiff, report: pureReport, floor: 80, sources: { 'src/lib/tail.ts': source } })
  assert.equal(pureResult.measured, 0)
  assert.equal(pureResult.code, 'NO_SOURCE_LINES')
})

test('#1411: a value line with an object literal or an intersection stays measured', () => {
  // The card S3 needs an inline object literal on a *call signature*; the same
  // shape on a `name: value` line is a value, and the base classifier measured it.
  assert.equal(isMeasuredLine('      arguments: {},'), true, 'an empty object literal is a value')
  assert.equal(isMeasuredLine('    routerOptions: { ignoreTrailingSlash: true },'), true, 'an object literal value is not a type')
  assert.equal(isMeasuredLine("    schema: { type: 'string' },"), true, 'a literal member does not make it a type')
  assert.equal(isMeasuredLine("    callback: { url: '', secret: '' },"), true, 'an object literal value with strings')
  assert.equal(isMeasuredLine('    healthz: DeploymentHealth & { status: string },'), true, 'an intersection is not a type expression')
  assert.equal(isMeasuredLine('    mask: READ & WRITE,'), true, 'a value union of two names is measured')
  // The call-signature annotation still reads an inline object literal (S3), and
  // an intersection inside a return type stays a declaration: the pinned
  // `src/store.ts:296` shape (`Array<ProviderModelRow & { … }>`) is why AC3 reads
  // `measured=0` on the pin.
  assert.equal(isMeasuredLine('  cleanup(): { retries: number; leaseMs: number }'), false, 'S3 inline object type')
  assert.equal(isMeasuredLine('  daily(since: string): Array<{ day: string }>'), false, 'S3 array of object type')
  assert.equal(
    isMeasuredLine('  listUserProviderModels(userId: string): Array<ProviderModelRow & { provider_label: string }>'),
    false,
    'an intersection inside a call-signature return type is a declaration',
  )
  // The gate path agrees: an added `arguments: {}` line is measured, not skipped.
  const source = `const options = {\n  arguments: {},\n  routerOptions: { ignoreTrailingSlash: true },\n}\n`
  const diff = `diff --git a/src/lib/options.ts b/src/lib/options.ts
--- a/src/lib/options.ts
+++ b/src/lib/options.ts
@@ -1,0 +2,1 @@
+  arguments: {},
`
  const report = `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   options.ts       |  50.00 |   100.00 |  100.00 | 2
# end of coverage report
`
  const result = evaluateChangedLines({ diff, report, floor: 80, sources: { 'src/lib/options.ts': source } })
  assert.equal(result.measured, 1, 'the value line is measured with the file too')
  assert.equal(result.code, 'BELOW_FLOOR')
})

test('#1411: the CLI rejects --diff together with --base/--head', (t) => {
  const dir = tempDir(t)
  const diffFile = join(dir, 'change.diff')
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(diffFile, COVERED_DIFF)
  writeFileSync(reportFile, REPORT)
  const result = runGate(diffFile, reportFile, ['--base', 'HEAD', '--head', 'HEAD'])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /--diff or --base\/--head, not both/)
})

// #1411 review: `--diff` reads the source text from the working tree, so the
// numbers in the diff must be proven to belong to the tree that produced it.
// Each added line's text is compared with the working-tree line at that number;
// on a mismatch the file is judged by its line text and the reason is printed.
test('#1411: the CLI drops a working tree that does not match the diff', (t) => {
  const dir = tempDir(t)
  const src = join(dir, 'src', 'lib')
  mkdirSync(src, { recursive: true })
  // Line 3 of the working tree is a comment; the diff adds `return 1` there.
  writeFileSync(join(src, 'seam.ts'), 'const x = 1\n\n// not executable\n')
  const diffFile = join(dir, 'change.diff')
  const reportFile = join(dir, 'coverage.txt')
  writeFileSync(
    diffFile,
    `diff --git a/src/lib/seam.ts b/src/lib/seam.ts
--- a/src/lib/seam.ts
+++ b/src/lib/seam.ts
@@ -2,0 +3,1 @@
+return 1
`,
  )
  writeFileSync(
    reportFile,
    `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   seam.ts          |  66.66 |   100.00 |  100.00 | 3
# end of coverage report
`,
  )
  const result = runGate(diffFile, reportFile, [], {}, dir)
  assert.equal(result.code, 1, 'a mismatched tree must not turn a real added line into a skip')
  assert.match(result.stderr, /src\/lib\/seam\.ts:3 — added line is not covered/)
  assert.match(result.stderr, /does not match the diff/)

  // The same diff against a tree that does match: a declaration continuation is
  // exempt, and the run prints the skip it always printed for that shape.
  writeFileSync(
    join(src, 'seam.ts'),
    `import type {
  FirstStore,
} from './store.js'
export interface Wrapped extends FirstStore,
  SecondStore {
  a: string
}
`,
  )
  writeFileSync(
    diffFile,
    `diff --git a/src/lib/seam.ts b/src/lib/seam.ts
--- a/src/lib/seam.ts
+++ b/src/lib/seam.ts
@@ -4,0 +5,1 @@
+  SecondStore {
`,
  )
  writeFileSync(
    reportFile,
    `# start of coverage report
# file               | line % | branch % | funcs % | uncovered lines
# src                |        |          |         |
#  lib               |        |          |         |
#   seam.ts          | 100.00 |   100.00 |  100.00 |
# end of coverage report
`,
  )
  const matched = runGate(diffFile, reportFile, [], {}, dir)
  assert.equal(matched.code, 0)
  assert.match(matched.stdout, /skip — no executable changed lines/)
  assert.doesNotMatch(matched.stderr, /does not match the diff/)
})
