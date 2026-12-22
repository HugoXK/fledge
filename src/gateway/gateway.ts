import http from 'node:http'
import https from 'node:https'
import { StringDecoder } from 'node:string_decoder'
import type { LookupFunction } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Config } from '../config.js'
import type { RepoProviderModelRow, RepoRow, Store, UsageDetail, UserProviderModelRow, UserRow } from '../db.js'
import { log } from '../lib/log.js'
import { decryptSecret } from '../lib/secrets.js'
import { recordQuotaNotice } from './notifier.js'
import { headerCost, quotaView } from './quota.js'
import { fallbackPriceTable, parsePriceTable, requestCost, type KnownRequestCost, type PriceTable } from '../metrics/cost.js'
import { modelOrder, retiredModelFailure, retryableModelFailure } from './modelFallback.js'
import { nowIso } from '../lib/time.js'
import { parseProviderAllowlist, providerPolicyRefusal, resolveSafeModelUrl, type PinnedModelDestination, type ProviderPolicy } from './modelUrl.js'
import { parseModelRun } from '../lib/modelRun.js'
import type { ModelAttempt, ModelFallback } from '../lib/modelRun.js'
import { rateLimitKey, RateLimiter } from '../lib/rateLimit.js'
import { incCounter } from '../lib/metrics.js'
import { GATEWAY_SCOPE } from '../lib/tokens.js'
import { authenticateApiToken, type ApiTokenAuth } from '../lib/apiToken.js'
import type { SpanHandle } from '../lib/otel.js'
import { endModelSpan, startModelSpan, type ModelCharge, type ModelSpanEnd } from './modelSpan.js'

interface GatewayDeps {
  config: Config
  store: Store
  onQuotaExhausted?: (user: UserRow) => Promise<void> | void
  onQuotaBlocked?: (user: UserRow) => Promise<void> | void
}

interface ChatBody {
  model?: unknown
  stream?: unknown
  stream_options?: unknown
  messages?: unknown
  [key: string]: unknown
}

const MAX_BODY = 20 * 1024 * 1024
// #1875: the response side gets the same ceiling as the request side, for the
// non-stream path only; a stream is forwarded chunk by chunk (#1876).
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024

// #1727: `GET /v1/models` must be the set a `POST` with the same token gets past
// the policy gate, so both build the policy from the same repository row and read
// the same three predicates. One construction because two is how the discovery
// surface and the enforcement surface drifted apart in the first place.
function providerPolicyFor(repo: RepoRow | undefined): ProviderPolicy {
  return {
    allowlist: new Set(parseProviderAllowlist(repo?.provider_allowlist)),
    requiredRegion: repo?.required_region ?? '',
  }
}

function hasProviderPolicy(policy: ProviderPolicy): boolean {
  return policy.allowlist.size > 0 || policy.requiredRegion !== ''
}

function quotaError(reply: FastifyReply, user: UserRow, config: Config): void {
  const quota = quotaView(user, config)
  reply.code(402).send({
    error: {
      type: 'quota_exhausted',
      code: 'FLEDGE_QUOTA_EXHAUSTED',
      message: '平台额度已用完，请到 Settings → Model 配置你自己的模型 API 后继续。',
      quota: {
        initialCny: Number(quota.initialCny.toFixed(4)),
        usedCny: Number(quota.usedCny.toFixed(4)),
        remainingCny: 0,
      },
      settingsUrl: `${config.baseUrl}/settings`,
    },
  })
}

// The legacy own model is callable only when the stored base URL and key are
// both present; the model column alone is not a configured provider. `targetFor`
// and `GET /v1/models` read this one predicate so discovery cannot advertise a
// model POST would refuse (#1895).
function hasLegacyOwnModel(user: UserRow): user is UserRow & { own_llm_base_url: string; own_llm_key_enc: string } {
  return user.own_llm_base_url !== null && user.own_llm_base_url !== '' && user.own_llm_key_enc !== null
}

type GatewayProviderModel = RepoProviderModelRow | UserProviderModelRow

function targetFor(user: UserRow, config: Config, body: ChatBody, selectedModel?: GatewayProviderModel): { baseUrl: string; key: string; model: string; platformFunded: boolean } | { error: string } {
  if (selectedModel !== undefined) {
    return {
      baseUrl: selectedModel.base_url.replace(/\/$/, ''),
      key: decryptSecret(selectedModel.key_enc, config.tokenEncryptionKey),
      model: selectedModel.model,
      platformFunded: false,
    }
  }
  if (hasLegacyOwnModel(user)) {
    return {
      baseUrl: user.own_llm_base_url.replace(/\/$/, ''),
      key: decryptSecret(user.own_llm_key_enc, config.tokenEncryptionKey),
      model: user.own_llm_model ?? (typeof body.model === 'string' ? body.model : config.llm.model),
      platformFunded: false,
    }
  }
  if (config.llm.key === '') return { error: 'Platform model is not configured. Set your own model API in Settings → Model.' }
  return { baseUrl: config.llm.baseUrl, key: config.llm.key, model: config.llm.model, platformFunded: true }
}

