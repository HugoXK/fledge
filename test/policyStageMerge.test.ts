import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { MockRunner } from '../src/jobs/mock.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import {
  COMPILED_STAGE_MERGE,
  effectivePolicyHash,
  parseMergeMethod,
  parseStageModeValue,
  resolvePolicyStageMerge,
  stageMergeDigest,
} from '../src/lib/policy.js'
import { flashOf, formBody, json, makeUser, MemoryMailer, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #1642: the stage mode and merge method join the policy documents. The card is
// about inheritance, so every case below fixes the other field: a document that
// sets only the merge method must still inherit the user's stage gate, and a
// NULL field in an existing document falls back to the repository's own column
// before the user default. The hash cases keep the two jobs apart.

const COLUMNS = { stageMode: 'off', mergeMethod: 'squash' }

function newRepo(store: Store, userId: string, id: string) {
  return store.createRepo({
    id, userId, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x',
    permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
}

async function withApp(
  config: ReturnType<typeof testConfig>,
  run: (built: Awaited<ReturnType<typeof buildApp>>, store: Store) => Promise<void>,
): Promise<void> {
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    await run(built, store)
  } finally {
    await built.close()
  }
}

function post(
  built: Awaited<ReturnType<typeof buildApp>>,
  url: string,
  cookie: string,
  payload: string,
) {
  return built.app.inject({
    method: 'POST',
    url,
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload,
  })
}

test('#1642 the store round-trips both fields on a user default and a repository override', () => {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'stage-store', status: 'approved' })
  const repo = newRepo(store, user.id, 'repo_stage_store')
  store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, stageMode: 'shadow', mergeMethod: 'merge' })
  store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: null, mergeMethod: 'rebase' })

  assert.equal(store.getPolicy(user.id, null)?.stageMode, 'shadow')
  assert.equal(store.getPolicy(user.id, null)?.mergeMethod, 'merge')
  assert.equal(store.getPolicy(user.id, repo.id)?.stageMode, null, 'NULL in a repository row means inherit')
  assert.equal(store.getPolicy(user.id, repo.id)?.mergeMethod, 'rebase')
})

test('#1642 a repository with no document inherits the user merge method and keeps its own stage default', () => {
  // Acceptance 1: `squash` is the compiled default every row carries, so it is
  // not a choice and the user default reaches the repository.
  const resolved = resolvePolicyStageMerge({
    mode: 'on', document: undefined, columns: COLUMNS, user: { stageMode: null, mergeMethod: 'merge' }, defaults: COMPILED_STAGE_MERGE,
  })
  assert.deepEqual(resolved, { stageMode: 'off', mergeMethod: 'merge' })
})

test('#1642 a document that sets only merge_method inherits the user stage mode, per field', () => {
  // Acceptance 2: the document is not a whole-row replacement.
  const resolved = resolvePolicyStageMerge({
    mode: 'on',
    document: { stageMode: null, mergeMethod: 'rebase' },
    columns: COLUMNS,
    user: { stageMode: 'shadow', mergeMethod: 'merge' },
    defaults: COMPILED_STAGE_MERGE,
  })
  assert.equal(resolved.mergeMethod, 'rebase', 'the document field wins')
  assert.equal(resolved.stageMode, 'shadow', 'the other field is still inherited')
})

test('#1642 a NULL field in an existing document falls back to the repository column before the user default', () => {
  // Acceptance 3: the column is the repository level, so it sits between the
  // document and the user default.
  const resolved = resolvePolicyStageMerge({
    mode: 'on',
    document: { stageMode: null, mergeMethod: null },
    columns: { stageMode: 'enforced', mergeMethod: 'merge' },
    user: { stageMode: 'shadow', mergeMethod: 'rebase' },
    defaults: COMPILED_STAGE_MERGE,
  })
  assert.deepEqual(resolved, { stageMode: 'enforced', mergeMethod: 'merge' })
})

