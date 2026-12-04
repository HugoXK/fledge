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
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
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

function evidenceHash(path) {
  if (!existsSync(path)) throw new ReceiptError(`no evidence file at ${path}`)
  const text = readFileSync(path, 'utf8')
  let rows = 1
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) rows = parsed.length
    else if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.rows)) rows = parsed.rows.length
  } catch {
    throw new ReceiptError(`evidence file ${path} is not JSON, so its rows cannot be counted`)
  }
  return { rows, sha256: sha256Text(text) }
}

export function buildReceipt(input) {
  const root = input.root ?? process.cwd()
  if (!input.tag) throw new ReceiptError('--tag is required to build a receipt')
  const commit = commitOf(root, input.tag)

  let artifacts
  try {
    artifacts = buildManifest(join(root, 'dist'), commit).files
  } catch (error) {
    if (error instanceof DistManifestError) throw new ReceiptError(`no artifacts to bind: ${error.message}`)
    throw error
  }

  const rulesPath = input.rulesPath ?? DEFAULT_RULES_PATH
  const rulesFile = isAbsolute(rulesPath) ? rulesPath : join(root, rulesPath)
  if (!existsSync(rulesFile)) throw new ReceiptError(`no rules file at ${rulesFile}, so the rules hash would be a guess`)

  return {
    format: RECEIPT_FORMAT,
    version: RECEIPT_VERSION,
    tag: input.tag,
    commit,
    artifacts,
    rules: { path: rulesPath, sha256: sha256File(rulesFile) },
    evidence: input.evidencePath ? evidenceHash(input.evidencePath) : null,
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

  const distRoot = join(root, 'dist')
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
  for (const rel of files) actual.set(rel, sha256File(join(distRoot, rel)))
  const expected = receipt.artifacts ?? {}
  for (const rel of [...new Set([...Object.keys(expected), ...actual.keys()])].sort()) {
    if (expected[rel] !== actual.get(rel)) mismatches.push(`dist/${rel}`)
  }

  // #1536 B3: the rules digest is mandatory. `buildReceipt` always writes it and
  // refuses a missing rules file, so a `null` here is a hand-edited payload and
  // skipping the comparison would answer `ok` on it.
  const rules = receipt.rules
  const rulesPath = typeof rules?.path === 'string' ? rules.path : null
  const rulesSha = typeof rules?.sha256 === 'string' ? rules.sha256 : null
  const file = rulesPath ? (isAbsolute(rulesPath) ? rulesPath : join(root, rulesPath)) : null
  if (file === null || !/^[0-9a-f]{64}$/.test(rulesSha ?? '') || !existsSync(file) || sha256File(file) !== rulesSha) {
    mismatches.push('rules')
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
