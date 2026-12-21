import type { Config } from '../config.js'
import { log } from '../lib/log.js'

export interface GithubToken {
  token: string
  scopes: string
}

export interface GithubProfile {
  id: number
  login: string
  name: string | null
  email: string | null
  avatarUrl: string | null
}

interface OAuthTokenResponse {
  access_token?: string
  token_type?: string
  scope?: string
  error?: string
  error_description?: string
}

interface GithubUser {
  id: number
  login: string
  name: string | null
  email: string | null
  avatar_url: string | null
}

interface GithubEmail {
  email: string
  primary: boolean
  verified: boolean
  visibility: string | null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mapOAuthTokenPayload(raw: unknown): OAuthTokenResponse {
  if (!isPlainObject(raw)) {
    throw new Error('GitHub OAuth token response could not be mapped; invalid OAuth token response')
  }
  if (raw.error !== undefined && typeof raw.error !== 'string') {
    throw new Error('GitHub OAuth token response could not be mapped; invalid OAuth token response error')
  }
  if (raw.error_description !== undefined && typeof raw.error_description !== 'string') {
    throw new Error('GitHub OAuth token response could not be mapped; invalid OAuth token response error_description')
  }
  if (raw.scope !== undefined && raw.scope !== null && typeof raw.scope !== 'string') {
    throw new Error('GitHub OAuth token response could not be mapped; refusing a non-string scope')
  }
  return raw as OAuthTokenResponse
}

function mapGithubUser(raw: unknown): GithubUser {
  if (!isPlainObject(raw)) {
    throw new Error('GitHub user profile could not be mapped; refusing an unreadable /user response')
  }
  if (typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id) || raw.id <= 0) {
    throw new Error('GitHub user profile could not be mapped; refusing an invalid user id')
  }
  if (typeof raw.login !== 'string' || raw.login === '') {
    throw new Error('GitHub user profile could not be mapped; refusing a missing or empty login')
  }
  const nullable = ['name', 'email', 'avatar_url'] as const
  for (const field of nullable) {
    const value = raw[field]
    if (typeof value !== 'string' && value !== null) {
      throw new Error(`GitHub user profile could not be mapped; refusing an invalid ${field}`)
    }
  }
  return {
    id: raw.id,
    login: raw.login,
    name: raw.name as string | null,
    email: raw.email as string | null,
    avatar_url: raw.avatar_url as string | null,
  }
}

function mapGithubEmails(raw: unknown): GithubEmail[] {
  if (!Array.isArray(raw)) {
    throw new Error('GitHub email list could not be mapped; malformed email list')
  }
  return raw.map((entry: unknown): GithubEmail => {
    if (!isPlainObject(entry)) {
      throw new Error('GitHub email list could not be mapped; malformed email list entry')
    }
    if (typeof entry.email !== 'string' || entry.email === '') {
      throw new Error('GitHub email list could not be mapped; malformed email address')
    }
    if (typeof entry.primary !== 'boolean' || typeof entry.verified !== 'boolean') {
      throw new Error('GitHub email list could not be mapped; malformed primary or verified flag')
    }
    return {
      email: entry.email,
      primary: entry.primary,
      verified: entry.verified,
      visibility: typeof entry.visibility === 'string' ? entry.visibility : null,
    }
  })
}

async function httpJson<T>(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`GitHub ${response.status}: ${body.slice(0, 300)}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error('GitHub response could not be parsed as JSON; refusing to map an unreadable 2xx response')
  }
  return body as T
}

export class GithubOAuth {
  constructor(private readonly config: Config) {}

  authorizeUrl(state: string, scopes = this.config.github.scopes): string {
    // The authorize endpoint follows the configured OAuth host (default github.com,
    // or a GitHub Enterprise host in GITHUB_OAUTH_TOKEN_URL) on the standard path.
    const url = new URL('/login/oauth/authorize', this.config.github.oauthTokenUrl)
    url.searchParams.set('client_id', this.config.github.clientId)
    url.searchParams.set('redirect_uri', `${this.config.baseUrl}/auth/github/callback`)
    url.searchParams.set('scope', scopes)
    url.searchParams.set('state', state)
    url.searchParams.set('allow_signup', 'true')
    return url.toString()
  }

  async exchangeCode(code: string): Promise<GithubToken> {
    const response = await fetch(this.config.github.oauthTokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.config.github.clientId,
        client_secret: this.config.github.clientSecret,
        code,
        redirect_uri: `${this.config.baseUrl}/auth/github/callback`,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`GitHub OAuth exchange failed: ${response.status}`)
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch {
      throw new Error('GitHub OAuth token response could not be parsed as JSON; refusing to map an unreadable 2xx response')
    }
    const body = mapOAuthTokenPayload(parsed)
    if (body.error !== undefined) {
      throw new Error(`GitHub OAuth: ${body.error} ${body.error_description ?? ''}`.trim())
    }
    if (typeof body.access_token !== 'string' || body.access_token === '') {
      throw new Error('GitHub OAuth token response could not be mapped; refusing an empty or non-string access_token')
    }
    return { token: body.access_token, scopes: body.scope ?? '' }
  }

  async profile(token: string): Promise<GithubProfile> {
    const base = this.config.github.apiBase.replace(/\/$/, '')
    const rawUser = await httpJson<unknown>(`${base}/user`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge' },
    })
    const user = mapGithubUser(rawUser)
    let email = user.email
    if (email === null || email === '') {
      try {
        const rawEmails = await httpJson<unknown>(`${base}/user/emails`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge' },
        })
        const emails = mapGithubEmails(rawEmails)
        const primary = emails.find((entry) => entry.primary === true && entry.verified === true) ?? emails.find((entry) => entry.verified === true)
        email = primary?.email ?? null
      } catch (error) {
        log.warn('github email lookup failed', { error: String(error) })
      }
    }
    return { id: user.id, login: user.login, name: user.name, email, avatarUrl: user.avatar_url }
  }
}
