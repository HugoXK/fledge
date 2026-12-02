// #1227: the admission chain now reaches the duplicate preflight through its own
// module. This suite pins the module-level contract — the guard that keeps a
// non-FlyBot runner from reading the upstream repository, and the early answer
// for a goal that names no issue — so the delegating method in `service.ts` has
// a body it cannot drift from.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { duplicatePreflight } from '../src/jobs/enqueue.js'
import type { Runner } from '../src/jobs/runner.js'
import { GithubApp } from '../src/repos/app.js'
import { makeUser, testConfig } from './helpers.js'

const runner = (name: string): Runner => ({ name, async run() { return { status: 'succeeded' } } })

const harness = (name: string): { store: Store; deps: Parameters<typeof duplicatePreflight>[0]; repoId: string } => {
  const config = testConfig()
  const store = new Store(':memory:')
  const user = makeUser(store, { login: `dup-${name}`, status: 'approved' })
  const repo = store.createRepo({ id: `repo_${name}`, userId: user.id, owner: 'octo', name: 'demo', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  return { store, deps: { store, config, githubApp: new GithubApp(config), runner: runner('flybot') }, repoId: repo.id }
}

test('a runner that is not flybot answers ok without reading the upstream repository', async () => {
  const { store, deps, repoId } = harness('non-flybot')
  try {
    const result = await duplicatePreflight({ ...deps, runner: runner('local') }, store.getRepo(repoId)!, 'Fix #12')
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})

test('a goal that names no issue answers ok before any token is read', async () => {
  const { store, deps, repoId } = harness('no-issue')
  try {
    const result = await duplicatePreflight(deps, store.getRepo(repoId)!, 'Review the repository for one defect')
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})

test('a work item that names an issue on another repository is not this repository\'s duplicate', async () => {
  const { store, deps, repoId } = harness('foreign-item')
  try {
    const item = store.createWorkItem({ id: 'wi_1', repoId, userId: store.getRepo(repoId)!.user_id, title: 'other', issueUrl: 'https://github.com/other/project/issues/7', state: 'proposed', priority: 1 })
    const result = await duplicatePreflight(deps, store.getRepo(repoId)!, 'continue', item.id)
    assert.deepEqual(result, { ok: true })
  } finally {
    store.close()
  }
})
