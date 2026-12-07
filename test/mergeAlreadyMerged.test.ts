import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../src/app.js'
import type { BuiltApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow, WorkItemRow } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import type { Runner } from '../src/jobs/runner.js'
import { metricsSnapshot } from '../src/lib/metrics.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import { formBody, json, makeTerminalJob, makeUser, MemoryMailer, sessionFor, startFakeServer, testConfig } from './helpers.js'

// #1692: the console command (task.merge) records the local rows of an
// already-merged pull request through `recordMerge`; the web merge button only
// turned `alreadyMerged` into a success banner. These cases pin the button to
// the same rows, and pin the "one merge is counted once" guard so the second
// write is not a second merge.

const SHA_TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA_OLD = '00112233445566778899aabbccddeeff00112233'
const SHA_MERGED = 'ffeeddccbbaa99887766554433221100ffeeddcc'
const PR_URL = 'https://github.example/o/r/pull/9'

interface Fake {
  url: string
  pushes: string[]
  close: () => Promise<void>
}

function appKeyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-merge-key-'))
  const path = join(dir, 'app.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(path, privateKey)
  return path
}

async function fakeGithub(): Promise<Fake> {
  const pushes: string[] = []
  const server = await startFakeServer((request, response) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? ''
    if (method === 'PUT') pushes.push(url)
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      json(response, 201, { token: 'ghs_merge_stub', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      return
    }
    const pull = '/repos/o/r/pulls/9'
    if (method === 'GET' && url === pull) {
      json(response, 200, {
        number: 9,
        html_url: PR_URL,
        title: 'fix',
        // Closed and merged by someone else: the button cannot merge it again.
        state: 'closed',
        head: { ref: 'fledge/fix', sha: SHA_TIP },
        base: { ref: 'main' },
        mergeable: true,
        mergeable_state: 'clean',
        draft: false,
        merged: true,
        merge_commit_sha: SHA_MERGED,
      })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  return { url: server.url, pushes, close: server.close }
}

interface Fixture {
  built: BuiltApp
  store: Store
  owner: UserRow
  repo: RepoRow
  job: JobRow
  item: WorkItemRow
  github: Fake
  close: () => Promise<void>
}

async function fixture(slug: string): Promise<Fixture> {
  const github = await fakeGithub()
  const store = new Store(':memory:')
  const base = testConfig()
  const config = testConfig({
    github: { ...base.github, apiBase: github.url },
    githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: appKeyPath(), webhookSecret: 'secret', useUserToken: false },
  })
  const owner = makeUser(store, { login: `${slug}-owner`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${slug}`,
    userId: owner.id,
    owner: 'o',
    name: 'r',
    defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey),
    permission: 'admin',
    repoRole: 'maintainer',
    roleCheckedAt: new Date().toISOString(),
    autoMerge: true,
    installationId: 4242,
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
    upstreamHtmlUrl: 'https://github.example/o/r',
    forkHtmlUrl: 'https://github.example/o/r',
  })
  const job = makeTerminalJob(store, {
    id: `job_${slug}`,
    repoId: repo.id,
    userId: owner.id,
    trigger: 'manual',
    goal: 'g',
    callbackHash: sha256Hex(`cb-${slug}`),
    platformTokenHash: '',
    kind: 'iterate',
    baseBranch: 'main',
    baseSha: SHA_OLD,
  })
  store.updateJob(job.id, {
    status: 'succeeded',
    branch: 'fledge/fix',
    pr_url: PR_URL,
  })
  const item = store.createWorkItem({
    id: `wi_${slug}`,
    repoId: repo.id,
    userId: owner.id,
    title: 'fix',
    prUrl: PR_URL,
    state: 'pr_ready',
    prState: 'open',
  })
  store.updateJob(job.id, { work_item_id: item.id })
  const runner: Runner = new MockRunner()
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner, startScheduler: false })
  return {
    built,
    store,
    owner,
    repo,
    job: store.getJob(job.id)!,
    item: store.getWorkItem(item.id)!,
    github,
    close: async () => { await built.close(); await github.close() },
  }
}

function mergesRecorded(): number {
  const series = metricsSnapshot().counters.find((counter) => counter.name === 'fledge_merges_total' && counter.labels.result === 'merged')
  return series?.value ?? 0
}

function auditOf(store: Store, action: string): Array<{ action: string }> {
  return store.all<{ action: string }>('SELECT action FROM audit_log WHERE action = ?', action)
}

async function postMerge(s: Fixture): Promise<number> {
  const { cookie, csrf } = sessionFor(s.built, s.owner)
  const response = await s.built.app.inject({
    method: 'POST',
    url: `/repos/${s.repo.id}/jobs/${s.job.id}/merge`,
    headers: { cookie: `${cookie}; fledge_lang=en`, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf }),
  })
  return response.statusCode
}

function sign(body: Buffer, secret = 'secret'): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

test('#1692 the web merge button records an already merged pull request', async () => {
  const s = await fixture('already-merged')
  try {
    const before = mergesRecorded()
    assert.equal(await postMerge(s), 302)

    const item = s.store.getWorkItem(s.item.id)!
    assert.equal(item.state, 'merged', 'the work item left pr_ready')
    assert.ok(item.merged_at !== null && item.merged_at !== '', 'the merge instant is recorded')
    assert.equal(item.pr_state, 'merged')
    assert.equal(item.merge_commit, SHA_MERGED, 'the merge commit GitHub reported is kept')
    assert.equal(s.store.getJob(s.job.id)!.pr_state, 'merged')
    assert.equal(mergesRecorded() - before, 1, 'the merge counter moved once')
    assert.equal(auditOf(s.store, 'job.manually_merged').length, 1, 'the merge is audited once')
    assert.equal(s.store.all<{ kind: string }>("SELECT kind FROM job_events WHERE kind = 'job.merged'").length, 1)
    assert.equal(s.github.pushes.length, 0, 'an already merged pull request is never merged again')
  } finally {
    await s.close()
  }
})

test('#1692 an already recorded merge is not counted twice', async () => {
  const s = await fixture('already-recorded')
  try {
    // The prior state must come from the webhook door, not from the button: the
    // webhook is the write that makes `pr_state` merged before the click.
    const body = Buffer.from(JSON.stringify({
      action: 'closed',
      installation: { id: 4242 },
      repository: { full_name: 'o/r' },
      pull_request: {
        html_url: PR_URL,
        title: 'fix',
        state: 'closed',
        merged: true,
        merged_at: '2026-12-07T10:00:00.000Z',
        merge_commit_sha: SHA_MERGED,
      },
    }))
    const delivered = await s.built.app.inject({
      method: 'POST',
      url: '/api/github/webhook',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': `d-${Date.now()}`,
        'x-hub-signature-256': sign(body),
      },
      payload: body,
    })
    assert.equal(delivered.statusCode, 200)
    const recorded = s.store.getWorkItem(s.item.id)!
    assert.equal(recorded.pr_state, 'merged', 'the webhook recorded the merge first')
    assert.equal(recorded.merged_at, '2026-12-07T10:00:00.000Z')

    const before = mergesRecorded()
    assert.equal(await postMerge(s), 302)

    const after = s.store.getWorkItem(s.item.id)!
    assert.equal(after.merged_at, recorded.merged_at, 'the second write must not move the merge instant')
    assert.equal(after.merge_commit, SHA_MERGED, 'the second write must not replace the commit')
    assert.equal(mergesRecorded(), before, 'one merge is counted once')
    assert.equal(auditOf(s.store, 'job.manually_merged').length, 0, 'a duplicate click writes no second audit')
  } finally {
    await s.close()
  }
})
