import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RECEIPT_FORMAT, RECEIPT_VERSION, buildReceipt, receiptJson, verifyReceipt } from '../scripts/receipt.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fledge Test',
  GIT_AUTHOR_EMAIL: 'test@fledge.invalid',
  GIT_COMMITTER_NAME: 'Fledge Test',
  GIT_COMMITTER_EMAIL: 'test@fledge.invalid',
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim()
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

// A tree the owner would sign: a real commit, a tag pointing at it, and the two
// artifacts a build emits.
function tree(t: { after?: (root: string) => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fledge-receipt-'))
  mkdirSync(join(root, 'dist', 'sub'), { recursive: true })
  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("main")\n')
  writeFileSync(join(root, 'dist', 'sub', 'lib.js'), 'export const lib = 1\n')
  writeFileSync(join(root, 'rules.json'), '{"rules":[{"path":"scripts/**","tier":"T3"}]}\n')
  writeFileSync(join(root, 'evidence.json'), '[{"id":"p1","decision":"promote"}]\n')
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'tree under test')
  git(root, 'tag', 'v0.6.1')
  t.after?.(root)
  return root
}

test('#427 the receipt names the tag, its commit and one digest per dist artifact', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receipt = buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') })

  assert.equal(receipt.format, RECEIPT_FORMAT)
  assert.equal(receipt.version, RECEIPT_VERSION)
  assert.equal(receipt.tag, 'v0.6.1')
  assert.equal(receipt.commit, git(root, 'rev-parse', 'v0.6.1^{commit}'))
  assert.match(receipt.commit, /^[0-9a-f]{40}$/)
  assert.deepEqual(receipt.artifacts, {
    'main.js': digest('console.log("main")\n'),
    'sub/lib.js': digest('export const lib = 1\n'),
  })
  const rules = receipt.rules
  const evidence = receipt.evidence
  assert.ok(rules !== null)
  assert.ok(evidence !== null)
  assert.equal(rules.sha256, digest('{"rules":[{"path":"scripts/**","tier":"T3"}]}\n'))
  assert.equal(rules.path, join(root, 'rules.json'))
  assert.equal(evidence.sha256, digest('[{"id":"p1","decision":"promote"}]\n'))
  assert.equal(evidence.rows, 1)
})

test('#427 an untouched tree verifies as ok, and needs no key to do it', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receipt = buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') })
  const result = verifyReceipt({ root, receipt })
  assert.deepEqual(result, { ok: true, mismatches: [] })
})

test('#427 one altered artifact is named as mismatch dist/<file>, not a generic failure', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receipt = buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') })
  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("tampered")\n')
  const result = verifyReceipt({ root, receipt })
  assert.equal(result.ok, false)
  assert.deepEqual(result.mismatches, ['dist/main.js'])
})

test('#427 an added artifact and a dropped artifact are both mismatches', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receipt = buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') })
  writeFileSync(join(root, 'dist', 'extra.js'), 'export const extra = 1\n')
  rmSync(join(root, 'dist', 'sub', 'lib.js'))
  const result = verifyReceipt({ root, receipt })
  assert.equal(result.ok, false)
  assert.deepEqual(result.mismatches.sort(), ['dist/extra.js', 'dist/sub/lib.js'])
})

test('#427 the canonical bytes are stable across two runs over the same tree', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const once = receiptJson(buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') }))
  const twice = receiptJson(buildReceipt({ root, tag: 'v0.6.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') }))
  assert.equal(once, twice)
  assert.ok(once.endsWith('\n'))
  const keys = Object.keys(JSON.parse(once))
  assert.deepEqual(keys, [...keys].sort())
})

test('#427 a receipt without evidence records an empty evidence hash instead of guessing it', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receipt = buildReceipt({ root, tag: 'v0.6.1', rulesPath: join(root, 'rules.json') })
  assert.equal(receipt.evidence, null)
})

test('#427 the source carries no key read, no signature and no --key flag', () => {
  const source = ['scripts/receipt.mjs', 'scripts/lib/canonical-json.mjs']
    .map((path) => readFileSync(join(ROOT, path), 'utf8'))
    .join('\n')
  assert.doesNotMatch(source, /--key\b/)
  assert.doesNotMatch(source, /createPrivateKey|createSign|createVerify/)
  assert.doesNotMatch(source, /private[_-]?key|\.pem\b|BEGIN [A-Z ]*PRIVATE KEY/)
})

