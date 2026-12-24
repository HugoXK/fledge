import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { promoteDiscoveredIssue } from '../src/jobs/discoveryPromotion.js'
import { sha256Hex } from '../src/lib/secrets.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

function fixture() {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'discovery-promote', status: 'approved' })
  const repo = store.createRepo({ id: 'repo_discovery_promote', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  return { store, user, repo }
}

const now = new Date('2026-11-15T00:00:00.000Z')
const issue = (n: number) => `https://github.com/o/r/issues/${String(n)}`

test('discovery promotion is off by default and never creates a work item', () => {
  const { store, user, repo } = fixture()
  try {
    const result = promoteDiscoveredIssue(store, testConfig(), { repoId: repo.id, userId: user.id, issueUrl: issue(1), now })
    assert.equal(result.status, 'disabled')
    assert.equal(store.findWorkItemByIssueUrl(repo.id, issue(1)), undefined)
  } finally {
    store.close()
  }
})

test('an enabled promotion creates one proposed work item, dedupes the issue and caps the day', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 2 })
    const first = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), title: 'First discovered issue', now })
    assert.equal(first.status, 'promoted')
    const item = store.getWorkItem(first.workItemId ?? '')
    assert.ok(item !== undefined)
    assert.equal(item.state, 'proposed')
    assert.equal(item.issue_url, issue(1))
    assert.equal(item.pr_url, null)

    const duplicate = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now })
    assert.equal(duplicate.status, 'duplicate')
    assert.equal(duplicate.workItemId, first.workItemId)

    const second = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(2), now })
    assert.equal(second.status, 'promoted')

    const capped = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(3), now })
    assert.equal(capped.status, 'cap')
    assert.equal(store.findWorkItemByIssueUrl(repo.id, issue(3)), undefined)
    assert.equal(store.getSetting(`discover-promote:${repo.id}:2026-11-15`), '2')
  } finally {
    store.close()
  }
})

// #803 says only "The setting has a daily cap". A deployment-wide counter let
// one repository spend every other repository's day, so the cap is per
// repository: a busy repository cannot starve a quiet one.
test('the daily cap is per repository', () => {
  const { store, user, repo } = fixture()
  const other = store.createRepo({ id: 'repo_discovery_promote_b', userId: user.id, owner: 'o', name: 'r2', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 1 })
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now }).status, 'promoted')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(2), now }).status, 'cap')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: other.id, userId: user.id, issueUrl: issue(3), now }).status, 'promoted')
  } finally {
    store.close()
  }
})

// A non-numeric setting reads as NaN, and `NaN >= cap` is false forever, so one
// bad write used to switch the cap off for good. A corrupt value counts as 0 and
// the next promotion rewrites a finite number.
test('a corrupt counter value cannot switch the cap off', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 1 })
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now }).status, 'promoted')
    const counter = store.listSettings('discover-promote')[0]
    assert.ok(counter !== undefined)
    store.setSetting(counter.key, 'not-a-number')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(2), now }).status, 'promoted')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(3), now }).status, 'cap')
  } finally {
    store.close()
  }
})

test('a promoted work item keeps the priority it was given', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 3 })
    const result = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), priority: 2, now })
    assert.equal(result.status, 'promoted')
    assert.equal(store.getWorkItem(result.workItemId ?? '')?.priority, 2)
  } finally {
    store.close()
  }
})

test('a discovery result without an issue URL is not promoted', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 3 })
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: null, now }).status, 'no-issue')
  } finally {
    store.close()
  }
})

// #1643: the work item and its counter are one write. A failure after the insert
// used to leave a work item whose counter never moved, which is a silent cap
// bypass; with one transaction the failed half must leave nothing behind.
test('a counter write that fails leaves no work item and no counter', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 3 })
    const key = `discover-promote:${repo.id}:2026-11-15`
    const put = store.setSetting.bind(store)
    store.setSetting = (name: string, value: string): void => {
      if (name === key) throw new Error('counter write failed')
      put(name, value)
    }
    assert.throws(
      () => promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now }),
      /counter write failed/,
    )
    store.setSetting = put
    assert.equal(store.findWorkItemByIssueUrl(repo.id, issue(1)), undefined, 'the work item rolled back with the counter')
    assert.equal(store.getSetting(key), undefined, 'and the counter never moved')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now }).status, 'promoted', 'the next promotion still works')
  } finally {
    store.close()
  }
})

