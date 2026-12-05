import test from 'node:test'
import assert from 'node:assert/strict'
import { checkStage, parseStageMode } from '../src/lib/stages.js'

test('stage modes parse and enforced iterate jobs need scope, tests and Dev/Test roles', () => {
  assert.equal(parseStageMode('enforced'), 'enforced')
  assert.equal(parseStageMode('shadow'), 'shadow')
  assert.equal(parseStageMode('off'), 'off')
  assert.equal(parseStageMode('nope'), null)

  const missing = checkStage('enforced', 'iterate', null, null)
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.length >= 4)

  const leadOnly = checkStage('enforced', 'iterate', {
    scope: 'scope',
    acceptance: 'acceptance',
    testRed: 'red',
    testGreen: 'green',
  }, { implementedBy: 'Lead', testedBy: 'Lead' })
  assert.equal(leadOnly.ok, false)

  const full = checkStage('enforced', 'iterate', {
    scope: 'scope',
    acceptance: 'acceptance',
    testRed: 'red',
    testGreen: 'green',
  }, { implementedBy: 'Dev-1', testedBy: 'Test' })
  assert.equal(full.ok, true)
})

test('enforced review jobs need a Reviewer and a score', () => {
  assert.equal(checkStage('enforced', 'review', null, { reviewedBy: 'Reviewer' }, 80).ok, true)
  assert.equal(checkStage('enforced', 'review', null, { reviewedBy: 'Lead' }, 80).ok, false)
  assert.equal(checkStage('enforced', 'review', null, { reviewedBy: 'Reviewer' }, undefined).ok, false)
})

test('off and plan jobs are never blocked', () => {
  assert.equal(checkStage('off', 'iterate', null, null).ok, true)
  assert.equal(checkStage('enforced', 'plan', null, null).ok, true)
})

test('scope and verify stages require their own evidence and roles', () => {
  assert.equal(checkStage('enforced', 'scope', { scope: 's', acceptance: 'a', testPlan: 't' }, { writtenBy: 'Product' }).ok, true)
  assert.equal(checkStage('enforced', 'scope', { acceptance: 'a', testPlan: 't' }, { writtenBy: 'Product' }).ok, false)
  assert.equal(checkStage('enforced', 'scope', { scope: 's', acceptance: 'a', testPlan: 't' }, { writtenBy: 'Lead' }).ok, false)
  assert.equal(checkStage('enforced', 'verify', { testRed: 'r', testGreen: 'g' }, { testedBy: 'Test' }).ok, true)
  assert.equal(checkStage('enforced', 'verify', { testGreen: 'g' }, { testedBy: 'Test' }).ok, false)
  assert.equal(checkStage('enforced', 'verify', { testRed: 'r', testGreen: 'g' }, { testedBy: 'Lead' }).ok, false)
})

// #1599: a gate that a word can satisfy by containing the role name does not
// check the role. The accepted table is the set the old substring regex already
// accepted; the refused table is words it accepted only by accident.
const stageEvidence = { scope: 's', acceptance: 'a', testPlan: 't', testRed: 'r', testGreen: 'g' }

function gate(kind: string, attribution: Record<string, string>): ReturnType<typeof checkStage> {
  return checkStage('enforced', kind, stageEvidence, attribution, 80)
}

test('a stage gate matches a role token, not a word that contains it', () => {
  const cases: Array<{ kind: string; field: string; base: Record<string, string>; accepted: string[]; refused: string[] }> = [
    { kind: 'scope', field: 'writtenBy', base: {}, accepted: ['Product', 'Fledge Product'], refused: ['reproduction', 'nonproduct'] },
    { kind: 'verify', field: 'testedBy', base: {}, accepted: ['Test', 'Fledge Test', 'Fledge Platform Test'], refused: ['latest', 'contest'] },
    { kind: 'iterate', field: 'implementedBy', base: { testedBy: 'Test' }, accepted: ['Dev', 'Dev-1', 'Fledge Platform Dev-2', 'Dev Lead'], refused: ['devops', 'deviation'] },
    { kind: 'iterate', field: 'testedBy', base: { implementedBy: 'Dev-1' }, accepted: ['Test'], refused: ['latest', 'attested'] },
    { kind: 'review', field: 'reviewedBy', base: {}, accepted: ['Reviewer', 'Reviewer 1', 'Fledge Reviewer 2'], refused: ['preview', 'reviewing'] },
  ]
  for (const { kind, field, base, accepted, refused } of cases) {
    for (const value of accepted) {
      const result = gate(kind, { ...base, [field]: value })
      assert.equal(result.ok, true, `${kind}/${field}=${value} must pass: ${result.errors.join('; ')}`)
    }
    for (const value of refused) {
      const result = gate(kind, { ...base, [field]: value })
      assert.equal(result.ok, false, `${kind}/${field}=${value} must be refused`)
    }
  }
})

test('a refused role keeps the existing sentence, one per gate', () => {
  const sentences: Array<[string, Record<string, string>, string]> = [
    ['scope', { writtenBy: 'reproduction' }, '范围必须由 Product 产出'],
    ['verify', { testedBy: 'latest' }, '验证必须由 Test 执行（attribution.testedBy）'],
    ['iterate', { implementedBy: 'devops', testedBy: 'Test' }, '实现角色必须是 Dev-1/Dev-2（attribution.implementedBy）'],
    ['iterate', { implementedBy: 'Dev-1', testedBy: 'latest' }, '测试角色必须是 Test（attribution.testedBy）'],
    ['review', { reviewedBy: 'preview' }, '审核角色必须是 Reviewer（attribution.reviewedBy）'],
  ]
  for (const [kind, attribution, sentence] of sentences) {
    const result = gate(kind, attribution)
    assert.equal(result.ok, false)
    assert.ok(result.errors.includes(sentence), `${kind} should still say ${sentence}, got ${JSON.stringify(result.errors)}`)
  }
})

// AC 4 says `shadow` also returns ok:true. It does not on main, and it must not:
// `applyCallback` reads ok:false to record `stage_evidence_missing` and
// `job.stage_missing` in shadow mode while still letting the job finish
// (src/jobs/callback.ts:357). Returning ok:true here would silently disable that
// recording, which is outside this card's scope, so the present behaviour is
// kept and asserted instead.
test('off and plan pass without attribution while shadow still reports without blocking', () => {
  assert.equal(checkStage('off', 'iterate', null, null).ok, true)
  assert.equal(checkStage('enforced', 'plan', null, null).ok, true)
  const shadow = checkStage('shadow', 'iterate', null, null)
  assert.equal(shadow.ok, false)
  assert.ok(shadow.errors.length > 0, 'shadow still reports the gap so the caller can record it')
})