// #1319: the guard already resolved and checked every address; hand `host:port`
// only those addresses, never a second DNS answer. The hostname stays on the URL
// so Host, SNI and certificate matching keep working.
function pinnedLookup(addresses: ReadonlyArray<{ address: string; family: number }>): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })))
      return
    }
    const first = addresses[0]
    if (first === undefined) {
      callback(Object.assign(new Error('no validated address'), { code: 'ENOTFOUND' }), '', 0)
      return
    }
    callback(null, first.address, first.family)
  }
}

function upstreamRequest(url: URL, headers: Record<string, string>, body: string, timeoutMs: number, lookup?: LookupFunction): Promise<{ res: http.IncomingMessage; status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http
    const request = mod.request(url, { method: 'POST', headers, ...(lookup === undefined ? {} : { lookup }) }, (res) => {
      resolve({ res, status: res.statusCode ?? 502, headers: res.headers })
    })
    request.on('error', reject)
    request.setTimeout(timeoutMs, () => request.destroy(new Error('upstream timeout')))
    request.write(body)
    request.end()
  })
}

// A refusal's body can be large; it is read only to decide retryability and to
// answer the client, never kept.
async function readAnswer(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > 1_048_576) {
        res.destroy()
        break
      }
      chunks.push(buf)
    }
  } catch (error) {
    // The provider may die after the status line. Keep the prefix for the
    // retry/refusal decision instead of leaking a socket error to Fastify.
    log.warn('gateway refusal body truncated', { error: String(error) })
  }
  return Buffer.concat(chunks).toString('utf8')
}

// #2025: the provider is untrusted for response headers too; only content-type
// is copied to the client, so cookies, auth challenges and debug headers stay in.
function forwardHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const value = headers['content-type']
  return value === undefined ? {} : { 'content-type': Array.isArray(value) ? value.join(', ') : value }
}

function sseUsage(line: string): unknown {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const data = trimmed.slice(5).trim()
  if (data === '' || data === '[DONE]') return null
  try {
    const parsed = JSON.parse(data) as { usage?: unknown }
    return parsed.usage ?? null
  } catch {
    return null
  }
}

