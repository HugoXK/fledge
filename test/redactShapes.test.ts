import test from 'node:test'
import assert from 'node:assert/strict'
import { LITERAL_MIN_LENGTH, redactText, usableLiterals } from '../scripts/lib/redact-shapes.mjs'

// Assembled from parts: a literal `Authorization: Bearer …` or a PEM block in a
// tracked file trips scripts/secret-scan.mjs, and these are fixtures, not keys.
const DASHES = '-'.repeat(5)
const pem = (label: string): string => `${DASHES}BEGIN ${label}${DASHES}`
const pemEnd = (label: string): string => `${DASHES}END ${label}${DASHES}`
const authHeader = (secret: string): string => ['Authorization:', 'Bearer', secret].join(' ')

// #1525: the bridge carried its own four-pattern redactor, so `gho_`, a JWT,
// `flg_` and a bare `BRIDGE_TOKEN` reached the FlyBot host's log unredacted.
// These cases pin the shared recogniser one shape at a time; the contract test
// proves the bridge actually calls it.

test('every opaque token shape the app knows is redacted', () => {
  const cases: Array<[string, string]> = [
    ['ghp_' + 'a'.repeat(30), '[redacted-github-token]'],
    ['gho_' + 'b'.repeat(30), '[redacted-github-token]'],
    ['github_pat_' + 'c'.repeat(30), '[redacted-github-token]'],
    ['eyJhbGciOi.eyJzdWIiOiIx.SflKxwRJSM', '[redacted-jwt]'],
    ['sk-' + 'd'.repeat(20), '[redacted-api-key]'],
    ['flg_' + 'e'.repeat(30), '[redacted-fledge-token]'],
    ['AKIA' + 'A'.repeat(16), '[redacted-aws-key]'],
    ['AIza' + 'f'.repeat(35), '[redacted-google-key]'],
  ]
  for (const [secret, placeholder] of cases) {
    assert.equal(redactText(`before ${secret} after`), `before ${placeholder} after`)
  }
})

test('a token glued onto a word is still redacted, and the word survives', () => {
  assert.equal(redactText('xyzzygho_' + 'b'.repeat(30)), 'xyzzy[redacted-github-token]')
})

test('credentials in a URL lose the user and the password but keep the host', () => {
  assert.equal(
    redactText('fetch https://user:hunter2hunter2@example.invalid/repo.git failed'),
    'fetch https://[redacted-credentials]@example.invalid/repo.git failed',
  )
})

test('a key/value pair is redacted with its quotes intact', () => {
  const twelve = 'abcdef' + '123456'
  assert.equal(redactText(`token="${twelve}" password=longpass`), 'token="[redacted]" password=[redacted]')
  assert.equal(redactText(`client_secret: ${twelve}`), 'client_secret: [redacted]')
})

test('a Bearer header keeps its scheme', () => {
  assert.equal(redactText(authHeader('abcdefghijklmnop')), authHeader('[redacted]'))
})

test('a PEM block is redacted from its begin marker to its end marker', () => {
  const block = `${pem('RSA PRIVATE KEY')}\nMIIEow\nIBAAKCAQEA\n${pemEnd('RSA PRIVATE KEY')}`
  assert.equal(redactText(`key: ${block} trailing`), 'key: [redacted-private-key] trailing')
})

test('an unmatched PEM begin redacts the rest, because a partial block is still key material', () => {
  assert.equal(redactText(`oops ${pem('PRIVATE KEY')} MIIEow`), 'oops [redacted-private-key]')
})

test('a registered literal is replaced by value, longest first', () => {
  const long = 'operator-password-long'
  const short = 'operator-password'
  assert.deepEqual(usableLiterals([short, long, long]), [long, short])
  assert.equal(redactText(`a ${long} b ${short}`, [short, long]), 'a [redacted-secret] b [redacted-secret]')
})

test('a literal shorter than the floor, and a non-string, are dropped instead of shredding the line', () => {
  assert.deepEqual(usableLiterals(['short', '', 'exactly8', 42, null, undefined]), ['exactly8'])
  assert.equal(LITERAL_MIN_LENGTH, 8)
  assert.equal(
    redactText('the api is down', ['the', '', 'the api']),
    'the api is down',
    'words shorter than the floor stay, which is why the bridge can register empty defaults',
  )
})

test('non-string input is stringified the way the app and the bridge already did', () => {
  assert.equal(redactText(null), '')
  assert.equal(redactText(undefined), '')
  assert.equal(redactText(502), '502')
})
