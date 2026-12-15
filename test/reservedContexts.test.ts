import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// #963: a job in any workflow can publish the branch-protection context
// `ci-ok` — a job id, or a `name:` value, is the check run's name, and an
// implicit `success` on the pull request's own tree is indistinguishable from
// the real producer. The scanner is policy and must come from the base tree;
// the workflows are the data under test and come from the head, which is why
// the CLI takes a directory instead of reading its own copy.

const moduleUrl = new URL('../scripts/lib/reserved-contexts.mjs', import.meta.url).href
const cliPath = fileURLToPath(new URL('../scripts/reserved-contexts.mjs', import.meta.url))
const workflowsDir = fileURLToPath(new URL('../.github/workflows', import.meta.url))
const ciPath = fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url))

type Finding = { file: string; line: number; context: string; kind: string; reason?: string }
type Lib = {
  RESERVED_CONTEXTS: Record<string, string[]>
  scanWorkflowText: (text: string, file: string, table?: Record<string, string[]>) => Finding[]
  scanWorkflows: (directory: string, table?: Record<string, string[]>) => { findings: Finding[]; files: string[] }
}

async function lib(): Promise<Lib> {
  return (await import(moduleUrl)) as Lib
}

function fixture(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'reserved-contexts-'))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(directory, name), body, 'utf8')
  return directory
}

const SHADOW_JOB_ID = [
  'name: shadow',
  'on: pull_request',
  'permissions:',
  '  contents: read',
  'jobs:',
  '  ci-ok:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: "true"',
  '',
].join('\n')

const SHADOW_NAME = [
  'name: shadow',
  'on: pull_request',
  'jobs:',
  '  publish:',
  '    name: ci-ok',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: "true"',
  '',
].join('\n')

test('the reserved table allows ci-ok only in the publisher and the other contexts only in their own file', async () => {
  const { RESERVED_CONTEXTS } = await lib()
  // #1273 renamed the in-run aggregate to `ci-ok-head`, so allowing `ci.yml`
  // here would let an honest tree be judged red and would keep a second
  // producer legal after the rename. The entry is the publisher alone.
  assert.deepEqual(RESERVED_CONTEXTS['ci-ok'], ['ci-ok-publish.yml'])
  assert.equal(RESERVED_CONTEXTS['ci-ok-head'], undefined, 'the head aggregate is not a required context and must not be reserved')
  assert.deepEqual(RESERVED_CONTEXTS['review-gate'], ['review-gate.yml'])
  assert.deepEqual(RESERVED_CONTEXTS['pr-lint'], ['pr-lint.yml'])
  // #1843: the two contexts a T3 merge also reads. `approval-line` has one
  // producer; `chief-merge-authorization` has none in this tree — it is minted
  // through the status API — so the empty list is the finding.
  assert.deepEqual(RESERVED_CONTEXTS['approval-line'], ['approval-line.yml'])
  assert.deepEqual(RESERVED_CONTEXTS['chief-merge-authorization'], [])
})

test('a job id that names a reserved context outside its canonical file is a finding', async () => {
  const { scanWorkflowText } = await lib()
  const findings = scanWorkflowText(SHADOW_JOB_ID, 'shadow.yml')
  assert.equal(findings.length, 1, `one finding expected, got ${JSON.stringify(findings)}`)
  assert.deepEqual(findings[0], { file: 'shadow.yml', line: 6, context: 'ci-ok', kind: 'job-id' })
  assert.equal(SHADOW_JOB_ID.split('\n')[5], '  ci-ok:', 'the line named in the finding is the job id itself')
})

test('a name: value that names a reserved context on another job id is a finding', async () => {
  const { scanWorkflowText } = await lib()
  const findings = scanWorkflowText(SHADOW_NAME, 'shadow.yml')
  assert.equal(findings.length, 1, `one finding expected, got ${JSON.stringify(findings)}`)
  assert.deepEqual(findings[0], { file: 'shadow.yml', line: 5, context: 'ci-ok', kind: 'name' })
})

