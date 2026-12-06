// #1393: the two policy-document writes. The handlers live here, and
// `src/app.ts` keeps only the thin registrations — the composition root is at
// its recorded line ceiling, and the size ratchet refuses growth rather than a
// raised entry. The guards (`ownedRepo`, `approvedCsrfGuard`) and `form` are
// parameters: this module never reaches into the app's closures, and the route
// sweep still reads the literal registrations in `src/app.ts`.
//
// Both writes fail closed while `POLICY_DOCUMENTS` is off: hiding the form is
// not the gate, because a crafted POST never reads the form.
//
// `banner` is a parameter for the same reason the guards are: a redirect notice
// or error is built only in `src/app.ts` (`test/pages.test.ts` fails the tree
// otherwise), so a body that answers with a redirect asks for the page address
// through `withMessageParam` instead of assembling a query string of its own.

import type { FastifyReply, FastifyRequest } from 'fastify'

import type { Config } from '../config.js'
import { translator } from '../i18n.js'
import { explainPath, type PolicyFieldValues } from './policy.js'

const MAX_FIELD = 2000
// #1641: the dry run checks one path, so its own ceiling is what a path can be
// and not what a table of patterns can be. A longer value is refused rather
// than truncated: a truncated path would be answered for a file nobody named.
const MAX_PATH = 1000

interface PolicyViewer {
  user: { id: string }
}

interface PolicyRepo {
  id: string
  owner: string
  name: string
  user_id: string
  allow_paths: string | null
  deny_paths: string | null
}

export interface PolicyRouteDeps {
  config: Pick<Config, 'policyDocuments'>
  store: {
    setPolicy(input: { userId: string; repoId: string | null; allowPaths: string | null; denyPaths: string | null }): void
    audit(userId: string | null, action: string, detail: string | null): void
    getPolicy(userId: string, repoId: string | null): PolicyFieldValues | undefined
  }
  form: (request: FastifyRequest) => Record<string, string>
  ownedRepo: (request: FastifyRequest, id: string, mutating?: boolean, maintainOnly?: boolean) => { viewer: PolicyViewer; repo: PolicyRepo }
  approvedCsrfGuard: (request: FastifyRequest) => PolicyViewer
  banner: (path: string, key: 'notice' | 'error', message: string) => string
}

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>

function field(value: string | undefined): string {
  return (value ?? '').trim().slice(0, MAX_FIELD)
}

// #1426: `field()` used to slice the value at 2000 and save the head, so an
// over-long path table was stored truncated while the page answered "saved".
// The ceiling itself stays legal; only the bytes past it are refused, and the
// message names the field and the limit instead of saying "save failed".
function overLong(body: Record<string, string>, t: (zh: string, en: string) => string): string | null {
  for (const name of ['allowPaths', 'denyPaths']) {
    if ((body[name] ?? '').trim().length > MAX_FIELD) {
      return t(
        `${name} 超过 ${String(MAX_FIELD)} 字符上限，未保存。请缩短或分行后再试。`,
        `${name} is longer than the ${String(MAX_FIELD)} character limit and was not saved; shorten it or split it and try again.`,
      )
    }
  }
  return null
}

function switchOff(request: FastifyRequest): string {
  return translator(request.locale ?? 'zh')(
    '策略文档功能未启用（POLICY_DOCUMENTS=off），未保存。请让管理员开启后再试。',
    'Policy documents are off (POLICY_DOCUMENTS=off); nothing was saved. An administrator enables them first.',
  )
}

// #1641: what refuses a dry-run input. The three shapes are the ones that would
// otherwise be answered for a file nobody named: nothing, a `..` segment that
// normalises to a different path, and a value past the ceiling. A newline means
// a batch, and this door answers one path per request, so it is refused instead
// of silently judging only the first or the last line.
function pathRefusal(value: string, t: (zh: string, en: string) => string): string | null {
  if (value === '') return t('请填写一个路径。', 'A path is required.')
  if (value.length > MAX_PATH) {
    return t(
      `path 超过 ${String(MAX_PATH)} 字符上限，未检查。请缩短后再试。`,
      `path is longer than the ${String(MAX_PATH)} character limit and was not checked; shorten it and try again.`,
    )
  }
  if (/[\r\n]/.test(value)) {
    return t('一次只检查一个路径；请去掉换行后重试。', 'One path per request; remove the line breaks and try again.')
  }
  if (value.split('/').some((segment) => segment === '..')) {
    return t('路径不能包含 .. 段；请写仓库内的相对路径。', 'A path cannot contain a .. segment; write the path relative to the repository root.')
  }
  return null
}

