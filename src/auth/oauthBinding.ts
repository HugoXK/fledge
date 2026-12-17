import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Config } from '../config.js'
import { hmacHex, safeEqual } from '../lib/secrets.js'

// #1985: the OAuth state is bound to the browser that started the flow by an
// HMAC cookie. No schema change is needed: the server already stores the state
// hash with its TTL and single-use consumption, while the cookie proves the same
// browser presented the authorize redirect and the callback.
export const OAUTH_BINDING_COOKIE = 'fledge_oauth_state'
const OAUTH_STATE_MINUTES = 20
const OAUTH_COOKIE_PATH = '/auth/github'

function bindingFor(config: Config, state: string): string {
  return hmacHex(config.tokenEncryptionKey, `oauth-state:${state}`)
}

export function issueOAuthStateBinding(reply: FastifyReply, config: Config, state: string): void {
  reply.setCookie(OAUTH_BINDING_COOKIE, bindingFor(config, state), {
    path: OAUTH_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: config.baseUrl.startsWith('https://'),
    maxAge: OAUTH_STATE_MINUTES * 60,
  })
}

export function oauthStateCookieMatches(request: FastifyRequest, config: Config, state: string): boolean {
  const binding = request.cookies[OAUTH_BINDING_COOKIE] ?? ''
  return binding !== '' && safeEqual(binding, bindingFor(config, state))
}

export function clearOAuthStateBinding(reply: FastifyReply): void {
  reply.clearCookie(OAUTH_BINDING_COOKIE, { path: OAUTH_COOKIE_PATH })
}
