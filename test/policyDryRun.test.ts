import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { effectivePolicyHash } from '../src/lib/policy.js'
import { formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1641: a policy change has no dry run. Three doors narrow what a job may
// touch — the operator column, the repository's policy document and the user
// default the document inherits — and the only way to learn whether a path is
// still allowed is to run a job and read its `path_guard_json` afterwards.
//
// The point of the door is the *level*: "this repository denies it" and "your
// user default denies it and this repository inherits" are the same refusal and
// two different repairs. A test that only asserted `refused` would pass on an
// answer that cannot tell them apart, so every case below pins the level.
//
// The door writes nothing, and that is asserted by comparing row counts around
// the call rather than by reading the handler and hoping.

type Built = Awaited<ReturnType<typeof buildApp>>

async function withApp(
  config: ReturnType<typeof testConfig>,
  run: (built: Built, store: Store) => Promise<void>,
): Promise<void> {
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    await run(built, store)
  } finally {
    await built.close()
  }
}

function owner(store: Store, login: string, paths: { allowPaths?: string; denyPaths?: string } = {}) {
  const user = makeUser(store, { login, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${login}`, userId: user.id, owner: 'acme', name: login, defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    ...paths,
  })
  return { user, repo }
}

async function check(
  built: Built,
  repoId: string,
  cookie: string,
  payload: Record<string, string | number | undefined>,
  locale = 'zh',
) {
  return built.app.inject({
    method: 'POST',
    url: `/repos/${repoId}/policy-check`,
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': locale },
    payload: formBody(payload),
  })
}

function answer(response: { body: string }) {
  return JSON.parse(response.body) as {
    path: string
    decision: string
    reason: string | null
    pattern: string | null
    level: string
    allow: string[]
    deny: string[]
    hash: string
  }
}

test('#1641 a deny rule saved on the repository document answers repository-document', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-document')
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: 'secrets/**' })
    const { cookie, csrf } = sessionFor(built, user)

    const response = await check(built, repo.id, cookie, { csrf, path: 'secrets/key.ts' })
    assert.equal(response.statusCode, 200, response.body)
    const body = answer(response)
    assert.equal(body.decision, 'refused')
    assert.equal(body.reason, 'denied', 'a deny rule refuses, and the answer says which kind of rule did it')
    assert.equal(body.pattern, 'secrets/**', 'the answer names the pattern, not only the class')
    assert.equal(body.level, 'repository-document', 'the rule lives in this repository\'s document')
    assert.equal(body.path, 'secrets/key.ts', 'the answer echoes the path it judged')
    assert.equal(body.hash, effectivePolicyHash({ allow: [], deny: ['secrets/**'] }), 'the hash is the enforced pair\'s identity')
  })
})

test('#1641 the same deny on the user default answers user-default, not repository-document', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-user-default')
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: 'secrets/**' })
    const { cookie, csrf } = sessionFor(built, user)

    const response = await check(built, repo.id, cookie, { csrf, path: 'secrets/key.ts' })
    assert.equal(response.statusCode, 200, response.body)
    const body = answer(response)
    assert.equal(body.decision, 'refused', 'the path is refused by the inherited default')
    assert.equal(body.pattern, 'secrets/**', 'the pattern is the same one')
    assert.equal(body.level, 'user-default', 'the level is the case this card exists for')
  })
})

test('#1641 an allow list that only the user default supplies answers user-default, and the compiled default answers compiled-default', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-allow')
    const { cookie, csrf } = sessionFor(built, user)

    const unrestricted = answer(await check(built, repo.id, cookie, { csrf, path: 'src/app.ts' }))
    assert.equal(unrestricted.decision, 'allowed', 'with no rule at any level the compiled default allows the path')
    assert.equal(unrestricted.level, 'compiled-default')
    assert.equal(unrestricted.pattern, null, 'nothing matched, so no pattern can be named')

    store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'src/**', denyPaths: null })

    const allowedByDefault = answer(await check(built, repo.id, cookie, { csrf, path: 'src/app.ts' }))
    assert.equal(allowedByDefault.decision, 'allowed')
    assert.equal(allowedByDefault.pattern, 'src/**', 'the allow pattern that covered the path is named')
    assert.equal(allowedByDefault.level, 'user-default', 'the allow list came from the inherited default')

    const outside = answer(await check(built, repo.id, cookie, { csrf, path: 'docs/readme.md' }))
    assert.equal(outside.decision, 'refused', 'a path outside the allow list is refused')
    assert.equal(outside.reason, 'not_allowed', 'the refusal says no allow rule covered it, not that a deny rule hit')
    assert.equal(outside.level, 'user-default')
  })
})

test('#1641 with the switch off the answer comes from the repo columns and says repository-column', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-off', { allowPaths: 'src/*', denyPaths: 'deploy/*' })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'nothing/*', denyPaths: null })
    const { cookie, csrf } = sessionFor(built, user)

    const refused = answer(await check(built, repo.id, cookie, { csrf, path: 'deploy/release.sh' }))
    assert.equal(refused.decision, 'refused')
    assert.equal(refused.pattern, 'deploy/*')
    assert.equal(refused.level, 'repository-column', 'the switch is off, so the operator column is the door in force')
    assert.equal(refused.hash, effectivePolicyHash({ allow: ['src/*'], deny: ['deploy/*'] }), 'the hash is the column pair the guard reads')
    assert.deepEqual(refused.allow, ['src/*'], 'the user default is not consulted while the documents are off')
    assert.deepEqual(refused.deny, ['deploy/*'])

    const allowed = answer(await check(built, repo.id, cookie, { csrf, path: 'src/lib/policy.ts' }))
    assert.equal(allowed.decision, 'allowed')
    assert.equal(allowed.level, 'repository-column')
  })
})

test('#1641 a dry run writes nothing: every counted row is unchanged and no audit entry appears', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-writes')
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'src/**', denyPaths: 'secrets/**' })
    const { cookie, csrf } = sessionFor(built, user)

    const counts = () => ['policies', 'settings', 'work_items', 'jobs', 'job_events', 'audit_log']
      .map((table) => `${table}=${String(store.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.n ?? -1)}`)
      .join(' ')
    const before = counts()

    assert.equal((await check(built, repo.id, cookie, { csrf, path: 'secrets/key.ts' })).statusCode, 200)
    assert.equal((await check(built, repo.id, cookie, { csrf, path: 'src/app.ts' })).statusCode, 200)
    assert.equal((await check(built, repo.id, cookie, { csrf, path: '' })).statusCode, 400)

    assert.equal(counts(), before, 'a dry run stores no row, no job, no event and no audit entry')
  })
})

test('#1641 an empty, dot-segment or over-long path is refused with the field named', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-refusals')
    const { cookie, csrf } = sessionFor(built, user)

    for (const [label, path] of [
      ['empty', '   '],
      ['dot-segment', 'src/../secrets/key.ts'],
      ['over-long', `src/${'a'.repeat(1200)}.ts`],
      ['a batch', Array.from({ length: 200 }, (_unused, index) => `src/file${String(index)}.ts`).join('\n')],
    ] as const) {
      const response = await check(built, repo.id, cookie, { csrf, path })
      assert.equal(response.statusCode, 400, `${label} must be refused: ${response.body}`)
      const body = JSON.parse(response.body) as { error: string; field: string }
      assert.equal(body.field, 'path', `${label} names the field it refuses`)
      assert.ok(body.error.length > 0, `${label} carries a message`)
    }

    const noCsrf = await check(built, repo.id, cookie, { path: 'src/app.ts' })
    assert.equal(noCsrf.statusCode, 403, 'a form post without the CSRF token is refused like every other request on this surface')
  })
})

test('#1641 the door is readable by every member of the repository and by nobody else', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { repo } = owner(store, 'dryrun-door')
    const developer = makeUser(store, { login: 'dryrun-developer', status: 'approved' })
    const stranger = makeUser(store, { login: 'dryrun-stranger', status: 'approved' })
    store.addRepoMember({ repoId: repo.id, userId: developer.id, role: 'developer', grantedBy: null })
    const dev = sessionFor(built, developer)
    const outside = sessionFor(built, stranger)

    const member = await check(built, repo.id, dev.cookie, { csrf: dev.csrf, path: 'src/app.ts' })
    assert.equal(member.statusCode, 200, 'a developer member may ask what the policy would do')
    assert.equal(answer(member).decision, 'allowed')

    const notMember = await check(built, repo.id, outside.cookie, { csrf: outside.csrf, path: 'src/app.ts' })
    assert.equal(notMember.statusCode, 404, 'a non-member gets the same 404 as a missing repository')
  })
})

test('#1641 the settings card carries the dry-run form in both languages', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-form')
    const { cookie } = sessionFor(built, user)

    const zh = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(zh.statusCode, 200)
    assert.match(zh.body, /data-policy-check-form="1"/, 'the card holds the read-only check form')
    assert.match(zh.body, new RegExp(`action="/repos/${repo.id}/policy-check"`), 'the form posts to the check door')
    assert.match(zh.body, /检查一个路径/, 'the Chinese label')
    assert.match(zh.body, /检查路径/, 'the Chinese button')

    const en = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie, 'accept-language': 'en' } })
    assert.equal(en.statusCode, 200)
    assert.match(en.body, /Check one path/, 'the English label')
    assert.match(en.body, /Check path/, 'the English button')
    assert.doesNotMatch(en.body, /检查一个路径/, 'the English page does not fall back to the Chinese string')
  })
})

test('#1641 with the switch off the card still offers the check and says what it answers from', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = owner(store, 'dryrun-form-off', { denyPaths: 'secrets/*' })
    const { cookie } = sessionFor(built, user)

    const zh = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(zh.statusCode, 200)
    assert.match(zh.body, /data-policy-check-form="1"/, 'the check stays readable when the documents are off')
    assert.match(zh.body, /data-policy-check-off="1"/, 'the form says the switch is off')
    assert.match(zh.body, /POLICY_DOCUMENTS=off/, 'and names the switch')

    const en = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie, 'accept-language': 'en' } })
    assert.match(en.body, /Policy documents are off/, 'the English sentence')
  })
})
