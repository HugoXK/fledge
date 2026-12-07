import test from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyReply, FastifyRequest } from 'fastify'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { policyRouteHandlers, type PolicyRouteDeps } from '../src/lib/policyRoutes.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1617: the two policy-document doors saved any path table the form posted.
// `#1601` put the one validator in `src/lib/pathGuard.ts` and wired the
// settings card and the plan door; these two doors still accepted `/secrets`,
// `/` and `a/../b`, showed "saved", and wrote no audit row saying otherwise.
// The cases below pin the same validator at both doors, the "only new input"
// rule that keeps a legacy row savable, and the switch-off/userId refusals that
// must happen before the write.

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

function owner(store: Store, login: string) {
  const user = makeUser(store, { login, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${login}`, userId: user.id, owner: 'acme', name: login, defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  return { user, repo }
}

function post(built: Built, url: string, cookie: string, payload: string, locale = 'zh') {
  return built.app.inject({
    method: 'POST',
    url,
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': locale },
    payload,
  })
}

function refusal(response: { headers: Record<string, unknown> }): string {
  const error = flashOf(response)?.error
  return typeof error === 'string' ? error : error?.text ?? ''
}

function audits(store: Store, action: string): number {
  return store.all<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', action)[0]?.n ?? -1
}

test('#1617 the repository door stores legal multi-line patterns byte-for-byte', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-paths-repo')
    const { cookie, csrf } = sessionFor(built, user)

    const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({
      csrf,
      allowPaths: 'src/\ndocs/**',
      denyPaths: 'secrets/**\n*.pem',
    }))

    assert.equal(response.statusCode, 302, response.body)
    assert.equal(refusal(response), '', 'a legal table is not refused')
    const saved = store.getPolicy(user.id, repo.id)
    assert.equal(saved?.allowPaths, 'src/\ndocs/**', 'the two lines are stored exactly as typed')
    assert.equal(saved?.denyPaths, 'secrets/**\n*.pem', 'a glob that looks odd is still a legal pattern')
    assert.equal(audits(store, 'repo.policy_documents'), 1, 'the save wrote its policy_documents audit row')
  })
})

test('#1617 the user door stores a legal pattern, and empty or whitespace still inherits', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = owner(store, 'policy-paths-user')
    const { cookie, csrf } = sessionFor(built, user)

    const saved = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'docs/**', denyPaths: '*.pem' }))
    assert.equal(saved.statusCode, 302, saved.body)
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, 'docs/**')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, '*.pem')

    const empty = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: '   \n ', denyPaths: '' }))
    assert.equal(empty.statusCode, 302, empty.body)
    assert.equal(refusal(empty), '', 'whitespace is "inherit", not a refused pattern')
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, '', 'the empty field is stored as the empty string, as before')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, '')

    const again = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: '', denyPaths: '' }))
    assert.equal(again.statusCode, 302, 'saving the inherited pair again is accepted')
    assert.equal(audits(store, 'settings.policy_documents'), 3, 'every accepted save writes its audit row')
  })
})

test('#1617 the repository door refuses an unmatchable pattern and writes nothing', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-paths-refuse-repo')
    const { cookie, csrf } = sessionFor(built, user)
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: 'src/', denyPaths: 'docs/**' })

    for (const locale of ['zh', 'en'] as const) {
      const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: '/' }), locale)
      assert.equal(response.statusCode, 302, response.body)
      const text = refusal(response)
      assert.match(text, /allowPaths/, `${locale}: the refusal names the field`)
      assert.ok(text.includes('/'), `${locale}: the refusal echoes the pattern`)
      assert.match(text, locale === 'zh' ? /未保存/ : /nothing was saved/, `${locale}: the refusal says the save did not happen`)
      assert.equal(store.getPolicy(user.id, repo.id)?.allowPaths, 'src/', `${locale}: the previous row is unchanged`)
      assert.equal(store.getPolicy(user.id, repo.id)?.denyPaths, 'docs/**', `${locale}: the previous row is byte-identical`)
      assert.equal(audits(store, 'repo.policy_documents'), 0, `${locale}: no policy_documents audit row was written`)
    }
  })
})

test('#1617 the user door refuses an unmatchable pattern and writes nothing', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = owner(store, 'policy-paths-refuse-user')
    const { cookie, csrf } = sessionFor(built, user)
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: 'src/', denyPaths: 'docs/**' })

    const response = await post(built, '/settings/policy', cookie, formBody({ csrf, denyPaths: 'a/../b' }), 'en')
    assert.equal(response.statusCode, 302, response.body)
    const text = refusal(response)
    assert.match(text, /denyPaths/, 'the refusal names the field')
    assert.match(text, /a\/\.\.\/b/, 'the refusal echoes the pattern that can never match')
    assert.match(text, /nothing was saved/, 'the English banner is the one the English reader gets')
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, 'src/', 'the previous row is unchanged')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, 'docs/**', 'the previous row is byte-identical')
    assert.equal(audits(store, 'settings.policy_documents'), 0, 'no policy_documents audit row was written')
  })
})

test('#1617 with the switch off neither door reads the form or writes', async () => {
  let formReads = 0
  const writes: string[] = []
  let redirected = ''
  const reply = {
    redirect(url: string) {
      redirected = url
      return reply
    },
  } as unknown as FastifyReply
  const viewer = { user: { id: 'usr_switch_off' } }
  const repo = { id: 'repo_switch_off', owner: 'acme', name: 'off', user_id: viewer.user.id, allow_paths: null, deny_paths: null }
  const deps: PolicyRouteDeps = {
    config: { policyDocuments: 'off' },
    store: {
      setPolicy() { writes.push('setPolicy') },
      audit() { writes.push('audit') },
      getPolicy() { return undefined },
    },
    form() { formReads += 1; return {} },
    ownedRepo() { return { viewer, repo } },
    approvedCsrfGuard() { return viewer },
    banner(path, key, message) { return `${path} ${key} ${message}` },
  }
  const handlers = policyRouteHandlers(deps)
  const request = { params: { id: repo.id }, locale: 'zh' } as unknown as FastifyRequest

  await handlers.repo(request, reply)
  assert.match(redirected, /\/repos\/repo_switch_off#repo-policy/, 'the repository door returns to its card')
  assert.match(redirected, /POLICY_DOCUMENTS=off/, 'the repository door answers with the switch-off sentence')

  redirected = ''
  await handlers.user(request, reply)
  assert.match(redirected, /\/settings#user-policy/, 'the user door returns to its card')
  assert.match(redirected, /POLICY_DOCUMENTS=off/, 'the user door answers with the switch-off sentence')

  assert.equal(formReads, 0, 'the switch is checked before the form body is read')
  assert.deepEqual(writes, [], 'nothing was written')
})

test('#1617 the user door refuses a userId that is not the session user with 403', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user: actor } = owner(store, 'policy-paths-actor')
    const victim = makeUser(store, { login: 'policy-paths-victim', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, actor)

    const response = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'src/', userId: victim.id }))
    assert.equal(response.statusCode, 403, 'the user comes from the session, never from the form')
    assert.equal(store.getPolicy(victim.id, null), undefined)
    assert.equal(store.getPolicy(actor.id, null), undefined)
    assert.equal(audits(store, 'settings.policy_documents'), 0)
  })
})

test('#1617 a stale /secrets row does not block an unrelated save on either door', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'policy-paths-stale')
    const { cookie, csrf } = sessionFor(built, user)
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: '/secrets' })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: '/secrets' })

    const repoPost = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({
      csrf,
      allowPaths: 'src/',
      denyPaths: '/secrets',
    }))
    assert.equal(repoPost.statusCode, 302, repoPost.body)
    assert.equal(refusal(repoPost), '', 'the unchanged legacy row is not new input')
    assert.equal(store.getPolicy(user.id, repo.id)?.allowPaths, 'src/', 'the unrelated field was saved')
    assert.equal(store.getPolicy(user.id, repo.id)?.denyPaths, '/secrets', 'the legacy value is byte-identical')
    assert.equal(audits(store, 'repo.policy_documents'), 1)

    const userPost = await post(built, '/settings/policy', cookie, formBody({
      csrf,
      allowPaths: 'docs/',
      denyPaths: '/secrets',
    }))
    assert.equal(userPost.statusCode, 302, userPost.body)
    assert.equal(refusal(userPost), '', 'the user door applies the same new-input rule')
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, 'docs/', 'the unrelated field was saved')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, '/secrets', 'the legacy value is byte-identical')
    assert.equal(audits(store, 'settings.policy_documents'), 1)
  })
})
