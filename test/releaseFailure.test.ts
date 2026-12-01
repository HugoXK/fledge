import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planReleaseFailure, releaseFailureMarker, reportedReleaseFailureTags } from '../scripts/lib/release-failure.mjs'

// #1318: `refs/tags/v0.5.1` exists (annotated object `331d9bee…` on commit
// `9343a5d9`), its `Release` run `46105511625` failed at step 5
// `Run npm run check`, and `GET /releases/tags/v0.5.1` answers 404. The tag gate
// failing is correct; what was missing is that the failure read as a red run
// nobody watches rather than as a release failure naming the tag, the commit and
// the step. This file is the contract of the fix: a pure planner for the record's
// text and its replay answer, one `if: failure()` job in
// `.github/workflows/release.yml` that posts it once, and the `#80` record the
// step body actually writes — driven offline through a stub `gh`.
//
// The Red-first half this file was written for: at the base tip there is no
// `scripts/lib/release-failure.mjs` and no failure job, so every test here fails
// for the defect rather than describing it.

const release = readFileSync('.github/workflows/release.yml', 'utf8')

const JOB = 'release-failure'
const STEP = 'Record the failed publish'
const PLANNER = 'scripts/lib/release-failure.mjs'
const TRACKER = '80'

const SAMPLE = {
  tag: 'v0.5.1',
  commit: '9343a5d9b1f0e0f1a2b3c4d5e6f708192a3b4c5d',
  failingStep: 'Run npm run check',
}

interface Fixture {
  dir: string
  body: string
  commands: string
}

interface Answers {
  commit?: string
  jobs?: string
  comments?: unknown[]
}

interface StepRun {
  status: number | null
  stdout: string
  stderr: string
  summary: string
  body: string
  commands: string
}

function jobBlock(workflow: string, id: string): string {
  const start = workflow.indexOf(`\n  ${id}:\n`)
  assert.notEqual(start, -1, `release.yml declares the job "${id}"`)
  const rest = workflow.slice(start + `\n  ${id}:\n`.length)
  const nextJob = rest.search(/\n {2}[A-Za-z0-9_-]+:\s*\n/)
  return nextJob === -1 ? rest : rest.slice(0, nextJob)
}

function stepBlock(job: string, name: string): string {
  const start = job.indexOf('    steps:\n')
  assert.notEqual(start, -1, 'the failure job has a steps list')
  const blocks = job
    .slice(start + '    steps:\n'.length)
    .split(/\n      - /)
    .map((block, index) => (index === 0 ? block : `- ${block}`))
    .filter((block) => block.trim() !== '')
  const match = blocks.find((block) => new RegExp(`^- name: ${name}$`, 'm').test(block))
  assert.ok(match !== undefined, `the failure job declares the step "${name}"`)
  return match
}

function runBody(block: string): string {
  const marker = '        run: |\n'
  const start = block.indexOf(marker)
  assert.notEqual(start, -1, 'the failure step has a run body')
  const body: string[] = []
  for (const line of block.slice(start + marker.length).split('\n')) {
    if (line !== '' && !line.startsWith('          ')) break
    body.push(line.startsWith('          ') ? line.slice(10) : line)
  }
  return body.join('\n')
}

