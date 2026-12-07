import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1617: both policy-document doors wrote any path pattern, including one the
// read side can never match (`/`, `,`, `a/../b`), and answered "saved". #1601
// shipped `validatePathPatterns` and wired it into the repository-settings and
// plan-approval doors; these cases pin the two document doors to the same
// validator. A refusal must write nothing — not the row, not the audit line that
// says it was saved — and must leave an existing row byte for byte untouched.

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

function flashText(response: { headers: Record<string, unknown> }, key: 'notice' | 'error'): string {
  const flash = flashOf(response as never)?.[key]
  return typeof flash === 'string' ? flash : flash?.text ?? ''
}

function policyAudits(store: Store, action: string) {
  return store.listAudit(200).filter((row) => row.action === action).length
}

test('#1617 the repository door saves a legal multi-line pattern and one audit line', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'routes-repo-accept')
    const { cookie, csrf } = sessionFor(built, user)

    const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: 'src/\ndocs/**', denyPaths: 'secrets/**' }))
    assert.equal(response.statusCode, 302)
    assert.match(String(response.headers.location), /#repo-policy$/, 'the refusal/success returns to the repository policy card')
    assert.equal(store.getPolicy(user.id, repo.id)?.allowPaths, 'src/\ndocs/**', 'the two lines are stored as typed')
    assert.equal(store.getPolicy(user.id, repo.id)?.denyPaths, 'secrets/**')
    assert.equal(policyAudits(store, 'repo.policy_documents'), 1, 'a save that happened writes its audit line')
  })
})

test('#1617 the repository door refuses a pattern that can never match and writes no row or audit', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'routes-repo-refuse')
    const { cookie, csrf } = sessionFor(built, user)

    for (const [name, value, marker] of [
      ['denyPaths', 'a/../b', 'a/../b'],
      ['allowPaths', '/', '/'],
      ['denyPaths', ',', ','],
    ] as const) {
      const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, [name]: value }))
      assert.equal(response.statusCode, 302)
      assert.match(String(response.headers.location), /#repo-policy$/, 'the refusal names the same card')
      const text = flashText(response, 'error')
      assert.match(text, new RegExp(name), 'the refusal names the field')
      assert.match(text, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'and the pattern it rejected')
      assert.match(text, /未保存/, 'and says nothing was saved')
      assert.equal(store.getPolicy(user.id, repo.id), undefined, `${name}=${value} must not be stored`)
    }
    assert.equal(policyAudits(store, 'repo.policy_documents'), 0, 'a refused write claims no save')
  })
})

test('#1617 the user door accepts odd-but-legal patterns and stores empty as inherit', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = owner(store, 'routes-user-accept')
    const { cookie, csrf } = sessionFor(built, user)

    const saved = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'secrets/**', denyPaths: '*.pem' }))
    assert.equal(saved.statusCode, 302)
    assert.match(String(saved.headers.location), /#user-policy$/)
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, 'secrets/**')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, '*.pem')

    const inherit = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: '', denyPaths: '   ' }))
    assert.equal(inherit.statusCode, 302)
    assert.equal(store.getPolicy(user.id, null)?.allowPaths, '')
    assert.equal(store.getPolicy(user.id, null)?.denyPaths, '', 'empty means inherit and is stored as empty')
    assert.equal(policyAudits(store, 'settings.policy_documents'), 2)
  })
})

test('#1617 the user door refuses a pattern that can never match and writes no row or audit', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = owner(store, 'routes-user-refuse')
    const { cookie, csrf } = sessionFor(built, user)

    const response = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'a/../b' }))
    assert.equal(response.statusCode, 302)
    assert.match(String(response.headers.location), /#user-policy$/)
    const text = flashText(response, 'error')
    assert.match(text, /allowPaths/)
    assert.match(text, /a\/\.\.\/b/)
    assert.equal(store.getPolicy(user.id, null), undefined)
    assert.equal(policyAudits(store, 'settings.policy_documents'), 0)
  })
})

test('#1617 an existing /secrets row is not refused by an unrelated save', async () => {
  // Acceptance 2: only a field whose input differs from the stored row is
  // validated. `/secrets` is legal after #1601 normalises it, so this is a
  // regression guard for the "validate the old value" mistake as much as for
  // the dot-segment rule: the stored value must pass through byte for byte.
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = owner(store, 'routes-legacy')
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: '/secrets', denyPaths: null })
    const { cookie, csrf } = sessionFor(built, user)

    const response = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: '/secrets', denyPaths: 'docs/**' }))
    assert.equal(response.statusCode, 302)
    assert.equal(flashText(response, 'error'), '', 'an unchanged historical value must not fail the save')
    assert.equal(store.getPolicy(user.id, repo.id)?.allowPaths, '/secrets', 'the old value is stored byte for byte')
    assert.equal(store.getPolicy(user.id, repo.id)?.denyPaths, 'docs/**')
    assert.equal(policyAudits(store, 'repo.policy_documents'), 1)
  })
})

test('#1617 switch off refuses both doors before the form is read', async () => {
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = owner(store, 'routes-off')
    const { cookie, csrf } = sessionFor(built, user)

    const repoPost = await post(built, `/repos/${repo.id}/policy`, cookie, formBody({ csrf, allowPaths: 'src/*' }))
    assert.match(flashText(repoPost, 'error'), /未启用/)
    assert.equal(store.getPolicy(user.id, repo.id), undefined)

    const userPost = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'src/*' }))
    assert.match(flashText(userPost, 'error'), /未启用/)
    assert.equal(store.getPolicy(user.id, null), undefined)
  })
})

test('#1617 the user door still refuses a body that names another user', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user: actor } = owner(store, 'routes-csrf-actor')
    const victim = makeUser(store, { login: 'routes-victim', status: 'approved' })
    const { cookie, csrf } = sessionFor(built, actor)

    const response = await post(built, '/settings/policy', cookie, formBody({ csrf, allowPaths: 'src/*', userId: victim.id }))
    assert.equal(response.statusCode, 403)
    assert.equal(store.getPolicy(victim.id, null), undefined)
    assert.equal(store.getPolicy(actor.id, null), undefined)
  })
})
