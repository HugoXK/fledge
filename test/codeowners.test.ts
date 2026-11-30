import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { CODEOWNERS_PATHS, codeownersFor, parseCodeowners } from '../src/lib/codeowners.js'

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
