import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner } from '../src/jobs/runner.js'
import { addDays } from '../src/lib/time.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

test('users, repos, jobs, tokens and usage persist in SQLite', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'octo', status: 'pending' })
    assert.equal(user.status, 'pending')
    assert.equal(user.quota_cny, 1)
    assert.equal(user.email_job_updates, 1)
    assert.equal(user.email_daily_digest, 1)
    assert.equal(user.notify_email, null)
    store.setNotifyEmail(user.id, 'me@example.com')
    store.setEmailDailyDigest(user.id, false)
    assert.equal(store.userById(user.id)?.notify_email, 'me@example.com')
    assert.equal(store.userById(user.id)?.email_daily_digest, 0)
    store.setEmailDailyDigest(user.id, true)
    store.setEmailJobUpdates(user.id, false)
    assert.equal(store.userById(user.id)?.email_job_updates, 0)
    store.setEmailJobUpdates(user.id, true)
    store.setUserStatus(user.id, 'approved', 'test')
    assert.equal(store.userById(user.id)?.status, 'approved')
    store.markApprovalSent(user.id)
    assert.notEqual(store.userById(user.id)?.approval_sent_at, null)

    const repo = store.createRepo({
      id: 'repo_1',
      userId: user.id,
      owner: 'octo',
      name: 'demo',
      defaultBranch: 'main',
      tokenEnc: 'v1:test',
      goal: 'fix bugs',
      autoIterate: true,
      intervalMinutes: 60,
    })
    assert.equal(store.listRepos(user.id).length, 1)
    assert.equal(store.getRepoByOwnerName(user.id, 'OCTO', 'DEMO')?.id, repo.id)

    const job = store.createJob({
      id: 'job_1',
      repoId: repo.id,
      userId: user.id,
      trigger: 'manual',
      goal: 'fix bugs',
      callbackHash: 'hash',
      platformTokenHash: 'tokenhash',
    })
    assert.equal(job.status, 'queued')
    assert.equal(store.activeJobForRepo(repo.id)?.id, job.id)
    store.updateJob(job.id, { status: 'running', started_at: new Date().toISOString() })
    assert.equal(store.countActiveJobs(), 1)
    store.updateJob(job.id, { status: 'succeeded', finished_at: new Date().toISOString() })
    assert.equal(store.countActiveJobs(), 0)

    store.createApiToken({
      id: 'tok_1',
      userId: user.id,
      kind: 'pat',
      name: 'cli',
      tokenHash: 'abc',
      prefix: 'flg_abcd',
      expiresAt: null,
    })
    assert.equal(store.findApiToken('abc')?.name, 'cli')
    assert.equal(store.listApiTokens(user.id).length, 1)

    store.recordUsage(user.id, job.id, 0.02)
    assert.equal(store.userById(user.id)?.quota_used_usd, 0.02)
    assert.equal(store.usageTotal(user.id), 0.02)

    store.createApprovalToken('approvehash', user.id, 'approve', addDays(1))
    assert.equal(store.findApprovalToken('approvehash')?.action, 'approve')
    store.useApprovalToken('approvehash')
    assert.equal(store.findApprovalToken('approvehash'), undefined)

    store.notify(user.id, 'test', 'hello')
    assert.equal(store.listNotifications(user.id).length, 1)
    store.markNotificationsRead(user.id)
    assert.equal(store.listNotifications(user.id)[0]?.read_at !== null, true)
  } finally {
    store.close()
  }
})

test('events and product metrics are recorded', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'metrics-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_metrics', userId: user.id, owner: 'o', name: 'm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const job = store.createJob({ id: 'job_metrics', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
    store.updateJob(job.id, { status: 'succeeded', pr_url: 'https://github.com/o/m/pull/1', finished_at: new Date().toISOString() })
    store.event('job_enqueued', { userId: user.id, repoId: repo.id, jobId: job.id })
    store.event('pr_open', { userId: user.id, repoId: repo.id, jobId: job.id })
    assert.equal(store.countEvents('job_enqueued'), 1)
    const metrics = store.productMetrics(new Date(0).toISOString())
    assert.equal(metrics.users, 1)
    assert.equal(metrics.approved, 1)
    assert.equal(metrics.repos, 1)
    assert.equal(metrics.jobs, 1)
    assert.equal(metrics.succeeded, 1)
    assert.equal(metrics.usersWithPr, 1)
    assert.equal(metrics.events.find((event) => event.name === 'pr_open')?.n, 1)
    store.updateJob(job.id, { team_stats_json: JSON.stringify([{ role: 'lead', calls: 12 }, { role: 'test', calls: 3 }]) })
    const team = store.teamMetrics(new Date(0).toISOString())
    assert.equal(team.jobs, 1)
    assert.equal(team.avgRoles, 2)
    assert.equal(team.leadOnly, 0)
    assert.equal(team.roles.find((entry) => entry.role === 'lead')?.calls, 12)
  } finally {
    store.close()
  }
})

test('a running job without started_at is still eligible for timeout cleanup', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'stale-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_stale', userId: user.id, owner: 'o', name: 'stale', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_stale', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
    store.updateJob('job_stale', { status: 'running' })
    assert.equal(store.getJob('job_stale')?.started_at, null)
    const stale = store.staleRunningJobs(new Date(Date.now() + 60_000).toISOString())
    assert.equal(stale.some((job) => job.id === 'job_stale'), true)
    store.createRepo({ id: 'repo_stale_2', userId: user.id, owner: 'o', name: 'stale2', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_stale_queued', repoId: 'repo_stale_2', userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb2', platformTokenHash: '' })
    const staleQueued = store.staleQueuedJobs(new Date(Date.now() + 60_000).toISOString())
    assert.equal(staleQueued.some((job) => job.id === 'job_stale_queued'), true)
  } finally {
    store.close()
  }
})


