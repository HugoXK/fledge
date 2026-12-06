import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { sha256Hex } from '../src/lib/secrets.js'
import { flashOf, formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #1667/#1668/#1672/#1673/#1674: five admin defects that share one surface —
// the admin console decides what an operator may do with a stale cookie, and
// the webhook retry button is the only recovery entry an operator has.

const TIE = '2026-01-01T00:00:00.000Z'

function clearRecentAuth(store: Store, raw: string): void {
  store.run(`UPDATE sessions SET recent_auth_at = NULL WHERE id_hash = '${sha256Hex(raw)}'`)
}

async function build(rateLimit?: { destructiveMax?: number }) {
  const config = testConfig()
  if (rateLimit?.destructiveMax !== undefined) config.rateLimit.destructive.max = rateLimit.destructiveMax
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  return { built, store, config }
}

// #1667: `webhook_deliveries` had one sort column, so deliveries that share a
// millisecond had no total order and the next page could repeat or skip a row.
test('webhook delivery paging orders ties by rowid, so pages never overlap or drop a row', async () => {
  const { built, store } = await build()
  try {
    for (const id of ['delivery-a', 'delivery-b', 'delivery-c']) {
      store.claimWebhookDelivery(id, 'push', null, { payloadJson: '{"ok":true}' })
    }
    store.run('UPDATE webhook_deliveries SET received_at = ?', TIE)

    const first = store.listWebhookDeliveries({}, 2, 0).map((row) => row.delivery_id)
    const second = store.listWebhookDeliveries({}, 2, 2).map((row) => row.delivery_id)
    assert.deepEqual(first, ['delivery-c', 'delivery-b'], 'ties must sort by rowid DESC, the same tie-break newestJobOrder uses')
    assert.deepEqual(second, ['delivery-a'])
    assert.deepEqual([...first, ...second].sort(), ['delivery-a', 'delivery-b', 'delivery-c'], 'the two pages cover every tied row exactly once')

    assert.deepEqual(store.listWebhookDeliveries({}, 2, 0).map((row) => row.delivery_id), first, 'replaying the same page returns the same order')
    assert.equal(store.countWebhookDeliveries({}), 3, 'the total is unchanged by the tie-break')

    // The bound is that the page order does not depend on which index the
    // planner picks. A future `ON webhook_deliveries(received_at DESC)`
    // migration flips the tie order of a single-column ORDER BY (oldest rowid
    // first), which is exactly how a row lands on two pages.
    const indexed = new Store(':memory:')
    try {
      indexed.run('CREATE INDEX webhook_deliveries_received_desc_idx ON webhook_deliveries(received_at DESC)')
      for (const id of ['indexed-a', 'indexed-b', 'indexed-c']) {
        indexed.claimWebhookDelivery(id, 'push', null, { payloadJson: '{"ok":true}' })
      }
      indexed.run('UPDATE webhook_deliveries SET received_at = ?', TIE)
      assert.deepEqual(
        indexed.listWebhookDeliveries({}, 2, 0).map((row) => row.delivery_id),
        ['indexed-c', 'indexed-b'],
        'a DESC index must not turn the tie-break back into insertion order',
      )
      assert.deepEqual(indexed.listWebhookDeliveries({}, 2, 2).map((row) => row.delivery_id), ['indexed-a'])
    } finally {
      indexed.close()
    }
  } finally {
    await built.close()
  }
})

// #1672: `payload_json ?? '{}'` turned a historical NULL payload into a
// successful no-op replay: the row went `processed`, the error text vanished
// and nothing was resent.
test('a retry with no stored payload is refused before the row is claimed', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'payload-admin', status: 'approved', superadmin: true })
    const session = sessionFor(built, admin)
    for (const [id, payload] of [['delivery-null', null], ['delivery-empty', ''], ['delivery-blank', '   ']] as const) {
      store.claimWebhookDelivery(id, 'ping', null, { payloadJson: payload })
      store.finishWebhookDelivery(id, 'failed', 'stored failure text')
      const before = store.getWebhookDelivery(id)!
      const retry = await built.app.inject({
        method: 'POST',
        url: `/admin/webhooks/${id}/retry`,
        headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload: formBody({ csrf: session.csrf }),
      })
      assert.equal(retry.statusCode, 302)
      assert.match(String(flashOf(retry)?.error?.text ?? ''), /没有可重试的 payload/, 'a payload-less retry must be refused, not reported as success')
      const after = store.getWebhookDelivery(id)!
      assert.equal(after.status, 'failed', 'the row must stay failed')
      assert.equal(after.error, before.error, 'the stored error text must survive byte for byte')
      assert.equal(after.processed_at, before.processed_at, 'the refusal must not touch the row at all')
    }
    assert.equal(store.listAudit(50).filter((row) => row.action === 'admin.webhook_retry').length, 0, 'a refused retry writes no retry audit')

    const legal = await built.app.inject({
      method: 'POST',
      url: '/admin/webhooks/delivery-null/retry',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf }),
    })
    assert.equal(legal.statusCode, 302)
    assert.equal(store.getWebhookDelivery('delivery-null')?.status, 'failed', 'still refused without a payload')
    assert.match(String(flashOf(legal)?.error?.text ?? ''), /没有可重试的 payload/)
  } finally {
    await built.close()
  }
})

