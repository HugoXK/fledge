import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, safeLocalPath } from '../src/app.js'
import { GithubOAuth } from '../src/auth/github.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, flashOf, json, makeUser, readBody, sessionFor, startFakeServer, testConfig } from './helpers.js'

const PAGES = ['/apply', '/apply/status', '/dashboard', '/console', '/settings', '/admin', '/pending']

async function withApp(run: (built: Awaited<ReturnType<typeof buildApp>>) => Promise<void>): Promise<void> {
  const config = testConfig()
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    await run(built)
  } finally {
    await built.close()
  }
}

function nextOf(response: { headers: Record<string, unknown> }): string {
  const location = String(response.headers['location'] ?? '')
  return new URL(location, 'http://fledge.local').searchParams.get('next') ?? ''
}

test('token login is disabled once OAuth is configured', async () => {
  const config = testConfig({ allowTokenLoginOnly: false })
  const store = new Store(':memory:')
  const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const response = await built.app.inject({ method: 'POST', url: '/auth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'token=abc' })
    assert.equal(response.statusCode, 403)
    assert.match(String(response.headers['content-type']), /text\/html/)
    assert.match(response.body, /OAuth 已启用/)
  } finally {
    await built.close()
  }
})

test('an unauthenticated GET of a protected page signs in and returns to the same page', async () => {
  await withApp(async (built) => {
    for (const page of PAGES) {
      const response = await built.app.inject({ method: 'GET', url: page })
      assert.equal(response.statusCode, 302, `${page} answered ${response.statusCode} instead of signing in`)
      const location = String(response.headers['location'] ?? '')
      assert.ok(location.startsWith('/auth/github?next='), `${page} redirected to ${location}`)
      assert.equal(nextOf(response), page)
      assert.equal(response.body.includes('出错了'), false, `${page} still rendered the error page`)
    }
  })
})

test('the sign-in target keeps the query string and is always a local path', async () => {
  await withApp(async (built) => {
    const response = await built.app.inject({ method: 'GET', url: '/dashboard?window=30' })
    assert.equal(response.statusCode, 302)
    const next = nextOf(response)
    assert.equal(next, '/dashboard?window=30')
    assert.ok(next.startsWith('/') && !next.startsWith('//'), `next ${next} is not a local path`)
  })
})

test('safeLocalPath keeps a local path and refuses an off-site one', () => {
  assert.equal(safeLocalPath('//evil.example', '/dashboard'), '/dashboard')
  assert.equal(safeLocalPath('https://evil.example', '/dashboard'), '/dashboard')
  assert.equal(safeLocalPath(undefined, '/dashboard'), '/dashboard')
  assert.equal(safeLocalPath('/apply/status?notice=x', '/dashboard'), '/apply/status?notice=x')
})

test('#1946: the authorize redirect follows the configured OAuth host', () => {
  const config = testConfig()
  const defaultUrl = new GithubOAuth(config).authorizeUrl('STATE')
  assert.equal(
    defaultUrl,
    'https://github.com/login/oauth/authorize?client_id=client&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fauth%2Fgithub%2Fcallback&scope=read%3Auser+user%3Aemail&state=STATE&allow_signup=true',
    'the default authorize URL changed',
  )

  const ghe = new GithubOAuth(testConfig({
    github: { ...config.github, oauthTokenUrl: 'https://ghe.example/login/oauth/access_token' },
  }))
  const gheUrl = ghe.authorizeUrl('STATE')
  const parsed = new URL(gheUrl)
  assert.equal(parsed.origin, 'https://ghe.example', 'the authorize redirect ignored the configured GitHub host')
  assert.equal(parsed.pathname, '/login/oauth/authorize')
  assert.equal(gheUrl, defaultUrl.replace('https://github.com/', 'https://ghe.example/'), 'the authorize query parameters changed')
})

test('a machine client and a form post still get 401 instead of a redirect', async () => {
  await withApp(async (built) => {
    const api = await built.app.inject({ method: 'GET', url: '/api/application' })
    assert.equal(api.statusCode, 401)
    assert.match(String(api.headers['content-type']), /application\/json/)
    assert.equal((api.json() as { error: { type: string } }).error.type, 'AUTH_REQUIRED')

    const form = await built.app.inject({ method: 'POST', url: '/apply', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'signature=x' })
    assert.equal(form.statusCode, 401)
    assert.equal(form.headers['location'], undefined)
  })
})

test('an approved user still lands on the dashboard from /apply', async () => {
  await withApp(async (built) => {
    const user = makeUser(built.store, { status: 'approved' })
    const session = sessionFor(built, user)
    const response = await built.app.inject({ method: 'GET', url: '/apply', headers: { cookie: session.cookie } })
    assert.equal(response.statusCode, 302)
    assert.equal(response.headers['location'], '/dashboard')
  })
})

// The route and the landing page are two call sites of one rule:
// tokenLoginEnabled = !oauthConfigured || allowTokenLoginOnly. When the page
// renders from `oauthConfigured` alone, "OAuth configured + fallback kept"
// hides a login route that still answers.
test('route behaviour and landing-page visibility agree for every token-login combination', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/user') {
      json(response, 200, { id: 4242, login: 'token-user', name: 'Token User', email: 'token@example.com', avatar_url: null })
      return
    }
    response.writeHead(404)
    response.end()
  })
  try {
    const combinations = [
      { label: 'OAuth configured, fallback kept', oauth: true, allow: true, visible: true, status: 302 },
      { label: 'OAuth configured, fallback off', oauth: true, allow: false, visible: false, status: 403 },
      { label: 'no OAuth, fallback off', oauth: false, allow: false, visible: true, status: 302 },
    ]
    for (const combination of combinations) {
      const config = testConfig({
        allowTokenLoginOnly: combination.allow,
        github: {
          ...testConfig().github,
          apiBase: github.url,
          clientId: combination.oauth ? 'client' : '',
          clientSecret: combination.oauth ? 'secret' : '',
        },
      })
      const store = new Store(':memory:')
      const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
      try {
        const page = await built.app.inject({ method: 'GET', url: '/' })
        assert.equal(page.statusCode, 200, combination.label)
        const formVisible = page.body.includes('id="token-login"')
        assert.equal(formVisible, combination.visible, `${combination.label}: the landing page displayed the token form ${String(formVisible)}`)
        if (!combination.oauth) {
          assert.match(page.body, /href="\/#token-login"/)
          assert.doesNotMatch(page.body, /href="\/auth\/github"/)
          assert.equal((await built.app.inject({ method: 'GET', url: '/dashboard' })).headers['location'], '/#token-login')
        }

        const posted = await built.app.inject({
          method: 'POST',
          url: '/auth/token',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'token=test-token',
        })
        assert.equal(posted.statusCode, combination.status, `${combination.label}: POST /auth/token answered ${String(posted.statusCode)}`)
        assert.equal(formVisible, posted.statusCode !== 403, `${combination.label}: the page and the route disagree about token login`)
      } finally {
        await built.close()
      }
    }
  } finally {
    await github.close()
  }
})