test('the role backfill runs once and future schema versions are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-migrate-'))
  const path = join(dir, 'fledge.db')
  try {
    const store = new Store(path)
    const user = makeUser(store, { login: 'migrate-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_migrate', userId: user.id, owner: 'o', name: 'migrate', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: null, goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.run('PRAGMA user_version = 14;')
    store.close()

    const reopened = new Store(path)
    assert.equal(reopened.getRepo(repo.id)?.repo_role, 'maintainer')
    assert.notEqual(reopened.getRepo(repo.id)?.role_checked_at, null)
    // The job-attempts table moved the build's schema to 46, the release run
    // analysis to 47, policy documents to 49, the appearance preference to 50
    // and review routing to 51, so the first refused version is 52.
    reopened.run('PRAGMA user_version = 52;')
    reopened.close()

    assert.throws(() => new Store(path), /newer than this build/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a database written before queue tickets backfills them in arrival order (#545)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-ticket-'))
  const path = join(dir, 'fledge.db')
  try {
    const store = new Store(path)
    const user = makeUser(store, { login: 'ticket-user', status: 'approved' })
    const later = store.createRepo({ id: 'repo_ticket_late', userId: user.id, owner: 'o', name: 'late', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const earlier = store.createRepo({ id: 'repo_ticket_early', userId: user.id, owner: 'o', name: 'early', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_ticket_late', repoId: later.id, userId: user.id, trigger: 'schedule', goal: 'late', callbackHash: 'cb_late', platformTokenHash: '', createdAt: '2026-01-01T00:00:09.000Z' })
    store.createJob({ id: 'job_ticket_early', repoId: earlier.id, userId: user.id, trigger: 'schedule', goal: 'early', callbackHash: 'cb_early', platformTokenHash: '', createdAt: '2026-01-01T00:00:01.000Z' })
    // The shape of an older file: the column is absent, so every row ranks by
    // the clock it was written with.
    store.run('ALTER TABLE jobs DROP COLUMN queue_seq')
    store.close()

    const reopened = new Store(path)
    try {
      assert.equal(reopened.getJob('job_ticket_early')?.queue_seq, 1, 'the older row takes the first ticket, not the rowid order')
      assert.equal(reopened.getJob('job_ticket_late')?.queue_seq, 2)
      // A new arrival goes behind both, so the upgraded queue keeps working.
      const third = reopened.createRepo({ id: 'repo_ticket_new', userId: user.id, owner: 'o', name: 'new', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
      reopened.createJob({ id: 'job_ticket_new', repoId: third.id, userId: user.id, trigger: 'schedule', goal: 'new', callbackHash: 'cb_new', platformTokenHash: '' })
      assert.equal(reopened.getJob('job_ticket_new')?.queue_seq, 3)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a database with two active jobs for one repository opens and keeps the running or oldest job', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-dupe-'))
  const path = join(dir, 'fledge.db')
  try {
    const store = new Store(path)
    const user = makeUser(store, { login: 'dupe-user', status: 'approved' })
    const queuedRepo = store.createRepo({ id: 'repo_dupe', userId: user.id, owner: 'o', name: 'dupe', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const runningRepo = store.createRepo({ id: 'repo_dupe_running', userId: user.id, owner: 'o', name: 'dupe-running', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    // A file written before the invariant may already hold two active rows for
    // one repository; seed exactly that so reopening has to resolve it.
    store.run('DROP INDEX IF EXISTS jobs_one_active_per_repo')
    store.createJob({ id: 'job_dupe_old', repoId: queuedRepo.id, userId: user.id, trigger: 'manual', goal: 'old', callbackHash: 'cb_old', platformTokenHash: '' })
    store.createJob({ id: 'job_dupe_new', repoId: queuedRepo.id, userId: user.id, trigger: 'manual', goal: 'new', callbackHash: 'cb_new', platformTokenHash: '' })
    store.createJob({ id: 'job_dupe_running', repoId: runningRepo.id, userId: user.id, trigger: 'manual', goal: 'running', callbackHash: 'cb_running', platformTokenHash: '' })
    store.createJob({ id: 'job_dupe_queued', repoId: runningRepo.id, userId: user.id, trigger: 'manual', goal: 'queued', callbackHash: 'cb_queued', platformTokenHash: '' })
    store.run("UPDATE jobs SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'job_dupe_old'")
    store.run("UPDATE jobs SET created_at = '2026-01-01T00:00:01.000Z' WHERE id = 'job_dupe_new'")
    store.run("UPDATE jobs SET status = 'running', created_at = '2026-01-01T00:00:02.000Z' WHERE id = 'job_dupe_running'")
    store.run("UPDATE jobs SET created_at = '2026-01-01T00:00:03.000Z' WHERE id = 'job_dupe_queued'")
    store.close()

    const reopened = new Store(path)
    try {
      // No running job: the oldest queued row survives and the later one is failed.
      assert.equal(reopened.getJob('job_dupe_old')?.status, 'queued')
      assert.equal(reopened.getJob('job_dupe_new')?.status, 'failed')
      assert.equal(reopened.getJob('job_dupe_new')?.error, 'JOB_DUPLICATE_ACTIVE_SUPERSEDED')
      assert.notEqual(reopened.getJob('job_dupe_new')?.finished_at, null)
      // A running job is never failed for the index, even when an older row is queued.
      assert.equal(reopened.getJob('job_dupe_running')?.status, 'running')
      assert.equal(reopened.getJob('job_dupe_queued')?.status, 'failed')
      const demoted = reopened.listAudit(10).filter((row) => row.action === 'job.duplicate_active_superseded').map((row) => row.detail).sort()
      assert.deepEqual(demoted, ['job_dupe_new: repo_dupe', 'job_dupe_queued: repo_dupe_running'])
      // The invariant is back: a second active row for one repository is refused.
      assert.throws(() => reopened.createJob({ id: 'job_dupe_extra', repoId: runningRepo.id, userId: user.id, trigger: 'manual', goal: 'extra', callbackHash: 'cb_extra', platformTokenHash: '' }), /UNIQUE constraint failed/)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneOldData removes old jobs, notifications and settings keys', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'prune-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_prune', userId: user.id, owner: 'o', name: 'prune', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_old', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb1', platformTokenHash: '' })
    store.updateJob('job_old', { status: 'succeeded', finished_at: '2000-01-01T00:00:00.000Z' })
    store.createJob({ id: 'job_new', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb2', platformTokenHash: '' })
    store.updateJob('job_new', { status: 'succeeded', finished_at: new Date().toISOString() })
    store.notify(user.id, 'test', 'old')
    store.run("UPDATE notifications SET created_at = '2000-01-01T00:00:00.000Z'")
    store.setSetting('followup:old', '2000-01-01T00:00:00.000Z')
    store.setSetting('followup:recent', new Date().toISOString())
    store.pruneOldData()
    assert.equal(store.getJob('job_old'), undefined)
    assert.ok(store.getJob('job_new'))
    assert.equal(store.listNotifications(user.id).length, 0)
    assert.equal(store.getSetting('followup:old'), undefined)
    assert.notEqual(store.getSetting('followup:recent'), undefined)
  } finally {
    store.close()
  }
})

// #419: one `plan_expired:` and one `plan_reminded:` row is written per
// unapproved plan by `expirePlans`, and they are only read to make a second tick
// a no-op. `pruneOldData` never selected either prefix, so they were the one
// per-job record that outlived both the job row and every retention window.
test('retention reclaims the per-job plan markers and keeps a live job\'s', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'plan-retention-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_plan_prune', userId: user.id, owner: 'o', name: 'p', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const jobs: Array<[string, string]> = [
      ['job_plan_old', '2000-01-01T00:00:00.000Z'],
      ['job_plan_live', new Date().toISOString()],
    ]
    for (const [id, finishedAt] of jobs) {
      store.createJob({ id, repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: `cb_${id}`, platformTokenHash: '' })
      store.updateJob(id, { status: 'succeeded', finished_at: finishedAt })
    }
    store.setSetting('plan_expired:job_plan_old', '2000-01-01T00:00:00.000Z')
    store.setSetting('plan_reminded:job_plan_old', '2000-01-01T00:00:00.000Z')
    store.setSetting('plan_expired:job_plan_live', new Date().toISOString())
    store.setSetting('plan_reminded:job_plan_live', new Date().toISOString())

    store.pruneOldData()

    assert.equal(store.getSetting('plan_expired:job_plan_old'), undefined, 'an expired plan marker is reclaimed past its own cutoff')
    assert.equal(store.getSetting('plan_reminded:job_plan_old'), undefined, 'a reminder marker is reclaimed the same way')
    assert.notEqual(store.getSetting('plan_expired:job_plan_live'), undefined, 'a live job keeps its idempotency marker')
    assert.notEqual(store.getSetting('plan_reminded:job_plan_live'), undefined)
  } finally {
    store.close()
  }
})

test('work items persist, update and are found by issue or PR', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'work-item-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_work_items', userId: user.id, owner: 'o', name: 'wi', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const item = store.createWorkItem({ id: 'work_1', repoId: repo.id, userId: user.id, title: 'Fix parser', detail: 'Details', issueUrl: 'https://github.com/o/wi/issues/1', priority: 20 })
    assert.equal(item.state, 'proposed')
    assert.equal(store.findWorkItemByIssueUrl(repo.id, 'https://github.com/o/wi/issues/1')?.id, 'work_1')
    store.updateWorkItem(item.id, { state: 'pr_ready', pr_url: 'https://github.com/o/wi/pull/2', pr_state: 'open' })
    assert.equal(store.findWorkItemByPrUrl(repo.id, 'https://github.com/o/wi/pull/2')?.state, 'pr_ready')
    assert.equal(store.listWorkItems(repo.id).length, 1)
    assert.equal(store.workItemMetrics('2000-01-01T00:00:00.000Z').open, 1)
    store.updateWorkItem(item.id, { state: 'merged', merged_at: new Date().toISOString() })
    assert.equal(store.workItemMetrics('2000-01-01T00:00:00.000Z').merged, 1)
  } finally {
    store.close()
  }
})

test('work items are ordered by priority, then oldest first', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'fifo-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_fifo', userId: user.id, owner: 'o', name: 'fifo', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createWorkItem({ id: 'work_old_low', repoId: repo.id, userId: user.id, title: 'old low', priority: 0 })
    store.createWorkItem({ id: 'work_old_high', repoId: repo.id, userId: user.id, title: 'old high', priority: 30 })
    store.createWorkItem({ id: 'work_new_high', repoId: repo.id, userId: user.id, title: 'new high', priority: 30 })
    store.run("UPDATE work_items SET created_at = '2026-01-01T00:00:00.000Z', updated_at = '2026-01-01T00:00:00.000Z' WHERE id = 'work_old_low'")
    store.run("UPDATE work_items SET created_at = '2026-01-02T00:00:00.000Z', updated_at = '2026-01-02T00:00:00.000Z' WHERE id = 'work_old_high'")
    store.run("UPDATE work_items SET created_at = '2026-01-03T00:00:00.000Z', updated_at = '2026-01-03T00:00:00.000Z' WHERE id = 'work_new_high'")

    assert.deepEqual(store.listWorkItems(repo.id).map((item) => item.id), ['work_old_high', 'work_new_high', 'work_old_low'])
    // A recent edit must not move an old item behind a newer one at the same
    // priority; the scheduler reads this list and must keep the FIFO order.
    store.updateWorkItem('work_old_high', { title: 'old high, edited now' })
    assert.deepEqual(store.listOpenWorkItems(repo.id).map((item) => item.id), ['work_old_high', 'work_new_high', 'work_old_low'])
  } finally {
    store.close()
  }
})

test('usage and job tokens carry the repository for cost attribution', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'attribution-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_attribution', userId: user.id, owner: 'o', name: 'a', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.recordUsage(user.id, null, 0.2, null, repo.id)
    const usage = store.get<{ repo_id: string | null }>('SELECT repo_id FROM quota_ledger ORDER BY id DESC LIMIT 1')
    assert.equal(usage?.repo_id, repo.id)
    const token = store.createApiToken({ id: 'tok_attr', userId: user.id, kind: 'job', name: 'job:attr', tokenHash: 'hash_attr', prefix: 'flg', repoId: repo.id, expiresAt: null })
    assert.equal(token.repo_id, repo.id)
  } finally {
    store.close()
  }
})

test('answering a team question marks only question notifications read', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'inbox-user', status: 'approved' })
    store.notify(user.id, 'job', 'o/r 团队提问：continue?')
    store.notify(user.id, 'job', 'unrelated job failure')
    store.markQuestionNotificationsRead(user.id)
    const rows = store.listNotifications(user.id)
    assert.notEqual(rows.find((row) => row.message.includes('团队提问'))?.read_at, null)
    assert.equal(rows.find((row) => row.message.includes('unrelated'))?.read_at, null)
  } finally {
    store.close()
  }
})

test('user model connections and repository selections persist', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'model-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_models', userId: user.id, owner: 'o', name: 'm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const first = store.createUserModel({ id: 'mdl_a', userId: user.id, label: 'A', baseUrl: 'https://a.example/v1', keyEnc: 'enc', model: 'model-a', allowPrivate: false })
    const second = store.createUserModel({ id: 'mdl_b', userId: user.id, label: 'B', baseUrl: 'http://192.168.1.2:11434/v1', keyEnc: 'enc', model: 'model-b', allowPrivate: true })
    assert.equal(store.listUserModels(user.id).length, 2)
    assert.equal(store.userModelById(first.id, user.id)?.label, 'A')
    store.setRepoModels(repo.id, [first.id, second.id], second.id)
    const selected = store.listRepoModels(repo.id)
    assert.deepEqual(selected.map((model) => model.id), [first.id, second.id])
    assert.equal(selected.find((model) => model.is_default === 1)?.id, second.id)
    assert.equal(store.getRepo(repo.id)?.models_dirty, 1)
    assert.equal(store.repoModelForRun(repo.id, second.id)?.model, 'model-b')
    store.markRepoModelsApplied(repo.id)
    assert.equal(store.getRepo(repo.id)?.models_dirty, 0)
    store.deleteUserModel(first.id, user.id)
    assert.equal(store.listRepoModels(repo.id).length, 1)
  } finally {
    store.close()
  }
})

test('stalled jobs and repository failure counters are persisted', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'stall-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_stall', userId: user.id, owner: 'o', name: 's', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: true, intervalMinutes: 1440 })
    store.createJob({ id: 'job_stall', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_stall', { status: 'running', started_at: '2000-01-01T00:00:00.000Z' })
    assert.equal(store.stalledRunningJobs(new Date().toISOString()).length, 1)
    store.touchJobCallback('job_stall')
    assert.notEqual(store.getJob('job_stall')?.last_callback_at, null)
    assert.equal(store.incrementRepoFailures(repo.id), 1)
    assert.equal(store.incrementRepoFailures(repo.id), 2)
    store.resetRepoFailures(repo.id)
    assert.equal(store.getRepo(repo.id)?.consecutive_failures, 0)
    store.markRepoCredential(repo.id, 'invalid')
    assert.equal(store.getRepo(repo.id)?.credential_state, 'invalid')
  } finally {
    store.close()
  }
})

