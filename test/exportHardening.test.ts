import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, makeTerminalJob, makeUser, sessionFor, testConfig } from './helpers.js'

async function harness(): Promise<{ built: Awaited<ReturnType<typeof buildApp>>; store: Store }> {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  return { built, store }
}

function repoFor(store: Store, userId: string, id: string): string {
  return store.createRepo({ id, userId, owner: 'o', name: id, defaultBranch: 'main', tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440 }).id
}

function insertAuditAt(store: Store, userId: string | null, at: string, action: string, detail: string): void {
  // Fixed instants need a direct insert: `store.audit` always stamps now. The
  // chain columns stay null, which is the legacy-row shape the reader accepts.
  store.run('INSERT INTO audit_log (at, user_id, action, detail) VALUES (?, ?, ?, ?)', at, userId, action, detail)
}

test('#1659: both CSV exports neutralise the lead characters a spreadsheet evaluates', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'csv-admin', admin: true, status: 'approved' })
    const user = makeUser(store, { login: 'csv-user', status: 'approved' })
    for (const detail of ['=1+1', '+SUM(A1)', '-2+3', '@x', '\tx', 'ok', '"a,b"']) store.audit(user.id, 'inject.test', detail)
    const repoId = repoFor(store, user.id, 'repo_csv')
    makeTerminalJob(store, { id: '=job', repoId, userId: user.id, trigger: 'manual', goal: 'goal', callbackHash: 'cb-csv', platformTokenHash: '', kind: 'iterate' })
    const { cookie } = sessionFor(built, admin)

    const audit = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=inject.test', headers: { cookie } })
    assert.equal(audit.statusCode, 200)
    const lines = audit.body.split('\n')
    assert.equal(lines[0], 'at,user_id,action,detail', 'the header keeps its exact bytes')
    assert.match(audit.body, /,inject\.test,'=1\+1(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,'\+SUM\(A1\)(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,'-2\+3(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,'@x(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,'\tx(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,ok(?:\n|$)/)
    assert.match(audit.body, /,inject\.test,"""a,b"""(?:\n|$)/, 'a cell that was already quoted stays quoted, with no extra apostrophe')

    const jobs = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv', headers: { cookie } })
    assert.equal(jobs.statusCode, 200)
    assert.match(jobs.body, /\n'=job,/, 'the job export runs the same cell helper')
  } finally {
    await built.close()
  }
})

test('#1660: admin search and both exports treat LIKE wildcards as text', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'like-admin', admin: true, status: 'approved' })
    const user = makeUser(store, { login: 'like-user', status: 'approved' })
    for (const detail of ['discount 100% off', 'under_score token', 'underXscore token', 'plain gateway row', 'literal \\% mark']) {
      store.audit(user.id, 'like.test', detail)
    }
    store.audit(user.id, 'bulk%export', 'action-percent-row')
    store.audit(user.id, 'bulkXexport', 'action-x-row')
    const repoId = repoFor(store, user.id, 'repo_like')
    makeTerminalJob(store, { id: 'job_like_percent', repoId, userId: user.id, trigger: 'manual', goal: '100% job', callbackHash: 'cb-like-1', platformTokenHash: '', kind: 'iterate' })
    makeTerminalJob(store, { id: 'job_like_plain', repoId, userId: user.id, trigger: 'manual', goal: 'plain job', callbackHash: 'cb-like-2', platformTokenHash: '', kind: 'iterate' })
    const { cookie } = sessionFor(built, admin)

    const percent = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=like.test&q=%25', headers: { cookie } })
    assert.equal(percent.statusCode, 200)
    assert.match(percent.body, /discount 100% off/, 'a typed % finds the literal percent')
    assert.doesNotMatch(percent.body, /under_score token/, 'and no longer matches every row')

    const underscore = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=like.test&q=under_score', headers: { cookie } })
    assert.match(underscore.body, /under_score token/, 'a typed _ finds the literal underscore')
    assert.doesNotMatch(underscore.body, /underXscore token/, 'and is not a single-character wildcard')

    const escaped = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=like.test&q=%5C%25', headers: { cookie } })
    assert.match(escaped.body, /literal \\% mark/, 'an escaped % is matched literally')
    assert.doesNotMatch(escaped.body, /discount 100% off/)

    const plain = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=like.test&q=gateway', headers: { cookie } })
    assert.match(plain.body, /plain gateway row/, 'ordinary text still matches')

    const page = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit&q=%25', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /discount 100% off/)
    assert.doesNotMatch(page.body, /under_score token/, 'the page and the CSV agree about what matches')

    const actionPrefix = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=bulk%25', headers: { cookie } })
    assert.match(actionPrefix.body, /action-percent-row/, 'the action prefix is escaped too')
    assert.doesNotMatch(actionPrefix.body, /action-x-row/)

    const jobs = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?q=%25', headers: { cookie } })
    assert.match(jobs.body, /job_like_percent/, 'the job filter uses the same escape')
    assert.doesNotMatch(jobs.body, /job_like_plain/)
  } finally {
    await built.close()
  }
})

