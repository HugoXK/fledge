import test from 'node:test'
import assert from 'node:assert/strict'

import { RELEASE_DECISIONS, conclusionFor, decideRelease, readReleaseDecision } from '../scripts/lib/release-decision.mjs'
import { decideSlotWatchdog, decisionFromArtifactZip } from '../scripts/lib/release-slot-watchdog.mjs'

// #1432: a `daily-release` run that publishes nothing must say which of four
// things happened, and a run whose rule was met while `ci-ok` never settled must
// not conclude success. The table below is the contract: the writer (the Decide
// step), the reader (the slot watchdog) and this suite share one closed set.

const PLAN_RELEASE = { shouldRelease: true, reason: 'two features and one fix since v0.6.0' }
const PLAN_DECLINE = { shouldRelease: false, reason: 'no fragments since the last tag' }

test('the decision table: four values, two green conclusions', () => {
  const table = [
    { input: { action: 'open-pr', plan: PLAN_RELEASE }, decision: 'pushed', conclusion: 'success' },
    { input: { action: 'enqueue', plan: PLAN_RELEASE }, decision: 'pushed', conclusion: 'success' },
    { input: { action: 'none', plan: PLAN_DECLINE }, decision: 'declined-no-fragments', conclusion: 'success' },
    { input: { action: 'wait-ci', plan: PLAN_RELEASE }, decision: 'blocked-missing-ci-ok', conclusion: 'failure' },
    { input: { action: 'report-blocked', plan: PLAN_RELEASE }, decision: 'failed', conclusion: 'failure' },
    { input: { action: 'none', plan: PLAN_RELEASE }, decision: 'failed', conclusion: 'failure' },
  ]
  for (const row of table) {
    const recorded = decideRelease(row.input)
    assert.equal(recorded.decision, row.decision, `${row.input.action} must record ${row.decision}`)
    assert.equal(conclusionFor(recorded.decision), row.conclusion, `${row.decision} must conclude ${row.conclusion}`)
    assert.ok(recorded.reason.length > 0, `${row.decision} carries its reason, so the run is never silent`)
  }
  assert.deepEqual(conclusionFor('declined-no-fragments'), 'success', 'a declined night is the gate working')
  assert.throws(() => conclusionFor('shipped'), /unknown release decision/, 'a fifth value is a contract change, not a typo that passes')
  assert.deepEqual([...RELEASE_DECISIONS], ['pushed', 'declined-no-fragments', 'blocked-missing-ci-ok', 'failed'])
})

test('red first: a met rule plus an unsettled ci-ok read is not success and not silent', () => {
  // The shape from the 2026-11-30 night: the planner said release, the drive
  // waited for `ci-ok`, and the run still concluded success with no reason.
  const recorded = decideRelease({ action: 'wait-ci', plan: PLAN_RELEASE })
  assert.equal(recorded.decision, 'blocked-missing-ci-ok')
  assert.notEqual(conclusionFor(recorded.decision), 'success')
  assert.match(recorded.reason, /ci-ok/)
  assert.notEqual(recorded.decision, 'declined-no-fragments', 'a wait is never read as a decline')
})

test('the decision reader refuses a record instead of defaulting to a decline', () => {
  const good = { decision: 'blocked-missing-ci-ok', shouldRelease: true, ciOkReads: ['pending', 'pending'], reason: 'waited' }
  assert.deepEqual(readReleaseDecision(good), { ok: true, decision: 'blocked-missing-ci-ok', shouldRelease: true, ciOkReads: ['pending', 'pending'], reason: 'waited' })

  assert.deepEqual(readReleaseDecision(null), { ok: false, error: 'decision-invalid: artifact' }, 'a missing artifact is named, not assumed')
  assert.deepEqual(readReleaseDecision({ ...good, decision: 'unknown' }), { ok: false, error: 'decision-invalid: decision' })
  assert.deepEqual(readReleaseDecision({ ...good, shouldRelease: 'true' }), { ok: false, error: 'decision-invalid: shouldRelease' })
  assert.deepEqual(readReleaseDecision({ ...good, ciOkReads: 3 }), { ok: false, error: 'decision-invalid: ciOkReads' })
  assert.deepEqual(readReleaseDecision([good]), { ok: false, error: 'decision-invalid: decision' })
})

function zipOf(name: string, text: string): Buffer {
  // A stored-entry zip is enough for the reader: no compression, no dependency.
  const nameBytes = Buffer.from(name, 'utf8')
  const data = Buffer.from(text, 'utf8')
  const crc = (() => {
    let c = ~0
    for (const byte of data) {
      c ^= byte
      for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  })()
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(0, 8)
  local.writeUInt16LE(0, 10)
  local.writeUInt16LE(0, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(0, 28)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(0, 12)
  central.writeUInt16LE(0, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42)
  const centralOffset = local.length + nameBytes.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + nameBytes.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([local, nameBytes, data, central, nameBytes, eocd])
}

test('the decision artifact is read off the zip the run uploads', () => {
  const record = { decision: 'blocked-missing-ci-ok', shouldRelease: true, ciOkReads: ['pending'], reason: 'waited for ci-ok' }
  const read = decisionFromArtifactZip(zipOf('release-decision.json', JSON.stringify(record)))
  assert.deepEqual(read, { ok: true, ...record, ciOkReads: ['pending'] })
  assert.deepEqual(decisionFromArtifactZip(Buffer.from('not a zip')), { ok: false, error: 'decision-invalid: artifact' })
  assert.deepEqual(
    decisionFromArtifactZip(zipOf('release-decision.json', '{oops')),
    { ok: false, error: 'decision-invalid: artifact' },
    'an unreadable record is named, never treated as a decline',
  )
})

const SLOT_NOW = '2026-12-01T04:00:00.000Z'
// GitHub's own field names: the planner reads `created_at` off the API, so a
// fixture in the console's shape would test a reader the workflow never uses.
const FAILED_RUN = { id: 46732883457, event: 'schedule', status: 'completed', conclusion: 'failure', created_at: '2026-12-01T02:01:01.000Z', head_sha: 'a'.repeat(40) }

test('the watchdog card names the decision the run recorded (#1432 item 3)', () => {
  const withDecision = decideSlotWatchdog({
    now: SLOT_NOW,
    runs: [FAILED_RUN],
    plan: PLAN_RELEASE,
    decision: { decision: 'blocked-missing-ci-ok', shouldRelease: true, ciOkReads: ['pending'], reason: 'waited for ci-ok' },
  })
  assert.equal(withDecision.action, 'missed')
  assert.equal(withDecision.alarm, 'blocked-missing-ci-ok')
  assert.match(String(withDecision.issue?.body), /blocked-missing-ci-ok/)
  assert.doesNotMatch(String(withDecision.issue?.body), /The gate may never have been asked, so this is the workflow, not the rule/)

  // With no decision — every night before this change — the wording is untouched.
  const withoutDecision = decideSlotWatchdog({ now: SLOT_NOW, runs: [FAILED_RUN], plan: PLAN_RELEASE })
  assert.equal(withoutDecision.alarm, 'workflow-failed')
  assert.match(
    String(withoutDecision.issue?.body),
    /The gate may never have been asked, so this is the workflow, not the rule\./,
    'the older alarm text is pinned so a future editor cannot soften both branches at once',
  )

  // A decision that cannot be read changes nothing: it is not a cause.
  const unreadable = decideSlotWatchdog({ now: SLOT_NOW, runs: [FAILED_RUN], plan: PLAN_RELEASE, decision: { decision: 'nope' } })
  assert.equal(unreadable.alarm, 'workflow-failed')
})