test('#427 the CLI writes the file it is told to write and verifies it back', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const out = join(root, 'receipt.json')
  const write = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts', 'receipt.mjs'), '--tag', 'v0.6.1', '--out', out, '--evidence', join(root, 'evidence.json'), '--rules', join(root, 'rules.json')],
    { cwd: root, encoding: 'utf8' },
  )
  assert.match(write, /receipt: /)
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).tag, 'v0.6.1')

  const ok = execFileSync(process.execPath, [join(ROOT, 'scripts', 'receipt.mjs'), '--verify', out], { cwd: root, encoding: 'utf8' })
  assert.equal(ok.trim(), 'ok')

  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("tampered")\n')
  let raw = ''
  let status = 0
  try {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'receipt.mjs'), '--verify', out], { cwd: root, encoding: 'utf8' })
  } catch (error) {
    const failure = error as { status?: number; stdout?: string }
    status = failure.status ?? 0
    raw = failure.stdout ?? ''
  }
  assert.equal(status, 1)
  assert.equal(raw.trim(), 'mismatch dist/main.js')
})

// #1536 B1–B3: the verifier failed open on three hand-edited receipts. A
// verifier that answers `ok` on a shape the writer cannot emit is worse than no
// verifier, because the release host reads `ok` as evidence.

function verifyExit(root: string, receiptPath: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [join(ROOT, 'scripts', 'receipt.mjs'), '--verify', receiptPath], { cwd: root, encoding: 'utf8' })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return { status: failure.status ?? 0, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

function built(root: string): string {
  const out = join(root, 'receipt.json')
  execFileSync(
    process.execPath,
    [join(ROOT, 'scripts', 'receipt.mjs'), '--tag', 'v0.6.1', '--out', out, '--evidence', join(root, 'evidence.json'), '--rules', join(root, 'rules.json')],
    { cwd: root, encoding: 'utf8' },
  )
  return out
}

test('#1536 B1 a receipt that parses to null is refused by name, not by a TypeError', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receiptPath = join(root, 'null.json')
  writeFileSync(receiptPath, 'null\n')

  const result = verifyExit(root, receiptPath)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /the receipt is not an object/)
  assert.doesNotMatch(result.stderr, /TypeError/)
})

test('#1536 B2 a tree without dist/ is refused by name, not with an ENOENT stack', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receiptPath = built(root)
  rmSync(join(root, 'dist'), { recursive: true, force: true })

  const result = verifyExit(root, receiptPath)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /no dist\/ at /)
  assert.doesNotMatch(result.stderr, /ENOENT/)
})

test('#1536 B3 a receipt with rules: null does not verify ok after the rules file changes', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receiptPath = built(root)
  const forged = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>
  forged.rules = null
  writeFileSync(receiptPath, `${JSON.stringify(forged)}\n`)
  writeFileSync(join(root, 'rules.json'), '{"rules":[{"path":"src/**","tier":"T2"}]}\n')

  // The writer can never emit this shape, so the verifier must not accept it.
  assert.deepEqual(verifyReceipt({ root, receipt: readFileSync(receiptPath, 'utf8') }), { ok: false, mismatches: ['rules'] })
  const result = verifyExit(root, receiptPath)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /mismatch rules/)
})

// #1544: four shapes the writer cannot emit still verified `ok`, or crashed with
// a stack instead of a name. `ok` is what the release host reads, so every one
// of them either refuses by name (exit 2) or names the field that disagrees.

function run(root: string, ...args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [join(ROOT, 'scripts', 'receipt.mjs'), ...args], { cwd: root, encoding: 'utf8' })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return { status: failure.status ?? 0, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

// A receipt built for the tree, then edited the way a hand-written payload would
// be. The writer can no longer emit the shapes below, which is the point.
function forged(root: string, change: (payload: Record<string, unknown>) => void): string {
  const out = built(root)
  const payload = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>
  change(payload)
  writeFileSync(out, `${JSON.stringify(payload)}\n`)
  return out
}

test('#1544 an empty dist/ is refused by name instead of verifying ok', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receiptPath = forged(root, (payload) => {
    payload.artifacts = {}
  })
  rmSync(join(root, 'dist'), { recursive: true, force: true })
  mkdirSync(join(root, 'dist'))

  // The walk found nothing and the receipt names nothing, so the two agree:
  // before the fix this prints `ok` and exits 0 while `buildReceipt` refuses.
  const result = verifyExit(root, receiptPath)
  assert.equal(result.status, 2, result.stdout)
  assert.match(result.stderr, /no artifacts under .*dist/)
  assert.doesNotMatch(result.stderr, / {4}at /)
})

test('#1544 a rules.path that is a directory is refused by name, not with an EISDIR stack', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const receiptPath = built(root)
  rmSync(join(root, 'rules.json'))
  mkdirSync(join(root, 'rules.json'))

  const result = verifyExit(root, receiptPath)
  assert.equal(result.status, 2, result.stdout)
  assert.match(result.stderr, /rules\.path/)
  assert.match(result.stderr, /not a regular file/)
  assert.doesNotMatch(result.stderr, /EISDIR| {4}at /)
})

