import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { requireApproved, type Sessions, type Viewer } from '../auth/session.js'
import type { Config } from '../config.js'
import type { Store } from '../db.js'
import type { Mailer } from '../email/mailer.js'
import { notifyEmail } from '../email/recipient.js'
import { testEmail } from '../email/templates.js'
import { assertSafeModelUrl, normalizeDataPolicyUrl, normalizeProviderRegion } from '../gateway/modelUrl.js'
import { guardedModelRequest } from '../lib/modelProviderGuard.js'
import { translator } from '../i18n.js'
import { EMPTY_POLICY_DOCUMENT } from '../lib/policy.js'
import { queryText } from '../lib/queryText.js'
import { type RouteLimiters, rateLimitKey } from '../lib/rateLimit.js'
import { decryptSecret, encryptSecret, randomId, randomToken, sha256Hex } from '../lib/secrets.js'
import { expiryFromDays, GATEWAY_SCOPE, isTokenScope, patExpiryDays } from '../lib/tokens.js'
import { errorPage, settingsPage } from '../views/pages.js'
import { DENSITY_COOKIE, isDensity } from '../views/density.js'
import { isTheme, THEME_COOKIE } from '../views/theme.js'
import { setUserDensity, setUserTheme } from '../users/appearance.js'
import { type RouteHandler, routeRegistrar } from './registerRoute.js'

type PageViewer = Pick<Viewer, 'user' | 'csrfToken' | 'preview'>

// The object `@fastify/rate-limit` reads off `config.rateLimit`: the same three
// fields `src/app.ts` builds into `destructiveLimit` and `destructiveClassLimit`.
type RouteLimitConfig = { max: number; timeWindow: number; keyGenerator: (request: FastifyRequest) => string }

export interface SettingsRouteDeps {
  config: Config
  store: Store
  mailer: Mailer
  sessions: Sessions
  limits: RouteLimiters
  form: (request: FastifyRequest) => Record<string, string>
  formList: (request: FastifyRequest, key: string) => string[]
  viewOf: (viewer: Viewer) => PageViewer
  htmlPage: (reply: FastifyReply, status: number, page: string) => FastifyReply
  testOwnModel: (baseUrl: string, key: string, model: string, allowPrivate: boolean) => Promise<void>
  approvedCsrfGuard: (request: FastifyRequest) => Viewer
  requireRecentAuth: (request: FastifyRequest, reply: FastifyReply, viewer: Viewer, action: string) => boolean
  // The app's own flash redirect. A module outside `src/app.ts` may not assemble
  // a banner query: `test/pages.test.ts` reads every other source file for that
  // literal, so the message goes through the same helper the rest of the app uses.
  banner: (page: string, key: 'notice' | 'error', message: string) => string
  policyRoutes: { user: RouteHandler }
  // The two budgets the app builds before its own destructive routes, carried
  // under their own names so a paced call site reads exactly like the tree's.
  destructiveLimit: RouteLimitConfig
  destructiveClassLimit: RouteLimitConfig
}

// #1969: create and update must derive the stored private-URL permission the
// same way. ALLOW_PRIVATE_MODEL_URLS is a deployment-level allowance and applies
// even when the form's checkbox is unchecked; a per-user flag or superadmin only
// permits a private base URL when the request asks for it.
function providerAllowPrivate(config: Config, user: Viewer['user'], requested: boolean): boolean {
  const canPrivate = config.allowPrivateModelUrls || user.allow_private_models === 1 || user.role === 'superadmin'
  return canPrivate && (config.allowPrivateModelUrls || requested)
}

// #1994: single add and bulk add share the same model ID normalization; the
// bulk handler additionally refuses an empty result instead of skipping it.
function normalizeModelId(raw: string): string {
  return raw.trim().slice(0, 120)
}

// #2023/#2024: discovery output is untrusted; keep only string IDs carried by
// objects, normalize them, drop blanks and dedupe before the 100-model cap.
function discoveredModelIds(payload: unknown): string[] {
  if (!Array.isArray(payload)) return []
  const ids = new Set<string>()
  for (const entry of payload as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue
    const raw = (entry as { id?: unknown }).id
    if (typeof raw !== 'string') continue
    const id = normalizeModelId(raw)
    if (id !== '') ids.add(id)
  }
  return [...ids].slice(0, 100)
}

