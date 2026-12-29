#!/usr/bin/env node
// Changelog fragments for Fledge.
//
//   node scripts/changelog.mjs check
//   node scripts/changelog.mjs preview
//   node scripts/changelog.mjs release 0.1.1 --date 2026-10-31
//   node scripts/changelog.mjs notes 0.1.1
//
// A fragment is one file per user-visible change:
//   changelog.d/<issue-or-slug>.<kind>.md
// The file contains one paragraph, no heading and no leading "- ".

import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { foldFragmentBody, fragmentNameParts, fragmentNameProblem, fragmentNames, fragmentProblem, KINDS, releaseArgumentProblem } from './lib/changelog-fragments.mjs'
import { STATUS_FILES, STATUS_MARKERS, rewriteStatusLine } from './lib/mechanical-release.mjs'

const DIR = 'changelog.d'
const CHANGELOG = 'CHANGELOG.md'
const TITLES = { added: 'Added', changed: 'Changed', deprecated: 'Deprecated', removed: 'Removed', fixed: 'Fixed', security: 'Security' }

function fragments() {
  // Which files count as fragments is one rule, shared with the release count
  // (#548) so a release can never fold a set the nightly job measured differently.
  // This tool still treats a missing directory as nothing to fold; the release
  // count does not, because a count it could not measure must not read as zero.
  if (!existsSync(DIR)) return []
  return fragmentNames(DIR).map((name) => {
    const parts = fragmentNameParts(name)
    const raw = readFileSync(join(DIR, name), 'utf8').trim()
    // `raw` is what `check` judges — a body that is not one paragraph is refused
    // before it can be rendered — and `body` is what both render sites publish
    // (#1218): one paragraph, so no line of it can begin at column 0.
    return { name, kind: parts?.kind, slug: parts?.slug, raw, body: foldFragmentBody(raw) }
  })
}

function check() {
  const list = fragments()
  let failed = false
  for (const fragment of list) {
    // #1856: one rule, printed here and refused by `release()` before its first
    // write, so the two commands cannot answer differently about one file.
    const problem = fragmentProblem(fragment.name, fragment.raw)
    if (problem !== null) {
      console.error(problem)
      failed = true
    }
  }
  if (failed) process.exit(1)
  console.log(`changelog: ${list.length} fragment(s) ok`)
}

function preview() {
  const list = fragments()
  if (list.length === 0) {
    console.log('changelog: no fragments')
    return
  }
  // #1858: the preview is the author's last read before a release, so a fragment
  // `release` cannot classify is named here and fails the command — dropping it
  // from the section while `release` deletes it is the one answer that reads
  // clean. Same sentence `check` prints, decided by reading, before any heading.
  let failed = false
  for (const fragment of list) {
    const problem = fragmentNameProblem(fragment.name)
    if (problem !== null) {
      console.error(problem)
      failed = true
    }
  }
  if (failed) process.exit(1)
  for (const kind of KINDS) {
    const entries = list.filter((fragment) => fragment.kind === kind)
    if (entries.length === 0) continue
    console.log(`### ${TITLES[kind]}`)
    for (const entry of entries) console.log(`- ${entry.body}`)
    console.log('')
  }
}

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? fallback
}

function refuse(message) {
  console.error(`changelog: ${message}; nothing was written`)
  process.exit(1)
}

function parseJson(file, raw) {
  try {
    return JSON.parse(String(raw))
  } catch {
    refuse(`${file} is not valid JSON`)
  }
}

// #1799: every refusal a release can produce is decided here, by reading only,
// before the caller writes anything. `release()` used to write `CHANGELOG.md` and
// delete every fragment first and call this routine afterwards, so a README it
// could not rewrite destroyed `changelog.d/` and moved the newest changelog
// section a version ahead of `package.json` while printing "nothing was written".
// The same routine returned nothing; it now returns the exact writes to apply,
// and `release()` applies them before it removes a single fragment.
function planBump(version, date) {
  const pkgRaw = readFileSync('package.json', 'utf8')
  const previous = String(parseJson('package.json', pkgRaw).version ?? '')
  if (!/^\d+\.\d+\.\d+$/.test(previous)) {
    refuse(`package.json has no version like "1.2.3" (it reads ${JSON.stringify(previous)})`)
  }
  // Bumping to the version the tree already names stays a no-op, as it always was:
  // the READMEs and the version files are left untouched and only the changelog
  // section and the fragments move.
  if (previous === version) return []
  const escaped = previous.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const versionField = new RegExp(`"version":\\s*"${escaped}"`)
  if (!versionField.test(pkgRaw)) {
    refuse(`package.json names ${JSON.stringify(previous)} but has no "version" field carrying it`)
  }
  const readmes = STATUS_FILES.map((file) => ({ file, marker: STATUS_MARKERS[file], text: readFileSync(file, 'utf8') }))
  for (const entry of readmes) {
    if (rewriteStatusLine(entry.text, entry.marker, version, date) === null) {
      refuse(`${entry.file} has no status line starting with ${JSON.stringify(entry.marker)}`)
    }
  }
  const lockRaw = readFileSync('package-lock.json', 'utf8')
  parseJson('package-lock.json', lockRaw)
  const composeRaw = readFileSync('docker-compose.yml', 'utf8')
  if (!/(image:\s*fledge:)[^\s]+/.test(composeRaw)) {
    refuse('docker-compose.yml has no "image: fledge:<version>" line')
  }
  let seen = 0
  const lockNext = lockRaw.replace(new RegExp(`"version":\\s*"${escaped}"`, 'g'), (match) => {
    seen += 1
    return seen <= 2 ? `"version": "${version}"` : match
  })
  return [
    { file: 'package.json', text: pkgRaw.replace(versionField, `"version": "${version}"`) },
    { file: 'package-lock.json', text: lockNext },
    { file: 'docker-compose.yml', text: composeRaw.replace(/(image:\s*fledge:)[^\s]+/, `$1${version}`) },
    ...readmes.map((entry) => ({ file: entry.file, text: rewriteStatusLine(entry.text, entry.marker, version, date) })),
  ]
}