function cookieLine(response: { headers: Record<string, unknown> }, name: string): string | undefined {
  const value = response.headers['set-cookie']
  const lines = value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(String)
  return lines.find((line) => line.startsWith(`${name}=`))
}

async function beginOAuth(
  built: Awaited<ReturnType<typeof buildApp>>,
  url = '/auth/github',
  headers?: Record<string, string>,
): Promise<{ state: string; cookie: string; line: string }> {
  const response = await built.app.inject({ method: 'GET', url, headers })
  assert.equal(response.statusCode, 302, `GET ${url} answered ${response.statusCode}`)
  const state = new URL(String(response.headers.location)).searchParams.get('state') ?? ''
  assert.notEqual(state, '', 'authorize redirect carried no state')
  const line = cookieLine(response, 'fledge_oauth_state')
  assert.ok(line, 'the authorize response did not set the browser-binding cookie')
  assert.match(line, /HttpOnly/i)
  assert.match(line, /SameSite=Lax/i)
  assert.match(line, /Path=\/auth\/github/)
  return { state, cookie: line.split(';')[0]!, line }
}

function githubDouble(profiles: { githubId: number; login: string }[]) {
  return startFakeServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/login/oauth/access_token') {
      const body = JSON.parse((await readBody(request)).toString('utf8')) as { code?: string }
      json(response, 200, { access_token: `token-${body.code ?? ''}`, token_type: 'bearer', scope: 'read:user' })
      return
    }
    if (request.url === '/user') {
      const login = String(request.headers.authorization ?? '').replace(/^Bearer token-/, '')
      const profile = profiles.find((candidate) => candidate.login === login)
      if (profile === undefined) {
        response.writeHead(404)
        response.end()
        return
      }
      json(response, 200, { id: profile.githubId, login: profile.login, name: profile.login, email: `${profile.login}@example.com`, avatar_url: null })
      return
    }
    response.writeHead(404)
    response.end()
  })
}

