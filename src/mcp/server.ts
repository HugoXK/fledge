import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Store } from '../db.js'
import { openApiDocument } from '../api/openapi.js'
import { JOB_KINDS } from '../jobs/runner.js'
import { authenticateApiToken } from '../lib/apiToken.js'
import { jobSummary } from '../lib/jobSummary.js'
import { rateLimitKey, type RateLimiter } from '../lib/rateLimit.js'
import { JOBS_READ_SCOPE, JOBS_WRITE_SCOPE, type TokenScope } from '../lib/tokens.js'
import type { ManagementService } from '../management/service.js'
import { enqueueJob } from '../routes/jobsWrite.js'
import { VERSION } from '../version.js'

// #2157: stateless, read-only MCP transport. The bearer token is the only
// identity; one POST carries one JSON-RPC message and no session or stream.
const PROTOCOL_VERSION = '2025-03-26'
const DEFAULT_LIMIT = 50

const TOOLS = [
  {
    name: 'list_jobs',
    description: "List the caller's own jobs, newest first. Pages by the last job id returned.",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_openapi',
    description: 'Return the OpenAPI 3.1 document for the public API v1 surface as JSON text.',
    inputSchema: {},
  },
  {
    name: 'enqueue_job',
    description: "Queue one manual job for one of the caller's repositories. The same idempotencyKey and arguments replay the original job; a different request with the same key conflicts.",
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string' },
        kind: { type: 'string' },
        goal: { type: 'string' },
        prUrl: { type: 'string' },
        workItemId: { type: 'string' },
        priority: { type: 'integer', minimum: 0, maximum: 100 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['repoId', 'kind', 'idempotencyKey'],
      additionalProperties: false,
    },
  },
] as const

const ENQUEUE_JOB_FIELDS = new Set(['repoId', 'kind', 'goal', 'prUrl', 'workItemId', 'priority', 'idempotencyKey'])

type JsonRpcId = string | number | null

const rpcErrorBody = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
const rpcResultBody = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result })
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const errorText = (type: string, message: string, code?: string) => JSON.stringify({ error: { type, message, ...(code === undefined ? {} : { code }) } })
const toolResult = (text: string, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] })

function listJobs(store: Store, userId: string, args: Record<string, unknown>): { text: string } | { errorType: string; message: string } {
  const { limit, cursor } = args
  // The tool schema advertises 1..100; a machine caller gets invalid params
  // rather than the query route's silent clamp.
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
    return { errorType: 'invalid_params', message: 'limit must be an integer from 1 to 100' }
  }
  if (cursor !== undefined && typeof cursor !== 'string') return { errorType: 'invalid_params', message: 'cursor must be a string' }
  const after = cursor === undefined ? null : store.jobCursorForUser(userId, cursor)
  if (after === undefined) return { errorType: 'invalid_cursor', message: 'cursor must be the id of one of your own jobs' }
  const pageSize = limit ?? DEFAULT_LIMIT
  const rows = store.listJobsForUserAfter(userId, pageSize + 1, after)
  const page = rows.slice(0, pageSize)
  const last = page[page.length - 1]
  return { text: JSON.stringify({ data: page.map(jobSummary), next_cursor: rows.length > pageSize && last !== undefined ? last.id : null }) }
}

type McpIdentity = { userId: string; scope: TokenScope }

// An MCP token may hold either API jobs scope. The exact-scope helper keeps the
// other API v1 routes unchanged; a write token is accepted only after the read
// probe says the token is live but outside that scope, and each tool then checks
// its own required scope.
function authenticateMcp(request: FastifyRequest, store: Store): { kind: 'ok'; identity: McpIdentity } | { kind: 'unauthorized' | 'forbidden' } {
  const read = authenticateApiToken(request, store, JOBS_READ_SCOPE)
  if (read.kind === 'ok') return { kind: 'ok', identity: { userId: read.user.id, scope: JOBS_READ_SCOPE } }
  if (read.kind === 'unauthorized') return { kind: 'unauthorized' }
  const write = authenticateApiToken(request, store, JOBS_WRITE_SCOPE)
  if (write.kind === 'ok') return { kind: 'ok', identity: { userId: write.user.id, scope: JOBS_WRITE_SCOPE } }
  return { kind: write.kind }
}

