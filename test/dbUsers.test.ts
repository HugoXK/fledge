import test from 'node:test'
import assert from 'node:assert/strict'

import { Store } from '../src/db.js'
import { addDays } from '../src/lib/time.js'
import { makeUser } from './helpers.js'

// #1224: the users/identity domain lives behind `Store.users`. These are
// contract cases for every method that moved, the column dump, the five refusal
// paths and the migration count. The Store methods stay as delegations.

function fixture() {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'identity-owner', status: 'approved' })
  return { store, user }
}

test('facade users: account upsert, lookups, status, role, quota, email and preference writes', () => {
  const { store, user } = fixture()
  try {
    // upsertGithubUser: an existing github id updates the row instead of inserting.
    const again = store.users.upsertGithubUser({
      id: user.id, githubId: user.github_id, login: 'identity-renamed', name: 'Renamed',
      email: null, avatarUrl: null, isAdmin: false, initialQuotaCny: 1,
    })
    assert.equal(again.login, 'identity-renamed')
    assert.equal(store.users.listUsers().length, 1)

    // userById / userByGithubId / userByLogin / listUsers
    assert.equal(store.users.userById(user.id)?.login, 'identity-renamed')
    assert.equal(store.users.userByGithubId(user.github_id)?.id, user.id)
    assert.equal(store.users.userByLogin('IDENTITY-RENAMED')?.id, user.id)
    assert.ok(store.users.listUsers('approved').some((row) => row.id === user.id))

    // setUserStatus / markApprovalSent / setUserRole / ensureSuperadmin
    store.users.setUserStatus(user.id, 'pending', 'tester')
    assert.equal(store.users.userById(user.id)?.status, 'pending')
    store.users.setUserStatus(user.id, 'approved', 'tester')
    assert.equal(store.users.userById(user.id)?.approved_by, 'tester')
    store.users.markApprovalSent(user.id)
    assert.notEqual(store.users.userById(user.id)?.approval_sent_at, null)
    store.users.setUserRole(user.id, 'admin')
    assert.equal(store.users.userById(user.id)?.role, 'admin')
    store.users.ensureSuperadmin('IDENTITY-RENAMED')
    assert.equal(store.users.userById(user.id)?.role, 'superadmin')

    // setUserQuota / setUserQuotaUnlimited / addUserUsage
    store.users.setUserQuota(user.id, 9)
    store.users.setUserQuotaUnlimited(user.id, true)
    store.users.addUserUsage(user.id, 1.5)
    const quota = store.users.userById(user.id)
    assert.equal(quota?.quota_cny, 9)
    assert.equal(quota?.quota_unlimited, 1)
    assert.equal(quota?.quota_used_usd, 1.5)

    // setEmailJobUpdates / setEmailDailyDigest / setEmailJobSuccess / setUserQuietHours / setNotifyEmail
    store.users.setEmailJobUpdates(user.id, false)
    store.users.setEmailDailyDigest(user.id, false)
    store.users.setEmailJobSuccess(user.id, false)
    store.users.setUserQuietHours(user.id, '22:00', '07:00')
    store.users.setNotifyEmail(user.id, 'owner@example.test')
    const prefs = store.users.userById(user.id)
    assert.equal(prefs?.email_job_updates, 0)
    assert.equal(prefs?.email_daily_digest, 0)
    assert.equal(prefs?.email_job_success, 0)
    assert.equal(prefs?.quiet_hours_start, '22:00')
    assert.equal(prefs?.quiet_hours_end, '07:00')
    assert.equal(prefs?.notify_email, 'owner@example.test')
    store.users.setUserQuietHours(user.id, '', null)
    assert.equal(store.users.userById(user.id)?.quiet_hours_start, null)

    // userReadyForScheduling / setUserGithubToken / setUserOwnModel / setUserAllowPrivateModels
    assert.equal(store.users.userReadyForScheduling(user.id), true)
    store.users.setUserGithubToken(user.id, 'v1:cipher', 'repo')
    store.users.setUserOwnModel(user.id, 'https://model.example.test', 'v1:key', 'model-a')
    store.users.setUserAllowPrivateModels(user.id, true)
    const model = store.users.userById(user.id)
    assert.equal(model?.github_token_enc, 'v1:cipher')
    assert.equal(model?.github_token_scopes, 'repo')
    assert.equal(model?.own_llm_base_url, 'https://model.example.test')
    assert.equal(model?.own_llm_model, 'model-a')
    assert.equal(model?.allow_private_models, 1)
  } finally {
    store.close()
  }
})