test('#1661: the three CSV exports are not cacheable', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'cache-admin', superadmin: true, status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    for (const url of ['/admin/product.csv', '/admin/export/audit.csv', '/admin/export/jobs.csv']) {
      const response = await built.app.inject({ method: 'GET', url, headers: { cookie } })
      assert.equal(response.statusCode, 200, url)
      assert.equal(String(response.headers['cache-control']), 'no-store', `${url} carries no-store`)
      assert.match(String(response.headers['content-type']), /text\/csv/, `${url} stays a CSV`)
      assert.match(String(response.headers['content-disposition']), /attachment; filename="/, `${url} keeps its filename`)
    }
    const preview = `${cookie}; fledge_preview=user`
    const auditPreview = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv', headers: { cookie: preview } })
    assert.equal(auditPreview.statusCode, 403, 'preview still gets no audit file')
    const jobsPreview = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv', headers: { cookie: preview } })
    assert.equal(jobsPreview.statusCode, 403, 'preview still gets no job file')
  } finally {
    await built.close()
  }
})

test('#1662: every window reader rejects an explicit value other than 7 or 30', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'window-admin', superadmin: true, status: 'approved' })
    const user = makeUser(store, { login: 'window-user', status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    const userCookie = sessionFor(built, user).cookie

    const productDefault = await built.app.inject({ method: 'GET', url: '/admin/product', headers: { cookie } })
    assert.equal(productDefault.statusCode, 200)
    assert.match(productDefault.body, /最近 30 天/, 'the product page defaults to 30 days')
    const productSeven = await built.app.inject({ method: 'GET', url: '/admin/product?window=7', headers: { cookie } })
    assert.match(productSeven.body, /最近 7 天/)
    const productInvalid = await built.app.inject({ method: 'GET', url: '/admin/product?window=14', headers: { cookie } })
    assert.equal(productInvalid.statusCode, 400)
    assert.match(productInvalid.body, /window/)
    assert.match(productInvalid.body, /7/)
    assert.match(productInvalid.body, /30/)
    const productEmpty = await built.app.inject({ method: 'GET', url: '/admin/product?window=', headers: { cookie } })
    assert.equal(productEmpty.statusCode, 200)
    assert.match(productEmpty.body, /最近 30 天/, 'an empty value is the default, not a refusal')

    const metricsDefault = await built.app.inject({ method: 'GET', url: '/admin/metrics', headers: { cookie } })
    assert.equal(metricsDefault.statusCode, 200)
    assert.match(metricsDefault.body, /最近 30 天/)
    const metricsInvalid = await built.app.inject({ method: 'GET', url: '/admin/metrics?window=all', headers: { cookie } })
    assert.equal(metricsInvalid.statusCode, 400)
    const refused = store.searchAudit(null, { action: 'admin.window_refused' }, 10, 0)
    assert.match(refused[0]?.detail ?? '', /route=\/admin\/metrics window=3ch#[0-9a-f]{8} accepted=7,30/)

    const csvDefault = await built.app.inject({ method: 'GET', url: '/admin/product.csv', headers: { cookie } })
    assert.match(String(csvDefault.headers['content-disposition']), /product-loop-30d\.csv/)
    const csvSeven = await built.app.inject({ method: 'GET', url: '/admin/product.csv?window=7', headers: { cookie } })
    assert.match(String(csvSeven.headers['content-disposition']), /product-loop-7d\.csv/)
    const csvInvalid = await built.app.inject({ method: 'GET', url: '/admin/product.csv?window=14', headers: { cookie } })
    assert.equal(csvInvalid.statusCode, 400)
    assert.doesNotMatch(String(csvInvalid.headers['content-type']), /text\/csv/, 'a refused export is a page, not a file')

    const dashboardDefault = await built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie: userCookie } })
    assert.equal(dashboardDefault.statusCode, 200)
    assert.match(dashboardDefault.body, /最近 7 天/, 'the dashboard keeps its 7-day default')
    const dashboardThirty = await built.app.inject({ method: 'GET', url: '/dashboard?window=30', headers: { cookie: userCookie } })
    assert.match(dashboardThirty.body, /最近 30 天/)
    const dashboardInvalid = await built.app.inject({ method: 'GET', url: '/dashboard?window=14', headers: { cookie: userCookie } })
    assert.equal(dashboardInvalid.statusCode, 400)

    const readDefault = await built.app.inject({ method: 'GET', url: '/api/read/metrics', headers: { cookie: userCookie } })
    assert.equal(readDefault.statusCode, 200)
    assert.equal(JSON.parse(readDefault.body).windowDays, 7)
    const readThirty = await built.app.inject({ method: 'GET', url: '/api/read/metrics?window=30', headers: { cookie: userCookie } })
    assert.equal(JSON.parse(readThirty.body).windowDays, 30)
    const readInvalid = await built.app.inject({ method: 'GET', url: '/api/read/metrics?window=14', headers: { cookie: userCookie } })
    assert.equal(readInvalid.statusCode, 400)
    assert.equal(JSON.parse(readInvalid.body).error?.type, 'invalid_window')
  } finally {
    await built.close()
  }
})

