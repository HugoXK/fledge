import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import type { RepoRow } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner, RunnerContext } from '../src/jobs/runner.js'
import { makeUser, MemoryMailer, testConfig, verifiedCredential } from './helpers.js'

// #1925: the review kind used to be authorized from `repo.repo_role` in both
// `enqueue` and `dispatchClaimed`, so a developer member of a declared-maintainer
// repository could start a review and a maintainer member of a repository whose
// upstream role was never chosen (or is `developer`) could not. The acting
// member role is the permission boundary; the column is the fallback only when
// no actor is present (the scheduler scan).
function harness(options: { queueDispatch?: boolean } = {}) {
  const base = testConfig()
  const config = testConfig({ runner: { ...base.runner, queueDispatch: options.queueDispatch ?? false } })
  const store = new Store(':memory:')
  const contexts: RunnerContext[] = []
  const runner: Runner = {
    name: 'capture',
    async run(context) {
      contexts.push(context)
      return { status: 'running' }
    },
  }
  const jobs = new Jobs(store, config, runner, new MemoryMailer())
  const user = makeUser(store, { login: 'review-role-owner', status: 'approved' })
  return { store, jobs, user, contexts }
}

function reviewRepo(h: ReturnType<typeof harness>, id: string, repoRole: string | null): RepoRow {
  const repo = h.store.createRepo({
    id,
    userId: h.user.id,
    owner: 'o',
    name: id,
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole,
    roleCheckedAt: new Date().toISOString(),
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
    canReview: true,
    reviewerEnabled: true,
  })
  verifiedCredential(h.jobs, repo.id)
  return repo
}

test('#1925 a developer actor cannot start a review on a declared-maintainer repository', async () => {
  const h = harness()
  try {
    const repo = reviewRepo(h, 'repo_review_dev_actor', 'maintainer')
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review', { actorRole: 'developer' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ROLE_FORBIDDEN')
    assert.equal(h.store.listJobsForRepo(repo.id, 10).length, 0, 'no review row was created')
  } finally {
    h.store.close()
  }
})

test('#1925 a maintainer actor may review a repository whose upstream role is developer', async () => {
  const h = harness()
  try {
    const repo = reviewRepo(h, 'repo_review_maint_actor', 'developer')
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review', { actorRole: 'maintainer' })
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.error}`)
    assert.equal(result.job?.actor_role, 'maintainer', 'the acting role is stored on the job row')
    assert.equal(result.job?.kind, 'review')
  } finally {
    h.store.close()
  }
})

test('#1925 a maintainer actor may review a repository whose repo_role was never chosen', async () => {
  const h = harness()
  try {
    const repo = reviewRepo(h, 'repo_review_null_role', null)
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review', { actorRole: 'maintainer' })
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.error}`)
    assert.equal(result.job?.actor_role, 'maintainer')
  } finally {
    h.store.close()
  }
})

test('#1925 no actor on a repo_role-less repository is still refused ROLE_REQUIRED', async () => {
  const h = harness()
  try {
    const repo = reviewRepo(h, 'repo_review_no_actor', null)
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ROLE_REQUIRED')
    assert.equal(h.store.listJobsForRepo(repo.id, 10).length, 0)
  } finally {
    h.store.close()
  }
})

test('#1925 QUEUE_DISPATCH dispatches a legitimate review without re-reading repo_role', async () => {
  const h = harness({ queueDispatch: true })
  try {
    const repo = reviewRepo(h, 'repo_review_dispatch', null)
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review', { actorRole: 'maintainer' })
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.error}`)
    const claimed = h.store.claimQueuedJob('worker:test', 5 * 60_000)
    assert.ok(claimed !== undefined, 'the queued review was claimed')
    assert.equal(claimed.actor_role, 'maintainer', 'actor_role survives on the claimed row')
    await h.jobs.dispatchClaimed(claimed, 'worker:test')
    const after = h.store.getJob(claimed.id)
    assert.equal(after?.status, 'running', `a valid review dispatches despite repo_role NULL: ${after?.error ?? ''}`)
    assert.equal(h.contexts.length, 1, 'the runner was called')
  } finally {
    h.store.close()
  }
})

test('#1925 a no-actor review fails dispatch when the repository role was since cleared', async () => {
  const h = harness({ queueDispatch: true })
  try {
    const repo = reviewRepo(h, 'repo_review_fallback', 'maintainer')
    const result = await h.jobs.enqueue(repo, 'manual', undefined, 'review')
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.error}`)
    assert.equal(result.job?.actor_role, null, 'no actor means no persisted role; the column is the source')
    // The column is the only source for a job that never saw an actor.
    h.store.updateRepo(repo.id, { repo_role: null })
    const claimed = h.store.claimQueuedJob('worker:test', 5 * 60_000)
    assert.ok(claimed !== undefined)
    await h.jobs.dispatchClaimed(claimed, 'worker:test')
    const after = h.store.getJob(claimed.id)
    assert.equal(after?.status, 'failed', 'without an actor or a column role the job is refused')
    assert.equal(after?.error, '请先选择你在这个仓库的角色。')
    assert.equal(h.contexts.length, 0, 'the runner was never called')
  } finally {
    h.store.close()
  }
})
