import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig, verifiedCredential } from './helpers.js'

// #105 slice 1: a repository row belongs to its connection owner, but the
// product shares its read path with the members of that repository. The role
// vocabulary is the one the capability model already resolves, so a viewer
// reads and does nothing else, a developer works and cannot change the merge
// policy, and a revoked member falls back to the same 404 as a stranger.

async function harness() {
  const config = testConfig({ githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: '/tmp/fake.pem', webhookSecret: 'secret', useUserToken: false } })
  const store = new Store(':memory:')
  const runner = { name: 'capture', async run() { return { status: 'running' as const } } }
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner, startScheduler: false })
  const owner = makeUser(store, { login: 'owner105', status: 'approved' })
  const member = makeUser(store, { login: 'member105', status: 'approved' })
  const viewer = makeUser(store, { login: 'viewer105', status: 'approved' })
  const stranger = makeUser(store, { login: 'stranger105', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo105',
    userId: owner.id,
    owner: 'HugoXK',
    name: 'shared105',
    defaultBranch: 'main',
    tokenEnc: '',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: 'keep this goal',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  return { config, store, built, owner, member, viewer, stranger, repo }
}

test('member rows accept only the capability roles and revoking removes access', async () => {
  const store = new Store(':memory:')
  const owner = makeUser(store, { login: 'owner-rows' })
  const other = makeUser(store, { login: 'member-rows' })
  const repo = store.createRepo({
    id: 'repo-rows',
    userId: owner.id,
    owner: 'HugoXK',
    name: 'rows',
    defaultBranch: 'main',
    tokenEnc: '',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })

  assert.equal(store.addRepoMember({ repoId: repo.id, userId: other.id, role: 'admin', grantedBy: owner.id }), undefined)
  const created = store.addRepoMember({ repoId: repo.id, userId: other.id, role: 'viewer', grantedBy: owner.id })
  assert.equal(created?.role, 'viewer')
  assert.equal(store.memberRoleFor(repo.id, other.id), 'viewer')

  // The same pair added again is a role change, not a duplicate row or a crash.
  assert.equal(store.addRepoMember({ repoId: repo.id, userId: other.id, role: 'developer', grantedBy: owner.id })?.role, 'developer')
  assert.equal(store.listRepoMembers(repo.id).filter((row) => row.user_id === other.id).length, 1)
  assert.equal(store.setRepoMemberRole(repo.id, other.id, 'viewer'), true)
  assert.equal(store.memberRoleFor(repo.id, other.id), 'viewer')
  assert.equal(store.setRepoMemberRole(repo.id, other.id, 'admin'), false)
  assert.equal(store.memberRoleFor(repo.id, other.id), 'viewer')

  // The connection owner is the maintainer of last resort and cannot be removed.
  assert.equal(store.removeRepoMember(repo.id, owner.id), false)
  assert.equal(store.removeRepoMember(repo.id, other.id), true)
  assert.equal(store.memberRoleFor(repo.id, other.id), null)
  // The repository was created with its owner's backfilled maintainer row
  // (`system:identity`), and that is the only member left after the revoke.
  assert.deepEqual(store.listRepoMembers(repo.id).map((row) => [row.user_id, row.role]), [[owner.id, 'maintainer']])
  await Promise.resolve()
})

test('an active member reads the shared repository and a stranger does not', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const memberSession = sessionFor(h.built, h.member)
    const strangerSession = sessionFor(h.built, h.stranger)

    const memberDashboard = await h.built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie: memberSession.cookie } })
    assert.equal(memberDashboard.statusCode, 200)
    assert.match(memberDashboard.body, /shared105/)

    const memberRepo = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}`, headers: { cookie: memberSession.cookie } })
    assert.equal(memberRepo.statusCode, 200)

    const strangerDashboard = await h.built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie: strangerSession.cookie } })
    assert.equal(strangerDashboard.statusCode, 200)
    assert.doesNotMatch(strangerDashboard.body, /shared105/)

    const strangerRepo = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}`, headers: { cookie: strangerSession.cookie } })
    assert.equal(strangerRepo.statusCode, 404)
  } finally {
    await h.built.close()
  }
})

test('a viewer member reads but cannot write', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.viewer.id, role: 'viewer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.viewer)
    const read = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}`, headers: { cookie: session.cookie } })
    assert.equal(read.statusCode, 200)

    const write = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/work`,
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: formBody({ title: 'viewer should not create this', csrf: session.csrf }),
    })
    assert.equal(write.statusCode, 403)
    assert.equal(h.store.listWorkItems(h.repo.id).length, 0)
  } finally {
    await h.built.close()
  }
})

test('a developer member writes work but cannot change repository settings', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)

    const created = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/work`,
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: formBody({ title: 'member work item', csrf: session.csrf }),
    })
    assert.equal(created.statusCode, 302)
    assert.deepEqual(h.store.listWorkItems(h.repo.id).map((item) => item.title), ['member work item'])

    const settings = await h.built.app.inject({
      method: 'POST',
      url: `/repos/${h.repo.id}/settings`,
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: formBody({ goal: 'a developer must not rewrite this', csrf: session.csrf }),
    })
    assert.equal(settings.statusCode, 403)
    assert.equal(h.store.getRepo(h.repo.id)?.goal, 'keep this goal')
  } finally {
    await h.built.close()
  }
})

test('a revoked member loses the repository again', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    assert.equal(h.store.removeRepoMember(h.repo.id, h.member.id), true)
    const session = sessionFor(h.built, h.member)
    const page = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}`, headers: { cookie: session.cookie } })
    assert.equal(page.statusCode, 404)
    const dashboard = await h.built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie: session.cookie } })
    assert.equal(dashboard.statusCode, 200)
    assert.doesNotMatch(dashboard.body, /shared105/)
  } finally {
    await h.built.close()
  }
})

// #105 review (5914605525): slice 1 handed a developer member every route that
// `ownedRepo` let through with `mutating` only. Those routes write the same
// columns as the settings form and can clear `auto_merge`/`reviewer_enabled` or
// destroy the connection, so they carry the settings rule now: maintainer.
// The refusal is the guard's, which answers before the body is read — a
// malformed release body still gets 403 rather than a body-validation redirect.
async function postForm(built: Awaited<ReturnType<typeof harness>>['built'], session: { cookie: string; csrf: string }, url: string, payload: Record<string, string>) {
  return built.app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session.cookie, 'x-csrf-token': session.csrf },
    payload: formBody({ ...payload, csrf: session.csrf }),
  })
}