export function policyRouteHandlers(deps: PolicyRouteDeps): { repo: Handler; user: Handler; check: Handler } {
  const enabled = deps.config.policyDocuments === 'on'
  return {
    // The repository override belongs to the repository owner, not to the
    // maintainer who typed it: every member of the repository resolves the same
    // documents.
    repo: async (request, reply) => {
      const { viewer, repo } = deps.ownedRepo(request, String((request.params as Record<string, string>).id), true, true)
      const t = translator(request.locale ?? 'zh')
      if (!enabled) return reply.redirect(deps.banner('/repos/' + repo.id + '#repo-policy', 'error', switchOff(request)))
      const body = deps.form(request)
      const refused = overLong(body, t)
      if (refused !== null) return reply.redirect(deps.banner('/repos/' + repo.id + '#repo-policy', 'error', refused))
      const allowPaths = field(body.allowPaths)
      const denyPaths = field(body.denyPaths)
      deps.store.setPolicy({ userId: repo.user_id, repoId: repo.id, allowPaths, denyPaths })
      deps.store.audit(viewer.user.id, 'repo.policy_documents', `${repo.owner}/${repo.name} allow=${allowPaths === '' ? 'inherit' : 'set'} deny=${denyPaths === '' ? 'inherit' : 'set'}`)
      return reply.redirect(deps.banner('/repos/' + repo.id + '#repo-policy', 'notice', t('仓库策略已保存。', 'Repository policy saved.')))
    },
    // The user comes from the session, never from the form. A body that names
    // another user is refused rather than ignored, so a probe cannot look like
    // it worked.
    user: async (request, reply) => {
      const viewer = deps.approvedCsrfGuard(request)
      const t = translator(request.locale ?? 'zh')
      if (!enabled) return reply.redirect(deps.banner('/settings#user-policy', 'error', switchOff(request)))
      const body = deps.form(request)
      const named = (body.userId ?? '').trim()
      if (named !== '' && named !== viewer.user.id) {
        return reply.code(403).send({ error: t('只能修改自己的默认策略。', 'You can only change your own default policy.') })
      }
      const refused = overLong(body, t)
      if (refused !== null) return reply.redirect(deps.banner('/settings#user-policy', 'error', refused))
      const allowPaths = field(body.allowPaths)
      const denyPaths = field(body.denyPaths)
      deps.store.setPolicy({ userId: viewer.user.id, repoId: null, allowPaths, denyPaths })
      deps.store.audit(viewer.user.id, 'settings.policy_documents', `allow=${allowPaths === '' ? 'inherit' : 'set'} deny=${denyPaths === '' ? 'inherit' : 'set'}`)
      return reply.redirect(deps.banner('/settings#user-policy', 'notice', t('默认策略已保存。', 'Default policy saved.')))
    },
    // #1641: the dry run. A POST because a form posts, and CSRF-checked like
    // every other form on this surface, but it writes nothing — no policy row,
    // no job, no event and no audit entry — so it takes the read door: any
    // member of the repository may ask, and only a member at all (a non-member
    // gets the same 404 as a missing repository). The answer comes from
    // `explainPath`, which runs the same resolver and the same guard the
    // enforcement path runs, so a dry run cannot disagree with what a job would
    // enforce.
    check: async (request, reply) => {
      deps.approvedCsrfGuard(request)
      const { repo } = deps.ownedRepo(request, String((request.params as Record<string, string>).id))
      const t = translator(request.locale ?? 'zh')
      const path = (deps.form(request).path ?? '').trim()
      const refused = pathRefusal(path, t)
      if (refused !== null) return reply.code(400).send({ error: refused, field: 'path' })
      return reply.send(explainPath({
        mode: deps.config.policyDocuments,
        path,
        document: deps.store.getPolicy(repo.user_id, repo.id),
        columns: { allowPaths: repo.allow_paths, denyPaths: repo.deny_paths },
        user: deps.store.getPolicy(repo.user_id, null) ?? { allowPaths: null, denyPaths: null },
        defaults: { allowPaths: null, denyPaths: null },
      }))
    },
  }
}
