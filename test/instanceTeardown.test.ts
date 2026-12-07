import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

function harness(fail: (args: string[]) => string | null, removeTree?: (path: string) => void) {
  const config = testConfig()
  // #1682: teardown refuses a data directory outside the manager's own root, so
  // the fixture keeps the workspace where production puts it.
  const root = mkdtempSync(join(tmpdir(), 'fledge-instance-root-'))
  config.flybot.instanceRoot = root
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'teardown-user', status: 'approved' })
  const repo = store.createRepo({ id: 'repo_teardown', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
  const docker = fakeDocker(fail)
  const manager = new InstanceManager(store, config, docker.run, removeTree)
  const dir = manager.repoDir(user.id, repo.id)
  const dataDir = join(dir, 'data')
  mkdirSync(join(dataDir, 'bot'), { recursive: true })
  store.saveRepoInstance({
    repo_id: repo.id, user_id: user.id, container: 'fledge-c1', network: 'fledge-n1', data_dir: dataDir, bridge_script: '/tmp/bridge',
    dsh_port: 4801, bridge_port: 4802, model_port: 4803, model_bind: '127.0.0.1', image: 'image',
    status: 'ready', chief_session: 'c', team_json: null,
    bridge_token_enc: null, bridge_pid: null, log_pid: null,
    last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
  })
  return { store, user, repo, dir, dataDir, root, manager, docker, close: () => { store.close(); rmSync(root, { recursive: true, force: true }) } }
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

// #1682: the row is the only pointer to the workspace directory, so teardown
// deleted the row and then swallowed a failed `rmSync`, leaving an orphaned
// directory nothing names. A data directory outside this manager's root is
// refused before anything is stopped, and a directory that cannot be deleted
// keeps the row with `last_error` rather than erasing the evidence.
test('#1682 an out-of-root data directory refuses teardown and is recorded once', async () => {
  const h = harness(() => null)
  const outside = mkdtempSync(join(tmpdir(), 'fledge-outside-'))
  const outsideDir = join(outside, 'data')
  mkdirSync(join(outsideDir, 'bot'), { recursive: true })
  try {
    const other = h.store.createRepo({ id: 'repo_outside', userId: h.user.id, owner: 'o', name: 'r2', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    h.store.saveRepoInstance({
      repo_id: other.id, user_id: h.user.id, container: 'fledge-c2', network: 'fledge-n2', data_dir: outsideDir, bridge_script: '/tmp/bridge',
      dsh_port: 4811, bridge_port: 4812, model_port: 4813, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'c', team_json: null,
      bridge_token_enc: null, bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    await assert.rejects(() => h.manager.remove(other.id), /outside the instance root/)
    const row = h.store.getRepoInstance(other.id)
    assert.ok(row !== undefined, 'the row is the last pointer to the directory, so it stays')
    assert.equal(row.status, 'ready', 'a refused teardown leaves the running instance tracked')
    assert.match(String(row.last_error), /repo_outside/)
    assert.ok(!String(row.last_error).includes(outside), 'the row kept the host path')
    const refused = h.store.listAudit(50).filter((entry) => entry.action === 'flybot.instance.teardown_refused')
    assert.equal(refused.length, 1, 'one refusal, one audit row')
    assert.match(String(refused[0]!.detail), /repo_outside/)
    assert.ok(!String(refused[0]!.detail).includes(outside), 'the audit row carried the host path')
    assert.ok(existsSync(outsideDir), 'the refused directory was deleted anyway')
    assert.deepEqual(h.docker.calls, [], 'nothing is stopped before the path is proven inside the root')
  } finally {
    h.close()
    rmSync(outside, { recursive: true, force: true })
  }
})

test('#1682 a directory that cannot be deleted keeps the row and writes last_error', async () => {
  let failurePath = ''
  const h = harness(() => null, (_path) => {
    const error = new Error(`EACCES: permission denied, rmdir '${failurePath}'`) as Error & { code: string }
    error.code = 'EACCES'
    throw error
  })
  failurePath = h.dataDir
  try {
    await assert.rejects(() => h.manager.remove(h.repo.id), /workspace directory/)
    const row = h.store.getRepoInstance(h.repo.id)
    assert.ok(row !== undefined, 'the row is the last pointer to the directory, so it stays')
    assert.equal(row.status, 'teardown_failed')
    assert.match(String(row.last_error), /EACCES/)
    assert.ok(!String(row.last_error).includes(h.dataDir), 'last_error kept the host path')
    assert.ok(existsSync(h.dataDir), 'the data directory is still there')
  } finally {
    h.close()
  }
})

test('#1682 a successful teardown deletes the whole workspace directory, bridge.env included', async () => {
  const h = harness(() => null)
  try {
    writeFileSync(join(h.dir, 'bridge.env'), 'BRIDGE_TOKEN=x\n', { mode: 0o600 })
    await h.manager.remove(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id), undefined)
    assert.ok(!existsSync(h.dir), 'the workspace directory survived the row')
  } finally {
    h.close()
  }
})

// #1682 review round 2: the first fix validated `resolve(data_dir)` and then
// deleted `dirname()` of the raw string, and `resolve()` is lexical. These tests
// pin one path for check and delete, a real-path containment check, and an
// authoritative owner, so a hand-edited row cannot delete the row while the
// token survives or steer the recursive delete at another workspace.
test('#1682 a data_dir spelled with a trailing /. still deletes the whole workspace', async () => {
  const h = harness(() => null)
  try {
    writeFileSync(join(h.dir, 'bridge.env'), 'BRIDGE_TOKEN=x\n', { mode: 0o600 })
    const row = h.store.getRepoInstance(h.repo.id)!
    h.store.saveRepoInstance({ ...row, data_dir: `${h.dataDir}/.` })
    await h.manager.remove(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id), undefined)
    assert.ok(!existsSync(h.dir), 'the workspace directory survived the row')
  } finally {
    h.close()
  }
})

test('#1682 a data_dir spelled data/../data still deletes the whole workspace', async () => {
  const h = harness(() => null)
  try {
    writeFileSync(join(h.dir, 'bridge.env'), 'BRIDGE_TOKEN=x\n', { mode: 0o600 })
    const row = h.store.getRepoInstance(h.repo.id)!
    h.store.saveRepoInstance({ ...row, data_dir: `${h.dataDir}/../data` })
    await h.manager.remove(h.repo.id)
    assert.equal(h.store.getRepoInstance(h.repo.id), undefined)
    assert.ok(!existsSync(h.dir), 'the workspace directory survived the row')
  } finally {
    h.close()
  }
})

test('#1682 a symlinked ancestor that resolves outside the instance root is refused', async () => {
  const h = harness(() => null)
  const outside = mkdtempSync(join(tmpdir(), 'fledge-symlink-target-'))
  try {
    writeFileSync(join(h.dir, 'bridge.env'), 'BRIDGE_TOKEN=x\n', { mode: 0o600 })
    // The lexical path is still the repository's own workspace, but `users` is
    // now a link to a tree outside the instance root.
    renameSync(join(h.root, 'users'), join(outside, 'users'))
    symlinkSync(join(outside, 'users'), join(h.root, 'users'), 'dir')
    const realWorkspace = realpathSync(h.dir)
    await assert.rejects(() => h.manager.remove(h.repo.id), /outside the instance root/)
    const row = h.store.getRepoInstance(h.repo.id)
    assert.ok(row !== undefined, 'the row is the last pointer to the directory, so it stays')
    assert.equal(row.status, 'ready')
    assert.match(String(row.last_error), /repo_teardown/)
    assert.ok(existsSync(join(realWorkspace, 'bridge.env')), 'the symlink target was deleted through the ancestor link')
    const refused = h.store.listAudit(50).filter((entry) => entry.action === 'flybot.instance.teardown_refused')
    assert.equal(refused.length, 1, 'one refusal, one audit row')
    assert.deepEqual(h.docker.calls, [], 'nothing is stopped before the real path is proven inside the root')
  } finally {
    h.close()
    rmSync(outside, { recursive: true, force: true })
  }
})

test('#1682 a tampered row with dot-dot ids cannot steer the delete at the instance root', async () => {
  const h = harness(() => null)
  try {
    h.store.upsertGithubUser({ id: '..', githubId: 424242, login: 'dots', name: 'dots', email: null, avatarUrl: null, isAdmin: false, initialQuotaCny: 1 })
    h.store.createRepo({ id: '..', userId: '..', owner: 'o', name: 'dots', defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
    h.store.saveRepoInstance({
      repo_id: '..', user_id: '..', container: 'fledge-c3', network: 'fledge-n3', data_dir: join(h.root, 'users', '..', 'repos', '..', 'data'), bridge_script: '/tmp/bridge',
      dsh_port: 4821, bridge_port: 4822, model_port: 4823, model_bind: '127.0.0.1', image: 'image',
      status: 'ready', chief_session: 'c', team_json: null,
      bridge_token_enc: null, bridge_pid: null, log_pid: null,
      last_error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_health_at: null,
    })
    await assert.rejects(() => h.manager.remove('..'), /outside the instance root/)
    assert.ok(existsSync(h.root), 'the instance root was deleted by the tampered row')
    assert.ok(existsSync(h.dir), 'a sibling workspace was deleted by the tampered row')
    const row = h.store.getRepoInstance('..')
    assert.ok(row !== undefined, 'the row is the last pointer to the directory, so it stays')
    assert.equal(row.status, 'ready')
    const refused = h.store.listAudit(50).filter((entry) => entry.action === 'flybot.instance.teardown_refused')
    assert.equal(refused.length, 1, 'one refusal, one audit row')
    assert.deepEqual(h.docker.calls, [], 'nothing is stopped before the target is proven')
  } finally {
    h.close()
  }
})