test('pull request jobs disappear from the delivery list after merge', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'delivery-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_delivery', userId: user.id, owner: 'o', name: 'd', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_delivery', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_delivery', { pr_url: 'https://github.com/o/d/pull/1' })
    assert.equal(store.listPrJobsForRepo(repo.id).length, 1)
    store.updateJobsPrState('https://github.com/o/d/pull/1', 'merged', user.id)
    assert.equal(store.listPrJobsForRepo(repo.id).length, 0)
  } finally {
    store.close()
  }
})

// #1691: `repoLink` used to store a callback's link as typed, so rows exist whose
// `pr_url` carries a trailing slash, a query string or a fragment. The merge
// readers compared the canonical form by exact string and silently matched
// nothing, leaving the row `open` after GitHub said merged.
test('a merge updates a job whose pr_url was stored with a trailing slash', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-slash', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_slash', userId: user.id, owner: 'o', name: 's', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_legacy_slash', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_legacy_slash', { pr_url: 'https://github.com/o/s/pull/5/' })
    assert.equal(store.updateJobsPrState('https://github.com/o/s/pull/5', 'merged', user.id), 1, 'the legacy row is found')
    assert.equal(store.getJob('job_legacy_slash')!.pr_state, 'merged')
  } finally {
    store.close()
  }
})

test('a query-string pr_url still reaches the merge readers', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-query', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_query', userId: user.id, owner: 'o', name: 'q', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_legacy_query', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_legacy_query', { pr_url: 'https://github.com/o/q/pull/5?diff=split' })
    assert.equal(store.latestJobByPrUrl(user.id, 'https://github.com/o/q/pull/5')?.id, 'job_legacy_query')
    assert.equal(store.newestIterateJobByPrUrl(user.id, 'https://github.com/o/q/pull/5')?.id, 'job_legacy_query')
    assert.equal(store.latestJobByPrUrl(user.id, 'https://github.com/o/q/pull/50'), undefined, 'a longer number is not the same pull request')
  } finally {
    store.close()
  }
})

// #1707: `parsePrUrl` accepts an optional trailing slash and the URL's fragment
// is free-form, so `<canonical>/#discussion_r1` was a legal callback link. The
// #1691 probe carried `<c>#%` and `<c>/?%` but not `<c>/#%`, so a merge for that
// row still matched nothing. The five comparisons are now six.
test('a fragment after the trailing slash is the same pull request', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-fragment', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_fragment', userId: user.id, owner: 'o', name: 'f', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_legacy_discussion', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_legacy_discussion', { pr_url: 'https://github.com/o/f/pull/5/#discussion_r1' })
    assert.equal(store.latestJobByPrUrl(user.id, 'https://github.com/o/f/pull/5')?.id, 'job_legacy_discussion')
    assert.equal(store.updateJobsPrState('https://github.com/o/f/pull/5', 'merged', user.id), 1, 'the row is found')
    assert.equal(store.getJob('job_legacy_discussion')!.pr_state, 'merged')
    assert.equal(store.listAudit(20).filter((row) => row.action === 'job.pr_state_unmatched').length, 0, 'a hit is not audited')
  } finally {
    store.close()
  }
})

test('a bare fragment after the trailing slash is the same pull request', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-empty-fragment', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_empty_fragment', userId: user.id, owner: 'o', name: 'e', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_legacy_empty_fragment', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_legacy_empty_fragment', { pr_url: 'https://github.com/o/e/pull/5/#' })
    assert.equal(store.updateJobsPrState('https://github.com/o/e/pull/5', 'merged', user.id), 1)
    assert.equal(store.getJob('job_legacy_empty_fragment')!.pr_state, 'merged')
  } finally {
    store.close()
  }
})