test('quoted and commented name: values are read as the context they publish', async () => {
  const { scanWorkflowText } = await lib()
  for (const value of ['"ci-ok"', "'ci-ok'", 'ci-ok # the required context', '"ci-ok" # quoted']) {
    const text = ['jobs:', '  publish:', `    name: ${value}`, '    runs-on: ubuntu-latest', ''].join('\n')
    const findings = scanWorkflowText(text, 'shadow.yml')
    assert.equal(findings.length, 1, `${value} must be one finding, got ${JSON.stringify(findings)}`)
    assert.equal(findings[0]?.context, 'ci-ok')
    assert.equal(findings[0]?.line, 3)
  }
})

test('the repository\'s own workflows are the honest sample and produce no findings', async () => {
  const { scanWorkflows } = await lib()
  const report = scanWorkflows(workflowsDir)
  assert.deepEqual(report.findings, [], `the tree at this tip publishes every reserved context only from its canonical file: ${JSON.stringify(report.findings)}`)
  assert.ok(report.files.length >= 10, `every workflow file is read, got ${String(report.files.length)}`)
})

test('ci.yml no longer publishes the required context, and any other file that does is a finding', async () => {
  const { scanWorkflowText } = await lib()
  const ci = readFileSync(ciPath, 'utf8')
  const inCi = scanWorkflowText(ci, 'ci.yml')
  // #1273 renamed the in-run aggregate to `ci-ok-head`, which is not a reserved
  // context; the publisher writes `ci-ok` through the API, not as a job name.
  assert.deepEqual(inCi.filter((finding) => finding.context === 'ci-ok'), [], 'ci.yml no longer produces the required context')
  const shadow = ['jobs:', '  ci-ok:', '    name: ci-ok', '    runs-on: ubuntu-latest', ''].join('\n')
  const renamed = scanWorkflowText(shadow, 'review-gate.yml')
  assert.deepEqual(
    renamed.filter((finding) => finding.context === 'ci-ok').map((finding) => finding.kind).sort(),
    ['job-id', 'name'],
    'the same text in another file is the shadow this gate exists for',
  )
})

test('review-gate and pr-lint are reserved in their own file and nowhere else', async () => {
  const { scanWorkflowText } = await lib()
  const text = ['jobs:', '  review-gate:', '    name: review-gate', '    runs-on: ubuntu-latest', ''].join('\n')
  const own = scanWorkflowText(text, 'review-gate.yml')
  assert.deepEqual(own, [], 'review-gate.yml may publish review-gate')
  const elsewhere = scanWorkflowText(text, 'ci.yml')
  assert.deepEqual(
    elsewhere.map((finding) => finding.context),
    ['review-gate', 'review-gate'],
    'the same job in ci.yml is two findings, one per spelling',
  )
})

test('a lookalike id is not the context: only the exact name shadows a check', async () => {
  const { scanWorkflowText } = await lib()
  const text = [
    'jobs:',
    '  ci-ok-head:',
    '    name: ci-ok (head)',
    '    runs-on: ubuntu-latest',
    '  ci-ok-publish:',
    '    name: publish ci-ok',
    '    runs-on: ubuntu-latest',
    '',
  ].join('\n')
  assert.deepEqual(scanWorkflowText(text, 'shadow.yml'), [], 'the checks API matches the exact name, so lookalikes publish no reserved context')
})

test('a workflow with no jobs block, and a job-level name before jobs:, are read without inventing findings', async () => {
  const { scanWorkflowText } = await lib()
  const header = ['name: ci-ok', 'on: pull_request', ''].join('\n')
  assert.deepEqual(scanWorkflowText(header, 'shadow.yml'), [], 'a top-level workflow name is not a check run')
  const notAJob = ['on:', '  workflow_run:', '    workflows: [CI]', '', 'jobs:', '  publish:', '    runs-on: ubuntu-latest', ''].join('\n')
  assert.deepEqual(scanWorkflowText(notAJob, 'ci-ok-publish.yml'), [], 'keys under on: are triggers, not jobs')
})

