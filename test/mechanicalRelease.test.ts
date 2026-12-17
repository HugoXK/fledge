import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideDrive } from '../scripts/lib/release-drive.mjs'
import { isMechanicalPath, mechanicalDiffShape, mechanicalRelease, releaseIdentity } from '../scripts/lib/mechanical-release.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PLAN_OK = { shouldRelease: true, nextVersion: '0.3.0', reason: 'ok' }
const MECH_FILES = ['CHANGELOG.md', 'changelog.d/1.added.md', 'package.json', 'package-lock.json', 'docker-compose.yml']
const OPEN_RELEASE = {
  number: 141,
  sameRepo: true,
  headSha: 'a'.repeat(40),
  branch: 'release/v0.3.0',
  title: 'release: v0.3.0',
  files: MECH_FILES,
  blocked: false,
  checks: [{ name: 'ci-ok', status: 'completed', conclusion: 'success' }],
}

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-risk-'))
  const run = (args: string[]): void => {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  }
  run(['init', '-q'])
  run(['config', 'user.email', 'test@example.com'])
  run(['config', 'user.name', 'Test'])
  writeFileSync(join(dir, 'README.md'), 'base\n')
  run(['add', '.'])
  run(['commit', '-q', '-m', 'base'])
  mkdirSync(join(dir, 'changelog.d'), { recursive: true })
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n')
  writeFileSync(join(dir, 'changelog.d', 'x.added.md'), 'a fragment\n')
  writeFileSync(join(dir, 'package.json'), '{"version":"0.3.0"}\n')
  writeFileSync(join(dir, 'package-lock.json'), '{}\n')
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n')
  run(['add', '.'])
  run(['commit', '-q', '-m', 'release: v0.3.0'])
  // risk-gate reads the rules from the working directory, so the fixture carries
  // the repository's real rules rather than a copy that could drift.
  mkdirSync(join(dir, '.github', 'agent'), { recursive: true })
  copyFileSync(join(ROOT, '.github', 'agent', 'risk-rules.json'), join(dir, '.github', 'agent', 'risk-rules.json'))
  return dir
}

// --- the identity key ---------------------------------------------------------

test('a release branch and title with the same version are one identity', () => {
  assert.deepEqual(releaseIdentity({ branch: 'release/v0.3.0', title: 'release: v0.3.0' }), { version: '0.3.0' })
  assert.deepEqual(releaseIdentity({ branch: 'refs/heads/release/v0.3.0', title: 'release: v0.3.0' }), { version: '0.3.0' })
})

test('a mismatch between the branch version and the title version is not an identity', () => {
  assert.equal(releaseIdentity({ branch: 'release/v0.3.0', title: 'release: v0.4.0' }), null)
  assert.equal(releaseIdentity({ branch: 'dev2/0.3.0', title: 'release: v0.3.0' }), null)
  assert.equal(releaseIdentity({ branch: 'release/v0.3.0', title: 'release: 0.3.0' }), null)
  assert.equal(releaseIdentity({ branch: 'release/v0.3.0', title: 'feat: release: v0.3.0' }), null)
})

test('the mechanical file set is the seven allowed paths and nothing else', () => {
  for (const path of ['CHANGELOG.md', 'package.json', 'package-lock.json', 'docker-compose.yml', 'README.md', 'README.zh.md', 'changelog.d/58-x.fixed.md', 'changelog.d/README.md']) {
    assert.equal(isMechanicalPath(path), true, path)
  }
  for (const path of ['src/app.ts', 'scripts/risk-gate.mjs', '.github/workflows/ci.yml', 'docs/deploy.md', 'changelog.d/README.md.bak']) {
    assert.equal(isMechanicalPath(path), false, path)
  }
})

test('the mechanical class needs branch, title and file set together', () => {
  const files = ['CHANGELOG.md', 'changelog.d/58-x.fixed.md', 'package.json', 'package-lock.json', 'docker-compose.yml']
  assert.equal(mechanicalRelease({ branch: 'release/v0.3.0', title: 'release: v0.3.0', files }).mechanical, true)

  const noBranch = mechanicalRelease({ branch: 'dev2/80-release-driver', title: 'release: v0.3.0', files })
  assert.equal(noBranch.mechanical, false)
  assert.match(noBranch.reason, /not a release/)

  const noTitle = mechanicalRelease({ branch: 'release/v0.3.0', title: 'feat: x', files })
  assert.equal(noTitle.mechanical, false)

  const outside = mechanicalRelease({ branch: 'release/v0.3.0', title: 'release: v0.3.0', files: [...files, 'src/app.ts'] })
  assert.equal(outside.mechanical, false)
  assert.match(outside.reason, /outside the mechanical set/)
})

// --- the same five files are T3 without the key ------------------------------