for (const [label, value] of [
  ['an array', []],
  ['null', null],
  ['a number', 7],
  ['a boolean', true],
] as const) {
  test(`#1544 artifacts as ${label} is a named refusal, not an empty artifact set`, () => {
    const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
    const receiptPath = forged(root, (payload) => {
      payload.artifacts = value
    })

    const result = verifyExit(root, receiptPath)
    assert.equal(result.status, 2, result.stdout)
    assert.match(result.stderr, /artifacts/)
    assert.doesNotMatch(result.stderr, / {4}at /)
  })
}

test('#1544 a row count the writer cannot take is refused instead of signed as a guess', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const evidence = join(root, 'evidence.json')
  const out = join(root, 'receipt.json')

  for (const [label, text] of [
    ['an object without rows', '{"meta":1}\n'],
    ['rows that is a string', '{"rows":"abc"}\n'],
    ['rows that is an object', '{"rows":{"a":1,"b":2}}\n'],
    ['a JSON scalar', 'null\n'],
  ] as const) {
    writeFileSync(evidence, text)
    const result = run(root, '--tag', 'v0.6.1', '--out', out, '--evidence', evidence, '--rules', join(root, 'rules.json'))
    assert.equal(result.status, 2, `${label}: ${result.stdout}`)
    assert.match(result.stderr, /cannot count rows of /, label)
  }

  // The honest shapes keep working: an export with a `rows` array signs its
  // real length, and a bare array still counts its entries.
  writeFileSync(evidence, '{"rows":[{"id":"p1"},{"id":"p2"}]}\n')
  const object = run(root, '--tag', 'v0.6.1', '--out', out, '--evidence', evidence, '--rules', join(root, 'rules.json'))
  assert.equal(object.status, 0, object.stderr)
  assert.equal((JSON.parse(readFileSync(out, 'utf8')) as { evidence: { rows: number } }).evidence.rows, 2)
})

test('#1544 a rules.path outside --root is refused by name, through .. and through a symlink', () => {
  const root = tree({ after: (dir) => process.on('exit', () => rmSync(dir, { recursive: true, force: true })) })
  const outside = mkdtempSync(join(tmpdir(), 'fledge-outside-'))
  process.on('exit', () => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'rules.json'), '{"rules":[{"path":"src/**","tier":"T2"}]}\n')
  const outsideSha = digest('{"rules":[{"path":"src/**","tier":"T2"}]}\n')

  // (a) the writer refuses the flag
  const build = run(root, '--tag', 'v0.6.1', '--out', join(root, 'receipt.json'), '--evidence', join(root, 'evidence.json'), '--rules', join(outside, 'rules.json'))
  assert.equal(build.status, 2, build.stdout)
  assert.match(build.stderr, /rules-outside-root/)

  // (b) a receipt that names the absolute outside file, digest correct
  const absolute = forged(root, (payload) => {
    payload.rules = { path: join(outside, 'rules.json'), sha256: outsideSha }
  })
  const byPath = verifyExit(root, absolute)
  assert.equal(byPath.status, 2, byPath.stdout)
  assert.match(byPath.stderr, /rules-outside-root/)

  // (c) the same escape as a symlink inside the tree
  symlinkSync(join(outside, 'rules.json'), join(root, 'rules-link.json'))
  const linked = forged(root, (payload) => {
    payload.rules = { path: 'rules-link.json', sha256: outsideSha }
  })
  const byLink = verifyExit(root, linked)
  assert.equal(byLink.status, 2, byLink.stdout)
  assert.match(byLink.stderr, /rules-outside-root/)

  // (d) a `..` path counts as outside even when it lands back inside the tree
  const dotted = forged(root, (payload) => {
    payload.rules = { path: 'sub/../rules.json', sha256: digest('{"rules":[{"path":"scripts/**","tier":"T3"}]}\n') }
  })
  const byDot = verifyExit(root, dotted)
  assert.equal(byDot.status, 2, byDot.stdout)
  assert.match(byDot.stderr, /rules-outside-root/)
})

// #1566: `dist/` is what the tag commits to, so a link there signs — and
// verifies — a directory the tree does not hold.
function linkedTree(target: (root: string) => string) {
  const root = mkdtempSync(join(tmpdir(), 'fledge-receipt-link-'))
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("main")\n')
  writeFileSync(join(root, 'rules.json'), '{"rules":[]}\n')
  writeFileSync(join(root, 'evidence.json'), '[]\n')
  const target_ = target(root)
  if (target_ !== join(root, 'dist')) {
    rmSync(join(root, 'dist'), { recursive: true, force: true })
    symlinkSync(target_, join(root, 'dist'))
  }
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'tree under test')
  git(root, 'tag', 'v0.0.1')
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  return root
}