test('a developer member cannot change the repository role', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    assert.equal(h.store.getRepo(h.repo.id)?.repo_role, 'maintainer')
    const session = sessionFor(h.built, h.member)
    // `role` writes the same column as settings, and demoting clears
    // `auto_merge`; a developer holding it could turn auto-merge off.
    const demote = await postForm(h.built, session, `/repos/${h.repo.id}/role`, { role: 'developer' })
    assert.equal(demote.statusCode, 403)
    assert.equal(h.store.getRepo(h.repo.id)?.repo_role, 'maintainer')

    // The maintainer keeps the route; the guard is not a blanket refusal.
    const ownerSession = sessionFor(h.built, h.owner)
    const ownerDemote = await postForm(h.built, ownerSession, `/repos/${h.repo.id}/role`, { role: 'developer' })
    assert.equal(ownerDemote.statusCode, 302)
    assert.equal(h.store.getRepo(h.repo.id)?.repo_role, 'developer')
  } finally {
    await h.built.close()
  }
})

test('a developer member cannot delete the repository', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)
    const refused = await postForm(h.built, session, `/repos/${h.repo.id}/delete`, { confirmName: 'shared105' })
    assert.equal(refused.statusCode, 403)
    assert.notEqual(h.store.getRepo(h.repo.id), undefined)
    assert.equal(h.store.memberRoleFor(h.repo.id, h.member.id), 'developer')
  } finally {
    await h.built.close()
  }
})

test('a developer member cannot publish a release', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)
    // Malformed first: the guard answers before the SHA and confirmation are
    // parsed, so the refusal is a permission answer and not a body complaint.
    const malformed = await postForm(h.built, session, `/repos/${h.repo.id}/release`, { version: '9.9.9', sha: 'abc123', confirm: '1' })
    assert.equal(malformed.statusCode, 403)
    // A well-formed body is refused for the same reason.
    const wellFormed = await postForm(h.built, session, `/repos/${h.repo.id}/release`, { version: '9.9.9', sha: 'a'.repeat(40), confirm: '1' })
    assert.equal(wellFormed.statusCode, 403)
    assert.equal(h.store.releaseByTag(h.repo.id, 'v9.9.9'), undefined)
  } finally {
    await h.built.close()
  }
})

test('a developer member cannot stop, disable or restart the repository workspace', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)
    for (const [url, payload] of [
      [`/repos/${h.repo.id}/instance`, {}],
      [`/repos/${h.repo.id}/instance/stop`, {}],
      [`/repos/${h.repo.id}/models/apply`, {}],
      [`/repos/${h.repo.id}/disable`, {}],
      [`/repos/${h.repo.id}/enable`, {}],
    ] as const) {
      const refused = await postForm(h.built, session, url, payload)
      assert.equal(refused.statusCode, 403, `${url} must refuse a developer member`)
    }
    assert.equal(h.store.getRepo(h.repo.id)?.enabled, h.repo.enabled)
  } finally {
    await h.built.close()
  }
})

test('a developer member starts work through the same rule as plan and triage', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)
    // `/run` was the only member-facing start still reading `repo.user_id`; the
    // four converted routes accept a member, so `/run` answers on the repository
    // page instead of the 404 a stranger gets.
    const started = await postForm(h.built, session, `/repos/${h.repo.id}/run`, {})
    assert.equal(started.statusCode, 302)
    // The banner rides a one-shot flash cookie (#472), so a queued start lands
    // on the bare repository page with the message in the cookie, not the query.
    assert.equal(String(started.headers.location), `/repos/${h.repo.id}`)
    assert.match(String(started.headers['set-cookie']), /fledge_flash=/)
  } finally {
    await h.built.close()
  }
})