// #1941: the shape readers used to drop every `---`/`+++` line before checking
// the shape, so a content line beginning `+` or `-` could hide behind the patch
// prefix and ride a mechanical release through at T0 without a PASS.
test('a forged content line keeps the docker-compose release diff unshaped', () => {
  const clean = [
    '@@ -1,2 +1,2 @@',
    '-    image: fledge:0.7.0',
    '+    image: fledge:0.8.0',
  ].join('\n')
  const forged = [
    '@@ -1,2 +1,3 @@',
    '-    image: fledge:0.7.0',
    '+    image: fledge:0.8.0',
    '+++ x-evil: yes',
  ].join('\n')
  assert.equal(mechanicalDiffShape([{ filename: 'docker-compose.yml', patch: clean }], '0.8.0').shaped, true)
  const result = mechanicalDiffShape([{ filename: 'docker-compose.yml', patch: forged }], '0.8.0')
  assert.equal(result.shaped, false, 'the `+++` line is an added content line, not a file header')
  assert.match(result.reason, /docker-compose\.yml changes more than the image tag/)
})

test('README status shape refuses forged content lines', () => {
  const cases = [
    {
      filename: 'README.md',
      old: '> **Status:** `v0.3.1` is the latest release (2026-11-11) at <https://example.test/>.',
      next: '> **Status:** `v0.3.2` is the latest release (2026-11-12) at <https://example.test/>.',
    },
    {
      filename: 'README.zh.md',
      old: '> **状态：** 最新发布是 `v0.3.1`（2026-11-11）：<https://example.test/>。',
      next: '> **状态：** 最新发布是 `v0.3.2`（2026-11-12）：<https://example.test/>。',
    },
  ]
  for (const { filename, old, next } of cases) {
    const clean = ['@@ -1,2 +1,2 @@', `-${old}`, `+${next}`].join('\n')
    assert.equal(mechanicalDiffShape([{ filename, patch: clean }], '0.3.2').shaped, true, `${filename}: the clean status edit is shaped`)
    for (const forged of [
      ['@@ -1,2 +1,3 @@', `-${old}`, `+${next}`, '+++ x-evil: yes'].join('\n'),
      ['@@ -1,2 +1,2 @@', `-${old}`, '--- x-evil: yes', `+${next}`].join('\n'),
    ]) {
      const result = mechanicalDiffShape([{ filename, patch: forged }], '0.3.2')
      assert.equal(result.shaped, false, `${filename}: forged ---/+++ content lines must not be skipped`)
      assert.match(result.reason, /not its status line/)
    }
  }
})

test('risk-gate reports the same five-file diff as T3 without the branch and title', () => {
  const dir = gitRepo()
  const script = join(ROOT, 'scripts', 'risk-gate.mjs')
  const run = (extra: string[]): string =>
    execFileSync('node', [script, '--base', 'HEAD~1', '--head', 'HEAD', ...extra], { cwd: dir, encoding: 'utf8' })

  const plain = run([])
  assert.match(plain, /changed files: 5/)
  assert.match(plain, /risk-tier: T3/)

  const keyed = run(['--branch', 'release/v0.3.0', '--title', 'release: v0.3.0'])
  assert.match(keyed, /risk-tier: T0; basis: mechanical release v0\.3\.0/)

  const wrongTitle = run(['--branch', 'release/v0.3.0', '--title', 'release: v0.4.0'])
  assert.match(wrongTitle, /risk-tier: T3/)
})

// --- the drive decision table ------------------------------------------------

test('the rule met with nothing in flight opens exactly one release PR', () => {
  const decision = decideDrive({ plan: PLAN_OK, openReleasePr: null, tags: ['v0.2.4'], ciOk: 'success' })
  assert.equal(decision.action, 'open-pr')
  assert.equal(decision.version, '0.3.0')
})

test('the rule not met reports and opens nothing', () => {
  const decision = decideDrive({ plan: { shouldRelease: false, nextVersion: '0.3.0', reason: 'not-enough-prs' }, tags: [], ciOk: 'success' })
  assert.equal(decision.action, 'none')
  assert.match(decision.reason, /not-enough-prs/)
})

test('a rule met but a red ci-ok on main never opens a release PR', () => {
  const decision = decideDrive({ plan: PLAN_OK, tags: [], ciOk: 'failure' })
  assert.equal(decision.action, 'none')
  assert.match(decision.reason, /ci-ok on main is failure/)
})

test('a dry run prints the decision and opens nothing', () => {
  const decision = decideDrive({ plan: PLAN_OK, tags: [], ciOk: 'success', dryRun: true })
  assert.equal(decision.action, 'none')
  assert.equal(decision.dryRun, true)
})

