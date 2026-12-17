import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { makeUser } from './helpers.js'

// #1950: the admin task table pages by `created_at` but broke a millisecond tie
// with the random `jobs.id`, while every user-facing job page uses `rowid`.
// A tie must sort by insertion order so the admin table and the user table
// agree, and so paging cannot depend on the id alphabet.

const TIE = '2026-01-01T00:00:00.000Z'

function seed(store: Store, userId: string, repoId: string, id: string): void {
  store.createJob({
    id,
    repoId,
    userId,
    trigger: 'manual',
    goal: 'goal',
    callbackHash: `hash-${id}`,
    platformTokenHash: '',
    kind: 'iterate',
    createdAt: TIE,
  })
  store.updateJob(id, { status: 'succeeded' })
}

test('admin job paging breaks a created_at tie by rowid, not the random id', () => {
  const store = new Store(':memory:')
  try {
    const userA = makeUser(store, { login: 'admin-jobs-ties-a', status: 'approved' })
    const userB = makeUser(store, { login: 'admin-jobs-ties-b', status: 'approved' })
    const repoA = store.createRepo({ id: 'repo_admin_ties_a', userId: userA.id, owner: 'o', name: 'ties-a', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'developer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const repoB = store.createRepo({ id: 'repo_admin_ties_b', userId: userB.id, owner: 'o', name: 'ties-b', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'developer', goal: '', autoIterate: false, intervalMinutes: 1440 })

    // userB's row is first, then the two tied userA rows are inserted in an id
    // order that is the reverse of insertion order (`job_z` before `job_a`).
    seed(store, userB.id, repoB.id, 'job_b')
    seed(store, userA.id, repoA.id, 'job_z')
    seed(store, userA.id, repoA.id, 'job_a')

    assert.deepEqual(store.listJobsPage(1, 0).map((job) => job.id), ['job_a'], 'the admin page uses rowid DESC, not id DESC')
    assert.deepEqual(store.listJobsPageForUsers(null, 1, 0).map((job) => job.id), ['job_a'], 'the unfiltered admin page delegates to the same tie-break')
    assert.deepEqual(store.listJobsPageForUsers([userA.id], 10, 0).map((job) => job.id), ['job_a', 'job_z'], 'a user filter keeps rowid order and excludes the other user')
  } finally {
    store.close()
  }
})

test('tied admin job pages cover every row once in rowid order', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'admin-jobs-pages', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_admin_pages', userId: user.id, owner: 'o', name: 'pages', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'developer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    for (const id of ['job_z', 'job_m', 'job_a']) seed(store, user.id, repo.id, id)

    const first = store.listJobsPage(2, 0).map((job) => job.id)
    const second = store.listJobsPage(2, 2).map((job) => job.id)
    assert.deepEqual(first, ['job_a', 'job_m'], 'the first page follows insertion order, newest tie first')
    assert.deepEqual(second, ['job_z'], 'the second page carries the remaining tied row')
    assert.deepEqual([...first, ...second].sort(), ['job_a', 'job_m', 'job_z'], 'the pages partition the tied set with no duplicate or gap')
  } finally {
    store.close()
  }
})