test('a longer number is not reached by the fragment probe', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-fragment-num', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_fragment_num', userId: user.id, owner: 'o', name: 'n', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_legacy_fifty', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_legacy_fifty', { pr_url: 'https://github.com/o/n/pull/50' })
    assert.equal(store.latestJobByPrUrl(user.id, 'https://github.com/o/n/pull/5'), undefined)
    assert.equal(store.updateJobsPrState('https://github.com/o/n/pull/5', 'merged', user.id), 0)
    assert.equal(store.getJob('job_legacy_fifty')!.pr_state, null, 'the row keeps the state it was created with')
  } finally {
    store.close()
  }
})

// #1707: `updateJobsPrState` runs for every `pull_request` webhook, so an
// unrelated human PR's `opened`/`synchronize` wrote one `job.pr_state_unmatched`
// line each — an unbounded trickle into the shared chain for an event that could
// not have had a local row. Only the transition states may audit a miss.
test('an unmatched opened event leaves the audit chain alone', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'unmatched-open', status: 'approved' })
    const unmatched = () => store.listAudit(50).filter((row) => row.action === 'job.pr_state_unmatched')
    assert.equal(store.updateJobsPrState('https://github.com/o/x/pull/100', 'open', user.id), 0)
    assert.equal(store.updateJobsPrState('https://github.com/o/x/pull/100', 'open', user.id), 0, 'a redelivery is still silent')
    assert.equal(unmatched().length, 0, 'no row for an event that could not have a local job')
    assert.equal(store.updateJobsPrState('https://github.com/o/x/pull/100', 'merged', user.id), 0)
    const rows = unmatched()
    assert.equal(rows.length, 1, 'a real miss on a transition is still recorded')
    assert.match(rows[0]!.detail ?? '', /pull\/100 → merged/)
  } finally {
    store.close()
  }
})

// #1707: the audit chain records the fact, not the delivery. GitHub delivers a
// webhook at least once and the console retry re-runs a failed delivery, so the
// same unmatched transition can be processed twice; the second pass must not
// append a second line for it.
test('a redelivered unmatched transition adds no second audit line', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'unmatched-redelivery', status: 'approved' })
    const prUrl = 'https://github.com/o/x/pull/101'
    const unmatched = () => store.listAudit(50).filter((row) => row.action === 'job.pr_state_unmatched')
    assert.equal(store.updateJobsPrState(prUrl, 'merged', user.id), 0)
    assert.equal(unmatched().length, 1, 'the first miss is recorded')
    assert.equal(store.updateJobsPrState(prUrl, 'merged', user.id), 0)
    assert.equal(unmatched().length, 1, 'the redelivery is the same fact')
    assert.equal(store.updateJobsPrState(prUrl, 'closed', user.id), 0)
    assert.equal(unmatched().length, 2, 'a different transition is a different fact')
  } finally {
    store.close()
  }
})

// #1707: the sixth comparison reads `<canonical>/#…`, so it must not widen the
// probe to a different number. And a fragment link that matches no row is still
// only a miss: an `open`/`synchronize` delivery for it writes no line at all.
test('a fragment that matches no pull request writes no line for a non-transition', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'fragment-miss', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_fragment_miss', userId: user.id, owner: 'o', name: 'm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_fragment_fifty', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    store.updateJob('job_fragment_fifty', { pr_url: 'https://github.com/o/m/pull/50/#discussion_r1' })
    assert.equal(store.updateJobsPrState('https://github.com/o/m/pull/5/#discussion_r1', 'open', user.id), 0)
    assert.equal(store.getJob('job_fragment_fifty')!.pr_state, null, 'the longer number keeps its state')
    const unmatched = () => store.listAudit(50).filter((row) => row.action === 'job.pr_state_unmatched')
    assert.equal(unmatched().length, 0, 'a miss with no transition is not recorded')
    assert.equal(store.updateJobsPrState('https://github.com/o/m/pull/5/#discussion_r1', 'merged', user.id), 0)
    assert.equal(store.updateJobsPrState('https://github.com/o/m/pull/5/#discussion_r1', 'merged', user.id), 0)
    const rows = unmatched()
    assert.equal(rows.length, 1, 'the transition records its miss once')
    assert.match(rows[0]!.detail ?? '', /pull\/5\/#discussion_r1 → merged/)
  } finally {
    store.close()
  }
})

test('existing instance and job tokens are backfilled with their repository', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'backfill-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_backfill', userId: user.id, owner: 'o', name: 'b', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_backfill', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate' })
    const instance = store.createApiToken({ id: 'tok_instance', userId: user.id, kind: 'instance', name: `flybot:${repo.id}`, tokenHash: 'h1', prefix: 'flg', expiresAt: null })
    const jobToken = store.createApiToken({ id: 'tok_job', userId: user.id, kind: 'job', name: 'job:job_backfill', tokenHash: 'h2', prefix: 'flg', expiresAt: null })
    assert.equal(instance.repo_id, null)
    assert.equal(jobToken.repo_id, null)
    store.backfillTokenRepoIds()
    assert.equal(store.findApiToken('h1')?.repo_id, repo.id)
    assert.equal(store.findApiToken('h2')?.repo_id, repo.id)
  } finally {
    store.close()
  }
})

test('model providers and provider models can be selected per repository', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'provider-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_provider', userId: user.id, owner: 'o', name: 'p', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const provider = store.createModelProvider({ id: 'prv_a', userId: user.id, label: 'Provider A', baseUrl: 'https://a.example/v1', keyEnc: 'enc', allowPrivate: false })
    const first = store.createProviderModel({ id: 'pvm_a1', providerId: provider.id, model: 'model-a', label: 'A' })
    const second = store.createProviderModel({ id: 'pvm_a2', providerId: provider.id, model: 'model-b', label: 'B' })
    assert.equal(store.listModelProviders(user.id).length, 1)
    assert.equal(store.listProviderModels(provider.id).length, 2)
    store.setRepoModelSelection(repo.id, [first.id, second.id], second.id)
    const selected = store.listRepoModelSelection(repo.id)
    assert.deepEqual(selected.map((model) => model.id), [first.id, second.id])
    assert.equal(selected.find((model) => model.is_default === 1)?.id, second.id)
    assert.equal(store.providerModelForRun(repo.id, second.id)?.model, 'model-b')
    assert.equal(store.deleteProviderModel(provider.id, first.id, user.id), true)
    assert.equal(store.listRepoModelSelection(repo.id).length, 1)
  } finally {
    store.close()
  }
})

test('legacy user models and own model migrate to providers', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'legacy-model-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_legacy_models', userId: user.id, owner: 'o', name: 'l', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const legacy = store.createUserModel({ id: 'mdl_legacy', userId: user.id, label: 'Legacy', baseUrl: 'https://legacy.example/v1', keyEnc: 'enc', model: 'legacy-model', allowPrivate: false })
    store.setRepoModels(repo.id, [legacy.id], legacy.id)
    store.setUserOwnModel(user.id, 'https://own.example/v1', 'own-enc', 'own-model')
    store.deleteSetting('models_v2')
    store.migrateModelsV2()
    assert.equal(store.listModelProviders(user.id).length, 2)
    assert.equal(store.listRepoModelSelection(repo.id).length, 1)
    const labels = store.listUserProviderModels(user.id).map((model) => model.model)
    assert.ok(labels.includes('legacy-model'))
    assert.ok(labels.includes('own-model'))
  } finally {
    store.close()
  }
})

test('repository bot model assignments persist and are cleaned with the selection', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'bot-model-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_bot_models', userId: user.id, owner: 'o', name: 'b', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const provider = store.createModelProvider({ id: 'prv_bot', userId: user.id, label: 'Provider', baseUrl: 'https://p.example/v1', keyEnc: 'enc', allowPrivate: false })
    const first = store.createProviderModel({ id: 'pvm_bot_a', providerId: provider.id, model: 'a', label: 'A' })
    const second = store.createProviderModel({ id: 'pvm_bot_b', providerId: provider.id, model: 'b', label: 'B' })
    store.setRepoModelSelection(repo.id, [first.id, second.id], first.id)
    store.setRepoBotModel(repo.id, 'lead', first.id)
    store.setRepoBotModel(repo.id, 'product', second.id)
    assert.equal(store.listRepoBotModels(repo.id).length, 2)
    store.setRepoModelSelection(repo.id, [second.id], second.id)
    const remaining = store.listRepoBotModels(repo.id)
    assert.deepEqual(remaining.map((entry) => entry.role), ['product'])
  } finally {
    store.close()
  }
})

