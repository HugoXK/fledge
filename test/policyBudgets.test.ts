import test from 'node:test'
import assert from 'node:assert/strict'

import { Store } from '../src/db.js'
import { makeUser } from './helpers.js'
import {
  effectivePolicyHash,
  parseBudgetAction,
  parseBudgetAmount,
  resolvePolicyBudgets,
  type PolicyBudgetValues,
} from '../src/lib/policy.js'

// #1647: the three budget numbers join the policy documents. The card records the
// decision — a default is a default, never a pool — so the resolver may only ever
// replace a value, never add or divide. These tests hold that line field by field,
// and they hold the switch-off path byte-identical to today.

const COMPILED = { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' as const }
const NONE: PolicyBudgetValues = { monthlyBudgetCny: null, jobBudgetCny: null, jobBudgetAction: null }
const COLUMNS_ZERO = { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' as const }

test('the store round-trips the three budget fields on a user default and a repository override', () => {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'budget-user', status: 'approved' })
  const repo = store.createRepo({
    id: 'repo_budget', userId: user.id, owner: 'acme', name: 'budget', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 60,
  })
  store.setPolicy({
    userId: user.id, repoId: null, allowPaths: null, denyPaths: null,
    monthlyBudgetCny: 500, jobBudgetCny: 50, jobBudgetAction: 'cancel',
  })
  store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: null, jobBudgetCny: 20 })

  assert.deepEqual(store.getPolicy(user.id, null), {
    allowPaths: null, denyPaths: null, stageMode: null, mergeMethod: null, monthlyBudgetCny: 500, jobBudgetCny: 50, jobBudgetAction: 'cancel',
  })
  assert.deepEqual(store.getPolicy(user.id, repo.id), {
    allowPaths: null, denyPaths: null, stageMode: null, mergeMethod: null, monthlyBudgetCny: null, jobBudgetCny: 20, jobBudgetAction: null,
  })
})

test('switch on: a repository with no document resolves each field from the user default', () => {
  // Acceptance 1: the repository row carries 0/0/alert, which is what every row
  // already says and what the existing checks read as "no cap"; the user default
  // must still reach it, or turning the switch on would silently drop a budget.
  const resolved = resolvePolicyBudgets({
    mode: 'on',
    document: undefined,
    columns: COLUMNS_ZERO,
    user: { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'pause' },
    defaults: COMPILED,
  })
  assert.deepEqual(resolved, { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'pause' })
})

test('switch on: a document that sets only the monthly number inherits the other two, per field', () => {
  // Acceptance 2: inheritance is decided per field, so one override cannot take
  // the other two numbers away from the repository.
  const resolved = resolvePolicyBudgets({
    mode: 'on',
    document: { ...NONE, monthlyBudgetCny: 900 },
    columns: COLUMNS_ZERO,
    user: { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'cancel' },
    defaults: COMPILED,
  })
  assert.deepEqual(resolved, { monthlyBudgetCny: 900, jobBudgetCny: 30, jobBudgetAction: 'cancel' })
})

test('switch on: a document field of NULL falls back to the repository column before the user default', () => {
  // Acceptance 3: an existing document is authoritative only for the fields it
  // names; the column the operator set before still wins over the user default.
  const resolved = resolvePolicyBudgets({
    mode: 'on',
    document: { ...NONE, jobBudgetAction: 'pause' },
    columns: { monthlyBudgetCny: 120, jobBudgetCny: 0, jobBudgetAction: 'alert' },
    user: { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'cancel' },
    defaults: COMPILED,
  })
  assert.deepEqual(resolved, { monthlyBudgetCny: 120, jobBudgetCny: 30, jobBudgetAction: 'pause' })
})