test('facade applications: submitApplication, queuePosition and pendingTotal', () => {
  const store = new Store(':memory:')
  try {
    const approved = makeUser(store, { login: 'approved-user', status: 'approved' })
    assert.equal(store.users.queuePosition(approved.id), null, 'an approved account is not in the onboarding queue')
    const first = makeUser(store, { login: 'applicant-1', status: 'pending' })
    makeUser(store, { login: 'applicant-2', status: 'pending' })
    assert.equal(store.users.pendingTotal(), 2)

    const onboarding = store.users.upsertGithubUser({
      id: 'applicant-onboarding', githubId: 5150, login: 'applicant-3', name: null,
      email: null, avatarUrl: null, isAdmin: false, initialQuotaCny: 1,
    })
    assert.equal(store.users.pendingTotal(), 2, 'an onboarding row is not pending yet')
    assert.equal(store.users.submitApplication(first.id, {
      name: 'Applicant One', disclaimerVersion: 'v1', securityVersion: 'v1',
      agreementHash: 'hash', ip: '127.0.0.1', userAgent: 'test',
    }), false, 'only an onboarding row can submit')
    assert.equal(store.users.submitApplication(onboarding.id, {
      name: 'Applicant Three', disclaimerVersion: 'v1', securityVersion: 'v1',
      agreementHash: 'hash', ip: '127.0.0.1', userAgent: 'test',
    }), true)
    assert.equal(store.users.pendingTotal(), 3)
    assert.equal(store.users.userById(onboarding.id)?.application_submitted_at === null, false)
    assert.ok((store.users.queuePosition(onboarding.id) ?? 0) >= 1)
  } finally {
    store.close()
  }
})

test('facade user models: create, list, read, update and delete', () => {
  const { store, user } = fixture()
  try {
    const created = store.users.createUserModel({
      id: 'model_1', userId: user.id, label: 'own', baseUrl: 'https://model.example.test',
      keyEnc: 'v1:key', model: 'model-a', allowPrivate: true,
    })
    assert.equal(created.id, 'model_1')
    assert.equal(store.users.listUserModels(user.id).length, 1)
    assert.equal(store.users.userModelById('model_1', user.id)?.label, 'own')
    store.users.updateUserModel('model_1', user.id, { label: 'updated', allow_private: 0 })
    const updated = store.users.userModelById('model_1', user.id)
    assert.equal(updated?.label, 'updated')
    assert.equal(updated?.allow_private, 0)
    store.users.deleteUserModel('model_1', user.id)
    assert.equal(store.users.userModelById('model_1', user.id), undefined)
  } finally {
    store.close()
  }
})

test('facade sessions: create, read, recent auth, list, revoke and expiry sweep', () => {
  const { store, user } = fixture()
  try {
    store.users.createSession({
      idHash: 'session_1', userId: user.id, expiresAt: addDays(1), recentAuthAt: addDays(-1),
      ip: '127.0.0.1', userAgent: 'test',
    })
    assert.equal(store.users.getSession('session_1')?.user_id, user.id)
    assert.equal(store.users.listSessions(user.id).length, 1)
    store.users.markRecentAuth('session_1', '2026-12-06T00:00:00.000Z')
    assert.equal(store.users.getSession('session_1')?.recent_auth_at, '2026-12-06T00:00:00.000Z')
    store.users.createSession({
      idHash: 'session_2', userId: user.id, expiresAt: addDays(1), recentAuthAt: addDays(-1),
      ip: null, userAgent: null,
    })
    assert.equal(store.users.deleteOtherSessions(user.id, 'session_1'), 1)
    assert.equal(store.users.deleteSessionOfUser('another-user', 'session_1'), false)
    assert.equal(store.users.deleteSessionOfUser(user.id, 'session_1'), true)
    assert.equal(store.users.listSessions(user.id).length, 0)
    store.users.deleteSession('session_2')
    store.users.createSession({
      idHash: 'session_expired', userId: user.id, expiresAt: '2000-01-01T00:00:00.000Z',
      recentAuthAt: '2000-01-01T00:00:00.000Z', ip: null, userAgent: null,
    })
    assert.equal(store.users.getSession('session_expired'), undefined)
    store.users.deleteExpiredSessions()
    assert.equal(store.users.listSessions(user.id).length, 0)
  } finally {
    store.close()
  }
})

