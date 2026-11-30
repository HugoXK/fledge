import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { withPolicyHash } from '../src/lib/evidence.js'
import { effectivePolicyHash, guardPolicy, resolvePolicy, POLICY_HASH_PREFIX } from '../src/lib/policy.js'
import { makeUser, MemoryMailer, testConfig } from './helpers.js'

// #1392: the guard resolves instead of reading the row, and the job records the
// digest of the pair it ran under. The canonical form is asserted against the
// digest this file computes itself: a hash only identifies a document if every
// writer builds the same bytes, so the bytes are spelled out here rather than
// trusted from the implementation.

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const canonical = (allow: string[], deny: string[]): string => `${POLICY_HASH_PREFIX}${JSON.stringify({ allow, deny })}`

test('the hash is the sha256 of policy-v1: plus the compact JSON pair', () => {
  assert.equal(POLICY_HASH_PREFIX, 'policy-v1:')
  const hash = effectivePolicyHash({ allow: ['src/*'], deny: ['test/*'] })
  assert.equal(hash, digest(canonical(['src/*'], ['test/*'])))
  assert.match(hash, /^[0-9a-f]{64}$/, 'lowercase hex, full 64 characters')
})

test('stored order is the document, so a reordered pair is a different hash', () => {
  const first = effectivePolicyHash({ allow: ['src/*', 'docs/*'], deny: [] })
  const swapped = effectivePolicyHash({ allow: ['docs/*', 'src/*'], deny: [] })
  assert.notEqual(first, swapped, 'the resolver returns stored order, so the order is part of what was read')
  assert.equal(swapped, digest(canonical(['docs/*', 'src/*'], [])))
  assert.equal(effectivePolicyHash({ allow: ['src/*', 'docs/*'], deny: [] }), first, 'the same pair always hashes the same')
})

test('changing only the user default changes the hash of a repository that inherits it', () => {
  const repository = { allowPaths: null, denyPaths: null }
  const defaults = { allowPaths: null, denyPaths: null }
  const read = (userAllow: string | null): string => {
    const resolved = resolvePolicy({ mode: 'on', repository, user: { allowPaths: userAllow, denyPaths: null }, defaults })
    return effectivePolicyHash({ allow: split(resolved.allowPaths), deny: split(resolved.denyPaths) })
  }
  assert.notEqual(read('src/*'), read('src/**,docs/*'), 'an inherited default is what the job ran under')
})

test('changing only the user default leaves a fully overriding repository alone', () => {
  const repository = { allowPaths: 'src/*', denyPaths: 'test/*' }
  const defaults = { allowPaths: null, denyPaths: null }
  const read = (userAllow: string | null): string => {
    const resolved = resolvePolicy({ mode: 'on', repository, user: { allowPaths: userAllow, denyPaths: null }, defaults })
    return effectivePolicyHash({ allow: split(resolved.allowPaths), deny: split(resolved.denyPaths) })
  }
  assert.equal(read('src/*'), read('docs/*'), 'a repository that overrides both fields read neither default')
})

test('recomputing from the stored value reproduces the recorded digest', () => {
  const resolved = resolvePolicy({
    mode: 'on',
    repository: { allowPaths: null, denyPaths: 'secrets/*' },
    user: { allowPaths: 'src/*\ndocs/*', denyPaths: null },
    defaults: { allowPaths: null, denyPaths: null },
  })
  const recorded = effectivePolicyHash({ allow: split(resolved.allowPaths), deny: split(resolved.denyPaths) })
  // An operator verifying a past decision reads the two columns back out of the
  // store and splits them the way the guard does.
  const stored = { allow_paths: resolved.allowPaths, deny_paths: resolved.denyPaths }
  const replayed = effectivePolicyHash({ allow: split(stored.allow_paths), deny: split(stored.deny_paths) })
  assert.equal(replayed, recorded)
})

