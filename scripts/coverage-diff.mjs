#!/usr/bin/env node
// #641: the changed-lines coverage gate. Runs inside the `coverage` job after
// `npm run test:coverage` has written `coverage.txt`, joins the report to the
// pull request's own diff and fails when the lines the diff adds under `src/**`
// are below the floor.
//
//   node scripts/coverage-diff.mjs --diff /tmp/change.diff --report coverage.txt
//   node scripts/coverage-diff.mjs --base "$PR_BASE" --head "$PR_HEAD" --report coverage.txt
//
// The waiver is one line of the pull request body (`No-test: <reason>`), read
// from `PR_BODY`; it is printed so the run log carries what waived it.
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { addedLinesFromDiff, evaluateChangedLines, waiverFromBody } from './lib/coverage-diff.mjs'

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined) {
    console.error(`coverage-diff: ${name} needs a value`)
    process.exit(2)
  }
  return value
}

function fail(message) {
  console.error(`coverage-diff: ${message}`)
  process.exit(2)
}

const reportPath = argument('--report', 'coverage.txt')
const diffPath = argument('--diff', '')
const base = argument('--base', '')
const head = argument('--head', '')
const floor = Number(argument('--floor', '80'))

if (!Number.isInteger(floor) || floor < 0 || floor > 100) fail(`--floor must be a whole percentage, got ${argument('--floor', '80')}`)
// #1411 review: `--diff` and `--base/--head` name two different inputs. Reading
// the first and the tree of the second is how a saved diff got judged against a
// checkout that was not its head.
if (diffPath !== '' && base !== '' && head !== '') fail('give --diff or --base/--head, not both')

// #1335: a `workflow_dispatch` run has no pull-request base and no pull-request
// body, so the floor step is skipped while the job still published a green
// `coverage` conclusion at the dispatched sha — a paint a person with workflow-run
// permission could lay over a red pull request. The mode is printed on every
// path, and a dispatch fails closed: the only conclusion it can publish under
// that name is one `ci-ok` never accepts.
const event = argument('--event', process.env.GITHUB_EVENT_NAME ?? 'pull_request')
const modeOnly = process.argv.includes('--mode-only')

function refuseDispatch() {
  console.log('coverage: mode=dispatch-fail-closed')
  console.error('coverage-diff: a workflow_dispatch run has no pull-request base or body, so the changed-lines floor cannot be enforced; refusing to publish a coverage conclusion ci-ok would accept')
  process.exit(1)
}

function nameMode() {
  console.log(event === 'pull_request' ? 'coverage: mode=pull_request' : `coverage: mode=not-gating (${event})`)
}

if (event === 'workflow_dispatch') refuseDispatch()
if (modeOnly) {
  // The job's last step: it records the mode and is what fails a dispatched run,
  // so the gate's decision is visible from the log even when the floor step was
  // skipped.
  nameMode()
  process.exit(0)
}
nameMode()

let report
try {
  report = readFileSync(reportPath, 'utf8')
} catch (error) {
  fail(`cannot read the coverage report at ${reportPath}: ${error.message}`)
}

// The diff is read from a file when the caller has one (the suite does) and from
// git otherwise. `--unified=0` makes the hunk header count exactly the added
// lines, and `--no-renames` keeps a rename from hiding the lines it adds.
// `-c core.quotePath=false` stops git C-quoting a path that holds a non-ASCII
// byte: `+++ "b/src/lib/\346\227\245.ts"` used to keep a leading quote, fail the
// `src/` test, drop the file and print `skip` with exit 0 — a false PASS. The
// parser unquotes too, so a diff file produced elsewhere reads the same way.
let diff
if (diffPath !== '') {
  try {
    diff = readFileSync(diffPath, 'utf8')
  } catch (error) {
    fail(`cannot read the diff at ${diffPath}: ${error.message}`)
  }
} else if (base !== '' && head !== '') {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-renames', '--no-color', `${base}...${head}`, '--', 'src'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) fail(`git diff ${base}...${head} failed: ${(result.stderr ?? '').trim()}`)
  diff = result.stdout ?? ''
} else {
  fail('give --diff, or --base and --head')
}

// #1411: read the file at the head so a wrapped declaration head is judged with
// the lines that belong to it. The text must come from the tree the diff was cut
// against: the head commit when the diff came from git, and a working tree that
// is *proven* to be that tree when the caller handed us a diff file — every added
// line's text has to equal the line at its number, or the numbers name a tree
// this checkout does not have and the line-local rule is the contract. A path the
// run cannot read falls back the same way.
const sources = {}
const fromGit = diffPath === '' && base !== '' && head !== ''
for (const [path, entries] of Object.entries(addedLinesFromDiff(diff))) {
  if (fromGit) {
    const shown = spawnSync('git', ['show', `${head}:${path}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (shown.status === 0) sources[path] = shown.stdout
    continue
  }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    // The diff can name a file this checkout no longer has; the line text is
    // still the contract then.
    continue
  }
  const lines = text.split('\n')
  const mismatch = entries.find((entry) => lines[entry.line - 1] !== entry.text)
  if (mismatch !== undefined) {
    console.error(`coverage-diff: ${path} — the working tree does not match the diff at line ${mismatch.line}; judging that file by line text`)
    continue
  }
  sources[path] = text
}

const verdict = evaluateChangedLines({ diff, report, floor, sources })

if (verdict.code === 'NO_SOURCE_LINES') {
  console.log('coverage-diff: skip — no executable changed lines under src/')
  process.exit(0)
}

if (verdict.code === 'OK') {
  console.log(`coverage-diff: ok — ${verdict.covered}/${verdict.measured} changed lines covered (${verdict.ratio}%, floor ${verdict.floor}%)`)
  process.exit(0)
}

const waiver = waiverFromBody(process.env.PR_BODY ?? '')
if (waiver !== null) {
  console.log(`coverage-diff: waived — ${waiver}`)
  process.exit(0)
}

for (const path of verdict.missing) {
  console.error(`coverage-diff: ${path} — the coverage report has no row for this file, so no test loads it`)
}
for (const violation of verdict.violations) {
  console.error(`coverage-diff: ${violation.path}:${violation.line} — added line is not covered`)
}
console.error(
  `coverage-diff: below the floor — ${verdict.covered}/${verdict.measured} changed lines covered (${verdict.ratio}%, floor ${verdict.floor}%)`,
)
console.error('coverage-diff: add a test for those lines, or put one `No-test: <reason>` line in the pull request body')
process.exit(1)
