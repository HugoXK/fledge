import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { registerRoute, type RouteDescriptor } from '../src/routes/registerRoute.js'
import { MemoryMailer, testConfig } from './helpers.js'

// #1225: the settings routes were registered as bare handlers, so nothing in the
// tree said whether one of them checks a CSRF token or who may call it. They now
// sit behind a descriptor, and this file is the gate on that descriptor.
//
// Four checks, because any one of them alone can be satisfied by rot:
//   - the installation refuses a descriptor that does not declare auth or CSRF;
//   - every registration in `src/routes/settings.ts` declares both, and a
//     `csrf: 'required'` handler really calls the guard (a declaration nobody
//     enforces would be worse than none);
//   - the four destructive routes keep their `config: { rateLimit: … }` literal;
//   - the set read from the source is exactly the set the running app prints, so
//     a forgotten descriptor and a stale one both fail.

const SETTINGS_SOURCE = readFileSync(new URL('../src/routes/settings.ts', import.meta.url), 'utf8')

interface RecordedRoute {
  verb: string
  path: string
  options: { config?: unknown }
}

function recordingApp(): { app: FastifyInstance; calls: RecordedRoute[] } {
  const calls: RecordedRoute[] = []
  const record = (verb: string) => (path: string, options: RecordedRoute['options']) => {
    calls.push({ verb, path, options })
  }
  const app = {
    get: record('get'),
    post: record('post'),
    put: record('put'),
    delete: record('delete'),
    patch: record('patch'),
  }
  return { app: app as unknown as FastifyInstance, calls }
}

test('#1225 registerRoute refuses a descriptor without auth or csrf', () => {
  const handler = async () => {}
  const missingAuth = { method: 'POST', path: '/settings/probe', csrf: 'required', handler } as unknown as RouteDescriptor
  const missingCsrf = { method: 'POST', path: '/settings/probe', auth: 'approved', handler } as unknown as RouteDescriptor
  const { app, calls } = recordingApp()
  assert.throws(() => registerRoute(app, missingAuth), /auth/)
  assert.throws(() => registerRoute(app, missingCsrf), /csrf/)
  assert.equal(calls.length, 0, 'a half-written descriptor installed a route')
})

test('#1225 registerRoute forwards config untouched and keeps auth/csrf out of Fastify', () => {
  const handler = async () => {}
  const { app, calls } = recordingApp()
  // The tree's own shape: the limit is stated at the call site so a reader and
  // CodeQL's Fastify model both see it (`src/app.ts:663-670`). The installer may
  // not rebuild it, so this pins the object identity, not its fields.
  const config = { rateLimit: { max: 7, timeWindow: 1234, keyGenerator: () => 'probe' } }
  registerRoute(app, { method: 'POST', path: '/settings/probe', auth: 'approved', csrf: 'required', config, handler })
  registerRoute(app, { method: 'GET', path: '/settings/read', auth: 'approved', csrf: 'none', handler })
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.verb, 'post')
  assert.equal(calls[0]?.path, '/settings/probe')
  assert.equal(calls[0]?.options.config, config, 'the config object reached Fastify rebuilt instead of as written')
  assert.deepEqual(Object.keys(calls[0]?.options ?? {}), ['config'], 'only `config` may reach Fastify; auth/csrf are the registry vocabulary')
  assert.equal(calls[1]?.verb, 'get')
  assert.equal(calls[1]?.options.config, undefined, 'a route without a limit gets no config object')
})

interface SourceRoute {
  method: string
  path: string
  auth: string | undefined
  csrf: string | undefined
  handler: string
}

/** The registration calls in the settings module, with their handler text. */
function sourceRoutes(source: string): SourceRoute[] {
  const routes: SourceRoute[] = []
  const pattern = /app\.(get|post|put|delete|patch)\(\s*'([^']+)',\s*\{/g
  for (const match of source.matchAll(pattern)) {
    const at = match.index ?? 0
    const metaStart = at + match[0].length - 1
    const metaEnd = closeBrace(source, metaStart, match[2] ?? '')
    if (metaEnd < 0) throw new Error(`unterminated descriptor for ${match[2] ?? ''}`)
    const meta = source.slice(metaStart + 1, metaEnd)
    const auth = /auth:\s*'([^']*)'/.exec(meta)?.[1]
    const csrf = /csrf:\s*'([^']*)'/.exec(meta)?.[1]
    routes.push({
      method: (match[1] ?? '').toUpperCase(),
      path: match[2] ?? '',
      auth,
      csrf,
      handler: handlerAfter(source, metaEnd, match[2] ?? ''),
    })
  }
  return routes
}

/** The `}` that closes the options object opened at `open`, nested objects included. */
function closeBrace(source: string, open: number, path: string): number {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error(`unterminated descriptor for ${path}`)
}

