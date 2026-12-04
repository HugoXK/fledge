#!/usr/bin/env node
// The aggregate required check. `ci-ok` passes only when every required job is
// present in `needs` and reports `success`.
//
// Why this is a script rather than the inline `node -e` it replaces: that one
// accepted `skipped` as a pass (`result !== "success" && result !== "skipped"`),
// so a required job that GitHub never ran — a false condition, an outage, a
// filtered matrix leg — reported green, and a job that had been deleted from
// `needs` was simply absent from the object and never checked at all.
//
//   NEEDS='{"lint":{"result":"success"}}' node scripts/ci-ok.mjs
//   node scripts/ci-ok.mjs --needs needs.json
//
// `--needs` exists so a test can feed a fake `needs` object without a runner.

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Every job the aggregate depends on. `test/ciOk.test.ts` compares this list
// with the `needs:` list in ci.yml, so a job added to one side and not the other
// is caught before it can silently disappear from the gate.
export const REQUIRED_JOBS = [
  // The change classifier is part of the gate: a skipped heavy job is only
  // acceptable when this job succeeded and said the category does not apply.
  'changes',
  'lint',
  'typecheck',
  'test',
  'coverage',
  'build',
  'visual',
  'docker',
  'audit',
  'changelog',
  'version',
  'risk',
  'restore-drill',
  'dependency-review',
  'action-pins',
  'workflow-lint',
  // #963: a job id or `name:` value is the check run's name, so a workflow the
  // pull request adds could publish the required `ci-ok`/`review-gate`/`pr-lint`
  // context itself. The scanner is static and reads the head's workflows from
  // base-tree policy; a diff that cannot produce a shadow (no workflow change)
  // skips it like the other workflow checks.
  'reserved-contexts',
  'secret-scan',
  // #1388: the Postgres schema is a second truth for `jobs` and `events`, and no
  // other job can read it — `restore-drill` reads the SQLite file, and the
  // SQLite suite never opens a server. Without this entry a diff that breaks the
  // DDL merges green and the first failure is an operator's `db:migrate`.
  'postgres-migrations',
  // #644: deploy/ is not code, but it ships the worker, the alert rules and the
  // nginx/systemd samples, so a deploy-only diff gets its own syntax gate
  // instead of being waved through on review alone.
  'deploy-check',
  // #973: `mock/` is generated from the views and `public/app.css`, and until
  // now only the nightly release drive ran `npm run mock:check`. A stale
  // snapshot merged green and failed the release hours later. This is the same
  // check on every pull request's own tree; it has no path filter because any
  // diff that moves a rendered surface can stale the snapshot.
  'mock-check',
  // #304: the CodeQL analysis conclusion, read by `scripts/codeql-required.mjs`.
  // It is deliberately absent from SKIPPABLE_ON: a gate skipped on the event that
  // merges would be vacuous. The change-aware exception is narrower: a docs-only
  // or workflow-only pull request cannot add a JS/TS finding, and the CodeQL
  // workflow filters those paths itself. On `schedule` the job itself exits 0
  // with its reason.
  'codeql-required',
  // #1524: provenance for the dependency lockfile. It runs on every event, so a
  // `skipped` there is a broken workflow rather than a category the diff did not
  // reach — the same shape as `postgres-migrations`.
  'lockfile-registry',
]

// A required job that cannot run on every event, with the events on which
// `skipped` is an acceptable result. On every other event it must be `success`;
// a failure, a cancellation or an absence from `needs` fails on all events.
// `dependency-review` reads the pull request's diff, so it has nothing to
// compare on a push to main, a nightly run or a manual run; the pull request run
// is the gate that counts.
export const SKIPPABLE_ON = {
  'dependency-review': ['push', 'merge_group', 'schedule', 'workflow_dispatch'],
}

