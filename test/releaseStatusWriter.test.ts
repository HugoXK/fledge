import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// #348: the mechanical release tree must pass the suite it lands with. The
// routine produced package.json, package-lock.json, docker-compose.yml and
// CHANGELOG.md but left both README status lines one release behind, so every
// release pull request was red by construction (#347). This drives the writer
// the workflow runs - `node scripts/changelog.mjs release <version> --date …`
// (`scripts/changelog.mjs:127` -> `bumpVersions()`) - against a scratch tree and
// asserts what it writes into the two READMEs. It is the half a surface test
// cannot cover: widening a path list alone would pass while no status line was
// ever written.

const SCRIPT = fileURLToPath(new URL('../scripts/changelog.mjs', import.meta.url))
const VERSION_SCRIPT = fileURLToPath(new URL('../scripts/version.mjs', import.meta.url))
const PREVIOUS = '1.2.2'
const PLANNED = '1.2.3'
const PREVIOUS_DATE = '2026-11-11'
const PLANNED_DATE = '2026-12-31'

const README = `# Fixture

> **Status:** \`v${PREVIOUS}\` is the latest release (${PREVIOUS_DATE}) at <https://fledge.hugoxk.online/>.

Some prose that a release must not touch.
`

const README_ZH = `# Fixture

> **状态：** 最新发布是 \`v${PREVIOUS}\`（${PREVIOUS_DATE}）：<https://fledge.hugoxk.online/>。

一段发布不应改动的说明。
`

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-status-writer-'))
  mkdirSync(join(dir, 'changelog.d'))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: PREVIOUS }, null, 2)}\n`)
  writeFileSync(
    join(dir, 'package-lock.json'),
    `${JSON.stringify({ name: 'fixture', version: PREVIOUS, packages: { '': { version: PREVIOUS } } }, null, 2)}\n`,
  )
  writeFileSync(join(dir, 'docker-compose.yml'), `services:\n  app:\n    image: fledge:${PREVIOUS}\n`)
  // A released section below `Unreleased`, so `scripts/version.mjs check` can be
  // run on the same tree after a refused release (#1799): a half-applied release
  // moves the newest section ahead of package.json and that check goes red.
  writeFileSync(join(dir, 'CHANGELOG.md'), `# Changelog\n\n## [Unreleased]\n\n## [${PREVIOUS}] \u2014 ${PREVIOUS_DATE}\n`)
  writeFileSync(join(dir, 'changelog.d', 'fixture.added.md'), 'A fixture fragment.\n')
  writeFileSync(join(dir, 'README.md'), README)
  writeFileSync(join(dir, 'README.zh.md'), README_ZH)
  return dir
}

function release(twice = false): { dir: string; stdout: string; stderr: string; code: number } {
  const dir = fixture()
  const run = () =>
    spawnSync(process.execPath, [SCRIPT, 'release', PLANNED, '--date', PLANNED_DATE], { cwd: dir, encoding: 'utf8' })
  const first = run()
  if (!twice) return { dir, code: first.status ?? 1, stdout: first.stdout ?? '', stderr: first.stderr ?? '' }
  const second = run()
  return { dir, code: second.status ?? 1, stdout: second.stdout ?? '', stderr: second.stderr ?? '' }
}

function statusLine(text: string, marker: string): { line: string; index: number } {
  const lines = text.split('\n')
  const index = lines.findIndex((line) => line.startsWith(marker))
  assert.ok(index >= 0, `the fixture README has no status line starting with ${JSON.stringify(marker)}`)
  return { line: lines[index] ?? '', index }
}

