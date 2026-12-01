import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { resolvePolicy } from '../src/lib/policy.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1393: the settings surface for the two policy documents. The card's point is
// that inheritance is *visible*: an operator must be able to tell "inherited
// from my user default" from "set on this repository", or they duplicate the
// policy on every repository and the feature has no effect. The refusals are
// asserted by posting directly — a form that is only hidden is not a gate.

const EMPTY = { allowPaths: null, denyPaths: null }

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

function owner(store: Store, login: string) {
  const user = makeUser(store, { login, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${login}`, userId: user.id, owner: 'acme', name: login, defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  return { user, repo }
}

function post(
  built: Awaited<ReturnType<typeof buildApp>>,
  url: string,
  cookie: string,
  payload: string,
  locale = 'zh',
) {
  return built.app.inject({
    method: 'POST',
    url,
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': locale },
    payload,
  })
}

test('a repository field inherited from the user default is marked inherited, an override is marked overriding', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-render')
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'src/*', denyPaths: null })
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: 'secrets/*' })
    const { cookie } = sessionFor(built, user)

    const zh = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(zh.statusCode, 200)
    assert.match(zh.body, /data-policy-field="allowPaths" data-policy-state="inherited"/, 'an empty repository allow inherits the user default')
    assert.match(zh.body, /data-policy-field="denyPaths" data-policy-state="overriding"/, 'a repository deny overrides the user default')
    assert.match(zh.body, /继承用户默认/)
    assert.match(zh.body, /覆盖用户默认/)

    const en = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie, 'accept-language': 'en' } })
    assert.equal(en.statusCode, 200)
    assert.match(en.body, /Inherited from the user default/)
    assert.match(en.body, /Overrides the user default/)
  })
})

test('a field with no value at either level is marked as the compiled default, on both surfaces', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-default')
    const { cookie } = sessionFor(built, user)

    const repoPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(repoPage.statusCode, 200)
    assert.match(repoPage.body, /data-policy-field="allowPaths" data-policy-state="default"/)
    assert.match(repoPage.body, /data-policy-field="denyPaths" data-policy-state="default"/)

    const settings = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie } })
    assert.equal(settings.statusCode, 200)
    assert.match(settings.body, /data-policy-field="allowPaths" data-policy-state="unset"/)
    assert.match(settings.body, /\/settings\/policy/)
  })
})

test('with the switch off the controls render disabled and say who can enable them', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-off-render')
    const { cookie } = sessionFor(built, user)

    const repoPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(repoPage.statusCode, 200)
    assert.match(repoPage.body, /data-policy-disabled="1"/)
    assert.match(repoPage.body, /name="allowPaths"[^>]*disabled|disabled[^>]*name="allowPaths"/)
    assert.match(repoPage.body, /策略文档功能未启用/)

    const settings = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie, 'accept-language': 'en' } })
    assert.equal(settings.statusCode, 200)
    assert.match(settings.body, /data-policy-disabled="1"/)
    assert.match(settings.body, /Policy documents are off/)
  })
})

test('with the switch off the card prints the columns the guard reads, never the empty policy rows', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    // The review's counterexample: a repository restricted to `src/*` with no
    // `policies` row. The guard (`src/jobs/service.ts`: `paths: { allow: … }`)
    // reads the repository columns, so the card's "in force" line must show them
    // — printing the resolver's empty pair as an effective value told every
    // member no restriction applied.
    const user = makeUser(store, { login: 'policy-enforced-off', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_policy_enforced', userId: user.id, owner: 'acme', name: 'restricted', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
      allowPaths: 'src/*', denyPaths: 'deploy/*',
    })
    const { cookie } = sessionFor(built, user)

    const page = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /data-policy-enforced="allowPaths">src\/\*</, 'the enforced line must name what the guard reads')
    assert.match(page.body, /data-policy-enforced="denyPaths">deploy\/\*</)
    assert.doesNotMatch(page.body, /data-policy-resolved/, 'the switch is off, so the resolver pair is not an effective value')
    assert.doesNotMatch(page.body, /生效值/, 'the old "effective values" claim is the defect this test pins')
    // #1392 moved the guard onto the resolver, so the card no longer promises a
    // future slice: switched off it states that the documents are off.
    assert.match(page.body, /策略文档功能未启用/, 'the card must say why the documents are not read')

    // The settings card holds the same two fields; it has to say it is the one in
    // force, or the page carries two equally authoritative editors of one value.
    assert.match(page.body, /允许修改路径（当前生效，任务守卫读取）/)
    assert.match(page.body, /禁止修改路径（当前生效，任务守卫读取）/)
    assert.match(page.body, /data-policy-enforced-line="settings"/)

    const en = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie, 'accept-language': 'en' } })
    assert.match(en.body, /In force for the job guard right now/)
    assert.match(en.body, /Allowed paths \(in force today; the job guard reads these\)/)
  })
})

test('with the switch off both POSTs refuse and write no row', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-off-post')
    const { cookie, csrf } = sessionFor(built, user)

    const repoPost = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: 'src/*' }))
    assert.ok(repoPost.statusCode === 302 || repoPost.statusCode === 403, `the repository policy write must be refused, got ${repoPost.statusCode}`)
    assert.equal(store.getPolicy(user.id, repo.id), undefined, 'the switch-off path wrote a repository row')
    const refused = flashOf(repoPost)?.error
    assert.match(typeof refused === 'string' ? refused : refused?.text ?? '', /未启用/)

    const userPost = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'src/*' }))
    assert.ok(userPost.statusCode === 302 || userPost.statusCode === 403, `the user default write must be refused, got ${userPost.statusCode}`)
    assert.equal(store.getPolicy(user.id, null), undefined, 'the switch-off path wrote a user row')
  })
})

test('a developer member cannot write the repository policy, and no row appears', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { repo } = owner(store, 'policy-owner-role')
    const developer = makeUser(store, { login: 'policy-developer', status: 'approved' })
    store.addRepoMember({ repoId: repo.id, userId: developer.id, role: 'developer', grantedBy: null })
    const { cookie, csrf } = sessionFor(built, developer)

    const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: 'src/*' }))
    assert.equal(response.statusCode, 403, 'only a maintainer may change what a job may touch')
    assert.equal(store.getPolicy(developer.id, repo.id), undefined)
    assert.equal(store.getPolicy(repo.user_id, repo.id), undefined)
  })
})

test('a signed-in user cannot write another user\'s default', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user: actor } = owner(store, 'policy-actor')
    const victim = makeUser(store, { login: 'policy-victim', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, actor)

    const response = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'src/*', userId: victim.id }))
    assert.equal(response.statusCode, 403, 'the route takes the user from the session, never from the form')
    assert.equal(store.getPolicy(victim.id, null), undefined)
    assert.equal(store.getPolicy(actor.id, null), undefined)
  })
})

test('both policy POSTs refuse a request without the CSRF token', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-csrf')
    const { cookie } = sessionFor(built, user)

    const repoPost = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ allowPaths: 'src/*' }))
    assert.equal(repoPost.statusCode, 403)
    assert.equal(store.getPolicy(user.id, repo.id), undefined)

    const userPost = await post(built, '/settings/policy', cookie, formBody({ allowPaths: 'src/*' }))
    assert.equal(userPost.statusCode, 403)
    assert.equal(store.getPolicy(user.id, null), undefined)
  })
})

test('saving a user default then a repository override yields exactly the pair the resolver computes', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-save')
    const { cookie, csrf } = sessionFor(built, user)

    const userSave = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'user/*', denyPaths: '' }))
    assert.equal(userSave.statusCode, 302)
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, 'user/*')

    const repoSave = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: '', denyPaths: 'repo-secret/*' }))
    assert.equal(repoSave.statusCode, 302)

    const resolved = resolvePolicy({
      mode: 'on',
      repository: store.getPolicy(repo.user_id, repo.id) ?? EMPTY,
      user: store.getPolicy(repo.user_id, null) ?? EMPTY,
      defaults: EMPTY,
    })
    assert.deepEqual(resolved, { allowPaths: 'user/*', denyPaths: 'repo-secret/*' })

    const page = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.match(page.body, /data-policy-resolved="allowPaths"/)
    assert.match(page.body, /data-policy-resolved="denyPaths"/)
    assert.match(page.body, /user\/\*/)
    assert.match(page.body, /repo-secret\/\*/)
    // #1392 moved the guard onto the resolver, so switched on this pair is no
    // longer a preview: the resolved line is the enforced line, and the repository
    // column the old line printed (empty here) is no longer what is in force.
    assert.match(page.body, /data-policy-resolved-line="1"/)
    assert.match(page.body, /任务守卫按此执行/)
    assert.doesNotMatch(page.body, /data-policy-preview/, 'the pair stopped being a preview when the guard started reading it')
    assert.match(page.body, /data-policy-enforced="allowPaths">user\/\*</, 'the enforced line prints the inherited default now')
    assert.match(page.body, /data-policy-enforced="denyPaths">repo-secret\/\*/)
  })
})

