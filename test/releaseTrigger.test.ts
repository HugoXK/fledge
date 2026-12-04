import test from 'node:test'
import assert from 'node:assert/strict'
import { decideTrigger, latestBoundary, BOUNDARY } from '../scripts/lib/release-trigger.mjs'
import type { TriggerInput } from '../scripts/lib/release-trigger.mjs'

// #315: the nightly release had one dependable delivery path, `on.schedule`, and
// GitHub delivered it once in 68 runs — 6h27m late. The rule now runs on a push
// to `main`, and this predicate is the whole policy: a slot ships at most once,
// the marker is remote state (the tag and the `release/v<next>` branch), and a
// dropped slot is caught up by the next push rather than costing a whole week.
//
// ADR 0030 moved the slot from the daily 02:00Z to Friday 12:00Z (Friday 20:00
// Asia/Shanghai): one release a week. Every case below is written against that
// weekly boundary.
//
// Every case below fails on the pre-#315 tree, where the module does not exist
// and the `release` job's `if:` refuses a push outright.

// Friday 2026-11-13 12:00Z. The week's slot, and the previous Friday for a
// reading that lands before it.
const boundary = '2026-11-13T12:00:00.000Z'

function base(over: Partial<TriggerInput> = {}): TriggerInput {
  return {
    event: 'push',
    now: '2026-11-13T13:00:00Z',
    tags: ['v0.3.1'],
    branches: ['main', 'dev1/315-release-trigger'],
    openReleasePullRequests: [],
    nextVersion: '0.3.2',
    lastTagCommittedAt: '2026-11-06T13:00:00Z',
    guardsPass: true,
    guardReason: 'ok',
    ...over,
  }
}

test('the boundary is Friday 12:00Z of the same UTC week, and the previous Friday before it', () => {
  assert.equal(latestBoundary('2026-11-13T13:00:00Z'), boundary)
  assert.equal(latestBoundary('2026-11-13T11:59:59Z'), '2026-11-06T12:00:00.000Z')
  assert.equal(latestBoundary('2026-11-13T12:00:00Z'), boundary)
  assert.equal(latestBoundary('2026-11-17T09:00:00Z'), boundary, 'a midweek reading still belongs to the Friday that opened it')
  assert.equal(BOUNDARY, '12:00Z Friday')
  assert.equal(latestBoundary('not a date'), null, 'an unreadable clock has no boundary and never plans')
})

