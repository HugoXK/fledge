import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { purgeRowCounts } from '../src/lib/purgeCounts.js'
import { MockRunner } from '../src/jobs/mock.js'
import { adminDeleteUserPage } from '../src/views/pages.js'
import { makeTerminalJob, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1287: the account-deletion preview is the last screen before the largest
// destructive action on the platform, and it used to print nine hand-kept
// numbers while the purge deleted the rows of 37 tables. The board, the
// postmortems and the job history disappeared without ever being named, and
// three of the nine numbers counted a different set than the purge deletes
// (`listRepos` includes memberships, `listApiTokens` hides revoked rows, and
// Running/Queued were breakdowns dressed as keys). The page now renders the
// purge's own count map, one row per key, and this suite is its drift guard.

function previewRows(html: string): Map<string, number> {
  const rows = new Map<string, number>()
  for (const match of html.matchAll(/<tr data-purge-key="([a-z_]+)">([\s\S]*?)<\/tr>/g)) {
    const key = match[1] ?? ''
    const value = /<strong>(\d+)<\/strong>/.exec(match[2] ?? '')
    rows.set(key, Number(value?.[1] ?? 'NaN'))
  }
  return rows
}

function seed(store: Store, login: string): { userId: string; repoId: string } {
  const user = makeUser(store, { login, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${user.id}`,
    userId: user.id,
    owner: 'octo',
    name: 'owned',
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  const finished = makeTerminalJob(store, {
    id: `job_done_${user.id}`,
    repoId: repo.id,
    userId: user.id,
    trigger: 'manual',
    goal: 'g',
    callbackHash: 'cb',
    platformTokenHash: '',
  })
  // Three job events and one context file on the finished job, one running and
  // one queued job: the two statuses that the preview keeps as a breakdown of
  // the `jobs` row rather than as keys of their own.
  for (let index = 0; index < 3; index += 1) {
    store.recordJobEvent({ jobId: finished.id, repoId: repo.id, userId: user.id, kind: 'progress', step: `s${index}` })
  }
  store.saveJobContext({
    jobId: finished.id,
    repoId: repo.id,
    commitSha: 'sha',
    rulesJson: '{}',
    manifestJson: '{}',
    files: [{ path: 'AGENTS.md', sha256: 'h', bytes: 1, content: 'x' }],
  })
  store.createJob({
    id: `job_live_${user.id}`,
    repoId: repo.id,
    userId: user.id,
    trigger: 'manual',
    goal: 'g',
    callbackHash: 'cb2',
    platformTokenHash: '',
  })
  store.updateJob(`job_live_${user.id}`, { status: 'running' })
  // Two board items and one postmortem: the rows the old preview never named.
  for (const suffix of ['a', 'b']) {
    store.createWorkItem({ id: `wi_${suffix}_${user.id}`, repoId: repo.id, userId: user.id, title: `item ${suffix}` })
  }
  store.run(
    `INSERT INTO postmortems (id, job_id, repo_id, user_id, status, category, outcome, recurrence_key, evidence_state, owner, first_seen_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'open', 'bridge', 'failed', ?, 'verified', ?, ?, ?, ?, ?)`,
    `pm_${user.id}`,
    finished.id,
    repo.id,
    user.id,
    `key_${user.id}`,
    user.login,
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
  )
  return { userId: user.id, repoId: repo.id }
}

async function build() {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  return { built, store, config }
}

test('the preview names every table the purge counts, one row per key', async () => {
  const { built, store } = await build()
  try {
    const boss = makeUser(store, { login: 'root', superadmin: true, status: 'approved' })
    const victim = store.userById(seed(store, 'victim').userId)!
    const { cookie } = sessionFor(built, boss)
    const page = await built.app.inject({ method: 'GET', url: `/admin/users/${victim.id}/delete`, headers: { cookie: `${cookie}; fledge_lang=en` } })
    assert.equal(page.statusCode, 200)
    const rows = previewRows(page.body)

    // The four row groups the old page never named, plus the two the card names
    // as its acceptance examples. Red on the pin: none of them exists.
    for (const key of ['work_items', 'postmortems', 'job_events', 'job_context_files']) {
      assert.ok(rows.has(key), `the preview must name the ${key} row`)
    }
    assert.equal(rows.get('work_items'), 2)
    assert.equal(rows.get('postmortems'), 1)
    assert.equal(rows.get('job_events'), 3)
    assert.equal(rows.get('job_context_files'), 1)

    // Half 2, the drift guard: equality, not a subset. Adding a table to the
    // purge map must add a row here without touching this test.
    const preview = store.purgePreview(victim.id, victim.login)
    assert.deepEqual([...rows.keys()].sort(), Object.keys(preview.counts).sort(), 'the rendered row set must equal the purge key set')
    for (const [key, value] of Object.entries(preview.counts)) {
      assert.equal(rows.get(key), value, `the ${key} row must print the purge's number`)
    }

    // Running/Queued stay on the page, but as a labelled breakdown: they are
    // not keys of the map and must not move the row-count equality above.
    assert.match(page.body, /data-purge-breakdown="running"/)
    assert.match(page.body, /data-purge-breakdown="queued"/)
    assert.match(page.body, /breakdown of Jobs \(all\)/i)
    assert.doesNotMatch(page.body, /data-purge-key="running"/)
    assert.doesNotMatch(page.body, /data-purge-key="queued"/)
  } finally {
    await built.close()
  }
})

