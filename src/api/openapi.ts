// The published OpenAPI 3.1 contract for the token-authenticated API v1 (#1243).
//
// Job reads (#392), enqueue (#2152) and pause, resume and cancel (#2153) ship
// today, alongside the contract itself. The contract lives here as data, next
// to the routes it describes, and `test/openapi.test.ts` pins it to what
// `src/app.ts` actually registers — a new `/api/v1/*` route with no entry here
// fails that test.
//
// The document is deliberately hand-written rather than generated from the whole
// route table: this is the public, token-authenticated surface only. Session
// routes, callbacks and the console pages are not part of the contract and must
// never appear in it.

import { JOB_KINDS } from '../jobs/runner.js'

export type Operation = { method: 'get' | 'post'; path: string }

// What the contract claims the app registers. The test compares this list with
// the `/api/v1/*` routes found in src/app.ts and with the document's own paths,
// so the three cannot drift apart silently.
export const API_V1_OPERATIONS: readonly Operation[] = [
  { method: 'get', path: '/api/v1/jobs' },
  { method: 'post', path: '/api/v1/jobs' },
  { method: 'post', path: '/api/v1/jobs/{id}/pause' },
  { method: 'post', path: '/api/v1/jobs/{id}/resume' },
  { method: 'post', path: '/api/v1/jobs/{id}/cancel' },
  { method: 'get', path: '/api/v1/openapi.json' },
]

const ERROR_TYPES = [
  'invalid_api_key',
  'insufficient_scope',
  'rate_limited',
  'invalid_cursor',
  'invalid_request',
  'project_not_found',
  'job_not_found',
  'job_not_pausable',
  'job_not_cancellable',
  'job_not_resumable',
  'idempotency_conflict',
  'management_revision_conflict',
  'command_in_progress',
  'authorization_revoked',
  'task_not_queued',
  'internal_error',
]

// The shared authenticator answers the same three shapes on every route, so the
// contract names one error schema instead of restating it inline.
const ERROR_RESPONSE = (description: string): Record<string, unknown> => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
})

// The three job-control routes share their parameter, error and response shape;
// only the request body and the success schema differ.
function controlOperation(input: { operationId: string; summary: string; description: string; schema: 'JobStopped' | 'JobResumed'; reason: boolean }): Record<string, unknown> {
  return {
    tags: ['jobs'],
    operationId: input.operationId,
    summary: input.summary,
    description: input.description,
    security: [{ bearerAuth: [] }],
    parameters: [
      { name: 'id', in: 'path', required: true, description: 'The id of a job owned by the token user.', schema: { type: 'string' } },
      { name: 'Idempotency-Key', in: 'header', required: true, description: 'A caller-chosen key of at most 200 characters, scoped to the caller and target repository.', schema: { type: 'string', minLength: 1, maxLength: 200 } },
    ],
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            ...(input.reason ? { properties: { reason: { type: 'string', maxLength: 500 } } } : { properties: {} }),
          },
        },
      },
    },
    responses: {
      '200': { description: 'The job was controlled, or the original request was replayed.', content: { 'application/json': { schema: { $ref: `#/components/schemas/${input.schema}` } } } },
      '400': ERROR_RESPONSE('The Idempotency-Key header or request body is missing, malformed, or contains an unknown field.'),
      '401': ERROR_RESPONSE('The token is missing, unknown, revoked or expired.'),
      '403': ERROR_RESPONSE('The token is valid but lacks the `jobs:write` scope.'),
      '404': ERROR_RESPONSE('The job is missing or does not belong to the token user.'),
      '409': ERROR_RESPONSE('The management command refused the request: the job state, revision, idempotency key, an in-progress command, or a queue admission refusal as `task_not_queued` with `error.code`.'),
      '429': ERROR_RESPONSE('The per-caller API rate limit is exhausted.'),
      '500': ERROR_RESPONSE('The command succeeded but the reply could not be formed.'),
    },
  }
}