test('the OAuth callback lands an approved user on the dashboard, a pending user on the status page, and refuses a reused state', async () => {
  const store = new Store(':memory:')
  const approvedUser = makeUser(store, { login: 'approved-user', status: 'approved' })
  const pendingUser = makeUser(store, { login: 'pending-user', status: 'pending' })
  const github = await githubDouble([
    { githubId: approvedUser.github_id, login: approvedUser.login },
    { githubId: pendingUser.github_id, login: pendingUser.login },
  ])
  try {
    const config = testConfig({
      github: { ...testConfig().github, apiBase: github.url, oauthTokenUrl: `${github.url}/login/oauth/access_token` },
    })
    const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    try {
      const approvedStart = await beginOAuth(built, '/auth/github?next=%2Fconsole')
      const approved = await built.app.inject({
        method: 'GET',
        url: `/auth/github/callback?code=approved-user&state=${approvedStart.state}`,
        headers: { cookie: approvedStart.cookie },
      })
      assert.equal(approved.statusCode, 302, approved.body.slice(0, 200))
      assert.equal(approved.headers['location'], '/console', 'the next target changed')
      const cleared = cookieLine(approved, 'fledge_oauth_state')
      assert.ok(cleared !== undefined && /Max-Age=0/i.test(cleared), 'the binding cookie was not cleared after success')
      assert.match(String(approved.headers['set-cookie']), /fledge_session=/)

      const reused = await built.app.inject({
        method: 'GET',
        url: `/auth/github/callback?code=approved-user&state=${approvedStart.state}`,
        headers: { cookie: approvedStart.cookie },
      })
      assert.equal(reused.statusCode, 400, 'a state is consumed exactly once')

      const pendingStart = await beginOAuth(built)
      const pending = await built.app.inject({
        method: 'GET',
        url: `/auth/github/callback?code=pending-user&state=${pendingStart.state}`,
        headers: { cookie: pendingStart.cookie },
      })
      assert.equal(pending.statusCode, 302, pending.body.slice(0, 200))
      assert.equal(pending.headers['location'], '/apply/status')
    } finally {
      await built.close()
    }
  } finally {
    await github.close()
  }
})

test('#1985: a callback without the binding cookie or with a wrong one is refused without consuming the state or issuing a session', async () => {
  const store = new Store(':memory:')
  const approvedUser = makeUser(store, { login: 'bound-user', status: 'approved' })
  const github = await githubDouble([{ githubId: approvedUser.github_id, login: approvedUser.login }])
  try {
    const config = testConfig({
      github: { ...testConfig().github, apiBase: github.url, oauthTokenUrl: `${github.url}/login/oauth/access_token` },
    })
    const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    try {
      const start = await beginOAuth(built)
      const url = `/auth/github/callback?code=bound-user&state=${start.state}`
      for (const label of ['missing', 'wrong'] as const) {
        const refused = await built.app.inject({
          method: 'GET',
          url,
          headers: label === 'wrong' ? { cookie: 'fledge_oauth_state=wrong' } : {},
        })
        assert.equal(refused.statusCode, 400, `${label} binding was accepted`)
        assert.match(refused.body, /登录链接已失效/)
        assert.equal(String(refused.headers['set-cookie'] ?? '').includes('fledge_session='), false, `${label} binding issued a session`)
      }

      const accepted = await built.app.inject({ method: 'GET', url, headers: { cookie: start.cookie } })
      assert.equal(accepted.statusCode, 302, 'a refused binding consumed the state')
      assert.equal(accepted.headers['location'], '/dashboard')
      assert.match(String(accepted.headers['set-cookie']), /fledge_session=/)
      const cleared = cookieLine(accepted, 'fledge_oauth_state')
      assert.ok(cleared !== undefined && /Max-Age=0/i.test(cleared), 'the binding cookie was not cleared after success')
    } finally {
      await built.close()
    }
  } finally {
    await github.close()
  }
})

