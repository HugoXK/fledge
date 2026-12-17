import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'
import { decodeFlash, FLASH_COOKIE } from '../src/lib/flash.js'

// #2007: the settings save must refuse an unknown enum value through the same
// field refusal as a bad cadence or budget, before writing anything. The page's
// <select> cannot post these values; a crafted POST can, and storing a default
// behind the operator's back (or auditing the raw input) hides the mistake.

async function harness() {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'enum-owner', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_settings_enum',
    userId: user.id,
    owner: 'o',
    name: 'enum',
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: 'admin',
    repoRole: 'maintainer',
    goal: '',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  store.updateRepo(repo.id, { goal: 'original goal', merge_method: 'squash', stage_mode: 'off', job_budget_action: 'alert' })
  store.setBudgetScope({ kind: 'repository', id: repo.id, capCny: 500, action: 'alert' })
  const session = sessionFor(built, user)
  const save = async (fields: Record<string, string | undefined>) => built.app.inject({
    method: 'POST',
    url: `/repos/${repo.id}/settings`,
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody({ csrf: session.csrf, repoRole: 'maintainer', targetBranch: 'main', goal: '', ...fields }),
  })
  return { store, repo, save, close: () => built.close() }
}

function snapshot(store: Store, repoId: string) {
  const repo = store.getRepo(repoId)!
  return {
    role: repo.repo_role,
    merge: repo.merge_method,
    stage: repo.stage_mode,
    jobAction: repo.job_budget_action,
    goal: repo.goal,
    scopes: store.listBudgetScopes().map((row) => `${row.kind}:${row.id}:${row.cap_cny}:${row.action}`).sort().join(','),
    audits: store.listAudit(500).length,
  }
}

for (const [field, value] of [
  ['mergeMethod', 'bogus'],
  ['stageMode', 'bogus'],
  ['jobBudgetAction', 'bogus'],
  ['repoBudgetAction', 'bogus'],
  ['principalBudgetAction', 'bogus'],
  ['repoRole', 'bogus'],
] as const) {
  test(`#2007 ${field}=${value} is refused by field and writes nothing`, async () => {
    const h = await harness()
    try {
      const before = snapshot(h.store, h.repo.id)
      const response = await h.save({ [field]: value, repoBudget: '5', principalBudget: '5' })
      assert.equal(response.statusCode, 302)
      const location = decodeURIComponent(String(response.headers.location))
      assert.match(location, /#repo-settings/)
      assert.match(location, new RegExp(`field=${field}`))
      // #472 moves the refusal message and its `code=INVALID_FIELD` event id
      // out of Location into the one-shot flash cookie.
      const flash = decodeFlash(response.cookies.find((cookie) => cookie.name === FLASH_COOKIE)?.value)
      assert.ok(flash?.error !== undefined, 'the refusal carried no message')
      assert.match(flash!.error!.key, /^INVALID_FIELD:/)
      assert.ok(flash!.error!.text !== undefined && flash!.error!.text.length > 0)
      assert.deepEqual(snapshot(h.store, h.repo.id), before, `${field} must be refused before any write or audit`)
    } finally {
      await h.close()
    }
  })
}

test('#2007 a combined all-bogus POST refuses the first offending field and writes nothing', async () => {
  const h = await harness()
  try {
    const before = snapshot(h.store, h.repo.id)
    const response = await h.save({
      repoRole: 'bogus',
      mergeMethod: 'bogus',
      stageMode: 'bogus',
      jobBudgetAction: 'bogus',
      repoBudgetAction: 'bogus',
      principalBudgetAction: 'bogus',
    })
    assert.equal(response.statusCode, 302)
    const location = decodeURIComponent(String(response.headers.location))
    assert.match(location, /field=(repoRole|mergeMethod|stageMode|jobBudgetAction|repoBudgetAction|principalBudgetAction)/)
    const flash = decodeFlash(response.cookies.find((cookie) => cookie.name === FLASH_COOKIE)?.value)
    assert.match(flash?.error?.key ?? '', /^INVALID_FIELD:/)
    assert.deepEqual(snapshot(h.store, h.repo.id), before)
  } finally {
    await h.close()
  }
})

test('#2007 the settings audit records the stored merge method, not the raw input', async () => {
  const h = await harness()
  try {
    const saved = await h.save({ mergeMethod: 'rebase' })
    assert.equal(saved.statusCode, 302)
    assert.doesNotMatch(String(saved.headers.location), /error=/)
    const stored = h.store.getRepo(h.repo.id)!
    assert.equal(stored.merge_method, 'rebase')
    const audit = h.store.listAudit(200).find((row) => row.action === 'repo.settings')
    assert.ok(audit !== undefined, 'a successful save writes one repo.settings audit row')
    assert.match(audit.detail ?? '', /merge=rebase/)
    assert.doesNotMatch(audit.detail ?? '', /merge=bogus/)
  } finally {
    await h.close()
  }
})

test('#2007 valid enum values save to their stored columns and scopes', async () => {
  const h = await harness()
  try {
    const saved = await h.save({
      mergeMethod: 'merge',
      stageMode: 'shadow',
      jobBudgetAction: 'cancel',
      repoBudgetAction: 'cancel',
      principalBudgetAction: 'pause',
      repoBudget: '5',
      principalBudget: '5',
    })
    assert.equal(saved.statusCode, 302)
    assert.doesNotMatch(String(saved.headers.location), /error=/)
    const stored = h.store.getRepo(h.repo.id)!
    assert.equal(stored.merge_method, 'merge')
    assert.equal(stored.stage_mode, 'shadow')
    assert.equal(stored.job_budget_action, 'cancel')
    const scopes = h.store.listBudgetScopes()
    assert.equal(scopes.find((row) => row.kind === 'repository')?.action, 'cancel')
    assert.equal(scopes.find((row) => row.kind === 'principal')?.action, 'pause')
  } finally {
    await h.close()
  }
})

test('#2007 missing or empty enum fields keep their defaults and the current role', async () => {
  const h = await harness()
  try {
    const saved = await h.save({
      repoRole: undefined,
      mergeMethod: undefined,
      stageMode: undefined,
      jobBudgetAction: undefined,
      repoBudgetAction: undefined,
      principalBudgetAction: undefined,
    })
    assert.equal(saved.statusCode, 302)
    assert.doesNotMatch(String(saved.headers.location), /error=/)
    const stored = h.store.getRepo(h.repo.id)!
    assert.equal(stored.repo_role, 'maintainer')
    assert.equal(stored.merge_method, 'squash')
    assert.equal(stored.stage_mode, 'off')
    assert.equal(stored.job_budget_action, 'alert')
  } finally {
    await h.close()
  }
})

test('#2007 a refused enum does not half-save a goal beside it', async () => {
  const h = await harness()
  try {
    const response = await h.save({ goal: 'new goal', mergeMethod: 'bogus' })
    assert.equal(response.statusCode, 302)
    assert.match(decodeURIComponent(String(response.headers.location)), /field=mergeMethod/)
    assert.equal(h.store.getRepo(h.repo.id)!.goal, 'original goal')
  } finally {
    await h.close()
  }
})
