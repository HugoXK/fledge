import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, formBody, makeUser, sessionFor, testConfig } from './helpers.js'

test('#2006 an empty, missing or whitespace-only quota is refused instead of set to zero', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const admin = makeUser(store, { login: 'quota-admin', superadmin: true, status: 'approved' })
    const target = makeUser(store, { login: 'quota-target', status: 'approved', quota: 50 })
    const { cookie, csrf } = sessionFor(built, admin)
    const headers = { cookie, 'content-type': 'application/x-www-form-urlencoded' }
    const post = (values: Record<string, string | number | undefined>) => built.app.inject({
      method: 'POST',
      url: `/admin/users/${target.id}/quota`,
      headers,
      payload: formBody({ csrf, ...values }),
    })
    const quota = () => store.userById(target.id)?.quota_cny
    const audits = () => store.listAudit(100).filter((row) => row.action === 'admin.quota')

    const empty = await post({ quota: '' })
    assert.equal(empty.statusCode, 400)
    assert.match(empty.body, /额度必须是 0–10000 之间的数字/)
    assert.equal(quota(), 50)
    assert.equal(audits().length, 0)

    const missing = await post({})
    assert.equal(missing.statusCode, 400)
    assert.equal(quota(), 50)
    assert.equal(audits().length, 0)

    const whitespace = await post({ quota: '   ' })
    assert.equal(whitespace.statusCode, 400)
    assert.equal(quota(), 50)
    assert.equal(audits().length, 0)

    const zero = await post({ quota: '0' })
    assert.equal(zero.statusCode, 302)
    assert.equal(quota(), 0)
    assert.equal(audits().length, 1)

    const decimal = await post({ quota: '12.5' })
    assert.equal(decimal.statusCode, 302)
    assert.equal(quota(), 12.5)
    assert.equal(audits().length, 2)

    const maximum = await post({ quota: '10000' })
    assert.equal(maximum.statusCode, 302)
    assert.equal(quota(), 10_000)
    assert.equal(audits().length, 3)

    for (const invalid of ['10000.1', '-1', 'abc']) {
      const response = await post({ quota: invalid })
      assert.equal(response.statusCode, 400)
      assert.equal(quota(), 10_000)
      assert.equal(audits().length, 3)
    }

    const unlimited = await post({ quota: '', unlimited: '1' })
    assert.equal(unlimited.statusCode, 302)
    assert.equal(store.userById(target.id)?.quota_unlimited, 1)
    assert.equal(audits().length, 4)
    assert.match(String(audits()[0]?.detail ?? ''), /unlimited/)
  } finally {
    await built.close()
  }
})