test('a developer member sees no usable policy save control, and the page says why', async () => {
  // #1426: the button rendered for everyone while the route answered 403. The
  // page must refuse before the submit, in the same place the auto-merge switch
  // already refuses.
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { repo } = owner(store, 'policy-save-role')
    const developer = makeUser(store, { login: 'policy-save-developer', status: 'approved' })
    store.addRepoMember({ repoId: repo.id, userId: developer.id, role: 'developer', grantedBy: null })
    const { cookie } = sessionFor(built, developer)

    const page = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie, 'accept-language': 'en' } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /data-policy-save-denied/, 'the page must mark the refused save')
    assert.doesNotMatch(page.body, /<button class="btn" type="submit">Save repository policy<\/button>/, 'a developer gets no enabled save button')
    assert.match(page.body, /maintainer/, 'and the note names who can save')

    // The maintainer still gets the control.
    const maintainer = store.userById(repo.user_id)!
    const asOwner = sessionFor(built, maintainer)
    const maintainerPage = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie: asOwner.cookie, 'accept-language': 'en' } })
    assert.match(maintainerPage.body, /<button class="btn" type="submit">Save repository policy<\/button>/, 'a maintainer keeps the save button')
    assert.doesNotMatch(maintainerPage.body, /data-policy-save-denied/)
  })
})

test('a path field over the 2000 character ceiling is refused and writes no truncated row', async () => {
  // #1426: `field()` silently sliced the value at 2000 and saved it, so the
  // operator saw a success banner for a path table with its tail cut off.
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-too-long')
    const { cookie, csrf } = sessionFor(built, user)
    const tooLong = 'a'.repeat(2001)

    const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, denyPaths: tooLong }))
    assert.ok(response.statusCode === 302 || response.statusCode === 403 || response.statusCode === 400, `the over-long write must be refused, got ${response.statusCode}`)
    assert.equal(store.getPolicy(user.id, repo.id), undefined, 'the refused write stored a row')

    const refused = flashOf(response)?.error
    const text = typeof refused === 'string' ? refused : refused?.text ?? ''
    assert.match(text, /denyPaths/, 'the refusal names the field')
    assert.match(text, /2000/, 'and the ceiling it broke')

    // The boundary itself is accepted: exactly 2000 characters is a legal value.
    const atLimit = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, denyPaths: 'b'.repeat(2000) }))
    assert.equal(atLimit.statusCode, 302)
    assert.equal(store.getPolicy(user.id, repo.id)?.denyPaths?.length, 2000, 'the limit itself is saved whole')
  })
})
