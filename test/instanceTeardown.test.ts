import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InstanceManager, type DockerRunner } from '../src/flybot/instances.js'
import { Store } from '../src/db.js'
import { makeUser, testConfig } from './helpers.js'

// #1618: the FlyBot teardown could not fail. Every destructive docker call was
// `.catch(() => {})` and the row was then written `stopped`, so a container that
// survived `docker rm -f` was untracked forever: nothing lists containers by
// label, and `healthSweep()` skips the status the row was given. These tests use
// the injectable docker runner and never invoke a real docker.
function fakeDocker(fail: (args: string[]) => string | null): { run: DockerRunner; calls: string[][] } {
  const calls: string[][] = []
  const run: DockerRunner = async (args) => {
    calls.push(args)
    const message = fail(args)
    if (message !== null) throw new Error(message)
    return ''
  }
  return { run, calls }
}

function harness(fail: (args: string[]) => string | null) {
  const config = testConfig()
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'teardown-user', status: 'approved' })
  const repo = store.createRepo({ id: 'repo_teardown', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  const dataDir = mkdtempSync(join(tmpdir(), 'fledge-teardown-'))
  mkdirSync(join(dataDir, 'bot'), { recursive: true })
  store.saveRepoInstance({
    repo_id: repo.id, user_id: user.id, container: 'fledge-c1', network: 'fledge-n1', data_dir: dataDir, bridge_script: '/tmp/bridge',
    dsh_port: 4801, bridge_port: 4802, model_port: 4803, model_bind: '127.0.0.1', image: 'image',
    status: 'ready', chief_session: 'c', team_json: null,
    bridge_token_enc: null, bridge_pid: null, log_pid: null,
    last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
  })
  const docker = fakeDocker(fail)
  const manager = new InstanceManager(store, config, docker.run)
  return { store, repo, dataDir, manager, docker, close: () => { store.close(); rmSync(dataDir, { recursive: true, force: true }) } }
}

test('#1618 a failed container removal is recorded, not written as stopped', async () => {
  const h = harness((args) => (args[0] === 'rm' ? 'Error response from daemon: container fledge-c1 is wedged' : null))
  try {
    const before = h.store.getRepoInstance(h.repo.id)!
    const gone = await h.manager.stop(h.repo.id)
    assert.equal(gone, false)
    const after = h.store.getRepoInstance(h.repo.id)!
    assert.equal(after.status, 'teardown_failed')
    assert.notEqual(after.status, 'stopped')
    assert.equal(after.bridge_port, before.bridge_port)
    assert.equal(after.container, before.container)
    assert.match(after.last_error ?? '', /docker rm -f fledge-c1/)
    assert.match(after.last_error ?? '', /wedged/)
    const rows = h.store.listAudit(50).filter((row) => row.action === 'flybot.instance.teardown_failed')
    assert.equal(rows.length, 1)
    assert.match(rows[0]!.detail ?? '', /docker rm -f fledge-c1/)
  } finally {
    h.close()
  }
})

test('#1618 a failed network removal is recorded the same way', async () => {
  const h = harness((args) => (args[0] === 'network' ? 'Error response from daemon: network fledge-n1 has active endpoints' : null))
  try {
    assert.equal(await h.manager.stop(h.repo.id), false)
    const after = h.store.getRepoInstance(h.repo.id)!
    assert.equal(after.status, 'teardown_failed')
    assert.match(after.last_error ?? '', /docker network rm fledge-n1/)
  } finally {
    h.close()
  }
})

test('#1618 the failing message never carries the data directory path', async () => {
  let dataDir = ''
  const h = harness((args) => (args[0] === 'rm' ? `mount ${dataDir}/bot/state is busy` : null))
  dataDir = h.dataDir
  try {
    await h.manager.stop(h.repo.id)
    const after = h.store.getRepoInstance(h.repo.id)!
    assert.ok(!String(after.last_error).includes(h.dataDir), 'the row kept the host path of the data directory')
    assert.match(String(after.last_error), /<data_dir>/)
    assert.ok(String(after.last_error).length <= 500)
  } finally {
    h.close()
  }
})

test('#1618 the health sweep never resurrects a teardown-failed row', async () => {
  const h = harness(() => 'Error response from daemon: container fledge-c1 is wedged')
  try {
    await h.manager.stop(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id)!.status, 'teardown_failed')
    const report = await h.manager.healthSweep()
    assert.deepEqual(report, { ready: 0, failed: 0, total: 0 })
    assert.equal(h.store.getRepoInstance(h.repo.id)!.status, 'teardown_failed')
    assert.equal(h.docker.calls.filter((args) => args[0] === 'restart').length, 0)
  } finally {
    h.close()
  }
})

test('#1618 remove() keeps the row and the data directory while the container is there', async () => {
  const h = harness((args) => (args[0] === 'rm' ? 'Error response from daemon: device or resource busy' : null))
  try {
    await assert.rejects(() => h.manager.remove(h.repo.id), /could not be removed/)
    assert.ok(h.store.getRepoInstance(h.repo.id) !== undefined)
    assert.ok(existsSync(h.dataDir), 'the data directory was erased while the container survived')
  } finally {
    h.close()
  }
})

test('#1618 a retry after the host is fixed completes and clears the error', async () => {
  let wedged = true
  const h = harness((args) => (wedged && args[0] === 'rm' ? 'Error response from daemon: device or resource busy' : null))
  try {
    assert.equal(await h.manager.stop(h.repo.id), false)
    assert.equal(h.store.getRepoInstance(h.repo.id)!.status, 'teardown_failed')
    wedged = false
    assert.equal(await h.manager.stop(h.repo.id), true)
    const after = h.store.getRepoInstance(h.repo.id)!
    assert.equal(after.status, 'stopped')
    assert.equal(after.last_error, null)
    assert.equal(after.chief_session, null)
    await h.manager.remove(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id), undefined)
    assert.ok(!existsSync(h.dataDir))
  } finally {
    h.close()
  }
})

test('#1618 the happy path is unchanged and a second teardown is a no-op', async () => {
  const h = harness(() => null)
  try {
    assert.equal(await h.manager.stop(h.repo.id), true)
    const stopped = h.store.getRepoInstance(h.repo.id)!
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.bridge_pid, null)
    assert.equal(h.docker.calls.map((args) => args.join(' ')).join('\n'), [
      'stop -t 5 fledge-c1',
      'rm -f fledge-c1',
      'network rm fledge-n1',
    ].join('\n'))
    assert.equal(await h.manager.stop(h.repo.id), true)
    await h.manager.remove(h.repo.id)
    await h.manager.remove(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id), undefined)
  } finally {
    h.close()
  }
})

test('#1618 a container that is already absent is not a failed teardown', async () => {
  const h = harness((args) => (args[0] === 'rm' ? 'Error: No such container: fledge-c1' : args[0] === 'network' ? 'Error: No such network: fledge-n1' : null))
  try {
    assert.equal(await h.manager.stop(h.repo.id), true)
    assert.equal(h.store.getRepoInstance(h.repo.id)!.status, 'stopped')
    assert.equal(h.store.listAudit(50).filter((row) => row.action === 'flybot.instance.teardown_failed').length, 0)
  } finally {
    h.close()
  }
})