test('the per-user private model permission persists', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'private-permission-user', status: 'approved' })
    assert.equal(store.userById(user.id)?.allow_private_models, 0)
    store.setUserAllowPrivateModels(user.id, true)
    assert.equal(store.userById(user.id)?.allow_private_models, 1)
  } finally {
    store.close()
  }
})

test('usage attribution and stage metrics aggregate the window', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'metrics-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_metrics2', userId: user.id, owner: 'o', name: 'm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.recordUsage(user.id, null, 0.5, null, repo.id)
    store.recordUsage(user.id, null, 0.25, null, null)
    store.event('team_participation_low', { userId: user.id, repoId: repo.id })
    store.event('team_attribution_grounded', { userId: user.id, repoId: repo.id })
    store.createJob({ id: 'job_scope_metric', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'scope' })
    const attribution = store.usageAttribution('2000-01-01T00:00:00.000Z')
    assert.equal(attribution.unattributedUsd, 0.25)
    assert.equal(attribution.attributedUsd, 0.5)
    const stages = store.stageMetrics('2000-01-01T00:00:00.000Z')
    assert.equal(stages.scope, 1)
    assert.equal(stages.leadOnly, 1)
    assert.equal(stages.grounded, 1)
  } finally {
    store.close()
  }
})

test('job events, personal delivery and cost read models are windowed', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'read-model-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_read_models', userId: user.id, owner: 'o', name: 'rm', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const old = store.createJob({ id: 'job_old_metric', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-old', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(old.id, { status: 'succeeded', pr_url: 'https://github.com/o/rm/pull/1', pr_state: 'merged', started_at: '2000-01-01T00:00:00.000Z', finished_at: '2000-01-01T00:10:00.000Z' })
    store.run("UPDATE jobs SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = 'job_old_metric'")

    const job = store.createJob({ id: 'job_read_metric', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-new', platformTokenHash: '', kind: 'iterate' })
    store.updateJob(job.id, { status: 'succeeded', pr_url: 'https://github.com/o/rm/pull/2', pr_state: 'merged', started_at: new Date(Date.now() - 10 * 60_000).toISOString(), finished_at: new Date().toISOString(), review_score: null })
    store.createJob({ id: 'job_read_failed', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-fail', platformTokenHash: '', kind: 'review' })
    store.updateJob('job_read_failed', { status: 'failed', review_score: 40 })

    store.recordJobEvent({ jobId: job.id, repoId: repo.id, userId: user.id, kind: 'job.enqueued', step: 'iterate' })
    store.recordJobEvent({ jobId: job.id, repoId: repo.id, userId: user.id, kind: 'team.role', role: 'lead', step: 'delegate', meta: '{"calls":2}' })
    assert.equal(store.listJobEvents(job.id).length, 2)
    assert.equal(store.listJobEvents(job.id)[0]?.kind, 'team.role')

    store.recordUsage(user.id, job.id, 0.2, JSON.stringify({ model: 'model-a' }), repo.id)
    store.recordUsage(user.id, null, 0.1, JSON.stringify({ model: 'model-b' }), null)

    const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
    const product = store.productMetrics(since)
    assert.equal(product.jobs, 2)
    assert.equal(product.succeeded, 1)
    assert.equal(product.failed, 1)

    const delivery = store.deliveryMetrics(since)
    assert.equal(delivery.jobs, 2)
    assert.equal(delivery.succeeded, 1)
    assert.equal(delivery.merged, 1)
    assert.equal(delivery.mergeRate, 100)
    assert.ok(delivery.medianJobMs !== null && delivery.medianJobMs >= 0)

    const daily = store.dailyMetrics(since)
    assert.ok(daily.length > 0)
    assert.ok(daily.some((row) => row.jobs >= 1))

    const personal = store.personalMetrics(user.id, since)
    assert.equal(personal.jobs, 2)
    assert.equal(personal.merged, 1)
    assert.ok(Math.abs(personal.costUsd - 0.3) < 1e-9)
    assert.deepEqual(personal.otherCurrencies, [])

    // #957: `cost_usd` holds the row's own currency, so a CNY row must not enter
    // the column the page multiplies by USD_CNY_RATE. It keeps its own bucket in
    // the same window instead of being dropped.
    store.recordUsage(user.id, null, 10, JSON.stringify({ model: 'model-cny' }), null, { currency: 'CNY', model: 'deepseek-chat', priceSnapshot: null })
    const personalWithCny = store.personalMetrics(user.id, since)
    assert.ok(Math.abs(personalWithCny.costUsd - 0.3) < 1e-9)
    assert.deepEqual(personalWithCny.otherCurrencies, [{ currency: 'CNY', amount: 10, requests: 1 }])

    const repoCosts = store.repoCostMetrics(since)
    assert.equal(repoCosts[0]?.repoId, repo.id)
    assert.equal(repoCosts[0]?.costUsd, 0.2)
    const modelCosts = store.modelCostMetrics(since)
    assert.ok(modelCosts.some((row) => row.model === 'model-a' && row.costUsd === 0.2))
    assert.ok(modelCosts.some((row) => row.model === 'model-b' && row.costUsd === 0.1))
  } finally {
    store.close()
  }
})

test('artifact versions, evaluations and promotions keep a decision ledger', () => {
  const store = new Store(':memory:')
  try {
    const artifact = store.createArtifactVersion({ id: 'art_1', artifact: 'playbook', version: 1, hash: 'hash-1', content: 'candidate text' })
    assert.equal(artifact.status, 'candidate')
    store.createEvaluation({ id: 'eval_1', artifactId: artifact.id, dataset: 'heldout', metric: 'merge_rate', value: 0.7, ciLow: 0.6, ciHigh: 0.8, samples: 40 })
    assert.equal(store.listEvaluations(artifact.id).length, 1)
    store.createPromotion({ id: 'promo_1', artifactId: artifact.id, decision: 'defer', reason: 'need more samples', evidenceHash: 'ev-hash' })
    assert.equal(store.listPromotions(artifact.id)[0]?.decision, 'defer')
    store.promoteArtifactVersion(artifact.id)
    assert.equal(store.listArtifactVersions('playbook')[0]?.status, 'promoted')
  } finally {
    store.close()
  }
})

test('alerts surface stalled jobs, stale PRs and near-budget repositories', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'alert-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_alerts', userId: user.id, owner: 'o', name: 'alerts', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, monthlyBudgetCny: 1 })
    store.createJob({ id: 'job_pr_alert', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-pr', platformTokenHash: '' })
    store.updateJob('job_pr_alert', { status: 'succeeded', pr_url: 'https://github.com/o/alerts/pull/1', pr_state: 'open' })
    store.createJob({ id: 'job_stalled_alert', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-alert', platformTokenHash: '' })
    store.updateJob('job_stalled_alert', { status: 'running', started_at: '2000-01-01T00:00:00.000Z' })
    // #1681: a stale PR is old because the PR is old, so the fixture records a
    // real opening time instead of faking the job's queue time.
    store.run("UPDATE jobs SET pr_opened_at = '2000-01-01T00:00:00.000Z' WHERE id = 'job_pr_alert'")
    store.recordUsage(user.id, null, 0.9, null, repo.id)
    store.markRepoCredential(repo.id, 'invalid')
    const alerts = store.alerts({ usdCny: 1 })
    assert.ok(alerts.some((alert) => alert.kind === 'job_stalled' && alert.repoLabel === 'o/alerts' && (alert.minutes ?? 0) > 0))
    assert.ok(alerts.some((alert) => alert.kind === 'pr_stale' && alert.prUrl === 'https://github.com/o/alerts/pull/1'))
    assert.ok(alerts.some((alert) => alert.kind === 'budget_near_limit' && (alert.spentCny ?? 0) >= 0.9))
    assert.ok(alerts.some((alert) => alert.kind === 'credential_invalid' && alert.state === 'invalid'))
    assert.equal(store.alerts({ usdCny: 1, userId: 'someone-else' }).length, 0)
  } finally {
    store.close()
  }
})

// #1681: a PR is as old as the PR, not as old as the job that opened it. The
// four tests below pin the writer, the resume path, the migration and the
// fallback reader in that order.
test('a PR opened an hour ago is not stale because its job was queued yesterday', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'pr-age-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_pr_age', userId: user.id, owner: 'o', name: 'age', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const prUrl = 'https://github.com/o/age/pull/1'
    store.createJob({ id: 'job_pr_age', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-age', platformTokenHash: '' })
    // The ticket sat in the queue for a day and a half before its PR appeared.
    store.run('UPDATE jobs SET created_at = ? WHERE id = ?', new Date(Date.now() - 30 * 3_600_000).toISOString(), 'job_pr_age')
    store.updateJob('job_pr_age', { pr_url: prUrl, pr_state: 'open' })
    const row = store.getJob('job_pr_age')
    assert.notEqual(row?.pr_opened_at ?? null, null, 'the write that makes the PR visible records the opening')
    assert.ok(Math.abs(Date.parse(row?.pr_opened_at ?? '') - Date.now()) < 60_000, 'the opening is now, not the queue time')
    assert.equal(
      store.alerts({ usdCny: 1 }).filter((alert) => alert.kind === 'pr_stale' && alert.jobId === 'job_pr_age').length,
      0,
      'a PR opened now is not stale because its job was queued 30h ago',
    )

    // Once the PR itself is a day old, the same alert fires with that age.
    store.run('UPDATE jobs SET pr_opened_at = ? WHERE id = ?', new Date(Date.now() - 25 * 3_600_000).toISOString(), 'job_pr_age')
    const stale = store.alerts({ usdCny: 1 }).filter((alert) => alert.kind === 'pr_stale' && alert.jobId === 'job_pr_age')
    assert.equal(stale.length, 1, 'a 25h-old PR is stale')
    assert.ok((stale[0]?.hours ?? 0) >= 24 && (stale[0]?.hours ?? 0) <= 26, `the age is the PR's, not the job's: ${stale[0]?.hours}`)
  } finally {
    store.close()
  }
})

test('pr_opened_at is recorded once and never moved by a later callback', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'pr-once-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_pr_once', userId: user.id, owner: 'o', name: 'once', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const prUrl = 'https://github.com/o/once/pull/2'
    store.createJob({ id: 'job_pr_once', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-once', platformTokenHash: '' })
    store.updateJob('job_pr_once', { pr_url: prUrl })
    assert.notEqual(store.getJob('job_pr_once')?.pr_opened_at ?? null, null, 'the NULL to non-NULL write records the opening')

    // A fixed sentinel makes "did it move" observable: a re-write that set the
    // clock again would replace it with a fresh time.
    store.run('UPDATE jobs SET pr_opened_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', 'job_pr_once')
    store.updateJob('job_pr_once', { pr_url: prUrl, pr_state: 'open' })
    assert.equal(store.getJob('job_pr_once')?.pr_opened_at, '2020-01-01T00:00:00.000Z', 'a later callback keeps the recorded opening')
  } finally {
    store.close()
  }
})

test('a resumed PR keeps its original pr_opened_at instead of restarting the clock', async () => {
  const store = new Store(':memory:')
  const runner: Runner = { name: 'capture', async run() { return { status: 'running' } } }
  const jobs = new Jobs(store, testConfig(), runner, new MemoryMailer())
  try {
    const user = makeUser(store, { login: 'pr-resume-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_pr_resume', userId: user.id, owner: 'o', name: 'resume', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const prUrl = 'https://github.com/o/resume/pull/7'
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString()
    store.createJob({ id: 'job_pr_original', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-resume-old', platformTokenHash: '' })
    store.updateJob('job_pr_original', { status: 'succeeded', pr_url: prUrl, pr_state: 'open', finished_at: threeDaysAgo })
    store.run('UPDATE jobs SET pr_opened_at = ? WHERE id = ?', threeDaysAgo, 'job_pr_original')

    const resumed = await jobs.enqueue(repo, 'followup', 'iterate on the review', 'iterate', { prUrl })
    assert.equal(resumed.ok, true)
    assert.equal(store.getJob(resumed.job?.id ?? '')?.pr_opened_at, threeDaysAgo, 'the same PR keeps the age it already had')
    store.updateJob(resumed.job?.id ?? '', { status: 'failed', finished_at: new Date().toISOString() })

    // A PR the platform has never seen starts its clock now.
    const fresh = await jobs.enqueue(repo, 'followup', 'open a new PR', 'iterate', { prUrl: 'https://github.com/o/resume/pull/8' })
    assert.equal(fresh.ok, true)
    const freshOpened = store.getJob(fresh.job?.id ?? '')?.pr_opened_at ?? ''
    assert.ok(Math.abs(Date.parse(freshOpened) - Date.now()) < 60_000, 'an unseen PR starts its clock now')
  } finally {
    store.close()
  }
})

test('the pr_opened_at backfill fills only finished rows and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-pr-opened-'))
  const path = join(dir, 'fledge.db')
  try {
    const store = new Store(path)
    const user = makeUser(store, { login: 'pr-backfill-user', status: 'approved' })
    // One active job per repository is the store's own rule, so the two rows
    // this test needs live on two repositories.
    const doneRepo = store.createRepo({ id: 'repo_pr_backfill_done', userId: user.id, owner: 'o', name: 'backfill-done', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const runningRepo = store.createRepo({ id: 'repo_pr_backfill_running', userId: user.id, owner: 'o', name: 'backfill-running', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const finishedAt = '2026-12-01T00:00:00.000Z'
    store.createJob({ id: 'job_pr_backfill_done', repoId: doneRepo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-backfill-done', platformTokenHash: '' })
    store.createJob({ id: 'job_pr_backfill_running', repoId: runningRepo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-backfill-running', platformTokenHash: '' })
    store.updateJob('job_pr_backfill_done', { status: 'succeeded', pr_url: 'https://github.com/o/backfill/pull/1', pr_state: 'open', finished_at: finishedAt })
    store.updateJob('job_pr_backfill_running', { status: 'running', pr_url: 'https://github.com/o/backfill/pull/2', pr_state: 'open' })
    // The shape of an older file: the column is absent, so neither row carries one.
    store.run('ALTER TABLE jobs DROP COLUMN pr_opened_at')
    store.close()

    const reopened = new Store(path)
    reopened.close()
    const again = new Store(path)
    try {
      assert.equal(again.getJob('job_pr_backfill_done')?.pr_opened_at, finishedAt, 'a finished row is backfilled from its completion time')
      assert.equal(again.getJob('job_pr_backfill_running')?.pr_opened_at, null, 'a running row waits for its own completion write')
      // A third open backfills nothing new and leaves the recorded value alone.
      again.run('UPDATE jobs SET pr_opened_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', 'job_pr_backfill_done')
    } finally {
      again.close()
    }
    const last = new Store(path)
    try {
      assert.equal(last.getJob('job_pr_backfill_done')?.pr_opened_at, '2020-01-01T00:00:00.000Z', 'an existing value is never overwritten')
      assert.equal(last.getJob('job_pr_backfill_running')?.pr_opened_at, null)
    } finally {
      last.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a NULL pr_opened_at row falls back to finished_at, then created_at', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'pr-fallback-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_pr_fallback', userId: user.id, owner: 'o', name: 'fallback', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    store.createJob({ id: 'job_pr_fallback', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb-fallback', platformTokenHash: '' })
    store.updateJob('job_pr_fallback', { pr_url: 'https://github.com/o/fallback/pull/3', pr_state: 'open' })
    // A legacy row: the column exists but this row predates its write.
    store.run('UPDATE jobs SET pr_opened_at = NULL, created_at = ? WHERE id = ?', new Date(Date.now() - 30 * 3_600_000).toISOString(), 'job_pr_fallback')
    assert.equal(
      store.alerts({ usdCny: 1 }).filter((alert) => alert.kind === 'pr_stale' && alert.jobId === 'job_pr_fallback').length,
      1,
      'a row with no recorded opening still alerts from its queue time',
    )

    store.run('UPDATE jobs SET finished_at = ? WHERE id = ?', new Date(Date.now() - 25 * 3_600_000).toISOString(), 'job_pr_fallback')
    const stale = store.alerts({ usdCny: 1 }).filter((alert) => alert.kind === 'pr_stale' && alert.jobId === 'job_pr_fallback')
    assert.equal(stale.length, 1)
    assert.ok((stale[0]?.hours ?? 0) >= 24 && (stale[0]?.hours ?? 0) <= 26, `finished_at is preferred over queue time: ${stale[0]?.hours}`)
  } finally {
    store.close()
  }
})

test('an idle repository with ready work raises an automation alert that clears when a job starts', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'idle-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_idle', userId: user.id, owner: 'o', name: 'idle', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: true, intervalMinutes: 60 })
    const item = store.createWorkItem({ id: 'work_idle', repoId: repo.id, userId: user.id, title: 'A title that must never reach a label', priority: 1 })
    store.run("UPDATE work_items SET created_at = '2026-11-16T10:00:00.000Z' WHERE id = 'work_idle'")
    assert.equal(item.state, 'proposed')

    const idle = store.alerts({ usdCny: 1, now: '2026-11-16T12:00:00.000Z', automationIdleMinutes: 30 })
      .filter((alert) => alert.kind === 'automation_idle_with_work')
    assert.equal(idle.length, 1)
    assert.equal(idle[0]?.repoLabel, 'o/idle')
    assert.equal(idle[0]?.minutes, 120)
    assert.doesNotMatch(idle[0]?.message ?? '', /A title that must never/)

    // A wait shorter than the threshold is not an alert.
    assert.equal(
      store.alerts({ usdCny: 1, now: '2026-11-16T10:05:00.000Z', automationIdleMinutes: 30 })
        .filter((alert) => alert.kind === 'automation_idle_with_work').length,
      0,
    )
    // Automation off is a setting the owner chose, not an idle platform.
    store.updateRepo(repo.id, { auto_iterate: 0 })
    assert.equal(
      store.alerts({ usdCny: 1, now: '2026-11-16T12:00:00.000Z', automationIdleMinutes: 30 })
        .filter((alert) => alert.kind === 'automation_idle_with_work').length,
      0,
    )
    store.updateRepo(repo.id, { auto_iterate: 1 })

    // Work starts: the condition is gone, so the alert clears on its own.
    store.createJob({ id: 'job_idle', repoId: repo.id, userId: user.id, trigger: 'schedule', goal: 'g', callbackHash: 'cb-idle', platformTokenHash: '' })
    store.updateJob('job_idle', { status: 'running', started_at: '2026-11-16T11:50:00.000Z' })
    assert.equal(
      store.alerts({ usdCny: 1, now: '2026-11-16T12:00:00.000Z', automationIdleMinutes: 30 })
        .filter((alert) => alert.kind === 'automation_idle_with_work').length,
      0,
    )
  } finally {
    store.close()
  }
})

test('the automation alert and the dispatcher agree on when a repository is idle', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'idle-refused', status: 'pending' })
    const repo = store.createRepo({ id: 'repo_idle_refused', userId: user.id, owner: 'o', name: 'refused', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: true, intervalMinutes: 60 })
    store.createWorkItem({ id: 'work_idle_refused', repoId: repo.id, userId: user.id, title: 'Ready work', priority: 1 })
    store.run("UPDATE work_items SET created_at = '2026-11-16T10:00:00.000Z' WHERE id = 'work_idle_refused'")
    const idle = (instancesManaged = false): number =>
      store.alerts({ usdCny: 1, now: '2026-11-16T12:00:00.000Z', automationIdleMinutes: 30, instancesManaged })
        .filter((alert) => alert.kind === 'automation_idle_with_work').length

    // The dispatcher refuses an unapproved user, so the repository is waiting on
    // that approval, not idle. The alert must not name the opposite condition.
    assert.equal(idle(), 0)
    assert.equal(store.automationDispatchBlocker(repo, false), 'user_not_ready')

    store.setUserStatus(user.id, 'approved', 'test')
    assert.equal(store.automationDispatchBlocker(repo, false), null)
    assert.equal(idle(), 1)

    // With bridge instances in use, a repository whose instance is not up is
    // refused as well: its wait has a cause and is not the platform idling.
    store.saveRepoInstance({
      repo_id: repo.id, user_id: user.id, container: 'c', network: 'n', data_dir: '/tmp/idle', bridge_script: '/tmp/bridge',
      dsh_port: 1, bridge_port: 2, model_port: 3, model_bind: '127.0.0.1', image: 'image', status: 'starting',
      chief_session: null, team_json: null, bridge_token_enc: null, bridge_pid: null, log_pid: null, last_error: null,
      created_at: '2026-11-16T09:00:00.000Z', updated_at: '2026-11-16T09:00:00.000Z', last_health_at: null,
    })
    assert.equal(idle(true), 0)
    assert.equal(store.automationDispatchBlocker(repo, true), 'instance_not_ready')
    // The same installation without instances managed does not look at the row.
    assert.equal(idle(false), 1)

    store.updateRepoInstance(repo.id, { status: 'ready' })
    assert.equal(store.automationDispatchBlocker(repo, true), null)
    assert.equal(idle(true), 1)
  } finally {
    store.close()
  }
})

test('webhook deliveries are claimed once and can be retried after failure', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(store.claimWebhookDelivery('delivery-1', 'check_suite', 'completed'), true)
    assert.equal(store.claimWebhookDelivery('delivery-1', 'check_suite', 'completed'), false)
    store.finishWebhookDelivery('delivery-1', 'processed')
    assert.equal(store.claimWebhookDelivery('delivery-1', 'check_suite', 'completed'), false)
    assert.equal(store.claimWebhookDelivery('delivery-2', 'check_suite', 'completed'), true)
    store.finishWebhookDelivery('delivery-2', 'failed', 'boom')
    assert.equal(store.claimWebhookDelivery('delivery-2', 'check_suite', 'completed'), true)
  } finally {
    store.close()
  }
})

test('orphan cleanup removes pending work for missing jobs and repositories', () => {
  const store = new Store(':memory:')
  try {
    store.setSetting('retry_pending:job_missing', '{"dueAt":"2000-01-01T00:00:00.000Z"}')
    store.setSetting('pending_followup:repo_missing:1', '{}')
    const result = store.cleanupOrphans()
    assert.equal(result.retries, 1)
    assert.equal(result.followups, 1)
    assert.equal(store.getSetting('retry_pending:job_missing'), undefined)
    assert.equal(store.getSetting('pending_followup:repo_missing:1'), undefined)
  } finally {
    store.close()
  }
})

// #1702: the release pass (`#1696`) names every follow-up it drops and takes the
// `pending_followup_tries:` row with it; the startup sweep dropped the same rows
// under the same condition and did neither, so a restart lost the record and the
// tries family only grew. The sweep now writes the same audit action and code the
// release pass does, so one filter finds both doors.
test('#1702 the startup sweep reclaims a dropped follow-up and audits the drop', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'sweep_audit', status: 'approved' })
    const live = store.createRepo({
      id: 'repo_sweep_live', userId: user.id, owner: 'octo', name: 'sweep-live',
      defaultBranch: 'main', tokenEnc: 'v1:test', goal: 'fix', autoIterate: false, intervalMinutes: 1440,
    })
    const deadKey = 'pending_followup:repo_missing:https://github.com/octo/sweep/pull/1:abc123'
    const deadTries = 'pending_followup_tries:repo_missing:https://github.com/octo/sweep/pull/1:abc123'
    const liveKey = `pending_followup:${live.id}:https://github.com/octo/sweep-live/pull/2:def456`
    const liveTries = `pending_followup_tries:${live.id}:https://github.com/octo/sweep-live/pull/2:def456`
    const orphanTries = 'pending_followup_tries:repo_missing:https://github.com/octo/sweep/pull/3:aaa111'
    store.setSetting(deadKey, '{}')
    store.setSetting(deadTries, '{"1":"2026-12-01T00:00:00.000Z"}')
    store.setSetting(orphanTries, '{"1":"2026-12-01T00:00:00.000Z"}')
    store.setSetting(liveKey, '{}')
    store.setSetting(liveTries, '{"1":"2026-12-01T00:00:00.000Z"}')

    const dropped = () => store.listAudit(50).filter((row) => row.action === 'trigger.follow_up_dropped' && (row.detail ?? '').includes('repo_unavailable'))
    assert.equal(dropped().length, 0)

    store.cleanupOrphans()

    assert.equal(store.getSetting(deadKey), undefined)
    assert.equal(store.getSetting(deadTries), undefined, 'the tries sibling goes with the pending row')
    assert.equal(store.getSetting(orphanTries), undefined, 'a tries row whose repository is gone is reclaimed alone')
    assert.equal(store.getSetting(liveKey), '{}', 'a live repository keeps its pending row')
    assert.equal(store.getSetting(liveTries), '{"1":"2026-12-01T00:00:00.000Z"}')
    const audit = dropped()
    assert.equal(audit.length, 1, 'one drop is one audit row')
    assert.equal(audit[0]!.user_id, null, 'no actor to charge the drop to')
    assert.match(audit[0]!.detail ?? '', /repo_missing/)
    assert.match(audit[0]!.detail ?? '', /sweep=startup/)

    // A second pass finds nothing: the drop is recorded once, not once per restart.
    store.cleanupOrphans()
    assert.equal(dropped().length, 1)
    assert.equal(store.getSetting(liveKey), '{}')
  } finally {
    store.close()
  }
})

