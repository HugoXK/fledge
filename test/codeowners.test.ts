import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  CODEOWNERS_PATHS,
  MAX_FILE_BYTES,
  MAX_PATTERN_LENGTH,
  MAX_PATTERN_STARS,
  MAX_RULES,
  codeownersFor,
  compileCodeowners,
  matchCodeowners,
  parseCodeowners,
} from '../src/lib/codeowners.js'

// #1394: parsing and matching only — no routing, no store, no network. Two
// things the card is explicit about and this file pins: the file is located in
// GitHub's documented order (`.github/`, root, `docs/`, first found wins), and a
// changed path takes the **last** matching rule, not the first.

const THREE = {
  '.github/CODEOWNERS': '/src/auth/ @auth-team\n',
  CODEOWNERS: '/src/ @root-team\n',
  'docs/CODEOWNERS': '/src/ @docs-team\n',
}

test('the documented order decides which file is read', () => {
  assert.deepEqual(CODEOWNERS_PATHS, ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'])
  assert.equal(codeownersFor(THREE, 'src/auth/session.ts').owners?.[0], '@auth-team', 'with all three present, .github/ is the file that is read')
  assert.equal(codeownersFor(THREE, 'src/app.ts').kind, 'no-match', 'finding .github/ stops the search: the root and docs/ files are not consulted')

  assert.equal(codeownersFor({ CODEOWNERS: '/src/ @root-team\n', 'docs/CODEOWNERS': '/src/ @docs-team\n' }, 'src/app.ts').owners?.[0], '@root-team')
  assert.equal(codeownersFor({ 'docs/CODEOWNERS': '/src/ @docs-team\n' }, 'src/app.ts').owners?.[0], '@docs-team')
})

test('a missing file is a named outcome, not an error', () => {
  const result = codeownersFor({ 'README.md': '# nothing here\n' }, 'src/app.ts')
  assert.equal(result.kind, 'missing')
  assert.equal(result.owners, null)
})

test('the last matching rule decides, not the first', () => {
  const files = { CODEOWNERS: '* @everyone\n/src/auth/ @auth-team\n' }
  const auth = codeownersFor(files, 'src/auth/session.ts')
  assert.equal(auth.kind, 'matched')
  assert.deepEqual(auth.owners, ['@auth-team'])
  assert.equal(auth.pattern, '/src/auth/')
  const other = codeownersFor(files, 'src/jobs/service.ts')
  assert.deepEqual(other.owners, ['@everyone'], 'the broad rule still catches everything else')
})

test('an unmatched path is its own outcome, distinct from a missing file', () => {
  const result = codeownersFor({ CODEOWNERS: '/src/auth/ @auth-team\n' }, 'README.md')
  assert.equal(result.kind, 'no-match')
  assert.equal(result.owners, null)
  assert.notEqual(result.kind, codeownersFor({}, 'README.md').kind)
})

test('a malformed line throws a named error with its line number', () => {
  assert.throws(() => parseCodeowners('* @everyone\n\n/src/auth/\n'), (error: unknown) => {
    const failure = error as Error & { line?: number; name: string }
    assert.equal(failure.name, 'CodeownersParseError')
    assert.equal(failure.line, 3, 'the empty owner list is on line 3')
    return true
  })
  assert.throws(() => parseCodeowners('!\n'), (error: unknown) => {
    const failure = error as Error & { line?: number }
    assert.equal(failure.line, 1)
    return true
  })
  assert.throws(() => parseCodeowners('* not-an-owner\n'), /line 1/)
})

test('owner strings never leak between two fixtures in one process', () => {
  const one = codeownersFor({ CODEOWNERS: '* @team-one\n' }, 'a.ts')
  const two = codeownersFor({ CODEOWNERS: '* @team-two\n' }, 'a.ts')
  assert.deepEqual(one.owners, ['@team-one'])
  assert.deepEqual(two.owners, ['@team-two'])
  assert.notDeepEqual(one.owners, two.owners)
})

test('the gitignore-shaped subset: anchored patterns, * that stops at /, ** that does not, directories', () => {
  const files = { CODEOWNERS: '/src/*.ts @flat\n/docs/**/guide.md @guides\n/deploy/ @ops\n' }
  assert.deepEqual(codeownersFor(files, 'src/a.ts').owners, ['@flat'])
  assert.equal(codeownersFor(files, 'src/nested/a.ts').kind, 'no-match', '`*` does not cross a slash')
  assert.deepEqual(codeownersFor(files, 'docs/a/b/guide.md').owners, ['@guides'])
  assert.deepEqual(codeownersFor(files, 'deploy/anything/here.yml').owners, ['@ops'])
})

test('the module makes no network call and imports no GitHub client', () => {
  const source = readFileSync(new URL('../src/lib/codeowners.ts', import.meta.url), 'utf8')
  assert.equal(/fetch\(/.test(source), false, 'no network call')
  assert.equal(/(?:^|\n)\s*import[^\n]*github/i.test(source), false, 'no GitHub client import')
})

// #1912: only a `**` that is its own path segment (`**/`, `/**`, `/**/`) is a
// cross-slash globstar. Consecutive asterisks embedded in a segment are regular
// asterisks that stop at `/`.
test('an embedded ** is a regular asterisk and does not cross a slash', () => {
  const files = { CODEOWNERS: '/docs/**.md @docs\n' }
  assert.equal(codeownersFor(files, 'docs/a/b.md').kind, 'no-match', '`**` embedded before `.md` is not a globstar')
  const single = codeownersFor(files, 'docs/a.md')
  assert.equal(single.kind, 'matched')
  assert.deepEqual(single.owners, ['@docs'])

  const foo = { CODEOWNERS: '/foo**bar @foo\n' }
  assert.equal(codeownersFor(foo, 'foo/bar').kind, 'no-match', '`foo**bar` does not cross `/`')
  assert.equal(codeownersFor(foo, 'fooXXbar').kind, 'matched')
  const mid = { CODEOWNERS: '/a/**b/c @mid\n' }
  assert.equal(codeownersFor(mid, 'a/x/yb/c').kind, 'no-match')
  assert.equal(codeownersFor(mid, 'a/xb/c').kind, 'matched')
})

test('segment-boundary ** stays a cross-slash globstar in all three forms', () => {
  const middle = { CODEOWNERS: '/docs/**/guide.md @guides\n' }
  assert.equal(codeownersFor(middle, 'docs/a/b/guide.md').kind, 'matched')
  assert.equal(codeownersFor(middle, 'docs/guide.md').kind, 'matched', '`/**/` may match zero directories')
  const leading = { CODEOWNERS: '**/notes.md @notes\n' }
  assert.equal(codeownersFor(leading, 'a/b/notes.md').kind, 'matched')
  const trailing = { CODEOWNERS: '/docs/** @docs\n' }
  assert.equal(codeownersFor(trailing, 'docs/a/b.md').kind, 'matched')
})

// #1395 Security ①: matching is a dynamic program, so the worst accepted
// pattern over a 255-character path costs a bounded number of steps — no
// `RegExp` backtracking. The star cap is 16, so a 10-star pattern is accepted
// and must still return inside the budget.
test('a 10-star adversarial pattern over a 255-character path stays inside the 50ms budget', () => {
  const pattern = `/${'*a'.repeat(10)}b`
  const path = 'a'.repeat(255)
  const started = performance.now()
  assert.equal(codeownersFor({ CODEOWNERS: `${pattern} @owner\n` }, path).kind, 'no-match')
  const elapsed = performance.now() - started
  assert.ok(elapsed < 50, `the worst accepted pattern took ${elapsed.toFixed(1)}ms`)
})

test('a 3000-path decision against a file at the rule cap stays under a second', () => {
  const rules = Array.from({ length: MAX_RULES }, (_, index) => `/pkg${String(index)}/src/ @owner${String(index)}`).join('\n')
  const parsed = compileCodeowners({ CODEOWNERS: `${rules}\n` })
  assert.ok(parsed !== null)
  const started = performance.now()
  for (let index = 0; index < 3000; index += 1) {
    matchCodeowners(parsed, `pkg${String(index % MAX_RULES)}/src/mod${String(index)}.ts`)
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `3000 paths took ${elapsed.toFixed(1)}ms`)
})

// #1395 Security ⑤: the matcher recursed once per path character, so a long
// path threw `RangeError` and a legitimate path degraded to
// `routing_unavailable`. 4096 is the longest path git permits.
test('a 4096-character path matches without exhausting the stack', () => {
  const path = `${'a'.repeat(4093)}.ts`
  assert.equal(path.length, 4096)
  const result = codeownersFor({ CODEOWNERS: '*.ts @owner\n' }, path)
  assert.equal(result.kind, 'matched', 'a long path is matched, not refused')
})

// #1911: the 64 KiB cap is a byte cap, so a multi-byte comment that fits in
// UTF-16 units but exceeds 64 KiB of UTF-8 must be refused, and the exact byte
// boundary stays accepted.
test('the parser applies the file cap to UTF-8 bytes, not UTF-16 code units', () => {
  const accented = `#${'é'.repeat(65535)}`
  assert.equal(accented.length, 65536)
  assert.equal(Buffer.byteLength(accented, 'utf8'), 131071)
  assert.throws(() => parseCodeowners(accented), /larger than 65536 bytes/)

  const cjk = `#${'中'.repeat(30000)}`
  assert.equal(Buffer.byteLength(cjk, 'utf8'), 90001)
  assert.throws(() => parseCodeowners(cjk), /larger than 65536 bytes/)

  const emoji = `#${'😀'.repeat(20000)}`
  assert.equal(Buffer.byteLength(emoji, 'utf8'), 80001)
  assert.throws(() => parseCodeowners(emoji), /larger than 65536 bytes/)
})

test('a file of exactly MAX_FILE_BYTES UTF-8 bytes is accepted while one more byte is refused', () => {
  const atCap = `#${'中'.repeat(21845)}`
  assert.equal(Buffer.byteLength(atCap, 'utf8'), MAX_FILE_BYTES)
  assert.equal(parseCodeowners(atCap).length, 0, 'a comments-only file at the byte cap parses')

  const overCap = `${atCap}a`
  assert.equal(Buffer.byteLength(overCap, 'utf8'), MAX_FILE_BYTES + 1)
  assert.throws(() => parseCodeowners(overCap), /larger than 65536 bytes/)
})

test('the parser refuses an unbounded pattern, a star pile, an oversized file and too many rules', () => {
  const long = `/${'a'.repeat(MAX_PATTERN_LENGTH)} @owner\n`
  assert.throws(() => parseCodeowners(long), /longer than 200 characters/)
  const stars = `/${'*'.repeat(MAX_PATTERN_STARS + 1)} @owner\n`
  assert.throws(() => parseCodeowners(stars), /more than 16 stars/)
  const oversized = `/${'a'.repeat(MAX_FILE_BYTES)} @owner\n`
  assert.throws(() => parseCodeowners(oversized), /larger than 65536 bytes/)
  const many = Array.from({ length: MAX_RULES + 1 }, (_, index) => `/p${String(index)} @owner\n`).join('')
  assert.throws(() => parseCodeowners(many), /more than 128 rules/)
})

test('a malformed owner token is masked before it reaches the error message', () => {
  assert.throws(() => parseCodeowners('* @victim@example.com\n'), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    assert.equal(message.includes('victim@example.com'), false, 'the address is not quoted back')
    assert.match(message, /@v\*\*\*/)
    return true
  })
})