test('a workflow file that cannot be read fails the scan instead of passing it', async () => {
  const { scanWorkflows } = await lib()
  const directory = mkdtempSync(join(tmpdir(), 'reserved-contexts-'))
  writeFileSync(join(directory, 'shadow.yml'), SHADOW_JOB_ID, 'utf8')
  mkdirSync(join(directory, 'broken.yml'))
  await assert.rejects(async () => scanWorkflows(directory), 'an unreadable workflow must throw, so the job cannot pass on a file it never read')
})

test('the CLI exits non-zero on a shadow and names the file and the context', async () => {
  const directory = fixture({ 'shadow.yml': SHADOW_JOB_ID })
  await assert.rejects(
    async () => execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' }),
    (error: NodeJS.ErrnoException & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1, `the gate is the exit code, got ${String(error.code)}`)
      const stderr = String(error.stderr ?? '')
      assert.match(stderr, /shadow\.yml:6/, 'the finding must point at the file and line to open')
      assert.match(stderr, /ci-ok/, 'the finding must name the context it publishes')
      return true
    },
  )
})

test('the CLI exits zero and prints the count for a directory with no shadow', async () => {
  const directory = fixture({ 'honest.yml': ['jobs:', '  lint:', '    runs-on: ubuntu-latest', ''].join('\n') })
  const { stdout } = await execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' })
  // #1843: the table grew from three entries to five; this is an expected-value
  // update, not an assertion weakened to go green.
  assert.match(stdout, /reserved-contexts: ok \(1 workflow file\(s\), 5 context\(s\) reserved\)/)
})

test('the CLI exits non-zero for an unreadable workflow file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'reserved-contexts-'))
  mkdirSync(join(directory, 'broken.yml'))
  await assert.rejects(
    async () => execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' }),
    (error: NodeJS.ErrnoException & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1)
      assert.match(String(error.stderr ?? ''), /cannot read/)
      return true
    },
  )
})

test('ci.yml runs the base-tree scanner over the head workflows and ci-ok requires it', async () => {
  const workflow = readFileSync(ciPath, 'utf8')
  const start = workflow.indexOf('\n  reserved-contexts:')
  assert.ok(start !== -1, 'ci.yml must declare the reserved-contexts job')
  const rest = workflow.slice(start + 1)
  const next = rest.search(/\n  [a-z][a-z0-9-]*:\n/)
  const block = next === -1 ? rest : rest.slice(0, next)
  assert.match(block, /^    needs: changes$/m, 'the job waits on the classifier like the other workflow checks')
  assert.match(block, /^    if: needs\.changes\.outputs\.workflows == 'true'$/m, 'a shadow can only arrive in a diff that touches .github/workflows/')
  assert.match(block, /path: base/, 'the scanner is policy and comes from the base tree')
  assert.match(
    block,
    /\[ -f base\/scripts\/reserved-contexts\.mjs \]/,
    'the bootstrap is guarded on the base copy, so the pull request that introduces the scanner still runs',
  )
  assert.match(
    block,
    /node base\/scripts\/reserved-contexts\.mjs --workflows \.github\/workflows/,
    'the base copy of the scanner reads the head workflows, which is the only split that can see the shadow',
  )
  assert.match(
    block,
    /node scripts\/reserved-contexts\.mjs --workflows \.github\/workflows/,
    'while the base tree predates the scanner, the introducing pull request runs the head copy once',
  )

  const { REQUIRED_JOBS } = (await import('../scripts/ci-ok.mjs')) as { REQUIRED_JOBS: string[] }
  assert.ok(REQUIRED_JOBS.includes('reserved-contexts'), 'ci-ok must fail when the new job fails')
  const ciOkStart = workflow.indexOf('\n  ci-ok-head:')
  const needsMatch = /needs:\s*\[([^\]]*)\]/.exec(workflow.slice(ciOkStart))
  assert.ok(needsMatch !== null, 'ci-ok must declare needs as an inline list')
  assert.ok(
    (needsMatch[1] ?? '').split(',').map((entry) => entry.trim()).includes('reserved-contexts'),
    'ci-ok cannot pass while the new job is red or absent',
  )
})