test('#1702 the startup sweep drops and names an unreadable follow-up key', () => {
  const store = new Store(':memory:')
  try {
    const broken = 'pending_followup:'
    store.setSetting(broken, '{}')
    store.cleanupOrphans()
    assert.equal(store.getSetting(broken), undefined)
    const malformed = store.listAudit(50).filter((row) => row.action === 'trigger.follow_up_dropped' && (row.detail ?? '').includes('code=malformed_key'))
    assert.equal(malformed.length, 1)
    assert.equal(malformed[0]!.user_id, null)
  } finally {
    store.close()
  }
})

// #1714: the sweep deleted a `retry_pending:` row for a job that was gone with
// no record at all, so a retry promised to a user vanished on restart with only an
// aggregate counter to show for it. The live path already names its drops
// (`dropRetry` writes `job.retry_dropped`), so the sweep writes that same action
// with the startup code in the detail.
test('#1714 the startup sweep audits a dropped retry', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'retry_sweep', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_retry_sweep', userId: user.id, owner: 'octo', name: 'retry-sweep',
      defaultBranch: 'main', tokenEnc: 'v1:test', goal: 'fix', autoIterate: false, intervalMinutes: 1440,
    })
    const job = store.createJob({
      id: 'job_retry_live', repoId: repo.id, userId: user.id, trigger: 'manual',
      goal: 'g', callbackHash: 'cb-retry', platformTokenHash: '',
    })
    store.setSetting('retry_pending:job_retry_gone', '{"dueAt":"2000-01-01T00:00:00.000Z"}')
    store.setSetting(`retry_pending:${job.id}`, '{"dueAt":"2000-01-01T00:00:00.000Z"}')

    const dropped = () => store.listAudit(50).filter((row) => row.action === 'job.retry_dropped')
    assert.equal(dropped().length, 0, 'no audit row before the sweep')

    const result = store.cleanupOrphans()

    assert.equal(result.retries, 1)
    assert.equal(store.getSetting('retry_pending:job_retry_gone'), undefined)
    assert.equal(store.getSetting(`retry_pending:${job.id}`), '{"dueAt":"2000-01-01T00:00:00.000Z"}', 'a live job keeps its retry')
    const audit = dropped()
    assert.equal(audit.length, 1, 'one dropped retry is one audit row')
    assert.equal(audit[0]!.user_id, null, 'no actor is present at startup')
    assert.equal(audit[0]!.detail, 'job_retry_gone: job_unavailable sweep=startup')

    // A second sweep over the same state finds nothing: the row is gone, so the
    // record is written once rather than once per restart.
    store.cleanupOrphans()
    assert.equal(dropped().length, 1)
  } finally {
    store.close()
  }
})

