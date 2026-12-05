// #1567: a batch merge used to report every gate refusal as 未通过合并检查. These
// cases pin the two halves that matter: the family the gate took reaches the
// banner, and every skipped entry is counted exactly once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeCleanMessage, type MergeSkip } from '../src/lib/mergeBanner.js'
import { localizeMessage } from '../src/i18n.js'

test('the batch banner names an ownership refusal instead of calling it a failed check', () => {
  const skipped: MergeSkip[] = [
    { jobId: 'job-owner', message: 'CODEOWNERS 要求的负责人还没有批准，合并已阻止：@alice。', reason: 'gate', code: 'OWNERSHIP_APPROVAL_MISSING', gate: 'ownership' },
    { jobId: 'job-closed', message: 'PR 不是 open 状态。', reason: 'gate', gate: 'not-open' },
  ]
  const message = mergeCleanMessage(0, skipped)
  assert.match(message, /跳过 1 个（负责人还没有批准合并）/, 'the ownership refusal has its own clause')
  assert.match(message, /跳过 1 个（PR 不是 open 状态）/, 'the closed pull request has its own clause')
  assert.doesNotMatch(message, /未通过合并检查/, 'neither entry is counted as a wide gate skip')
  assert.doesNotMatch(message, /CODEOWNERS 要求的负责人还没有批准，合并已阻止/, 'the refusal sentence is not echoed verbatim')
})

test('the clauses add up to every skipped entry', () => {
  const skipped: MergeSkip[] = [
    { jobId: 'a', message: 'job state', reason: 'job-state' },
    { jobId: 'b', message: 'ownership', reason: 'gate', code: 'OWNERSHIP_ROUTING_UNREADABLE', gate: 'ownership' },
    { jobId: 'c', message: 'protection', reason: 'gate', gate: 'protection' },
    { jobId: 'd', message: 'checks', reason: 'gate', gate: 'checks' },
    { jobId: 'e', message: 'closed', reason: 'gate', gate: 'not-open' },
    { jobId: 'f', message: 'transport', reason: 'gate', gate: 'transport' },
    { jobId: 'g', message: 'uncoded gate refusal', reason: 'gate' },
  ]
  const message = mergeCleanMessage(3, skipped)
  const counted = [...message.matchAll(/跳过 (\d+) 个/g)].reduce((sum, match) => sum + Number(match[1]), 0)
  assert.equal(counted, skipped.length, `the clauses counted ${counted} of ${skipped.length} entries`)
  assert.match(message, /已合并 3 个 PR/)
})

test('a gate refusal with no family keeps the wide clause and is still counted', () => {
  const message = mergeCleanMessage(1, [{ jobId: 'x', message: 'internal sentence', reason: 'gate' }])
  assert.equal(message, '已合并 1 个 PR，跳过 1 个（未通过合并检查）')
})

test('nothing skipped leaves the merge sentence unchanged', () => {
  assert.equal(mergeCleanMessage(2, []), '已合并 2 个 PR')
})

test('every named clause has an English arm', () => {
  for (const clause of [
    '跳过 1 个（负责人还没有批准合并）',
    '跳过 1 个（读不到 branch protection）',
    '跳过 1 个（缺少 required checks）',
    '跳过 1 个（PR 不是 open 状态）',
    '跳过 1 个（合并结果传输失败）',
    '跳过 1 个（未通过合并检查）',
  ]) {
    const english = localizeMessage('en', `已合并 0 个 PR，${clause}`) ?? ''
    assert.doesNotMatch(english, /[\u4e00-\u9fff]/, `this clause keeps Chinese in English: ${clause} → ${english}`)
  }
})
