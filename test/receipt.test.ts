import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