function fixture(answers: Answers): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'release-failure-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const commands = join(dir, 'commands')
  writeFileSync(commands, '')
  const answersDir = join(dir, 'answers')
  mkdirSync(answersDir)
  writeFileSync(join(answersDir, 'commit.json'), answers.commit ?? JSON.stringify({ sha: SAMPLE.commit }))
  writeFileSync(
    join(answersDir, 'jobs.json'),
    answers.jobs ??
      JSON.stringify({
        jobs: [
          { name: 'release v0.5.1', conclusion: 'failure', steps: [{ name: 'Run npm ci', conclusion: 'success' }, { name: 'Run npm run check', conclusion: 'failure' }] },
        ],
      }),
  )
  writeFileSync(join(answersDir, 'comments.json'), JSON.stringify(answers.comments ?? []))
  const stub = [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_LOG"',
    'args=("$@")',
    'if [ "${args[0]}" = "issue" ] && [ "${args[1]}" = "comment" ]; then',
    '  cp "${args[${#args[@]}-1]}" "$STUB_BODY"',
    '  exit 0',
    'fi',
    'path=""',
    'for ((i = 1; i < ${#args[@]}; i++)); do',
    '  case "${args[i]}" in -*) continue ;; esac',
    '  path="${args[i]}"',
    '  break',
    'done',
    'jq_filter=""',
    'for ((i = 0; i < ${#args[@]}; i++)); do',
    '  if [ "${args[i]}" = "--jq" ]; then jq_filter="${args[i + 1]}"; fi',
    'done',
    'case "$path" in',
    '  *actions/runs/*/jobs*) json="$(cat "$STUB_ANSWERS/jobs.json")" ;;',
    '  *commits/*) json="$(cat "$STUB_ANSWERS/commit.json")" ;;',
    `  *issues/${TRACKER}/comments*) json="$(cat "$STUB_ANSWERS/comments.json")" ;;`,
    '  *) json="{}" ;;',
    'esac',
    'if [ -n "$jq_filter" ]; then printf "%s" "$json" | jq -r "$jq_filter"; else printf "%s\\n" "$json"; fi',
    '',
  ].join('\n')
  const ghPath = join(bin, 'gh')
  writeFileSync(ghPath, stub)
  chmodSync(ghPath, 0o755)
  return { dir, body: join(dir, 'posted.md'), commands }
}

// The step's own `env:` block is what the runner hands it, and `-u` makes a key
// this file forgot to supply a failure rather than an empty string. Reading the
// keys out of YAML keeps the fixture honest when the step gains one.
function declaredStepEnv(step: string): string[] {
  const start = step.indexOf('        env:\n')
  assert.notEqual(start, -1, 'the failure step declares its own env')
  const keys: string[] = []
  for (const line of step.slice(start + '        env:\n'.length).split('\n')) {
    if (line !== '' && !line.startsWith('          ')) break
    const match = /^ {10}([A-Z0-9_]+):/.exec(line)
    if (match !== null) keys.push(match[1] ?? '')
  }
  return keys
}

// Drive the failure step the way a runner would: a stub `gh` answers the four
// reads from fixtures and records the one write, so a replay that posts a second
// record fails here rather than in a live run.
function runStep(answers: Answers): StepRun {
  const tree = fixture(answers)
  const summary = join(tree.dir, 'summary.md')
  const output = join(tree.dir, 'output')
  writeFileSync(summary, '')
  writeFileSync(output, '')
  const step = stepBlock(jobBlock(release, JOB), STEP)
  const declared = declaredStepEnv(step)
  const supplied: Record<string, string> = {
    GH_TOKEN: 'stub-token',
    REPO: 'HugoXK/fledge',
    RUN_ID: '46105511625',
  }
  try {
    for (const key of declared) {
      assert.ok(key in supplied, `the fixture supplies the step's env ${key}`)
    }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', runBody(step)], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(tree.dir, 'bin')}:${process.env.PATH ?? ''}`,
        STUB_LOG: tree.commands,
        STUB_ANSWERS: join(tree.dir, 'answers'),
        STUB_BODY: tree.body,
        RUNNER_TEMP: tree.dir,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: 'HugoXK/fledge',
        RELEASE_TAG: SAMPLE.tag,
        ...supplied,
      },
    })
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: readFileSync(summary, 'utf8'),
      body: existsSync(tree.body) ? readFileSync(tree.body, 'utf8') : '',
      commands: readFileSync(tree.commands, 'utf8'),
    }
  } finally {
    rmSync(tree.dir, { recursive: true, force: true })
  }
}

test('the record names the tag, the commit it points at and the step that failed', () => {
  const plan = planReleaseFailure({ ...SAMPLE, comments: [] })
  assert.equal(plan.post, true, 'a first failure is reported')
  assert.equal(plan.marker, releaseFailureMarker(SAMPLE.tag), 'the marker is built from the tag')
  assert.equal(plan.body.split('\n')[0], plan.marker, 'the marker is the first line, so #80 records can be matched')
  assert.match(plan.body, /^Written-by: /m, 'the record says who wrote it')
  assert.ok(plan.body.includes(SAMPLE.tag), 'the record names the tag')
  assert.ok(plan.body.includes(SAMPLE.commit), 'the record names the tagged commit')
  assert.ok(plan.body.includes(SAMPLE.failingStep), 'the record names the failing step')
  assert.match(plan.body, /no GitHub Release|404/, 'the record says what is missing, not only that a run was red')
})