// #1674: the retry route refused any row whose status was not `failed` before
// `claimWebhookDelivery` could take over an expired lease, so a delivery stuck
// `processing` was visible, clickable and impossible to recover.
test('a delivery stuck in processing past its lease is recovered by retry', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'stuck-admin', status: 'approved', superadmin: true })
    const session = sessionFor(built, admin)
    const old = new Date(Date.now() - 6 * 60_000).toISOString()
    store.claimWebhookDelivery('delivery-stuck', 'ping', null, { payloadJson: '{"zen":"keep it simple"}' })
    store.run('UPDATE webhook_deliveries SET received_at = ? WHERE delivery_id = ?', old, 'delivery-stuck')

    const retry = await built.app.inject({
      method: 'POST',
      url: '/admin/webhooks/delivery-stuck/retry',
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf }),
    })
    assert.equal(retry.statusCode, 302)
    assert.match(String(flashOf(retry)?.notice?.text ?? ''), /Webhook 已重试/, 'an expired lease must be retryable, not refused as "only failed"')
    const row = store.getWebhookDelivery('delivery-stuck')!
    assert.equal(row.status, 'processed')
    assert.notEqual(row.processed_at, null)
    assert.equal(store.listAudit(50).filter((entry) => entry.action === 'admin.webhook_retry').length, 1, 'one successful retry writes one audit row')
  } finally {
    await built.close()
  }
})

test('a delivery still inside its lease is not retried twice', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'lease-admin', status: 'approved', superadmin: true })
    const session = sessionFor(built, admin)
    store.claimWebhookDelivery('delivery-fresh', 'ping', null, { payloadJson: '{"zen":"fresh"}' })
    store.claimWebhookDelivery('delivery-done', 'push', null, { payloadJson: '{"zen":"done"}' })
    store.finishWebhookDelivery('delivery-done', 'processed', null)

    for (const id of ['delivery-fresh', 'delivery-done']) {
      const retry = await built.app.inject({
        method: 'POST',
        url: `/admin/webhooks/${id}/retry`,
        headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload: formBody({ csrf: session.csrf }),
      })
      assert.equal(retry.statusCode, 302)
      assert.match(String(flashOf(retry)?.error?.text ?? ''), /正在重试中或已经处理过/, `${id} must stay refused`)
    }
    assert.equal(store.getWebhookDelivery('delivery-fresh')?.status, 'processing', 'a live lease must not be stolen')
    assert.equal(store.listAudit(50).filter((entry) => entry.action === 'admin.webhook_retry').length, 0)
  } finally {
    await built.close()
  }
})

