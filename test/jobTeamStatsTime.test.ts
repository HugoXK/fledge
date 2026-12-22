import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { jobPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

// #2090: lastActivityAt values outside the JS Date range must be treated as
// missing (—) instead of throwing RangeError and turning the job page into 500.

function renderTeamStats(teamStatsJson: string, locale: 'en' | 'zh' = 'en'): string {
  const store = new Store(':memory:')
  try {
    const config = testConfig()
    const user = makeUser(store, { login: 'team-stats-time-viewer', status: 'approved', superadmin: true })
    const viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
    const repo = store.createRepo({
      id: 'repo_team_stats_time', userId: user.id, owner: 'o', name: 'stats-time', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const job = store.createJob({
      id: 'job_team_stats_time', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g',
      callbackHash: 'cbh', platformTokenHash: '',
    })
    return jobPage({ config, locale, viewer, repo, job: { ...job, team_stats_json: teamStatsJson }, events: [] })
  } finally {
    store.close()
  }
}

test('job team stats: an out-of-range timestamp renders as a dash and does not throw', () => {
  const raw = JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: 1e20 }])
  let html = ''
  assert.doesNotThrow(() => { html = renderTeamStats(raw) })
  assert.match(html, /<tr><td>Lead<\/td><td>1<\/td><td>—<\/td><td>—<\/td><\/tr>/)
  assert.doesNotMatch(html, /Invalid time value/)
})

test('job team stats: negative overflow and Number.MAX_VALUE render as a dash', () => {
  for (const value of [-1e20, Number.MAX_VALUE]) {
    const raw = JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: value }])
    let html = ''
    assert.doesNotThrow(() => { html = renderTeamStats(raw) })
    assert.match(html, /<tr><td>Lead<\/td><td>1<\/td><td>—<\/td><td>—<\/td><\/tr>/)
  }
})

test('job team stats: in-range timestamps, including zero and negative values, still render', () => {
  const raw = JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: 1700000000000 }])
  const html = renderTeamStats(raw)
  assert.match(html, /2023-11-14 22:13:20 UTC/)

  const epoch = renderTeamStats(JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: 0 }]))
  assert.match(epoch, /1970-01-01 00:00:00 UTC/)

  const negative = renderTeamStats(JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: -1000 }]))
  assert.match(negative, /1969-12-31 23:59:59 UTC/)
})

test('job team stats: a mixed row list keeps valid and invalid timestamps separate', () => {
  const raw = JSON.stringify([
    null,
    { role: 'lead', calls: 1, lastActivityAt: 1e20 },
    { role: 'dev1', calls: 2, lastActivityAt: 1700000000000 },
  ])
  const html = renderTeamStats(raw)
  assert.match(html, /<tr><td>Lead<\/td><td>1<\/td><td>—<\/td><td>—<\/td><\/tr>/)
  assert.match(html, /<tr><td>Dev-1<\/td><td>2<\/td><td>—<\/td><td>2023-11-14 22:13:20 UTC<\/td><\/tr>/)
})

test('job team stats: Chinese locale also renders the dash without throwing', () => {
  const raw = JSON.stringify([{ role: 'lead', calls: 1, lastActivityAt: 1e20 }])
  let html = ''
  assert.doesNotThrow(() => { html = renderTeamStats(raw, 'zh') })
  assert.match(html, /<tr><td>负责人<\/td><td>1<\/td><td>—<\/td><td>—<\/td><\/tr>/)
})