test('case 1: a push after the boundary with an older tag and nothing in flight plans', () => {
  const decision = decideTrigger(base())
  assert.equal(decision.plan, true)
  assert.equal(decision.catchUp, false)
  assert.match(decision.reason, /^slot-open/)
  assert.match(decision.reason, new RegExp(boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('case 2: an existing release/v0.3.2 branch blocks the week and names it', () => {
  const decision = decideTrigger(base({ branches: ['main', 'release/v0.3.2'] }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^branch-exists/)
  assert.match(decision.reason, /release\/v0\.3\.2/)
})

test('case 2b: a branch for another version does not block this week', () => {
  const decision = decideTrigger(base({ branches: ['main', 'release/v0.4.0'] }))
  assert.equal(decision.plan, true)
})

test('case 3: an open release pull request blocks the week and names it', () => {
  const decision = decideTrigger(base({ openReleasePullRequests: [{ number: 42, branch: 'release/v0.3.2' }] }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^open-pr/)
  assert.match(decision.reason, /#42/)
})

// #1204: a week held by an open release pull request was a green no-plan that
// said nothing anywhere a person reads, and the one fact that decides whether it
// ships — is that pull request mergeable? — was never collected. The reason now
// carries the head and the `ci-ok` conclusion, so a red week is visible on #80.
test('case 3b: a held week names the pull request head and its ci-ok conclusion', () => {
  const head = '9ee14f9ea552e224e842e0a6650771e42cd0324f'
  const red = decideTrigger(base({ openReleasePullRequests: [{ number: 1200, branch: 'release/v0.4.5', headSha: head, ciOk: 'failure' }] }))
  assert.equal(red.plan, false)
  assert.match(red.reason, /^open-pr/)
  assert.match(red.reason, /#1200/)
  assert.match(red.reason, /failure/, 'the conclusion is part of the reason, so a red week is not silent')
  assert.match(red.reason, /9ee14f9/, 'the short head lets a reader find the run without opening the pull request')

  const green = decideTrigger(base({ openReleasePullRequests: [{ number: 1200, branch: 'release/v0.4.5', headSha: head, ciOk: 'success' }] }))
  assert.equal(green.plan, false, 'a green release pull request still holds the slot: only a merge clears it')
  assert.match(green.reason, /success/)
  assert.notEqual(green.reason, red.reason, 'a red week and a green week must not read the same')
})

test('case 4: a tag newer than the boundary means the slot already shipped', () => {
  const decision = decideTrigger(base({ lastTagCommittedAt: '2026-11-13T13:05:00Z' }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^slot-shipped/)
})

test('case 5: a push before this Friday\'s boundary catches up a dropped slot', () => {
  const decision = decideTrigger(base({ now: '2026-11-13T11:00:00Z', lastTagCommittedAt: '2026-11-05T16:00:00Z' }))
  assert.equal(decision.plan, true)
  assert.equal(decision.catchUp, true)
  assert.match(decision.reason, /^catch-up/)
})

test('case 5b: a push before the boundary after the previous slot shipped is quiet, not a catch-up', () => {
  const decision = decideTrigger(base({ now: '2026-11-13T11:00:00Z', lastTagCommittedAt: '2026-11-06T13:00:00Z' }))
  assert.equal(decision.plan, false)
  assert.equal(decision.catchUp, false)
  assert.match(decision.reason, /^slot-shipped/)
})

test('case 6: schedule plans on the same state, and not when the branch exists', () => {
  assert.equal(decideTrigger(base({ event: 'schedule' })).plan, true)
  const blocked = decideTrigger(base({ event: 'schedule', branches: ['release/v0.3.2'] }))
  assert.equal(blocked.plan, false)
  assert.match(blocked.reason, /release\/v0\.3\.2/)
})

test('case 7: a planner guard refuses the week and the reason names the guard', () => {
  const decision = decideTrigger(base({ guardsPass: false, guardReason: 'not-enough-prs; 9 merged since v0.3.1' }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^guard: not-enough-prs/)
  assert.match(decision.reason, /9 merged since v0\.3\.1/)
})

test('the tag of the next version already existing blocks the week, whatever the clock says', () => {
  const decision = decideTrigger(base({ tags: ['v0.3.1', 'v0.3.2'] }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^tag-exists: v0\.3\.2/)
})

test('an unknown event never plans', () => {
  const decision = decideTrigger(base({ event: 'workflow_run' }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^unknown-event/)
})

test('a manual dispatch is evaluated like a schedule, so the summary can say what the week would do', () => {
  assert.equal(decideTrigger(base({ event: 'workflow_dispatch' })).plan, true)
})

test('a midweek dispatch in a week that has not shipped is the catch-up and plans', () => {
  const decision = decideTrigger(base({ event: 'workflow_dispatch', now: '2026-11-11T03:00:00Z', lastTagCommittedAt: '2026-11-05T03:00:00Z' }))
  assert.equal(decision.plan, true)
  assert.match(decision.reason, /^slot-open/)
})

test('a midweek dispatch in a week that already shipped is refused: one release a week', () => {
  const decision = decideTrigger(base({ event: 'workflow_dispatch', now: '2026-11-11T03:00:00Z', lastTagCommittedAt: '2026-11-07T13:00:00Z' }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^slot-shipped/)
})

test('an unreadable tag time fails closed: a slot that cannot be judged does not ship', () => {
  const decision = decideTrigger(base({ lastTagCommittedAt: 'yesterday-ish' }))
  assert.equal(decision.plan, false)
  assert.match(decision.reason, /^invalid-tag-time/)
})

test('no tag yet is not an unreadable tag: a first release plans when the guards pass', () => {
  const decision = decideTrigger(base({ lastTagCommittedAt: '', tags: [] }))
  assert.equal(decision.plan, true)
})

test('the branch, the pull request and the tag each outrank the clock, so the reason names the real blocker', () => {
  const blocked = decideTrigger(base({ lastTagCommittedAt: '2026-11-13T13:05:00Z', branches: ['release/v0.3.2'] }))
  assert.match(blocked.reason, /^branch-exists/)
})

// #881: the production host runs ~28 minutes ahead of GitHub (#758), so the
// external trigger fired at 11:32Z for the 12:00Z slot and the release commit
// kept 11:32Z as its time. Comparing the tag against the boundary *instant* then
// read the slot as unshipped and released again the next week. The tag now
// counts for the slot from an hour before the boundary.
test('#881: a tag committed earlier on the boundary day has shipped the slot', () => {
  const decision = decideTrigger(base({
    event: 'schedule',
    now: '2026-11-13T12:00:00Z',
    lastTagCommittedAt: '2026-11-13T11:32:00Z',
  }))
  assert.equal(decision.plan, false, 'a tag committed 28 minutes early still fills that slot')
  assert.match(decision.reason, /^slot-shipped/)
})

test('#881: a tag from an earlier day in the same week leaves the slot open', () => {
  // The control: the early-tag rule must not swallow Thursday's tag and stop the
  // week from releasing.
  const decision = decideTrigger(base({
    event: 'schedule',
    now: '2026-11-13T12:00:00Z',
    lastTagCommittedAt: '2026-11-12T23:59:59Z',
  }))
  assert.equal(decision.plan, true)
  assert.match(decision.reason, /^slot-open/)
})

test('#881: an external dispatch before the boundary is refused, not planned', () => {
  const decision = decideTrigger(base({ event: 'workflow_dispatch', now: '2026-11-13T11:32:00Z' }))
  assert.equal(decision.plan, false, 'a dispatch that arrives 28 minutes early must not ship a slot')
  assert.match(decision.reason, /^before-boundary/)
})