test('the release writer moves both README status lines to the planned version and date', () => {
  const { dir, code, stdout, stderr } = release()
  try {
    assert.equal(code, 0, `node scripts/changelog.mjs release ${PLANNED} exited ${code}: ${stderr === '' ? stdout : stderr}`)
    const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }
    assert.equal(version, PLANNED, 'the fixture tree was not bumped, so the case cannot judge the READMEs')

    for (const [file, marker] of [
      ['README.md', '> **Status:**'],
      ['README.zh.md', '> **状态：**'],
    ] as const) {
      const { line, index } = statusLine(readFileSync(join(dir, file), 'utf8'), marker)
      assert.ok(
        line.includes(`v${PLANNED}`),
        `${file}:${index + 1} is stale after the release: it must name v${PLANNED} to match package.json.\n` +
          `The writer left it at ${JSON.stringify(line.trim())}.`,
      )
      assert.ok(
        line.includes(PLANNED_DATE),
        `${file}:${index + 1} still carries the previous release date: it must be (${PLANNED_DATE}) to match ` +
          `the date the release was assembled for.\nThe writer left it at ${JSON.stringify(line.trim())}.`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the release writer changes only the status line in each README', () => {
  const { dir, code, stdout, stderr } = release()
  try {
    assert.equal(code, 0, `node scripts/changelog.mjs release ${PLANNED} exited ${code}: ${stderr === '' ? stdout : stderr}`)
    for (const [file, marker, before] of [
      ['README.md', '> **Status:**', README],
      ['README.zh.md', '> **状态：**', README_ZH],
    ] as const) {
      const after = readFileSync(join(dir, file), 'utf8')
      const oldLines = before.split('\n')
      const newLines = after.split('\n')
      assert.equal(
        newLines.length,
        oldLines.length,
        `${file} gained or lost a line during the release; only its status line may change`,
      )
      const changed = newLines.map((line, index) => (line === oldLines[index] ? null : index)).filter((index) => index !== null)
      assert.equal(
        changed.length,
        1,
        `${file} changed ${changed.length} line(s), not exactly its status line; a release writes the version ` +
          `and the date and nothing else in that file`,
      )
      const { index } = statusLine(before, marker)
      assert.equal(changed[0], index, `${file}:${String(changed[0]) + 1} changed, but the status line is ${index + 1}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the release writer leaves the READMEs alone when the version is already planned', () => {
  // `bumpVersions` returns early when package.json already names the version; the
  // status lines must then stay byte-identical rather than move the date.
  const dir = fixture()
  try {
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: 'fixture', version: PLANNED }, null, 2)}\n`,
    )
    const result = spawnSync(process.execPath, [SCRIPT, 'release', PLANNED, '--date', PLANNED_DATE], {
      cwd: dir,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, `the release of an already-planned version exited ${result.status}: ${result.stderr}`)
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), README, 'README.md moved although the version did not')
    assert.equal(readFileSync(join(dir, 'README.zh.md'), 'utf8'), README_ZH, 'README.zh.md moved although the version did not')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1799: `release()` wrote `CHANGELOG.md` and deleted every fragment *before*
// `bumpVersions()` read the two README status lines, so a README it could not
// rewrite left the fragments gone, the changelog a version ahead of
// `package.json` and the failure line claiming "nothing was written". The three
// cases below are the ones that path never had: every refusal happens before the
// first write, the fragments survive it, and a rerun reports the same cause
// instead of `no fragments to release`.
function treeBytes(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of ['package.json', 'package-lock.json', 'docker-compose.yml', 'CHANGELOG.md', 'README.md', 'README.zh.md']) {
    files[name] = readFileSync(join(dir, name), 'utf8')
  }
  for (const name of readdirSync(join(dir, 'changelog.d')).sort()) {
    files[`changelog.d/${name}`] = readFileSync(join(dir, 'changelog.d', name), 'utf8')
  }
  return files
}

function runRelease(dir: string, args: string[] = [PLANNED, '--date', PLANNED_DATE]) {
  return spawnSync(process.execPath, [SCRIPT, 'release', ...args], { cwd: dir, encoding: 'utf8' })
}

// #2123: `release.yml` exports RELEASE_TAG at job level, so the suite's
// children inherit the runner's real tag. `scripts/version.mjs` reads it (with
// GITHUB_REF_NAME as the fallback) and compares it with the tree it checks, so
// the v0.7.0 publish run failed its own gate: this fixture names 1.2.2, the
// runner named v0.7.0, and `check` went red inside the release job only - CI
// never sets the variable. The child judges the fixture tree alone; a caller
// that wants to prove a tag passes its own `RELEASE_TAG`.
function versionEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...process.env }
  delete child.RELEASE_TAG
  delete child.GITHUB_REF_NAME
  return { ...child, ...env }
}

test('a release that cannot rewrite a README status line writes nothing', () => {
  const dir = fixture()
  try {
    // The status line disappears the way it does in real life: a format change or
    // a translation drift. `scripts/changelog.mjs` still has to refuse before the
    // first write, because the caller reads exit 1 as "this run did nothing".
    writeFileSync(join(dir, 'README.md'), '# Fixture\n\nNo status line here.\n')
    const before = treeBytes(dir)
    const first = runRelease(dir)
    assert.notEqual(first.status, 0, `a release with no status line in README.md exited ${String(first.status)}`)
    assert.match(first.stderr, /README\.md/, 'the refusal names the README it cannot rewrite')
    assert.match(first.stderr, /nothing was written/, 'the refusal still claims nothing was written')
    assert.deepEqual(
      treeBytes(dir),
      before,
      'the refused release changed the tree, so "nothing was written" is false: CHANGELOG.md, ' +
        'changelog.d/ and the version files must be byte-identical after a refusal',
    )

    const version = spawnSync(process.execPath, [VERSION_SCRIPT, 'check'], { cwd: dir, encoding: 'utf8', env: versionEnv() })
    assert.equal(version.status, 0, `scripts/version.mjs check is red after the refusal: ${version.stderr}`)
    assert.match(version.stdout, /version: 1\.2\.2 ok/, 'the tree still names the release it started from')

    const second = runRelease(dir)
    assert.notEqual(second.status, 0, 'the rerun has to refuse as well')
    assert.match(second.stderr, /README\.md/, 'the rerun has to report the cause, not a side effect of the damage')
    assert.doesNotMatch(
      second.stderr,
      /no fragments to release/,
      'the rerun fell into the destroyed-directory path instead of naming the file it cannot rewrite',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the version check a refused release leaves behind is hermetic to the runner tag variables', () => {
  // #2123: the v0.7.0 publish run failed at the spawn in the test above. The
  // release job exports RELEASE_TAG at job level, `scripts/version.mjs` reads
  // it (with GITHUB_REF_NAME as the fallback), and a child that inherits the
  // ambient environment compares the runner's real tag with this fixture's
  // 1.2.2 and goes red - only inside a publish run, the one environment CI
  // never reproduces. The runner's tag variables must not reach the child: the
  // check judges the fixture tree alone.
  const dir = fixture()
  try {
    const saved = { tag: process.env.RELEASE_TAG, refName: process.env.GITHUB_REF_NAME }
    process.env.RELEASE_TAG = `v${PLANNED}`
    process.env.GITHUB_REF_NAME = `v${PLANNED}`
    try {
      const version = spawnSync(process.execPath, [VERSION_SCRIPT, 'check'], { cwd: dir, encoding: 'utf8', env: versionEnv() })
      assert.equal(version.status, 0, `the runner's tag variables reddened the fixture: ${version.stderr}`)
      assert.match(version.stdout, /version: 1\.2\.2 ok/, 'the check judged the runner, not the tree')
    } finally {
      if (saved.tag === undefined) delete process.env.RELEASE_TAG
      else process.env.RELEASE_TAG = saved.tag
      if (saved.refName === undefined) delete process.env.GITHUB_REF_NAME
      else process.env.GITHUB_REF_NAME = saved.refName
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every README status line shape a release cannot rewrite is refused before the first write', () => {
  // The class, not the message: no line at all, a line with nothing after the
  // marker, and a line whose version token cannot be read. `rewriteStatusLine`
  // returns null for all three, and the release must refuse before it writes on
  // all three (#1799).
  const shapes: Array<[string, string]> = [
    ['no line', '# Fixture\n\nNo status line here.\n'],
    ['blank line', `# Fixture\n\n> **Status:**\n\nSome prose.\n`],
    ['unreadable version', `# Fixture\n\n> **Status:** latest release (${PREVIOUS_DATE}).\n`],
  ]
  for (const [label, readme] of shapes) {
    const dir = fixture()
    try {
      writeFileSync(join(dir, 'README.md'), readme)
      const before = treeBytes(dir)
      const run = runRelease(dir)
      assert.notEqual(run.status, 0, `${label}: the release exited ${String(run.status)} instead of refusing`)
      assert.match(run.stderr, /README\.md/, `${label}: the refusal has to name the README it cannot rewrite`)
      assert.deepEqual(treeBytes(dir), before, `${label}: the refused release changed the tree`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a release that cannot rewrite the compose image line writes nothing', () => {
  const dir = fixture()
  try {
    writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n')
    const before = treeBytes(dir)
    const run = runRelease(dir)
    assert.notEqual(run.status, 0, `a release with no compose image line exited ${String(run.status)}`)
    assert.match(run.stderr, /docker-compose\.yml/, 'the refusal names the compose file it cannot rewrite')
    assert.deepEqual(
      treeBytes(dir),
      before,
      'the refused release changed the tree: the compose image line is checked before the first write, ' +
        'so the changelog, the fragments and the version files must all survive',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--dry-run prints the planned section and writes nothing', () => {
  const dir = fixture()
  try {
    const before = treeBytes(dir)
    const run = runRelease(dir, [PLANNED, '--date', PLANNED_DATE, '--dry-run'])
    assert.equal(run.status, 0, `--dry-run exited ${String(run.status)}: ${run.stderr}`)
    assert.match(run.stdout, /## \[1\.2\.3\]/, '--dry-run prints the section it would add')
    assert.deepEqual(treeBytes(dir), before, '--dry-run touched the tree')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
