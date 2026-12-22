import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store, type RepoInstanceRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { teamPage } from '../src/views/pages.js'
import { InstanceManager, type TeamLiveState } from '../src/flybot/instances.js'
import { json, makeUser, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #2091: malformed bridge state must not turn the team page into a 500. Invalid
// timestamps are skipped/normalized and call counts render as non-negative ints.

async function renderTeamRoute(
  locale: 'en' | 'zh',
  work: Record<string, unknown>,
): Promise<{ statusCode: number; body: string }> {
  const bridge = await startFakeServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const payload = JSON.parse(body || '{}') as { endpoint?: string }
      if (payload.endpoint === 'state') {
        json(response, 200, { value: {
          bots: [{ name: 'DigitalMate Lead', sessionId: 'lead-1', role: 'Lead' }],
          activity: { 'lead-1': 'thinking' },
          work,
          rooms: {},
          questions: {},
        } })
        return
      }
      json(response, 200, { ok: true })
    })
  })
  const config = testConfig()
  const store = new Store(':memory:')
  const team = { chief: 'chief-1', lead: 'lead-1', product: 'p', test: 't', security: 's', reviewer: 'r', dev1: 'd1', dev2: 'd2', reviewerScope: 'upstream' as const, team: 'DigitalMate', playbook: 0, playbookHash: '' }
  const instance = {
    repo_id: 'repo_team_bad_state', user_id: '', container: 'c', network: 'n', data_dir: '/tmp/team',
    bridge_script: '/tmp/bridge', dsh_port: 1, bridge_port: Number(new URL(bridge.url).port), model_port: 2,
    model_bind: '127.0.0.1', image: 'image', status: 'ready', chief_session: 'chief-1',
    team_json: JSON.stringify(team), bridge_pid: null, log_pid: null, last_error: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
  } as unknown as RepoInstanceRow
  const manager = new InstanceManager(store, config)
  manager.bridgeFor = () => ({ url: `${bridge.url}/run`, token: 'bridge-token', team, instance })
  const built = await buildApp({ config, store, instances: manager, mailer: undefined, runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'team-bad-state', status: 'approved', superadmin: true })
    const repo = store.createRepo({
      id: 'repo_team_bad_state', userId: user.id, owner: 'o', name: 'bad-state', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    instance.repo_id = repo.id
    instance.user_id = user.id
    store.getRepoInstance = () => instance
    const { cookie } = sessionFor(built, user)
    const page = await built.app.inject({
      method: 'GET',
      url: `/repos/${repo.id}/team`,
      headers: { cookie, 'accept-language': locale },
    })
    return { statusCode: page.statusCode, body: page.body }
  } finally {
    await built.close()
    await bridge.close()
  }
}

test('team page: malformed bridge timestamps and counts return 200 instead of 500', async () => {
  const page = await renderTeamRoute('en', {
    bots: { 'lead-1': { since: 1e20, calls: -3 } },
    ended: [
      { sessionId: 'lead-1', at: 'yesterday', calls: 2 },
      { sessionId: 'lead-1', at: 1700000000000, calls: 1.5 },
    ],
  })
  assert.equal(page.statusCode, 200)
  assert.doesNotMatch(page.body, /Invalid time value|RangeError/)
  assert.match(page.body, /data-role="lead"/)
  assert.match(page.body, /Lead/)
  assert.match(page.body, /data-team-since=""/)
  assert.doesNotMatch(page.body, /data-team-since="100000000000000000000"/)
  assert.doesNotMatch(page.body, /-3 calls/)
  assert.doesNotMatch(page.body, /1\.5 calls/)
  assert.match(page.body, /0 calls/)
  assert.doesNotMatch(page.body, /2 calls/)
  assert.match(page.body, /2023-11-14 22:13:20 UTC/)
})

test('team page: valid bridge state keeps timestamps and call counts', async () => {
  const page = await renderTeamRoute('en', {
    bots: { 'lead-1': { calls: 3, since: 1700000000000, tool: 'bash', step: 'npm test' } },
    ended: [{ sessionId: 'lead-1', at: 1700000000000, calls: 2 }],
  })
  assert.equal(page.statusCode, 200)
  assert.match(page.body, /2023-11-14 22:13:20 UTC/)
  assert.match(page.body, /3 calls/)
  assert.match(page.body, /2 calls/)
  assert.match(page.body, /data-team-since="1700000000000"/)
  assert.match(page.body, /bash · npm test/)
})

test('team page: a malformed timeline renders dashes for bad entries without throwing', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'team-timeline-viewer', status: 'approved', superadmin: true })
    const viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
    const repo = store.createRepo({
      id: 'repo_team_timeline', userId: user.id, owner: 'o', name: 'timeline', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const state: TeamLiveState = {
      bots: [],
      questions: [],
      timeline: [
        { role: 'lead', label: 'Lead', at: Number.NaN, calls: 1, kind: 'ended', activity: 'ended', tool: '', step: '' },
        { role: 'dev1', label: 'Dev-1', at: 1e20, calls: 2, kind: 'active', activity: 'thinking', tool: '', step: '' },
        { role: 'test', label: 'Test', at: 1700000000000, calls: 3, kind: 'active', activity: 'working', tool: 'bash', step: 'npm test' },
      ],
      instance: { status: 'ready', container: 'c' },
    }
    let html = ''
    assert.doesNotThrow(() => {
      html = teamPage({ config: testConfig(), locale: 'en', viewer, repo, state, jobs: [] })
    })
    const start = html.indexOf('<div data-team-timeline>')
    const end = html.indexOf('<section class="cols">', start)
    const timeline = html.slice(start, end)
    assert.match(timeline, /2023-11-14 22:13:20 UTC/)
    assert.ok((timeline.match(/—/g) ?? []).length >= 2, 'both malformed timestamps render as a dash')
  } finally {
    store.close()
  }
})