test('#1642 with the switch off both fields are the repository columns, whatever the documents say', () => {
  // Acceptance 4: nothing reads a `policies` row, and the resolver is the same
  // two column reads the job made before this card.
  const resolved = resolvePolicyStageMerge({
    mode: 'off',
    document: { stageMode: 'enforced', mergeMethod: 'rebase' },
    columns: { stageMode: 'shadow', mergeMethod: 'merge' },
    user: { stageMode: 'enforced', mergeMethod: 'rebase' },
    defaults: COMPILED_STAGE_MERGE,
  })
  assert.deepEqual(resolved, { stageMode: 'shadow', mergeMethod: 'merge' })
})

test('#1642 the recorded hash changes when an inherited merge method changes, and stays v1 on the defaults', async () => {
  // Acceptance 1 at the recorder: the row, not a helper, is the evidence.
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'stage-hash', status: 'approved' })
  const repo = newRepo(store, user.id, 'repo_stage_hash')
  const jobs = new Jobs(store, testConfig({ policyDocuments: 'on' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())

  const before = effectivePolicyHash({ allow: [], deny: [] })
  store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, mergeMethod: 'merge' })
  const created = await jobs.enqueue(repo, 'manual')
  assert.ok(created.job !== undefined)
  assert.notEqual(store.getJob(created.job.id)?.policy_hash, before, 'the inherited merge method is part of what ran')
  assert.equal(
    store.getJob(created.job.id)?.policy_hash,
    effectivePolicyHash({ allow: [], deny: [] }, undefined, { stageMode: 'off', mergeMethod: 'merge' }),
  )

  assert.equal(stageMergeDigest({ stageMode: 'off', mergeMethod: 'squash' }), undefined, 'the compiled defaults keep the old digest')
})

test('#1642 an invalid stage mode or merge method is refused at the writer, naming the field', async () => {
  // Acceptance 5: neither value is coerced to a default.
  assert.ok('error' in parseStageModeValue('maybe'))
  assert.ok('error' in parseMergeMethod('fast-forward'))
  assert.deepEqual(parseStageModeValue(''), { value: null })
  assert.deepEqual(parseMergeMethod(''), { value: null })

  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const user = makeUser(store, { login: 'stage-refuse', status: 'approved' })
    const repo = newRepo(store, user.id, 'repo_stage_refuse')
    const { cookie, csrf } = sessionFor(built, user)

    const badStage = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, stageMode: 'maybe' }))
    assert.equal(badStage.statusCode, 302)
    const stageFlash = flashOf(badStage)?.error
    assert.match(typeof stageFlash === 'string' ? stageFlash : stageFlash?.text ?? '', /stageMode/)
    assert.equal(store.getPolicy(user.id, repo.id), undefined, 'a refused stage mode writes no row')

    const badMerge = await post(built, '/settings/policy', cookie, formBody({ csrf, mergeMethod: 'fast-forward' }))
    assert.equal(badMerge.statusCode, 302)
    const mergeFlash = flashOf(badMerge)?.error
    assert.match(typeof mergeFlash === 'string' ? mergeFlash : mergeFlash?.text ?? '', /mergeMethod/)
    assert.equal(store.getPolicy(user.id, null), undefined, 'a refused merge method writes no row')
  })
})

test('#1642 the path_guard_json record carries the two fields the job ran under', async () => {
  // Acceptance 7: the guard record and the hash are one evidence pair, so the
  // resolved stage mode and merge method sit beside the path pair in the same
  // row rather than only inside a digest.
  const github = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    if (url.pathname === '/repos/o/r/pulls/9/files') return json(response, 200, [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }])
    if (url.pathname === '/repos/o/r/pulls/9/reviews') return json(response, 200, [])
    if (url.pathname === '/repos/o/r/commits/sha9/check-runs') return json(response, 200, { check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }] })
    if (url.pathname === '/repos/o/r/commits/sha9/status') return json(response, 200, { state: 'success', statuses: [] })
    if (url.pathname === '/repos/o/r/pulls/9') {
      return json(response, 200, { number: 9, html_url: 'https://github.com/o/r/pull/9', title: 'a change', state: 'open', head: { ref: 'fledge/big', sha: 'sha9' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean', draft: false, merged: false, changed_files: 1 })
    }
    return json(response, 404, { message: 'Not Found' })
  })
  const config = testConfig({ policyDocuments: 'on', github: { ...testConfig().github, apiBase: github.url } })
  const store = new Store(':memory:')
  const jobs = new Jobs(store, config, new MockRunner(), new MemoryMailer())
  try {
    const user = makeUser(store, { login: 'stage-guard', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_stage_guard', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main',
      tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
      roleCheckedAt: new Date().toISOString(), upstreamHtmlUrl: 'https://github.com', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, stageMode: 'enforced', mergeMethod: 'rebase' })
    const job = store.createJob({ id: 'job_stage_guard', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind: 'iterate', baseBranch: 'main' })
    store.updateJob(job.id, { status: 'succeeded', branch: 'fledge/big', pr_url: 'https://github.com/o/r/pull/9' })

    await jobs.recheck(job.id)
    const guard = JSON.parse(store.getJob(job.id)?.path_guard_json ?? '{}') as { stageMode?: string; mergeMethod?: string; allow?: string[] }
    assert.deepEqual(guard.allow, [], 'the path half is still recorded')
    assert.equal(guard.stageMode, 'enforced', 'the stage mode in force is in the same record')
    assert.equal(guard.mergeMethod, 'rebase', 'and so is the merge method')
  } finally {
    store.close()
    await github.close()
  }
})

