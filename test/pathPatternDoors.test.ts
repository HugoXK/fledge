// #1601: a path rule that can never match used to be saved without comment at
// both doors — the console settings form (`repo.update`) and the plan approval
// form (`planDecisionOutcome`). The page then showed a rule that never ran and
// the guard reported the change clear. These cases are one test per door: the
// refusal, the redirect it rides, and the row that must stay byte-identical.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, type BuiltApp } from '../src/app.js'
import { Store } from '../src/db.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import { Jobs } from '../src/jobs/service.js'
import { MockRunner } from '../src/jobs/mock.js'
import { managementActor } from '../src/management/actor.js'
import { ManagementService } from '../src/management/service.js'
import { planPacketHash } from '../src/lib/planDecision.js'
import { encryptSecret } from '../src/lib/secrets.js'
import { flashCookie, flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

interface Harness {
  store: Store
  built: BuiltApp
  user: UserRow
  repo: RepoRow
  job: JobRow
  csrf: string
  cookie: string
}

const PLAN_SUMMARY = 'Plan: change one file'
const PLAN_BASE = '1111111111111111111111111111111111111111'
const EVIDENCE = {
  scope: 'src/lib/pathGuard.ts',
  acceptance: 'a rule that can never match is refused at both doors',
  testPlan: 'post both forms',
  testRed: 'the broken tip saved the rule',
  testGreen: 'both doors refuse before writing',
  tests: 'node:test',
  checks: 'npm run check',
  files: 4,
  risk: 'low',
  rollback: 'revert the commit',
}

async function harness(options: { locale?: 'zh' | 'en' } = {}): Promise<Harness> {
  const config = testConfig({ plan: { expiryDays: 7, reminderDays: 2 } })
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'path-pattern-doors', status: 'approved' })
  store.setUserGithubToken(user.id, encryptSecret('gh-user-token', config.tokenEncryptionKey), 'repo')
  const repo = store.createRepo({
    id: 'repo_path_pattern_doors', userId: user.id, owner: 'o', name: 'doors', defaultBranch: 'main',
    tokenEnc: '', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    allowPaths: 'src/', denyPaths: 'docs/',
  })
  const created = store.createJob({
    id: 'job_path_pattern_doors', repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'plan the work',
    callbackHash: 'cb', platformTokenHash: '', kind: 'plan', baseBranch: 'main',
  })
  store.updateJob(created.id, {
    status: 'succeeded', summary: PLAN_SUMMARY, base_sha: PLAN_BASE, finished_at: new Date().toISOString(),
    evidence_json: JSON.stringify(EVIDENCE),
  })
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const session = sessionFor(built, user)
  const cookie = options.locale === undefined ? session.cookie : `${session.cookie}; fledge_lang=${options.locale}`
  return { store, built, user, repo: store.getRepo(repo.id)!, job: store.getJob(created.id)!, csrf: session.csrf, cookie }
}

// #472: the refusal rides the one-shot flash cookie, not the address bar; the
// location keeps only the page. The card's `code` travels as the flash key.
function refusalOf(response: { headers: Record<string, unknown> }): { error?: string; code?: string; location: string } {
  const flash = flashOf(response)?.error
  return {
    error: flash?.text,
    code: flash?.key.split(':')[0],
    location: String(response.headers.location ?? ''),
  }
}