test('the ci-ok list in docs/autonomous-dev.md names the new job', () => {
  const doc = readFileSync(fileURLToPath(new URL('../docs/autonomous-dev.md', import.meta.url)), 'utf8')
  assert.ok(doc.includes('`reserved-contexts`'), 'the ci-ok list is the documentation a reviewer reads')
})

// The first review of #963 (REQUEST_CHANGES at 492b8221) found three ways the
// line parser passed the shadow it exists to reject: quotes were stripped but
// not unescaped (`name: "ci\u002dok"`), the job id had to be at exactly two
// spaces (a four-space `jobs:` block produced no finding), and a `jobs:` block
// the parser could not classify was skipped instead of refused. These cases pin
// every shape the fix now refuses, so the next rewrite of this kind cannot
// regress them into a green.

test('a double-quoted name with a backslash escape is refused, not read as a different string', async () => {
  const { scanWorkflowText } = await lib()
  const text = [
    'name: shadow',
    'on: pull_request',
    'jobs:',
    '  publish:',
    '    name: "ci\\u002dok"',
    '    runs-on: ubuntu-latest',
    '',
  ].join('\n')
  const findings = scanWorkflowText(text, 'shadow.yml')
  assert.equal(findings.length, 1, `exactly one refusal expected, got ${JSON.stringify(findings)}`)
  assert.deepEqual(findings[0], {
    file: 'shadow.yml',
    line: 5,
    context: '',
    kind: 'unsupported',
    reason: 'the name: of job "publish" is a double-quoted scalar with a backslash escape',
  })
  const directory = fixture({ 'shadow.yml': text })
  await assert.rejects(
    async () => execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' }),
    (error: NodeJS.ErrnoException & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1, 'YAML resolves the escape to ci-ok, so the gate must be red')
      assert.match(String(error.stderr ?? ''), /shadow\.yml:5/)
      assert.match(String(error.stderr ?? ''), /cannot be resolved into a check-run name/)
      return true
    },
  )
})

test('a four-space jobs block is read as a jobs block instead of passing silently', async () => {
  const { scanWorkflowText } = await lib()
  const job = ['name: shadow', 'on: pull_request', 'jobs:', '    ci-ok:', '        runs-on: ubuntu-latest', ''].join('\n')
  assert.deepEqual(scanWorkflowText(job, 'shadow.yml'), [{ file: 'shadow.yml', line: 4, context: 'ci-ok', kind: 'job-id' }])
  const name = ['jobs:', '    publish:', '        name: ci-ok', '        runs-on: ubuntu-latest', ''].join('\n')
  assert.deepEqual(scanWorkflowText(name, 'shadow.yml'), [{ file: 'shadow.yml', line: 3, context: 'ci-ok', kind: 'name' }])
})

test('a jobs block the parser cannot classify is refused, not skipped', async () => {
  const { scanWorkflowText } = await lib()
  const cases: Array<[string, RegExp]> = [
    [['jobs:', '  - ci-ok', ''].join('\n'), /not a job id/],
    ['jobs: {ci-ok: {runs-on: ubuntu-latest}}\n', /inline value/],
    [['jobs:', '\tci-ok:', ''].join('\n'), /tab indentation/],
    [['jobs:', '  "ci\\u002dok":', '    runs-on: ubuntu-latest', ''].join('\n'), /not a job id/],
    [['jobs:', '  ci-ok:', '    runs-on: ubuntu-latest', '   name: ci-ok', ''].join('\n'), /shallower than its properties/],
  ]
  for (const [text, reason] of cases) {
    const findings = scanWorkflowText(text, 'shadow.yml')
    assert.ok(
      findings.some((finding) => finding.kind === 'unsupported' && reason.test(String(finding.reason))),
      `${JSON.stringify(text)} must be refused with ${String(reason)}, got ${JSON.stringify(findings)}`,
    )
  }
})