export function registerGateway(app: FastifyInstance, deps: GatewayDeps): void {
  const { config, store } = deps
  const limiter = new RateLimiter(240, 60_000)
  // #636: resolved once per app. A configured table wins; the single
  // per-token USD price is still the price of the platform model when the
  // table names no entry for it.
  const priceTable = priceTableFor(config)
  // #1733: a table that is set but parses to nothing is a misconfiguration, said
  // once at construction rather than on every request it makes unknown.
  if (priceTable.configuredButEmpty) log.error('PLATFORM_LLM_PRICE_TABLE is set but parses to no usable price entry; calls are recorded as unknown', { variable: 'PLATFORM_LLM_PRICE_TABLE' })

  // #392: the three answers live in `src/lib/apiToken.ts` now, shared with the
  // public read API so the two surfaces cannot decide what a token is
  // differently. The gateway's own refusal bodies below are unchanged.
  const authenticate = (request: FastifyRequest): ApiTokenAuth => authenticateApiToken(request, store, GATEWAY_SCOPE)

  const refuse = (reply: FastifyReply, auth: { kind: 'unauthorized' } | { kind: 'forbidden' }): FastifyReply => auth.kind === 'forbidden'
    ? reply.code(403).send({ error: { type: 'insufficient_scope', message: 'This Fledge API token is not allowed to use the model gateway' } })
    : reply.code(401).send({ error: { type: 'invalid_api_key', message: 'Missing or invalid Fledge API token' } })

  // #464: off is today. On adds a measurement and the bucket's refill time; it
  // never changes the key, the window or the number of requests admitted,
  // because a per-tenant bucket would be the cap this slice does not ship.
  const tenantMetering = config.gatewayTenantMetering === 'on'
  const refusedRate = (reply: FastifyReply, bucket: string): FastifyReply => {
    const error: { type: string; message: string; retryAt?: number } = { type: 'rate_limited', message: 'Too many gateway requests' }
    if (tenantMetering) {
      const resetAt = limiter.resetAt(bucket)
      if (resetAt !== null) error.retryAt = resetAt
    }
    return reply.code(429).send({ error })
  }
  const meter = (auth: ApiTokenAuth & { kind: 'ok' }): void => {
    if (!tenantMetering) return
    incCounter('fledge_gateway_requests_total', { tenant: `user:${auth.user.id}` }, 1, 'Gateway requests by metered tenant')
    if (auth.token.repo_id !== null) incCounter('fledge_gateway_requests_total', { tenant: `repo:${auth.token.repo_id}` }, 1, 'Gateway requests by metered tenant')
  }

  app.get('/v1/models', async (request, reply) => {
    const bucket = `gateway-ip:${rateLimitKey(request)}`
    if (!limiter.take(bucket)) return refusedRate(reply, bucket)
    const auth = authenticate(request)
    if (auth.kind !== 'ok') return refuse(reply, auth)
    meter(auth)
    const listEntry = (entry: { id: string; label: string }) => ({
      id: entry.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'fledge',
      name: entry.label,
    })
    const repoId = auth.token.repo_id
    if (repoId !== null) {
      const providerPolicy = providerPolicyFor(store.getRepo(repoId))
      const repoModels = store.listRepoModelSelection(repoId)
      // #1727 + #1944: the list is the set POST accepts. A disabled provider is
      // refused without any policy, so filter with the same predicate in both
      // cases; a policy also applies its allowlist and region. A selection
      // returns even when all entries are refused, and a policy-set repository
      // with no selection keeps returning nothing: falling through would
      // advertise the platform model while POST refuses it.
      const admitted = repoModels.filter((entry) => providerPolicyRefusal({ id: entry.provider_id, region: entry.provider_region, allowed: entry.provider_allowed }, providerPolicy) === null)
      if (hasProviderPolicy(providerPolicy) || repoModels.length > 0) return { object: 'list', data: admitted.map(listEntry) }
    }
    // #1896: a disabled provider is refused by POST, so its models are not
    // advertised to a token without a repository.
    const userModels = auth.token.repo_id === null ? store.listUserProviderModels(auth.user.id).filter((entry) => entry.provider_allowed === 1) : []
    if (userModels.length > 0) return { object: 'list', data: userModels.map(listEntry) }
    // #1895: the fallback names only what this token's POST can actually call.
    // A legacy own model does not depend on the platform key; the platform model
    // is callable only when PLATFORM_LLM_KEY is configured, so an unset key
    // answers an empty list instead of advertising a 503.
    if (hasLegacyOwnModel(auth.user)) {
      const model = auth.user.own_llm_model ?? config.llm.model
      return {
        object: 'list',
        data: [{ id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'fledge' }],
      }
    }
    if (config.llm.key === '') return { object: 'list', data: [] }
    const model = config.llm.model
    return {
      object: 'list',
      data: [{ id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'fledge' }],
    }
  })

  app.post('/v1/chat/completions', { bodyLimit: MAX_BODY }, async (request, reply) => {
    const bucket = `gateway-chat:${rateLimitKey(request)}`
    if (!limiter.take(bucket)) return refusedRate(reply, bucket)
    const auth = authenticate(request)
    if (auth.kind !== 'ok') return refuse(reply, auth)
    meter(auth)
    // Captured once: a closure below must not lose the narrowing of the union.
    const authed = auth
    // #481: a job token is a `kind`, never a name. `src/app.ts` lets any approved
    // user mint a personal token with an arbitrary name, so the `job:` prefix
    // alone would let that token address another user's job by id — both writes
    // below are `WHERE id = ?` (`updateJob`, `addJobCost`). The kind is written by
    // the platform and the row's owner is checked here, before the upstream call,
    // so a forged name cannot spend quota either. A real job token whose row was
    // deleted records nothing and still answers: the row is the record, and
    // `recordModel` already tolerates its absence.
    const jobClaim = auth.token.name.startsWith('job:') ? auth.token.name.slice(4) : null
    let jobId: string | null = null
    if (jobClaim !== null) {
      const claimedJob = store.getJob(jobClaim)
      if (auth.token.kind === 'job' && claimedJob !== undefined && claimedJob.user_id === auth.user.id) jobId = jobClaim
      // A job token whose job has been deleted keeps its old behaviour (no
      // record); anything else that claims a job it does not own is refused.
      else if (!(auth.token.kind === 'job' && claimedJob === undefined)) {
        return reply.code(403).send({ error: { type: 'invalid_job_token', message: 'This Fledge API token does not name a job of its own' } })
      }
    }
    if (request.body === null || typeof request.body !== 'object' || Array.isArray(request.body)) {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'The request body must be a JSON object.' } })
    }
    const body = request.body as ChatBody
    // #2085: a non-boolean `stream` used to fall into the non-streaming branch
    // while the original value was forwarded upstream. Refuse it before model
    // resolution, pricing or any upstream call.
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      return reply.code(400).send({ error: { type: 'invalid_request', message: 'The stream field must be a boolean.' } })
    }
    const requestedModel = typeof body.model === 'string' ? body.model : undefined
    const repoModel = auth.token.repo_id === null || requestedModel === undefined ? undefined : store.providerModelForRun(auth.token.repo_id, requestedModel)
    // #1896: a token without a repository resolves body.model against the user's
    // own provider models, the same set GET /v1/models lists for it. A hit is a
    // provider call and never platform-funded; a miss keeps the legacy/platform
    // fallback below.
    const userModel = auth.token.repo_id !== null || requestedModel === undefined ? undefined : store.userProviderModelForRun(auth.user.id, requestedModel)
    const stream = body.stream === true
    const started = Date.now()
    const quota = quotaView(auth.user, config)

    // #358: a repository's order decides the attempts, and only a retryable
    // refusal moves to the next model. `is_default` is the head and the rest keep
    // the query's order, so the picker in `src/flybot/instances.ts` and this loop
    // cannot disagree about the primary. The platform model and a user's own single
    // model have nothing behind them: they stay one attempt.
    const selection = auth.token.repo_id === null ? [] : store.listRepoModelSelection(auth.token.repo_id)
    const candidates: Array<GatewayProviderModel | undefined> =
      repoModel !== undefined ? modelOrder(selection, repoModel.id) : userModel !== undefined ? [userModel] : [undefined]
    const repoPolicy = auth.token.repo_id === null ? undefined : store.getRepo(auth.token.repo_id)
    const providerPolicy = providerPolicyFor(repoPolicy)
    // #396: a repository that sets a policy must name one of its models on every
    // call. Without this, a request that omits `model` (or names one that does
    // not resolve) keeps `repoModel === undefined`, and `targetFor` answers with
    // the user's own model or the platform model — neither carries a provider id
    // or a region, so the allowlist and the region constraint are never read.
    if (auth.token.repo_id !== null && repoModel === undefined && hasProviderPolicy(providerPolicy)) {
      return reply.code(403).send({
        error: {
          type: 'provider_policy_refused',
          code: 'FLEDGE_PROVIDER_POLICY_NO_MODEL',
          message: 'This repository sets a provider policy, so a gateway call must name one of its allowed models.',
        },
      })
    }
    const attempts: ModelAttempt[] = []
    const quotaHeaders = (): Record<string, string> => ({
      'x-fledge-quota-remaining-cny': quota.unlimited ? 'unlimited' : quota.remainingCny.toFixed(4),
      'x-fledge-top-up-url': `${config.baseUrl}/settings`,
    })

    // The job names the model that actually ran and the models it fell through.
    // The row is the record; a call whose job was deleted under it must not fail.
    // #407: `attempts` is this call's list, so the fallback is kept beside it —
    // the first one the job ever made survives every later call, whether that call
    // answered on the primary or fell back again to a different pair.
    const recordModel = (winner: { id: string; label: string; providerId?: string | null; providerLabel?: string | null; providerRegion?: string | null; model?: string | null } | null, fallback: ModelFallback | null): void => {
      if (jobId === null) return
      try {
        const job = store.getJob(jobId)
        const stored = parseModelRun(job?.model_json ?? null)?.fallback ?? null
        // #396: a later call with no candidate names no provider at all, so no
        // provider column may be cleared by it. Only a winner that actually
        // resolved a repository provider writes those four columns; every other
        // call keeps the values the job already recorded, so the job page, the
        // audit detail and the review packet never end up naming no provider for
        // a job that ran on one.
        const named = winner !== null && winner.providerId !== undefined && winner.providerId !== null ? winner : null
        store.updateJob(jobId, {
          model_json: JSON.stringify({ model: winner, attempts, fallback: stored ?? fallback }),
          provider_id: named?.providerId ?? job?.provider_id ?? null,
          provider_label: named?.providerLabel ?? job?.provider_label ?? null,
          provider_region: named?.providerRegion ?? job?.provider_region ?? null,
          provider_model: named?.model ?? job?.provider_model ?? null,
        })
      } catch (error) {
        log.warn('gateway model record failed', { trace: jobId, error: String(error) })
      }
    }

    let target: { baseUrl: string; key: string; model: string; platformFunded: boolean } | null = null
    let targetName: { modelId: string; label: string; providerId: string | null; providerLabel: string | null; providerRegion: string | null; model: string } | null = null
    let upstream: Awaited<ReturnType<typeof upstreamRequest>> | null = null
    let lastFailure: { status: number; text: string; headers: Record<string, string> } | null = null
    // #1406: one CLIENT span per model call, opened at the first attempt and
    // closed exactly once where the ledger row is written (or where the call
    // fails), so its numbers are the row's numbers rather than a second guess.
    let modelSpan: SpanHandle | null = null
    let modelSpanEnded = false
    const finishModelSpan = (status: 'OK' | 'ERROR', end: ModelSpanEnd | null, error?: string): void => {
      if (modelSpan === null || modelSpanEnded) return
      modelSpanEnded = true
      endModelSpan(modelSpan, status, end, error)
    }

    for (const candidate of candidates) {
      if (candidate !== undefined) {
        const refusal = providerPolicyRefusal({ id: candidate.provider_id, region: candidate.provider_region, allowed: candidate.provider_allowed }, providerPolicy)
        if (refusal !== null) {
          return reply.code(403).send({ error: { type: 'provider_policy_refused', code: refusal.code, message: refusal.message } })
        }
      }
      const attemptTarget = targetFor(auth.user, config, body, candidate)
      if ('error' in attemptTarget) return reply.code(503).send({ error: { type: 'platform_model_unavailable', message: attemptTarget.error } })
      if (attemptTarget.platformFunded && quota.exhausted) {
        await deps.onQuotaBlocked?.(auth.user)
        return quotaError(reply, auth.user, config)
      }
      // #1319: a stored base URL is re-checked on every call, not only when the
      // provider was saved. The guard resolves once and the connection is pinned
      // to the addresses it approved, so a DNS rebind between save and use cannot
      // reach a new destination. A refusal is terminal: no retry, no fallback.
      let pinned: PinnedModelDestination | null = null
      if (!attemptTarget.platformFunded) {
        const allowPrivate = candidate !== undefined ? candidate.allow_private === 1 : auth.user.allow_private_models === 1
        try {
          pinned = await resolveSafeModelUrl(attemptTarget.baseUrl, allowPrivate)
        } catch {
          log.warn('gateway destination refused', { code: 'FLEDGE_MODEL_DESTINATION_REFUSED' })
          return reply.code(502).send({
            error: {
              type: 'provider_destination_refused',
              code: 'FLEDGE_MODEL_DESTINATION_REFUSED',
              message: 'The model provider destination was refused: the resolved address is not allowed.',
            },
          })
        }
      }
      const payload: ChatBody = { ...body, model: attemptTarget.model }
      if (stream) {
        const existing = body.stream_options
        payload.stream_options = {
          ...(existing !== null && typeof existing === 'object' && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {}),
          include_usage: true,
        }
      }
      // #1874: append the path to the parsed URL so a base URL's query string
      // (for example ?api-version=...) stays in `search` instead of swallowing
      // `/chat/completions`. At most one trailing slash is normalized away.
      const attemptUrl = new URL(pinned?.url ?? attemptTarget.baseUrl)
      attemptUrl.pathname = `${attemptUrl.pathname.replace(/\/$/, '')}/chat/completions`
      const attemptHeaders: Record<string, string> = {
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
        'accept-encoding': 'identity',
        authorization: `Bearer ${attemptTarget.key}`,
        'user-agent': 'fledge/0.1',
      }
      const attemptName = { modelId: candidate?.id ?? attemptTarget.model, label: candidate?.label ?? attemptTarget.model }
      if (modelSpan === null) {
        // ADR 0034: the span is named for the model the call asked for, not the
        // fallback that answered; `gen_ai.response.model` names the latter. The
        // prompt is hashed here, before the request leaves, and only when the
        // caller sent messages — an unhashable body is omitted, never recorded.
        modelSpan = startModelSpan({ jobId, requestModel: attemptTarget.model, messages: Array.isArray(body.messages) ? body.messages : undefined })
      }
      let answer: Awaited<ReturnType<typeof upstreamRequest>>
      try {
        answer = await upstreamRequest(attemptUrl, attemptHeaders, JSON.stringify(payload), stream ? 30 * 60_000 : 3 * 60_000, pinned === null ? undefined : pinnedLookup(pinned.addresses))
      } catch (error) {
        // Unreachable is the one retryable failure with no answer to forward.
        log.error('gateway upstream failed', { error: String(error), platformFunded: attemptTarget.platformFunded })
        attempts.push({ ...attemptName, status: 502, retryable: true })
        continue
      }
      if (answer.status >= 200 && answer.status < 300) {
        target = attemptTarget
        targetName = {
          ...attemptName,
          providerId: candidate?.provider_id ?? null,
          providerLabel: candidate?.provider_label ?? null,
          providerRegion: candidate?.provider_region ?? null,
          model: attemptTarget.model,
        }
        upstream = answer
        break
      }
      const text = await readAnswer(answer.res)
      const retryable = retryableModelFailure(answer.status, text)
      // #852: a retired model is the one 404 that is not about the URL. The row is
      // written once with the first date, so the console can say when it happened;
      // a 429, a 5xx or any other 404 never writes it.
      const retired = retiredModelFailure(answer.status, text)
      if (retired && candidate !== undefined) store.markProviderModelRetired(candidate.id, nowIso())
      attempts.push({ ...attemptName, status: answer.status, retryable, ...(retired ? { retired: true } : {}) })
      lastFailure = { status: answer.status, text, headers: { ...forwardHeaders(answer.headers), ...quotaHeaders() } }
      // Auth, an exhausted quota, a payment problem and a policy refusal are the
      // repository's own answer: a second model must not mask them.
      if (!retryable) break
    }

    if (upstream === null || target === null || targetName === null) {
      // No winner means no fallback pair to record; a fallback from an earlier
      // call is left as it is rather than cleared by a failed call.
      recordModel(null, null)
      finishModelSpan('ERROR', null, lastFailure === null ? 'upstream unreachable' : `upstream ${lastFailure.status}`)
      if (lastFailure !== null) return reply.code(lastFailure.status).headers(lastFailure.headers).send(lastFailure.text)
      return reply.code(502).send({ error: { type: 'provider_error', message: 'The model provider could not be reached.' } })
    }

    const firstAttempt = attempts[0]
    const fellBack: ModelFallback | null = firstAttempt === undefined
      ? null
      : {
          from: { modelId: firstAttempt.modelId, label: firstAttempt.label },
          to: { modelId: targetName.modelId, label: targetName.label },
          status: firstAttempt.status,
        }
    recordModel({
      id: target.model,
      label: targetName.label,
      providerId: targetName.providerId,
      providerLabel: targetName.providerLabel,
      providerRegion: targetName.providerRegion,
      model: targetName.model,
    }, fellBack)
    const funded = target.platformFunded
    const targetModel = target.model
    const responseModel = target.model
    const provider = targetName.providerLabel || targetName.providerId || 'fledge'
    const costFromHeader = headerCost(upstream.headers)
    const writeHeaders = forwardHeaders(upstream.headers)
    Object.assign(writeHeaders, quotaHeaders())

    if (stream && upstream.status >= 200 && upstream.status < 300) {
      reply.hijack()
      reply.raw.writeHead(upstream.status, writeHeaders)
      const decoder = new StringDecoder('utf8')
      let pending = ''
      let usage: unknown = null
      // #701: a stream ends once, either cleanly or in an error. Both paths are
      // one attempt the user consumed, so both write exactly one ledger row.
      let finished = false
      const finishOnce = (usageValue: unknown, failed = false): void => {
        if (finished) return
        finished = true
        const charge = finishCost(usageValue)
        // A stream is not materialised, so the ADR's rule applies: the response
        // digest is omitted rather than buffering the body to produce one.
        finishModelSpan(failed ? 'ERROR' : 'OK', { provider, responseModel, charge, response: null })
      }
      // #1876: the hijacked reply gets no framework backpressure. When the
      // client's socket buffer fills, `reply.raw.write` returns false and the
      // upstream read pauses until the reply drains; a client that leaves while
      // the upstream is paused releases the read side instead of parking the
      // provider connection for the rest of the answer.
      let waitingForDrain = false
      const resumeUpstream = (): void => {
        waitingForDrain = false
        if (!upstream.res.destroyed) upstream.res.resume()
      }
      const onReplyClose = (): void => {
        reply.raw.off('drain', resumeUpstream)
        if (!upstream.res.destroyed) upstream.res.destroy()
        finishOnce(usage, true)
      }
      reply.raw.on('close', onReplyClose)
      upstream.res.on('data', (chunk: Buffer) => {
        if (!reply.raw.write(chunk)) {
          if (!waitingForDrain && !upstream.res.destroyed) {
            waitingForDrain = true
            upstream.res.pause()
            reply.raw.once('drain', resumeUpstream)
          }
        }
        pending += decoder.write(chunk)
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          const found = sseUsage(line)
          if (found !== null) usage = found
        }
      })
      upstream.res.on('end', () => {
        reply.raw.off('drain', resumeUpstream)
        reply.raw.off('close', onReplyClose)
        pending += decoder.end()
        const found = sseUsage(pending)
        if (found !== null) usage = found
        reply.raw.end()
        finishOnce(usage)
      })
      upstream.res.on('error', (error) => {
        reply.raw.off('drain', resumeUpstream)
        reply.raw.off('close', onReplyClose)
        log.warn('gateway stream error', { error: String(error) })
        try {
          reply.raw.end()
        } catch {}
        // The provider died mid-flight: record the attempt rather than losing it
        // from the ledger. No usable usage block survived the cut, so the row is
        // `unknown` unless the provider billed it with a cost header.
        finishOnce(usage, true)
      })
      return
    }

    // #1875: the response body read is capped symmetrically with MAX_BODY. A
    // declared content-length over the ceiling is refused before reading the
    // body; a chunked answer is cut once the running count passes the ceiling.
    const declaredBytes = Number(upstream.headers['content-length'])
    let tooLarge = Number.isFinite(declaredBytes) && declaredBytes > MAX_RESPONSE_BYTES
    const chunks: Buffer[] = []
    let truncated = false
    let received = 0
    if (tooLarge) {
      upstream.res.destroy()
    } else {
      try {
        for await (const chunk of upstream.res) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          received += buf.length
          if (received > MAX_RESPONSE_BYTES) {
            tooLarge = true
            chunks.length = 0
            upstream.res.destroy()
            break
          }
          chunks.push(buf)
        }
      } catch (error) {
        if (tooLarge) chunks.length = 0
        else {
          // #1721: a 200 whose connection is cut mid-body used to throw out of the
          // handler, so the attempt lost its ledger row and its span and the client
          // got the generic 500 carrying the socket's code. The stream branch already
          // treats a cut as one attempt (#701); this is the same rule for a body read.
          truncated = true
          log.warn('gateway body truncated', { error: String(error) })
        }
      }
    }
    if (tooLarge) {
      const charge = finishCost(null, 'provider_response_too_large')
      finishModelSpan('ERROR', { provider, responseModel, charge, response: null }, 'provider response too large')
      return reply.code(502).send({ error: { type: 'provider_response_too_large', message: 'The model provider response exceeded the gateway limit.' } })
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (truncated) {
      const charge = finishCost(null, 'body_truncated')
      finishModelSpan('ERROR', { provider, responseModel, charge, response: null }, 'body truncated')
      return reply.code(502).send({ error: { type: 'provider_error', message: 'The model provider stopped responding mid-answer.' } })
    }
    if (upstream.status >= 200 && upstream.status < 300) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
      const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      if (!isObject) {
        // #2087: a non-stream 2xx that is not a JSON object is an upstream
        // failure, not a successful answer to forward.
        const charge = finishCost(null, 'provider_bad_response')
        finishModelSpan('ERROR', { provider, responseModel, charge, response: null }, 'provider bad response')
        return reply.code(502).send({ error: { type: 'provider_bad_response', message: 'The model provider returned a response that is not a JSON object.' } })
      }
      const usage = (parsed as { usage?: unknown }).usage ?? null
      const charge = finishCost(usage)
      // The body is materialised here, so the exact bytes can be hashed; the text
      // itself never reaches an attribute.
      finishModelSpan('OK', { provider, responseModel, charge, response: text })
    } else {
      // A refused call writes no ledger row, so there is no cost to report — but
      // the attempt still happened, and a span left open would never be exported.
      finishModelSpan('ERROR', null, `upstream ${String(upstream.status)}`)
    }
    reply
      .code(upstream.status)
      .headers(writeHeaders)
      .send(text)

    function finishCost(usageValue: unknown, unknownReason?: string): ModelCharge {
      // No ledger row means no cost: unknown, and the token counts stay off the
      // span because there is no row to agree with (ADR 0034).
      const noRow: ModelCharge = { usd: 0, currency: null, known: false, usage: usageValue }
      if (!funded) return noRow
      const repoId = authed.token.repo_id ?? null
      const meta = JSON.stringify({ model: targetModel, usage: usageValue, ms: Date.now() - started })
      if (costFromHeader !== null) {
        // The provider's own figure is the charge; it carries no price table.
        recordKnown(costFromHeader, meta, { currency: 'USD', model: targetModel, priceSnapshot: null })
        return { usd: costFromHeader, currency: 'USD', known: true, usage: usageValue }
      }
      const priced = requestCostFor(usageValue, targetModel, priceTable)
      if (priced.known) {
        recordKnown(priced.amount, meta, {
          currency: priced.currency,
          model: priced.model,
          priceSnapshot: JSON.stringify(priced.snapshot),
        })
        return { usd: priced.amount, currency: priced.currency, known: true, usage: usageValue }
      }
      // #1721: a cut body has no usage to price, so the caller names the reason
      // (`body_truncated`) instead of letting the pricing table's `no_usage` stand
      // for a cause it did not see.
      const reason = unknownReason ?? priced.reason
      // A call that cannot be priced is unknown, not free. The row is written so
      // the spend stays a lower bound, and the refusal is named one level below
      // the per-job one #357 already records.
      store.recordUsage(authed.user.id, jobId, 0, JSON.stringify({ model: targetModel, usage: usageValue, ms: Date.now() - started, unknown: reason }), repoId, {
        currency: null,
        model: targetModel,
        priceSnapshot: null,
        known: false,
      })
      store.audit(authed.user.id, 'request.cost_unknown', `${jobId ?? 'no-job'}: ${targetModel} ${reason}`)
      if (jobId !== null) {
        store.recordJobEvent({ jobId, repoId, userId: authed.user.id, kind: 'request.cost_unknown', step: 'gateway', meta: reason })
      }
      log.warn('gateway cost unknown', { user: authed.user.login, model: targetModel, reason, ...(jobId === null ? {} : { trace: jobId }) })
      return noRow
    }

    function recordKnown(costUsd: number, meta: string, detail: UsageDetail): void {
      store.recordUsage(authed.user.id, jobId, costUsd, meta, authed.token.repo_id ?? null, detail)
      // #636 review: `jobs.cost_usd` is the per-job USD column the console prints
      // with a `$`, so a call priced in another currency is not added to it;
      // `costByCurrency` is the surface that reports every currency.
      if (jobId !== null && (detail.currency === undefined || detail.currency === null || detail.currency === 'USD')) {
        store.addJobCost(jobId, costUsd)
      }
      // #100: a call made with a job token is that job's spend; name the job
      // under the same key every other job line uses. A call without a job in
      // scope (a user's own PAT) carries no trace at all rather than a null one.
      log.info('gateway usage', { user: authed.user.login, costUsd, model: targetModel, currency: detail.currency, ...(jobId === null ? {} : { trace: jobId }) })
      const updated = store.userById(authed.user.id)
      if (updated !== undefined && quotaView(updated, config).exhausted) {
        // #1998: one writer. With the callback wired (buildApp -> QuotaNotifier)
        // the notifier owns the day key and the single in-app notification;
        // without it the gateway records the same day-keyed notice itself.
        if (deps.onQuotaExhausted !== undefined) void deps.onQuotaExhausted(updated)
        else recordQuotaNotice(store, updated)
      }
    }
  })
}

