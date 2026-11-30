import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { SCHEMA_VERSION } from '../src/db.js'

// #1401: two sentences in the tree explain what `PRAGMA user_version` means for
// the upgrade path — the `#1026` comment in `src/db.ts` and the ledger paragraph
// in `docs/architecture.md`. Both once quoted `48` while `SCHEMA_VERSION` moved
// to `49`, and a reader changing the ledger trusts exactly those two places.
//
// The guard asserts the drift class, not the value: a version literal sitting
// beside a `user_version` mention must equal the constant, so the next bump is
// forced to touch every sentence that quotes a number. Quoting the constant
// instead leaves nothing to check and is the preferred form.

const FILES = ['src/db.ts', 'docs/architecture.md']

interface Literal {
  literal: number
  line: number
  text: string
}

// Read the sentence the way a reader does: a standalone number on the line that
// mentions `user_version`, or on the line after it — the architecture prose
// wraps mid-sentence, so "which reads" ends one line and `48` opens the next.
function versionLiterals(text: string): Literal[] {
  const lines = text.split('\n')
  const found: Literal[] = []
  lines.forEach((line, index) => {
    if (!line.includes('user_version')) return
    for (const [offset, candidate] of [line, lines[index + 1] ?? ''].entries()) {
      for (const match of candidate.matchAll(/(?<![\w.$])(\d{2,3})(?![\w.])/g)) {
        found.push({ literal: Number(match[1]), line: index + 1 + offset, text: candidate.trim() })
      }
    }
  })
  return found
}

test('every version literal beside `user_version` equals SCHEMA_VERSION', () => {
  const mismatched: string[] = []
  for (const file of FILES) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const entry of versionLiterals(text)) {
      if (entry.literal === SCHEMA_VERSION) continue
      mismatched.push(`${file}:${String(entry.line)} says ${String(entry.literal)}, SCHEMA_VERSION is ${String(SCHEMA_VERSION)} — ${entry.text}`)
    }
  }
  assert.deepEqual(mismatched, [], 'a `user_version` sentence quotes a number that disagrees with the constant')
})

test('the guard can see a wrong literal, so passing it means something', () => {
  // A guard that reads nothing passes for the wrong reason. This fixture is the
  // shape the two real sentences had before the fix.
  const wrong = versionLiterals('// `PRAGMA user_version` reads 48 on both shapes\n')
  assert.equal(wrong.length, 1)
  assert.equal(wrong[0]?.literal, 48)
  assert.notEqual(48, SCHEMA_VERSION, 'SCHEMA_VERSION has moved past 48; if it moves back the fixture above must change too')
})
