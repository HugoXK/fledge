import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RELEASE_FAILURE_UNKNOWN_STEP,
  planReleaseFailure,
  releaseFailureMarker,
  reportedReleaseFailureTags,
} from '../scripts/lib/release-failure.mjs'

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
// The record asserts that the tag has no GitHub Release, so the job has to read
// that fact before it writes (both refusal seats, 2026-12-01): the publish job
// creates the release before `Attach the SBOM` and `Verify the release chain`,
// and either can fail afterwards. A `present` answer is a clean no-op, an
// `unreadable` one is a refusal with no write, and only `absent` posts.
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
  releaseState: 'absent' as const,
}

type ReleaseAnswer = 'present' | 'absent' | 'unreadable'

interface Fixture {
  dir: string
  body: string
  commands: string
}

interface Answers {
  commit?: string
  jobs?: string
  comments?: unknown[]
  release?: ReleaseAnswer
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
  // The release lookup is the fact the record asserts: a 404 is `absent`, a 200
  // is `present`, and a 403 is `unreadable` — three different answers and only one
  // of them posts.
  writeFileSync(join(answersDir, 'release'), answers.release ?? 'absent')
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
    '  *releases/tags/*)',
    '    case "$(cat "$STUB_ANSWERS/release")" in',
    '      present) printf "%s\\n" "{\\"tag_name\\":\\"present\\"}"; exit 0 ;;',
    '      unreadable) printf "gh: Forbidden (HTTP 403)\\n" >&2; exit 1 ;;',
    '      *) printf "gh: Not Found (HTTP 404)\\n" >&2; exit 1 ;;',
    '    esac ;;',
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

// Drive the failure step the way a runner would: a stub `gh` answers the reads
// from fixtures and records the one write, so a replay that posts a second record
// fails here rather than in a live run.
function runStep(answers: Answers, overrides: { tag?: string } = {}): StepRun {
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
        GITHUB_SERVER_URL: 'https://github.com',
        RELEASE_TAG: overrides.tag ?? SAMPLE.tag,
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
  assert.equal(plan.decision, 'post', 'a first failure with no release is reported')
  assert.equal(plan.marker, releaseFailureMarker(SAMPLE.tag), 'the marker is built from the tag')
  assert.equal(plan.body.split('\n')[0], plan.marker, 'the marker is the first line, so #80 records can be matched')
  assert.match(plan.body, /^Written-by: /m, 'the record says who wrote it')
  assert.ok(plan.body.includes(SAMPLE.tag), 'the record names the tag')
  assert.ok(plan.body.includes(SAMPLE.commit), 'the record names the tagged commit')
  assert.ok(plan.body.includes(SAMPLE.failingStep), 'the record names the failing step')
  assert.match(plan.body, /no GitHub Release|404/, 'the record says what is missing, not only that a run was red')
})

test('the record names the run that failed, so a reader can open it', () => {
  const runUrl = 'https://github.com/HugoXK/fledge/actions/runs/46105511625'
  const plan = planReleaseFailure({ ...SAMPLE, runUrl, comments: [] })
  assert.equal(plan.decision, 'post')
  // Compared as a whole match rather than a substring of the body: the property
  // is that the record carries this run, not that its text contains these bytes
  // somewhere — and a substring check on a URL is what CodeQL reads as a
  // host-spoofing sink.
  const linked = plan.body.match(/https?:\/\/\S+\/actions\/runs\/\d+/)?.[0]
  assert.equal(linked, runUrl, 'the record links the run that produced it')
})

test('only the gate step lets the record say the gate refused the commit', () => {
  const gate = planReleaseFailure({ ...SAMPLE, comments: [] })
  assert.match(gate.body, /tag gate is right to refuse/, 'the motivating run failed at the gate, and that is a fact the record may state')

  // The publish job creates the release before `Attach the SBOM` and `Verify the
  // release chain`; either can fail afterwards, so the gate sentence is not
  // available to those failures.
  for (const failingStep of ['Attach the SBOM to the release', 'Verify the release chain']) {
    const plan = planReleaseFailure({ ...SAMPLE, failingStep, comments: [] })
    assert.doesNotMatch(plan.body, /tag gate is right/, `${failingStep} is not a gate refusal`)
    assert.match(plan.body, /did not complete/, `${failingStep} is worded neutrally`)
  }
})

test('a release that already exists is never recorded as missing', () => {
  const plan = planReleaseFailure({ ...SAMPLE, releaseState: 'present', comments: [] })
  assert.equal(plan.decision, 'skip', 'a release that exists is the case this card is not about')
  assert.equal(plan.reason, `release-exists ${SAMPLE.tag}`, 'the answer names the tag and the read that stopped it')
  assert.equal(plan.body, '', 'and there is no body to post')
})

test('an unreadable release lookup refuses instead of writing "no release"', () => {
  // #909: a 403 or a 5xx is not "not made yet". The caller writes nothing and
  // fails, so the run stays red rather than becoming a false record.
  const plan = planReleaseFailure({ ...SAMPLE, releaseState: 'unreadable', comments: [] })
  assert.equal(plan.decision, 'refuse', 'an unreadable read is a refusal')
  assert.equal(plan.reason, `release-unreadable ${SAMPLE.tag}`)
  assert.equal(plan.body, '')
  assert.throws(() => planReleaseFailure({ ...SAMPLE, releaseState: 'maybe', comments: [] }), TypeError, 'a state that is not one of the three is a caller bug')
  assert.throws(() => planReleaseFailure({ ...SAMPLE, releaseState: undefined, comments: [] }), TypeError, 'and never guessed')
})

