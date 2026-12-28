import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Store } from '../db.js'
import { JOB_KINDS } from '../jobs/runner.js'
import { authenticateApiToken } from '../lib/apiToken.js'
import { rateLimitKey, type RateLimiter } from '../lib/rateLimit.js'
import { JOBS_WRITE_SCOPE } from '../lib/tokens.js'
import { managementActor } from '../management/actor.js'
import type { ManagementService } from '../management/service.js'
import { commandJobId } from '../api/commandJobId.js'

// #2152: the enqueue half of the public API v1. Ownership is checked before
// the management command sees the target, so a foreign repository is
// indistinguishable from one that does not exist and creates no job.
export function createJobsWriteHandler(deps: { apiLimiter: RateLimiter; store: Store; management: ManagementService }) {
  const { apiLimiter, store, management } = deps
  return async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    if (!apiLimiter.take(`api-v1-jobs-write:${rateLimitKey(request)}`)) return reply.code(429).send({ error: { type: 'rate_limited', message: 'Too many API requests' } })
    const auth = authenticateApiToken(request, store, JOBS_WRITE_SCOPE)
    if (auth.kind === 'unauthorized') return reply.code(401).send({ error: { type: 'invalid_api_key', message: 'Missing or invalid Fledge API token' } })
    if (auth.kind === 'forbidden') return reply.code(403).send({ error: { type: 'insufficient_scope', message: 'This Fledge API token is not allowed to create jobs' } })

    const header = request.headers['idempotency-key']
    const idempotencyKey = typeof header === 'string' ? header.trim() : ''
    if (typeof header === 'string' && idempotencyKey.length > 200) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'Idempotency-Key must be at most 200 characters' } })
    }
    if (idempotencyKey === '') {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'Idempotency-Key is required' } })
    }

    const rawBody = request.body
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'The request body must be a JSON object' } })
    }
    const payload = rawBody as Record<string, unknown>
    const allowed = new Set(['repoId', 'kind', 'goal', 'prUrl', 'workItemId', 'priority'])
    const unknown = Object.keys(payload).find((key) => !allowed.has(key))
    if (unknown !== undefined) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: `Unknown field: ${unknown}` } })
    }
    const repoId = payload.repoId
    if (typeof repoId !== 'string') {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'repoId must be a string' } })
    }
    const kind = payload.kind
    if (typeof kind !== 'string' || !(JOB_KINDS as readonly string[]).includes(kind)) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: `kind must be one of: ${JOB_KINDS.join(', ')}` } })
    }
    for (const field of ['goal', 'prUrl', 'workItemId'] as const) {
      const value = payload[field]
      if (value !== undefined && typeof value !== 'string') {
        return reply.code(400).send({ error: { type: 'invalid_request', message: `${field} must be a string` } })
      }
    }
    const priority = payload.priority
    if (priority !== undefined && (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 100)) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'priority must be an integer between 0 and 100' } })
    }

    const repo = store.getRepo(repoId)
    if (repo === undefined || repo.user_id !== auth.user.id) {
      return reply.code(404).send({ error: { type: 'project_not_found', message: 'The repository was not found' } })
    }
    const actor = managementActor({ store, userId: auth.user.id, repo, channel: 'api', requestId: request.id })
    const commandArgs: Record<string, unknown> = { kind }
    if (payload.goal !== undefined) commandArgs.goal = payload.goal
    if (payload.prUrl !== undefined) commandArgs.prUrl = payload.prUrl
    if (payload.workItemId !== undefined) commandArgs.workItemId = payload.workItemId
    if (priority !== undefined) commandArgs.priority = priority
    // A replay hashes expectedRevision, and the first create moved the project
    // revision. Reuse the receipt's revision so the same key replays instead of
    // answering a revision conflict; a different body still conflicts in the service.
    const prior = store.commandReceiptByKey(`${actor.principalId}|${actor.tenantId ?? ''}|${repo.id}`, idempotencyKey)
    const outcome = await management.run(actor, {
      operation: 'task.create',
      target: { projectId: repo.id },
      arguments: commandArgs,
      expectedRevision: prior?.expected_revision ?? management.revisionOf('project', repo.id),
      idempotencyKey,
    })
    if (outcome.ok) {
      const jobId = commandJobId(outcome)
      if (jobId !== null) return reply.code(200).send({ jobId })
      return reply.code(500).send({ error: { type: 'internal_error', message: 'The job was queued but the reply has no job id' } })
    }
    if (outcome.code === 'management_revision_conflict' || outcome.code === 'command_in_progress' || outcome.code === 'idempotency_conflict') {
      return reply.code(409).send({ error: { type: outcome.code, message: outcome.message } })
    }
    if (outcome.code === 'project_not_found') {
      return reply.code(404).send({ error: { type: 'project_not_found', message: 'The repository was not found' } })
    }
    return reply.code(409).send({ error: { type: 'task_not_queued', message: outcome.message, code: outcome.code } })
  }
}

