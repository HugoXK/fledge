import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import type { AuditRow } from '../src/db.js'
import { adminTrialsPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

// #2093: malformed purge audit numbers must be skipped instead of rendered as
// NaN, Infinity, negative counts or fractional rows.

function renderAudit(locale: 'en' | 'zh', detail: string): string {
  const store = new Store(':memory:')
  try {
    const config = testConfig()
    const user = makeUser(store, { login: 'trial-purge-viewer', status: 'approved', superadmin: true })
    const viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
    const audit: AuditRow = {
      id: 1,
      at: '2026-12-21T00:00:00.000Z',
      user_id: null,
      action: 'trial.purged',
      detail,
      prev_hash: null,
      hash: null,
    }
    return adminTrialsPage({ config, locale, viewer, rows: [], filter: 'all', purges: [audit] })
  } finally {
    store.close()
  }
}

function purgeRow(html: string): string {
  const match = html.match(/<tr data-purge-audit="1">[\s\S]*?<\/tr>/)
  assert.ok(match, 'the purge audit row is rendered')
  return match[0]
}

function detailWith(rows: unknown, spend: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ reason: 'trial ended', operator: 'ops', rows, spend, ...extra })
}

test('trials page: malformed rows and spend values are skipped while valid ones render', () => {
  const detail = detailWith(
    { jobs: -3, repos: 1.5, events: 3 },
    {
      buckets: [
        { currency: 'USD', amount: 'Infinity', requests: 2 },
        { currency: 'USD', amount: 1, requests: 2 },
      ],
      unknownRequests: 2,
    },
  )
  const row = purgeRow(renderAudit('en', detail))
  assert.match(row, /3 rows/)
  assert.match(row, /USD 1\.0000 \(2\)/)
  assert.match(row, /2 unpriced/)
  assert.doesNotMatch(row, /1\.5 rows/)
  assert.doesNotMatch(row, /NaN/)
  assert.doesNotMatch(row, /Infinity/)
})

test('trials page: legal purge values keep the existing English and Chinese text', () => {
  const detail = detailWith({ jobs: 2, repos: 3 }, { buckets: [{ currency: 'USD', amount: 1, requests: 2 }], unknownRequests: 1 })
  const en = purgeRow(renderAudit('en', detail))
  assert.match(en, /5 rows/)
  assert.match(en, /USD 1\.0000 \(2\)/)
  assert.match(en, /1 unpriced/)
  const zh = purgeRow(renderAudit('zh', detail))
  assert.match(zh, /5 行/)
  assert.match(zh, /USD 1\.0000 \(2\)/)
  assert.match(zh, /1 条未计价/)
})

test('trials page: a bad amount skips the whole bucket', () => {
  const cases: Array<{ label: string; detail: string }> = [
    { label: 'string abc', detail: detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: 'abc', requests: 2 }] }) },
    { label: 'string Infinity', detail: detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: 'Infinity', requests: 2 }] }) },
    { label: 'negative', detail: detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: -1, requests: 2 }] }) },
    { label: 'null', detail: detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: null, requests: 2 }] }) },
    { label: 'missing', detail: detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', requests: 2 }] }) },
    {
      label: 'raw 1e309',
      detail: '{"reason":"trial ended","operator":"ops","rows":{"jobs":1},"spend":{"buckets":[{"currency":"USD","amount":1e309,"requests":2}]}}',
    },
  ]
  for (const entry of cases) {
    const row = purgeRow(renderAudit('en', entry.detail))
    assert.doesNotMatch(row, /USD/, `${entry.label}: bad amount rendered a bucket`)
    assert.doesNotMatch(row, /NaN/, `${entry.label}: NaN rendered`)
    assert.doesNotMatch(row, /Infinity/, `${entry.label}: Infinity rendered`)
    assert.doesNotMatch(row, /-1\.0000/, `${entry.label}: negative amount rendered`)
  }
})

test('trials page: zero amount and zero requests are valid bucket values', () => {
  const zeroAmount = purgeRow(renderAudit('en', detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: 0, requests: 2 }] })))
  assert.match(zeroAmount, /USD 0\.0000 \(2\)/)
  const zeroRequests = purgeRow(renderAudit('en', detailWith({ jobs: 1 }, { buckets: [{ currency: 'USD', amount: 1, requests: 0 }] })))
  assert.match(zeroRequests, /USD 1\.0000 \(0\)/)
})