// #1668: opening private/HTTP model endpoints moves repository content out of
// the network, but the switch asked for nothing beyond a live superadmin cookie.
test('a stale session cannot open private model access for a user', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'models-admin', status: 'approved', superadmin: true })
    const target = makeUser(store, { login: 'models-target', status: 'approved' })
    const { raw, cookie, csrf } = sessionFor(built, admin)
    clearRecentAuth(store, raw)

    const refused = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${target.id}/private-models`,
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf, allow: '1' }),
    })
    assert.equal(refused.statusCode, 302)
    assert.match(String(refused.headers.location), /^\/auth\/github\/reauthorize\?next=/, 'a stale session must confirm identity first')
    assert.equal(store.userById(target.id)?.allow_private_models, 0, 'the switch must not move on a stale cookie')
    const audit = store.listAudit(50).find((row) => row.action === 'recent_auth_required')
    assert.ok(audit !== undefined, 'the refusal is audited')
    assert.match(String(audit.detail), /^admin\.user\.private_models /, 'the audit names the action, not just the path')
    assert.equal(store.listAudit(50).some((row) => row.action === 'admin.private_models'), false, 'no success audit row on refusal')
  } finally {
    await built.close()
  }
})

test('a fresh session still opens private model access, and the 404 answers before the auth gate', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'models-fresh', status: 'approved', superadmin: true })
    const target = makeUser(store, { login: 'models-fresh-target', status: 'approved' })
    const session = sessionFor(built, admin)

    const fresh = await built.app.inject({
      method: 'POST',
      url: `/admin/users/${target.id}/private-models`,
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, allow: '1' }),
    })
    assert.equal(fresh.statusCode, 302)
    assert.match(String(flashOf(fresh)?.notice?.text ?? ''), /已允许这个用户配置/, 'the success path keeps its notice')
    assert.equal(store.userById(target.id)?.allow_private_models, 1, 'a fresh session writes the switch')
    assert.equal(store.listAudit(50).filter((row) => row.action === 'admin.private_models').length, 1)

    const { raw, cookie, csrf } = sessionFor(built, admin)
    clearRecentAuth(store, raw)
    const missing = await built.app.inject({
      method: 'POST',
      url: '/admin/users/usr_does_not_exist/private-models',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf, allow: '1' }),
    })
    assert.equal(missing.statusCode, 403, 'the role guard answers before the recent-auth gate, so a stale session learns nothing it would not learn fresh')
  } finally {
    await built.close()
  }
})

test('opening private model access is paced as a destructive action', async () => {
  const { built, store } = await build({ destructiveMax: 1 })
  try {
    const admin = makeUser(store, { login: 'models-limit', status: 'approved', superadmin: true })
    const target = makeUser(store, { login: 'models-limit-target', status: 'approved' })
    const session = sessionFor(built, admin)
    const post = (allow: string) => built.app.inject({
      method: 'POST',
      url: `/admin/users/${target.id}/private-models`,
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf: session.csrf, allow }),
    })
    assert.equal((await post('1')).statusCode, 302)
    const limited = await post('0')
    assert.equal(limited.statusCode, 429, 'the second switch inside the window is refused as too many')
    assert.equal(store.userById(target.id)?.allow_private_models, 1, 'the limited request wrote nothing')
  } finally {
    await built.close()
  }
})

// #1673: the deployment and rollback POSTs are the only evidence the drift
// panel and `/api/admin/deployments` have, and a stale admin cookie could write
// them while a real release dispatch already needed a fresh confirmation.
test('a stale session cannot record a deployment or a rollback', async () => {
  const { built, store } = await build()
  try {
    const admin = makeUser(store, { login: 'deploy-admin', status: 'approved', admin: true })
    const { raw, cookie, csrf } = sessionFor(built, admin)
    clearRecentAuth(store, raw)

    for (const path of ['/admin/deployments/promote', '/admin/deployments/rollback']) {
      const refused = await built.app.inject({
        method: 'POST',
        url: path,
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload: formBody({ csrf }),
      })
      assert.equal(refused.statusCode, 302)
      assert.match(String(refused.headers.location), /^\/auth\/github\/reauthorize\?next=/, `${path} must ask for a fresh confirmation`)
    }
    assert.equal(store.listDeployments(null, 500).length, 0, 'no deployment row is written on refusal')
    assert.equal(store.listAudit(50).some((row) => row.action === 'deployment.promoted'), false)
    assert.equal(store.listAudit(50).some((row) => row.action === 'deployment.rollback_recorded'), false)
    const details = store.listAudit(50).filter((row) => row.action === 'recent_auth_required').map((row) => String(row.detail))
    assert.ok(details.some((detail) => detail.startsWith('deployment.promote ')), 'the promote refusal names deployment.promote')
    assert.ok(details.some((detail) => detail.startsWith('deployment.rollback ')), 'the rollback refusal names deployment.rollback')
  } finally {
    await built.close()
  }
})
