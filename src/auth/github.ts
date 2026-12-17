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

async function httpJson<T>(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`GitHub ${response.status}: ${body.slice(0, 300)}`)
  }
  return (await response.json()) as T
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
    const body = (await response.json()) as OAuthTokenResponse
    if (body.error !== undefined || body.access_token === undefined) {
      throw new Error(`GitHub OAuth: ${body.error ?? 'no access token'} ${body.error_description ?? ''}`.trim())
    }
    return { token: body.access_token, scopes: typeof body.scope === 'string' ? body.scope : '' }
  }

  async profile(token: string): Promise<GithubProfile> {
    const base = this.config.github.apiBase.replace(/\/$/, '')
    const user = await httpJson<GithubUser>(`${base}/user`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge' },
    })
    let email = user.email
    if (email === null || email === '') {
      try {
        const emails = await httpJson<GithubEmail[]>(`${base}/user/emails`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge' },
        })
        const primary = emails.find((entry) => entry.primary && entry.verified) ?? emails.find((entry) => entry.verified)
        email = primary?.email ?? null
      } catch (error) {
        log.warn('github email lookup failed', { error: String(error) })
      }
    }
    return { id: user.id, login: user.login, name: user.name, email, avatarUrl: user.avatar_url }
  }
}