test('facade approval and API tokens: issue, find, use, touch and revoke', () => {
  const { store, user } = fixture()
  try {
    store.users.createApprovalToken('approval_hash', user.id, 'approve', addDays(1))
    assert.equal(store.users.findApprovalToken('approval_hash')?.action, 'approve')
    store.users.useApprovalToken('approval_hash')
    assert.equal(store.users.findApprovalToken('approval_hash'), undefined, 'a used approval token is refused')

    const created = store.users.createApiToken({
      id: 'api_1', userId: user.id, kind: 'pat', name: 'token', tokenHash: 'api_hash',
      prefix: 'flg_abc', expiresAt: addDays(1),
    })
    assert.equal(created.scope, 'gateway')
    assert.equal(store.users.findApiToken('api_hash')?.id, 'api_1')
    store.users.touchApiToken('api_1')
    assert.notEqual(store.users.listApiTokens(user.id)[0]?.last_used_at, null)
    store.users.revokeApiToken('api_1', user.id)
    assert.equal(store.users.findApiToken('api_hash'), undefined, 'a revoked token is refused')
    assert.equal(store.users.listApiTokens(user.id).length, 0)
  } finally {
    store.close()
  }
})

test('facade gate sessions: create, read, update, claim and list', () => {
  const { store, user } = fixture()
  try {
    const repo = store.createRepo({
      id: 'repo_gate', userId: user.id, owner: 'acme', name: 'gate', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false,
      intervalMinutes: 60,
    })
    const created = store.users.createGateSession({
      id: 'gate_1', repoId: repo.id, status: 'analyzing', baseSha: 'a'.repeat(40),
      planJson: '{"steps":[]}', planHash: 'hash',
    })
    assert.equal(created.status, 'analyzing')
    assert.equal(store.users.getGateSession('gate_1')?.repo_id, repo.id)
    assert.equal(store.users.getGateSessionForRepo(repo.id, 'gate_1')?.id, 'gate_1')
    assert.equal(store.users.getGateSessionForRepo('other-repo', 'gate_1'), undefined)
    assert.equal(store.users.listGateSessionsForRepo(repo.id).length, 1)
    store.users.updateGateSession('gate_1', { status: 'proposed', pr_url: null })
    assert.equal(store.users.getGateSession('gate_1')?.status, 'proposed')
    assert.equal(store.users.claimGateSession('gate_1', 'analyzing', 'confirmed'), undefined)
    assert.equal(store.users.claimGateSession('gate_1', 'proposed', 'confirmed')?.status, 'confirmed')
  } finally {
    store.close()
  }
})

test('the old Store methods are thin delegations: both surfaces see the same row', () => {
  const { store, user } = fixture()
  try {
    assert.deepEqual(store.userById(user.id), store.users.userById(user.id))
    store.setUserQuota(user.id, 42)
    assert.equal(store.users.userById(user.id)?.quota_cny, 42)
    store.users.setUserRole(user.id, 'admin')
    assert.equal(store.userById(user.id)?.role, 'admin')
  } finally {
    store.close()
  }
})

