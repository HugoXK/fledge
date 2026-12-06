import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'
import { decodeFlash, FLASH_COOKIE } from '../src/lib/flash.js'

// #1626: the settings save coerced four budget fields with `Number(value) || 0`.
// A typo became `0`, and `0` is this page's own word for "no cap" — the row is
// deleted and the save reports success, so a pasted `1O0` silently removed the
// ceiling. Only a present, non-empty value that is not a plain number may be
// refused; an empty field still means "no cap".
async function harness() {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'budget-owner', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_budget',
    userId: user.id,
    owner: 'o',
    name: 'budget',
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  store.updateRepo(repo.id, { monthly_budget_cny: 42, job_budget_cny: 7 })
  store.setBudgetScope({ kind: 'repository', id: repo.id, capCny: 500, action: 'alert' })
  const session = sessionFor(built, user)
  const save = async (fields: Record<string, string>) => built.app.inject({
    method: 'POST',
    url: `/repos/${repo.id}/settings`,
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf: session.csrf, repoRole: 'maintainer', targetBranch: 'main', goal: '', ...fields }),
  })
  return { store, repo, save, close: () => built.close() }
}

for (const [field, value] of [
  ['monthlyBudget', '12,5'],
  ['jobBudget', '1O0'],
  ['repoBudget', 'abc'],
  ['principalBudget', '-1'],
  ['monthlyBudget', '10001'],
] as const) {
  test(`#1626 ${field}=${value} is refused and writes nothing`, async () => {
    const h = await harness()
    try {
      const before = h.store.getRepo(h.repo.id)!
      const scopesBefore = h.store.listBudgetScopes().map((row) => `${row.kind}:${row.id}:${row.cap_cny}`).join(',')
      const auditBefore = h.store.listAudit(200).length
      const response = await h.save({ [field]: value })
      assert.equal(response.statusCode, 302)
      const location = decodeURIComponent(String(response.headers.location))
      assert.match(location, /#repo-settings/)
      assert.match(location, new RegExp(`field=${field}`))
      // The refusal's message leaves the Location as a one-shot flash cookie
      // (#472); the code is the refusal's event id, so the page still knows
      // which field it must mark and focus.
      const flash = decodeFlash(response.cookies.find((cookie) => cookie.name === FLASH_COOKIE)?.value)
      assert.ok(flash?.error !== undefined, 'the refusal carried no message')
      assert.match(flash!.error!.key, /^INVALID_FIELD:/)
      assert.ok(flash!.error!.text !== undefined && flash!.error!.text.length > 0)
      const after = h.store.getRepo(h.repo.id)!
      assert.equal(after.monthly_budget_cny, before.monthly_budget_cny)
      assert.equal(after.job_budget_cny, before.job_budget_cny)
      assert.equal(after.stage_mode, before.stage_mode)
      assert.equal(h.store.listBudgetScopes().map((row) => `${row.kind}:${row.id}:${row.cap_cny}`).join(','), scopesBefore)
      assert.equal(h.store.listAudit(200).length, auditBefore, 'a refused save still wrote an audit row')
    } finally {
      await h.close()
    }
  })
}

test('#1626 a fractional budget is stored as the number the operator typed', async () => {
  const h = await harness()
  try {
    const response = await h.save({ monthlyBudget: '12.5', jobBudget: '3.25', repoBudget: '500' })
    assert.equal(response.statusCode, 302)
    assert.doesNotMatch(String(response.headers.location), /error=/)
    const stored = h.store.getRepo(h.repo.id)!
    assert.equal(stored.monthly_budget_cny, 12.5)
    assert.equal(stored.job_budget_cny, 3.25)
    assert.equal(h.store.listBudgetScopes('repository').find((row) => row.id === h.repo.id)?.cap_cny, 500, 'an untouched scope keeps its row')
  } finally {
    await h.close()
  }
})

test('#1626 an empty budget still clears the cap and an explicit zero still removes the row', async () => {
  const h = await harness()
  try {
    const cleared = await h.save({ monthlyBudget: '', jobBudget: '' })
    assert.equal(cleared.statusCode, 302)
    assert.doesNotMatch(String(cleared.headers.location), /error=/)
    assert.equal(h.store.getRepo(h.repo.id)!.monthly_budget_cny, 0)
    assert.equal(h.store.getRepo(h.repo.id)!.job_budget_cny, 0)

    h.store.setBudgetScope({ kind: 'repository', id: h.repo.id, capCny: 500, action: 'alert' })
    const zero = await h.save({ repoBudget: '0' })
    assert.equal(zero.statusCode, 302)
    assert.doesNotMatch(String(zero.headers.location), /error=/)
    assert.equal(h.store.listBudgetScopes('repository').find((row) => row.id === h.repo.id), undefined)
  } finally {
    await h.close()
  }
})

test('#1626 a refused budget does not half-save the fields beside it', async () => {
  const h = await harness()
  try {
    const before = h.store.getRepo(h.repo.id)!
    const response = await h.save({ stageMode: 'shadow', allowPaths: 'src/', monthlyBudget: '12,5' })
    assert.equal(response.statusCode, 302)
    assert.match(decodeURIComponent(String(response.headers.location)), /field=monthlyBudget/)
    const after = h.store.getRepo(h.repo.id)!
    assert.equal(after.stage_mode, before.stage_mode)
    assert.equal(after.allow_paths, before.allow_paths)
  } finally {
    await h.close()
  }
})