export function createMcpHandler(
  app: FastifyInstance,
  { store, apiLimiter, management }: { store: Store; apiLimiter: RateLimiter; management: ManagementService },
): (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  // Auth and the limiter run before the body is parsed, so a refused token
  // never reaches last_used_at and malformed JSON reaches the JSON-RPC layer.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body)
  })
  const authenticated = new WeakMap<FastifyRequest, McpIdentity>()
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!apiLimiter.take(`mcp:${rateLimitKey(request)}`)) {
      return reply.code(429).send({ error: { type: 'rate_limited', message: 'Too many API requests' } })
    }
    const auth = authenticateMcp(request, store)
    if (auth.kind !== 'ok') {
      const denied = auth.kind === 'unauthorized'
        ? { code: 401, type: 'invalid_api_key', message: 'Missing or invalid Fledge API token' }
        : { code: 403, type: 'insufficient_scope', message: 'This Fledge API token is not allowed to use the MCP endpoint' }
      return reply.code(denied.code).send({ error: { type: denied.type, message: denied.message } })
    }
    authenticated.set(request, auth.identity)
  })

  return async (request, reply) => {
    const identity = authenticated.get(request)
    if (identity === undefined) {
      return reply.code(401).send({ error: { type: 'invalid_api_key', message: 'Missing or invalid Fledge API token' } })
    }
    const userId = identity.userId
    let parsed: unknown
    try {
      parsed = JSON.parse(typeof request.body === 'string' ? request.body : '')
    } catch {
      return reply.code(400).send(rpcErrorBody(null, -32700, 'Parse error'))
    }
    if (!isRecord(parsed)) return reply.code(200).send(rpcErrorBody(null, -32600, 'Invalid Request'))
    const id = parsed.id
    if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return reply.code(200).send(rpcErrorBody(null, -32600, 'Invalid Request'))
    }
    const responseId: JsonRpcId = id === undefined ? null : id
    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      return reply.code(200).send(rpcErrorBody(responseId, -32600, 'Invalid Request'))
    }
    const method = parsed.method
    if (id === undefined) return reply.code(202).send()
    if (method === 'initialize') {
      return reply.send(rpcResultBody(responseId, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'fledge', version: VERSION },
      }))
    }
    if (method === 'ping') return reply.send(rpcResultBody(responseId, {}))
    if (method === 'tools/list') return reply.send(rpcResultBody(responseId, { tools: TOOLS }))
    if (method === 'tools/call') {
      const params = parsed.params
      const failParams = (name: string, message: string) => {
        store.audit(userId, 'mcp.tool_call', `${name.slice(0, 100)} invalid_params`)
        return reply.send(rpcErrorBody(responseId, -32602, message))
      }
      if (!isRecord(params)) return failParams('unknown', 'Invalid params')
      const name = params.name
      if (typeof name !== 'string') return failParams('unknown', 'Invalid params')
      const args = params.arguments
      if (args !== undefined && !isRecord(args)) return failParams(name, 'Invalid params')
      const toolArgs = args ?? {}
      const tool = TOOLS.find((candidate) => candidate.name === name)
      if (tool === undefined) return failParams(name, `Unknown tool: ${name.slice(0, 100)}`)
      const requiredScope = tool.name === 'enqueue_job' ? JOBS_WRITE_SCOPE : JOBS_READ_SCOPE
      if (identity.scope !== requiredScope) {
        const message = tool.name === 'enqueue_job'
          ? 'This Fledge API token is not allowed to create jobs'
          : 'This Fledge API token is not allowed to read jobs'
        store.audit(userId, 'mcp.tool_call', `${tool.name} insufficient_scope`)
        return reply.send(rpcResultBody(responseId, toolResult(errorText('insufficient_scope', message), true)))
      }
      if (tool.name === 'enqueue_job') {
        const unknown = Object.keys(toolArgs).find((key) => !ENQUEUE_JOB_FIELDS.has(key))
        if (unknown !== undefined) return failParams('enqueue_job', `Unknown argument: ${unknown}`)
        const rawIdempotencyKey = toolArgs.idempotencyKey
        if (typeof rawIdempotencyKey !== 'string') {
          return failParams('enqueue_job', 'idempotencyKey must be a non-empty string of at most 200 characters')
        }
        if (rawIdempotencyKey.length > 200) return failParams('enqueue_job', 'idempotencyKey must be at most 200 characters')
        const idempotencyKey = rawIdempotencyKey.trim()
        if (idempotencyKey === '') return failParams('enqueue_job', 'idempotencyKey is required')
        const repoId = toolArgs.repoId
        if (typeof repoId !== 'string') return failParams('enqueue_job', 'repoId must be a string')
        const kind = toolArgs.kind
        if (typeof kind !== 'string' || !(JOB_KINDS as readonly string[]).includes(kind)) {
          return failParams('enqueue_job', `kind must be one of: ${JOB_KINDS.join(', ')}`)
        }
        for (const field of ['goal', 'prUrl', 'workItemId'] as const) {
          const value = toolArgs[field]
          if (value !== undefined && typeof value !== 'string') return failParams('enqueue_job', `${field} must be a string`)
        }
        const priority = toolArgs.priority
        if (priority !== undefined && (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 100)) {
          return failParams('enqueue_job', 'priority must be an integer between 0 and 100')
        }
        const result = await enqueueJob({ store, management }, {
          userId,
          requestId: request.id,
          repoId,
          kind,
          goal: toolArgs.goal as string | undefined,
          prUrl: toolArgs.prUrl as string | undefined,
          workItemId: toolArgs.workItemId as string | undefined,
          priority,
          idempotencyKey,
        })
        if (result.ok) {
          store.audit(userId, 'mcp.tool_call', 'enqueue_job ok')
          return reply.send(rpcResultBody(responseId, toolResult(JSON.stringify({ jobId: result.jobId }))))
        }
        store.audit(userId, 'mcp.tool_call', `enqueue_job ${result.error.type}`)
        return reply.send(rpcResultBody(responseId, toolResult(errorText(result.error.type, result.error.message, result.error.code), true)))
      }
      if (tool.name === 'list_jobs') {
        const unknown = Object.keys(toolArgs).find((key) => key !== 'limit' && key !== 'cursor')
        if (unknown !== undefined) return failParams('list_jobs', `Unknown argument: ${unknown}`)
      }
      const result = tool.name === 'list_jobs' ? listJobs(store, userId, toolArgs) : { text: JSON.stringify(openApiDocument()) }
      if ('errorType' in result) {
        store.audit(userId, 'mcp.tool_call', `${tool.name} ${result.errorType}`)
        if (result.errorType === 'invalid_params') return reply.send(rpcErrorBody(responseId, -32602, result.message))
        return reply.send(rpcResultBody(responseId, toolResult(errorText(result.errorType, result.message), true)))
      }
      store.audit(userId, 'mcp.tool_call', `${tool.name} ok`)
      return reply.send(rpcResultBody(responseId, toolResult(result.text)))
    }
    return reply.send(rpcErrorBody(responseId, -32601, 'Method not found'))
  }
}