test('#1985: reauthorize sets the same browser-binding cookie and refuses a callback without it', async () => {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: 'reauth-user', status: 'approved' })
  const github = await githubDouble([{ githubId: user.github_id, login: user.login }])
  try {
    const config = testConfig({
      github: { ...testConfig().github, apiBase: github.url, oauthTokenUrl: `${github.url}/login/oauth/access_token` },
    })
    const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    try {
      const session = sessionFor(built, user)
      const start = await beginOAuth(built, '/auth/github/reauthorize', { cookie: session.cookie })
      const callback = `/auth/github/callback?code=reauth-user&state=${start.state}`
      const refused = await built.app.inject({ method: 'GET', url: callback })
      assert.equal(refused.statusCode, 400, 'reauthorize callback accepted without the binding cookie')
      assert.equal(String(refused.headers['set-cookie'] ?? '').includes('fledge_session='), false)

      const accepted = await built.app.inject({ method: 'GET', url: callback, headers: { cookie: start.cookie } })
      assert.equal(accepted.statusCode, 302, accepted.body.slice(0, 200))
      assert.equal(accepted.headers['location'], '/dashboard')
      const cleared = cookieLine(accepted, 'fledge_oauth_state')
      assert.ok(cleared !== undefined && /Max-Age=0/i.test(cleared), 'the binding cookie was not cleared after reauthorize')
    } finally {
      await built.close()
    }
  } finally {
    await github.close()
  }
})

test('tokenLoginEnabled is the single rule both call sites use', async () => {
  // Imported here rather than at the top so this file still loads on the base
  // tree, where the module does not exist yet: the behavioural tests above must
  // fail on their assertions at the base, not on a missing import.
  const { tokenLoginEnabled } = await import('../src/auth/login.js')
  const github = { ...testConfig().github }
  const configured = { ...github, clientId: 'client', clientSecret: 'secret' }
  const missing = { ...github, clientId: '', clientSecret: '' }
  assert.equal(tokenLoginEnabled({ github: configured, allowTokenLoginOnly: true }), true, 'OAuth configured, fallback deliberately kept')
  assert.equal(tokenLoginEnabled({ github: configured, allowTokenLoginOnly: false }), false, 'OAuth configured, fallback off')
  assert.equal(tokenLoginEnabled({ github: missing, allowTokenLoginOnly: false }), true, 'no OAuth: the fallback is the only path')
})

test('#1990: the App install redirect uses the web host derived from the API base', async () => {
  const cases = [
    ['https://ghe.example/api/v3', 'fledge-app', 'https://ghe.example/apps/fledge-app/installations/new?state='],
    ['https://api.github.com', 'fledge-app', 'https://github.com/apps/fledge-app/installations/new?state='],
    ['https://api.github.com', '', '/repos/new'],
  ] as const
  for (const [apiBase, slug, prefix] of cases) {
    const base = testConfig()
    const config = testConfig({ github: { ...base.github, apiBase }, githubApp: { ...base.githubApp, slug } })
    const store = new Store(':memory:')
    const built = await buildApp({ config, store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    try {
      const user = makeUser(store, { login: `install-${slug || 'none'}`, status: 'approved' })
      const response = await built.app.inject({ method: 'GET', url: '/auth/github/app/install', headers: { cookie: sessionFor(built, user).cookie } })
      assert.equal(response.statusCode, 302)
      const location = String(response.headers['location'] ?? '')
      if (slug === '') { assert.equal(location, '/repos/new'); assert.equal(flashOf(response)?.error?.text, 'GitHub App 未配置。') } else {
        assert.ok(location.startsWith(prefix), `${prefix}: ${location}`)
        const state = new URL(location).searchParams.get('state') ?? ''
        assert.match(store.getSetting(`github_app_state:${state}`) ?? '', new RegExp(`^${user.id}:`))
      }
    } finally { await built.close() }
  }
})
