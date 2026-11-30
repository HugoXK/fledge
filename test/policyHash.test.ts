import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { withPolicyHash } from '../src/lib/evidence.js'
import { checkPathGuard, splitPathPatterns } from '../src/lib/pathGuard.js'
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
    return effectivePolicyHash({ allow: splitPathPatterns(resolved.allowPaths), deny: splitPathPatterns(resolved.denyPaths) })
  }
  assert.notEqual(read('src/*'), read('src/**,docs/*'), 'an inherited default is what the job ran under')
})

test('changing only the user default leaves a fully overriding repository alone', () => {
  const repository = { allowPaths: 'src/*', denyPaths: 'test/*' }
  const defaults = { allowPaths: null, denyPaths: null }
  const read = (userAllow: string | null): string => {
    const resolved = resolvePolicy({ mode: 'on', repository, user: { allowPaths: userAllow, denyPaths: null }, defaults })
    return effectivePolicyHash({ allow: splitPathPatterns(resolved.allowPaths), deny: splitPathPatterns(resolved.denyPaths) })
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
  const recorded = effectivePolicyHash({ allow: splitPathPatterns(resolved.allowPaths), deny: splitPathPatterns(resolved.denyPaths) })
  // An operator verifying a past decision reads the two columns back out of the
  // store and splits them the way the guard does.
  const stored = { allow_paths: resolved.allowPaths, deny_paths: resolved.denyPaths }
  const replayed = effectivePolicyHash({ allow: splitPathPatterns(stored.allow_paths), deny: splitPathPatterns(stored.deny_paths) })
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

test('two users never resolve each other\'s default', async () => {
  const store = new Store(':memory:')
  const a = makeUser(store, { login: 'policy-user-a', status: 'approved' })
  const b = makeUser(store, { login: 'policy-user-b', status: 'approved' })
  store.setPolicy({ userId: a.id, allowPaths: 'a/*', denyPaths: null })
  store.setPolicy({ userId: b.id, allowPaths: 'b/*', denyPaths: null })
  const repoA = newRepo(store, a.id, 'repo_policy_user_a')
  const repoB = newRepo(store, b.id, 'repo_policy_user_b')
  const jobs = new Jobs(store, testConfig({ policyDocuments: 'on' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  const jobA = await jobs.enqueue(repoA, 'manual')
  const jobB = await jobs.enqueue(repoB, 'manual')
  const hashA = store.getJob(jobA.job!.id)?.policy_hash
  const hashB = store.getJob(jobB.job!.id)?.policy_hash
  assert.equal(hashA, effectivePolicyHash({ allow: ['a/*'], deny: [] }), 'repository A resolves the owner of A')
  assert.equal(hashB, effectivePolicyHash({ allow: ['b/*'], deny: [] }), 'repository B resolves the owner of B')
  assert.notEqual(hashA, hashB, 'a user_id join that crossed repositories would make these equal')
})

test('an empty repository value is absent: no restriction off, the user default on', () => {
  const repository = { allowPaths: '', denyPaths: null }
  const user = { allowPaths: 'src/*', denyPaths: null }
  const defaults = { allowPaths: null, denyPaths: null }
  const plan = { allowPaths: null, denyPaths: null }
  // The rollout hazard: off, '' is an empty allow list and the guard allows
  // everything; on, the same value inherits and narrows. Both sides are the
  // documented cutover, not an accident.
  assert.deepEqual(guardPolicy({ mode: 'off', plan, repository, user, defaults }), { allowPaths: '', denyPaths: null })
  assert.deepEqual(guardPolicy({ mode: 'on', plan, repository, user, defaults }), { allowPaths: 'src/*', denyPaths: null })
})

test('a plan deny wins over a policy that would allow the same file', () => {
  const pair = guardPolicy({
    mode: 'on',
    plan: { allowPaths: null, denyPaths: 'src/bad.ts' },
    repository: { allowPaths: 'src/*', denyPaths: null },
    user: { allowPaths: null, denyPaths: null },
    defaults: { allowPaths: null, denyPaths: null },
  })
  const result = checkPathGuard(['src/bad.ts', 'src/ok.ts'], pair.allowPaths, pair.denyPaths)
  assert.equal(result.ok, false)
  assert.deepEqual(result.violations.map((violation) => violation.file), ['src/bad.ts'])
})

test('empty everywhere allows every path, deliberately', () => {
  const pair = guardPolicy({
    mode: 'on',
    plan: { allowPaths: null, denyPaths: null },
    repository: { allowPaths: null, denyPaths: null },
    user: { allowPaths: null, denyPaths: null },
    defaults: { allowPaths: null, denyPaths: null },
  })
  assert.deepEqual(pair, { allowPaths: null, denyPaths: null })
  const result = checkPathGuard(['src/a.ts', '.github/workflows/ci.yml'], pair.allowPaths, pair.denyPaths)
  assert.equal(result.ok, true, 'the opt-out is allow-all until the separate decision lands')
  assert.equal(result.violations.length, 0)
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

function newRepo(store: Store, userId: string, id: string, allowPaths?: string, denyPaths?: string) {
  return store.createRepo({ id, userId, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440, ...(allowPaths === undefined ? {} : { allowPaths }), ...(denyPaths === undefined ? {} : { denyPaths }) })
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

test('the saved repository document wins over the operator columns; the columns are the fallback', async () => {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'policy-columns', status: 'approved' })
  // The columns are what the guard read before #1392; the document is what the
  // settings card saves. Exactly one of them may be the repository half (#1428).
  const documented = newRepo(store, user.id, 'repo_policy_documented', 'cols/*', 'cols-secret/*')
  const undocumented = newRepo(store, user.id, 'repo_policy_undocumented', 'fallback/*')
  store.setPolicy({ userId: user.id, allowPaths: 'user/*', denyPaths: 'user-secret/*' })
  store.setPolicy({ userId: user.id, repoId: documented.id, allowPaths: 'doc/*', denyPaths: null })
  const jobs = new Jobs(store, testConfig({ policyDocuments: 'on' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())

  const withDocument = await jobs.enqueue(documented, 'manual')
  assert.ok(withDocument.job !== undefined)
  assert.equal(
    store.getJob(withDocument.job.id)?.policy_hash,
    effectivePolicyHash({ allow: ['doc/*'], deny: ['user-secret/*'] }),
    'the document is authoritative: its allow overrides the column, its empty deny inherits the user default',
  )

  const withoutDocument = await jobs.enqueue(undocumented, 'manual')
  assert.ok(withoutDocument.job !== undefined)
  assert.equal(
    store.getJob(withoutDocument.job.id)?.policy_hash,
    effectivePolicyHash({ allow: ['fallback/*'], deny: ['user-secret/*'] }),
    'a repository that saved no document keeps the operator column as its repository half',
  )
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

    // Opening the same database again must not run the ALTER a second time.
    const reopened = new Store(path)
    assert.ok(reopened.all<{ name: string }>('PRAGMA table_info(jobs)').map((row) => row.name).includes('policy_hash'))
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1428 N2: the digest is only reproducible by a reader who splits the stored
// value the way the guard does, so this file imports the guard's splitter
// instead of re-deriving it: `normalize` folds backslashes and a leading `./`,
// and a local `trim().split()` would hash `./src/*` as a different document
// than the one the guard enforces.
test('the digest splits a stored value the way the guard does', () => {
  assert.deepEqual(splitPathPatterns('./src/*\n'), ['src/*'])
  assert.equal(
    effectivePolicyHash({ allow: splitPathPatterns('./src/*'), deny: [] }),
    effectivePolicyHash({ allow: ['src/*'], deny: [] }),
    'a prefix the guard normalises away is the same document',
  )
})

