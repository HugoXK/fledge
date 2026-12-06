import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { routeSourceFiles } from './routeSources.js'

// #1616: `docs/api.md` is the route reference, and nothing noticed when a route
// shipped without a row. Fifty registered routes had none, so a reader who
// trusted the document saw a smaller app than the one that runs.
//
// This test reads the registrations out of the source — the same places
// `test/routeClassSweep.test.ts` reads, through the same shipped reader — and
// compares them with the tables in the document. It fails in both directions: a
// route with no row is the drift the card names, and a row with no route keeps a
// reference that reads complete while it describes an app that no longer exists.
//
// The row is the unit, so the check is set equality over `METHOD /path`. A row
// whose method cell is `ALL` stands for every method the proxy answers, which is
// how the workspace proxy is registered.

const DOC = fileURLToPath(new URL('../docs/api.md', import.meta.url))

// The registration forms this reader understands. `all` is the one that carries
// more than a single method; a form outside this set is refused rather than
// skipped, because an unread registration is a route with no row — the defect
// this file exists to catch.
const ROUTE_FORMS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all'])
const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

/** Comments are not registrations: a commented-out route must not need a row. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

// #1225: `src/app.ts` is not the only file that registers a route. `routeSources`
// is the shipped answer to "where may a route be registered", so this test sees a
// new module without anyone remembering to teach it. Each file is stripped on its
// own: a comment opener inside one file would otherwise pair with a closer in the
// next.
const ROUTE_SOURCE = routeSourceFiles().map(({ text }) => withoutComments(text)).join('\n')

/** Every route the app registers, as `METHOD /path`. */
export function registeredRoutes(source = ROUTE_SOURCE): string[] {
  const text = withoutComments(source)
  // `app.route({ method, url })` keeps the method in an object this reader cannot
  // follow. Refuse it instead of letting a route past with no row.
  if (/app\.route\s*\(/.test(text)) throw new Error('the drift test cannot read app.route(...); register with a verb or teach registeredRoutes')
  // A double-quoted registration would be skipped as "not a route" by the
  // single-quote pattern below, which is the same silent hole.
  const doubleQuoted = /app\.([A-Za-z]+)\(\s*"([^"]*)"/.exec(text)
  if (doubleQuoted !== null) throw new Error(`the drift test cannot read app.${doubleQuoted[1]}("${doubleQuoted[2]}"); register with single quotes`)
  const found: string[] = []
  for (const match of text.matchAll(/app\.([A-Za-z]+)\(\s*'([^']*)'/g)) {
    const form = (match[1] ?? '').toLowerCase()
    const path = match[2] ?? ''
    if (!ROUTE_FORMS.has(form)) {
      // `app.addHook('onResponse', …)` is not a route; `app.options('/x', …)` is,
      // and it is refused rather than skipped.
      if (path.startsWith('/')) throw new Error(`the drift test cannot read app.${form}('${path}'); teach registeredRoutes or drop the form`)
      continue
    }
    if (form === 'all') {
      for (const method of ALL_METHODS) found.push(`${method} ${path}`)
      continue
    }
    found.push(`${form.toUpperCase()} ${path}`)
  }
  return found
}

/** Every route row the document carries, as `METHOD /path`. */
export function documentedRoutes(doc: string): string[] {
  const found: string[] = []
  for (const line of doc.split('\n')) {
    const match = /^\|\s*([A-Z]+)\s*\|\s*`([^`]+)`\s*\|/.exec(line)
    if (match === null) continue
    const method = match[1] ?? ''
    const path = match[2] ?? ''
    if (method === 'ALL') {
      for (const each of ALL_METHODS) found.push(`${each} ${path}`)
      continue
    }
    if (!(ALL_METHODS as readonly string[]).includes(method)) continue
    found.push(`${method} ${path}`)
  }
  return found
}

function uniqueSorted(list: readonly string[]): string[] {
  return [...new Set(list)].sort()
}

test('#1616 the drift reader finds the routes it is meant to compare', () => {
  const routes = registeredRoutes()
  // Not a pinned count: this only refuses a reader that found nothing, which is
  // what a broken pattern or a moved file looks like.
  assert.ok(routes.length > 0, 'the drift test found no registered route; the pattern is wrong, not the app')
  assert.ok(documentedRoutes(readFileSync(DOC, 'utf8')).length > 0, 'the drift test found no route row in docs/api.md; the table shape changed')
})

test('#1616 every registered route has a row in docs/api.md', () => {
  const routes = uniqueSorted(registeredRoutes())
  const documented = new Set(documentedRoutes(readFileSync(DOC, 'utf8')))
  const missing = routes.filter((route) => !documented.has(route))
  assert.deepEqual(
    missing,
    [],
    `docs/api.md has no row for ${missing.length} registered route(s):\n${missing.map((route) => `  ${route}`).join('\n')}\nAdd the row to the table of the section it belongs to, or the reference describes an app smaller than the one that runs.`,
  )
})

test('#1616 every row in docs/api.md names a route the app registers', () => {
  const routes = new Set(registeredRoutes())
  const documented = uniqueSorted(documentedRoutes(readFileSync(DOC, 'utf8')))
  const stale = documented.filter((route) => !routes.has(route))
  assert.deepEqual(
    stale,
    [],
    `docs/api.md documents ${stale.length} route(s) the app no longer registers:\n${stale.map((route) => `  ${route}`).join('\n')}\nA stale row reads as a live route, so delete it with the route.`,
  )
})

test('#1616 a route has exactly one row, so two rows cannot disagree', () => {
  const documented = documentedRoutes(readFileSync(DOC, 'utf8'))
  const seen = new Set<string>()
  const repeated: string[] = []
  for (const route of documented) {
    if (seen.has(route)) repeated.push(route)
    seen.add(route)
  }
  assert.deepEqual(
    [...new Set(repeated)].sort(),
    [],
    `docs/api.md carries more than one row for:\n${[...new Set(repeated)].map((route) => `  ${route}`).join('\n')}\nTwo rows can state two different auth values for one route; keep one.`,
  )
})
