#!/usr/bin/env node
// The promotion receipt: the payload the owner signs somewhere else.
//
// ADR 0003 says a promotion carries an evidence hash and an approver, but
// nothing binds a green evaluation for artifact A to the artifact it promotes,
// and nothing records which rules and which evidence produced the decision.
// This slice produces and verifies the payload only: no key, no signature, no
// `promote()` lattice and no change to the `promotions` table (#427).
//
// The verifier reads the tree, never a secret: it recomputes every digest from
// `dist/` and names each field that disagrees as `mismatch <field>`, so a
// tampered artifact cannot ride along on an otherwise valid receipt.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { DistManifestError, buildManifest, listDistFiles, sha256File } from './dist-manifest.mjs'
import { canonicalJson, sha256Text } from './lib/canonical-json.mjs'

export const RECEIPT_FORMAT = 'fledge-promotion-receipt'
export const RECEIPT_VERSION = 1
export const DEFAULT_RULES_PATH = '.github/agent/risk-rules.json'

export class ReceiptError extends Error {}

function commitOf(root, tag) {
  let out
  try {
    out = execFileSync('git', ['-C', root, 'rev-parse', '--verify', '--end-of-options', `${tag}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    throw new ReceiptError(`tag '${tag}' is not a commit in ${root}`)
  }
  if (!/^[0-9a-f]{40}$/.test(out)) throw new ReceiptError(`tag '${tag}' resolved to '${out}', not a full commit sha`)
  return out
}

// #1544: the count used to default to `1`, so `{"meta":1}`, `{"rows":"abc"}`, a
// scalar and `null` were all signed as "1 row". The receipt promises a count
// "rather than a guess", so a shape it cannot count is refused by name.
function evidenceHash(path) {
  if (!existsSync(path)) throw new ReceiptError(`no evidence file at ${path}`)
  const text = readFileSync(path, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ReceiptError(`evidence file ${path} is not JSON, so its rows cannot be counted`)
  }
  if (Array.isArray(parsed)) return { rows: parsed.length, sha256: sha256Text(text) }
  if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.rows)) return { rows: parsed.rows.length, sha256: sha256Text(text) }
  throw new ReceiptError(`cannot count rows of ${path}: expected an array or {"rows": [...]}`)
}

// #1544: a receipt binds the rules the promotion was decided with, so a rules
// file the tree does not hold is evidence no third party can check. Two escapes
// count as outside: a literal `..` segment, and a symlink whose target resolves
// outside `--root`. Both are refusals, not warnings.
function hasParentSegment(path) {
  return String(path).split(/[\\/]+/).includes('..')
}

function resolvesInside(root, file) {
  let realFile
  let realRoot
  try {
    realFile = realpathSync(file)
    realRoot = realpathSync(root)
  } catch {
    return false
  }
  const rel = relative(realRoot, realFile)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function describe(value) {
  if (value === undefined) return 'nothing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return `a ${typeof value}`
}

function resolveRulesFile(root, rulesPath) {
  if (hasParentSegment(rulesPath)) {
    throw new ReceiptError(`rules.path '${rulesPath}' climbs out of ${root} with '..', so the tree cannot verify it (rules-outside-root)`)
  }
  const file = isAbsolute(rulesPath) ? rulesPath : join(root, rulesPath)
  if (!existsSync(file)) throw new ReceiptError(`no rules file at ${file}, so the rules hash would be a guess`)
  if (!resolvesInside(root, file)) {
    throw new ReceiptError(`rules.path '${rulesPath}' resolves outside ${root}, so the receipt would bind evidence the tree does not hold (rules-outside-root)`)
  }
  // A directory passes `existsSync` and then makes `sha256File` throw EISDIR, so
  // the kind of the file is checked before its digest is read.
  if (!statSync(file).isFile()) {
    throw new ReceiptError(`rules.path '${rulesPath}' is not a regular file, so its digest cannot be compared`)
  }
  return file
}

// #1566: the artifacts are what the tag commits to, so `dist` must be a real
// directory inside `--root`. `buildManifest` gates on `statSync`, which follows a
// link, and `listDistFiles` walks whatever that resolves to, so a `dist` symlink
// signed — and verified — a directory the tree does not hold.
function resolveDistRoot(root) {
  const distDir = join(root, 'dist')
  // A missing `dist` keeps its own refusal, from the walker and the manifest.
  if (!existsSync(distDir)) return distDir
  if (lstatSync(distDir).isSymbolicLink()) {
    throw new ReceiptError(`dist/ at ${distDir} is a symlink, so the receipt would sign a directory the tree does not hold (dist-not-a-directory)`)
  }
  if (!resolvesInside(root, distDir)) {
    throw new ReceiptError(`dist/ at ${distDir} resolves outside ${root}, so the receipt would sign files the tree does not hold (dist-outside-root)`)
  }
  return distDir
}

// #1572: `--evidence` is the third path a receipt reads, and the row count it
// signs came from wherever the path resolved to. Same two escapes as
// `rules.path`: a literal `..` segment, and a symlink whose target resolves
// outside `--root`. A missing file keeps `evidenceHash`'s own refusal, and a
// directory is refused here so the reader never sees a raw EISDIR.
function resolveEvidenceFile(root, evidencePath) {
  if (hasParentSegment(evidencePath)) {
    throw new ReceiptError(`--evidence '${evidencePath}' climbs out of ${root} with '..', so the receipt would sign rows the tree does not hold (evidence-outside-root)`)
  }
  const file = isAbsolute(evidencePath) ? evidencePath : join(root, evidencePath)
  if (!existsSync(file)) return file
  if (!resolvesInside(root, file)) {
    throw new ReceiptError(`--evidence '${evidencePath}' resolves outside ${root}, so the receipt would sign rows the tree does not hold (evidence-outside-root)`)
  }
  if (!statSync(file).isFile()) {
    throw new ReceiptError(`--evidence '${evidencePath}' is not a regular file, so its rows cannot be counted`)
  }
  return file
}

export function buildReceipt(input) {
  const root = input.root ?? process.cwd()
  if (!input.tag) throw new ReceiptError('--tag is required to build a receipt')
  const commit = commitOf(root, input.tag)

  let artifacts
  try {
    artifacts = buildManifest(resolveDistRoot(root), commit).files
  } catch (error) {
    if (error instanceof DistManifestError) throw new ReceiptError(`no artifacts to bind: ${error.message}`)
    throw error
  }

  const rulesPath = input.rulesPath ?? DEFAULT_RULES_PATH
  const rulesFile = resolveRulesFile(root, rulesPath)

  return {
    format: RECEIPT_FORMAT,
    version: RECEIPT_VERSION,
    tag: input.tag,
    commit,
    artifacts,
    rules: { path: rulesPath, sha256: sha256File(rulesFile) },
    evidence: input.evidencePath ? evidenceHash(resolveEvidenceFile(root, input.evidencePath)) : null,
  }
}

export function receiptJson(receipt) {
  return canonicalJson(receipt)
}

// The tree is the authority. Every artifact the receipt names must still hash to
// the digest it recorded, and every file in `dist/` must be one of them: an
// added file is an unrecorded artifact, which is exactly what a receipt exists
// to refuse.
export function verifyReceipt(input) {
  const root = input.root ?? process.cwd()
  let receipt = input.receipt
  if (typeof receipt === 'string') {
    try {
      receipt = JSON.parse(receipt)
    } catch {
      throw new ReceiptError('the receipt is not JSON')
    }
  }
  // #1536 B1: `null` parses, so the shape has to be refused before any field is
  // read, or a hand-edited file crashes the CLI instead of being named.
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new ReceiptError('the receipt is not an object')
  }
  const mismatches = []

  if (receipt.format !== RECEIPT_FORMAT || receipt.version !== RECEIPT_VERSION) mismatches.push('format')

  // #1544: `[]`, `null`, `7` and `true` all read as "no artifacts", and a tree
  // whose walk found nothing then agreed with them and printed `ok`.
  const expected = receipt.artifacts
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new ReceiptError(`artifacts in the receipt is not an object: got ${describe(expected)}, so the receipt cannot be verified`)
  }

  const distRoot = resolveDistRoot(root)
  const actual = new Map()
  // #1536 B2: a missing tree is a refusal with the path in it, not an ENOENT
  // from deep inside the walker.
  let files
  try {
    files = listDistFiles(distRoot)
  } catch (error) {
    if (error instanceof DistManifestError || error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new ReceiptError(`no dist/ at ${distRoot}, so the tree cannot be verified`)
    }
    throw error
  }
  // A walk that found nothing cannot bind anything: `buildReceipt` refuses the
  // same tree, so a verifier answering `ok` on it contradicts the writer.
  if (files.length === 0) throw new ReceiptError(`no artifacts under ${distRoot}, so the tree cannot be verified`)
  for (const rel of files) actual.set(rel, sha256File(join(distRoot, rel)))
  for (const rel of [...new Set([...Object.keys(expected), ...actual.keys()])].sort()) {
    if (expected[rel] !== actual.get(rel)) mismatches.push(`dist/${rel}`)
  }

  // #1536 B3: the rules digest is mandatory. `buildReceipt` always writes it and
  // refuses a missing rules file, so a `null` here is a hand-edited payload and
  // skipping the comparison would answer `ok` on it.
  const rules = receipt.rules
  const rulesPath = typeof rules?.path === 'string' ? rules.path : null
  const rulesSha = typeof rules?.sha256 === 'string' ? rules.sha256 : null
  if (rulesPath === null || !/^[0-9a-f]{64}$/.test(rulesSha ?? '')) {
    // A `null` rules field is a hand-edited payload (the writer always writes
    // it), so it is a mismatch on the field rather than a crash (#1536 B3).
    mismatches.push('rules')
  } else {
    // A path the writer could have produced still gets the deeper refusals:
    // missing, not a regular file, outside the tree — each exits 2 by name.
    const file = resolveRulesFile(root, rulesPath)
    if (sha256File(file) !== rulesSha) mismatches.push('rules')
  }

  return { ok: mismatches.length === 0, mismatches }
}

function argValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

export function main(argv) {
  try {
    const root = argValue(argv, '--root') ?? process.cwd()
    const rules = argValue(argv, '--rules')
    const evidence = argValue(argv, '--evidence')

    const verifyPath = argValue(argv, '--verify')
    if (verifyPath !== null) {
      if (!existsSync(verifyPath)) throw new ReceiptError(`no receipt at ${verifyPath}`)
      const result = verifyReceipt({ root, receipt: readFileSync(verifyPath, 'utf8') })
      if (result.ok) {
        process.stdout.write('ok\n')
        return 0
      }
      for (const field of result.mismatches) process.stdout.write(`mismatch ${field}\n`)
      return 1
    }

    const tag = argValue(argv, '--tag')
    const out = argValue(argv, '--out')
    if (tag === null || out === null) {
      throw new ReceiptError('usage: receipt.mjs --tag <tag> --out <file> [--root <dir>] [--rules <path>] [--evidence <file>], or --verify <file>')
    }
    const receipt = buildReceipt({ root, tag, rulesPath: rules, evidencePath: evidence })
    writeFileSync(out, receiptJson(receipt))
    process.stdout.write(`receipt: ${out} tag=${receipt.tag} commit=${receipt.commit}\n`)
    return 0
  } catch (error) {
    if (error instanceof ReceiptError) {
      process.stderr.write(`receipt: ${error.message}\n`)
      return 2
    }
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
