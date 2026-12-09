// #1767: the policy a `ci-ok` verdict names is not one file. The verdict is
// produced by a small graph reached from two entry points — `ci-ok-run.mjs` for
// the publish side and `ci-ok-refresh.mjs` for the sweep — and the identity used
// to hash `scripts/ci-ok.mjs` alone, which imports nothing and decides nothing.
// A change to `gate-compare.mjs` or `ci-freshness.mjs` therefore changed what a
// verdict means while the identity stayed byte-identical, and every open head
// kept a verdict labelled current. The only way to force a recompute was a new
// commit, which voids that head's review PASS.
//
// The closure is read from the modules themselves rather than kept as a list:
// a list someone must remember to add a file to is the same bug with better
// manners. Both the static specifiers and the dynamic `import('./ci-changes.mjs')`
// at `ci-ok-run.mjs:204` are followed, because the dynamic edge is the one a
// static scan cannot see and it reaches verdict-producing code.

import { createHash } from 'node:crypto'
import { posix } from 'node:path'

/** Both ends of the verdict: the publisher and the sweep. */
export const GATE_ENTRYPOINTS = ['scripts/ci-ok-run.mjs', 'scripts/ci-ok-refresh.mjs']

// `import x from '…'`, `export { x } from '…'`, `export * from '…'`, the
// side-effect form `import '…'`, a dynamic `import('…')`, and a module named as
// `new URL('…', import.meta.url)` for a child process. A specifier is only
// followed when it is
// relative; `node:` and a bare package name are not part of the closure because
// the gate cannot load them from this tree.
const STATIC_FROM = /(?:^|\n)\s*(?:import|export)\b[^'"\n]*?\bfrom\s*['"](\.\.?\/[^'"]+)['"]/g
// The named form across lines — `import {` / one name per line / `} from '…'` —
// which `STATIC_FROM` cannot span because it refuses a newline between `import`
// and `from`. `scripts/ci-ok-run.mjs:66` is written that way, and the module it
// names defines `verdict()` and `checkRunPayload()`: the text and the publish
// decision. A walk that misses it leaves the identity still blind to a change in
// what a verdict means, which is the defect this file exists to close (#1767).
// The braces are the only part allowed to cross a newline, and the binding before
// them may not contain a quote, brace or semicolon, so a `} from` belonging to a
// later statement is not joined to this one.
const NAMED_FROM = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^'"{};]*?\{[^}]*\}\s*from\s*['"](\.\.?\/[^'"]+)['"]/g
const SIDE_EFFECT = /(?:^|\n)\s*import\s*['"](\.\.?\/[^'"]+)['"]/g
const DYNAMIC = /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g
// Not an import at all: `ci-ok-run.mjs:204` runs the classifier as a child
// process, naming it as `fileURLToPath(new URL('./ci-changes.mjs', import.meta.url))`.
// That file decides what a diff means, so it belongs to the closure even though
// no import edge reaches it.
const URL_REFERENCE = /new URL\(\s*['"](\.\.?\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g

/**
 * The source with comment-only lines removed.
 *
 * Not decoration: a comment that names a path — including this file's own
 * explanation of the URL form below — otherwise reads as an import edge, and the
 * walk would then require a file that does not exist, making the identity
 * unreadable forever and publishing a red verdict no fix can clear. Only
 * line-leading comments are removed, which is how this repository writes them; a
 * trailing comment that spells out a relative import would still be read, so the
 * specifier patterns below insist on a `./` or `../` path.
 */
export function stripComments(source) {
  return String(source)
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/'))
    })
    .join('\n')
}

/** Every specifier a module names, in source order, deduplicated. */
export function importSpecifiers(source) {
  const found = []
  const code = stripComments(source)
  for (const pattern of [STATIC_FROM, NAMED_FROM, SIDE_EFFECT, DYNAMIC, URL_REFERENCE]) {
    for (const match of code.matchAll(pattern)) {
      if (!found.includes(match[1])) found.push(match[1])
    }
  }
  return found
}

/** The path a relative specifier names, or null when it leaves this tree. */
export function resolveSpecifier(fromPath, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  const resolved = posix.normalize(posix.join(posix.dirname(fromPath), specifier))
  return resolved.startsWith('..') ? null : resolved
}

/**
 * The sorted module closure reachable from `entryPaths`.
 *
 * `read(path)` returns the file's text or throws; a module the walk cannot read
 * makes the closure unknown, which the caller must treat as "cannot name the
 * policy" rather than as a smaller closure.
 */
export function moduleClosure({ entryPaths = GATE_ENTRYPOINTS, read }) {
  const seen = new Set()
  const queue = [...entryPaths]
  while (queue.length > 0) {
    const path = queue.shift()
    if (path === undefined || seen.has(path)) continue
    seen.add(path)
    for (const specifier of importSpecifiers(read(path))) {
      const next = resolveSpecifier(path, specifier)
      if (next !== null && !seen.has(next)) queue.push(next)
    }
  }
  return [...seen].sort()
}

/** One hash over the closure: path and content of every module, order-stable. */
export function closureSha({ entryPaths = GATE_ENTRYPOINTS, read }) {
  const hash = createHash('sha256')
  for (const path of moduleClosure({ entryPaths, read })) {
    hash.update(path)
    hash.update('\0')
    hash.update(read(path))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 40)
}
