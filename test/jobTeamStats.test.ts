import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { jobPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

// #2089: a malformed team_stats_json entry (null, scalar, array, or a missing
// role) must not hide the whole team table, and calls must only render as a
// finite non-negative integer.

function renderTeamStats(teamStatsJson: string | null, locale: 'en' | 'zh' = 'en'): string {
  const store = new Store(':memory:')
  try {
    const config = testConfig()
    const user = makeUser(store, { login: 'team-stats-viewer', status: 'approved', superadmin: true })
    const viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
    const repo = store.createRepo({
      id: 'repo_team_stats', userId: user.id, owner: 'o', name: 'stats', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const job = store.createJob({
      id: 'job_team_stats', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g',
      callbackHash: 'cbh', platformTokenHash: '',
    })
    return jobPage({ config, locale, viewer, repo, job: { ...job, team_stats_json: teamStatsJson }, events: [] })
  } finally {
    store.close()
  }
}

test('job team stats: a null entry is skipped while valid rows render', () => {
  const raw = JSON.stringify([null, { role: 'lead', calls: 2, lastActivityAt: 1700000000000 }])
  const en = renderTeamStats(raw, 'en')
  assert.match(en, /<td>Lead<\/td><td>2<\/td>/)
  assert.doesNotMatch(en, /No team call stats yet\./)
  const zh = renderTeamStats(raw, 'zh')
  assert.match(zh, /<td>负责人<\/td><td>2<\/td>/)
  assert.doesNotMatch(zh, /还没有团队调用统计。/)
})

test('job team stats: negative and fractional calls render as zero', () => {
  const raw = JSON.stringify([
    { role: 'lead', calls: -3, lastActivityAt: 1700000000000 },
    { role: 'dev1', calls: 1.5, lastActivityAt: 1700000000000 },
  ])
  const html = renderTeamStats(raw)
  assert.match(html, /<td>Lead<\/td><td>0<\/td>/)
  assert.match(html, /<td>Dev-1<\/td><td>0<\/td>/)
  assert.doesNotMatch(html, />-3</)
  assert.doesNotMatch(html, />1\.5</)
})

test('job team stats: corrupt mixed entries do not hide the valid row', () => {
  const raw = JSON.stringify([null, 'x', 42, [], { role: 'lead', calls: 3, lastActivityAt: 1700000000000 }])
  const html = renderTeamStats(raw)
  assert.match(html, /<td>Lead<\/td><td>3<\/td>/)
  assert.doesNotMatch(html, /No team call stats yet\./)
})

test('job team stats: all-invalid entries show the empty state without throwing', () => {
  const html = renderTeamStats(JSON.stringify([null, { calls: 1 }]))
  assert.match(html, /No team call stats yet\./)
})

test('job team stats: a valid single row keeps its role, calls and last activity', () => {
  const raw = JSON.stringify([{ role: 'lead', label: 'Lead', calls: 3, lastActivityAt: 1700000000000 }])
  const html = renderTeamStats(raw)
  assert.match(html, /<td>Lead<\/td><td>3<\/td>/)
  assert.match(html, /2023-11-14 22:13:20 UTC/)
})

test('job team stats: invalid JSON and non-array top level show the empty state', () => {
  for (const raw of ['not json', '{"a":1}']) {
    const html = renderTeamStats(raw)
    assert.match(html, /No team call stats yet\./, `${raw} should show the empty state`)
  }
})
