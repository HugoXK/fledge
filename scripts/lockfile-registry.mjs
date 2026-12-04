#!/usr/bin/env node
// Registry-host gate for the dependency lockfile (#1524). The logic lives in
// `scripts/lib/lockfile-registry.mjs`; this file is the CLI the CI job runs from
// the base tree, with the pull request's lockfile passed as data.
import { readFileSync } from 'node:fs'
import { ALLOWED_HOSTS, checkLockfile, describeFinding, versionProblem } from './lib/lockfile-registry.mjs'

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? fallback
}

const path = argument('--lockfile', 'package-lock.json')

let text
try {
  text = readFileSync(path, 'utf8')
} catch (error) {
  console.error(`lockfile-registry: cannot read ${path}: ${error.message}`)
  process.exit(1)
}

let lock
try {
  lock = JSON.parse(text)
} catch (error) {
  console.error(`lockfile-registry: ${path} is not valid JSON: ${error.message}`)
  process.exit(1)
}

// A format this gate does not read is a failure, never a skip: a future
// lockfileVersion must not pass untouched.
const version = versionProblem(lock)
if (version !== null) {
  console.error(`lockfile-registry: ${path}: ${version}`)
  process.exit(1)
}

const { findings, skippedLinks, resolvedCount } = checkLockfile(lock)

for (const finding of findings) console.error(`lockfile-registry: ${describeFinding(finding)}`)

if (skippedLinks.length > 0) {
  console.log(`lockfile-registry: skipped ${skippedLinks.length} workspace link entr${skippedLinks.length === 1 ? 'y' : 'ies'}: ${skippedLinks.join(', ')}`)
}

if (findings.length > 0) {
  console.error(`lockfile-registry: ${findings.length} finding(s) in ${path}; every tarball must come from ${ALLOWED_HOSTS.join(', ')} and carry an integrity`)
  process.exit(1)
}

console.log(`lockfile-registry: ${resolvedCount} resolved entries, all from ${ALLOWED_HOSTS.join(', ')}`)