// Acceptance 1 and 3: the counter tracks what committed, and a refused
// promotion (cap or duplicate) writes nothing at all.
test('the counter equals the committed work items and a refused promotion writes nothing', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 2 })
    const key = `discover-promote:${repo.id}:2026-11-15`
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now }).status, 'promoted')
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(2), now }).status, 'promoted')
    assert.equal(store.getSetting(key), '2')
    assert.equal(store.listWorkItems(repo.id).length, 2)
    assert.equal(promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(3), now }).status, 'cap')
    assert.equal(store.getSetting(key), '2', 'a capped promotion does not move the counter')
    assert.equal(store.listWorkItems(repo.id).length, 2, 'and creates no work item')
    const duplicate = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(1), now })
    assert.equal(duplicate.status, 'duplicate')
    assert.equal(store.getSetting(key), '2', 'a duplicate does not move the counter either')
  } finally {
    store.close()
  }
})

// The caller records the outcome it actually got: a promotion rolled back inside
// its transaction is an error in the trail, never `promoted`.
test('a rolled-back discovery promotion is audited as an error, not as promoted', async () => {
  const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 3 })
  const store = new Store(':memory:')
  const jobs = new Jobs(store, config, { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  try {
    const user = makeUser(store, { login: 'rolled-back-promote', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_rolled_back', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'developer', upstreamHtmlUrl: 'https://github.com/o/r', goal: '', autoIterate: true, intervalMinutes: 60 })
    const secret = 'rolled-back-secret'
    store.createJob({ id: 'job_rolled_back', repoId: repo.id, userId: user.id, trigger: 'schedule', goal: 'discover', callbackHash: sha256Hex(secret), platformTokenHash: '', kind: 'discover' })
    store.updateJob('job_rolled_back', { status: 'running', started_at: new Date().toISOString() })
    const key = `discover-promote:${repo.id}:${new Date().toISOString().slice(0, 10)}`
    const put = store.setSetting.bind(store)
    store.setSetting = (name: string, value: string): void => {
      if (name === key) throw new Error('counter write failed')
      put(name, value)
    }
    const result = await jobs.handleCallback('job_rolled_back', secret, { status: 'succeeded', issueUrl: 'https://github.com/o/r/issues/9', summary: 'found a concrete bug' })
    store.setSetting = put
    assert.equal(result.ok, true, 'the job callback itself still succeeds')
    assert.equal(store.findWorkItemByIssueUrl(repo.id, 'https://github.com/o/r/issues/9'), undefined, 'no half-committed work item')
    assert.ok(!store.listAudit().some((entry) => entry.action === 'job.discovery_promoted'), 'nothing is recorded as promoted')
    const skipped = store.listAudit().find((entry) => entry.action === 'job.discovery_promotion_skipped')
    assert.ok(skipped !== undefined, 'the rolled-back promotion is recorded')
    assert.match(skipped.detail ?? '', /error/, 'and it says error, not promoted')
  } finally {
    store.close()
  }
})

// #2095: Number() reads `0x2` as 2, `1e2` as 100 and `-1` as -1, so a corrupt
// counter could either trigger the cap early or hand the day an extra
// promotion. Only a canonical decimal non-negative integer is a count.
test('a discovery counter that is not a canonical decimal non-negative integer counts as zero', () => {
  const { store, user, repo } = fixture()
  try {
    const config = testConfig({ autoPromoteDiscovery: true, autoPromoteDiscoveryDailyCap: 2 })
    const key = `discover-promote:${repo.id}:2026-11-15`
    const promote = (n: number, stored: string) => {
      store.setSetting(key, stored)
      const result = promoteDiscoveredIssue(store, config, { repoId: repo.id, userId: user.id, issueUrl: issue(n), now })
      return { result, counter: store.getSetting(key) }
    }

    let issueNumber = 100
    for (const stored of ['0x2', '1e2', '-1', '', '   ', '1.9', '+1', '2x']) {
      const { result, counter } = promote(issueNumber++, stored)
      assert.equal(result.status, 'promoted', `${JSON.stringify(stored)} must count as zero, not as a cap`)
      assert.ok(store.getWorkItem(result.workItemId ?? '') !== undefined, `${JSON.stringify(stored)} still creates its work item`)
      assert.equal(counter, '1', `${JSON.stringify(stored)} must write the first promotion`)
    }

    const spaced = promote(issueNumber++, ' 1 ')
    assert.equal(spaced.result.status, 'promoted', 'surrounding whitespace is ignored')
    assert.equal(spaced.counter, '2', 'a readable count of one becomes two')

    const one = promote(issueNumber++, '1')
    assert.equal(one.result.status, 'promoted')
    assert.equal(one.counter, '2')

    const cap = promote(issueNumber++, '2')
    assert.equal(cap.result.status, 'cap', 'a readable count at the cap still refuses')
    assert.equal(cap.counter, '2', 'a refused promotion leaves the counter alone')
  } finally {
    store.close()
  }
})