test('#1714 the startup sweep counts a dropped merge-reconcile marker as its own family', () => {
  const store = new Store(':memory:')
  try {
    store.setSetting('merge_reconcile:job_missing', '{}')
    store.setSetting('pending_followup:repo_missing:1', '{}')

    const result = store.cleanupOrphans()

    assert.equal(result.reconciles, 1, 'the marker is not a follow-up drop')
    assert.equal(result.followups, 1, 'the follow-up counter still counts only pending_followup:')
    assert.equal(store.getSetting('merge_reconcile:job_missing'), undefined)
    assert.equal(store.getSetting('pending_followup:repo_missing:1'), undefined)
  } finally {
    store.close()
  }
})

test('#1568: orphan cleanup reclaims an ownership_refusal record whose job is gone', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'refusal_sweep', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_refusal_sweep', userId: user.id, owner: 'octo', name: 'sweep',
      defaultBranch: 'main', tokenEnc: 'v1:test', goal: 'fix', autoIterate: false, intervalMinutes: 1440,
    })
    const job = store.createJob({
      id: 'job_refusal_sweep', repoId: repo.id, userId: user.id, trigger: 'manual',
      goal: 'g', callbackHash: 'cb', platformTokenHash: '',
    })
    // The real shape: the job id is the first segment and the pull request url
    // brings its own colons, so a split(':')[1] reader would keep the record.
    const prUrl = 'https://github.com/octo/sweep/pull/7'
    const liveKey = `ownership_refusal:${job.id}:${prUrl}`
    const deadKey = `ownership_refusal:job_gone:${prUrl}`
    store.setSetting(liveKey, 'sha|OWNERSHIP_APPROVAL_MISSING|detail')
    store.setSetting(deadKey, 'sha|OWNERSHIP_APPROVAL_MISSING|detail')

    const result = store.cleanupOrphans()

    assert.equal(result.refusals, 1)
    assert.equal(store.getSetting(deadKey), undefined)
    assert.equal(store.getSetting(liveKey), 'sha|OWNERSHIP_APPROVAL_MISSING|detail')
  } finally {
    store.close()
  }
})

