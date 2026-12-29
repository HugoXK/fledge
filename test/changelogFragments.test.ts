import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { countFragments, fragmentNames } from '../scripts/lib/changelog-fragments.mjs'
import { planRelease } from '../scripts/release-plan.mjs'

// #548: the release job counted fragments with
//
//   ls changelog.d/*.md 2>/dev/null | grep -v '/README.md$' | wc -l
//
// under `set -euo pipefail`. A release folds every fragment into CHANGELOG.md and
// leaves `changelog.d/README.md` alone, so `grep -v` matched nothing, exited 1,
// `pipefail` failed the `Collect the state` step and the next step died on the
// missing state file. Zero fragments is a legitimate input to the planner — its
// own first reason then decides the night — so the count answers 0 for both empty
// shapes. A directory that cannot be read is *not* zero: it must fail, or a
// release would silently stop firing.

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'fledge-fragments-'))
}

function withFragment(dir: string, name: string): void {
  writeFileSync(join(dir, name), 'One paragraph.\n')
}

function runCount(dir: string) {
  return spawnSync(process.execPath, ['scripts/fragment-count.mjs', '--dir', dir], { encoding: 'utf8' })
}

test('a directory holding only README.md counts zero and does not fail', () => {
  const dir = scratch()
  try {
    withFragment(dir, 'README.md')
    assert.equal(countFragments(dir), 0, 'the post-release shape is zero fragments, not an error')
    assert.deepEqual(fragmentNames(dir), [], 'README.md is not a fragment')
    const run = runCount(dir)
    assert.equal(run.status, 0, 'the count exits 0 on the post-release shape')
    assert.equal(run.stdout.trim(), '0', 'and prints the number the planner reads')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a directory with no markdown at all counts zero', () => {
  const dir = scratch()
  try {
    assert.equal(countFragments(dir), 0, 'an empty changelog.d is zero fragments')
    const run = runCount(dir)
    assert.equal(run.status, 0, 'the count exits 0 on an empty directory')
    assert.equal(run.stdout.trim(), '0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1218: "no changelog.d" is not "cannot be read". A tag cut before the
// directory existed carries zero fragments, and the stranded step must report
// that rather than fail a publish for a file the tag never had. #548's rule
// stays for every other read failure, so the second arm is a path that exists
// and is not a directory: `chmod 000` proves nothing under root, and every user
// gets ENOTDIR from a path that is a file.
test('a tree with no changelog.d is zero fragments, not a failed read', () => {
  const dir = join(scratch(), 'absent')
  assert.deepEqual(fragmentNames(dir), [], 'a directory that does not exist holds no fragments')
  assert.equal(countFragments(dir), 0, 'a tag cut before changelog.d existed has zero fragments')
  const run = runCount(dir)
  assert.equal(run.status, 0, 'the count exits 0 when the directory is absent')
  assert.equal(run.stdout.trim(), '0', 'and the planner reads zero, which is a legitimate answer')
})

test('a changelog.d that cannot be read fails instead of counting zero', () => {
  const file = join(scratch(), 'changelog.d')
  writeFileSync(file, 'not a directory\n')
  assert.throws(() => countFragments(file), /ENOTDIR/, 'an unreadable directory is not "zero fragments"')
  const run = runCount(file)
  assert.notEqual(run.status, 0, 'the count must exit non-zero when it could not measure')
  assert.match(run.stderr, /cannot read/, 'and it says which directory it could not read')
  assert.equal(run.stdout.trim(), '', 'nothing that reads as a count reaches the planner')
})

// #563: the argv parser turned a missing value into the default directory, so a
// caller that mis-built `--dir` got `changelog.d`'s number and exit 0 — the
// silent miscount the helper exists to prevent. A usage error is exit 2 and
// names the flag; it must not reach `readdirSync` and come back as an I/O error.
function runArgs(args: string[]) {
  return spawnSync(process.execPath, ['scripts/fragment-count.mjs', ...args], { encoding: 'utf8' })
}

test('a --dir without a usable value is exit 2 and names the flag', () => {
  const missing = runArgs(['--dir'])
  assert.equal(missing.status, 2, 'no value after --dir is a usage error, not the default directory')
  assert.equal(missing.stdout.trim(), '', 'nothing that reads as a count reaches the planner')
  assert.match(missing.stderr, /--dir/, 'the message names the flag to fix')

  const nextFlag = runArgs(['--dir', '--verbose'])
  assert.equal(nextFlag.status, 2, 'another flag is not a directory value')
  assert.match(nextFlag.stderr, /--dir/)
  assert.equal(/ENOENT/.test(nextFlag.stderr), false, 'a usage error must not be reported as an I/O error')

  const empty = runArgs(['--dir', ''])
  assert.equal(empty.status, 2, 'an empty value is not a directory')
  assert.equal(empty.stdout.trim(), '')
  assert.match(empty.stderr, /--dir/)
})

test('the --dir= form is never silently ignored', () => {
  const dir = scratch()
  try {
    withFragment(dir, 'README.md')
    withFragment(dir, 'other-one.fixed.md')
    const run = runArgs([`--dir=${dir}`])
    // Either the form is honoured — then the count is that directory's one
    // fragment — or it is rejected as usage. Both are honest; defaulting to
    // `changelog.d` and exiting 0 is the defect.
    if (run.status === 0) assert.equal(run.stdout.trim(), '1', 'a --dir= form that exits 0 must have counted that directory')
    else assert.notEqual(run.status, 0, '--dir=<dir> must not be ignored')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fragments are counted, README.md is not, and the order is stable', () => {
  const dir = scratch()
  try {
    withFragment(dir, 'README.md')
    withFragment(dir, '390-work-types.added.md')
    withFragment(dir, '548-post-release.fixed.md')
    withFragment(dir, '551-quote.changed.md')
    assert.equal(countFragments(dir), 3, 'the real count is unchanged by the fix')
    assert.deepEqual(fragmentNames(dir), ['390-work-types.added.md', '548-post-release.fixed.md', '551-quote.changed.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a post-release night is refused by the planner\'s own first reason, in order', () => {
  const merged = (number: number, title: string) => ({ number, title, labels: [], mergedAt: '2026-11-07T00:00:00Z' })
  const base = {
    lastTag: 'v0.2.4',
    packageVersion: '0.2.4',
    fragments: 0,
    openReleasePr: false,
    existingTags: ['v0.2.4'],
    crossCheck: { logPrNumbers: [] },
  }
  const nine = Array.from({ length: 9 }, (_, index) => merged(index + 1, 'fix: thing'))
  const tenWithFourFeatures = [
    merged(1, 'feat: one'),
    merged(2, 'feat: two'),
    merged(3, 'feat: three'),
    merged(4, 'feat: four'),
    ...Array.from({ length: 6 }, (_, index) => merged(index + 5, 'fix: thing')),
  ]
  const tenWithFiveFeatures = [...tenWithFourFeatures, merged(11, 'feat: five')]

  assert.equal(planRelease({ ...base, prs: nine }).reason, 'not-enough-prs', 'nine merged pull requests is the first reason')
  assert.equal(planRelease({ ...base, prs: tenWithFourFeatures }).reason, 'not-enough-features', 'ten with four features is the next one')
  assert.equal(planRelease({ ...base, prs: tenWithFiveFeatures }).reason, 'no-fragments', 'and only then does the empty fragment directory decide it')
  assert.equal(planRelease({ ...base, prs: nine }).shouldRelease, false, 'a zero count never releases through a short night')
})

test('the release workflow counts with the helper and never dereferences a state file it did not write', () => {
  const workflow = readFileSync('.github/workflows/daily-release.yml', 'utf8')
  assert.doesNotMatch(workflow, /^(?!\s*#).*ls changelog\.d\/\*\.md/m, 'the pipeline that exits 1 on no match is gone')
  assert.doesNotMatch(workflow, /^(?!\s*#).*grep -v/m, 'and so is the matched-nothing exit that failed the step')
  assert.match(workflow, /FRAGMENTS="\$\(node scripts\/fragment-count\.mjs\)"/, 'the count comes from the tested helper')
  assert.doesNotMatch(workflow, /\/tmp\//, 'temporary files live in the runner directory, not a fixed /tmp path')
  assert.match(
    workflow,
    /- name: Trigger\n(?:.*\n)*?\s+if: \$\{\{ steps\.state\.outcome == 'success' \}\}/,
    'the trigger step runs only when the collect step succeeded, never on a stale or defaulted file',
  )
  assert.doesNotMatch(workflow, /continue-on-error:\s*true/, 'a failure is never downgraded to a warning')
})

// --- #1853: `release` validates the version and the date before its first write
// `release()` wrote `CHANGELOG.md`, the five version files and deleted the
// fragments before anything checked the argument, so a typo ended with a tree
// `version.mjs check` refused and no fragment left to try again with. Each test
// below runs the real CLI in its own fixture tree and compares every byte of
// that tree before and after the refusal.
const changelogScript = fileURLToPath(new URL('../scripts/changelog.mjs', import.meta.url))

function releaseTree(): string {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{"name":"fledge","version":"0.6.2"}\n')
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"fledge","version":"0.6.2","packages":{"":{"version":"0.6.2"}}}\n')
  writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  fledge:\n    image: fledge:0.6.2\n')
  writeFileSync(join(dir, 'README.md'), '> **Status:** `v0.6.2` is the latest release (2026-12-05) at <https://example.invalid/>.\n')
  writeFileSync(join(dir, 'README.zh.md'), '> **状态：** 最新发布是 `v0.6.2`（2026-12-05）：<https://example.invalid/>。\n')
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n## [0.6.2] — 2026-12-05\n\n### Fixed\n\n- old\n')
  mkdirSync(join(dir, 'changelog.d'))
  writeFileSync(join(dir, 'changelog.d/1853.fixed.md'), 'Guard release arguments.\n')
  return dir
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    for (const entry of readdirSync(rel === '' ? dir : join(dir, rel), { withFileTypes: true })) {
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else out[next] = readFileSync(join(dir, next), 'utf8')
    }
  }
  walk('')
  return out
}

function runRelease(dir: string, args: string[]) {
  return spawnSync(process.execPath, [changelogScript, 'release', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } })
}

test('#1853: a malformed version refuses and leaves the tree byte-identical', () => {
  for (const version of ['not-a-version', '0.8', '0.8.0.1', '', 'v']) {
    const dir = releaseTree()
    try {
      const before = snapshotTree(dir)
      const run = runRelease(dir, [version, '--date', '2026-12-14'])
      assert.notEqual(run.status, 0, `${JSON.stringify(version)} must not release`)
      assert.equal(run.stdout, '', 'a refusal prints nothing to stdout')
      assert.match(run.stderr, /version/, 'the refusal names the value it refused')
      assert.deepEqual(snapshotTree(dir), before, `${JSON.stringify(version)} must not touch the tree`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('#1853: a malformed or impossible date refuses and leaves the tree byte-identical', () => {
  for (const date of ['2026-13-40', 'not-a-date', '2026-1-1']) {
    const dir = releaseTree()
    try {
      const before = snapshotTree(dir)
      const run = runRelease(dir, ['0.8.0', '--date', date])
      assert.notEqual(run.status, 0, `${JSON.stringify(date)} must not release`)
      assert.equal(run.stdout, '')
      assert.match(run.stderr, /date/)
      assert.deepEqual(snapshotTree(dir), before, `${JSON.stringify(date)} must not touch the tree`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('#1853: a well-formed release still folds the fragments and bumps the five files', () => {
  const dir = releaseTree()
  try {
    const run = runRelease(dir, ['0.8.0', '--date', '2026-12-14'])
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /released 0\.8\.0 \(1 fragments\)/)
    assert.match(readFileSync(join(dir, 'package.json'), 'utf8'), /"version": "0\.8\.0"/)
    assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), '{"name":"fledge","version": "0.8.0","packages":{"":{"version": "0.8.0"}}}\n')
    assert.match(readFileSync(join(dir, 'docker-compose.yml'), 'utf8'), /image: fledge:0\.8\.0/)
    assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /`v0\.8\.0`.*\(2026-12-14\)/)
    assert.match(readFileSync(join(dir, 'README.zh.md'), 'utf8'), /`v0\.8\.0`（2026-12-14）/)
    assert.match(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), /## \[0\.8\.0\] — 2026-12-14/)
    assert.deepEqual(fragmentNames(join(dir, 'changelog.d')), [], 'the folded fragment is removed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1853: the leading v is optional, and --dry-run writes nothing', () => {
  const dir = releaseTree()
  try {
    const before = snapshotTree(dir)
    const dry = runRelease(dir, ['v0.8.0', '--date', '2026-12-14', '--dry-run'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /## \[0\.8\.0\] — 2026-12-14/)
    assert.deepEqual(snapshotTree(dir), before, '--dry-run writes nothing')

    const run = runRelease(dir, ['v0.8.0', '--date', '2026-12-14'])
    assert.equal(run.status, 0, run.stderr)
    assert.match(readFileSync(join(dir, 'package.json'), 'utf8'), /"version": "0\.8\.0"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- #1856: `release` published only the names that carry a kind, then deleted
// and counted every file in `changelog.d/`. `check` refused such a name, but
// `release` never called it, so one run destroyed an entry it never printed and
// reported it as folded. The assertions below are the card's three halves: never
// published, never deleted, and the count naming what the section holds.
const changelogCli = fileURLToPath(new URL('../scripts/changelog.mjs', import.meta.url))

function releaseFixture(): string {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{"name":"fledge","version":"0.6.2"}\n')
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"fledge","version":"0.6.2","packages":{"":{"version":"0.6.2"}}}\n')
  writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  fledge:\n    image: fledge:0.6.2\n')
  writeFileSync(join(dir, 'README.md'), '> **Status:** `v0.6.2` is the latest release (2026-12-05) at <https://example.invalid/>.\n')
  writeFileSync(join(dir, 'README.zh.md'), '> **状态：** 最新发布是 `v0.6.2`（2026-12-05）：<https://example.invalid/>。\n')
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n## [0.6.2] — 2026-12-05\n\n### Fixed\n\n- old\n')
  mkdirSync(join(dir, 'changelog.d'))
  writeFileSync(join(dir, 'changelog.d/1856.fixed.md'), 'Refuse a fragment name that names no kind.\n')
  return dir
}

function treeSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    for (const entry of readdirSync(rel === '' ? dir : join(dir, rel), { withFileTypes: true })) {
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else out[next] = readFileSync(join(dir, next), 'utf8')
    }
  }
  walk('')
  return out
}

function runChangelogCli(dir: string, args: string[]) {
  return spawnSync(process.execPath, [changelogCli, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } })
}

function withUnclassifiableFragment(dir: string): void {
  writeFileSync(join(dir, 'changelog.d/foo.md'), 'An entry whose file name matches no kind.\n')
}

test('#1856: a fragment name that names no kind refuses the release and leaves the tree byte-identical', () => {
  const dir = releaseFixture()
  try {
    withUnclassifiableFragment(dir)
    const before = treeSnapshot(dir)
    const run = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
    assert.notEqual(run.status, 0, 'a fragment the tool cannot classify must not release')
    assert.equal(run.stdout, '', 'a refusal prints no section and no "released" line')
    assert.match(run.stderr, /bad name: foo\.md \(expected <slug>\.<kind>\.md\)/)
    const after = treeSnapshot(dir)
    assert.deepEqual(after, before, 'the refusal must not write or delete a single byte')
    assert.equal(after['changelog.d/foo.md'], 'An entry whose file name matches no kind.\n', 'the unclassified file survives')
    assert.doesNotMatch(after['CHANGELOG.md'] ?? '', /## \[1\.0\.0\]/, 'the refused release wrote no section')
    assert.doesNotMatch(after['CHANGELOG.md'] ?? '', /names no kind/, 'a file that names no kind is never published')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1856: check and release refuse the same file with the same message', () => {
  const dir = releaseFixture()
  try {
    withUnclassifiableFragment(dir)
    const line = 'bad name: foo.md (expected <slug>.<kind>.md)'
    const check = runChangelogCli(dir, ['check'])
    assert.equal(check.status, 1, 'check refuses the name today and must keep the same verdict')
    assert.ok(check.stderr.includes(line), `check prints ${line}`)
    const run = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
    assert.notEqual(run.status, 0, 'release refuses what check refuses')
    assert.ok(run.stderr.includes(line), 'one rule, one message: release must not carry a second wording')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1856: the printed count is the number of entries the section holds', () => {
  const dir = releaseFixture()
  try {
    writeFileSync(join(dir, 'changelog.d/1900.added.md'), 'An added entry.\n')
    const run = runChangelogCli(dir, ['release', '0.8.0', '--date', '2026-12-14'])
    assert.equal(run.status, 0, run.stderr)
    const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
    const start = changelog.indexOf('## [0.8.0]')
    assert.ok(start >= 0, 'the release wrote its section')
    const section = changelog.slice(start).split('\n## [')[0] ?? ''
    const written = section.split('\n').filter((line) => line.startsWith('- ')).length
    const printed = /released 0\.8\.0 \((\d+) fragments\)/.exec(run.stdout)
    assert.ok(printed !== null, `the release names its count: ${run.stdout}`)
    assert.equal(Number(printed[1]), written, 'the count names the entries actually written, not the directory listing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- #1857: `--dry-run` printed `next` and returned before `planBump`, so a
// tree the release refuses read green in the one mode a release is rehearsed in.
// `#1799` put every refusal ahead of the writes; the rehearsal was never wired
// to that plan, so it answered "the section renders" instead of "this tree can
// be released".
function versionlessTree(): string {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{"name":"repro"}\n')
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n')
  mkdirSync(join(dir, 'changelog.d'))
  writeFileSync(join(dir, 'changelog.d/1234.fixed.md'), 'A fixed entry.\n')
  return dir
}

test('#1857: --dry-run rehearses the refusal the release makes, byte for byte', () => {
  const dir = versionlessTree()
  try {
    const before = treeSnapshot(dir)
    const dry = runChangelogCli(dir, ['release', '2.0.0', '--date', '2026-12-14', '--dry-run'])
    const real = runChangelogCli(dir, ['release', '2.0.0', '--date', '2026-12-14'])
    assert.match(real.stderr, /package\.json has no version like "1\.2\.3" \(it reads ""\); nothing was written/)
    assert.notEqual(dry.status, 0, 'a dry run over a tree the release refuses must not exit 0')
    assert.equal(dry.status, real.status, 'the rehearsal exits with the release code')
    assert.equal(dry.stderr, real.stderr, 'the rehearsal prints the release message')
    assert.equal(dry.stdout, '', 'a refused rehearsal reaches no console.log(next) line')
    assert.deepEqual(treeSnapshot(dir), before, 'neither run touches the tree')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1857: a dry run that would succeed prints exactly the changelog the release writes', () => {
  const dir = releaseFixture()
  try {
    const before = treeSnapshot(dir)
    const dry = runChangelogCli(dir, ['release', '0.8.0', '--date', '2026-12-14', '--dry-run'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.deepEqual(treeSnapshot(dir), before, '--dry-run writes nothing')
    const real = runChangelogCli(dir, ['release', '0.8.0', '--date', '2026-12-14'])
    assert.equal(real.status, 0, real.stderr)
    // `console.log` adds the line ending the file itself does not carry, so the
    // comparison drops exactly one of them rather than trimming both sides.
    assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), dry.stdout.replace(/\n$/, ''), 'the rehearsal printed the file the release wrote')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The two cards meet here: a bad name must be refused by the rehearsal with the
// same code and the same message as by the release, or the operator's pre-flight
// reads green at once for a file the release would destroy (#1856) and for a
// release that cannot run (#1857).
test('#1856+#1857: a fragment name that names no kind refuses the release and its rehearsal alike', () => {
  const dir = releaseFixture()
  try {
    withUnclassifiableFragment(dir)
    const before = treeSnapshot(dir)
    const real = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
    const dry = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14', '--dry-run'])
    assert.notEqual(real.status, 0, 'the release refuses a name that names no kind')
    assert.equal(dry.status, real.status, 'the rehearsal refuses it with the same code')
    assert.equal(dry.stderr, real.stderr, 'and with the same message')
    assert.equal(dry.stdout, '', 'no section is printed for a tree that cannot be released')
    assert.deepEqual(treeSnapshot(dir), before, 'neither run touches the tree')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- #1858: `preview` rendered only the kinds it knew, so a fragment whose name
// named no kind vanished from the author's last read before a release while the
// release deleted it. The preview answers "what will the release publish", so a
// name it cannot classify is named on stderr and the command fails.
function kindBlocks(text: string): Array<{ heading: string; entries: string[] }> {
  const blocks: Array<{ heading: string; entries: string[] }> = []
  let current: { heading: string; entries: string[] } | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('### ')) {
      current = { heading: line, entries: [] }
      blocks.push(current)
    } else if (line.startsWith('- ') && current !== null) {
      current.entries.push(line)
    }
  }
  return blocks
}

test('#1858: preview refuses the tree check refuses, with the same message and no section', () => {
  const dir = releaseFixture()
  try {
    withUnclassifiableFragment(dir)
    const line = 'bad name: foo.md (expected <slug>.<kind>.md)'
    const preview = runChangelogCli(dir, ['preview'])
    const check = runChangelogCli(dir, ['check'])
    assert.notEqual(preview.status, 0, 'a preview that hides a dropped change must not exit 0')
    assert.equal(preview.status, 1, 'the refusal is check\'s own exit code')
    assert.equal(preview.stderr.trim(), line, 'one message shape: the sentence check prints')
    assert.equal(preview.stdout, '', 'a refused preview prints no "### <Kind>" heading and no entry')
    assert.equal(check.status, 1, 'check refuses the same tree')
    assert.ok(check.stderr.includes(line), 'and check keeps printing that sentence')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1858: a clean preview prints exactly the kind blocks the release writes', () => {
  const dir = releaseFixture()
  try {
    const preview = runChangelogCli(dir, ['preview'])
    assert.equal(preview.status, 0, preview.stderr)
    const previewed = kindBlocks(preview.stdout)
    assert.ok(previewed.length > 0, `the preview renders the valid fragment: ${preview.stdout}`)
    assert.equal(previewed.length, 1, 'sections with no entries are not headings')
    const real = runChangelogCli(dir, ['release', '0.8.0', '--date', '2026-12-14'])
    assert.equal(real.status, 0, real.stderr)
    const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
    const start = changelog.indexOf('## [0.8.0]')
    assert.ok(start >= 0, 'the release wrote its section')
    const written = kindBlocks(changelog.slice(start).split('\n## [')[0] ?? '')
    assert.deepEqual(previewed, written, 'the preview printed the blocks the release wrote')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- #1859: `release` inserted `## [<version>]` without asking whether the
// changelog already carried it, so a retry of the version #1799 deliberately kept
// retryable wrote a second section for one version and `version.mjs check` read
// only the newest, so no gate noticed.
function duplicateVersionTree(rows: string[]): string {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{"name":"fledge","version":"1.0.0"}\n')
  writeFileSync(join(dir, 'CHANGELOG.md'), `# Changelog\n\n## [Unreleased]\n\n${rows.join('\n\n')}\n`)
  mkdirSync(join(dir, 'changelog.d'))
  writeFileSync(join(dir, 'changelog.d/2000.fixed.md'), 'A fixed entry for one version.\n')
  return dir
}

test('#1859: a version the changelog already carries refuses the release and leaves the tree byte-identical', () => {
  const dir = duplicateVersionTree(['## [1.0.0] — 2026-12-01\n\n### Fixed\n\n- shipped already'])
  try {
    const before = treeSnapshot(dir)
    const run = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
    assert.notEqual(run.status, 0, 'a second section for one version must not release')
    assert.equal(run.stdout, '', 'a refusal prints no "released" line')
    assert.match(run.stderr, /CHANGELOG\.md already has a section for 1\.0\.0/)
    assert.match(run.stderr, /nothing was written/)
    const after = treeSnapshot(dir)
    assert.deepEqual(after, before, 'the refusal writes and deletes nothing')
    const headings = (after['CHANGELOG.md'] ?? '').split('\n').filter((line) => line.startsWith('## [1.0.0]'))
    assert.equal(headings.length, 1, 'the changelog still carries exactly one section for the version')
    assert.equal(after['changelog.d/2000.fixed.md'], 'A fixed entry for one version.\n', 'the fragment survives for a retry at a new version')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1859: only the exact heading matches, so a pre-release or a look-alike version still releases', () => {
  const cases: Array<{ label: string; rows: string[]; releases: boolean }> = [
    { label: 'the version is already there', rows: ['## [1.0.0] — 2026-12-01\n\n### Fixed\n\n- shipped'], releases: false },
    { label: 'only a pre-release of it is there', rows: ['## [1.0.0-rc.1] — 2026-12-01\n\n### Fixed\n\n- rc'], releases: true },
    { label: 'a look-alike heading is not this version', rows: ['## [1x0x0] — 2026-12-01\n\n### Fixed\n\n- typo'], releases: true },
    { label: 'no released section at all', rows: [], releases: true },
  ]
  for (const testCase of cases) {
    const dir = duplicateVersionTree(testCase.rows)
    try {
      const before = treeSnapshot(dir)
      const run = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
      if (testCase.releases) {
        assert.equal(run.status, 0, `${testCase.label}: ${run.stderr}`)
        assert.match(run.stdout, /released 1\.0\.0 \(1 fragments\)/, testCase.label)
        const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
        const headings = changelog.split('\n').filter((line) => line.startsWith('## [1.0.0]'))
        assert.equal(headings.length, 1, `${testCase.label}: a new version writes one section`)
      } else {
        assert.notEqual(run.status, 0, `${testCase.label}: the release must refuse`)
        assert.deepEqual(treeSnapshot(dir), before, `${testCase.label}: nothing is written`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('#1859: --dry-run refuses the duplicate heading with the release\'s own code and message', () => {
  const dir = duplicateVersionTree(['## [1.0.0] — 2026-12-01\n\n### Fixed\n\n- shipped already'])
  try {
    const before = treeSnapshot(dir)
    const dry = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14', '--dry-run'])
    const real = runChangelogCli(dir, ['release', '1.0.0', '--date', '2026-12-14'])
    assert.notEqual(dry.status, 0, 'the rehearsal must not read green for a refused release')
    assert.equal(dry.status, real.status, 'the rehearsal exits with the release code')
    assert.equal(dry.stderr, real.stderr, 'and prints the release message')
    assert.equal(dry.stdout, '', 'the refusal happens before the section is printed')
    assert.deepEqual(treeSnapshot(dir), before, 'neither run touches the tree')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
