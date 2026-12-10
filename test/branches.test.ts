import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidBranchName } from '../src/lib/branches.js'

// #1822: `git check-ref-format --branch HEAD` exits 128 — HEAD is the git
// pseudo-ref and can never be a branch under refs/heads.
test('HEAD is refused as a branch name', () => {
  assert.equal(isValidBranchName('HEAD'), false)
})

// git forbids any path component ending in `.lock`, not only the final one.
test('a .lock path component is refused wherever it sits', () => {
  assert.equal(isValidBranchName('release.lock/candidate'), false)
  assert.equal(isValidBranchName('release/candidate.lock/next'), false)
})

test('ordinary branch names stay valid', () => {
  for (const name of ['main', 'release/candidate', 'feature/x.lock-notes', 'dev1/1822-branch-name-ref-rules']) {
    assert.equal(isValidBranchName(name), true, name)
  }
})