test('the guard call site resolves on, and stays byte-identical off', () => {
  const repository = { allowPaths: 'src/*', denyPaths: null }
  const user = { allowPaths: 'docs/*', denyPaths: 'secrets/*' }
  const defaults = { allowPaths: null, denyPaths: null }
  const plan = { allowPaths: null, denyPaths: null }
  assert.deepEqual(guardPolicy({ mode: 'off', plan, repository, user, defaults }), { allowPaths: 'src/*', denyPaths: null }, 'off reads the repository row exactly as today')
  assert.deepEqual(guardPolicy({ mode: 'on', plan, repository, user, defaults }), { allowPaths: 'src/*', denyPaths: 'secrets/*' }, 'on inherits the field the repository left empty')
  assert.deepEqual(guardPolicy({ mode: 'on', plan: { allowPaths: 'src/a/*', denyPaths: null }, repository, user, defaults }), { allowPaths: 'src/a/*', denyPaths: 'secrets/*' }, 'a plan narrowing still wins')
})

test('a refusal carries the digest into evidence, and a switch-off refusal claims none', () => {
  const hash = effectivePolicyHash({ allow: ['src/*'], deny: [] })
  assert.equal(withPolicyHash(null, null), null, 'off writes nothing')
  assert.equal(withPolicyHash('{"scope":"s"}', null), '{"scope":"s"}', 'off leaves an existing record byte-identical')
  const merged = withPolicyHash('{"scope":"s"}', hash)
  assert.ok(merged !== null)
  const parsed = JSON.parse(merged) as Record<string, unknown>
  assert.equal(parsed.scope, 's', 'the rest of the record survives')
  assert.equal(parsed.policyHash, hash)
  assert.equal(withPolicyHash(null, hash), JSON.stringify({ policyHash: hash }))
  assert.equal(withPolicyHash(null, 'not-a-digest'), null, 'a value that is not a digest is not written as one')
})

function newRepo(store: Store, userId: string, id: string) {
  return store.createRepo({ id, userId, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 })
}

test('enqueue records the resolved digest on the job row, and only with the switch on', async () => {
  const onStore = new Store(':memory:')
  const onUser = makeUser(onStore, { login: 'policy-on', status: 'approved' })
  const onRepo = newRepo(onStore, onUser.id, 'repo_policy_on')
  onStore.setPolicy({ userId: onUser.id, allowPaths: 'src/*,docs/*', denyPaths: 'secrets/*' })
  const onJobs = new Jobs(onStore, testConfig({ policyDocuments: 'on' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  const created = await onJobs.enqueue(onRepo, 'manual')
  assert.ok(created.job !== undefined, 'the job is created')
  const expected = effectivePolicyHash({ allow: ['src/*', 'docs/*'], deny: ['secrets/*'] })
  assert.equal(onStore.getJob(created.job.id)?.policy_hash, expected, 'the row, not a log line, is the record')

  const offStore = new Store(':memory:')
  const offUser = makeUser(offStore, { login: 'policy-off', status: 'approved' })
  const offRepo = newRepo(offStore, offUser.id, 'repo_policy_off')
  offStore.setPolicy({ userId: offUser.id, allowPaths: 'src/*', denyPaths: null })
  const offJobs = new Jobs(offStore, testConfig({ policyDocuments: 'off' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  const createdOff = await offJobs.enqueue(offRepo, 'manual')
  assert.ok(createdOff.job !== undefined)
  assert.equal(offStore.getJob(createdOff.job.id)?.policy_hash, null, 'off writes no digest and claims none')
})

test('a database written before the column gains it by ALTER and keeps its rows', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'fledge-policy-hash-'))
  const path = join(dir, 'fledge.db')
  try {
    const store = new Store(path)
    const user = makeUser(store, { login: 'policy-migrate', status: 'approved' })
    const repo = newRepo(store, user.id, 'repo_policy_migrate')
    const job = store.createJob({ id: 'job_policy_migrate', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'h', platformTokenHash: '' })
    // The shape this build replaces: the row exists and the column does not.
    store.run('ALTER TABLE jobs DROP COLUMN policy_hash')
    store.close()

    const upgraded = new Store(path)
    const columns = upgraded.all<{ name: string }>('PRAGMA table_info(jobs)').map((row) => row.name)
    assert.ok(columns.includes('policy_hash'), 'the upgrade adds the column rather than requiring a fresh database')
    assert.equal(upgraded.getJob(job.id)?.policy_hash, null, 'an existing row reads NULL: no backfill invents a digest it never had')
    upgraded.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function split(value: string | null | undefined): string[] {
  if (value === null || value === undefined) return []
  return value.split(/[\n,]+/).map((pattern) => pattern.trim()).filter((pattern) => pattern !== '')
}
