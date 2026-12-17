import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { acquireLeaderLease } from '../src/db/leaderLease.js'
import { MockRunner } from '../src/jobs/mock.js'
import { adminPage } from '../src/views/pages.js'
import { MemoryMailer, flashOf, formBody, makeTerminalJob, makeUser, sessionFor, testConfig } from './helpers.js'

test('admin jobs and audit paginate at ten rows with friendly audit labels', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'boss', admin: true })
    const repo = store.createRepo({
      id: 'repo_admin',
      userId: admin.id,
      owner: 'octo',
      name: 'demo',
      defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer',
      goal: '',
      autoIterate: false,
      intervalMinutes: 1440,
    })
    for (let i = 0; i < 12; i += 1) {
      makeTerminalJob(store, { id: `job_admin_${i}`, repoId: repo.id, userId: admin.id, trigger: 'manual', goal: 'goal', callbackHash: `hash-${i}`, platformTokenHash: '', kind: i % 2 === 0 ? 'iterate' : 'review' })
      store.audit(admin.id, i % 2 === 0 ? 'token.created' : 'token.revoked', i % 2 === 0 ? 'flybot-cli' : null)
    }
    const { cookie } = sessionFor(built, admin)
    const page = await built.app.inject({ method: 'GET', url: '/admin?jobsPage=2&auditPage=2', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /2 \/ 2 · 12/)
    assert.match(page.body, /创建 token/)
    assert.match(page.body, /撤销 token/)
    assert.match(page.body, /flybot-cli/)
    assert.match(page.body, /@boss/)
    assert.match(page.body, /每页 10 条/)
    assert.doesNotMatch(page.body, /onsubmit=|onclick=/)
    // #1995: each pager returns to its own section and keeps the other page.
    assert.match(page.body, /href="\/admin\?auditPage=2&amp;jobsPage=1#jobs"/)
    assert.match(page.body, /href="\/admin\?jobsPage=2&amp;auditPage=1#audit"/)
    const first = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie } })
    assert.match(first.body, /href="\/admin\?auditPage=1&amp;jobsPage=2#jobs"/)
    assert.match(first.body, /href="\/admin\?jobsPage=1&amp;auditPage=2#audit"/)
    const bare = adminPage({ config, locale: 'zh', viewer: { user: store.userById(admin.id)!, csrfToken: 'csrf' }, users: [], jobs: [], jobsPage: 1, jobsTotal: 12, audit: [], auditPage: 1, auditTotal: 12, perPage: 10, showAudit: false })
    assert.match(bare, /href="\/admin\?jobsPage=2#jobs"/)
    assert.doesNotMatch(bare, /#audit/)
  } finally {
    await built.close()
  }
})

test('the empty release chain explains itself without dumping a host path', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'release-chain-admin', admin: true, status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    const page = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: `${cookie}; fledge_lang=en` } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /No release chain is recorded/)
    assert.match(page.body, /This is expected, not an error/)
    assert.match(page.body, /&lt;DATA_DIR&gt;\/release-status\.json/)
    assert.doesNotMatch(page.body, new RegExp(config.dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the admin page must not print the real data directory')
    assert.doesNotMatch(page.body, /\/home\/xuke\//, 'the admin page must not print a host path')
  } finally {
    await built.close()
  }
})

test('the admin page is a module hub, not an Approvals & quota link bar', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const owner = makeUser(store, { login: 'hub-owner', superadmin: true, status: 'approved' })
    const admin = makeUser(store, { login: 'hub-admin', admin: true, status: 'approved' })
    const ownerSession = sessionFor(built, owner)
    const adminSession = sessionFor(built, admin)
    const ownerPage = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: `${ownerSession.cookie}; fledge_lang=en` } })
    assert.equal(ownerPage.statusCode, 200)
    assert.match(ownerPage.body, /<h1>Admin console<\/h1>/)
    assert.doesNotMatch(ownerPage.body, /Approvals &amp; quota|Approvals & quota/)
    for (const [href, label] of [
      ['/admin/metrics', 'Product metrics'],
      ['/admin/webhooks', 'Inbound webhook deliveries'],
      ['/admin/deployments', 'Deployments and drift'],
      ['/admin/search', 'Audit and jobs'],
      ['/admin/trials', 'Preview trials'],
    ] as const) {
      assert.match(ownerPage.body, new RegExp(`<a class="admin-module" href="${href}">[\\s\\S]*?${label}`), `${label} must be a module tile`)
    }
    assert.match(ownerPage.body, /class="admin-modules"/)
    // #544 slice 7 review: /admin/webhooks lists inbound GitHub deliveries, so
    // its tile must not describe the outbound notification outbox beside it.
    assert.doesNotMatch(ownerPage.body, /Outbound notification delivery/)
    const ownerZh = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: `${ownerSession.cookie}; fledge_lang=zh` } })
    assert.equal(ownerZh.statusCode, 200)
    assert.match(ownerZh.body, /入站 Webhook 投递/)
    assert.doesNotMatch(ownerZh.body, /出站通知投递状态/)

    const adminPage = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: `${adminSession.cookie}; fledge_lang=en` } })
    assert.equal(adminPage.statusCode, 200)
    for (const href of ['/admin/deployments', '/admin/search', '/admin/trials']) {
      assert.match(adminPage.body, new RegExp(`<a class="admin-module" href="${href}">`), `${href} must remain available to an admin`)
    }
    assert.doesNotMatch(adminPage.body, /class="admin-module" href="\/admin\/metrics"/)
    assert.doesNotMatch(adminPage.body, /class="admin-module" href="\/admin\/webhooks"/)
  } finally {
    await built.close()
  }
})

