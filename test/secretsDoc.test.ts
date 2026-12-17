import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The inventory is only worth having if it is complete enough to rotate from and
// cannot itself become the leak. These tests pin both: every secret the example
// configuration asks for has a row with all nine fields, and no row contains a
// value-shaped string.

const root = fileURLToPath(new URL('..', import.meta.url))
const inventory = readFileSync(`${root}docs/secrets.md`, 'utf8')
const envExample = readFileSync(`${root}.env.example`, 'utf8')
const packageJson = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as {
  scripts?: Record<string, string>
}

const FIELDS = [
  'Secret',
  'Purpose',
  'Storage',
  'Minimum scope',
  'Owner',
  'Last rotated',
  'Rotation command',
  'Verification command',
  'Fingerprint',
]

function tableRows(): string[][] {
  return inventory
    .split('\n')
    .filter((line) => line.startsWith('|') && !/^\|\s*-/.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    )
}

const rows = tableRows()
const header = rows[0] ?? []
const body = rows.slice(1)

test('the inventory has the nine fields the runbook needs', () => {
  assert.deepEqual(header, FIELDS)
})

test('every row fills every field, and the fingerprint is not a value', () => {
  assert.ok(body.length > 0, 'the inventory must list at least one secret')
  for (const row of body) {
    assert.equal(row.length, FIELDS.length, `row has ${String(row.length)} cells: ${row.join(' | ')}`)
    for (const [index, cell] of row.entries()) {
      assert.ok((cell ?? '') !== '', `${row[0] ?? 'a row'} leaves "${FIELDS[index] ?? String(index)}" empty`)
    }
    const fingerprint = row[8] ?? ''
    assert.match(fingerprint, /^([0-9a-f]{12}|unknown)$/, `${row[0] ?? 'a row'} has a fingerprint that is neither 12 hex nor "unknown"`)
  }
})

test('the inventory itself carries no value-shaped string', () => {
  const shapes = [
    /gh[pousr]_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /flg_[A-Za-z0-9_-]{8,}/,
    /sk-[A-Za-z0-9_-]{16,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ]
  for (const shape of shapes) assert.doesNotMatch(inventory, shape)
})

// Booleans whose name happens to contain TOKEN; they are switches, not values.
const NOT_SECRETS = new Set(['ALLOW_TOKEN_LOGIN_ONLY', 'GITHUB_APP_USER_TOKEN', 'PLATFORM_LLM_PRICE_PER_TOKEN'])

test('every secret the example configuration asks for has a row', () => {
  const names = envExample
    .split('\n')
    .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
    .filter((name) => /(SECRET|KEY|TOKEN|PASS)/.test(name))
    .filter((name) => !NOT_SECRETS.has(name))
  assert.ok(names.length >= 10, `expected the example to ask for the known secrets, found ${String(names.length)}`)
  for (const name of names) {
    assert.ok(inventory.includes(name), `${name} is requested by .env.example but missing from docs/secrets.md`)
  }
})

test('.env.example keeps no GitHub token placeholder', () => {
  // A GITHUB_TOKEN entry in the example invites a real one into a .env that is
  // then copied around; the platform never needs one.
  assert.doesNotMatch(envExample, /^GITHUB_TOKEN=/m)
  assert.doesNotMatch(envExample, /^GH_TOKEN=/m)
})

test('the inventory is reachable from a command, not only from prose', () => {
  assert.equal(packageJson.scripts?.['secret:scan'], 'node scripts/secret-scan.mjs')
})

// #59: the runbook told a reader that the allowlist covers "the three fake test
// fixtures" and named `test/crypto.test.ts:32`, which is a comment explaining
// why that file needs no entry at all. The scanner is the source of truth, so
// the sentence is pinned to the file it describes: an entry added, removed or
// renumbered without the prose following it fails here instead of sending the
// next rotation after a line that is not allowlisted.
test('the runbook names exactly the allowlist the scanner enforces', () => {
  const security = readFileSync(`${root}docs/security.md`, 'utf8')
  const allowlist = JSON.parse(readFileSync(`${root}scripts/secret-scan-allowlist.json`, 'utf8')) as Array<{
    file: string
    line: number
  }>
  assert.ok(allowlist.length > 0, 'the allowlist must not be empty')
  const paragraph = security.split('\n\n').find((block) => block.includes('secret-scan-allowlist.json'))
  assert.ok(paragraph !== undefined, 'docs/security.md must describe the allowlist the scanner reads')
  // A bare `:66` belongs to the file named before it, which is how the runbook
  // writes a second entry of the same file.
  const named: string[] = []
  let lastFile = ''
  for (const token of paragraph.matchAll(/([A-Za-z0-9_./-]+\.test\.ts)|:(\d+)/g)) {
    if (token[1] !== undefined) lastFile = token[1]
    else if (lastFile !== '' && token[2] !== undefined) named.push(`${lastFile}:${token[2]}`)
  }
  const entries = allowlist.map((entry) => `${entry.file}:${entry.line}`)
  assert.deepEqual(named.sort(), entries.sort(), 'docs/security.md must name exactly the entries scripts/secret-scan-allowlist.json carries')
  for (const entry of allowlist) {
    assert.ok(existsSync(`${root}${entry.file}`), `${entry.file} is allowlisted but does not exist`)
  }
})

// #2026: docs/secrets.md still named three fixtures and "Three lines, not two"
// after #59 had already corrected docs/security.md. The allowlist is the source
// of truth: name exactly its entries, and do not cite the crypto comment line
// as a whitelisted fixture.
test('docs/secrets.md names exactly the allowlist the scanner enforces', () => {
  const secrets = readFileSync(`${root}docs/secrets.md`, 'utf8')
  const allowlist = JSON.parse(readFileSync(`${root}scripts/secret-scan-allowlist.json`, 'utf8')) as Array<{
    file: string
    line: number
  }>
  assert.ok(allowlist.length > 0, 'the allowlist must not be empty')
  const paragraph = secrets.split('\n\n').find((block) => block.includes('secret-scan-allowlist.json'))
  assert.ok(paragraph !== undefined, 'docs/secrets.md must describe the allowlist the scanner reads')
  const named: string[] = []
  let lastFile = ''
  for (const token of paragraph.matchAll(/([A-Za-z0-9_./-]+\.test\.ts)|:(\d+)/g)) {
    if (token[1] !== undefined) lastFile = token[1]
    else if (lastFile !== '' && token[2] !== undefined) named.push(`${lastFile}:${token[2]}`)
  }
  const entries = allowlist.map((entry) => `${entry.file}:${entry.line}`)
  assert.deepEqual(named.sort(), entries.sort(), 'docs/secrets.md must name exactly the entries scripts/secret-scan-allowlist.json carries')
  assert.doesNotMatch(paragraph, /test\/crypto\.test\.ts:32/, 'the crypto comment line is not a whitelisted fixture')
  assert.match(paragraph, /test\/crypto\.test\.ts[\s\S]*fragments/, 'the crypto fixtures are fragments and need no allowlist entry')
})