test('#1665: admin search rejects a non-calendar from/to before counting', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'range-admin', admin: true, status: 'approved' })
    const { cookie } = sessionFor(built, admin)
    insertAuditAt(store, admin.id, '2026-12-01T00:00:00.000Z', 'range.test', 'first-day')
    insertAuditAt(store, admin.id, '2026-12-06T23:59:59.999Z', 'range.test', 'last-moment')
    insertAuditAt(store, admin.id, '2026-12-07T00:00:00.000Z', 'range.test', 'next-day')

    const csv = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=range.test&from=2026-12-01&to=2026-12-06', headers: { cookie } })
    assert.equal(csv.statusCode, 200)
    assert.match(csv.body, /first-day/)
    assert.match(csv.body, /last-moment/, 'to= is inclusive of the whole day')
    assert.doesNotMatch(csv.body, /next-day/)

    const page = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit&action=range.test&from=2026-12-01&to=2026-12-06', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /first-day/)
    assert.match(page.body, /last-moment/)
    assert.doesNotMatch(page.body, /next-day/)

    const badFrom = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit&from=2026-13-45', headers: { cookie } })
    assert.equal(badFrom.statusCode, 400)
    const badTo = await built.app.inject({ method: 'GET', url: '/admin/search?view=audit&to=2026-13-45', headers: { cookie } })
    assert.equal(badTo.statusCode, 400, 'a bad to= used to return every row')
    for (const value of ['2026-02-30', '2026-12-32', '2026-12-01T00:00:00Z']) {
      const refused = await built.app.inject({ method: 'GET', url: `/admin/search?view=audit&from=${encodeURIComponent(value)}`, headers: { cookie } })
      assert.equal(refused.statusCode, 400, value)
    }
    const csvRefused = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?from=not-a-date', headers: { cookie } })
    assert.equal(csvRefused.statusCode, 400)
    assert.doesNotMatch(String(csvRefused.headers['content-type']), /text\/csv/)

    const trail = store.searchAudit(null, { action: 'admin.search_refused' }, 20, 0)
    assert.ok(trail.some((row) => /parameter=from value=10ch#[0-9a-f]{8}/.test(row.detail ?? '')), 'the refusal is audited lossily')
    assert.ok(trail.some((row) => /parameter=to value=10ch#[0-9a-f]{8}/.test(row.detail ?? '')))
  } finally {
    await built.close()
  }
})

test('#1663: exports page by cursor so a concurrent insert cannot duplicate or drop a row', async () => {
  const { built, store } = await harness()
  try {
    const admin = makeUser(store, { login: 'page-admin', admin: true, status: 'approved' })
    const user = makeUser(store, { login: 'page-user', status: 'approved' })
    const { cookie } = sessionFor(built, admin)

    store.transaction(() => {
      for (let i = 0; i < 501; i += 1) store.audit(user.id, 'pages.audit', `row ${String(i)}`)
    })
    let injected = false
    const patch = (name: 'searchAudit' | 'searchAuditAfter'): void => {
      const record = store as unknown as Record<string, unknown>
      const original = record[name]
      if (typeof original !== 'function') return
      record[name] = (...args: unknown[]): unknown => {
        const page = (original as (...rest: unknown[]) => unknown).apply(store, args)
        if (!injected && Array.isArray(page) && page.length > 0) {
          injected = true
          // The export is mid-flight: a newer row arrives after the count and
          // after the first page, which is exactly what OFFSET cannot survive.
          store.audit(user.id, 'pages.audit', 'concurrent row')
        }
        return page
      }
    }
    patch('searchAudit')
    patch('searchAuditAfter')

    const audit = await built.app.inject({ method: 'GET', url: '/admin/export/audit.csv?action=pages.audit', headers: { cookie } })
    assert.equal(audit.statusCode, 200)
    const auditDetails = audit.body.trimEnd().split('\n').slice(1).map((line) => line.split(',').slice(3).join(','))
    assert.equal(auditDetails.length, 501, 'rows equals the count taken before the insert')
    assert.equal(new Set(auditDetails).size, 501, 'no row is exported twice')
    for (let i = 0; i < 501; i += 1) assert.ok(auditDetails.includes(`row ${String(i)}`), `row ${String(i)} is present`)

    const repoId = repoFor(store, user.id, 'repo_pages')
    store.transaction(() => {
      for (let i = 0; i < 501; i += 1) {
        makeTerminalJob(store, { id: `page-job-${String(i)}`, repoId, userId: user.id, trigger: 'manual', goal: 'page goal', callbackHash: `cb-page-${String(i)}`, platformTokenHash: '', kind: 'iterate' })
      }
    })
    let injectedJob = false
    const patchJobs = (name: 'searchJobs' | 'searchJobsAfter'): void => {
      const record = store as unknown as Record<string, unknown>
      const original = record[name]
      if (typeof original !== 'function') return
      record[name] = (...args: unknown[]): unknown => {
        const page = (original as (...rest: unknown[]) => unknown).apply(store, args)
        if (!injectedJob && Array.isArray(page) && page.length > 0) {
          injectedJob = true
          makeTerminalJob(store, { id: 'page-job-concurrent', repoId, userId: user.id, trigger: 'manual', goal: 'page goal', callbackHash: 'cb-page-concurrent', platformTokenHash: '', kind: 'iterate' })
        }
        return page
      }
    }
    patchJobs('searchJobs')
    patchJobs('searchJobsAfter')

    const jobs = await built.app.inject({ method: 'GET', url: '/admin/export/jobs.csv?status=succeeded&kind=iterate', headers: { cookie } })
    assert.equal(jobs.statusCode, 200)
    const jobIds = jobs.body.trimEnd().split('\n').slice(1).map((line) => line.split(',')[0])
    assert.equal(jobIds.length, 501, 'the job export also keeps the counted set')
    assert.equal(new Set(jobIds).size, 501, 'no job appears twice')
    for (let i = 0; i < 501; i += 1) assert.ok(jobIds.includes(`page-job-${String(i)}`), `job ${String(i)} is present`)
  } finally {
    await built.close()
  }
})