/** The arrow function that follows the descriptor, brace-balanced. */
function handlerAfter(source: string, from: number, path: string): string {
  const arrow = source.indexOf('=> {', from)
  if (arrow < 0) throw new Error(`no handler after the descriptor for ${path}`)
  let depth = 0
  for (let index = arrow + 3; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(arrow, index + 1)
    }
  }
  throw new Error(`unterminated handler for ${path}`)
}

test('#1225 every moved destructive route keeps the route-level limit at its call site', () => {
  // #460/#708: `@fastify/rate-limit` and CodeQL's Fastify model read a limit only
  // as a route-level `config.rateLimit`. A descriptor that carried the window
  // instead would move that shape into the installer, where no analyzer follows.
  const expected = new Map([
    ['/settings/policy', 'destructiveLimit'],
    ['/settings/providers/:id/delete', 'destructiveClassLimit'],
    ['/settings/tokens', 'destructiveLimit'],
    ['/settings/tokens/:id/revoke', 'destructiveLimit'],
  ])
  for (const [path, limiter] of expected) {
    const line = SETTINGS_SOURCE.split('\n').find((candidate) => candidate.includes(`app.post('${path}',`))
    assert.ok(line !== undefined, `${path} is no longer registered in src/routes/settings.ts`)
    assert.ok(
      line.includes(`config: { rateLimit: ${limiter} }`),
      `${path} lost its \`config: { rateLimit: ${limiter} }\` at the call site; a limit hidden in the installer is invisible to CodeQL`,
    )
  }
})

test('#1225 every settings registration declares auth and CSRF, and the CSRF guard runs', () => {
  const routes = sourceRoutes(SETTINGS_SOURCE)
  assert.ok(routes.length >= 15, `the reader found ${routes.length} settings registrations; it is meant to see every one`)
  const problems: string[] = []
  const seen = new Set<string>()
  for (const route of routes) {
    const key = `${route.method} ${route.path}`
    if (seen.has(key)) problems.push(`${key} is registered twice`)
    seen.add(key)
    if (route.auth !== 'approved') problems.push(`${key} does not declare auth: 'approved'`)
    if (route.csrf !== 'required' && route.csrf !== 'none') problems.push(`${key} does not declare csrf: 'required' or 'none'`)
    if (route.csrf === 'required' && !route.handler.includes('approvedCsrfGuard(request)')) {
      problems.push(`${key} declares csrf: 'required' but its handler never calls approvedCsrfGuard(request)`)
    }
    if (route.csrf === 'none' && route.handler.includes('approvedCsrfGuard(request)')) {
      problems.push(`${key} declares csrf: 'none' but its handler calls approvedCsrfGuard(request)`)
    }
  }
  const read = routes.find((route) => route.method === 'GET' && route.path === '/settings')
  if (read === undefined) problems.push('GET /settings has no descriptor')
  else if (!read.handler.includes('requireApproved(request)')) problems.push('GET /settings does not check requireApproved(request)')
  assert.deepEqual(problems, [])
})

/**
 * The routes `printRoutes({ commonPrefix: false })` prints. That tree nests a
 * path under its parent and labels a child with the suffix it adds (a sibling
 * can be compressed to `-readiness`), so the full path is the labels joined
 * from the root down. `HEAD` is Fastify's own companion to `GET`.
 */
function printedRoutes(tree: string): string[] {
  const stack: string[] = []
  const routes: string[] = []
  for (const line of tree.split('\n')) {
    const match = /^((?:│   | {4})*)(?:├── |└── )(.+)$/.exec(line)
    if (match === null) continue
    const depth = (match[1] ?? '').length / 4
    const label = match[2] ?? ''
    const methods = / \(([A-Z, ]+)\)$/.exec(label)
    const path = methods === null ? label : label.slice(0, methods.index)
    stack.length = depth
    stack[depth] = path
    if (methods === null) continue
    const full = stack.slice(0, depth + 1).join('').replace(/\/{2,}/g, '/')
    for (const method of (methods[1] ?? '').split(',').map((value) => value.trim())) {
      if (method !== '' && method !== 'HEAD') routes.push(`${method} ${full}`)
    }
  }
  return routes
}

const isSettingsPath = (route: string): boolean => {
  const path = route.slice(route.indexOf(' ') + 1)
  return path === '/settings' || path.startsWith('/settings/')
}

test('#1225 the descriptors are exactly the settings routes the app prints', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({
    config: testConfig(),
    store,
    mailer: new MemoryMailer(),
    runner: new MockRunner(),
    startScheduler: false,
  })
  try {
    const declared = sourceRoutes(SETTINGS_SOURCE).map((route) => `${route.method} ${route.path}`).sort()
    assert.deepEqual(
      declared.filter((route) => !isSettingsPath(route)),
      [],
      'a descriptor the manifest comparison below cannot see does not start with /settings',
    )
    const printed = [...new Set(printedRoutes(built.app.printRoutes({ commonPrefix: false })))].sort()
    assert.deepEqual(
      printed.filter(isSettingsPath),
      declared,
      'the settings routes in the running app differ from the descriptors in src/routes/settings.ts',
    )
  } finally {
    await built.close()
  }
})
