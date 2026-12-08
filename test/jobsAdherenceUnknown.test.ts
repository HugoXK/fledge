import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import { compileContextBundle } from '../src/lib/contextBundle.js'
import { json, makeUser, MemoryMailer, startFakeServer, testConfig } from './helpers.js'

// #1737: the merge path asks for the changed files itself when the repository
// carries no path rules. When that read fails the job used to record the contract
// as obeyed: `adherenceFiles` swallowed the error into `[]`, which the evaluator
// reads as "observed no change", so a deny clause that would have caught the
// change was written up as "no changed path matches". The evaluator already has
// the honest channel for this — `null` is "not observed" and leaves the clause
// `unverifiable` — so the regression is the difference between the two rows.
test('a changed-file read that fails is unobserved, not an adherence pass', async () => {
  const github = await startFakeServer((request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    if (method === 'GET' && url === '/repos/o/r/pulls/1') {
      json(response, 200, { number: 1, html_url: 'https://github.com/o/r/pull/1', title: 'fix', state: 'open', head: { ref: 'fledge/fix', sha: 'abc' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean', draft: false, merged: false })
      return
    }
    // The one read this test fails: the list the `paths.*` clauses are about.
    if (method === 'GET' && url.startsWith('/repos/o/r/pulls/1/files')) {
      json(response, 500, { message: 'Server Error' })
      return
    }
    if (method === 'GET' && url === '/repos/o/r/commits/abc/check-runs?per_page=100') {
      json(response, 200, { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: github.url } })
  const store = new Store(':memory:')
  const jobs = new Jobs(store, config, { name: 'noop', async run() { return { status: 'running' } } }, new MemoryMailer())
  try {
    const user = makeUser(store, { login: 'adherence-unknown-user', status: 'approved' })
    const repo = store.createRepo({ id: 'repo_adherence_unknown', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main', tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer', autoMerge: true, upstreamHtmlUrl: 'https://github.com/o/r', forkHtmlUrl: 'https://github.com/o/r', goal: '', autoIterate: false, intervalMinutes: 1440 })
    const { bundle, hash } = compileContextBundle({
      repo: { id: repo.id, fullName: 'o/r', defaultBranch: 'main' },
      goal: 'fix it',
      playbook: { version: '8', text: 'a'.repeat(40) },
      contextFiles: [{ path: 'AGENTS.md', sha: 'b'.repeat(40) }],
      paths: { allow: [], deny: ['src/secret.ts'] },
      branch: { base: 'main', name: 'fledge/fix' },
      required: { evidence: [], sections: [] },
      forbidden: [],
      carryOver: [],
      model: { provider: 'deepseek', name: 'DeepSeek-V4.1-Flash-1017' },
      role: 'developer',
    })
    store.createJob({ id: 'job_adherence_unknown', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: sha256Hex('s'), platformTokenHash: '', kind: 'iterate', baseBranch: 'main', contextBundle: { hash, json: JSON.stringify(bundle) } })
    store.updateJob('job_adherence_unknown', { status: 'running', branch: 'fledge/fix', pr_url: 'https://github.com/o/r/pull/1', started_at: new Date().toISOString(), context_bundle_state: 'verified' })
    await jobs.manualMerge(repo, store.getJob('job_adherence_unknown')!)
    const row = store.getJob('job_adherence_unknown')!
    const record = JSON.parse(row.adherence_json ?? '{}') as { status?: string; clauses?: { id: string; status: string; detail: string }[] }
    assert.equal(row.adherence_status, 'unverifiable', 'a read that failed is not a pass')
    assert.equal(record.clauses?.find((clause) => clause.id === 'paths.denied')?.detail, 'the changed paths were not observed')
    assert.doesNotMatch(row.adherence_json ?? '', /no changed path matches/, 'the pass sentence was never earned')
  } finally {
    store.close()
    await github.close()
  }
})