test('switch on: a zero written in a document is a value, not an absence', () => {
  // Acceptance 5: zero means zero. A repository that wants no cap writes it.
  const resolved = resolvePolicyBudgets({
    mode: 'on',
    document: { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' },
    columns: { monthlyBudgetCny: 120, jobBudgetCny: 12, jobBudgetAction: 'cancel' },
    user: { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'pause' },
    defaults: COMPILED,
  })
  assert.deepEqual(resolved, { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' })
})

test('switch off: the resolved triple equals the repository columns, field for field', () => {
  // Acceptance 4: the dark path is not "equivalent", it is the same three values.
  for (const columns of [
    { monthlyBudgetCny: 0, jobBudgetCny: 0, jobBudgetAction: 'alert' },
    { monthlyBudgetCny: 250, jobBudgetCny: 25, jobBudgetAction: 'cancel' },
  ]) {
    const resolved = resolvePolicyBudgets({
      mode: 'off',
      document: { monthlyBudgetCny: 900, jobBudgetCny: 90, jobBudgetAction: 'pause' },
      columns,
      user: { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'cancel' },
      defaults: COMPILED,
    })
    assert.deepEqual(resolved, columns)
  }
})

test('the effective hash covers the three budgets only when they are resolved', () => {
  // Acceptance 6: an inherited change moves the hash, an overridden field does not,
  // and the switch-off digest stays byte-identical to today's.
  const pair = { allow: ['src/*'], deny: [] }
  const today = effectivePolicyHash(pair)
  assert.match(today, /^[0-9a-f]{64}$/)
  assert.equal(effectivePolicyHash(pair, undefined), today, 'the off path must keep the v1 digest')

  const inherited = effectivePolicyHash(pair, { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'cancel' })
  const changed = effectivePolicyHash(pair, { monthlyBudgetCny: 400, jobBudgetCny: 30, jobBudgetAction: 'cancel' })
  assert.notEqual(inherited, changed, 'a different effective budget needs a different hash')
  assert.notEqual(inherited, today, 'a budgeted job cannot share a hash with an unbudgeted one')
  assert.equal(
    effectivePolicyHash(pair, { monthlyBudgetCny: 300, jobBudgetCny: 30, jobBudgetAction: 'cancel' }),
    inherited,
    'the digest is a function of the values, not of when it was computed',
  )
})

test('a budget field is refused at the writer with the field named', () => {
  // Acceptance 5: a negative number, a non-integer, a non-numeric string and an
  // unknown action are each refused with the field named; a zero is accepted and
  // means zero. The parser returns a value or the reason, never a coerced number.
  assert.deepEqual(parseBudgetAmount('monthlyBudgetCny', '0'), { value: 0 })
  assert.deepEqual(parseBudgetAmount('jobBudgetCny', '12'), { value: 12 })
  assert.deepEqual(parseBudgetAmount('monthlyBudgetCny', ''), { value: null }, 'empty inherits')

  const refused: Array<[string, string]> = [['jobBudgetCny', '-1'], ['jobBudgetCny', '12.5'], ['monthlyBudgetCny', 'lots']]
  for (const [field, raw] of refused) {
    const parsed = parseBudgetAmount(field, raw)
    assert.ok('error' in parsed, `${field}=${raw} must be refused`)
    assert.match(parsed.error, new RegExp(field), 'the refusal names the field')
  }

  assert.deepEqual(parseBudgetAction('pause'), { value: 'pause' })
  assert.deepEqual(parseBudgetAction(''), { value: null }, 'empty inherits')
  const unknown = parseBudgetAction('explode')
  assert.ok('error' in unknown)
  assert.match(unknown.error, /jobBudgetAction/)
})

test('a budget field beyond the safe integer range is refused, never Infinite or rounded', () => {
  // #1909: /^\d+$/ accepts any length, so Number(text) can become Infinity
  // (400 nines) or silently round past MAX_SAFE_INTEGER. Both must refuse with
  // the field named; the largest exact integer stays a valid value.
  assert.deepEqual(parseBudgetAmount('monthlyBudgetCny', String(Number.MAX_SAFE_INTEGER)), { value: Number.MAX_SAFE_INTEGER })

  const tooLarge: Array<[string, string]> = [
    ['monthlyBudgetCny', '9'.repeat(400)],
    ['jobBudgetCny', String(Number.MAX_SAFE_INTEGER + 1)],
  ]
  for (const [field, raw] of tooLarge) {
    const parsed = parseBudgetAmount(field, raw)
    assert.ok('error' in parsed, `${field}=${raw} must be refused`)
    assert.match(parsed.error, new RegExp(field), 'the refusal names the field')
    assert.doesNotMatch(parsed.error, /Infinity|NaN/, 'the refusal never leaks a coerced number')
  }
})

// The two surfaces that write the three numbers and the one that prints them.
import { buildApp } from '../src/app.js'
import { MockRunner } from '../src/jobs/mock.js'
import { flashOf, formBody, MemoryMailer, sessionFor, testConfig } from './helpers.js'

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

function budgetOwner(store: Store, login: string, columns: { monthlyBudgetCny?: number; jobBudgetCny?: number } = {}) {
  const user = makeUser(store, { login, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_${login}`, userId: user.id, owner: 'acme', name: login, defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    ...columns,
  })
  return { user, repo }
}

function postBudget(built: Awaited<ReturnType<typeof buildApp>>, url: string, cookie: string, payload: string) {
  return built.app.inject({
    method: 'POST',
    url,
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload,
  })
}

test('the settings card saves the three numbers, and a refused number writes nothing', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = budgetOwner(store, 'budget-ui-user')
    const { cookie, csrf } = sessionFor(built, user)

    const page = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    for (const field of ['monthlyBudgetCny', 'jobBudgetCny']) {
      assert.match(page.body, new RegExp(`name="${field}"`), `the card edits ${field}`)
      assert.match(page.body, new RegExp(`data-policy-field="${field}" data-policy-state="unset"`), `${field} starts unset`)
    }
    assert.match(page.body, /name="jobBudgetAction"/)

    const saved = await postBudget(built, '/settings/policy', cookie, formBody({ csrf, monthlyBudgetCny: '500', jobBudgetCny: '50', jobBudgetAction: 'cancel' }))
    assert.equal(saved.statusCode, 302)
    assert.deepEqual(store.getPolicy(user.id, null), {
      allowPaths: '', denyPaths: '', stageMode: null, mergeMethod: null, monthlyBudgetCny: 500, jobBudgetCny: 50, jobBudgetAction: 'cancel',
    })

    const bad = await postBudget(built, '/settings/policy', cookie, formBody({ csrf, monthlyBudgetCny: '-5' }))
    assert.equal(bad.statusCode, 302)
    const badFlash = flashOf(bad)?.error
    assert.match(typeof badFlash === 'string' ? badFlash : badFlash?.text ?? '', /monthlyBudgetCny/, 'the refusal names the field')
    assert.equal(store.getPolicy(user.id, null)?.monthlyBudgetCny, 500, 'a refused save does not overwrite the row')

    const unknown = await postBudget(built, '/settings/policy', cookie, formBody({ csrf, jobBudgetAction: 'explode' }))
    assert.equal(unknown.statusCode, 302)
    const unknownFlash = flashOf(unknown)?.error
    assert.match(typeof unknownFlash === 'string' ? unknownFlash : unknownFlash?.text ?? '', /jobBudgetAction/)
    assert.equal(store.getPolicy(user.id, null)?.jobBudgetAction, 'cancel', 'the earlier action survives the refusal')
  })
})

test('an over-limit budget refuses the whole save and writes nothing', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user } = budgetOwner(store, 'budget-over-limit')
    const { cookie, csrf } = sessionFor(built, user)
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, monthlyBudgetCny: 500, jobBudgetCny: 50 })

    const refused = await postBudget(
      built,
      '/settings/policy',
      cookie,
      formBody({ csrf, monthlyBudgetCny: String(Number.MAX_SAFE_INTEGER + 1), jobBudgetCny: '77', jobBudgetAction: 'cancel' }),
    )
    assert.equal(refused.statusCode, 302)
    const refusedFlash = flashOf(refused)?.error
    assert.match(typeof refusedFlash === 'string' ? refusedFlash : refusedFlash?.text ?? '', /monthlyBudgetCny/, 'the refusal names the field')
    assert.equal(store.getPolicy(user.id, null)?.monthlyBudgetCny, 500, 'the over-limit value is not saved')
    assert.equal(store.getPolicy(user.id, null)?.jobBudgetCny, 50, 'a refused request does not save its other field either')
  })
})

test('the repository card prints the budget in force and the level that supplied it', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const { user, repo } = budgetOwner(store, 'budget-ui-repo')
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, monthlyBudgetCny: 300, jobBudgetCny: 30 })
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: null, jobBudgetCny: 12 })
    const { cookie } = sessionFor(built, user)

    const page = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /data-policy-budget-line="1"/, 'the card states the budgets in force')
    assert.match(page.body, /data-policy-budget="monthlyBudgetCny">300</, 'the inherited monthly number reaches the page')
    assert.match(page.body, /data-policy-budget="jobBudgetCny">12</, 'the repository override wins for its own field')
    assert.match(page.body, /用户默认/, 'the page names the level that supplied the number')
    assert.match(page.body, /name="monthlyBudgetCny"/, 'the card edits the three numbers')
  })
})

test('switch off: the budget line names the column, never a document that is not in force', async () => {
  // #1658 review B3: with POLICY_DOCUMENTS=off the resolver returns the operator
  // column, so the level must be computed from that branch too. A line that says
  // "this repository document" beside the column's number claims an origin the
  // number never came from.
  await withApp(testConfig({ policyDocuments: 'off' }), async (built, store) => {
    const { user, repo } = budgetOwner(store, 'budget-ui-off-repo', { monthlyBudgetCny: 50 })
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: null, monthlyBudgetCny: 900 })
    const { cookie } = sessionFor(built, user)

    const page = await built.app.inject({ method: 'GET', url: `/repos/${repo.id}`, headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /data-policy-budget="monthlyBudgetCny">50<\/code>（本仓库运维列）/, 'the number and its level both come from the column')
    assert.doesNotMatch(page.body, /data-policy-budget="monthlyBudgetCny">50<\/code>（本仓库文档）/, 'a stored document is not in force while the switch is off')
    assert.match(page.body, /data-policy-budget="jobBudgetCny">0<\/code>（编译默认）/, 'an unset column falls to the compiled default')
  })
})

// #1678: the alert feed read the repository column twice, so with the policy
// documents on and only a user default set, the page printed the number in force
// while the feed warned nobody at 80% or 100% of it. The alert now reads the same
// resolved number the guard and the page read, and the switch decides whether a
// stored document may speak.
test('the budget alert reads the resolved monthly budget, not the repository column', () => {
  const store = new Store(':memory:')
  try {
    const user = makeUser(store, { login: 'alert-budget-user', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_alert_budget', userId: user.id, owner: 'acme', name: 'alert-budget', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
      monthlyBudgetCny: 0,
    })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, monthlyBudgetCny: 300 })
    store.recordUsage(user.id, null, 250, null, repo.id)

    const on = store.alerts({ usdCny: 1, policyDocuments: 'on' }).filter((alert) => alert.kind === 'budget_near_limit')
    assert.equal(on.length, 1, 'the inherited monthly budget is warned at 80% of the spend')
    assert.equal(on[0]?.budgetCny, 300, 'the alert names the resolved number, not the zero column')

    // Negative half: off means the resolver returns the column (0), so a stored
    // document above the spend must not speak.
    store.setPolicy({ userId: user.id, repoId: repo.id, allowPaths: null, denyPaths: null, monthlyBudgetCny: 3000 })
    const off = store.alerts({ usdCny: 1, policyDocuments: 'off' }).filter((alert) => alert.kind === 'budget_near_limit')
    assert.equal(off.length, 0, 'the switch off means the stored document is not in force')
  } finally {
    store.close()
  }
})

test('the dashboard, the metrics payload and the admin overview carry the resolved budget alert', async () => {
  await withApp(testConfig({ policyDocuments: 'on' }), async (built, store) => {
    const user = makeUser(store, { login: 'alert-budget-surface', status: 'approved', superadmin: true })
    const repo = store.createRepo({
      id: 'repo_alert_budget_surface', userId: user.id, owner: 'acme', name: 'alert-budget-surface', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
      monthlyBudgetCny: 0,
    })
    store.setPolicy({ userId: user.id, repoId: null, allowPaths: null, denyPaths: null, monthlyBudgetCny: 300 })
    // config.quota.usdCny is 7.2; this spend is 250 CNY, past the 80% warning.
    store.recordUsage(user.id, null, 250 / 7.2, null, repo.id)
    const { cookie } = sessionFor(built, user)

    const dashboard = await built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie } })
    assert.equal(dashboard.statusCode, 200)
    assert.match(dashboard.body, /budget_near_limit/, 'the dashboard feed carries the alert')

    const metrics = await built.app.inject({ method: 'GET', url: '/api/read/metrics', headers: { cookie } })
    assert.equal(metrics.statusCode, 200)
    const payload = JSON.parse(metrics.body) as { alerts: Array<{ kind: string; budgetCny?: number }> }
    const budgetAlerts = payload.alerts.filter((alert) => alert.kind === 'budget_near_limit')
    assert.equal(budgetAlerts.length, 1, 'the metrics payload carries the alert')
    assert.equal(budgetAlerts[0]?.budgetCny, 300, 'and names the resolved number')

    const admin = await built.app.inject({ method: 'GET', url: '/admin/metrics', headers: { cookie } })
    assert.equal(admin.statusCode, 200)
    assert.match(admin.body, /budget_near_limit/, 'the admin overview carries the alert')
  })
})
