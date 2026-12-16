// #1877: checkCredential answered ok for every failure that was not 401/403, so
// a transport error, a 5xx or a missing default branch admitted the job and left
// the repository credential looking verified. It now answers ok only after the
// default branch was actually read; every other failure refuses and writes
// neither the cache nor 'ok'.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import type { Runner } from '../src/jobs/runner.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { json, makeUser, MemoryMailer, startFakeServer, testConfig } from './helpers.js'

const runner: Runner = { name: 'capture', async run() { return { status: 'running' } } }

type Answer = { status: number; body: unknown; headers?: Record<string, string> } | 'destroy'

async function harness(respond: (path: string) => Answer) {
  const hits: string[] = []
  const github = await startFakeServer((request, response) => {
    const path = request.url ?? ''
    hits.push(path)
    const answer = respond(path)
    if (answer === 'destroy') {
      request.socket.destroy()
      return
    }
    json(response, answer.status, answer.body, answer.headers)
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: github.url } })
  const store = new Store(':memory:')
  const jobs = new Jobs(store, config, runner, new MemoryMailer())
  const user = makeUser(store, { login: 'credential-user', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_credential', userId: user.id, owner: 'o', name: 'r', defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
    goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  // The column defaults to 'ok', so start invalid: only a read that succeeds may
  // write 'ok', and a failed read must leave this row untouched.
  store.markRepoCredential(repo.id, 'invalid')
  return { github, store, jobs, repo, hits }
}

test('#1877 a transport error during the credential read refuses the job and does not verify the credential', async () => {
  const h = await harness(() => 'destroy')
  try {
    const result = await h.jobs.enqueue(h.repo, 'manual', undefined, 'discover')
    assert.equal(result.ok, false, 'a socket failure was admitted as a verified credential')
    assert.equal(result.code, 'PREFLIGHT_FAILED')
    assert.notEqual(result.code, 'REPO_CREDENTIAL_INVALID', 'a transport failure is not a token permission refusal')
    assert.equal(h.store.getRepo(h.repo.id)?.credential_state, 'invalid', 'a failed read wrote the credential as ok')
  } finally {
    h.store.close()
    await h.github.close()
  }
})

test('#1877 a 500 from getBranch refuses with the redacted upstream message and does not verify the credential', async () => {
  const secret = `ghp_${'a'.repeat(24)}`
  const h = await harness(() => ({
    status: 500,
    body: { message: `branch main could not be mapped for token ${secret}` },
    headers: { 'retry-after': '0.001' },
  }))
  try {
    const result = await h.jobs.enqueue(h.repo, 'manual', undefined, 'discover')
    assert.equal(result.ok, false, 'a 500 credential read was admitted as a verified credential')
    assert.equal(result.code, 'PREFLIGHT_FAILED')
    assert.notEqual(result.code, 'REPO_CREDENTIAL_INVALID', 'a 500 is not a token permission refusal')
    assert.match(result.error ?? '', /branch main could not be mapped/, 'the refusal dropped the upstream message')
    assert.doesNotMatch(result.error ?? '', new RegExp(secret), 'the refusal carried a raw GitHub token')
    assert.match(result.error ?? '', /\[redacted-github-token\]/, 'the upstream message was not redacted')
    assert.equal(h.store.getRepo(h.repo.id)?.credential_state, 'invalid', 'a failed read wrote the credential as ok')
  } finally {
    h.store.close()
    await h.github.close()
  }
})

test('#1877 a 404 default branch from getBranch refuses instead of verifying the credential', async () => {
  const h = await harness(() => ({ status: 404, body: { message: 'Not Found' } }))
  try {
    const result = await h.jobs.enqueue(h.repo, 'manual', undefined, 'discover')
    assert.equal(result.ok, false, 'a missing default branch was admitted as a verified credential')
    assert.equal(result.code, 'BRANCH_MISSING')
    assert.notEqual(result.code, 'REPO_CREDENTIAL_INVALID', 'a missing branch is not a token permission refusal')
    assert.equal(result.detail, 'main')
    assert.equal(h.store.getRepo(h.repo.id)?.credential_state, 'invalid', 'a missing branch wrote the credential as ok')
  } finally {
    h.store.close()
    await h.github.close()
  }
})

test('#1877 a successful read admits the job, writes ok and caches the credential for ten minutes', async () => {
  let phase: 'ok' | 'down' = 'ok'
  const h = await harness((path) => {
    if (phase === 'down') return { status: 500, body: { message: 'the cache miss re-read GitHub' }, headers: { 'retry-after': '0.001' } }
    if (path.includes('/branches/')) return { status: 200, body: { name: 'main', commit: { sha: 'a'.repeat(40) } } }
    return { status: 200, body: [] }
  })
  try {
    const first = await h.jobs.enqueue(h.repo, 'manual', undefined, 'discover')
    assert.equal(first.ok, true, first.error ?? 'a readable credential was refused')
    assert.equal(h.store.getRepo(h.repo.id)?.credential_state, 'ok', 'the successful read did not write ok')
    assert.equal(h.hits.length, 2, 'the credential read did not ask for the branch and its contents')
    h.store.updateJob(first.job!.id, { status: 'succeeded', finished_at: new Date().toISOString() })
    phase = 'down'
    const cached = await h.jobs.enqueue(h.repo, 'manual', undefined, 'discover')
    assert.equal(cached.ok, true, cached.error ?? 'the cached credential was not reused')
    assert.equal(h.hits.length, 2, 'the cached credential was read from GitHub again inside ten minutes')
  } finally {
    h.store.close()
    await h.github.close()
  }
})