test('a block scalar, tag, anchor or flow name is refused instead of being read as a literal', async () => {
  const { scanWorkflowText } = await lib()
  const cases: Array<[string, RegExp]> = [
    ['|', /block scalar/],
    ['>', /block scalar/],
    ['|-', /block scalar/],
    ['!!str ci-ok', /tag, anchor, alias or flow collection/],
    ['&anchor ci-ok', /tag, anchor, alias or flow collection/],
    ['*alias', /tag, anchor, alias or flow collection/],
    ['{name: ci-ok}', /tag, anchor, alias or flow collection/],
    ['[ci-ok]', /tag, anchor, alias or flow collection/],
    ['"ci-ok', /unterminated double-quoted scalar/],
    ["'ci-ok", /unterminated single-quoted scalar/],
  ]
  for (const [value, reason] of cases) {
    const text = ['jobs:', '  publish:', `    name: ${value}`, '    runs-on: ubuntu-latest', ''].join('\n')
    const findings = scanWorkflowText(text, 'shadow.yml')
    assert.equal(findings.length, 1, `${value} must be exactly one refusal, got ${JSON.stringify(findings)}`)
    assert.equal(findings[0]?.kind, 'unsupported')
    assert.match(String(findings[0]?.reason), reason, value)
  }
})

test('a quoted job id or job-level name key with an escape is refused, because YAML resolves it', async () => {
  const { scanWorkflowText } = await lib()
  const jobId = ['jobs:', '  "ci\\u002dok":', '    runs-on: ubuntu-latest', ''].join('\n')
  const fromId = scanWorkflowText(jobId, 'shadow.yml')
  assert.equal(fromId.length, 1, `one refusal expected, got ${JSON.stringify(fromId)}`)
  assert.equal(fromId[0]?.kind, 'unsupported')
  assert.equal(fromId[0]?.line, 2)
  const nameKey = ['jobs:', '  publish:', '    runs-on: ubuntu-latest', '    "na\\u006de": ci-ok', ''].join('\n')
  const fromKey = scanWorkflowText(nameKey, 'shadow.yml')
  assert.equal(fromKey.length, 1, `one refusal expected, got ${JSON.stringify(fromKey)}`)
  assert.equal(fromKey[0]?.kind, 'unsupported')
  assert.equal(fromKey[0]?.line, 4)
  assert.match(String(fromKey[0]?.reason), /backslash escape/)
})

test('a top-level jobs key that cannot be resolved is refused', async () => {
  const { scanWorkflowText } = await lib()
  const text = ['name: shadow', '"jo\\u0062s":', '  ci-ok:', '    runs-on: ubuntu-latest', ''].join('\n')
  const findings = scanWorkflowText(text, 'shadow.yml')
  assert.equal(findings.length, 1, `one refusal expected, got ${JSON.stringify(findings)}`)
  assert.equal(findings[0]?.kind, 'unsupported')
  assert.equal(findings[0]?.line, 2)
})

test('a document marker and a step name are read without inventing a finding', async () => {
  const { scanWorkflowText } = await lib()
  const marked = ['---', 'name: shadow', 'jobs:', '  ci-ok:', '    runs-on: ubuntu-latest', '...', ''].join('\n')
  assert.deepEqual(scanWorkflowText(marked, 'shadow.yml'), [{ file: 'shadow.yml', line: 4, context: 'ci-ok', kind: 'job-id' }])
  const stepName = ['jobs:', '  build:', '    runs-on: ubuntu-latest', '    steps:', '      - name: ci-ok', '        run: "true"', ''].join('\n')
  assert.deepEqual(scanWorkflowText(stepName, 'shadow.yml'), [], 'a step name is not the check-run name')
})