test('a tag that was already reported is a no-op naming the tag', () => {
  const comments = [{ body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` }]
  const plan = planReleaseFailure({ ...SAMPLE, comments })
  assert.equal(plan.decision, 'skip', 'a replay posts nothing')
  assert.equal(plan.reason, `already-reported ${SAMPLE.tag}`, 'the replay answer names the tag it saw')
})

test('a record for another tag does not silence this one', () => {
  const comments = [{ body: `${releaseFailureMarker('v0.5.2')}\nWritten-by: HugoXK\n\nanother tag` }]
  const plan = planReleaseFailure({ ...SAMPLE, comments })
  assert.equal(plan.decision, 'post', 'each tag gets its own record')
  assert.deepEqual([...reportedReleaseFailureTags(comments)], ['v0.5.2'])
})

test('the whole record set is scanned, not just its last page', () => {
  const comments = [
    ...Array.from({ length: 40 }, (_, index) => ({ body: `an ordinary release line ${String(index)}\nmore text` })),
    { body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` },
    { body: 'the newest line on #80\nand its detail' },
  ]
  assert.equal(planReleaseFailure({ ...SAMPLE, comments }).decision, 'skip', 'a marker anywhere in the set is the record')
})

test('the record needs a tag and a commit rather than a vague alarm', () => {
  assert.throws(() => planReleaseFailure({ ...SAMPLE, tag: '', comments: [] }), TypeError)
  assert.throws(() => planReleaseFailure({ ...SAMPLE, commit: '', comments: [] }), TypeError)
})

test('a missing step is named, not thrown away and not left blank', () => {
  // The run's own job list can be unreadable, and a tag with no release is worth
  // a line either way — so the planner owns the sentence the step used to
  // hardcode, and there is one copy of it in the tree.
  const plan = planReleaseFailure({ ...SAMPLE, failingStep: '', comments: [] })
  assert.equal(plan.decision, 'post', 'an unreadable step is not a reason for silence')
  assert.ok(plan.body.includes(RELEASE_FAILURE_UNKNOWN_STEP), 'the record names the gap')
  assert.doesNotMatch(plan.body, /tag gate is right/, 'an unknown step cannot be called a gate refusal')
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
  // The fact the record asserts is read, not inferred.
  assert.ok(step.includes('release-lookup.mjs'), 'the step classifies the release state through the one tested rule')
  assert.match(step, /releaseLookupPath|releases\/tags/, 'and asks the API whether the tag has a release')
  assert.match(step, /\.steps \/\/ \[\]/, 'a failed job with no `steps` array answers empty instead of killing the record')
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
  assert.ok(first.body.includes('/actions/runs/46105511625'), 'and links the run that failed')
  assert.match(first.commands, /releases\/tags\/v0\.5\.1/, 'after reading the release state for that tag')

  const replay = runStep({ comments: [{ body: `${releaseFailureMarker(SAMPLE.tag)}\nWritten-by: HugoXK\n\nan earlier attempt` }] })
  assert.equal(replay.status, 0, 'a replay is a clean no-op')
  assert.doesNotMatch(replay.commands, /issue comment/, 'and writes no second record')
  assert.match(replay.stdout + replay.summary, /already-reported/, 'the no-op says why')
})

test('a release that exists is a summary line and no comment', () => {
  const run = runStep({ release: 'present' })
  assert.equal(run.status, 0, `a present release is not an error: ${run.stderr}`)
  assert.doesNotMatch(run.commands, /issue comment/, 'nothing is posted about a release that exists')
  assert.match(run.stdout + run.summary, /release-exists/, 'the step says why it wrote nothing')
})

test('an unreadable release lookup fails the step and writes nothing', () => {
  const run = runStep({ release: 'unreadable' })
  assert.notEqual(run.status, 0, 'the step refuses rather than guessing')
  assert.doesNotMatch(run.commands, /issue comment/, 'and writes no record')
  assert.equal(run.body, '', 'no body was produced')
  assert.match(run.stdout + run.stderr, /release-unreadable/, 'the refusal names what could not be read')
})

test('a failed job whose `steps` array is null still posts the record', () => {
  // `jq` iterated `.steps[]` under `pipefail`, so a failed job with `steps: null`
  // exited 5 and the step died silently — the exact silence this card removes.
  const run = runStep({ jobs: JSON.stringify({ jobs: [{ name: 'release v0.5.1', conclusion: 'failure', steps: null }] }) })
  assert.equal(run.status, 0, `a null steps array is not a reason for silence: ${run.stderr}`)
  assert.match(run.commands, /issue comment/, 'the record still posts')
  assert.ok(run.body.includes(RELEASE_FAILURE_UNKNOWN_STEP), 'and names the step it could not read')
})

test('an unreadable failed step is still one record, naming the gap', () => {
  const run = runStep({ jobs: JSON.stringify({ jobs: [] }) })
  assert.equal(run.status, 0, `the record still posts: ${run.stderr}`)
  assert.match(run.commands, /issue comment/, 'a record that cannot name the step is better than silence')
  assert.match(run.body, /unknown|not read/, 'and it says the step could not be read')
})

test('a tag with a slash keeps one path segment on both reads', () => {
  // #918: `v1/foo` would read as a deeper path the API answers 404 for, so the
  // record would claim a release that may exist.
  const run = runStep({}, { tag: 'v1/foo' })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.commands, /releases\/tags\/v1%2Ffoo/, 'the release read encodes the slash')
  assert.match(run.commands, /commits\/v1%2Ffoo/, 'and so does the commit read')
})
