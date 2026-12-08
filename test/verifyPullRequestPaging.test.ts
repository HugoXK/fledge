import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { encryptSecret, sha256Hex } from '../src/lib/secrets.js'
import { json, makeUser, MemoryMailer, startFakeServer, testConfig } from './helpers.js'

// #1728: the contract cases prove the walks return the whole set. This one proves
// the merge gate reads that set end to end, because a test on `listCheckRuns`
// alone cannot show that a page-2 failing run still refuses the merge — the
// `failing`/`changesRequested` computation between them is the part that was
// silently answering `ok: true`.

const SHA = 'c'.repeat(40)

function pageOfReviews(state: string, count: number, prefix: string): Array<{ state: string; user: { login: string }; submitted_at: string }> {
  return Array.from({ length: count }, (_, index) => ({ state, user: { login: `${prefix}-${index}` }, submitted_at: '2026-12-01T00:00:00Z' }))
}

async function pagedGate(options: { unreadableCheckRunPage?: boolean } = {}) {
  const requests: string[] = []
  let origin = ''
  const server = await startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push(`${url.pathname}${url.search}`)
    const page = Number(url.searchParams.get('page') ?? '1')
    const next = (): void => {
      const target = `${url.pathname}${url.search}${url.search === '' ? '?' : '&'}page=${page + 1}`
      // #1754: the walk only follows a `Link` on the API base's own origin, so the
      // fixture points at this server rather than a host-shaped string.
      response.setHeader('link', `<${origin}${target}>; rel="next"`)
    }
    if (url.pathname === '/repos/o/r/pulls/1') {
      json(response, 200, {
        number: 1,
        html_url: 'https://github.com/o/r/pull/1',
        title: 'work',
        state: 'open',
        head: { ref: 'fledge/work', sha: SHA },
        base: { ref: 'main' },
        mergeable: true,
        mergeable_state: 'clean',
        draft: false,
        merged: false,
        changed_files: 1,
      })
      return
    }
    if (url.pathname === `/repos/o/r/commits/${SHA}/check-runs`) {
      if (page === 1) {
        next()
        json(response, 200, {
          total_count: 101,
          check_runs: Array.from({ length: 100 }, (_, index) => ({ name: `job-${index}`, status: 'completed', conclusion: 'success' })),
        })
        return
      }
      if (options.unreadableCheckRunPage === true) {
        // #1756: the request succeeds, but the field the client maps the page
        // from is missing — a payload it cannot read, not an empty page.
        json(response, 200, { total_count: 101 })
        return
      }
      json(response, 200, { total_count: 101, check_runs: [{ name: 'ci-ok', status: 'completed', conclusion: 'failure' }] })
      return
    }
    if (url.pathname === `/repos/o/r/commits/${SHA}/status`) {
      json(response, 200, { state: 'success', statuses: [] })
      return
    }
    if (url.pathname === '/repos/o/r/pulls/1/reviews') {
      if (page === 1) {
        next()
        json(response, 200, pageOfReviews('APPROVED', 100, 'early'))
        return
      }
      json(response, 200, [{ state: 'CHANGES_REQUESTED', user: { login: 'late' }, submitted_at: '2026-12-07T00:00:00Z' }])
      return
    }
    if (url.pathname === '/repos/o/r/pulls/1/files') {
      json(response, 200, [{ filename: 'src/small.ts', status: 'modified', additions: 1, deletions: 0 }])
      return
    }
    if (url.pathname === '/repos/o/r') {
      json(response, 200, { owner: { login: 'o' }, name: 'r', full_name: 'o/r', default_branch: 'main', private: false, permissions: { push: true }, html_url: 'https://github.com/o/r', fork: false, parent: null })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  origin = server.url
  return { requests, url: server.url, close: server.close }
}

async function runGate(server: { url: string }, ids: { user: string; repo: string; job: string }) {
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: server.url } })
  const store = new Store(':memory:')
  const jobs = new Jobs(store, config, { name: 'mock', async run() { return { status: 'running' } } }, new MemoryMailer())
  try {
    const user = makeUser(store, { login: ids.user, status: 'approved' })
    const repo = store.createRepo({
      id: ids.repo,
      userId: user.id,
      owner: 'o',
      name: 'r',
      defaultBranch: 'main',
      tokenEnc: encryptSecret('token', config.tokenEncryptionKey),
      permission: 'admin',
      repoRole: 'maintainer',
      goal: '',
      autoIterate: false,
      intervalMinutes: 1440,
      upstreamHtmlUrl: 'https://github.com',
    })
    const job = store.createJob({
      id: ids.job,
      repoId: repo.id,
      userId: user.id,
      trigger: 'manual',
      goal: 'work',
      callbackHash: sha256Hex('secret'),
      platformTokenHash: '',
      kind: 'iterate',
      baseBranch: 'main',
    })
    store.updateJob(job.id, { pr_url: 'https://github.com/o/r/pull/1', status: 'succeeded', finished_at: new Date().toISOString() })
    store.saveJobContext({ jobId: job.id, repoId: repo.id, commitSha: SHA, rulesJson: '{}', manifestJson: '[]', files: [] })

    const result = await jobs.verifyPullRequest(store.getJob(job.id)!, 'https://github.com/o/r/pull/1')
    const verification = JSON.parse(store.getJob(job.id)!.verification_json ?? '{}') as { reasons?: string[]; checks?: { total?: number; failing?: string[] }; reviews?: { changesRequested?: boolean } }
    return { result, verification }
  } finally {
    store.close()
  }
}

test('#1728 a failing check on page 2 still refuses the merge, and so does a refusal on page 2', async () => {
  const server = await pagedGate()
  try {
    const { result, verification } = await runGate(server, { user: 'paging-user', repo: 'repo_paging', job: 'job_paging' })
    assert.equal(result.ok, false, `a page-2 failing run must refuse the merge, got ${JSON.stringify(verification.reasons)}`)
    assert.match(result.message ?? '', /ci-ok/, 'the refusal names the check it read on page 2')
    assert.match(result.message ?? '', /changes requested/i, 'and the refusal it read on page 2')
    assert.equal(verification.checks?.total, 101, 'the snapshot counts the whole set')
    assert.deepEqual(verification.reviews, { changesRequested: true, approvals: 100 })
  } finally {
    await server.close()
  }
})

// #1756: a page that arrives without the array the client maps from used to be
// skipped, so a truncated check-run read answered as a short, all-green set and
// the gate said `ok`. The walk refuses now; this proves the merge gate carries
// that refusal out to the caller instead of swallowing it.
test('#1756 a check-run page without its array refuses the merge instead of reading as green', async () => {
  const server = await pagedGate({ unreadableCheckRunPage: true })
  try {
    const { result } = await runGate(server, { user: 'truncated-user', repo: 'repo_truncated', job: 'job_truncated' })
    assert.equal(result.ok, false, 'a page the client cannot map cannot verify a merge')
    assert.match(result.message ?? '', /could not be mapped/, 'the refusal names the unmappable read')
    assert.match(result.message ?? '', /page 2/, 'and the page it stopped on')
  } finally {
    await server.close()
  }
})
