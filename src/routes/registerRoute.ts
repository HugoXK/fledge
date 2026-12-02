import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify'

// #1225: the settings surface is registered through this descriptor so a route
// cannot be added without saying how it is authorised. The declaration is what
// the gate reads; the guard still runs inside the handler, because a
// `preHandler` would change when the viewer is computed and what a CSRF refusal
// answers.
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'

export type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> | void

export interface RouteDescriptor {
  method: RouteMethod
  path: string
  auth: 'approved'
  csrf: 'required' | 'none'
  // Fastify's own options object, carried untouched: a route that paces itself
  // writes `config: { rateLimit: … }` at its call site, so the limit stays
  // visible to readers and to CodeQL's Fastify model instead of hiding inside a
  // helper no analyzer follows (`src/app.ts:663-670`).
  config?: RouteShorthandOptions['config']
  handler: RouteHandler
}

export interface RouteMeta {
  auth: RouteDescriptor['auth']
  csrf: RouteDescriptor['csrf']
  config?: RouteShorthandOptions['config']
}

// The verb-shaped face of the registry. Registration stays a call site in a
// module — `app.post('/settings/tokens', …)` — so the two source readers keep
// seeing the route where it is registered instead of a table consumed by a
// loop they cannot follow. Each method hands the one descriptor to
// `registerRoute`, which is the only place that touches Fastify.
export interface RouteRegistrar {
  get(path: string, meta: RouteMeta, handler: RouteHandler): void
  post(path: string, meta: RouteMeta, handler: RouteHandler): void
  put(path: string, meta: RouteMeta, handler: RouteHandler): void
  delete(path: string, meta: RouteMeta, handler: RouteHandler): void
  patch(path: string, meta: RouteMeta, handler: RouteHandler): void
}

/** Install one described route. Throws when the descriptor is half-written. */
export function registerRoute(app: FastifyInstance, descriptor: RouteDescriptor): void {
  // Widened before the comparison: the type says the field is present, and this
  // is the runtime check for a caller that bypassed it (the negative fixture).
  const auth: string = descriptor.auth
  const csrf: string = descriptor.csrf
  if (auth !== 'approved') {
    throw new Error(`route ${descriptor.method} ${descriptor.path} must declare auth: 'approved'`)
  }
  if (csrf !== 'required' && csrf !== 'none') {
    throw new Error(`route ${descriptor.method} ${descriptor.path} must declare csrf: 'required' or 'none'`)
  }
  // Only `config` travels on; `auth` and `csrf` are this module's vocabulary and
  // Fastify never sees them. The object itself is forwarded, not rebuilt.
  const options: RouteShorthandOptions = descriptor.config === undefined ? {} : { config: descriptor.config }
  switch (descriptor.method) {
    case 'GET':
      app.get(descriptor.path, options, descriptor.handler)
      return
    case 'POST':
      app.post(descriptor.path, options, descriptor.handler)
      return
    case 'PUT':
      app.put(descriptor.path, options, descriptor.handler)
      return
    case 'DELETE':
      app.delete(descriptor.path, options, descriptor.handler)
      return
    case 'PATCH':
      app.patch(descriptor.path, options, descriptor.handler)
      return
    default:
      throw new Error(`route ${String(descriptor.method)} ${descriptor.path} names a method the registry cannot install`)
  }
}

/** The verb-shaped registrar a route module writes its call sites through. */
export function routeRegistrar(app: FastifyInstance): RouteRegistrar {
  const install = (method: RouteMethod) => (path: string, meta: RouteMeta, handler: RouteHandler): void => {
    registerRoute(app, { method, path, ...meta, handler })
  }
  return {
    get: install('GET'),
    post: install('POST'),
    put: install('PUT'),
    delete: install('DELETE'),
    patch: install('PATCH'),
  }
}