test('#1601 the settings door refuses a rule that can never match and writes nothing', async () => {
  const h = await harness()
  try {
    const response = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/settings`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, repoRole: 'maintainer', denyPaths: 'a/../b', autoMerge: '1', interval: '1440', reviewInterval: '1440' }),
    })
    assert.equal(response.statusCode, 302)
    const { error, code } = refusalOf(response)
    assert.equal(code, 'invalid_path_pattern', 'the code is the one the banner knows, not the generic argument refusal')
    assert.ok(error !== undefined, 'the refusal carries a sentence')
    assert.match(String(error), /路径/u, 'the sentence talks about path rules')
    assert.doesNotMatch(String(error), /请求的内容不完整/u, 'it is not the generic invalid_arguments text')
    const row = h.store.getRepo(h.repo.id)!
    assert.equal(row.allow_paths, 'src/', 'the allow column is byte-identical')
    assert.equal(row.deny_paths, 'docs/', 'the deny column is byte-identical')
    assert.equal(row.auto_merge, 0, 'no other field of the same form was written either')
    assert.equal(h.store.revisionOf('repo', h.repo.id), 1, 'no command committed, so the fence did not move')
  } finally {
    await h.built.close()
  }
})

test('#1601 the settings door speaks English too, and an empty pair still saves', async () => {
  const h = await harness({ locale: 'en' })
  try {
    const refused = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/settings`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, repoRole: 'maintainer', allowPaths: '/', interval: '1440', reviewInterval: '1440' }),
    })
    const { error, code } = refusalOf(refused)
    assert.equal(code, 'invalid_path_pattern')
    assert.match(String(error), /path rule/iu, 'the English sentence is about path rules')

    const saved = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/settings`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, repoRole: 'maintainer', allowPaths: '', denyPaths: '', autoMerge: '1', interval: '1440', reviewInterval: '1440' }),
    })
    assert.equal(saved.statusCode, 302)
    assert.equal(refusalOf(saved).error, undefined, 'two empty path fields never block the ordinary settings form')
    const row = h.store.getRepo(h.repo.id)!
    assert.equal(row.allow_paths, '')
    assert.equal(row.deny_paths, '')
    assert.equal(row.auto_merge, 1, 'the other field in the same submit was written')
  } finally {
    await h.built.close()
  }
})

test('#1601 the plan door refuses a rule that can never match and records no decision', async () => {
  const h = await harness()
  try {
    const planHash = planPacketHash({ summary: h.job.summary, evidenceJson: h.job.evidence_json, baseSha: h.job.base_sha })
    const response = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/jobs/${h.job.id}/approve-plan`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, planHash, allowPaths: 'src/', denyPaths: '/' }),
    })
    assert.equal(response.statusCode, 302)
    const { error, code } = refusalOf(response)
    assert.equal(code, 'PLAN_PATH_PATTERN_INVALID', 'the refusal has its own name, not a generic plan code')
    assert.ok(error !== undefined)
    assert.match(String(error), /路径/u, 'the plan sentence talks about path rules')
    const row = h.store.getJob(h.job.id)!
    assert.equal(row.plan_approved_at, null, 'nothing is written')
    assert.equal(row.plan_hash, null)
    assert.equal(row.plan_allow_paths, null)
    assert.equal(row.plan_deny_paths, null)
    assert.equal(h.store.listAudit(200).filter((entry) => entry.action === 'job.plan_approved').length, 0, 'no audit row claims the approval')
  } finally {
    await h.built.close()
  }
})

test('#1601 the plan door speaks English too, and an empty pair still approves', async () => {
  const h = await harness({ locale: 'en' })
  try {
    const planHash = planPacketHash({ summary: h.job.summary, evidenceJson: h.job.evidence_json, baseSha: h.job.base_sha })
    const refused = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/jobs/${h.job.id}/approve-plan`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, planHash, allowPaths: 'src/', denyPaths: '.' }),
    })
    const { error, code } = refusalOf(refused)
    assert.equal(code, 'PLAN_PATH_PATTERN_INVALID')
    assert.match(String(error), /path rule/iu, 'the English sentence is about path rules')

    const approved = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/jobs/${h.job.id}/approve-plan`,
      headers: { cookie: h.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: h.csrf, planHash, allowPaths: '', denyPaths: '' }),
    })
    assert.equal(approved.statusCode, 302)
    assert.equal(refusalOf(approved).error, undefined, 'two empty path fields are "no patterns", not a refusal')
    const row = h.store.getJob(h.job.id)!
    assert.notEqual(row.plan_approved_at, null)
    assert.equal(row.plan_allow_paths, null)
    assert.equal(row.plan_deny_paths, null)
    assert.equal(flashCookie(approved) !== undefined, true, 'the success notice rides the flash')
  } finally {
    await h.built.close()
  }
})

test('#1601 the settings command names the field and the pattern it refused', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'path-pattern-command', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_path_pattern_command', userId: user.id, owner: 'o', name: 'command', defaultBranch: 'main',
    tokenEnc: encryptSecret('gh-token', config.tokenEncryptionKey), permission: 'admin', repoRole: 'maintainer',
    goal: '', autoIterate: false, intervalMinutes: 1440, allowPaths: 'src/', denyPaths: 'docs/',
  })
  const service = new ManagementService(store, new Jobs(store, config, { name: 'noop', async run() { return { status: 'running' as const } } }, new MemoryMailer()))
  try {
    const outcome = await service.run(managementActor({ userId: user.id, repo, channel: 'web', requestId: 'req-path-pattern' }), {
      operation: 'repo.update',
      target: { projectId: repo.id },
      arguments: { allowPaths: 'src/', denyPaths: 'a/../b' },
      expectedRevision: 1,
      idempotencyKey: 'key-path-pattern',
    })
    assert.equal(outcome.ok, false, 'the command refuses before its receipt commits')
    if (outcome.ok) return
    assert.equal(outcome.code, 'invalid_path_pattern')
    assert.match(outcome.message, /denyPaths/, 'the message names the field')
    assert.match(outcome.message, /a\/\.\.\/b/, 'the message echoes the offending pattern')
    const row = store.getRepo(repo.id)!
    assert.equal(row.allow_paths, 'src/')
    assert.equal(row.deny_paths, 'docs/', 'the refused value never reaches the column')
    assert.equal(store.revisionOf('repo', repo.id), 1, 'the fence did not move')
  } finally {
    store.close()
  }
})