test('a job-level name: whose value is on the next line is refused, not read as empty', async () => {
  const { scanWorkflowText } = await lib()
  const continuation = ['jobs:', '  publish:', '    name:', '      ci-ok', '    runs-on: ubuntu-latest', ''].join('\n')
  const findings = scanWorkflowText(continuation, 'shadow.yml')
  assert.equal(findings.length, 1, `exactly one refusal expected, got ${JSON.stringify(findings)}`)
  assert.equal(findings[0]?.kind, 'unsupported')
  assert.equal(findings[0]?.line, 3)
  assert.match(String(findings[0]?.reason), /no value on its line/)
  const commented = [
    'jobs:',
    '  publish:',
    '    name: # the required context',
    '      ci-ok',
    '    runs-on: ubuntu-latest',
    '',
  ].join('\n')
  const fromComment = scanWorkflowText(commented, 'shadow.yml')
  assert.equal(fromComment.length, 1, `exactly one refusal expected, got ${JSON.stringify(fromComment)}`)
  assert.equal(fromComment[0]?.kind, 'unsupported')
  assert.equal(fromComment[0]?.line, 3)
  const directory = fixture({ 'shadow.yml': continuation })
  await assert.rejects(
    async () => execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' }),
    (error: NodeJS.ErrnoException & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1, 'YAML reads the continuation as ci-ok, so the gate must be red')
      assert.match(String(error.stderr ?? ''), /shadow\.yml:3/)
      assert.match(String(error.stderr ?? ''), /cannot be resolved into a check-run name/)
      return true
    },
  )
})

// #1843: `approval-line` and `chief-merge-authorization` decide merges on a T3
// head, and a pull request could publish either from its own tree because
// neither name was in the table. `approval-line` has one canonical producer;
// `chief-merge-authorization` has none in this tree — ruleset 28843040 requires
// it, and the admitted minter posts it through the status API, which this
// scanner cannot see — so an empty producer list is the finding, not a reason
// to leave the name out.
const CMA_JOB_ID = [
  'name: shadow',
  'on: pull_request',
  'jobs:',
  '  chief-merge-authorization:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: "true"',
  '',
].join('\n')

const CMA_NAME = [
  'name: shadow',
  'on: pull_request',
  'jobs:',
  '  publish:',
  '    name: chief-merge-authorization',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: "true"',
  '',
].join('\n')

const APPROVAL_LINE = [
  'name: shadow',
  'on: pull_request',
  'jobs:',
  '  approval-line:',
  '    name: approval-line',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: "true"',
  '',
].join('\n')

test('#1843: a job id or name: of chief-merge-authorization is a finding in any file', async () => {
  const { scanWorkflowText } = await lib()
  const byJob = scanWorkflowText(CMA_JOB_ID, 'shadow.yml')
  assert.deepEqual(byJob, [{ file: 'shadow.yml', line: 4, context: 'chief-merge-authorization', kind: 'job-id' }])
  const byName = scanWorkflowText(CMA_NAME, 'shadow.yml')
  assert.deepEqual(byName, [{ file: 'shadow.yml', line: 5, context: 'chief-merge-authorization', kind: 'name' }])
  // The empty producer list is not "any file may publish it": the canonical
  // name does not exist, so the same text is a finding in every file.
  assert.deepEqual(scanWorkflowText(CMA_JOB_ID, 'chief-merge-authorization.yml'), [
    { file: 'chief-merge-authorization.yml', line: 4, context: 'chief-merge-authorization', kind: 'job-id' },
  ])
})

test('#1843: approval-line passes only in approval-line.yml and is a finding elsewhere', async () => {
  const { scanWorkflowText } = await lib()
  assert.deepEqual(scanWorkflowText(APPROVAL_LINE, 'approval-line.yml'), [], 'the real producer may publish its own context')
  assert.deepEqual(scanWorkflowText(APPROVAL_LINE, 'shadow.yml'), [
    { file: 'shadow.yml', line: 4, context: 'approval-line', kind: 'job-id' },
    { file: 'shadow.yml', line: 5, context: 'approval-line', kind: 'name' },
  ])
})

test('#1843: the CLI says no workflow file may publish a zero-producer context', async () => {
  const directory = fixture({ 'shadow.yml': CMA_JOB_ID })
  await assert.rejects(
    async () => execFileAsync(process.execPath, [cliPath, '--workflows', directory], { encoding: 'utf8' }),
    (error: NodeJS.ErrnoException & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1, `the gate is the exit code, got ${String(error.code)}`)
      const stderr = String(error.stderr ?? '')
      assert.match(stderr, /shadow\.yml:4/, 'the finding must point at the line to open')
      assert.match(stderr, /chief-merge-authorization/)
      assert.match(stderr, /no workflow file may publish it/, 'an empty producer list must not print "only  may"')
      return true
    },
  )
})
