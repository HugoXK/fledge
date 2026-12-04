import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ALLOWED_HOSTS, checkLockfile, describeFinding, versionProblem } from '../scripts/lib/lockfile-registry.mjs'

// #1524: the gate has its own tests because the failure it exists for — a
// mirror host in place of the registry — leaves the suite green: `npm ci`
// verifies the recorded integrity and installs, so nothing else notices which
// host the tarball came from.

function lockfileWith(packages: Record<string, Record<string, unknown>>) {
  return { name: 'fixture', version: '0.0.0', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '0.0.0' }, ...packages } }
}

test('an entry resolved from a host that is not the registry is a finding, and the line names both', () => {
  const lock = lockfileWith({
    'node_modules/pg': {
      version: '8.23.1',
      resolved: 'https://registry.example.com/pg/-/pg-8.23.1.tgz',
      integrity: 'sha512-AAAA',
    },
  })
  const { findings } = checkLockfile(lock)
  assert.equal(findings.length, 1)
  const [finding] = findings
  assert.ok(finding, 'the finding exists')
  assert.equal(finding.problem, 'off-allowlist-host')
  assert.equal(finding.entry, 'node_modules/pg')
  assert.equal(finding.host, 'registry.example.com')
  const line = describeFinding(finding)
  assert.ok(line.includes('node_modules/pg'), 'the entry is named')
  assert.ok(line.includes('registry.example.com'), 'the offending host is named')
  const allowlisted = ALLOWED_HOSTS[0]
  assert.ok(allowlisted, 'the allowlist names a host')
  assert.ok(line.includes(allowlisted), 'the allowlist is named, so the fix is obvious')
})

test('an entry that names a tarball but carries no integrity is a finding', () => {
  const lock = lockfileWith({
    'node_modules/pg': { version: '8.23.1', resolved: `https://${ALLOWED_HOSTS[0]}/pg/-/pg-8.23.1.tgz` },
  })
  const { findings } = checkLockfile(lock)
  assert.equal(findings.length, 1)
  const [finding] = findings
  assert.ok(finding, 'the finding exists')
  assert.equal(finding.problem, 'missing-integrity')
  assert.match(describeFinding(finding), /cannot verify/)
})

test('the repository lockfile has no findings', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  assert.equal(versionProblem(lock), null, 'the repository lockfile must be the format this gate reads')
  const { findings, resolvedCount } = checkLockfile(lock)
  assert.deepEqual(findings.map(describeFinding), [], 'every resolved tarball must come from the allowlisted registry with an integrity')
  assert.ok(resolvedCount > 100, `expected the real lockfile to have resolved entries, saw ${resolvedCount}`)
})

test('a lockfileVersion this gate does not read fails loudly instead of passing untouched', () => {
  const problem = versionProblem({ lockfileVersion: 4, packages: {} })
  assert.notEqual(problem, null)
  assert.match(String(problem), /lockfileVersion 4/)
  assert.match(String(problem), /not 3/)
})

test('an entry with no resolved value is skipped, and a workspace link is named rather than failed', () => {
  const lock = lockfileWith({
    'node_modules/workspace': { resolved: '', link: true },
    'node_modules/pg': { version: '8.23.1', resolved: `https://${ALLOWED_HOSTS[0]}/pg/-/pg-8.23.1.tgz`, integrity: 'sha512-AAAA' },
  })
  const { findings, skippedLinks, resolvedCount } = checkLockfile(lock)
  assert.deepEqual(findings, [], 'a link entry installs from the tree and a missing resolved value is the root entry shape')
  assert.deepEqual(skippedLinks, ['node_modules/workspace'])
  assert.equal(resolvedCount, 1)
})
