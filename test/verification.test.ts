import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateTestEvidence, mergeReadiness, parsePathGuard, parseVerification } from '../src/lib/verification.js'

const base = { pr_url: 'https://github.com/o/r/pull/1', path_guard_json: null, verification_json: null, status: 'succeeded' as const, pr_state: 'open' }

test('merge readiness is unknown until verification exists', () => {
  assert.equal(mergeReadiness(base).state, 'unknown')
})

test('path guard violations block merge readiness', () => {
  const guard = { ok: false, checkedAt: '2026-01-01T00:00:00.000Z', allow: ['src/'], deny: [], files: ['.github/x'], violations: [{ file: '.github/x', reason: 'not_allowed' as const }] }
  const readiness = mergeReadiness({ ...base, path_guard_json: JSON.stringify(guard) })
  assert.equal(readiness.state, 'blocked')
  assert.match(readiness.reasons[0] ?? '', /\.github\/x/)
})

const okVerification = { ok: true, checkedAt: '2026-01-01T00:00:00.000Z', sha: 'abc', prState: 'open', draft: false, mergeableState: 'clean', checks: { total: 1, green: 1, failing: [], pending: [] }, combinedStatus: 'success', reviews: { changesRequested: false, approvals: 0 }, reasons: [] }
const okGuard = { ok: true, checkedAt: '2026-01-01T00:00:00.000Z', allow: ['src/'], deny: [], files: ['src/a.ts'], violations: [] }

test('verified evidence decides blocked, and evidence alone is not ready', () => {
  assert.equal(parseVerification(JSON.stringify(okVerification))?.ok, true)
  assert.equal(parsePathGuard(null), null)
  const blocked = { ...okVerification, ok: false, reasons: ['Failing checks: ci'] }
  assert.equal(mergeReadiness({ ...base, verification_json: JSON.stringify(blocked) }).state, 'blocked')
})

test('readiness needs both halves of the evidence', () => {
  const guardOnly = mergeReadiness({ ...base, path_guard_json: JSON.stringify(okGuard) })
  assert.equal(guardOnly.state, 'unknown', 'a path guard without an evidence check is not a merge verdict')
  assert.match(guardOnly.reasons.join(' '), /evidence/i, 'the reason names the missing evidence verification')

  const verificationOnly = mergeReadiness({ ...base, verification_json: JSON.stringify(okVerification) })
  assert.equal(verificationOnly.state, 'unknown', 'evidence without a path guard is not a merge verdict')
  assert.match(verificationOnly.reasons.join(' '), /path guard/i, 'the reason names the missing path guard')

  const both = mergeReadiness({ ...base, path_guard_json: JSON.stringify(okGuard), verification_json: JSON.stringify(okVerification) })
  assert.equal(both.state, 'ready', 'both halves present and passing is ready')
  assert.deepEqual(both.reasons, [])
})

test('claimed test evidence must agree with the check runs', () => {
  const green = [{ name: 'test (22)', status: 'completed', conclusion: 'success' }]
  assert.equal(evaluateTestEvidence(true, green).state, 'verified')
  assert.equal(evaluateTestEvidence(true, [{ name: 'test (22)', status: 'completed', conclusion: 'failure' }]).state, 'contradicted')
  assert.equal(evaluateTestEvidence(true, [{ name: 'lint', status: 'completed', conclusion: 'success' }]).state, 'unverified')
  assert.equal(evaluateTestEvidence(false, green).state, 'unverified')
  assert.equal(evaluateTestEvidence(true, []).state, 'contradicted')
})

// #134: a check that never produced a test result is not evidence. `skipped` and
// `neutral` are completions without a verdict, so they belong to neither the
// green nor the failing list, and the state is unverified rather than
// contradicted. The name pattern is anchored and plural-aware, so a dependency
// job called `latest-deps` is not mistaken for a test job, while `tests (22)`,
// `unit-tests` and `specs` stay green.
const check = (name: string, conclusion: string): { name: string; status: string; conclusion: string } => ({ name, status: 'completed', conclusion })

test('a skipped or neutral test check is not evidence', () => {
  for (const conclusion of ['skipped', 'neutral']) {
    const evidence = evaluateTestEvidence(true, [check('test (22)', conclusion)])
    assert.equal(evidence.state, 'unverified', `${conclusion} is not a test result`)
    assert.deepEqual(evidence.greenChecks, [])
    assert.deepEqual(evidence.failingChecks, [])
  }
})

test('a completion that is neither green nor ignored still contradicts', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale']) {
    const evidence = evaluateTestEvidence(true, [check('test (22)', conclusion)])
    assert.equal(evidence.state, 'contradicted', `${conclusion} is a failing test check`)
    assert.deepEqual(evidence.failingChecks, ['test (22)'])
  }
})

