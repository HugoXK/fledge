import { readFileSync } from 'node:fs'
import { routeSourceFiles } from './routeSources.js'

// The route reader both checks share: `test/apiDocRoutes.test.ts` (#1289) checks
// that `docs/api.md` carries no row the app does not serve, and
// `test/openapi.test.ts` (#1243, #1293) checks that the OpenAPI contract
// describes every route the app registers. One definition of "a route the app
// registers" keeps the two checks from disagreeing about what a route is — and
// keeps a second, weaker scanner out of the tree.

const API_DOC = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8')
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const VERB_FORMS = new Set(METHODS.map((method) => method.toLowerCase()))

// Comments are removed before the scan: the app's own explanations quote route
// shapes, and a commented-out registration is not a route.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

// #1225: every file that may register a route, not only `src/app.ts`; the
// settings surface moved to `src/routes/settings.ts`. Stripped per file, so a
// comment opener inside one file cannot close on the next.
const APP_SOURCE = routeSourceFiles().map(({ text }) => withoutComments(text)).join('\n')

// `/repos/:id/instance` and `/repos/:repo/instance` are the same route: the
// parameter name is documentation, not contract. A trailing slash is not a
// different route either.
export function normalisePath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '')
  const segments = trimmed
    .split('/')
    .map((segment) => (segment.startsWith(':') ? ':' : segment))
  return segments.join('/') || '/'
}

/**
 * Every route the app registers, as the method and the path as written. The
 * path is kept raw here so a failure can be reported with the shape the reader
 * must copy — `:id`, not the normalised `:`.
 */
export function registeredEntries(source = APP_SOURCE): Array<{ method: string; path: string }> {
  const text = withoutComments(source)
  // `app.route({ method, url })` keeps the method in an object, which this
  // reader cannot read; refuse it instead of skipping a route silently.
  if (/app\.route\s*\(/.test(text)) throw new Error('the checker cannot read app.route(...); teach registeredRoutes or register with a verb')

  const entries: Array<{ method: string; path: string }> = []
  // Both quote styles are read: a route is a route whichever quote the author
  // used, and a reader that only understands one style reports the other as
  // "not a route" (#1293).
  for (const match of text.matchAll(/app\.([A-Za-z]+)\(\s*['"]([^'"]*)['"]/g)) {
    const form = (match[1] ?? '').toLowerCase()
    const path = match[2] ?? ''
    if (form === 'all') {
      // `app.all` answers every method, so a document row for any of them is served.
      for (const method of METHODS) entries.push({ method, path })
      continue
    }
    if (!VERB_FORMS.has(form)) {
      // `app.addHook('onResponse', …)` is not a route; a route-shaped form this
      // reader does not know is refused rather than skipped.
      if (path.startsWith('/')) throw new Error(`the checker cannot read app.${form}('${path}'); teach registeredRoutes or drop the form`)
      continue
    }
    entries.push({ method: form.toUpperCase(), path })
  }
  return entries
}

/** Every route the app registers, as `METHOD /normalised/path`. */
export function registeredRoutes(source = APP_SOURCE): Set<string> {
  return new Set(registeredEntries(source).map((entry) => `${entry.method} ${normalisePath(entry.path)}`))
}

/**
 * The `| METHOD | \`path\` |` rows of the endpoint table.
 *
 * `| * |` is the row an `app.all(...)` registration gets: one line for five
 * verbs, which is how `/repos/:id/workspace/app*` has always been written. It
 * expands here, so a documented `app.all` route is not read back as five
 * missing ones — the single row already says every method is answered.
 */
export function documentedRoutes(markdown = API_DOC): Array<{ method: string; path: string }> {
  const rows: Array<{ method: string; path: string }> = []
  for (const line of markdown.split('\n')) {
    // The verbs are read with or without the backticks the `| \`*\` |` row uses.
    const match = /^\|\s*`?(GET|POST|PUT|PATCH|DELETE|\*)`?\s*\|\s*`([^`]+)`\s*\|/.exec(line)
    if (match === null) continue
    const methods = match[1] === '*' ? METHODS : [match[1] as string]
    for (const method of methods) rows.push({ method, path: (match[2] as string).trim() })
  }
  return rows
}

/**
 * One line per registration with no row: `missing-row: METHOD path`. The other
 * direction (`undocumentedRoutes`) catches a row the app does not serve; this
 * one catches a served route an operator cannot discover.
 */
export function missingRows(markdown = API_DOC, source = APP_SOURCE): string[] {
  const rows = documentedRoutes(markdown)
  const documented = new Set(rows.map((row) => `${row.method} ${normalisePath(row.path)}`))
  const missing: string[] = []
  for (const entry of registeredEntries(source)) {
    if (documented.has(`${entry.method} ${normalisePath(entry.path)}`)) continue
    if (missing.includes(`missing-row: ${entry.method} ${entry.path}`)) continue
    missing.push(`missing-row: ${entry.method} ${entry.path}`)
  }
  return missing.sort()
}

/** One line per row the app does not serve: `undocumented-route: METHOD path`. */
export function undocumentedRoutes(markdown = API_DOC, source = APP_SOURCE): string[] {
  const registered = registeredRoutes(source)
  return documentedRoutes(markdown)
    .filter((row) => !registered.has(`${row.method} ${normalisePath(row.path)}`))
    .map((row) => `undocumented-route: ${row.method} ${row.path}`)
}