// A job that is conditional on a change category. `skipped` is a pass only when
// the category is present and false; a missing category is a failure, so a
// broken or absent classifier cannot turn the gate off.
export const SKIP_WHEN = {
  // `test` and `coverage` are deliberately absent: the suite reads `docs/`,
  // `public/`, `deploy/` and `.github/`, so it runs on every diff and a skipped
  // one is red here whatever the classifier says.
  lint: 'source',
  typecheck: 'source',
  build: 'source',
  // #1103: bound to the job's own trigger. While this read `frontend`, a diff
  // that reported `visual: true` (the matrix code changed) could skip the job
  // and still pass here — the output said the gate applied and nothing measured.
  visual: 'visual',
  docker: 'docker',
  audit: 'deps',
  'restore-drill': 'db',
  // #1388's `postgres-migrations` is deliberately absent: it carries no job-level
  // `if:` and runs on every event, so a `skipped` there is a broken workflow
  // rather than a category the diff did not reach. Binding it to a flag would
  // also need the flag published from `changes`, and `changes` is required —
  // `gate-compare.mjs` refuses a required job whose keys differ from base.
  'action-pins': 'workflows',
  'workflow-lint': 'workflows',
  'reserved-contexts': 'workflows',
  'codeql-required': 'codeql',
  'deploy-check': 'deploy',
}

function flagIsFalse(changes, name) {
  if (changes === null || typeof changes !== 'object') return false
  const value = changes[name]
  return value === false || value === 'false'
}

function resultOf(value) {
  if (value === null || typeof value !== 'object') return 'missing'
  return typeof value.result === 'string' && value.result !== '' ? value.result : 'missing'
}

export function evaluate(needs, options = {}) {
  const required = options.required ?? REQUIRED_JOBS
  const skippable = options.skippable ?? SKIPPABLE_ON
  const eventName = options.eventName ?? ''
  const changes = options.changes ?? {}
  const lines = []
  const problems = []
  for (const [name, value] of Object.entries(needs)) {
    const result = resultOf(value)
    const requiredHere = required.includes(name)
    lines.push(`${name}: ${result}${requiredHere ? '' : ' (not required)'}`)
  }
  for (const name of required) {
    if (!Object.hasOwn(needs, name)) {
      problems.push(`required job missing from needs: ${name}`)
      continue
    }
    const result = resultOf(needs[name])
    if (result === 'success') continue
    const skippableHere = (skippable[name] ?? []).includes(eventName)
    if (result === 'skipped' && skippableHere) continue
    const condition = (options.skipWhen ?? SKIP_WHEN)[name]
    const conditionalEvent = eventName === 'pull_request' || eventName === 'merge_group'
    if (result === 'skipped' && conditionalEvent && condition !== undefined && flagIsFalse(changes, condition)) continue
    problems.push(`required job did not succeed: ${name} (${result})`)
  }
  return { lines, problems }
}

function readNeeds() {
  const index = process.argv.indexOf('--needs')
  const file = index === -1 ? undefined : process.argv[index + 1]
  const raw = file === undefined ? (process.env.NEEDS ?? '') : readFileSync(file, 'utf8')
  if (raw.trim() === '') throw new Error('no needs object: set NEEDS or pass --needs <file>')
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('needs must be a JSON object')
  return parsed
}

export function main() {
  let needs
  try {
    needs = readNeeds()
  } catch (error) {
    console.error(`ci-ok: cannot read the needs object: ${error.message}`)
    process.exit(1)
  }
  const eventName = process.env.GITHUB_EVENT_NAME ?? ''
  let changes = {}
  try {
    changes = JSON.parse(process.env.CHANGES ?? '{}')
  } catch {
    changes = {}
  }
  const { lines, problems } = evaluate(needs, { eventName, changes })
  for (const line of lines) console.log(line)
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem)
    console.error(`ci-ok: ${String(problems.length)} required job(s) did not pass`)
    process.exit(1)
  }
  console.log(`ci-ok: every required job passed (${String(REQUIRED_JOBS.length)} required)`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main()