// #2024: the provider card compares stored IDs against the discovered query, so
// that query is normalized the same way before the page filters pending models.
function normalizeDiscoveredQuery(raw: string): string[] {
  return [...new Set(raw.split(',').map(normalizeModelId).filter((id) => id !== ''))]
}

// #1225: the settings surface lives here so its registrations declare how they
// are authorised. Paths, statuses, flash keys and messages are byte-identical to
// the block this replaced in `src/app.ts`; only the redirect builder moved to
// `deps.banner`.
export function registerSettingsRoutes(fastify: FastifyInstance, deps: SettingsRouteDeps): void {
  const { config, store, mailer, sessions, limits, policyRoutes } = deps
  const { destructiveLimit, destructiveClassLimit } = deps
  const { form, formList, viewOf, htmlPage, testOwnModel, approvedCsrfGuard, requireRecentAuth, banner } = deps
  const app = routeRegistrar(fastify)

  // The descriptor declares the CSRF guard; the shared policy handler checks the
  // same token again before it reads the form. Verifying twice compares the same
  // value and writes nothing, and keeping the shared handler unchanged is what
  // leaves the repository policy route's behaviour alone.
  app.post('/settings/policy', { auth: 'approved', csrf: 'required', config: { rateLimit: destructiveLimit } }, async (request, reply) => {
    approvedCsrfGuard(request)
    return policyRoutes.user(request, reply)
  })

  app.get('/settings', { auth: 'approved', csrf: 'none' }, async (request, reply) => {
    const viewer = requireApproved(request)
    return reply.type('text/html').send(
      settingsPage({
        config,
        locale: request.locale ?? 'zh',
        viewer: viewOf(viewer),
        tokens: store.listApiTokens(viewer.user.id).filter((token) => token.kind === 'pat'),
        sessions: store.listSessions(viewer.user.id),
        currentSessionHash: viewer.sessionHash,
        providers: store.listModelProviders(viewer.user.id).map((provider) => ({ ...provider, models: store.listProviderModels(provider.id) })),
        feedback: store.listFeedbackTriageForUser(viewer.user.id, 10),
        policy: { userDefault: store.getPolicy(viewer.user.id, null) ?? EMPTY_POLICY_DOCUMENT },
        discoveredProvider: queryText(request, 'discoveredProvider'),
        discovered: normalizeDiscoveredQuery(queryText(request, 'discovered') ?? ''),
        notice: request.flash?.notice?.text,
        error: request.flash?.error?.text,
      }),
    )
  })

  // #1486: the appearance card edits the stored preference, so both choices
  // arrive together and a refusal writes neither half. The descriptor's
  // `csrf: 'required'` is vocabulary only (`registerRoute.ts` forwards `config`
  // alone), so the guard runs here before anything is read or written.
  app.post('/settings/appearance', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const body = form(request)
    const theme = (body.theme ?? '').trim()
    const density = (body.density ?? '').trim()
    if (!isTheme(theme) || !isDensity(density)) {
      return reply.redirect(banner('/settings', 'error', '外观选择无效，没有保存。'), 303)
    }
    const cookieOptions = {
      path: '/',
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: config.baseUrl.startsWith('https://'),
      maxAge: 365 * 86_400,
    }
    reply.setCookie(THEME_COOKIE, theme, cookieOptions)
    reply.setCookie(DENSITY_COOKIE, density, cookieOptions)
    setUserTheme(store, viewer.user.id, theme)
    setUserDensity(store, viewer.user.id, density)
    return reply.redirect(banner('/settings', 'notice', '外观已保存。'), 303)
  })

  app.post('/settings/providers', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const body = form(request)
    try {
      const label = (body.label ?? '').trim().slice(0, 80)
      const baseUrl = (body.baseUrl ?? '').trim()
      const key = (body.apiKey ?? '').trim()
      if (label === '' || baseUrl === '' || key === '') throw new Error('请填写名称、Base URL 和 API Key')
      const allowPrivate = providerAllowPrivate(config, viewer.user, body.allowPrivate === '1')
      const safeUrl = await assertSafeModelUrl(baseUrl, allowPrivate)
      const region = normalizeProviderRegion(body.region)
      const dataPolicyUrl = normalizeDataPolicyUrl(body.dataPolicyUrl)
      const allowed = body.allowed !== '0'
      const provider = store.createModelProvider({
        id: randomId('prv'),
        userId: viewer.user.id,
        label,
        baseUrl: safeUrl,
        keyEnc: encryptSecret(key, config.tokenEncryptionKey),
        allowPrivate,
        region,
        dataPolicyUrl,
        allowed,
      })
      store.audit(viewer.user.id, 'model.provider.added', `${provider.id} ${label} private=${allowPrivate ? 'on' : 'off'} region=${region || 'any'} allowed=${allowed ? 'on' : 'off'}`)
      return reply.redirect(banner('/settings#model-providers', 'notice', '模型提供方已添加。添加模型时会由 Fledge 测试连接。'))
    } catch (error) {
      return reply.redirect(banner('/settings#model-providers', 'error', error instanceof Error ? error.message : String(error)))
    }
  })

  app.post('/settings/providers/:id/update', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    const body = form(request)
    try {
      const label = (body.label ?? '').trim().slice(0, 80) || provider.label
      const baseUrl = (body.baseUrl ?? '').trim() || provider.base_url
      const allowPrivate = providerAllowPrivate(config, viewer.user, body.allowPrivate === '1')
      const safeUrl = await assertSafeModelUrl(baseUrl, allowPrivate)
      const key = (body.apiKey ?? '').trim() !== '' ? (body.apiKey ?? '').trim() : decryptSecret(provider.key_enc, config.tokenEncryptionKey)
      const region = body.region === undefined ? provider.region : normalizeProviderRegion(body.region)
      const dataPolicyUrl = body.dataPolicyUrl === undefined ? provider.data_policy_url : normalizeDataPolicyUrl(body.dataPolicyUrl)
      const allowed = body.allowed === undefined ? provider.allowed === 1 : body.allowed === '1'
      if (safeUrl !== provider.base_url || key !== decryptSecret(provider.key_enc, config.tokenEncryptionKey)) {
        for (const model of store.listProviderModels(provider.id)) {
          await testOwnModel(safeUrl, key, model.model, allowPrivate)
        }
      }
      store.updateModelProvider(provider.id, viewer.user.id, {
        label,
        base_url: safeUrl,
        key_enc: encryptSecret(key, config.tokenEncryptionKey),
        allow_private: allowPrivate ? 1 : 0,
        region,
        data_policy_url: dataPolicyUrl,
        allowed: allowed ? 1 : 0,
      })
      store.audit(viewer.user.id, 'model.provider.updated', `${provider.id} ${label} private=${allowPrivate ? 'on' : 'off'} region=${region || 'any'} allowed=${allowed ? 'on' : 'off'}`)
      return reply.redirect(banner('/settings#model-providers', 'notice', '模型提供方已更新。'))
    } catch (error) {
      return reply.redirect(banner('/settings#model-providers', 'error', `提供方测试失败，未保存：${error instanceof Error ? error.message : String(error)}`))
    }
  })

  app.post('/settings/providers/:id/discover', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    try {
      const key = decryptSecret(provider.key_enc, config.tokenEncryptionKey)
      const response = await guardedModelRequest(provider.base_url, provider.allow_private === 1, '/models', {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${key}` },
        timeoutMs: 20_000,
      })
      if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`)
      const payload = JSON.parse(response.body) as { data?: unknown } | null
      const models = discoveredModelIds(payload !== null && typeof payload === 'object' ? payload.data : undefined)
      if (models.length === 0) throw new Error('提供方没有返回模型')
      return reply.redirect(banner(`/settings?discoveredProvider=${encodeURIComponent(provider.id)}&discovered=${encodeURIComponent(models.join(','))}#model-providers`, 'notice', `发现 ${models.length} 个模型。`))
    } catch (error) {
      return reply.redirect(banner('/settings#model-providers', 'error', `读取模型失败：${error instanceof Error ? error.message : String(error)}`))
    }
  })

  app.post('/settings/providers/:id/models/bulk', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    const submitted = formList(request, 'models')
    // formList drops a lone empty string, so read the raw form value to tell
    // "nothing selected" from "one empty model ID" for the rejection rule.
    const rawModels = ((request.body ?? {}) as Record<string, unknown>).models
    const loneEmpty = typeof rawModels === 'string' && rawModels.trim() === ''
    if (submitted.length === 0 && !loneEmpty) return reply.redirect(banner('/settings#model-providers', 'error', '请选择至少一个模型。'))
    const normalized = loneEmpty ? [''] : submitted.map(normalizeModelId)
    if (normalized.some((model) => model === '')) {
      const t = translator(request.locale ?? 'zh')
      return reply.redirect(banner('/settings#model-providers', 'error', t('模型 ID 不能为空。', 'A model ID cannot be empty.')))
    }
    const requested = [...new Set(normalized)]
    if (requested.length > 100) {
      const t = translator(request.locale ?? 'zh')
      return reply.redirect(banner('/settings#model-providers', 'error', t(`一次最多添加 100 个模型，本次提交 ${requested.length} 个，未保存。`, `A single bulk add accepts at most 100 models; this request submitted ${requested.length} and nothing was saved.`)))
    }
    const key = decryptSecret(provider.key_enc, config.tokenEncryptionKey)
    const existing = new Set(store.listProviderModels(provider.id).map((model) => model.model))
    let added = 0
    const failed: string[] = []
    for (const model of requested) {
      if (existing.has(model)) continue
      try {
        await testOwnModel(provider.base_url, key, model, provider.allow_private === 1)
        store.createProviderModel({ id: randomId('pvm'), providerId: provider.id, model, label: model })
        store.audit(viewer.user.id, 'model.added', `${provider.id}/${model}`)
        added += 1
      } catch {
        failed.push(model)
      }
    }
    const message = `${added} 个模型已通过测试并保存${failed.length === 0 ? '' : `；失败：${failed.join(', ')}`}`
    return reply.redirect(banner('/settings#model-providers', failed.length === 0 ? 'notice' : 'error', message))
  })

  app.post('/settings/providers/:id/delete', { auth: 'approved', csrf: 'required', config: { rateLimit: destructiveClassLimit } }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    // #525: the delete removes configuration the owner may not have recorded,
    // and the lookup above only proves the provider is theirs - a stolen cookie
    // is still theirs. The actor's own scope keeps a refusal local to the owner.
    if (requireRecentAuth(request, reply, viewer, 'model.provider.remove')) return reply
    // #849: the selection rows for this provider's models disappear with it. Without
    // the flag those repositories silently fall to the platform default, which spends
    // platform quota and offers no restart, so mark them dirty before the delete.
    const affected = store.listRepos(viewer.user.id).filter((repo) =>
      store.listRepoModelSelection(repo.id).some((selection) => selection.provider_id === provider.id),
    )
    store.deleteModelProvider(id, viewer.user.id)
    for (const repo of affected) store.updateRepo(repo.id, { models_dirty: 1 })
    store.audit(viewer.user.id, 'model.provider.removed', `${id} ${provider.label}${affected.length === 0 ? '' : ` repos=${affected.length}`}`)
    const t = translator(request.locale ?? 'zh')
    const notice = affected.length === 0
      ? t('模型提供方已删除。', 'Model provider deleted.')
      : t(
        `模型提供方已删除；${affected.length} 个仓库的模型选择已失效，请重新应用模型并重启工作区。`,
        `Model provider deleted; the model selection of ${affected.length} repositories is no longer valid. Apply the models and restart the workspace again.`,
      )
    return reply.redirect(banner('/settings#model-providers', 'notice', notice))
  })

  app.post('/settings/providers/:id/models', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    const body = form(request)
    const model = normalizeModelId(body.model ?? '')
    if (model !== '' && store.listProviderModels(provider.id).some((existing) => existing.model === model)) {
      return reply.redirect(banner('/settings#model-providers', 'error', '这个模型已经添加过了。'))
    }
    try {
      const label = (body.label ?? '').trim().slice(0, 120) || model
      if (model === '') throw new Error('请填写模型 ID')
      const key = decryptSecret(provider.key_enc, config.tokenEncryptionKey)
      await testOwnModel(provider.base_url, key, model, provider.allow_private === 1)
      const created = store.createProviderModel({ id: randomId('pvm'), providerId: provider.id, model, label })
      store.audit(viewer.user.id, 'model.added', `${created.id} ${provider.label}/${model}`)
      return reply.redirect(banner('/settings#model-providers', 'notice', '模型已通过连接测试并保存。'))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return reply.redirect(banner('/settings#model-providers', 'error', `连接测试失败，未保存：${message}`))
    }
  })

  app.post('/settings/providers/:id/models/:modelId/delete', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const id = String((request.params as Record<string, string>).id)
    const modelId = String((request.params as Record<string, string>).modelId)
    // #1999: both route parameters are part of the contract. The provider must
    // belong to the viewer and the model must belong to that provider; a model
    // under another provider of the same user is a 404, not a delete.
    const provider = store.modelProviderById(id, viewer.user.id)
    if (provider === undefined) return reply.code(404).send({ error: '模型提供方不存在。' })
    if (!store.listProviderModels(provider.id).some((model) => model.id === modelId)) {
      return reply.code(404).send({ error: '模型不存在。' })
    }
    // #849: same silent fallback one level down — deleting a single provider model
    // drops the selections that point at it, so flag the repositories that used it.
    const affected = store.listRepos(viewer.user.id).filter((repo) =>
      store.listRepoModelSelection(repo.id).some((selection) => selection.id === modelId),
    )
    const removed = store.deleteProviderModel(provider.id, modelId, viewer.user.id)
    if (!removed) return reply.code(404).send({ error: '模型不存在。' })
    for (const repo of affected) store.updateRepo(repo.id, { models_dirty: 1 })
    store.audit(viewer.user.id, 'model.removed', `${modelId}${affected.length === 0 ? '' : ` repos=${affected.length}`}`)
    const t = translator(request.locale ?? 'zh')
    const notice = affected.length === 0
      ? t('模型已删除。', 'Model deleted.')
      : t(
        `模型已删除；${affected.length} 个仓库的模型选择已失效，请重新应用模型并重启工作区。`,
        `Model deleted; the model selection of ${affected.length} repositories is no longer valid. Apply the models and restart the workspace again.`,
      )
    return reply.redirect(banner('/settings#model-providers', 'notice', notice))
  })

  app.post('/settings/notifications', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    const body = form(request)
    const rawEmail = (body.email ?? '').trim().slice(0, 254)
    const clear = body.clear === '1'
    if (!clear && rawEmail !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return reply.redirect(banner('/settings', 'error', '通知邮箱格式不正确。'))
    }
    const jobUpdates = body.jobUpdates === '1'
    const dailyDigest = body.dailyDigest === '1'
    const jobSuccess = body.jobSuccess === '1'
    // #1069: the window is two `HH:MM` values in the digest timezone. A lone
    // time, an equal pair or a malformed value is refused rather than saved as
    // a silent full-day mute.
    const quietStart = (body.quietStart ?? '').trim()
    const quietEnd = (body.quietEnd ?? '').trim()
    const quietTime = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
    if ((quietStart === '') !== (quietEnd === '')) {
      return reply.redirect(banner('/settings', 'error', '安静时段需要同时填写开始和结束，或都留空。'))
    }
    if (quietStart !== '' && (!quietTime.test(quietStart) || !quietTime.test(quietEnd))) {
      return reply.redirect(banner('/settings', 'error', '安静时段的时间格式不正确。'))
    }
    if (quietStart !== '' && quietStart === quietEnd) {
      return reply.redirect(banner('/settings', 'error', '安静时段的开始和结束不能相同。'))
    }
    if (clear) store.setNotifyEmail(viewer.user.id, null)
    else if (rawEmail !== '') store.setNotifyEmail(viewer.user.id, rawEmail)
    store.setEmailJobUpdates(viewer.user.id, jobUpdates)
    store.setEmailDailyDigest(viewer.user.id, dailyDigest)
    store.setEmailJobSuccess(viewer.user.id, jobSuccess)
    store.setUserQuietHours(viewer.user.id, quietStart === '' ? null : quietStart, quietEnd === '' ? null : quietEnd)
    const saved = store.userById(viewer.user.id)
    store.audit(viewer.user.id, 'settings.email', `email=${saved?.notify_email === null || saved?.notify_email === undefined ? 'github' : 'custom'} jobs=${jobUpdates ? 'on' : 'off'} digest=${dailyDigest ? 'on' : 'off'} success=${jobSuccess ? 'on' : 'off'} quiet=${quietStart === '' ? 'off' : `${quietStart}-${quietEnd}`}`)
    if (body.action === 'test') {
      const updated = saved
      const to = updated === undefined ? '' : notifyEmail(updated)
      if (to === '') return reply.redirect(banner('/settings', 'error', '请先填写通知邮箱。'))
      const key = `email_test:${viewer.user.id}`
      const last = store.getSetting(key)
      if (last !== undefined && Date.now() - Date.parse(last) < 60_000) {
        return reply.redirect(banner('/settings', 'error', '测试邮件每分钟最多发送一次。'))
      }
      store.setSetting(key, new Date().toISOString())
      try {
        await mailer.send({ to, ...testEmail(viewer.user, config.baseUrl) })
        store.audit(viewer.user.id, 'settings.email.test')
        return reply.redirect(banner('/settings', 'notice', '测试邮件已发送。'))
      } catch (error) {
        store.deleteSetting(key)
        return reply.redirect(banner('/settings', 'error', `测试邮件发送失败：${error instanceof Error ? error.message : String(error)}`))
      }
    }
    return reply.redirect(banner('/settings', 'notice', '通知设置已保存。'))
  })

  app.post('/settings/tokens', { auth: 'approved', csrf: 'required', config: { rateLimit: destructiveLimit } }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    if (requireRecentAuth(request, reply, viewer, 'token.create')) return reply
    const body = form(request)
    const name = (body.name ?? '').trim().slice(0, 80) || 'default'
    // #355: a posted `scope` may only name a scope the code enforces, so an
    // unknown value is refused instead of being written as-is.
    const scope = (body.scope ?? '').trim() === '' ? GATEWAY_SCOPE : body.scope!.trim()
    if (!isTokenScope(scope)) return reply.redirect(banner('/settings', 'error', '不支持这个 token 范围。'))
    // A token without a deadline is an operator decision, not a user choice.
    const operator = viewer.user.role === 'admin' || viewer.user.role === 'superadmin'
    const never = body.expiryDays === 'never'
    if (never && !operator) return reply.redirect(banner('/settings', 'error', '只有管理员可以创建永不过期的 token。'))
    const days = patExpiryDays(body.expiryDays, config.tokens.patExpiryDays)
    const expiresAt = days === null ? null : expiryFromDays(days)
    const raw = `flg_${randomToken(32)}`
    store.createApiToken({
      id: randomId('tok'),
      userId: viewer.user.id,
      kind: 'pat',
      name,
      tokenHash: sha256Hex(raw),
      prefix: raw.slice(0, 8),
      repoId: null,
      scope,
      expiresAt,
    })
    store.audit(viewer.user.id, 'token.created', `${name} scope=${scope} expires=${expiresAt ?? 'never'}`)
    return reply.type('text/html').send(
      settingsPage({
        config,
        locale: request.locale ?? 'zh',
        viewer: viewOf(viewer),
        tokens: store.listApiTokens(viewer.user.id).filter((token) => token.kind === 'pat'),
        sessions: store.listSessions(viewer.user.id),
        currentSessionHash: viewer.sessionHash,
        providers: store.listModelProviders(viewer.user.id).map((provider) => ({ ...provider, models: store.listProviderModels(provider.id) })),
        policy: { userDefault: store.getPolicy(viewer.user.id, null) ?? EMPTY_POLICY_DOCUMENT },
        newToken: raw,
        notice: '新 token 只显示这一次，请现在复制保存。',
      }),
    )
  })

  app.post('/settings/tokens/:id/revoke', { auth: 'approved', csrf: 'required', config: { rateLimit: destructiveLimit } }, async (request, reply) => {
    const viewer = approvedCsrfGuard(request)
    if (requireRecentAuth(request, reply, viewer, 'token.revoke')) return reply
    if (!store.revokeApiToken(String((request.params as Record<string, string>).id), viewer.user.id)) {
      return reply.redirect(banner('/settings', 'error', '这个 token 不存在，或不属于你。'))
    }
    store.audit(viewer.user.id, 'token.revoked')
    return reply.redirect(banner('/settings', 'notice', 'Token 已撤销。'))
  })

  // #356: a stolen cookie otherwise stays valid for the rest of its 30 days with
  // no way to see or end it. Every route here is scoped to the viewer's own rows:
  // a hash that is not theirs deletes nothing and answers the same way a
  // non-existent one does, so the page cannot be used to probe another account.
  // Each mutation takes the same limiter window as the other mutating form posts
  // and answers the same 429 page: CSRF proves the request came from our page, it
  // does not bound how many a stolen cookie may send.
  app.post('/settings/sessions/:hash/revoke', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    if (!limits.take('login', `session-revoke:${rateLimitKey(request)}`)) return htmlPage(reply, 429, errorPage(config, request.viewer ?? null, 429, '请求过多', '请稍后再试。', request.locale))
    const viewer = approvedCsrfGuard(request)
    const hash = String((request.params as Record<string, string>).hash)
    if (hash === viewer.sessionHash) {
      return reply.redirect(banner('/settings#sessions', 'error', '这是当前会话。请用“轮换当前会话”换一个新 cookie，或用退出登录结束它。'))
    }
    if (!store.deleteSessionOfUser(viewer.user.id, hash)) {
      return reply.redirect(banner('/settings#sessions', 'error', '这个会话不存在，或不属于你。'))
    }
    store.audit(viewer.user.id, 'session.revoked', `one ${hash.slice(0, 8)}…`)
    return reply.redirect(banner('/settings#sessions', 'notice', '会话已撤销，那个 cookie 现在就会被拒绝。'))
  })

  app.post('/settings/sessions/revoke-others', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    if (!limits.take('login', `session-revoke-others:${rateLimitKey(request)}`)) return htmlPage(reply, 429, errorPage(config, request.viewer ?? null, 429, '请求过多', '请稍后再试。', request.locale))
    const viewer = approvedCsrfGuard(request)
    const removed = store.deleteOtherSessions(viewer.user.id, viewer.sessionHash)
    store.audit(viewer.user.id, 'session.revoked', `others=${removed}`)
    return reply.redirect(banner('/settings#sessions', 'notice', removed === 0 ? '没有其他会话需要退出。' : `已退出 ${removed} 个其他会话。`))
  })

  app.post('/settings/sessions/rotate', { auth: 'approved', csrf: 'required' }, async (request, reply) => {
    if (!limits.take('login', `session-rotate:${rateLimitKey(request)}`)) return htmlPage(reply, 429, errorPage(config, request.viewer ?? null, 429, '请求过多', '请稍后再试。', request.locale))
    const viewer = approvedCsrfGuard(request)
    const raw = sessions.start(viewer.user.id, request)
    const hash = sha256Hex(raw)
    store.deleteSession(viewer.sessionHash)
    // The rotated session is a new row, so it starts recent: `sessions.start`
    // recorded `recent_auth_at` for it and the viewer has to carry the same fact.
    sessions.setCookies(reply, raw, { sessionHash: hash, user: viewer.user, csrfToken: sessions.csrfFor(hash), recentAuthAt: new Date().toISOString(), preview: viewer.preview })
    store.audit(viewer.user.id, 'session.rotated')
    return reply.redirect(banner('/settings#sessions', 'notice', '已换成新的会话 cookie，旧 cookie 已作废。'))
  })
}