test('a tag that was already reported is a no-op naming the tag', () => {
  const comments = [{ body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` }]
  const plan = planReleaseFailure({ ...SAMPLE, comments })
  assert.equal(plan.post, false, 'a replay posts nothing')
  assert.equal(plan.reason, `already-reported ${SAMPLE.tag}`, 'the replay answer names the tag it saw')
})

test('a record for another tag does not silence this one', () => {
  const comments = [{ body: `${releaseFailureMarker('v0.5.2')}\nWritten-by: HugoXK\n\nanother tag` }]
  const plan = planReleaseFailure({ ...SAMPLE, comments })
  assert.equal(plan.post, true, 'each tag gets its own record')
  assert.deepEqual([...reportedReleaseFailureTags(comments)], ['v0.5.2'])
})

test('the whole record set is scanned, not just its last page', () => {
  const comments = [
    ...Array.from({ length: 40 }, (_, index) => ({ body: `an ordinary release line ${String(index)}\nmore text` })),
    { body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` },
    { body: 'the newest line on #80\nand its detail' },
  ]
  assert.equal(planReleaseFailure({ ...SAMPLE, comments }).post, false, 'a marker anywhere in the set is the record')
})

test('the record needs a tag, a commit and a step rather than a vague alarm', () => {
  assert.throws(() => planReleaseFailure({ ...SAMPLE, tag: '', comments: [] }), TypeError)
  assert.throws(() => planReleaseFailure({ ...SAMPLE, commit: '', comments: [] }), TypeError)
})

test('release.yml posts the record from an if: failure() job that needs the publish', () => {
  const job = jobBlock(release, JOB)
  assert.match(job, /^ {4}needs: release$/m, 'the record job runs after the publish job')
  assert.match(job, /^ {4}if: \$\{\{ failure\(\) \}\}$/m, 'and only when it failed')
  assert.match(job, /^ {6}issues: write$/m, 'the record is an issue comment, and that is the only write scope added')
  assert.doesNotMatch(job, /^ {6}(?:contents|packages|id-token|attestations): write$/m, 'the publish scopes are not copied into the reporting job')
  const step = stepBlock(job, STEP)
  assert.ok(step.includes(PLANNER), 'the step runs the tested planner')
  assert.ok(step.includes('failure'), 'the step reads the run it belongs to')
})

test('the publish job keeps the guard the record job must not disturb', () => {
  const publish = jobBlock(release, 'release')
  assert.match(publish, /^ {6}- name: Stop when the release already exists$/m, 'the existing guard is unchanged')
  assert.match(publish, /^ {8}id: guard$/m, 'and still answers through its own output')
})

test('one failed publish posts one record on #80, and a replay posts nothing', () => {
  const first = runStep({})
  assert.equal(first.status, 0, `the reporting step is not itself a failure: ${first.stderr}`)
  assert.match(first.commands, new RegExp(`issue comment ${TRACKER} --body-file`), 'the record is one comment on #80')
  assert.ok(first.body.includes(SAMPLE.tag), 'the posted record names the tag')
  assert.ok(first.body.includes(SAMPLE.commit), 'the posted record names the tagged commit')
  assert.ok(first.body.includes(SAMPLE.failingStep), 'the posted record names the failing step')

  const replay = runStep({ comments: [{ body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` }] })
  assert.equal(replay.status, 0, 'a replay is a clean no-op')
  assert.doesNotMatch(replay.commands, /issue comment/, 'and writes no second record')
  assert.match(replay.stdout + replay.summary, /already-reported/, 'the no-op says why')
})

test('an unreadable failed step is still one record, naming the gap', () => {
  const run = runStep({ jobs: JSON.stringify({ jobs: [] }) })
  assert.equal(run.status, 0, `the record still posts: ${run.stderr}`)
  assert.match(run.commands, /issue comment/, 'a record that cannot name the step is better than silence')
  assert.match(run.body, /unknown|not read/, 'and it says the step could not be read')
})
