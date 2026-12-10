import test from 'node:test'
import assert from 'node:assert/strict'

// #1803: AGENTS.md lists DB under T3, but the machine rules named only
// `src/db.ts`. The real database code lives in `src/db/` (dialect, postgres,
// users, leaderLease, orphans, reviewRouting, jobTotals, sqlite), so a change
// moved from `src/db.ts` into `src/db/postgres.ts` quietly dropped from T3 to
// T2 and skipped the Owner approval line. The directory is part of the DB
// surface, so the rules must classify it as T3 while leaving ordinary app code
// at T2 and tests at T1.

const riskModule = (await import('../scripts/lib/risk.mjs')) as {
  loadRules: () => unknown
  tierForFiles: (files: string[], rules?: unknown) => { tier: string; basis?: string }
}

const rules = riskModule.loadRules()

const DB_MODULES = [
  'src/db/dialect.ts',
  'src/db/jobTotals.ts',
  'src/db/leaderLease.ts',
  'src/db/orphans.ts',
  'src/db/postgres.ts',
  'src/db/reviewRouting.ts',
  'src/db/sqlite.ts',
  'src/db/users.ts'
]

test('every module under src/db/ is T3', () => {
  for (const path of DB_MODULES) {
    const result = riskModule.tierForFiles([path], rules)
    assert.equal(result.tier, 'T3', `${path} holds DB code and must not be classifiable as T2`)
    assert.equal(result.basis, path)
  }
})

test('src/db.ts stays T3 after the directory rule is added', () => {
  assert.equal(riskModule.tierForFiles(['src/db.ts'], rules).tier, 'T3')
})

test('app code outside the DB directory stays T2 and tests stay T1', () => {
  assert.equal(riskModule.tierForFiles(['src/views/layout.ts'], rules).tier, 'T2', 'only the DB directory is raised')
  assert.equal(riskModule.tierForFiles(['src/lib/redact.ts'], rules).tier, 'T2')
  assert.equal(riskModule.tierForFiles(['test/riskBase.test.ts'], rules).tier, 'T1')
  assert.equal(riskModule.tierForFiles(['docs/architecture.md'], rules).tier, 'T0')
})
