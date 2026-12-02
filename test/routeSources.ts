import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #1225: the settings routes moved out of `src/app.ts` and into
// `src/routes/settings.ts`, so a reader that still looks at one file reports an
// app smaller than the one that runs. This is the single answer to "where may a
// route be registered": `src/app.ts` plus every module under `src/routes/`,
// discovered at read time rather than written down here, so the next module is
// seen without anyone remembering to add it.
const APP = new URL('../src/app.ts', import.meta.url)
const ROUTES = new URL('../src/routes/', import.meta.url)

/** Absolute paths of every source file a route may be registered in. */
export function routeSourcePaths(): string[] {
  const modules = readdirSync(ROUTES)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .sort()
  return [fileURLToPath(APP), ...modules.map((name) => fileURLToPath(new URL(name, ROUTES)))]
}

/**
 * Each source file on its own. A reader that strips comments must do it per
 * file: read as one string, a comment opener inside a string — a route path such
 * as `/repos/:id/workspace/app/*` — pairs with a closer in the next file and
 * deletes every route between them.
 */
export function routeSourceFiles(): { path: string, text: string }[] {
  return routeSourcePaths().map((path) => ({ path, text: readFileSync(path, 'utf8') }))
}

/** Those files as one string, for the callers that read text and not routes. */
export function routeSourceText(): string {
  return routeSourceFiles().map(({ text }) => text).join('\n')
}