test('the test check pattern is anchored and plural-aware', () => {
  const verified = ['test (22)', 'tests (22)', 'unit-tests', 'spec', 'specs', 'pytest', 'jest', 'vitest', 'mocha', 'cargo test', 'go test']
  for (const name of verified) {
    const evidence = evaluateTestEvidence(true, [check(name, 'success')])
    assert.equal(evidence.state, 'verified', `${name} is a test job`)
    assert.deepEqual(evidence.greenChecks, [name])
  }
  for (const name of ['latest-deps', 'contest', 'attestation', 'lint', 'build']) {
    const evidence = evaluateTestEvidence(true, [check(name, 'success')])
    assert.equal(evidence.state, 'unverified', `${name} is not a test job`)
    assert.deepEqual(evidence.greenChecks, [])
  }
})

// #378: three recorded runs that alternate pass/fail are a flaky test, and a
// flaky test is information rather than the sole proof a pull request works.
// The gate reads the same runs the quarantine rule does, so a green check from a
// quarantined job cannot be the only reason to call the evidence verified.
const run = (name: string, passed: boolean): { name: string; passed: boolean } => ({ name, passed })

test('a test alternating pass/fail across three runs cannot be the sole PASS evidence', () => {
  const green = [check('test (22)', 'success')]
  const alternating = [run('test (22)', true), run('test (22)', false), run('test (22)', true)]
  const evidence = evaluateTestEvidence(true, green, alternating)
  assert.equal(evidence.state, 'unverified', 'a quarantined test is information, not the sole verifier')
  assert.deepEqual(evidence.quarantinedChecks, ['test (22)'])

  const stable = [run('test (22)', true), run('test (22)', true), run('test (22)', true)]
  const stableEvidence = evaluateTestEvidence(true, green, stable)
  assert.equal(stableEvidence.state, 'verified', 'a stable test remains evidence')
  assert.deepEqual(stableEvidence.quarantinedChecks, [])
})

test('one recorded run cannot quarantine a test', () => {
  const green = [check('test (22)', 'success')]
  const evidence = evaluateTestEvidence(true, green, [run('test (22)', false)])
  assert.equal(evidence.state, 'verified', 'a one-off failure is not enough to take a test out of the evidence')
  assert.deepEqual(evidence.quarantinedChecks, [])
})

test('partial snapshots are not verification or path-guard evidence', () => {
  assert.equal(parseVerification('{"ok":true}'), null)
  assert.equal(parseVerification('{"ok":false}'), null)
  assert.equal(parsePathGuard('{"ok":true}'), null)
  assert.equal(parsePathGuard('{"ok":false}'), null)
})

test('a verification snapshot with a malformed nested field is rejected', () => {
  const full = {
    ...okVerification,
    testEvidence: { state: 'unverified', claimed: false, greenChecks: [], failingChecks: [] },
    testImpact: { state: 'no impact map', selected: [], truncated: false, limit: 10 },
    ruleChange: { paths: [], acknowledged: true },
  }
  assert.equal(parseVerification(JSON.stringify(full))?.ok, true)
  const bad = [
    { ...full, checkedAt: 1 },
    { ...full, checks: { ...full.checks, failing: [1] } },
    { ...full, reviews: { ...full.reviews, approvals: null } },
    { ...full, reasons: [1] },
    { ...full, testEvidence: { ...full.testEvidence, state: 'maybe' } },
    { ...full, testImpact: { ...full.testImpact, selected: [{ path: 'a' }] } },
    { ...full, ruleChange: { ...full.ruleChange, acknowledged: 'yes' } },
  ]
  for (const candidate of bad) assert.equal(parseVerification(JSON.stringify(candidate)), null)
})

test('a path-guard snapshot with a malformed field is rejected', () => {
  const full = { ok: true, allow: ['src/'], deny: [], violations: [{ file: 'a', reason: 'denied' }], truncated: false, checkedFiles: 1, reportedFiles: 1 }
  assert.equal(parsePathGuard(JSON.stringify(full))?.ok, true)
  const bad = [
    { ...full, allow: [1] },
    { ...full, violations: [{ file: 'a' }] },
    { ...full, truncated: 'no' },
    { ...full, checkedFiles: null },
  ]
  for (const candidate of bad) assert.equal(parsePathGuard(JSON.stringify(candidate)), null)
})

test('partial snapshots never make merge readiness ready and never throw', () => {
  const both = { ...base, path_guard_json: JSON.stringify(okGuard), verification_json: JSON.stringify(okVerification) }
  assert.equal(mergeReadiness(both).state, 'ready')
  for (const candidate of [
    { ...base, path_guard_json: '{"ok":true}' },
    { ...base, path_guard_json: '{"ok":false}' },
    { ...base, verification_json: '{"ok":true}' },
    { ...base, verification_json: '{"ok":false}' },
    { ...both, path_guard_json: '{"ok":true}' },
    { ...both, path_guard_json: '{"ok":false}' },
    { ...both, verification_json: '{"ok":true}' },
    { ...both, verification_json: '{"ok":false}' },
  ]) {
    assert.equal(mergeReadiness(candidate).state, 'unknown')
  }
})