test('trials page: a bad currency or requests skips the whole bucket', () => {
  const badCurrency: Array<{ label: string; bucket: Record<string, unknown> }> = [
    { label: 'numeric currency', bucket: { currency: 123, amount: 7.25, requests: 1 } },
    { label: 'missing currency', bucket: { amount: 7.25, requests: 1 } },
    { label: 'null currency', bucket: { currency: null, amount: 7.25, requests: 1 } },
  ]
  for (const entry of badCurrency) {
    const row = purgeRow(renderAudit('en', detailWith({ jobs: 1 }, { buckets: [entry.bucket] })))
    assert.doesNotMatch(row, /7\.2500/, `${entry.label}: skipped to be absent`)
    assert.doesNotMatch(row, /NaN|Infinity/, `${entry.label}: bad currency rendered a number error`)
  }
  const badRequests: Array<{ label: string; bucket: Record<string, unknown> }> = [
    { label: 'string requests', bucket: { currency: 'USD', amount: 7.25, requests: '2' } },
    { label: 'negative requests', bucket: { currency: 'USD', amount: 7.25, requests: -1 } },
    { label: 'fractional requests', bucket: { currency: 'USD', amount: 7.25, requests: 2.5 } },
    { label: 'missing requests', bucket: { currency: 'USD', amount: 7.25 } },
  ]
  for (const entry of badRequests) {
    const row = purgeRow(renderAudit('en', detailWith({ jobs: 1 }, { buckets: [entry.bucket] })))
    assert.doesNotMatch(row, /7\.2500/, `${entry.label}: skipped to be absent`)
    assert.doesNotMatch(row, /NaN|Infinity/, `${entry.label}: bad requests rendered a number error`)
  }
  const rawOverflow = purgeRow(renderAudit(
    'en',
    '{"reason":"trial ended","operator":"ops","rows":{"jobs":1},"spend":{"buckets":[{"currency":"USD","amount":7.25,"requests":1e309}]}}',
  ))
  assert.doesNotMatch(rawOverflow, /7\.2500/)
  assert.doesNotMatch(rawOverflow, /NaN|Infinity/)
})

test('trials page: bad unknownRequests values render no unpriced text', () => {
  const cases: Array<{ label: string; detail: string }> = [
    { label: 'fractional', detail: detailWith({ jobs: 1 }, { buckets: [], unknownRequests: 2.5 }) },
    { label: 'negative', detail: detailWith({ jobs: 1 }, { buckets: [], unknownRequests: -1 }) },
    { label: 'string', detail: detailWith({ jobs: 1 }, { buckets: [], unknownRequests: '2' }) },
    { label: 'zero', detail: detailWith({ jobs: 1 }, { buckets: [], unknownRequests: 0 }) },
    {
      label: 'raw 1e309',
      detail: '{"reason":"trial ended","operator":"ops","rows":{"jobs":1},"spend":{"buckets":[],"unknownRequests":1e309}}',
    },
  ]
  for (const entry of cases) {
    const row = purgeRow(renderAudit('en', entry.detail))
    assert.doesNotMatch(row, /unpriced|未计价/, `${entry.label}: bad unknownRequests rendered`)
    assert.doesNotMatch(row, /NaN|Infinity/, `${entry.label}: bad unknownRequests rendered a number error`)
  }
})

test('trials page: bad rows values are skipped without hiding valid counts', () => {
  const rawOverflow = purgeRow(renderAudit(
    'en',
    '{"reason":"trial ended","operator":"ops","rows":{"a":-3,"b":1.5,"c":1e309,"d":3,"e":"4"},"spend":{"buckets":[]}}',
  ))
  assert.match(rawOverflow, /3 rows/)
  assert.doesNotMatch(rawOverflow, /NaN|Infinity|\[object Object\]|-3|1\.5/)

  const stringRows = purgeRow(renderAudit('en', detailWith('nope', { buckets: [] })))
  assert.doesNotMatch(stringRows, /\d+ rows/)
  assert.doesNotMatch(stringRows, /NaN|Infinity|\[object Object\]/)

  const nullRows = purgeRow(renderAudit('en', detailWith(null, { buckets: [] })))
  assert.doesNotMatch(nullRows, /\d+ rows/)
  assert.doesNotMatch(nullRows, /NaN|Infinity|\[object Object\]/)

  const mixedRows = purgeRow(renderAudit('en', detailWith({ a: { count: 9 }, b: null, c: 2 }, { buckets: [] })))
  assert.match(mixedRows, /2 rows/)
  assert.doesNotMatch(mixedRows, /\[object Object\]|NaN|Infinity/)
})

test('trials page: reason and operator stay escaped', () => {
  const row = purgeRow(renderAudit(
    'en',
    detailWith({ jobs: 1 }, { buckets: [] }, { reason: '<script>alert(1)</script>', operator: '<b>ops</b>' }),
  ))
  assert.match(row, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(row, /&lt;b&gt;ops&lt;\/b&gt;/)
  assert.doesNotMatch(row, /<script>alert\(1\)<\/script>/)
  assert.doesNotMatch(row, /<b>ops<\/b>/)
})