function release() {
  const raw = process.argv[3]
  if (raw === undefined) {
    console.error('usage: node scripts/changelog.mjs release <version> [--date YYYY-MM-DD]')
    process.exit(1)
  }
  // #1853: both arguments are decided before `fragments()` reads, and long
  // before the first write. A refusal here leaves the tree exactly as it was,
  // fragments included, so the next attempt starts from the same place.
  const date = arg('--date', new Date().toISOString().slice(0, 10))
  const problem = releaseArgumentProblem(raw, date)
  if (problem !== null) refuse(problem)
  const version = raw.replace(/^v/, '')
  const dryRun = process.argv.includes('--dry-run')
  const list = fragments()
  if (list.length === 0) {
    console.error('changelog: no fragments to release')
    process.exit(1)
  }
  // #1856: every fragment this run would delete has to be one it can publish, so
  // the name rule `check` prints is refused here — by reading only, before the
  // first write, so a name that carries no kind is neither dropped nor counted.
  // The body half stays `check`'s: `release` folds a body (#1218) instead of
  // refusing it, and this card is the fragment-name path.
  for (const fragment of list) {
    const problem = fragmentNameProblem(fragment.name)
    if (problem !== null) refuse(problem)
  }
  const sections = []
  let published = 0
  for (const kind of KINDS) {
    const entries = list.filter((fragment) => fragment.kind === kind)
    if (entries.length === 0) continue
    published += entries.length
    sections.push(`### ${TITLES[kind]}\n\n${entries.map((entry) => `- ${entry.body}`).join('\n')}`)
  }
  const section = `## [${version}] — ${date}\n\n${sections.join('\n\n')}\n`
  const changelog = readFileSync(CHANGELOG, 'utf8')
  const marker = '## [Unreleased]'
  if (!changelog.includes(marker)) {
    console.error(`changelog: ${CHANGELOG} has no "${marker}" section`)
    process.exit(1)
  }
  // #1859: a section for this version is not a retry — the changelog is
  // append-only history, and two blocks for one version cannot be told apart
  // afterwards while `version.mjs check` reads only the newest one. The heading
  // is matched exactly, and the version is escaped so `1.0.0` cannot answer for
  // `1.0.0-rc.1` or `1x0x0`.
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`^## \\[${escapedVersion}\\]`, 'm').test(changelog)) {
    refuse(`${CHANGELOG} already has a section for ${version}`)
  }
  // #1808: a fragment body is the author's prose, so the insert is a function,
  // not a replacement string — `String.replace` reads `$&`, `` $` ``, `$'` and
  // `$$` in that prose as substitution patterns, and the release deletes the
  // fragments afterwards, leaving the mangled text as the only copy.
  const next = changelog.replace(marker, () => `${marker}\n\n${section}`)
  // #1799: plan first, write second, remove fragments last. A tree this release
  // cannot finish is refused on a read, so the fragments it would have folded are
  // still on disk for the next attempt and `version.mjs check` stays green.
  // #1857: the plan sits above the dry-run exit because a rehearsal that cannot
  // see a refusal is worse than none — it is the answer an operator checks before
  // a release window, and it used to read green for a tree the release refuses.
  const bump = planBump(version, date)
  if (dryRun) {
    console.log(next)
    return
  }
  writeFileSync(CHANGELOG, next)
  for (const write of bump) writeFileSync(write.file, write.text)
  for (const fragment of list) unlinkSync(join(DIR, fragment.name))
  console.log(`changelog: released ${version} (${published} fragments); versions bumped to ${version}`)
}

function notes() {
  const raw = process.argv[3]
  if (raw === undefined) {
    console.error('usage: node scripts/changelog.mjs notes <version>')
    process.exit(1)
  }
  const version = raw.replace(/^v/, '')
  const changelog = readFileSync(CHANGELOG, 'utf8')
  const start = changelog.indexOf(`## [${version}]`)
  if (start === -1) {
    console.error(`changelog: no section for ${version}`)
    process.exit(1)
  }
  const rest = changelog.slice(start)
  const next = rest.indexOf('\n## [', 3)
  console.log((next === -1 ? rest : rest.slice(0, next)).trim())
}

const command = process.argv[2]
if (command === 'check') check()
else if (command === 'preview') preview()
else if (command === 'release') release()
else if (command === 'notes') notes()
else {
  console.error('usage: node scripts/changelog.mjs check|preview|release|notes')
  process.exit(1)
}