function buildLinked(root: string) {
  return buildReceipt({ root, tag: 'v0.0.1', evidencePath: join(root, 'evidence.json'), rulesPath: join(root, 'rules.json') })
}

test('#1566 a dist/ symlink to an outside directory is refused by name, not walked', () => {
  const outside = mkdtempSync(join(tmpdir(), 'fledge-receipt-outside-'))
  writeFileSync(join(outside, 'secret.txt'), 'outside content\n')
  process.on('exit', () => rmSync(outside, { recursive: true, force: true }))
  const root = linkedTree(() => outside)
  assert.throws(() => buildLinked(root), /dist\/ at .* is a symlink/)
})

test('#1566 a dist/ symlink back inside root is still refused: the rule is a real directory', () => {
  const root = linkedTree((dir) => {
    mkdirSync(join(dir, 'built'), { recursive: true })
    writeFileSync(join(dir, 'built', 'main.js'), 'console.log("main")\n')
    return join(dir, 'built')
  })
  assert.throws(() => buildLinked(root), /dist\/ at .* is a symlink/)
})

test('#1566 verify refuses a linked dist/ instead of answering ok on files outside the tree', () => {
  const root = linkedTree((dir) => join(dir, 'dist'))
  const receipt = buildLinked(root)
  assert.deepEqual(verifyReceipt({ root, receipt }), { ok: true, mismatches: [] })
  mkdirSync(join(root, 'elsewhere'), { recursive: true })
  writeFileSync(join(root, 'elsewhere', 'main.js'), 'console.log("main")\n')
  rmSync(join(root, 'dist'), { recursive: true, force: true })
  symlinkSync(join(root, 'elsewhere'), join(root, 'dist'))
  assert.throws(() => verifyReceipt({ root, receipt }), /dist\/ at .* is a symlink/)
})

test('#1572 a --evidence symlink that resolves outside root is refused by name, not signed', () => {
  const outside = mkdtempSync(join(tmpdir(), 'fledge-evidence-outside-'))
  writeFileSync(join(outside, 'evidence.json'), '[{"id":"forged","decision":"promote"}]\n')
  process.on('exit', () => rmSync(outside, { recursive: true, force: true }))
  const root = mkdtempSync(join(tmpdir(), 'fledge-evidence-'))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("main")\n')
  writeFileSync(join(root, 'rules.json'), '{"rules":[]}\n')
  symlinkSync(join(outside, 'evidence.json'), join(root, 'evidence.json'))
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 't'); git(root, 'tag', 'v0.0.1')
  assert.throws(
    () => buildReceipt({ root, tag: 'v0.0.1', rulesPath: join(root, 'rules.json'), evidencePath: join(root, 'evidence.json') }),
    /--evidence '.*' resolves outside .* \(evidence-outside-root\)/,
  )
})

test('#1572 a --evidence path that climbs out with .. is refused by name', () => {
  const root = tree()
  assert.throws(
    () => buildReceipt({ root, tag: 'v0.6.1', rulesPath: join(root, 'rules.json'), evidencePath: '../outside.json' }),
    /--evidence '\.\.\/outside\.json' climbs out of .* \(evidence-outside-root\)/,
  )
})

test('#1572 a directory at --evidence is refused by name, not EISDIR', () => {
  const root = tree()
  mkdirSync(join(root, 'evidence-dir'))
  assert.throws(
    () => buildReceipt({ root, tag: 'v0.6.1', rulesPath: join(root, 'rules.json'), evidencePath: join(root, 'evidence-dir') }),
    /--evidence '.*evidence-dir' is not a regular file, so its rows cannot be counted/,
  )
})

test('#1572 a legitimate --evidence inside root still counts rows and digests the file', () => {
  const root = tree()
  const text = '[{"id":"p1","decision":"promote"}]\n'
  const receipt = buildReceipt({ root, tag: 'v0.6.1', rulesPath: join(root, 'rules.json'), evidencePath: join(root, 'evidence.json') })
  assert.deepEqual(receipt.evidence, { rows: 1, sha256: digest(text) })
})

test('#1572 a missing --evidence keeps its own refusal, so the new check does not shadow it', () => {
  const root = tree()
  assert.throws(
    () => buildReceipt({ root, tag: 'v0.6.1', rulesPath: join(root, 'rules.json'), evidencePath: join(root, 'absent.json') }),
    /no evidence file at /,
  )
})