test('a dry run never enqueues the open release PR', () => {
  // workflow_dispatch defaults dry_run to true, so this is the default manual
  // dispatch: returning `enqueue` here would set auto-merge on the first click.
  const decision = decideDrive({ plan: PLAN_OK, openReleasePr: OPEN_RELEASE, tags: [], ciOk: 'success', dryRun: true })
  assert.equal(decision.action, 'none')
  assert.equal(decision.wouldHave, 'enqueue')
  assert.equal(decision.dryRun, true)
})

test('an open release PR is enqueued, never duplicated', () => {
  const decision = decideDrive({ plan: PLAN_OK, openReleasePr: OPEN_RELEASE, tags: [], ciOk: 'success' })
  assert.equal(decision.action, 'enqueue')
  assert.equal(decision.pr, 141)
  assert.equal(decision.headSha, 'a'.repeat(40))
})

test('an open release PR with a red check is reported and not merged', () => {
  const decision = decideDrive({
    plan: PLAN_OK,
    openReleasePr: {
      ...OPEN_RELEASE,
      headSha: 'b'.repeat(40),
      checks: [
        { name: 'ci-ok', status: 'completed', conclusion: 'success' },
        { name: 'review-gate', status: 'completed', conclusion: 'failure' },
      ],
    },
    tags: [],
    ciOk: 'success',
  })
  assert.equal(decision.action, 'report-blocked')
  assert.deepEqual(decision.failing, ['review-gate'])
  assert.match(decision.reason, /review-gate/)
})

test('an open release PR from a fork is never enqueued as the mechanical release', () => {
  const decision = decideDrive({ plan: PLAN_OK, openReleasePr: { ...OPEN_RELEASE, sameRepo: false }, tags: [], ciOk: 'success' })
  assert.equal(decision.action, 'report-blocked')
  assert.match(decision.reason, /does not come from a branch in this repository/)
})

test('an open release PR whose version is not the computed next is reported, not enqueued', () => {
  // release/v9.9.9 passes the branch-and-title identity on a 0.3.0 main; the
  // planner's next version is what decides.
  const decision = decideDrive({
    plan: PLAN_OK,
    openReleasePr: { ...OPEN_RELEASE, branch: 'release/v9.9.9', title: 'release: v9.9.9' },
    tags: [],
    ciOk: 'success',
  })
  assert.equal(decision.action, 'report-blocked')
  assert.match(decision.reason, /computed next is v0\.3\.0/)
})

test('an open release PR whose checks were never collected is not enqueued blind', () => {
  // #146 finding 3: the checks step used to run only when shouldRelease was true,
  // which is false exactly when a release PR is open.
  const decision = decideDrive({ plan: PLAN_OK, openReleasePr: { ...OPEN_RELEASE, checks: [] }, tags: [], ciOk: 'success' })
  assert.equal(decision.action, 'report-blocked')
  assert.match(decision.reason, /no collected checks/)
})

test('a title-only release PR is not enqueued as the mechanical release', () => {
  // #146 finding 5: a docs-only `release: v9.9.9` must never be auto-merged.
  const decision = decideDrive({
    plan: PLAN_OK,
    openReleasePr: { ...OPEN_RELEASE, branch: 'dev2/docs-only', title: 'release: v9.9.9', files: ['docs/ui.md'] },
    tags: [],
    ciOk: 'success',
  })
  assert.equal(decision.action, 'report-blocked')
  assert.match(decision.reason, /not the mechanical release/)
})

test('a mechanical-shaped open PR with a dependency change is not enqueued', () => {
  const decision = decideDrive({
    plan: PLAN_OK,
    openReleasePr: { ...OPEN_RELEASE, files: [...MECH_FILES, 'src/app.ts'] },
    tags: [],
    ciOk: 'success',
  })
  assert.equal(decision.action, 'report-blocked')
  assert.match(decision.reason, /outside the mechanical set/)
})

test('the release drive never decides a tag: the tag job is the only tag writer (#866)', () => {
  // The drive's `tag` action was unreachable: the release job passes no merged
  // PRs into it, so the action could neither execute nor be reported while
  // docs/deploy.md said it was. The tag job owns every merged release PR without
  // a tag, so the drive stays out of tagging even when a caller still supplies
  // the merged list.
  const state = {
    plan: { shouldRelease: false, nextVersion: '0.3.0', reason: 'tag-exists' },
    openReleasePr: null,
    mergedPrs: [{ number: 141, title: 'release: v0.3.0', headRef: 'release/v0.3.0', mergeCommitSha: 'c'.repeat(40) }],
    tags: ['v0.2.4'],
    ciOk: 'success',
  } as Parameters<typeof decideDrive>[0]
  const decision = decideDrive(state)
  assert.equal(decision.action, 'none', 'tagging belongs to the tag job, not the release drive')
})
