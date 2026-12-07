import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { Store } from '../src/db.js'
import { checkPathGuard } from '../src/lib/pathGuard.js'
import { makeUser } from './helpers.js'
import { parsePolicyDocuments, resolvePolicy } from '../src/lib/policy.js'

// #1391: the storage and the resolver for guardrail policy, behind a switch that
// ships dark. The equality matrix is the control — with the switch off the
// resolver must hand the guard exactly the values the repository row carries
// today, field for field, so the slice cannot be a quiet rewrite. The
// inheritance cases are the feature and must fail before the resolver exists.

const NOW = '2026-01-01T00:00:00.000Z'
const MATRIX = [
  { files: ['src/a.ts'], allow: 'src/*', deny: '' },
  { files: ['src/a.ts', 'docs/b.md'], allow: 'src/*', deny: '' },
  { files: ['src/a.ts'], allow: '', deny: 'src/*' },
  { files: ['src/a.ts', 'test/t.ts'], allow: null, deny: null },
  { files: [], allow: 'src/*', deny: 'test/*' },
  { files: ['a/b.ts'], allow: 'a/**', deny: 'a/private/*' },
]

test('the switch is off unless it says on', () => {
  assert.equal(parsePolicyDocuments('off'), 'off')
  assert.equal(parsePolicyDocuments('ON'), 'on')
  assert.equal(parsePolicyDocuments(' shadow '), 'off', 'an unknown value must not start enforcing')
  assert.equal(parsePolicyDocuments(''), 'off')
})

test('switch off hands the guard exactly the repository values, field for field', () => {
  for (const row of MATRIX) {
    const resolved = resolvePolicy({
      mode: 'off',
      repository: { allowPaths: row.allow, denyPaths: row.deny },
      user: { allowPaths: 'users/there/*', denyPaths: 'secrets/*' },
      defaults: { allowPaths: null, denyPaths: null },
    })
    const today = checkPathGuard(row.files, row.allow, row.deny, NOW)
    const through = checkPathGuard(row.files, resolved.allowPaths, resolved.denyPaths, NOW)
    assert.deepEqual(through, today, `the switch-off path changed the result for ${JSON.stringify(row)}`)
    assert.deepEqual(Object.keys(through).sort(), Object.keys(today).sort())
  }
})

test('switch on: an empty repository allow inherits the user default', () => {
  const resolved = resolvePolicy({
    mode: 'on',
    repository: { allowPaths: '', denyPaths: null },
    user: { allowPaths: 'src/*', denyPaths: 'secrets/*' },
    defaults: { allowPaths: null, denyPaths: null },
  })
  assert.deepEqual(resolved, { allowPaths: 'src/*', denyPaths: 'secrets/*' })
})

test('switch on: a repository value wins, and a value absent at both levels keeps the compiled default', () => {
  const own = resolvePolicy({
    mode: 'on',
    repository: { allowPaths: 'repo/*', denyPaths: 'repo-secret/*' },
    user: { allowPaths: 'user/*', denyPaths: 'user-secret/*' },
    defaults: { allowPaths: null, denyPaths: null },
  })
  assert.deepEqual(own, { allowPaths: 'repo/*', denyPaths: 'repo-secret/*' })

  const fallback = resolvePolicy({
    mode: 'on',
    repository: { allowPaths: null, denyPaths: null },
    user: { allowPaths: null, denyPaths: null },
    defaults: { allowPaths: 'compiled/*', denyPaths: null },
  })
  assert.deepEqual(fallback, { allowPaths: 'compiled/*', denyPaths: null })
})

test('precedence is per field: a repository overriding only deny still inherits the user allow', () => {
  const resolved = resolvePolicy({
    mode: 'on',
    repository: { allowPaths: '', denyPaths: 'repo-secret/*' },
    user: { allowPaths: 'user/*', denyPaths: 'user-secret/*' },
    defaults: { allowPaths: null, denyPaths: null },
  })
  assert.deepEqual(resolved, { allowPaths: 'user/*', denyPaths: 'repo-secret/*' })
})

test('the store round-trips one user default and one repository override', () => {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'policy-user', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_policy', userId: user.id, owner: 'acme', name: 'policy', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'user/*', denyPaths: null })
  store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: 'repo-secret/*' })
  // #1647: the row now also carries the three budget fields; a row saved without
  // them keeps NULL, which is "inherit" rather than a budget of zero.
  assert.deepEqual(store.getPolicy(user.id, null), {
    allowPaths: 'user/*', denyPaths: null, stageMode: null, mergeMethod: null, monthlyBudgetCny: null, jobBudgetCny: null, jobBudgetAction: null,
  })
  assert.deepEqual(store.getPolicy(user.id, repo.id), {
    allowPaths: null, denyPaths: 'repo-secret/*', stageMode: null, mergeMethod: null, monthlyBudgetCny: null, jobBudgetCny: null, jobBudgetAction: null,
  })
  assert.equal(store.getPolicy(user.id, 'repo_missing'), undefined)
})

test('this slice adds no organization level', () => {
  assert.equal(readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8').includes('organization'), false)
})