test('rejecting a user cancels active jobs and frees the global slot', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'reject-admin', admin: true, status: 'approved' })
    const target = makeUser(store, { login: 'reject-target', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_reject_target', userId: target.id, owner: 'o', name: 'rt', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createApiToken({ id: 'tok_reject', userId: target.id, kind: 'job', name: 'job:job_reject', tokenHash: 'reject-hash', prefix: 'flg_reje', expiresAt: null })
    store.createJob({ id: 'job_reject', repoId: repo.id, userId: target.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: 'reject-hash' })
    store.updateJob('job_reject', { status: 'running' })
    assert.equal(store.countActiveJobs(), 1)
    const { cookie, csrf } = sessionFor(built, admin)
    const rejected = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${target.id}/reject`,
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf }),
    })
    assert.equal(rejected.statusCode, 302)
    assert.equal(store.countActiveJobs(), 0)
    assert.equal(store.getJob('job_reject')?.status, 'failed')
    assert.equal(store.findApiToken('reject-hash'), undefined)
  } finally {
    await built.close()
  }
})

test('admin management is scoped and only the owner can promote admins or set unlimited', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const owner = makeUser(store, { login: 'owner', superadmin: true, status: 'approved' })
    const admin = makeUser(store, { login: 'admin-a', admin: true, status: 'approved' })
    const otherAdmin = makeUser(store, { login: 'admin-b', admin: true, status: 'approved' })
    const normal = makeUser(store, { login: 'normal-user', status: 'approved' })
    const adminSession = sessionFor(built, admin)
    const ownerSession = sessionFor(built, owner)

    const adminPage = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: adminSession.cookie } })
    assert.equal(adminPage.statusCode, 200)
    assert.match(adminPage.body, /@admin-a/)
    assert.match(adminPage.body, /@normal-user/)
    assert.doesNotMatch(adminPage.body, /@owner/)
    assert.doesNotMatch(adminPage.body, /@admin-b/)
    assert.doesNotMatch(adminPage.body, /name="unlimited"/)
    assert.doesNotMatch(adminPage.body, /name="role"/)
    assert.doesNotMatch(adminPage.body, /\/admin\/metrics/)
    assert.match(adminPage.body, /data-confirm=/)
    assert.match(adminPage.body, /admin-control-row/)
    assert.match(adminPage.body, /admin-quota/)

    const ownerPage = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: ownerSession.cookie } })
    assert.equal(ownerPage.statusCode, 200)
    for (const login of ['@owner', '@admin-a', '@admin-b', '@normal-user']) assert.match(ownerPage.body, new RegExp(login))
    assert.match(ownerPage.body, /name="unlimited"/)
    assert.match(ownerPage.body, /name="role"/)
    assert.match(ownerPage.body, /admin-role/)
    assert.match(ownerPage.body, /\/admin\/metrics/)

    const adminUnlimited = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${normal.id}/quota`,
      headers: { cookie: adminSession.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: adminSession.csrf, quota: '1', unlimited: '1' }),
    })
    assert.equal(adminUnlimited.statusCode, 302)
    assert.ok(flashOf(adminUnlimited)?.error)
    assert.equal(store.userById(normal.id)?.quota_unlimited, 0)

    const ownerUnlimited = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${normal.id}/quota`,
      headers: { cookie: ownerSession.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: ownerSession.csrf, quota: '1', unlimited: '1' }),
    })
    assert.equal(ownerUnlimited.statusCode, 302)
    assert.equal(store.userById(normal.id)?.quota_unlimited, 1)

    const adminRole = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${normal.id}/role`,
      headers: { cookie: adminSession.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: adminSession.csrf, role: 'admin' }),
    })
    assert.equal(adminRole.statusCode, 403)
    assert.equal(store.userById(normal.id)?.role, 'user')

    const ownerRole = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${normal.id}/role`,
      headers: { cookie: ownerSession.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: ownerSession.csrf, role: 'admin' }),
    })
    assert.equal(ownerRole.statusCode, 302)
    assert.equal(store.userById(normal.id)?.role, 'admin')
    assert.equal(store.userById(otherAdmin.id)?.role, 'admin')
  } finally {
    await built.close()
  }
})

test('the owner can preview the normal user UI and exit it', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const owner = makeUser(store, { login: 'preview-owner', superadmin: true, status: 'approved' })
    const repo = store.createRepo({ id: 'repo_preview', userId: owner.id, owner: 'o', name: 'preview', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const session = sessionFor(built, owner)
    const enabled = await built.app.inject({
      method: 'POST',
      url: '/admin/simulation',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, enable: '1', returnTo: '/console' }),
    })
    assert.equal(enabled.statusCode, 302)
    assert.match(String(enabled.headers['set-cookie']), /fledge_preview=user/)
    const previewCookie = `${session.cookie}; fledge_preview=user`
    const repoPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie: previewCookie } })
    assert.equal(repoPage.statusCode, 200)
    assert.match(repoPage.body, /正在预览用户视图/)
    assert.match(repoPage.body, /和 Chief 沟通/)
    assert.doesNotMatch(repoPage.body, new RegExp(`/repos/${repo.id}/team`))
    assert.match(repoPage.body, new RegExp(`/repos/${repo.id}/workspace`))
    const team = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}/team`, headers: { cookie: previewCookie } })
    assert.equal(team.statusCode, 403)
    const workspace = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}/workspace`, headers: { cookie: previewCookie } })
    assert.equal(workspace.statusCode, 200)
    const adminPage = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: previewCookie } })
    assert.equal(adminPage.statusCode, 302)
    assert.equal(adminPage.headers.location, '/console')

    const disabled = await built.app.inject({
      method: 'POST',
      url: '/admin/simulation',
      headers: { cookie: previewCookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, enable: '0', returnTo: '/admin' }),
    })
    assert.equal(disabled.statusCode, 302)
    assert.match(String(disabled.headers['set-cookie']), /fledge_preview=;/)
    const teamAgain = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}/team`, headers: { cookie: session.cookie } })
    assert.equal(teamAgain.statusCode, 200)
  } finally {
    await built.close()
  }
})

