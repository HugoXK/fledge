// #2004: a revoke reports success and writes token.revoked only when the
// caller's own live token was actually revoked. Missing, foreign and already
// revoked ids answer the same error and leave the audit log untouched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { randomToken, sha256Hex } from '../src/lib/secrets.js'
import { MemoryMailer, flashOf, formBody, makeUser, sessionFor, testConfig } from './helpers.js'

function createToken(store: Store, userId: string, id: string): string {
  const raw = `flg_${randomToken(32)}`
  store.createApiToken({
    id,
    userId,
    kind: 'pat',
    name: id,
    tokenHash: sha256Hex(raw),
    prefix: raw.slice(0, 8),
    repoId: null,
    scope: 'gateway',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  })
  return raw
}

async function withApp(run: (built: Awaited<ReturnType<typeof buildApp>>) => Promise<void>): Promise<void> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    await run(built)
  } finally {
    await built.close()
  }
}

async function revoke(built: Awaited<ReturnType<typeof buildApp>>, user: ReturnType<typeof makeUser>, id: string) {
  const session = sessionFor(built, user)
  return built.app.inject({
    method: 'POST',
    url: `/settings/tokens/${id}/revoke`,
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf: session.csrf }),
  })
}

test('#2004: revoking an unknown or foreign token is an error with no audit, and the token stays live', async () => {
  await withApp(async (built) => {
    const owner = makeUser(built.store, { login: 'revoke-owner', status: 'approved' })
    const other = makeUser(built.store, { login: 'revoke-other', status: 'approved' })
    const raw = createToken(built.store, owner.id, 'tok_owned')

    const unknown = await revoke(built, other, 'tok_missing')
    assert.equal(unknown.statusCode, 302)
    assert.ok(flashOf(unknown)?.error, 'unknown revoke did not land on the error path')
    assert.equal(built.store.listAudit(200).filter((row) => row.action === 'token.revoked').length, 0)

    const foreign = await revoke(built, other, 'tok_owned')
    assert.equal(foreign.statusCode, 302)
    assert.ok(flashOf(foreign)?.error, 'foreign revoke did not land on the error path')
    assert.equal(built.store.listApiTokens(owner.id).some((row) => row.id === 'tok_owned'), true, 'the foreign token was revoked')
    assert.equal(built.store.listAudit(200).filter((row) => row.action === 'token.revoked').length, 0)

    const live = await built.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${raw}` } })
    assert.equal(live.statusCode, 200, 'the owner token stopped working after a foreign revoke')
  })
})

test('#2004: revoking an already revoked token is an error and writes no second audit', async () => {
  await withApp(async (built) => {
    const owner = makeUser(built.store, { login: 'revoke-twice', status: 'approved' })
    createToken(built.store, owner.id, 'tok_twice')

    const first = await revoke(built, owner, 'tok_twice')
    assert.equal(first.statusCode, 302)
    assert.ok(flashOf(first)?.notice, 'first revoke did not report success')
    assert.equal(built.store.listAudit(200).filter((row) => row.action === 'token.revoked').length, 1)

    const second = await revoke(built, owner, 'tok_twice')
    assert.equal(second.statusCode, 302)
    assert.ok(flashOf(second)?.error, 'second revoke did not land on the error path')
    assert.equal(built.store.listAudit(200).filter((row) => row.action === 'token.revoked').length, 1)
  })
})

test('#2004: the store reports whether a token was actually revoked', async () => {
  const store = new Store(':memory:')
  try {
    const owner = makeUser(store, { login: 'revoke-store-owner' })
    const other = makeUser(store, { login: 'revoke-store-other' })
    createToken(store, owner.id, 'tok_store')
    assert.equal(store.revokeApiToken('tok_missing', owner.id), false)
    assert.equal(store.revokeApiToken('tok_store', other.id), false)
    assert.equal(store.revokeApiToken('tok_store', owner.id), true)
    assert.equal(store.revokeApiToken('tok_store', owner.id), false)
  } finally {
    store.close()
  }
})