test('the purge counts job history for an account that owns no repository', () => {
  // The guard was `repoIds.length > 0`, and it took two counts with it that never
  // needed a repository id: `job_events` reads through `jobs.user_id`, and
  // `job_context_files` can read the same way. A repo-less account therefore read
  // 0 for both while the final `DELETE FROM users` still cascaded the rows away.
  const counts = purgeRowCounts(
    {
      get<T>(query: string): T | undefined {
        if (query.includes('FROM job_events')) return { n: 4 } as T
        if (query.includes('FROM job_context_files')) return { n: 2 } as T
        return { n: 0 } as T
      },
      all<T>(): T[] {
        return []
      },
    },
    'user_repo_less',
    [],
    'repo-less',
  )
  assert.equal(counts.job_events, 4, 'job_events must not sit behind the repository-id guard')
  assert.equal(counts.job_context_files, 2, 'job_context_files must read through jobs.user_id, not repo ids')
})

test('the preview numbers are the purge semantics, not the console lists', async () => {
  const { built, store } = await build()
  try {
    const victim = makeUser(store, { login: 'member', status: 'approved' })
    const owner = makeUser(store, { login: 'other', status: 'approved' })
    const owned = store.createRepo({
      id: `repo_owned_${victim.id}`,
      userId: victim.id,
      owner: 'octo',
      name: 'owned',
      defaultBranch: 'main',
      tokenEnc: 'x',
      permission: 'admin',
      repoRole: 'maintainer',
      goal: '',
      autoIterate: false,
      intervalMinutes: 1440,
    })
    const foreign = store.createRepo({
      id: `repo_foreign_${owner.id}`,
      userId: owner.id,
      owner: 'octo',
      name: 'foreign',
      defaultBranch: 'main',
      tokenEnc: 'x',
      permission: 'admin',
      repoRole: 'maintainer',
      goal: '',
      autoIterate: false,
      intervalMinutes: 1440,
    })
    store.addRepoMember({ repoId: foreign.id, userId: victim.id, role: 'viewer', grantedBy: owner.login })
    assert.equal(store.listRepos(victim.id).length, 2, 'the console list counts the membership too')
    // Every token row, revoked included: the purge deletes all of them.
    store.createApiToken({ id: `tok_${victim.id}`, userId: victim.id, kind: 'gateway', name: 'live', tokenHash: 'h1', prefix: 'flg_a', expiresAt: null })
    store.createApiToken({ id: `tok_revoked_${victim.id}`, userId: victim.id, kind: 'gateway', name: 'old', tokenHash: 'h2', prefix: 'flg_b', expiresAt: null })
    store.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', '2026-01-01T00:00:00.000Z', `tok_revoked_${victim.id}`)
    assert.equal(store.listApiTokens(victim.id).length, 1, 'the console list hides the revoked row')
    // One active job per repository is the schema's rule, so the queued row
    // runs on the repository the account is only a member of: `jobs` is counted
    // by `user_id`, and the breakdown must follow the row it breaks down.
    for (const [status, repoId] of [['succeeded', owned.id], ['running', owned.id], ['queued', foreign.id]] as const) {
      const job = store.createJob({
        id: `job_${status}_${victim.id}`,
        repoId,
        userId: victim.id,
        trigger: 'manual',
        goal: 'g',
        callbackHash: status,
        platformTokenHash: '',
      })
      store.updateJob(job.id, { status })
    }

    const preview = store.purgePreview(victim.id, victim.login)
    assert.equal(preview.counts.repos, 1, 'a membership must not inflate the owned repository count')
    assert.equal(preview.counts.api_tokens, 2, 'a revoked token is still a row the purge deletes')
    assert.equal(preview.counts.jobs, 3, 'the jobs row counts every status')
    assert.ok(preview.breakdown.running + preview.breakdown.queued <= preview.counts.jobs, 'the breakdown cannot exceed the row it breaks down')
    assert.equal(preview.breakdown.running, 1)
    assert.equal(preview.breakdown.queued, 1)
    assert.notEqual(store.userById(victim.id), undefined, 'the preview must write nothing')
  } finally {
    await built.close()
  }
})

test('a purge key with no label is a failure, not a blank row', async () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'victim', status: 'approved' })
    const config = testConfig()
    assert.throws(
      () =>
        adminDeleteUserPage({
          config,
          locale: 'en',
          viewer: { user, csrfToken: 'csrf' },
          user,
          counts: { repos: 1, not_a_purge_table: 1 },
          jobBreakdown: { running: 0, queued: 0 },
          blocked: null,
        }),
      /no label/i,
      'an unlabelled purge key must fail the render instead of printing a blank row',
    )
  } finally {
    store.close()
  }
})

test('the empty-state sentence sums the map, not seven hand-kept fields', async () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'victim', status: 'approved' })
    const config = testConfig()
    const render = (counts: Record<string, number>): string =>
      adminDeleteUserPage({ config, locale: 'en', viewer: { user, csrfToken: 'csrf' }, user, counts, jobBreakdown: { running: 0, queued: 0 }, blocked: null })
    assert.match(render({ repos: 0, jobs: 0 }), /no related rows/i)
    assert.doesNotMatch(render({ repos: 0, jobs: 1 }), /no related rows/i, 'a non-zero key anywhere in the map must clear the empty state')
  } finally {
    store.close()
  }
})