test('#2020 preview mode refuses every admin write route without side effects', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const mailer = new MemoryMailer()
  const built = await buildApp({ config, store, mailer, runner: new MockRunner(), startScheduler: false })
  try {
    const owner = makeUser(store, { login: 'preview-writes-owner', superadmin: true, status: 'approved' })
    const session = sessionFor(built, owner)
    const preview = { cookie: `${session.cookie}; fledge_preview=user`, 'content-type': 'application/x-www-form-urlencoded' }
    const post = (url: string, payload: Record<string, string> = {}) => built.app.inject({
      method: 'POST',
      url,
      headers: preview,
      payload: formBody({ csrf: session.csrf, ...payload }),
    })
    const pendingApprove = makeUser(store, { login: 'preview-pending-approve', status: 'pending' })
    const pendingReject = makeUser(store, { login: 'preview-pending-reject', status: 'pending' })
    const pendingResend = makeUser(store, { login: 'preview-pending-resend', status: 'pending' })
    const quotaTarget = makeUser(store, { login: 'preview-quota', status: 'approved', quota: 5 })
    const roleTarget = makeUser(store, { login: 'preview-role', status: 'approved' })
    const modelsTarget = makeUser(store, { login: 'preview-models', status: 'approved' })
    store.claimWebhookDelivery('delivery-preview', 'ping', null, { payloadJson: '{"zen":"hi"}', repositoryFullName: 'o/r', installationId: null })
    store.finishWebhookDelivery('delivery-preview', 'failed', 'temporary failure')
    const queued = store.enqueueNotification({
      transport: 'email',
      destination: 'owner@example.com',
      userId: null,
      payload: { subject: 'Digest', text: 'Body' },
      idempotencyKey: 'preview:resend:email',
    })
    store.run("UPDATE notification_outbox SET state = 'unknown' WHERE id = ?", queued.row.id)
    const auditsBefore = store.listAudit(100).length

    const panel = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: preview.cookie } })
    assert.equal(panel.statusCode, 302)
    assert.equal(panel.headers.location, '/console', 'the admin panel stays degraded to the normal UI in preview')

    const refused: Array<[string, string, Record<string, string>?]> = [
      ['approve', `/admin/users/${pendingApprove.id}/approve`],
      ['reject', `/admin/users/${pendingReject.id}/reject`],
      ['quota', `/admin/users/${quotaTarget.id}/quota`, { quota: '99', unlimited: '0' }],
      ['role', `/admin/users/${roleTarget.id}/role`, { role: 'admin' }],
      ['private-models', `/admin/users/${modelsTarget.id}/private-models`, { allow: '1' }],
      ['resend-approval', `/admin/users/${pendingResend.id}/resend-approval`],
      ['webhooks retry', '/admin/webhooks/delivery-preview/retry'],
      ['notifications resend', `/admin/notifications/${queued.row.id}/resend`],
      ['deployments promote', '/admin/deployments/promote'],
      ['deployments rollback', '/admin/deployments/rollback'],
    ]
    for (const [name, url, payload] of refused) {
      const res = await post(url, payload)
      assert.equal(res.statusCode, 403, `${name} in preview must be 403, got ${res.statusCode}`)
    }
    assert.equal(store.userById(pendingApprove.id)?.status, 'pending', 'approve changed the pending account')
    assert.equal(store.userById(pendingReject.id)?.status, 'pending', 'reject changed the pending account')
    assert.equal(store.userById(quotaTarget.id)?.quota_cny, 5, 'quota changed in preview')
    assert.equal(store.userById(roleTarget.id)?.role, 'user', 'role changed in preview')
    assert.equal(store.userById(modelsTarget.id)?.allow_private_models, 0, 'private-models changed in preview')
    assert.equal(store.getWebhookDelivery('delivery-preview')?.status, 'failed', 'webhook retried in preview')
    assert.equal(store.getNotificationOutbox(queued.row.id)?.state, 'unknown', 'notification requeued in preview')
    assert.equal(store.listDeployments(null, 10).length, 0, 'deployment recorded in preview')
    assert.equal(store.listDeploymentRollbacks(null, 10).length, 0, 'rollback recorded in preview')
    assert.equal(store.userById(pendingResend.id)?.approval_sent_at, null, 'approval mail sent in preview')
    assert.equal(mailer.messages.length, 0, 'preview must not send mail')
    assert.equal(store.listAudit(100).length, auditsBefore, 'preview must not write audit rows')

    const approved = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${pendingApprove.id}/approve`,
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf }),
    })
    assert.equal(approved.statusCode, 302)
    assert.equal(store.userById(pendingApprove.id)?.status, 'approved', 'a normal superadmin can still approve')
    assert.equal(mailer.messages.length, 1, 'the normal approval still mails the applicant')
  } finally {
    await built.close()
  }
})

test('the configured primary login is promoted to owner on startup', async () => {
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, adminLogin: 'primary' } })
  const store = new Store(':memory:')
  const primary = makeUser(store, { login: 'primary', admin: true, status: 'approved' })
  assert.equal(store.userById(primary.id)?.role, 'admin')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    assert.equal(store.userById(primary.id)?.role, 'superadmin')
  } finally {
    await built.close()
  }
})

test('admins can inspect a normal user read-only from a support view', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'support-admin', admin: true })
    const user = makeUser(store, { login: 'support-user', status: 'approved' })
    const otherAdmin = makeUser(store, { login: 'other-admin', admin: true })
    const repo = store.createRepo({ id: 'repo_support', userId: user.id, owner: 'o', name: 'support', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_support', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'support goal', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.audit(user.id, 'repo.settings', 'support detail')
    const { cookie } = sessionFor(built, admin)
    const support = await built.app.inject({ method: 'GET', url: `/admin/users/${user.id}`, headers: { cookie } })
    assert.equal(support.statusCode, 200)
    assert.match(support.body, /@support-user/)
    assert.match(support.body, /只读/)
    const job = await built.app.inject({ method: 'GET', url: '/admin/jobs/job_support', headers: { cookie } })
    assert.equal(job.statusCode, 200)
    assert.match(job.body, /job_support/)
    assert.doesNotMatch(job.body, /取消这个任务|重试这个任务|执行这个计划/)
    const hidden = await built.app.inject({ method: 'GET', url: `/admin/users/${otherAdmin.id}`, headers: { cookie } })
    assert.equal(hidden.statusCode, 404)
    const normal = makeUser(store, { login: 'normal-user', status: 'approved' })
    const normalSession = sessionFor(built, normal)
    const denied = await built.app.inject({ method: 'GET', url: `/admin/users/${user.id}`, headers: { cookie: normalSession.cookie } })
    assert.equal(denied.statusCode, 403)
  } finally {
    await built.close()
  }
})

test('the empty-state View users action and /admin/users land on the Users section', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'users-link-admin', admin: true })
    const normal = makeUser(store, { login: 'users-link-normal', status: 'approved' })
    const adminSession = sessionFor(built, admin)
    const page = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: adminSession.cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /href="\/admin#users">[^<]*(查看用户|View users)/, 'the empty state must link to the Users section')
    assert.doesNotMatch(page.body, /href="\/admin\/users"/, 'nothing may link to the bare /admin/users path')

    const redirect = await built.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: adminSession.cookie } })
    assert.equal(redirect.statusCode, 302)
    assert.equal(redirect.headers.location, '/admin#users')

    const normalSession = sessionFor(built, normal)
    const denied = await built.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: normalSession.cookie } })
    assert.equal(denied.statusCode, 403)
  } finally {
    await built.close()
  }
})

test('admins can search and export jobs and audit within their visibility scope', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'search-admin', admin: true })
    const user = makeUser(store, { login: 'search-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_search', userId: user.id, owner: 'o', name: 'search', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_search', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'search goal', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_search', { status: 'succeeded', finished_at: new Date().toISOString() })
    store.createJob({ id: 'job_search_triage', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'search goal triage', callbackHash: 'cb-triage', platformTokenHash: '', kind: 'triage', workType: 'triage' })
    store.updateJob('job_search_triage', { status: 'succeeded', finished_at: new Date().toISOString() })
    store.audit(user.id, 'repo.settings', 'search detail')
    const { cookie } = sessionFor(built, admin)
    const search = await built.app.inject({ method: 'GET', url: '/admin/search?q=search', headers: { cookie } })
    assert.equal(search.statusCode, 200)
    assert.match(search.body, /job_search/)
    // The route has always passed `kind` through, so the URL filtered; the form
    // did not offer the kinds that pass, so a triage row could not be picked.
    assert.match(search.body, /<option value="triage"/, 'the admin job form offers triage')
    const triageOnly = await built.app.inject({ method: 'GET', url: '/admin/search?q=search&kind=triage', headers: { cookie } })
    assert.match(triageOnly.body, /job_search_triage/, 'the admin filter applies triage')
    assert.doesNotMatch(triageOnly.body, /job_search"/, 'and leaves the iterate row out')
    const jobsCsv = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?q=search', headers: { cookie } })
    assert.equal(jobsCsv.statusCode, 200)
    assert.match(String(jobsCsv.headers['content-type']), /text\/csv/)
    assert.match(jobsCsv.body, /job_search/)
    const auditCsv = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?q=search', headers: { cookie } })
    assert.equal(auditCsv.statusCode, 200)
    assert.match(auditCsv.body, /repo.settings/)
  } finally {
    await built.close()
  }
})

test('the admin job filter offers every kind and status under its console label, not the internal code', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'filter-admin', admin: true })
    const repo = store.createRepo({ id: 'repo_filter', userId: admin.id, owner: 'o', name: 'filter', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    makeTerminalJob(store, { id: 'job_filter_verify', repoId: repo.id, userId: admin.id, trigger: 'manual', goal: 'verify goal', callbackHash: 'cb-v', platformTokenHash: '', kind: 'verify' })
    makeTerminalJob(store, { id: 'job_filter_iterate', repoId: repo.id, userId: admin.id, trigger: 'manual', goal: 'iterate goal', callbackHash: 'cb-i', platformTokenHash: '', kind: 'iterate' })
    const { cookie } = sessionFor(built, admin)
    const pageFor = async (locale: 'zh' | 'en'): Promise<string> => {
      const response = await built.app.inject({ method: 'GET', url: '/admin/search', headers: { cookie: `${cookie}; fledge_lang=${locale}` } })
      assert.equal(response.statusCode, 200)
      return response.body
    }
    // `scope` and `verify` are job kinds the table already badges, so the filter
    // that sits above it must offer them; the labels come from the same helper.
    const chinese = await pageFor('zh')
    assert.match(chinese, /<option value="verify"[^>]*>验证<\/option>/)
    assert.match(chinese, /<option value="scope"[^>]*>范围<\/option>/)
    assert.match(chinese, /<option value="quota_exhausted"[^>]*>额度用尽<\/option>/)
    const english = await pageFor('en')
    assert.match(english, /<option value="verify"[^>]*>Verify<\/option>/)
    assert.match(english, /<option value="quota_exhausted"[^>]*>Quota exhausted<\/option>/)
    // The value stays the code, so the option the form now offers is the filter
    // that isolates a `verify` job and leaves an `iterate` job out.
    const byKind = await built.app.inject({ method: 'GET', url: '/admin/search?kind=verify', headers: { cookie } })
    assert.equal(byKind.statusCode, 200)
    assert.match(byKind.body, /job_filter_verify/)
    assert.doesNotMatch(byKind.body, /job_filter_iterate/)
  } finally {
    await built.close()
  }
})

test('a CSV export refuses instead of silently stopping at 5000 rows', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'export-cap-admin', admin: true })
    const user = makeUser(store, { login: 'export-cap-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_export_cap', userId: user.id, owner: 'o', name: 'cap', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    const { cookie } = sessionFor(built, admin)

    // Exactly at the cap the file is still served whole: header plus 5000 rows.
    store.run('BEGIN')
    for (let i = 0; i < 5000; i += 1) store.audit(user.id, 'bulk.export', `row ${String(i)}`)
    store.run('COMMIT')
    const auditAtCap = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=bulk', headers: { cookie } })
    assert.equal(auditAtCap.statusCode, 200)
    assert.equal(auditAtCap.body.trimEnd().split('\n').length, 5001, 'one header plus every row at the cap')

    // One more matching row and the file would be short, so the route says so.
    store.audit(user.id, 'bulk.export', 'row 5000')
    const auditOverCap = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=bulk', headers: { cookie } })
    assert.equal(auditOverCap.statusCode, 400)
    assert.match(auditOverCap.body, /5001/, 'the refusal names the real matched count')
    assert.match(auditOverCap.body, /5000/, 'the refusal names the cap')
    assert.doesNotMatch(String(auditOverCap.headers['content-type']), /text\/csv/, 'no truncated CSV is sent')
    const refusedAudit = store.searchAudit(null, { action: 'admin.audit_export' }, 10, 0)
    assert.match(refusedAudit[0]?.detail ?? '', /5001/, 'the refusal is audited with the real count')

    // The job export has the same contract.
    // One queued job per repo is the schema's rule, so each bulk job is settled
    // before the next one is inserted.
    const settleJob = (id: string): void => {
      store.run("UPDATE jobs SET status = 'succeeded' WHERE id = ?", id)
    }
    store.transaction(() => {
      for (let i = 0; i < 5000; i += 1) {
        store.createJob({ id: `job_bulk_${String(i)}`, repoId: repo.id, userId: user.id, trigger: 'manual', goal: `bulk job ${String(i)}`, callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
        settleJob(`job_bulk_${String(i)}`)
      }
    })
    const jobsAtCap = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv', headers: { cookie } })
    assert.equal(jobsAtCap.statusCode, 200)
    assert.equal(jobsAtCap.body.trimEnd().split('\n').length, 5001)
    store.createJob({ id: 'job_bulk_5000', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'bulk job 5000', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    settleJob('job_bulk_5000')
    const jobsOverCap = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv', headers: { cookie } })
    assert.equal(jobsOverCap.statusCode, 400)
    assert.match(jobsOverCap.body, /5001/)
  } finally {
    await built.close()
  }
})

test('an export trail ties the file to its row: filters, row count, scope and body digest', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'trail-admin', admin: true })
    const user = makeUser(store, { login: 'trail-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_trail', userId: user.id, owner: 'o', name: 'trail', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    const failed = store.createJob({ id: 'job_trail_failed', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'trail goal', callbackHash: 'cb-trail', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(failed.id, { status: 'failed', finished_at: new Date().toISOString() })
    const { cookie } = sessionFor(built, admin)
    const before = store.searchAudit(null, { action: 'admin.jobs_export' }, 10, 0).length

    const first = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&kind=iterate', headers: { cookie } })
    assert.equal(first.statusCode, 200)
    const after = store.searchAudit(null, { action: 'admin.jobs_export' }, 10, 0)
    assert.equal(after.length, before + 1, 'exactly one trail row per export')

    const digest = createHash('sha256').update(first.body).digest('hex')
    const dataLines = first.body.split('\n').length - 1
    const visible = store.listUsers().filter((row) => row.id === admin.id || row.role === 'user').length
    const detail = after[0]?.detail ?? ''
    assert.match(detail, /filters=status=failed,kind=iterate/, 'the allow-listed filters are recorded verbatim')
    assert.match(detail, new RegExp(`(?:^|\\s)rows=${String(dataLines)}(?:\\s|$)`), 'rows counts the data lines the body carries')
    assert.match(detail, new RegExp(`(?:^|\\s)scope=users:${String(visible)}(?:\\s|$)`), 'scope records how far the read reached')
    assert.match(detail, new RegExp(`(?:^|\\s)sha256=${digest}(?:\\s|$)`), 'the digest is the sha256 of the exact body sent')

    // Two identical files share a digest; a different file does not.
    const again = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&kind=iterate', headers: { cookie } })
    const againDigest = createHash('sha256').update(again.body).digest('hex')
    assert.equal(again.body, first.body, 'the same filter still produces the same bytes')
    assert.equal(againDigest, digest, 'and therefore the same digest')
    const secondRow = store.searchAudit(null, { action: 'admin.jobs_export' }, 1, 0)[0]
    assert.match(secondRow?.detail ?? '', new RegExp(`(?:^|\\s)sha256=${againDigest}(?:\\s|$)`))

    const more = store.createJob({ id: 'job_trail_failed_2', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'another goal', callbackHash: 'cb-trail-2', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(more.id, { status: 'failed', finished_at: new Date().toISOString() })
    const changed = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&kind=iterate', headers: { cookie } })
    assert.notEqual(changed.body, first.body, 'a different result set is a different file')
    assert.notEqual(createHash('sha256').update(changed.body).digest('hex'), digest, 'so the digest differs too')
  } finally {
    await built.close()
  }
})

test('the export trail records free text lossily and never copies an exported row', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'lossy-admin', admin: true })
    const user = makeUser(store, { login: 'lossy-user', status: 'approved' })
    store.audit(user.id, 'bulk.export', 'alice@example.com secret-detail')
    const { cookie } = sessionFor(built, admin)
    const response = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?q=alice@example.com', headers: { cookie } })
    assert.equal(response.statusCode, 200)
    assert.match(response.body, /secret-detail/, 'the file still carries what was exported')
    const row = store.searchAudit(null, { action: 'admin.audit_export' }, 1, 0)[0]
    const detail = row?.detail ?? ''
    assert.match(detail, /(?:^|\s)q=17ch#[0-9a-f]{8}(?:\s|$)/, 'free text is recorded as its length and a digest prefix')
    assert.doesNotMatch(detail, /@/, 'the trail carries no address')
    assert.doesNotMatch(detail, /alice/i, 'and no fragment of the searched value')
    assert.doesNotMatch(detail, /secret-detail/, 'and no fragment of an exported row')
  } finally {
    await built.close()
  }
})

// #1669: every filter value reaches `exportTrailDetail` from a query string, so a
// hand-edited request can carry `rows=`, `scope=` or `sha256=` of its own. Only a
// value shaped like the control that emits it may be echoed; the rest is lossy.
test('an injected filter value cannot add rows, scope or sha256 tokens to the export trail', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'echo-admin', admin: true })
    const user = makeUser(store, { login: 'echo-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_echo', userId: user.id, owner: 'o', name: 'echo', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    const job = store.createJob({ id: 'job_echo_failed', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'echo goal', callbackHash: 'cb-echo', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(job.id, { status: 'failed', finished_at: new Date().toISOString() })
    const { cookie } = sessionFor(built, admin)
    // #1670: a value over its field's cap is refused before the export runs, so
    // the 88-character injection cannot reach `exportTrailDetail` at all.
    const injectedDigest = 'a'.repeat(64)
    const injection = `failed rows=1 scope=all sha256=${injectedDigest}`
    const refused = await built.app.inject({ method: 'GET', url: `/admin/export/jobs.csv?status=${encodeURIComponent(injection)}&kind=iterate`, headers: { cookie } })
    assert.equal(refused.statusCode, 400, 'an over-long status is refused')
    assert.doesNotMatch(String(refused.headers['content-type']), /text\/csv/, 'no CSV is sent for a refused filter')
    assert.equal(store.searchAudit(null, { action: 'admin.jobs_export' }, 10, 0).length, 0, 'a refused filter writes no export trail')

    // A value still under the cap reaches the trail builder, where the shape
    // rule drops it: a status that is not a code carries no tokens.
    const shapedInjection = 'failed rows=1 scope=all'
    const response = await built.app.inject({ method: 'GET', url: `/admin/export/jobs.csv?status=${encodeURIComponent(shapedInjection)}&kind=iterate`, headers: { cookie } })
    assert.equal(response.statusCode, 200, 'the export itself still runs')
    const digest = createHash('sha256').update(response.body).digest('hex')
    const dataLines = response.body.split('\n').length - 1
    const detail = store.searchAudit(null, { action: 'admin.jobs_export' }, 1, 0)[0]?.detail ?? ''
    assert.equal((detail.match(/sha256=/g) ?? []).length, 1, 'the trail carries exactly one sha256 token')
    assert.match(detail, new RegExp(`(?:^|\\s)sha256=${digest}(?:\\s|$)`), 'and it is the digest of the file actually sent')
    assert.doesNotMatch(detail, new RegExp(injectedDigest), 'the injected digest never reaches the trail')
    assert.equal((detail.match(/(?:^|\s)rows=/g) ?? []).length, 1, 'exactly one rows token')
    assert.equal((detail.match(/(?:^|\s)scope=/g) ?? []).length, 1, 'exactly one scope token')
    assert.match(detail, new RegExp(`(?:^|\\s)rows=${String(dataLines)}(?:\\s|$)`), 'and it is the real row count')
    assert.doesNotMatch(detail, /(?:^|\s)rows=1(?:\s|$)/, 'the injected row count is gone')
    assert.doesNotMatch(detail, /scope=all/, 'the injected scope is gone')
    assert.doesNotMatch(detail, /status=failed rows=1/, 'the injected value is not echoed verbatim')

    // The footer reads lastExportOf, so it must show the real row, not the first match.
    const page = await built.app.inject({ method: 'GET', url: '/admin/search', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    const footer = /<p class="fine" data-last-export>([^<]*)<\/p>/.exec(page.body)
    assert.ok(footer !== null, 'the search page shows the last export')
    assert.match(footer[1] ?? '', new RegExp(`(?:行数|rows) ${String(dataLines)}(?:\\s|·)`), 'the footer reads the real row count')
    assert.match(footer[1] ?? '', new RegExp(`sha256 ${digest.slice(0, 8)}`), 'and the digest of the file it names')
    assert.doesNotMatch(footer[1] ?? '', /(?:行数|rows) 1(?:\\s|·)/, 'never the injected row count')

    // A plain value still passes through verbatim.
    const plain = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&kind=iterate', headers: { cookie } })
    assert.equal(plain.statusCode, 200)
    const plainDetail = store.searchAudit(null, { action: 'admin.jobs_export' }, 1, 0)[0]?.detail ?? ''
    assert.match(plainDetail, /filters=status=failed,kind=iterate/, 'an allow-listed code is still echoed verbatim')

    // Acceptance 2: the other code shapes and the calendar days stay verbatim too.
    const priority = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&priority=P1', headers: { cookie } })
    assert.equal(priority.statusCode, 200)
    assert.match(store.searchAudit(null, { action: 'admin.jobs_export' }, 1, 0)[0]?.detail ?? '', /filters=status=failed,priority=P1/, 'an upper-case code is still a code')
    const ranged = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?from=2026-12-01&to=2026-12-06', headers: { cookie } })
    assert.equal(ranged.statusCode, 200)
    assert.match(store.searchAudit(null, { action: 'admin.audit_export' }, 1, 0)[0]?.detail ?? '', /filters=from=2026-12-01,to=2026-12-06/, 'calendar days are still echoed verbatim')
  } finally {
    await built.close()
  }
})

test('a from value that is not a calendar day cannot inject tokens either', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'echo-range-admin', admin: true })
    const { cookie } = sessionFor(built, admin)
    const before = store.searchAudit(null, { action: 'admin.audit_export' }, 10, 0).length
    const injection = `2026-12-01 rows=1 scope=all sha256=${'b'.repeat(64)}`
    const refused = await built.app.inject({ method: 'GET', url: `/admin/export/audit.csv?from=${encodeURIComponent(injection)}`, headers: { cookie } })
    assert.equal(refused.statusCode, 400, 'a from that is not a calendar day is refused, not echoed')
    const after = store.searchAudit(null, { action: 'admin.audit_export' }, 10, 0)
    assert.equal(after.length, before, 'a refused range writes no export trail')
    const refusal = store.searchAudit(null, { action: 'admin.search_refused' }, 1, 0)[0]?.detail ?? ''
    assert.match(refusal, /parameter=from/, 'the refusal names the parameter')
    assert.match(refusal, /value=\d+ch#[0-9a-f]{8}/, 'its value is recorded lossily')
    assert.doesNotMatch(refusal, /rows=1/, 'the refusal carries no injected token')
    assert.doesNotMatch(refusal, new RegExp('b'.repeat(64)), 'and no injected digest')
  } finally {
    await built.close()
  }
})

test('the export trail records the scope it read, not one inferred later', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'scope-admin', admin: true })
    const root = makeUser(store, { login: 'scope-root', superadmin: true })
    const user = makeUser(store, { login: 'scope-user', status: 'approved' })
    const other = makeUser(store, { login: 'scope-other', admin: true })
    store.audit(user.id, 'bulk.export', 'visible-row')
    store.audit(other.id, 'bulk.export', 'other-admin-only')
    const adminCookie = sessionFor(built, admin).cookie
    const rootCookie = sessionFor(built, root).cookie

    const scoped = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=bulk', headers: { cookie: adminCookie } })
    assert.equal(scoped.statusCode, 200)
    assert.match(scoped.body, /visible-row/)
    assert.doesNotMatch(scoped.body, /other-admin-only/, "a normal admin's file holds no other admin's rows")
    const scopedRow = store.searchAudit(null, { action: 'admin.audit_export' }, 1, 0)[0]
    const visible = store.listUsers().filter((row) => row.id === admin.id || row.role === 'user').length
    assert.match(scopedRow?.detail ?? '', new RegExp(`(?:^|\\s)scope=users:${String(visible)}(?:\\s|$)`), 'a normal admin records the list length it used')

    const all = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=bulk', headers: { cookie: rootCookie } })
    assert.equal(all.statusCode, 200)
    assert.match(all.body, /other-admin-only/, 'a super admin sees every row')
    const allRow = store.searchAudit(null, { action: 'admin.audit_export' }, 1, 0)[0]
    assert.match(allRow?.detail ?? '', /(?:^|\s)scope=all(?:\s|$)/, 'and records that the read covered the whole platform')
  } finally {
    await built.close()
  }
})

test('the search page shows the newest export for the viewer: when, rows, scope and hash prefix', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'last-admin', admin: true })
    const user = makeUser(store, { login: 'last-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_last', userId: user.id, owner: 'o', name: 'last', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: 'fix', autoIterate: false, intervalMinutes: 1440 })
    const job = store.createJob({ id: 'job_last_failed', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'last goal', callbackHash: 'cb-last', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(job.id, { status: 'failed', finished_at: new Date().toISOString() })
    const { cookie } = sessionFor(built, admin)
    const exported = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=failed&kind=iterate', headers: { cookie } })
    assert.equal(exported.statusCode, 200)
    const trail = store.searchAudit(null, { action: 'admin.jobs_export' }, 1, 0)[0]
    const detail = trail?.detail ?? ''
    const rows = /(?:^|\s)rows=(\d+)(?:\s|$)/.exec(detail)?.[1]
    const scope = /(?:^|\s)scope=(all|users:\d+)(?:\s|$)/.exec(detail)?.[1]
    const hash = /(?:^|\s)sha256=([0-9a-f]{8})/.exec(detail)?.[1]
    assert.ok(rows !== undefined && scope !== undefined && hash !== undefined, 'the trail row carries all three fields')

    const page = await built.app.inject({ method: 'GET', url: '/admin/search', headers: { cookie: `${cookie}; fledge_lang=en` } })
    assert.equal(page.statusCode, 200)
    const line = /<p class="fine" data-last-export>([\s\S]*?)<\/p>/.exec(page.body)?.[1] ?? ''
    assert.ok(line !== '', 'the page renders the last export')
    assert.ok(line.includes(`rows ${rows}`), `the page shows the row count (${String(rows)})`)
    assert.ok(line.includes(scope), `the page shows the scope (${String(scope)})`)
    assert.ok(line.includes(`sha256 ${hash}`), `the page shows the first 8 hex of the digest (${String(hash)})`)
  } finally {
    await built.close()
  }
})

test('the admin header summarizes sections and folds user controls behind manage', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'summary-admin', admin: true, status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    const page = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /class="admin-summary"/)
    for (const hash of ['#pending', '#users', '#jobs', '#audit', '#release', '#backups']) {
      assert.match(page.body, new RegExp(`href="${hash}"`), `the summary links to ${hash}`)
    }
    assert.match(page.body, /class="admin-adjust-details"/)
    assert.match(page.body, /<summary>管理/)
    assert.match(page.body, /name="quota"/, 'the folded controls keep the existing field names')
  } finally {
    await built.close()
  }
})

test('admin search uses one toolbar and renders audit details as structure, not a log line', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'search-ui-admin', admin: true })
    const user = makeUser(store, { login: 'search-ui-user', status: 'approved' })
    store.audit(user.id, 'repo.refreshed', 'permission=admin role=maintainer auto=role-recheck')
    store.audit(user.id, 'flybot.instance.auto_restarted', `repo_abc: Error: ${'bridge '.repeat(40)}`)
    const { cookie } = sessionFor(built, admin)

    const jobs = await built.app.inject({ method: 'GET', url: '/admin/search', headers: { cookie } })
    assert.equal(jobs.statusCode, 200)
    assert.match(jobs.body, /<form[^>]*class="search-filters"[^>]*role="search"/)
    assert.equal((jobs.body.match(/name="q"/g) ?? []).length, 1, 'one query field, not one per card')
    assert.match(jobs.body, /type="search"[^>]*name="q"/)
    assert.match(jobs.body, /class="search-tab[^"]*"[^>]*aria-current="page"/)
    assert.match(jobs.body, /P0 —/, 'the priority option carries its console label')

    const audit = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit', headers: { cookie } })
    assert.equal(audit.statusCode, 200)
    assert.match(audit.body, /type="date"[^>]*name="from"/)
    assert.match(audit.body, /type="date"[^>]*name="to"/)
    assert.match(audit.body, /<span class="kv"><b>permission<\/b>admin<\/span>/)
    assert.match(audit.body, /<span class="kv"><b>role<\/b>maintainer<\/span>/)
    assert.doesNotMatch(audit.body, /<small class="muted">repo\.refreshed<\/small>/, 'the action label is not repeated as a raw line')
    assert.match(audit.body, /自动重启实例/, 'the flybot event has a human label')
    assert.match(audit.body, /<details class="audit-more">/, 'a long error is collapsed')
    assert.match(audit.body, /\/admin\/export\/audit\.csv\?/)

    const filtered = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit&action=repo.refreshed&from=2026-11-01&to=2026-11-15', headers: { cookie } })
    assert.match(filtered.body, /\/admin\/export\/audit\.csv\?[^"]*action=repo\.refreshed/)
  } finally {
    await built.close()
  }
})

test('the scheduler card names the holder, escapes it, and reads the stored cap', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'scheduler-card-admin', admin: true, status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    const get = async (): Promise<string> => {
      const page = await built.app.inject({ method: 'GET', url: '/admin', headers: { cookie: `${cookie}; fledge_lang=en` } })
      assert.equal(page.statusCode, 200)
      const at = page.body.indexOf('id="scheduler"')
      assert.notEqual(at, -1, 'the admin page carries the scheduler card')
      return page.body.slice(at, page.body.indexOf('</section>', at))
    }

    // No process holds the row: the card says so and shows no invented deadline.
    const empty = await get()
    assert.match(empty, /no process holds the lease right now/)
    assert.match(empty, /—/, 'an absent lease renders a dash, not a blank')
    assert.match(empty, /from settings\.runner\.max_active_jobs/)

    // The holder and deadline come from the stored row, and the holder is
    // escaped: another process writes it, not this page.
    assert.equal(acquireLeaderLease(store, '<img src=x onerror=alert(1)>', 60_000), true)
    store.setSetting('runner.max_active_jobs', '4')
    const held = await get()
    assert.match(held, /&lt;img src=x onerror=alert\(1\)&gt;/, 'the holder is escaped')
    assert.doesNotMatch(held, /<img src=x onerror/, 'no raw markup from the stored holder')
    assert.doesNotMatch(held, /—/, 'a live lease renders its deadline instead of a dash')
    assert.match(held, /UTC/, 'the deadline is the stored instant, formatted')
    assert.match(held, /from settings\.runner\.max_active_jobs<\/small><\/div><div class="row"><strong>4<\/strong>/, 'the cap is read from the stored row')
  } finally {
    await built.close()
  }
})

// #1670: `/admin/search` and both CSV exports sliced each filter to a fixed
// length and then ran SQL on the prefix. A pasted error longer than the cap thus
// answered "0 rows" for a substring search, and a long `action` matched a wider
// prefix than the operator typed. The caps are now one parser and an over-long
// value is refused by name, before any count or row is read.
test('over-long admin search filters are refused by name instead of silently truncated', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'filter-length-admin', admin: true })
    const user = makeUser(store, { login: 'filter-length-user', status: 'approved' })
    const q200 = 'x'.repeat(200)
    store.audit(user.id, 'filter.long', q200)
    const { cookie } = sessionFor(built, admin)

    // The boundary still matches the full text: 200 is a value, not a truncation.
    const atLimit = await built.app.inject({ method: 'GET', url: `/admin/search?view=audit&q=${q200}`, headers: { cookie } })
    assert.equal(atLimit.statusCode, 200)
    assert.match(atLimit.body, /filter\.long/, '200 characters still search the full stored text')

    const overQ = await built.app.inject({ method: 'GET', url: `/admin/search?q=${q200}y`, headers: { cookie } })
    assert.equal(overQ.statusCode, 400, '201 characters is refused')
    assert.match(overQ.body, /q/, 'the refusal names the field')
    assert.match(overQ.body, /200/, 'and the cap')
    assert.doesNotMatch(String(overQ.headers['content-type']), /text\/csv/)

    // `action` is a prefix match, so the old slice widened the query and admitted
    // rows the operator did not ask for. 81 characters is a refusal.
    const overAction = await built.app.inject({ method: 'GET', url: `/admin/search?action=${'a'.repeat(81)}`, headers: { cookie } })
    assert.equal(overAction.statusCode, 400)
    assert.match(overAction.body, /action/)
    assert.match(overAction.body, /80/)

    // The audit CSV has the same contract: a 400 page, never a truncated CSV.
    const auditCsv = await built.app.inject({ method: 'GET', url: `/admin/export/audit.csv?action=${'a'.repeat(81)}`, headers: { cookie } })
    assert.equal(auditCsv.statusCode, 400)
    assert.doesNotMatch(String(auditCsv.headers['content-type']), /text\/csv/, 'no CSV is sent for a refused filter')
    assert.match(auditCsv.body, /action/)

    // Every field in the one parser has the same boundary.
    const caps: Array<[string, number]> = [['status', 30], ['kind', 30], ['priority', 10], ['from', 20], ['to', 20]]
    for (const [field, cap] of caps) {
      const response = await built.app.inject({ method: 'GET', url: `/admin/search?${field}=${'z'.repeat(cap + 1)}`, headers: { cookie } })
      assert.equal(response.statusCode, 400, `${field} over its cap is refused`)
      assert.match(response.body, new RegExp(field), `${field} is named`)
      assert.match(response.body, new RegExp(String(cap)), `${field} names its cap`)
    }
  } finally {
    await built.close()
  }
})