export function openApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Fledge API',
      version: '1.0.0',
      summary: 'The token-authenticated API for a Fledge instance.',
      description:
        'Every route here needs a Fledge API token (`flg_…`) whose scope matches the operation: `jobs:read` reads the caller’s jobs and `jobs:write` enqueues, pauses, resumes and cancels them. ' +
        'The contract itself is public: it names no instance data and is served without a token so a client can be generated before one exists. ' +
        'Session-cookie routes, callbacks and console pages are not part of this API.',
    },
    servers: [{ url: '/', description: 'This instance' }],
    tags: [{ name: 'jobs', description: 'The caller’s own jobs.' }, { name: 'contract', description: 'This document.' }],
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/v1/jobs': {
        get: {
          tags: ['jobs'],
          operationId: 'listJobs',
          summary: 'List the caller’s jobs, newest first.',
          description:
            'Answers with the caller’s own jobs only. `next_cursor` is the id to pass back as `cursor` for the next page, or null on the last page.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'cursor',
              in: 'query',
              required: false,
              description: 'A job id from a previous `next_cursor`. An id that is not one of the caller’s jobs is rejected with `invalid_cursor`.',
              schema: { type: 'string' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Page size. Values outside 1–100 are clamped, and a non-integer falls back to the default.',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
          ],
          responses: {
            '200': {
              description: 'One page of the caller’s jobs.',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/JobPage' } } },
            },
            '400': ERROR_RESPONSE('The `cursor` id does not belong to the caller.'),
            '401': ERROR_RESPONSE('The token is missing, unknown, revoked or expired.'),
            '403': ERROR_RESPONSE('The token is valid but lacks the `jobs:read` scope.'),
            '429': ERROR_RESPONSE('The per-caller API rate limit is exhausted.'),
          },
        },
        post: {
          tags: ['jobs'],
          operationId: 'createJob',
          summary: 'Enqueue a job for one of the caller’s repositories.',
          description:
            'Queues one manual job through the management command contract. The same `Idempotency-Key` with the same request replays the original `jobId` and creates no second job; the same key with a different request answers `idempotency_conflict`. A repository that is missing or belongs to another account answers `project_not_found`. Queue admission refusals answer `task_not_queued` with the original refusal code in `error.code`.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              description: 'A caller-chosen key of at most 200 characters, scoped to the caller and target repository.',
              schema: { type: 'string', minLength: 1, maxLength: 200 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['repoId', 'kind'],
                  properties: {
                    repoId: { type: 'string', description: 'The id of a repository owned by the token user.' },
                    kind: { type: 'string', enum: [...JOB_KINDS] },
                    goal: { type: 'string' },
                    prUrl: { type: 'string' },
                    workItemId: { type: 'string' },
                    priority: { type: 'integer', minimum: 0, maximum: 100 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'The job was queued, or the original request was replayed.',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/JobCreated' } } },
            },
            '400': ERROR_RESPONSE('The Idempotency-Key header or request body is missing, malformed, or contains an unknown field.'),
            '401': ERROR_RESPONSE('The token is missing, unknown, revoked or expired.'),
            '403': ERROR_RESPONSE('The token is valid but lacks the `jobs:write` scope.'),
            '404': ERROR_RESPONSE('The repository is missing or belongs to another account.'),
            '409': ERROR_RESPONSE('The idempotency key conflicts with another request, the command revision moved, a command is in progress, or queue admission refused the job (`task_not_queued`, with `error.code`).'),
            '429': ERROR_RESPONSE('The per-caller API rate limit is exhausted.'),
            '500': ERROR_RESPONSE('The job was queued but the reply could not be formed.'),
          },
        },
      },
      '/api/v1/jobs/{id}/pause': {
        post: controlOperation({
          operationId: 'pauseJob',
          summary: 'Pause one of the caller’s jobs.',
          description:
            'Pauses a queued or running job owned by the token user through the management `task.pause` command and answers `{ jobId, stopped }`. The same `Idempotency-Key` with the same request replays the original reply and stops nothing twice; the same key for a different request answers `idempotency_conflict`.',
          schema: 'JobStopped',
          reason: false,
        }),
      },
      '/api/v1/jobs/{id}/resume': {
        post: controlOperation({
          operationId: 'resumeJob',
          summary: 'Resume one of the caller’s paused jobs.',
          description:
            'Resumes a paused job owned by the token user through the management `task.resume` command and answers the id of the job the resume queued; the paused source job becomes `cancelled`. The same `Idempotency-Key` with the same request replays the original reply and queues no second job; the same key for a different request answers `idempotency_conflict`.',
          schema: 'JobResumed',
          reason: false,
        }),
      },
      '/api/v1/jobs/{id}/cancel': {
        post: controlOperation({
          operationId: 'cancelJob',
          summary: 'Cancel one of the caller’s jobs.',
          description:
            'Cancels a queued or running job owned by the token user through the management `task.cancel` command, passing an optional `reason` as the management `reason` argument, and answers `{ jobId, stopped }`. The same `Idempotency-Key` with the same request replays the original reply and stops nothing twice; the same key for a different request answers `idempotency_conflict`.',
          schema: 'JobStopped',
          reason: true,
        }),
      },
      '/api/v1/openapi.json': {
        get: {
          tags: ['contract'],
          operationId: 'getOpenApiContract',
          summary: 'This OpenAPI 3.1 document.',
          description: 'Served without a token: the contract describes the instance, not its data.',
          security: [],
          responses: {
            '200': {
              description: 'The OpenAPI 3.1 document for this API.',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'A Fledge API token (`flg_…`) with the scope named by the operation (`jobs:read` or `jobs:write`).',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['type', 'message'],
              properties: {
                type: { type: 'string', enum: ERROR_TYPES },
                message: { type: 'string' },
                code: { type: 'string', description: 'The original admission refusal code when `type` is `task_not_queued`.' },
              },
            },
          },
        },
        JobSummary: {
          type: 'object',
          required: ['id', 'kind', 'status', 'repo', 'createdAt', 'finishedAt', 'prUrl', 'issueUrl', 'reviewScore', 'costUsd'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string' },
            status: { type: 'string' },
            repo: { type: 'string' },
            createdAt: { type: 'string', format: 'date-time' },
            finishedAt: { type: ['string', 'null'], format: 'date-time' },
            prUrl: { type: ['string', 'null'] },
            issueUrl: { type: ['string', 'null'] },
            reviewScore: { type: ['number', 'null'] },
            costUsd: { type: 'number' },
          },
        },
        JobPage: {
          type: 'object',
          required: ['data', 'next_cursor'],
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/JobSummary' } },
            next_cursor: { type: ['string', 'null'], description: 'The id to pass as `cursor` for the next page, or null on the last page.' },
          },
        },
        JobCreated: {
          type: 'object',
          required: ['jobId'],
          properties: {
            jobId: { type: 'string' },
          },
        },
        JobResumed: {
          type: 'object',
          required: ['jobId'],
          properties: {
            jobId: { type: 'string', description: 'The id of the job the resume queued.' },
          },
        },
        JobStopped: {
          type: 'object',
          required: ['jobId', 'stopped'],
          properties: {
            jobId: { type: 'string' },
            stopped: { type: 'integer', minimum: 0, description: 'How many bridge stops were sent.' },
          },
        },
      },
    },
  }
}