test('webhook deliveries keep metadata, payload and filters', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(store.claimWebhookDelivery('delivery-meta', 'check_suite', 'completed', { payloadJson: '{"ok":true}', repositoryFullName: 'o/r', installationId: 7 }), true)
    const row = store.getWebhookDelivery('delivery-meta')
    assert.equal(row?.repository_full_name, 'o/r')
    assert.equal(row?.installation_id, 7)
    assert.equal(row?.payload_json, '{"ok":true}')
    assert.equal(store.listWebhookDeliveries({ status: 'processing', event: 'check_suite' }, 10, 0).length, 1)
    assert.equal(store.countWebhookDeliveries({ event: 'check_suite' }), 1)
    store.finishWebhookDelivery('delivery-meta', 'failed', 'boom')
    assert.equal(store.listWebhookDeliveries({ status: 'failed' }, 10, 0)[0]?.error, 'boom')
  } finally {
    store.close()
  }
})

test('job continuity fields persist on the row', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'continuity', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_continuity', userId: user.id, owner: 'octo', name: 'continuity',
      defaultBranch: 'main', tokenEnc: 'v1:test', goal: 'fix', autoIterate: false, intervalMinutes: 1440,
    })
    const job = store.createJob({
      id: 'job_continuity', repoId: repo.id, userId: user.id, trigger: 'schedule',
      goal: 'fix', callbackHash: 'h', platformTokenHash: 'p', kind: 'iterate',
    })
    store.updateJob(job.id, {
      continuity_json: '{"schema_version":1,"summary":"x"}',
      output_kind: 'zero',
      continuity_used: 1,
    })
    const row = store.getJob(job.id)
    assert.equal(row?.output_kind, 'zero')
    assert.equal(row?.continuity_used, 1)
    assert.match(row?.continuity_json ?? '', /schema_version/)
  } finally {
    store.close()
  }
})