// #2153: pause, resume and cancel of one of the caller's own jobs. The three
// routes share one handler and one validation path; the operation, rate-limit
// bucket and refusal fallback are the only differences. Ownership is checked
// first, so a foreign job is indistinguishable from a missing one and the
// management command never sees a target outside the token user's account.
export type JobControlAction = 'pause' | 'resume' | 'cancel'

const JOB_CONTROL: Record<JobControlAction, { operation: 'task.pause' | 'task.resume' | 'task.cancel'; bucket: string }> = {
  pause: { operation: 'task.pause', bucket: 'api-v1-jobs-pause' },
  resume: { operation: 'task.resume', bucket: 'api-v1-jobs-resume' },
  cancel: { operation: 'task.cancel', bucket: 'api-v1-jobs-cancel' },
}

export function createJobsControlHandler(deps: { apiLimiter: RateLimiter; store: Store; management: ManagementService }, action: JobControlAction) {
  const { apiLimiter, store, management } = deps
  const spec = JOB_CONTROL[action]
  return async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    if (!apiLimiter.take(`${spec.bucket}:${rateLimitKey(request)}`)) return reply.code(429).send({ error: { type: 'rate_limited', message: 'Too many API requests' } })
    const auth = authenticateApiToken(request, store, JOBS_WRITE_SCOPE)
    if (auth.kind === 'unauthorized') return reply.code(401).send({ error: { type: 'invalid_api_key', message: 'Missing or invalid Fledge API token' } })
    if (auth.kind === 'forbidden') return reply.code(403).send({ error: { type: 'insufficient_scope', message: 'This Fledge API token is not allowed to control jobs' } })

    const header = request.headers['idempotency-key']
    const idempotencyKey = typeof header === 'string' ? header.trim() : ''
    if (typeof header === 'string' && idempotencyKey.length > 200) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'Idempotency-Key must be at most 200 characters' } })
    }
    if (idempotencyKey === '') {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'Idempotency-Key is required' } })
    }

    const rawBody = request.body
    if (rawBody !== undefined && (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'The request body must be a JSON object' } })
    }
    const payload = (rawBody ?? {}) as Record<string, unknown>
    const allowed = action === 'cancel' ? ['reason'] : []
    const unknown = Object.keys(payload).find((key) => !allowed.includes(key))
    if (unknown !== undefined) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: `Unknown field: ${unknown}` } })
    }
    const commandArgs: Record<string, unknown> = {}
    if (action === 'cancel') {
      const reason = payload.reason
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
        return reply.code(400).send({ error: { type: 'invalid_request', message: 'reason must be a string of at most 500 characters' } })
      }
      if (reason !== undefined) commandArgs.reason = reason
    }

    const jobId = (request.params as { id?: unknown } | undefined)?.id
    const job = typeof jobId === 'string' ? store.getJob(jobId) : undefined
    const repo = job === undefined ? undefined : store.getRepo(job.repo_id)
    if (job === undefined || repo === undefined || job.user_id !== auth.user.id || repo.user_id !== auth.user.id) {
      return reply.code(404).send({ error: { type: 'job_not_found', message: 'The job was not found' } })
    }
    const actor = managementActor({ store, userId: auth.user.id, repo, channel: 'api', requestId: request.id })
    // A replay hashes expectedRevision, and the first pause, resume or cancel
    // moved the job revision. Reuse the receipt's revision so the same key
    // replays instead of answering a revision conflict; a different target or
    // body still conflicts in the service.
    const prior = store.commandReceiptByKey(`${actor.principalId}|${actor.tenantId ?? ''}|${repo.id}`, idempotencyKey)
    const outcome = await management.run(actor, {
      operation: spec.operation,
      target: { projectId: repo.id, jobId: job.id },
      arguments: commandArgs,
      expectedRevision: prior?.expected_revision ?? management.revisionOf('job', job.id),
      idempotencyKey,
    })
    if (outcome.ok) {
      const resultJobId = commandJobId(outcome)
      if (resultJobId === null) return reply.code(500).send({ error: { type: 'internal_error', message: 'The command succeeded but the reply has no job id' } })
      if (action === 'resume') return reply.code(200).send({ jobId: resultJobId })
      const stopped = typeof outcome.result.stopped === 'number' && Number.isInteger(outcome.result.stopped) && outcome.result.stopped >= 0 ? outcome.result.stopped : 0
      return reply.code(200).send({ jobId: resultJobId, stopped })
    }
    if (outcome.code === 'job_not_found' || outcome.code === 'project_not_found') {
      return reply.code(404).send({ error: { type: 'job_not_found', message: 'The job was not found' } })
    }
    // A resume enqueues a new job, so it can refuse with the jobs service's
    // admission code; keep that code verbatim in `error.code`, as create does.
    if (/^[A-Z][A-Z0-9_]*$/.test(outcome.code)) {
      return reply.code(409).send({ error: { type: 'task_not_queued', message: outcome.message, code: outcome.code } })
    }
    return reply.code(409).send({ error: { type: outcome.code, message: outcome.message } })
  }
}