// The card's dump: the same fixed seed through the old Store surface and through
// the facade, every column of every row in the six tables compared as text. The
// two stores are created a few milliseconds apart, so only the generated ISO
// clock is normalised; every caller-supplied column is compared verbatim.
function dump(store: Store): string {
  const tables = ['users', 'sessions', 'approval_tokens', 'api_tokens', 'user_models', 'gate_sessions']
  const parts: string[] = []
  for (const table of tables) {
    const rows = store.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`)
    parts.push(`${table}:${JSON.stringify(rows)}`)
  }
  return parts.join('\n').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<clock>')
}

function seed(store: Store, viaFacade: boolean): void {
  const surface: Store | Store['users'] = viaFacade ? store.users : store
  const user = surface.upsertGithubUser({
    id: 'dump_user', githubId: 4242, login: 'dump-login', name: 'Dump User',
    email: 'dump@example.test', avatarUrl: null, isAdmin: false, initialQuotaCny: 3,
  })
  surface.setUserStatus(user.id, 'approved', 'dump-tester')
  surface.setUserQuota(user.id, 7)
  surface.setUserQuietHours(user.id, '21:00', '06:00')
  surface.setNotifyEmail(user.id, 'dump@example.test')
  surface.setUserGithubToken(user.id, 'v1:token', 'repo')
  surface.createUserModel({
    id: 'dump_model', userId: user.id, label: 'dump', baseUrl: 'https://model.example.test',
    keyEnc: 'v1:key', model: 'model-a', allowPrivate: false,
  })
  surface.createSession({
    idHash: 'dump_session', userId: user.id, expiresAt: addDays(1), recentAuthAt: addDays(-1),
    ip: '127.0.0.1', userAgent: 'dump',
  })
  surface.createApprovalToken('dump_approval', user.id, 'approve', addDays(1))
  surface.createApiToken({
    id: 'dump_api', userId: user.id, kind: 'pat', name: 'dump', tokenHash: 'dump_hash',
    prefix: 'flg_dump', expiresAt: addDays(1),
  })
  const repo = store.createRepo({
    id: 'dump_repo', userId: user.id, owner: 'acme', name: 'dump', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false,
    intervalMinutes: 60,
  })
  surface.createGateSession({
    id: 'dump_gate', repoId: repo.id, status: 'proposed', baseSha: 'b'.repeat(40),
    planJson: '{"steps":[]}', planHash: 'dump-plan',
  })
}

test('dump equivalence: all six tables match between the Store surface and the facade, column by column', () => {
  const viaStore = new Store(':memory:')
  const viaFacade = new Store(':memory:')
  try {
    seed(viaStore, false)
    seed(viaFacade, true)
    const left = dump(viaStore)
    const right = dump(viaFacade)
    assert.equal(right, left)
    for (const table of ['users', 'sessions', 'approval_tokens', 'api_tokens', 'user_models', 'gate_sessions']) {
      assert.ok(left.includes(`${table}:`), `${table} is in the dump`)
    }
  } finally {
    viaStore.close()
    viaFacade.close()
  }
})

test('error equivalence: unknown user, expired session, used approval token, revoked token and a write on a closed connection are refused', () => {
  const { store, user } = fixture()
  try {
    assert.equal(store.users.userById('missing'), undefined)
    assert.equal(store.users.userByGithubId(987654321), undefined)
    assert.equal(store.users.userByLogin('missing'), undefined)
    assert.equal(store.users.userReadyForScheduling('missing'), false)
    assert.equal(store.users.getSession('missing'), undefined)
    assert.equal(store.users.findApprovalToken('missing'), undefined)
    assert.equal(store.users.findApiToken('missing'), undefined)
    assert.equal(store.users.getGateSession('missing'), undefined)
    store.users.createApprovalToken('used_hash', user.id, 'reject', addDays(1))
    store.users.useApprovalToken('used_hash')
    assert.equal(store.users.findApprovalToken('used_hash'), undefined)
    store.users.createApiToken({
      id: 'revoked_api', userId: user.id, kind: 'pat', name: 'revoked', tokenHash: 'revoked_hash',
      prefix: 'flg_rev', expiresAt: addDays(1),
    })
    store.users.revokeApiToken('revoked_api', user.id)
    assert.equal(store.users.findApiToken('revoked_hash'), undefined)
    store.users.createSession({
      idHash: 'expired_session', userId: user.id, expiresAt: '2000-01-01T00:00:00.000Z',
      recentAuthAt: '2000-01-01T00:00:00.000Z', ip: null, userAgent: null,
    })
    assert.equal(store.users.getSession('expired_session'), undefined)
  } finally {
    store.close()
  }
  assert.throws(() => store.users.setUserRole(user.id, 'admin'), 'a write on the closed connection throws')
})

test('migration still runs in the constructor through the facade and reports the same counts', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(store.migrateIdentity().users, 0)
    makeUser(store, { login: 'counted-user' })
    assert.equal(store.migrateIdentity().users, 1)
  } finally {
    store.close()
  }
})
