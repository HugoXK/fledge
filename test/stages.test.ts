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

// #1599: a gate must match a role token, not a word that happens to contain the
// role name. Each gate is walked in both directions, so a table that simply
// refuses everything cannot pass.
test('a stage role gate matches a role token, not a word that contains it', () => {
  const iterate = (implementedBy: string, testedBy: string) =>
    checkStage('enforced', 'iterate', { scope: 's', acceptance: 'a', testRed: 'r', testGreen: 'g' }, { implementedBy, testedBy })
  const verify = (testedBy: string) =>
    checkStage('enforced', 'verify', { testRed: 'r', testGreen: 'g' }, { testedBy })
  const scope = (attribution: { writtenBy?: string; claimedBy?: string }) =>
    checkStage('enforced', 'scope', { scope: 's', acceptance: 'a', testPlan: 't' }, attribution)
  const review = (reviewedBy: string) => checkStage('enforced', 'review', null, { reviewedBy }, 80)

  for (const value of ['Test', 'Fledge Test', 'Fledge Platform Test']) assert.equal(verify(value).ok, true, `testedBy ${value}`)
  for (const value of ['Dev', 'Dev-1', 'Fledge Platform Dev-2', 'Dev Lead']) assert.equal(iterate(value, 'Test').ok, true, `implementedBy ${value}`)
  for (const value of ['Product', 'Fledge Product']) {
    assert.equal(scope({ writtenBy: value }).ok, true, `writtenBy ${value}`)
    assert.equal(scope({ claimedBy: value }).ok, true, `claimedBy ${value}`)
  }
  for (const value of ['Reviewer', 'Reviewer 1', 'Fledge Reviewer 2']) assert.equal(review(value).ok, true, `reviewedBy ${value}`)

  for (const value of ['latest', 'contest', 'attested']) {
    assert.equal(verify(value).ok, false, `testedBy ${value}`)
    assert.equal(iterate('Dev', value).ok, false, `testedBy ${value} on iterate`)
  }
  assert.equal(iterate('devops', 'Test').ok, false, 'implementedBy devops')
  assert.equal(scope({ writtenBy: 'reproduction' }).ok, false, 'writtenBy reproduction')
  assert.equal(review('preview').ok, false, 'reviewedBy preview')

  // The refusal keeps its existing sentence: no new vocabulary for the reader.
  assert.ok(verify('latest').errors.includes('验证必须由 Test 执行（attribution.testedBy）'))
  assert.ok(iterate('devops', 'Test').errors.includes('实现角色必须是 Dev-1/Dev-2（attribution.implementedBy）'))
  assert.ok(scope({ writtenBy: 'reproduction' }).errors.includes('范围必须由 Product 产出'))
  assert.ok(review('preview').errors.includes('审核角色必须是 Reviewer（attribution.reviewedBy）'))

  // `off` and a plan job still short-circuit.
  assert.deepEqual(checkStage('off', 'iterate', null, { implementedBy: 'devops', testedBy: 'latest' }), { ok: true, errors: [] })
  assert.deepEqual(checkStage('enforced', 'plan', null, null), { ok: true, errors: [] })
})

test('scope and verify stages require their own evidence and roles', () => {
  assert.equal(checkStage('enforced', 'scope', { scope: 's', acceptance: 'a', testPlan: 't' }, { writtenBy: 'Product' }).ok, true)
  assert.equal(checkStage('enforced', 'scope', { acceptance: 'a', testPlan: 't' }, { writtenBy: 'Product' }).ok, false)
  assert.equal(checkStage('enforced', 'scope', { scope: 's', acceptance: 'a', testPlan: 't' }, { writtenBy: 'Lead' }).ok, false)
  assert.equal(checkStage('enforced', 'verify', { testRed: 'r', testGreen: 'g' }, { testedBy: 'Test' }).ok, true)
  assert.equal(checkStage('enforced', 'verify', { testGreen: 'g' }, { testedBy: 'Test' }).ok, false)
  assert.equal(checkStage('enforced', 'verify', { testRed: 'r', testGreen: 'g' }, { testedBy: 'Lead' }).ok, false)
})