interface ResolvedPriceTable {
  table: PriceTable
  // #1733: "a table is configured and every entry in it was dropped" is not "no
  // table yet". The size of the parsed table cannot tell them apart, so the
  // configured text decides, and the caller records the call as unknown instead
  // of charging it at a default the operator never chose.
  configuredButEmpty: boolean
}

// #1733: the audit reason names the variable, because the operator's next move is
// to look at it. It is a reason string, not a new refusal code.
export const EMPTY_PRICE_TABLE_REASON = 'empty_price_table: PLATFORM_LLM_PRICE_TABLE is set but has no usable entry'

function priceTableFor(config: Config): ResolvedPriceTable {
  const configured = (config.llm.priceTable ?? '').trim()
  // A configured table is the whole truth: a model it does not list is unknown,
  // not priced at some other model's number. The single per-token price is used
  // only for a deployment that has no table yet, so an upgrade keeps metering.
  if (configured === '') return { table: fallbackPriceTable(config.llm.model, config.llm.pricePerTokenUsd), configuredButEmpty: false }
  const table = parsePriceTable(configured)
  if (table.size > 0) return { table, configuredButEmpty: false }
  return { table, configuredButEmpty: true }
}

// The misconfigured-table answer is unpriced for a reason `requestCost` does not
// have: its `UnknownReason` union is the pricing table's own vocabulary, and this
// one names an operator variable instead. Keeping it local avoids widening that
// union for a caller that never prices anything.
type UnpricedCall = { known: false; model: string; reason: string }

function requestCostFor(usage: unknown, model: string, resolved: ResolvedPriceTable): KnownRequestCost | UnpricedCall {
  if (resolved.configuredButEmpty) return { known: false, model, reason: EMPTY_PRICE_TABLE_REASON }
  return requestCost(usage, model, resolved.table)
}

export function modelGatewayInfo(config: Config): { baseUrl: string; model: string } {
  return { baseUrl: `${config.baseUrl}/v1`, model: config.llm.model }
}