// #903: Run now is work, and work is a member role, not the repository's
// upstream declaration. `repo_role` is NULL on a repository connected today, so
// a guard that reads it locks out the person who connected the repository; the
// same guard lets a developer in only when the field happens to say
// `maintainer`. The role `ownedRepo` already resolves is the one that decides,
// and a viewer never sees the control at all.
function seedRunnable(h: Awaited<ReturnType<typeof harness>>, id: string, repoRole?: 'maintainer' | 'developer'): string {
  const repo = h.store.createRepo({
    id,
    userId: h.owner.id,
    owner: 'HugoXK',
    name: id,
    defaultBranch: 'main',
    tokenEnc: '',
    permission: 'admin',
    ...(repoRole === undefined ? {} : { repoRole }),
    goal: 'fix it',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  h.store.saveSchedule({ id: `sch_${id}`, repoId: repo.id, kind: 'interval', everyMs: 3_600_000 })
  h.store.createWorkItem({
    id: `work_${id}`,
    repoId: repo.id,
    userId: h.owner.id,
    title: 'fix it',
    issueUrl: `https://github.com/HugoXK/${id}/issues/1`,
    state: 'triaged',
  })
  return repo.id
}

test('the owner runs the schedule now on a repository whose role was never chosen', async () => {
  const h = await harness()
  try {
    // `POST /repos` stores `repoRole ?? null`, so this is the row the product
    // creates, not a hand-made edge case.
    const repoId = seedRunnable(h, 'repo903null')
    const res = await postForm(h.built, sessionFor(h.built, h.owner), `/repos/${repoId}/schedule/run-now`, { command_key: 'cmd-owner-1' })
    assert.equal(res.statusCode, 302)
    assert.match(String(res.headers.location), /[?&]ran=/, `the owner must start a run, not be refused: ${String(res.headers.location)}`)
    assert.equal(h.store.listJobsForRepo(repoId).length, 1)
  } finally {
    await h.built.close()
  }
})

test('a developer member runs the schedule now whatever the repository role says', async () => {
  const h = await harness()
  try {
    const repoId = seedRunnable(h, 'repo903dev', 'developer')
    h.store.addRepoMember({ repoId, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const res = await postForm(h.built, sessionFor(h.built, h.member), `/repos/${repoId}/schedule/run-now`, { command_key: 'cmd-dev-1' })
    assert.equal(res.statusCode, 302)
    assert.match(String(res.headers.location), /[?&]ran=/, `a developer member runs work: ${String(res.headers.location)}`)
    assert.equal(h.store.listJobsForRepo(repoId).length, 1)
  } finally {
    await h.built.close()
  }
})

test('a maintainer member runs the schedule now on a repository whose upstream role is developer', async () => {
  const h = await harness()
  try {
    const repoId = seedRunnable(h, 'repo903maint', 'developer')
    h.store.addRepoMember({ repoId, userId: h.member.id, role: 'maintainer', grantedBy: h.owner.id })
    const res = await postForm(h.built, sessionFor(h.built, h.member), `/repos/${repoId}/schedule/run-now`, { command_key: 'cmd-maint-1' })
    assert.equal(res.statusCode, 302)
    assert.match(String(res.headers.location), /[?&]ran=/, `a maintainer member is never refused: ${String(res.headers.location)}`)
    assert.equal(h.store.listJobsForRepo(repoId).length, 1)
  } finally {
    await h.built.close()
  }
})

test('a viewer member sees no Run now control and a hand-made post starts nothing', async () => {
  const h = await harness()
  try {
    const repoId = seedRunnable(h, 'repo903viewer', 'developer')
    h.store.addRepoMember({ repoId, userId: h.viewer.id, role: 'viewer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.viewer)
    const page = await h.built.app.inject({ method: 'GET', url: `/repos/${repoId}/schedule`, headers: { cookie: session.cookie } })
    assert.equal(page.statusCode, 200)
    assert.doesNotMatch(page.body, new RegExp(`action="/repos/${repoId}/schedule/run-now"`), 'a viewer is never shown a control that refuses them')
    assert.match(page.body, /Run now|立即运行/, 'the page still names the control the role unlocks')
    const refused = await postForm(h.built, session, `/repos/${repoId}/schedule/run-now`, { command_key: 'cmd-viewer-1' })
    assert.equal(refused.statusCode, 403)
    assert.equal(h.store.listJobsForRepo(repoId).length, 0)
  } finally {
    await h.built.close()
  }
})

// #1914: these maintainer routes read the connection's `repo_role` instead of
// the role `ownedRepo` resolved for the acting member. A developer member of a
// declared-maintainer repository was let through, and the connection owner of a
// repository without a recorded upstream role was refused. The actor's role is
// the permission boundary; `repo_role` describes upstream access only.
test('a developer member cannot edit rule overrides on a declared-maintainer connection', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    h.store.upsertRepoRuleOverride({ repoId: h.repo.id, path: '.fledge/rules.md', content: '# Owner\n', updatedBy: h.owner.id, expectedRevision: 0 })
    const session = sessionFor(h.built, h.member)

    const read = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}/rules`, headers: { cookie: session.cookie } })
    assert.equal(read.statusCode, 403)

    const write = await postForm(h.built, session, `/repos/${h.repo.id}/rules`, { path: '.fledge/review.md', content: 'x', expected_revision: '0' })
    assert.equal(write.statusCode, 403)
    assert.equal(h.store.getRepoRuleOverride(h.repo.id, '.fledge/review.md'), undefined, 'a developer member wrote a rule override')

    const clear = await postForm(h.built, session, `/repos/${h.repo.id}/rules/delete`, { path: '.fledge/rules.md', expected_revision: '1' })
    assert.equal(clear.statusCode, 403)
    assert.equal(h.store.getRepoRuleOverride(h.repo.id, '.fledge/rules.md')?.content, '# Owner\n', 'a developer member cleared a rule override')
  } finally {
    await h.built.close()
  }
})

test('a developer member cannot freeze the strategy on a declared-maintainer connection', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)
    const refused = await postForm(h.built, session, `/repos/${h.repo.id}/strategy`, { base: '0', confirm: '1' })
    assert.equal(refused.statusCode, 302)
    assert.match(flashOf(refused)?.error?.text ?? '', /Only a maintainer of the upstream repository can freeze a strategy/)
    assert.equal(h.store.strategyPointers(h.repo.id).candidate, null, 'a developer member froze a strategy candidate')
    assert.equal(h.store.strategyBundle(h.repo.id, 1), undefined)
  } finally {
    await h.built.close()
  }
})

test('a developer member cannot dismiss or fix a security finding on a declared-maintainer connection', async () => {
  const h = await harness()
  try {
    h.store.addRepoMember({ repoId: h.repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const dismissId = 'js/x src/a.ts:1'
    const fixId = 'js/x src/b.ts:2'
    h.store.writeSecurityFindings(h.repo.id, [
      { id: dismissId, state: 'open', firstSeenJob: 'job-1', lastSeenJob: 'job-1', reason: null, dismissedInJob: null },
      { id: fixId, state: 'open', firstSeenJob: 'job-1', lastSeenJob: 'job-1', reason: null, dismissedInJob: null },
    ])
    const session = sessionFor(h.built, h.member)

    const dismissed = await postForm(h.built, session, `/repos/${h.repo.id}/security-findings/${encodeURIComponent(dismissId)}/dismiss`, { reason: 'false positive' })
    assert.equal(dismissed.statusCode, 302)
    assert.match(flashOf(dismissed)?.error?.text ?? '', /只有 maintainer 可以处理安全发现|Only a maintainer can act on a security finding/)
    assert.equal(h.store.getSecurityFinding(h.repo.id, dismissId)?.state, 'open', 'a developer member dismissed a finding')

    const fixed = await postForm(h.built, session, `/repos/${h.repo.id}/security-findings/${encodeURIComponent(fixId)}/fix`, { evidence: 'removed the sink' })
    assert.equal(fixed.statusCode, 302)
    assert.match(flashOf(fixed)?.error?.text ?? '', /只有 maintainer 可以处理安全发现|Only a maintainer can act on a security finding/)
    assert.equal(h.store.getSecurityFinding(h.repo.id, fixId)?.state, 'open', 'a developer member marked a finding fixed')
  } finally {
    await h.built.close()
  }
})

test('the owner keeps rule, finding and strategy controls when repo_role is unset', async () => {
  const h = await harness()
  try {
    h.store.updateRepo(h.repo.id, { repo_role: null })
    const dismissId = 'js/x src/a.ts:1'
    const fixId = 'js/x src/b.ts:2'
    h.store.writeSecurityFindings(h.repo.id, [
      { id: dismissId, state: 'open', firstSeenJob: 'job-1', lastSeenJob: 'job-1', reason: null, dismissedInJob: null },
      { id: fixId, state: 'open', firstSeenJob: 'job-1', lastSeenJob: 'job-1', reason: null, dismissedInJob: null },
    ])
    const session = sessionFor(h.built, h.owner)

    const rules = await h.built.app.inject({ method: 'GET', url: `/repos/${h.repo.id}/rules`, headers: { cookie: session.cookie } })
    assert.equal(rules.statusCode, 200, 'the connection owner was refused the rules page without a recorded repo_role')

    const dismissed = await postForm(h.built, session, `/repos/${h.repo.id}/security-findings/${encodeURIComponent(dismissId)}/dismiss`, { reason: 'accepted risk' })
    assert.equal(dismissed.statusCode, 302)
    assert.equal(flashOf(dismissed)?.error, undefined, flashOf(dismissed)?.error?.text)
    assert.equal(h.store.getSecurityFinding(h.repo.id, dismissId)?.state, 'dismissed')

    const fixed = await postForm(h.built, session, `/repos/${h.repo.id}/security-findings/${encodeURIComponent(fixId)}/fix`, { evidence: 'removed the sink' })
    assert.equal(fixed.statusCode, 302)
    assert.equal(flashOf(fixed)?.error, undefined, flashOf(fixed)?.error?.text)
    assert.equal(h.store.getSecurityFinding(h.repo.id, fixId)?.state, 'fixed')

    const frozen = await postForm(h.built, session, `/repos/${h.repo.id}/strategy`, { base: '0', confirm: '1' })
    assert.equal(frozen.statusCode, 302)
    assert.equal(flashOf(frozen)?.error, undefined, flashOf(frozen)?.error?.text)
    assert.equal(h.store.strategyPointers(h.repo.id).candidate?.version, 1)
  } finally {
    await h.built.close()
  }
})

// ---------------------------------------------------------------------------
// #1924 / #1925 / #1926: the role `ownedRepo` resolves for the acting member is
// the permission boundary for job, plan and work actions. `repo.repo_role`
// records the connection's upstream role only; it is NULL on every repository
// connected since the backfill migration. A developer member of a declared
// maintainer repository must not inherit maintainer actions, and the connection
// owner (or a maintainer member) of a repository whose role was never chosen
// must still be able to act.
// ---------------------------------------------------------------------------

function plainRepo(
  h: Awaited<ReturnType<typeof harness>>,
  id: string,
  options: { repoRole?: 'maintainer' | 'developer' | null; canReview?: boolean } = {},
) {
  const repo = h.store.createRepo({
    id,
    userId: h.owner.id,
    owner: 'HugoXK',
    name: id,
    defaultBranch: 'main',
    tokenEnc: '',
    permission: 'admin',
    repoRole: options.repoRole === undefined ? null : options.repoRole,
    roleCheckedAt: new Date().toISOString(),
    goal: 'fix it',
    autoIterate: false,
    intervalMinutes: 1440,
    canReview: options.canReview ?? true,
    reviewerEnabled: options.canReview ?? true,
  })
  verifiedCredential(h.built.jobs, repo.id)
  return repo
}

function succeededJob(h: Awaited<ReturnType<typeof harness>>, repoId: string, id: string, kind = 'iterate', extra: { priority?: number } = {}) {
  h.store.createJob({ id, repoId, userId: h.owner.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '', kind, priority: extra.priority ?? 10 })
  h.store.updateJob(id, { status: 'succeeded', finished_at: new Date().toISOString() })
  return h.store.getJob(id)!
}

// The capture runner returns `running`, and the shared harness caps active jobs
// across the process at two. After a test has asserted on the job it queued,
// settle it so the next route in the same harness is not refused JOB_LIMIT.
function settleJobs(h: Awaited<ReturnType<typeof harness>>, repoId: string) {
  for (const job of h.store.listJobsForRepo(repoId, 50)) {
    if (job.status === 'queued' || job.status === 'running') {
      h.store.updateJob(job.id, { status: 'succeeded', finished_at: new Date().toISOString() })
      h.store.releaseJobLease(job.id)
    }
  }
}

function planJob(h: Awaited<ReturnType<typeof harness>>, repoId: string, id: string, extra: { workItemId?: string; approved?: boolean } = {}) {
  h.store.createJob({
    id,
    repoId,
    userId: h.owner.id,
    trigger: 'manual',
    goal: 'plan the change',
    callbackHash: 'cb',
    platformTokenHash: '',
    kind: 'plan',
    priority: 10,
    ...(extra.workItemId === undefined ? {} : { workItemId: extra.workItemId }),
  })
  h.store.updateJob(id, {
    status: 'succeeded',
    finished_at: new Date().toISOString(),
    evidence_json: JSON.stringify({ scope: 'one file', acceptance: ['test passes'], testPlan: 'unit', rollback: 'revert' }),
    ...(extra.approved === true ? { plan_approved_at: new Date().toISOString(), plan_approved_by: h.owner.id } : {}),
  })
  return h.store.getJob(id)!
}

test('#1924 the connection owner starts all four web jobs on a repository whose repo_role was never chosen', async () => {
  const h = await harness()
  try {
    const session = sessionFor(h.built, h.owner)
    const routes: Array<['run' | 'plan' | 'triage' | 'review', string]> = [
      ['run', 'iterate'],
      ['plan', 'plan'],
      ['triage', 'triage'],
      ['review', 'review'],
    ]
    for (const [route, kind] of routes) {
      const repo = plainRepo(h, `repo1924-${route}`)
      const res = await postForm(h.built, session, `/repos/${repo.id}/${route}`, {})
      assert.equal(res.statusCode, 302)
      assert.equal(flashOf(res)?.error, undefined, `${route} was refused: ${flashOf(res)?.error?.key ?? ''}`)
      const jobs = h.store.listJobsForRepo(repo.id, 10)
      assert.equal(jobs.length, 1, `${route} queued exactly one job`)
      assert.equal(jobs[0]?.kind, kind, `${route} queued the ${kind} kind`)
      settleJobs(h, repo.id)
    }
  } finally {
    await h.built.close()
  }
})

test('#1924 a developer member starts work and cannot start a review on a repo_role-less repository', async () => {
  const h = await harness()
  try {
    const repo = plainRepo(h, 'repo1924-dev')
    h.store.addRepoMember({ repoId: repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const session = sessionFor(h.built, h.member)

    const run = await postForm(h.built, session, `/repos/${repo.id}/run`, {})
    assert.equal(run.statusCode, 302)
    assert.equal(flashOf(run)?.error, undefined, `developer /run was refused: ${flashOf(run)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(repo.id, 10).filter((job) => job.kind === 'iterate').length, 1)
    const first = h.store.listJobsForRepo(repo.id, 10)[0]!
    h.store.updateJob(first.id, { status: 'succeeded', finished_at: new Date().toISOString() })

    const review = await postForm(h.built, session, `/repos/${repo.id}/review`, {})
    assert.equal(review.statusCode, 302)
    assert.match(flashOf(review)?.error?.key ?? '', /^ROLE_FORBIDDEN:/, `developer /review must be ROLE_FORBIDDEN: ${flashOf(review)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(repo.id, 10).filter((job) => job.kind === 'review').length, 0, 'no review job was queued for the developer')
  } finally {
    await h.built.close()
  }
})

test('#1924 a viewer member on a repo_role-less repository is still refused with 403', async () => {
  const h = await harness()
  try {
    const repo = plainRepo(h, 'repo1924-viewer')
    h.store.addRepoMember({ repoId: repo.id, userId: h.viewer.id, role: 'viewer', grantedBy: h.owner.id })
    const res = await postForm(h.built, sessionFor(h.built, h.viewer), `/repos/${repo.id}/run`, {})
    assert.equal(res.statusCode, 403)
    assert.equal(h.store.listJobsForRepo(repo.id, 10).length, 0)
  } finally {
    await h.built.close()
  }
})

test('#1925 review authorization follows the acting member role in both directions', async () => {
  const h = await harness()
  try {
    // A developer member of a declared-maintainer connection is refused.
    const declared = plainRepo(h, 'repo1925-declared', { repoRole: 'maintainer' })
    h.store.addRepoMember({ repoId: declared.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const refused = await postForm(h.built, sessionFor(h.built, h.member), `/repos/${declared.id}/review`, {})
    assert.equal(refused.statusCode, 302)
    assert.match(flashOf(refused)?.error?.key ?? '', /^ROLE_FORBIDDEN:/, `developer member /review must be ROLE_FORBIDDEN: ${flashOf(refused)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(declared.id, 10).filter((job) => job.kind === 'review').length, 0)
    settleJobs(h, declared.id)

    // The connection owner of a repo_role-less repository may run the review.
    const unset = plainRepo(h, 'repo1925-unset', { repoRole: null })
    const ownerRun = await postForm(h.built, sessionFor(h.built, h.owner), `/repos/${unset.id}/review`, {})
    assert.equal(ownerRun.statusCode, 302)
    assert.equal(flashOf(ownerRun)?.error, undefined, `owner /review was refused: ${flashOf(ownerRun)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(unset.id, 10).filter((job) => job.kind === 'review').length, 1)
    settleJobs(h, unset.id)

    // A maintainer member of a repository declared developer may run the review.
    const developerUpstream = plainRepo(h, 'repo1925-devupstream', { repoRole: 'developer' })
    h.store.addRepoMember({ repoId: developerUpstream.id, userId: h.member.id, role: 'maintainer', grantedBy: h.owner.id })
    const memberRun = await postForm(h.built, sessionFor(h.built, h.member), `/repos/${developerUpstream.id}/review`, {})
    assert.equal(memberRun.statusCode, 302)
    assert.equal(flashOf(memberRun)?.error, undefined, `maintainer member /review was refused: ${flashOf(memberRun)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(developerUpstream.id, 10).filter((job) => job.kind === 'review').length, 1)
    settleJobs(h, developerUpstream.id)
  } finally {
    await h.built.close()
  }
})

test('#1925 a developer member cannot retry a failed maintainer-started review job', async () => {
  const h = await harness()
  try {
    const repo = plainRepo(h, 'repo1925-review-retry', { repoRole: null })
    h.store.addRepoMember({ repoId: repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const ownerSession = sessionFor(h.built, h.owner)
    const memberSession = sessionFor(h.built, h.member)

    const started = await postForm(h.built, ownerSession, `/repos/${repo.id}/review`, {})
    assert.equal(started.statusCode, 302)
    assert.equal(flashOf(started)?.error, undefined, `owner /review was refused: ${flashOf(started)?.error?.key ?? ''}`)
    const review = h.store.listJobsForRepo(repo.id, 10).find((job) => job.kind === 'review')
    assert.ok(review !== undefined, 'the owner started a review job')
    assert.equal(review.actor_role, 'maintainer')
    h.store.updateJob(review.id, { status: 'failed', error: 'bridge error', finished_at: new Date().toISOString() })

    const reviewCount = () => h.store.listJobsForRepo(repo.id, 20).filter((job) => job.kind === 'review').length
    const before = reviewCount()
    assert.equal(before, 1)
    const retry = await postForm(h.built, memberSession, `/repos/${repo.id}/jobs/${review.id}/retry`, {})
    assert.equal(retry.statusCode, 302)
    assert.match(flashOf(retry)?.error?.key ?? '', /^ROLE_FORBIDDEN:/, `developer retry of a review job must be ROLE_FORBIDDEN: ${flashOf(retry)?.error?.key ?? ''}`)
    assert.equal(reviewCount(), before, 'the developer retry created no review job')
    assert.equal(h.store.getJob(review.id)?.status, 'failed', 'the failed review job is left for a maintainer')

    // The maintainer can still retry the same job.
    const ownerRetry = await postForm(h.built, ownerSession, `/repos/${repo.id}/jobs/${review.id}/retry`, {})
    assert.equal(ownerRetry.statusCode, 302)
    assert.equal(flashOf(ownerRetry)?.error, undefined, `owner retry of a review job was refused: ${flashOf(ownerRetry)?.error?.key ?? ''}`)
    assert.equal(reviewCount(), before + 1, 'the owner retry queued one review job')
  } finally {
    await h.built.close()
  }
})

test('#1925 a developer member cannot resume a paused maintainer-started review job', async () => {
  const h = await harness()
  try {
    const repo = plainRepo(h, 'repo1925-review-resume', { repoRole: null })
    h.store.addRepoMember({ repoId: repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
    const ownerSession = sessionFor(h.built, h.owner)
    const memberSession = sessionFor(h.built, h.member)

    const started = await postForm(h.built, ownerSession, `/repos/${repo.id}/review`, {})
    assert.equal(started.statusCode, 302)
    assert.equal(flashOf(started)?.error, undefined, `owner /review was refused: ${flashOf(started)?.error?.key ?? ''}`)
    const review = h.store.listJobsForRepo(repo.id, 10).find((job) => job.kind === 'review')
    assert.ok(review !== undefined, 'the owner started a review job')
    assert.equal(review.actor_role, 'maintainer')
    h.store.updateJob(review.id, { status: 'paused', error: 'paused for a deploy' })

    const reviewCount = () => h.store.listJobsForRepo(repo.id, 20).filter((job) => job.kind === 'review').length
    const before = reviewCount()
    assert.equal(before, 1)
    const resume = await postForm(h.built, memberSession, `/repos/${repo.id}/jobs/${review.id}/resume`, {})
    assert.equal(resume.statusCode, 302)
    assert.match(flashOf(resume)?.error?.key ?? '', /^ROLE_FORBIDDEN:/, `developer resume of a review job must be ROLE_FORBIDDEN: ${flashOf(resume)?.error?.key ?? ''}`)
    assert.equal(reviewCount(), before, 'the developer resume created no review job')
    assert.equal(h.store.getJob(review.id)?.status, 'paused', 'the paused review job is left for a maintainer')

    const ownerResume = await postForm(h.built, ownerSession, `/repos/${repo.id}/jobs/${review.id}/resume`, {})
    assert.equal(ownerResume.statusCode, 302)
    assert.equal(flashOf(ownerResume)?.error, undefined, `owner resume of a review job was refused: ${flashOf(ownerResume)?.error?.key ?? ''}`)
    assert.equal(reviewCount(), before + 1, 'the owner resume queued one review job')
  } finally {
    await h.built.close()
  }
})

test('#1926 a developer member cannot take maintainer-only plan, acknowledgement or state actions', async () => {
  const h = await harness()
  const repo = plainRepo(h, 'repo1926-dev-deny', { repoRole: 'maintainer' })
  h.store.addRepoMember({ repoId: repo.id, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })
  const session = sessionFor(h.built, h.member)
  const original = h.built.jobs.recheck
  h.built.jobs.recheck = async () => ({ ok: true })
  try {
    // ack-rule-change
    const ackJob = succeededJob(h, repo.id, 'job1926-ack')
    h.store.updateJob(ackJob.id, {
      pr_url: 'https://github.com/HugoXK/repo1926-dev-deny/pull/1',
      verification_json: JSON.stringify({
        ok: true,
        checkedAt: '2026-01-01T00:00:00.000Z',
        sha: 'abc',
        prState: 'open',
        draft: false,
        mergeableState: 'clean',
        checks: { total: 0, green: 0, failing: [], pending: [] },
        combinedStatus: 'success',
        reviews: { changesRequested: false, approvals: 0 },
        testEvidence: { state: 'unverified', claimed: false, greenChecks: [], failingChecks: [], quarantinedChecks: [] },
        reasons: [],
        ruleChange: { paths: ['src/a.ts'], acknowledged: false },
      }),
    })
    const ack = await postForm(h.built, session, `/repos/${repo.id}/jobs/${ackJob.id}/ack-rule-change`, {})
    assert.equal(ack.statusCode, 302)
    assert.match(flashOf(ack)?.error?.text ?? '', /只有 maintainer 可以确认规则变更/)
    assert.equal(h.store.getSetting(`rule_change_ack:${ackJob.id}:abc`), undefined, 'a developer acknowledged a rule change')

    // approve / reject / revise on separate plan jobs
    const approveJob = planJob(h, repo.id, 'job1926-approve')
    const approve = await postForm(h.built, session, `/repos/${repo.id}/jobs/${approveJob.id}/approve-plan`, {})
    assert.equal(approve.statusCode, 302)
    assert.match(flashOf(approve)?.error?.text ?? '', /只有 maintainer 可以批准计划/)
    assert.equal(h.store.getJob(approveJob.id)?.plan_approved_at, null)

    const rejectJob = planJob(h, repo.id, 'job1926-reject')
    const reject = await postForm(h.built, session, `/repos/${repo.id}/jobs/${rejectJob.id}/reject-plan`, { reason: 'not this way' })
    assert.equal(reject.statusCode, 302)
    assert.match(flashOf(reject)?.error?.text ?? '', /只有 maintainer 可以拒绝计划/)
    assert.equal(h.store.getJob(rejectJob.id)?.plan_rejected_at, null)

    const reviseItem = h.store.createWorkItem({ id: 'work1926-revise', repoId: repo.id, userId: h.owner.id, title: 'revise', state: 'proposed' })
    const reviseJob = planJob(h, repo.id, 'job1926-revise', { workItemId: reviseItem.id })
    const beforeRevise = h.store.listJobsForRepo(repo.id, 50).length
    const revise = await postForm(h.built, session, `/repos/${repo.id}/jobs/${reviseJob.id}/revise-plan`, { reason: 'needs more detail' })
    assert.equal(revise.statusCode, 302)
    assert.match(flashOf(revise)?.error?.text ?? '', /只有 maintainer 可以要求修改计划/)
    assert.equal(h.store.getJob(reviseJob.id)?.plan_rejected_at, null)
    assert.equal(h.store.listJobsForRepo(repo.id, 50).length, beforeRevise, 'a developer queued a revised plan')

    const executeJob = planJob(h, repo.id, 'job1926-execute', { approved: true })
    const beforeExecute = h.store.listJobsForRepo(repo.id, 50).length
    const execute = await postForm(h.built, session, `/repos/${repo.id}/jobs/${executeJob.id}/execute`, {})
    assert.equal(execute.statusCode, 302)
    assert.match(flashOf(execute)?.error?.text ?? '', /只有 maintainer 可以执行计划/)
    assert.equal(h.store.listJobsForRepo(repo.id, 50).length, beforeExecute, 'a developer executed a plan')

    // A maintainer-only state transition is refused for a developer.
    const item = h.store.createWorkItem({ id: 'work1926-state', repoId: repo.id, userId: h.owner.id, title: 'state', state: 'proposed' })
    const transition = await postForm(h.built, session, `/repos/${repo.id}/work/${item.id}/state`, { state: 'triaged' })
    assert.equal(transition.statusCode, 302)
    assert.match(flashOf(transition)?.error?.text ?? '', /只有 maintainer 可以执行这个操作/)
    assert.equal(h.store.getWorkItem(item.id)?.state, 'proposed')
  } finally {
    h.built.jobs.recheck = original
    await h.built.close()
  }
})

test('#1926 a developer member keeps the work-level actions on a declared-maintainer connection', async () => {
  const h = await harness()
  try {
    const session = sessionFor(h.built, h.member)
    const addDev = (repoId: string) => h.store.addRepoMember({ repoId, userId: h.member.id, role: 'developer', grantedBy: h.owner.id })

    const workRepo = plainRepo(h, 'repo1926-dev-work', { repoRole: 'maintainer' })
    addDev(workRepo.id)
    const created = await postForm(h.built, session, `/repos/${workRepo.id}/work`, { title: 'developer work item' })
    assert.equal(created.statusCode, 302)
    assert.equal(flashOf(created)?.error, undefined, `developer /work was refused: ${flashOf(created)?.error?.key ?? ''}`)
    assert.equal(h.store.listWorkItems(workRepo.id).length, 1)

    const priorityRepo = plainRepo(h, 'repo1926-dev-priority', { repoRole: 'maintainer' })
    addDev(priorityRepo.id)
    const priorityJob = succeededJob(h, priorityRepo.id, 'job1926-dev-priority', 'iterate', { priority: 10 })
    const priority = await postForm(h.built, session, `/repos/${priorityRepo.id}/jobs/${priorityJob.id}/priority`, {
      level: 'P0',
      reason: 'the release job fails on every run since the upgrade',
      evidence: 'https://github.com/o/r/actions/runs/123',
    })
    assert.equal(priority.statusCode, 302)
    assert.equal(flashOf(priority)?.error, undefined, `developer /priority was refused: ${flashOf(priority)?.error?.key ?? ''}`)
    assert.equal(h.store.getJob(priorityJob.id)?.priority, 30)

    const relationRepo = plainRepo(h, 'repo1926-dev-relations', { repoRole: 'maintainer' })
    addDev(relationRepo.id)
    const source = succeededJob(h, relationRepo.id, 'job1926-rel-source')
    const target = succeededJob(h, relationRepo.id, 'job1926-rel-target')
    const relation = await postForm(h.built, session, `/repos/${relationRepo.id}/jobs/${source.id}/relations`, {
      kind: 'same_problem',
      reason: 'same root cause in the scheduler',
      evidence: 'https://github.com/o/r/issues/7',
      target_job_id: target.id,
    })
    assert.equal(relation.statusCode, 302)
    assert.equal(flashOf(relation)?.error, undefined, `developer /relations was refused: ${flashOf(relation)?.error?.key ?? ''}`)
    assert.equal(h.store.listTaskRelations(source.id).length, 1)

    const runRepo = plainRepo(h, 'repo1926-dev-run', { repoRole: 'maintainer' })
    addDev(runRepo.id)
    const runItem = h.store.createWorkItem({ id: 'work1926-dev-run', repoId: runRepo.id, userId: h.owner.id, title: 'run me', state: 'triaged' })
    const run = await postForm(h.built, session, `/repos/${runRepo.id}/work/${runItem.id}/run`, {})
    assert.equal(run.statusCode, 302)
    assert.equal(flashOf(run)?.error, undefined, `developer /work/run was refused: ${flashOf(run)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(runRepo.id, 10).length, 1)
    settleJobs(h, runRepo.id)

    const scopeRepo = plainRepo(h, 'repo1926-dev-scope', { repoRole: 'maintainer' })
    addDev(scopeRepo.id)
    const scopeItem = h.store.createWorkItem({ id: 'work1926-dev-scope', repoId: scopeRepo.id, userId: h.owner.id, title: 'scope me', state: 'triaged' })
    const scope = await postForm(h.built, session, `/repos/${scopeRepo.id}/work/${scopeItem.id}/scope`, {})
    assert.equal(scope.statusCode, 302)
    assert.equal(flashOf(scope)?.error, undefined, `developer /work/scope was refused: ${flashOf(scope)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(scopeRepo.id, 10).filter((job) => job.kind === 'scope').length, 1)
    settleJobs(h, scopeRepo.id)

    const verifyRepo = plainRepo(h, 'repo1926-dev-verify', { repoRole: 'maintainer' })
    addDev(verifyRepo.id)
    const verifyItem = h.store.createWorkItem({ id: 'work1926-dev-verify', repoId: verifyRepo.id, userId: h.owner.id, title: 'verify me', state: 'pr_ready', prUrl: 'https://github.com/HugoXK/repo1926-dev-verify/pull/3' })
    const verify = await postForm(h.built, session, `/repos/${verifyRepo.id}/work/${verifyItem.id}/verify`, {})
    assert.equal(verify.statusCode, 302)
    assert.equal(flashOf(verify)?.error, undefined, `developer /work/verify was refused: ${flashOf(verify)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(verifyRepo.id, 10).filter((job) => job.kind === 'verify').length, 1)
    settleJobs(h, verifyRepo.id)
  } finally {
    await h.built.close()
  }
})

test('#1926 the owner of a repo_role-less repository can use all twelve job, plan and work actions', async () => {
  const h = await harness()
  const original = h.built.jobs.recheck
  h.built.jobs.recheck = async () => ({ ok: true })
  try {
    const session = sessionFor(h.built, h.owner)

    const workRepo = plainRepo(h, 'repo1926-owner-work')
    const created = await postForm(h.built, session, `/repos/${workRepo.id}/work`, { title: 'owner work item' })
    assert.equal(created.statusCode, 302)
    assert.equal(flashOf(created)?.error, undefined, `owner /work was refused: ${flashOf(created)?.error?.key ?? ''}`)
    const item = h.store.listWorkItems(workRepo.id)[0]
    assert.ok(item !== undefined, 'the work item was created')
    const transition = await postForm(h.built, session, `/repos/${workRepo.id}/work/${item.id}/state`, { state: 'triaged' })
    assert.equal(transition.statusCode, 302)
    assert.equal(flashOf(transition)?.error, undefined, `owner /work/state was refused: ${flashOf(transition)?.error?.key ?? ''}`)
    assert.equal(h.store.getWorkItem(item.id)?.state, 'triaged')

    const priorityJob = succeededJob(h, workRepo.id, 'job1926-owner-priority', 'iterate', { priority: 10 })
    const priority = await postForm(h.built, session, `/repos/${workRepo.id}/jobs/${priorityJob.id}/priority`, {
      level: 'P0',
      reason: 'the release job fails on every run since the upgrade',
      evidence: 'https://github.com/o/r/actions/runs/123',
    })
    assert.equal(priority.statusCode, 302)
    assert.equal(flashOf(priority)?.error, undefined, `owner /priority was refused: ${flashOf(priority)?.error?.key ?? ''}`)
    assert.equal(h.store.getJob(priorityJob.id)?.priority, 30)

    const relTarget = succeededJob(h, workRepo.id, 'job1926-owner-rel-target')
    const relation = await postForm(h.built, session, `/repos/${workRepo.id}/jobs/${priorityJob.id}/relations`, {
      kind: 'same_problem',
      reason: 'same root cause in the scheduler',
      evidence: 'https://github.com/o/r/issues/7',
      target_job_id: relTarget.id,
    })
    assert.equal(relation.statusCode, 302)
    assert.equal(flashOf(relation)?.error, undefined, `owner /relations was refused: ${flashOf(relation)?.error?.key ?? ''}`)
    assert.equal(h.store.listTaskRelations(priorityJob.id).length, 1)

    const ackJob = succeededJob(h, workRepo.id, 'job1926-owner-ack')
    h.store.updateJob(ackJob.id, {
      pr_url: 'https://github.com/HugoXK/repo1926-owner-work/pull/1',
      verification_json: JSON.stringify({
        ok: true,
        checkedAt: '2026-01-01T00:00:00.000Z',
        sha: 'abc',
        prState: 'open',
        draft: false,
        mergeableState: 'clean',
        checks: { total: 0, green: 0, failing: [], pending: [] },
        combinedStatus: 'success',
        reviews: { changesRequested: false, approvals: 0 },
        testEvidence: { state: 'unverified', claimed: false, greenChecks: [], failingChecks: [], quarantinedChecks: [] },
        reasons: [],
        ruleChange: { paths: ['src/a.ts'], acknowledged: false },
      }),
    })
    const ack = await postForm(h.built, session, `/repos/${workRepo.id}/jobs/${ackJob.id}/ack-rule-change`, {})
    assert.equal(ack.statusCode, 302)
    assert.equal(flashOf(ack)?.error, undefined, `owner /ack-rule-change was refused: ${flashOf(ack)?.error?.key ?? ''}`)
    assert.notEqual(h.store.getSetting(`rule_change_ack:${ackJob.id}:abc`), undefined, 'the acknowledgement was recorded')

    // approve-plan on its own repository
    const approveRepo = plainRepo(h, 'repo1926-owner-approve')
    const approveJob = planJob(h, approveRepo.id, 'job1926-owner-approve')
    const approve = await postForm(h.built, session, `/repos/${approveRepo.id}/jobs/${approveJob.id}/approve-plan`, {})
    assert.equal(approve.statusCode, 302)
    assert.equal(flashOf(approve)?.error, undefined, `owner /approve-plan was refused: ${flashOf(approve)?.error?.key ?? ''}`)
    assert.notEqual(h.store.getJob(approveJob.id)?.plan_approved_at, null, 'the plan was approved')

    // execute on another repository whose plan is already approved
    const executeRepo = plainRepo(h, 'repo1926-owner-execute')
    const executeJob = planJob(h, executeRepo.id, 'job1926-owner-execute', { approved: true })
    const execute = await postForm(h.built, session, `/repos/${executeRepo.id}/jobs/${executeJob.id}/execute`, {})
    assert.equal(execute.statusCode, 302)
    assert.equal(flashOf(execute)?.error, undefined, `owner /execute was refused: ${flashOf(execute)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(executeRepo.id, 10).filter((job) => job.kind === 'iterate').length, 1, 'execute queued the iterate job')
    settleJobs(h, executeRepo.id)

    // reject-plan on its own repository
    const rejectRepo = plainRepo(h, 'repo1926-owner-reject')
    const rejectJob = planJob(h, rejectRepo.id, 'job1926-owner-reject')
    const reject = await postForm(h.built, session, `/repos/${rejectRepo.id}/jobs/${rejectJob.id}/reject-plan`, { reason: 'not this way' })
    assert.equal(reject.statusCode, 302)
    assert.equal(flashOf(reject)?.error, undefined, `owner /reject-plan was refused: ${flashOf(reject)?.error?.key ?? ''}`)
    assert.notEqual(h.store.getJob(rejectJob.id)?.plan_rejected_at, null, 'the plan was rejected')

    // revise-plan on its own repository
    const reviseRepo = plainRepo(h, 'repo1926-owner-revise')
    const reviseItem = h.store.createWorkItem({ id: 'work1926-owner-revise', repoId: reviseRepo.id, userId: h.owner.id, title: 'revise', state: 'proposed' })
    const reviseJob = planJob(h, reviseRepo.id, 'job1926-owner-revise', { workItemId: reviseItem.id })
    const revise = await postForm(h.built, session, `/repos/${reviseRepo.id}/jobs/${reviseJob.id}/revise-plan`, { reason: 'needs more detail' })
    assert.equal(revise.statusCode, 302)
    assert.equal(flashOf(revise)?.error, undefined, `owner /revise-plan was refused: ${flashOf(revise)?.error?.key ?? ''}`)
    assert.notEqual(h.store.getJob(reviseJob.id)?.plan_rejected_at, null, 'the plan was rejected for revision')
    assert.equal(h.store.listJobsForRepo(reviseRepo.id, 10).filter((job) => job.kind === 'plan').length, 2, 'a revised plan was queued')
    settleJobs(h, reviseRepo.id)

    // work/run on its own repository
    const runRepo = plainRepo(h, 'repo1926-owner-run')
    const runItem = h.store.createWorkItem({ id: 'work1926-owner-run', repoId: runRepo.id, userId: h.owner.id, title: 'run me', state: 'triaged' })
    const run = await postForm(h.built, session, `/repos/${runRepo.id}/work/${runItem.id}/run`, {})
    assert.equal(run.statusCode, 302)
    assert.equal(flashOf(run)?.error, undefined, `owner /work/run was refused: ${flashOf(run)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(runRepo.id, 10).length, 1)
    settleJobs(h, runRepo.id)

    // work/scope on its own repository
    const scopeRepo = plainRepo(h, 'repo1926-owner-scope')
    const scopeItem = h.store.createWorkItem({ id: 'work1926-owner-scope', repoId: scopeRepo.id, userId: h.owner.id, title: 'scope me', state: 'triaged' })
    const scope = await postForm(h.built, session, `/repos/${scopeRepo.id}/work/${scopeItem.id}/scope`, {})
    assert.equal(scope.statusCode, 302)
    assert.equal(flashOf(scope)?.error, undefined, `owner /work/scope was refused: ${flashOf(scope)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(scopeRepo.id, 10).filter((job) => job.kind === 'scope').length, 1)
    settleJobs(h, scopeRepo.id)

    // work/verify on its own repository
    const verifyRepo = plainRepo(h, 'repo1926-owner-verify')
    const verifyItem = h.store.createWorkItem({ id: 'work1926-owner-verify', repoId: verifyRepo.id, userId: h.owner.id, title: 'verify me', state: 'pr_ready', prUrl: 'https://github.com/HugoXK/repo1926-owner-verify/pull/3' })
    const verify = await postForm(h.built, session, `/repos/${verifyRepo.id}/work/${verifyItem.id}/verify`, {})
    assert.equal(verify.statusCode, 302)
    assert.equal(flashOf(verify)?.error, undefined, `owner /work/verify was refused: ${flashOf(verify)?.error?.key ?? ''}`)
    assert.equal(h.store.listJobsForRepo(verifyRepo.id, 10).filter((job) => job.kind === 'verify').length, 1)
    settleJobs(h, verifyRepo.id)
  } finally {
    h.built.jobs.recheck = original
    await h.built.close()
  }
})