test('#1642 both policy cards edit the two fields and save them through the same door', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const user = makeUser(store, { login: 'stage-ui', status: 'approved' })
    const repo = newRepo(store, user.id, 'repo_stage_ui')
    const { cookie, csrf } = sessionFor(built, user)

    const userPage = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie } })
    assert.match(userPage.body, /name="stageMode"/)
    assert.match(userPage.body, /name="mergeMethod"/)

    const repoPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.match(repoPage.body, /name="stageMode"/)
    assert.match(repoPage.body, /name="mergeMethod"/)

    const saved = await post(built, '/settings/policy', cookie, formBody({ csrf, stageMode: 'shadow', mergeMethod: 'rebase', allowPaths: '', denyPaths: '' }))
    assert.equal(saved.statusCode, 302)
    assert.equal(store.getPolicy(user.id, null)?.stageMode, 'shadow')
    assert.equal(store.getPolicy(user.id, null)?.mergeMethod, 'rebase')
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, '', 'the path fields keep their empty-as-inherit form')

    const resolved = resolvePolicyStageMerge({
      mode: 'on', document: undefined, columns: COLUMNS, user: { stageMode: 'shadow', mergeMethod: 'rebase' }, defaults: COMPILED_STAGE_MERGE,
    })
    const resolvedPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.match(resolvedPage.body, new RegExp(`data-policy-stage-merge="stageMode">${resolved.stageMode}`))
    assert.match(resolvedPage.body, new RegExp(`data-policy-stage-merge="mergeMethod">${resolved.mergeMethod}`))
  })
})

test('#1642 the stage gate reads the resolved mode, not the repository column', async () => {
  // A repository column at the compiled `off` is "has not chosen", so the user
  // default `enforced` is what a job runs under. The gate has to read that
  // resolved value: the pre-#1642 code read `repos.stage_mode`, saw `off` and
  // let a no-evidence success through. This is the regression guard for it.
  const store = new Store(':memory:')
  const jobs = new Jobs(store, testConfig({ policyDocuments: 'on' }), { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  try {
    const user = makeUser(store, { login: 'stage-callback', status: 'approved' })
    const repo = newRepo(store, user.id, 'repo_stage_callback')
    store.updateRepo(repo.id, { stage_mode: 'off' })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, stageMode: 'enforced' })
    const secret = 'stage-callback-secret'
    store.createJob({ id: 'job_stage_callback', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: sha256Hex(secret), platformTokenHash: '', kind: 'iterate', baseBranch: 'main' })
    store.updateJob('job_stage_callback', { status: 'running', started_at: new Date().toISOString() })

    const answer = await jobs.handleCallback('job_stage_callback', secret, { status: 'succeeded', summary: 'done' })
    assert.equal(answer.ok, false, 'an inherited enforced gate refuses a success with no evidence')
    assert.equal(answer.status, 422)
    assert.match(answer.error ?? '', /STAGE_EVIDENCE_MISSING/)
    assert.equal(store.getJob('job_stage_callback')?.status, 'failed', 'the row is failed, not succeeded')
  } finally {
    store.close()
  }
})
