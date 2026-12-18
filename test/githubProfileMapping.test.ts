import test from 'node:test'
import assert from 'node:assert/strict'
import type http from 'node:http'
import { buildApp } from '../src/app.js'
import { GithubOAuth } from '../src/auth/github.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { log } from '../src/lib/log.js'
import { MemoryMailer, json, startFakeServer, testConfig } from './helpers.js'

type Reply = { status?: number; json?: unknown; raw?: string; contentType?: string }

function send(response: http.ServerResponse, reply: Reply): void {
  if (reply.raw !== undefined) {
    response.writeHead(reply.status ?? 200, { 'content-type': reply.contentType ?? 'application/json' })
    response.end(reply.raw)
    return
  }
  json(response, reply.status ?? 200, reply.json)
}

interface Capture {
  user: Reply
  emails: Reply
  emailsCalls: number
  url: string
  close: () => Promise<void>
  oauth: GithubOAuth
}

async function withProfileServer(initialUser: Reply, initialEmails: Reply): Promise<Capture> {
  const capture: Capture = {
    user: initialUser,
    emails: initialEmails,
    emailsCalls: 0,
    url: '',
    close: async () => {},
    oauth: undefined as unknown as GithubOAuth,
  }
  const server = await startFakeServer((request, response) => {
    if (request.method === 'POST' && request.url === '/login/oauth/access_token') {
      json(response, 200, { access_token: 'tok', token_type: 'bearer', scope: 'read:user' })
      return
    }
    if (request.url === '/user') {
      send(response, capture.user)
      return
    }
    if (request.url === '/user/emails') {
      capture.emailsCalls += 1
      send(response, capture.emails)
      return
    }
    response.writeHead(404)
    response.end()
  })
  const base = testConfig()
  capture.oauth = new GithubOAuth(testConfig({
    github: { ...base.github, apiBase: server.url, oauthTokenUrl: `${server.url}/login/oauth/access_token` },
  }))
  capture.url = server.url
  capture.close = server.close
  return capture
}

const VALID_USER = { id: 4242, login: 'alice', name: 'Alice', email: 'alice@example.com', avatar_url: 'https://avatars.example/alice' }
const NO_EMAIL_USER = { ...VALID_USER, email: null }

function controlledMappingError(error: unknown): boolean {
  return error instanceof Error
    && !(error instanceof SyntaxError)
    && !(error instanceof TypeError)
    && /could not be mapped/.test(error.message)
}

test('#2057: non-JSON 2xx /user bodies are refused with a controlled parse error', async () => {
  const capture = await withProfileServer({ raw: '' }, { json: [] })
  try {
    for (const raw of ['', '<!doctype html><html><body>proxy page</body></html>', '{"id":1,"login":', 'error']) {
      capture.user = { raw, contentType: raw.startsWith('<') ? 'text/html' : 'application/json' }
      await assert.rejects(
        () => capture.oauth.profile('tok'),
        (error: unknown) => error instanceof Error
          && !(error instanceof SyntaxError)
          && /could not be parsed/.test(error.message)
          && !error.message.includes('<html>'),
        `body ${JSON.stringify(raw)} did not produce a controlled parse refusal`,
      )
    }
  } finally {
    await capture.close()
  }
})

test('#2057: a non-JSON /user/emails body logs a controlled error and keeps the fallback email', async () => {
  const capture = await withProfileServer({ json: NO_EMAIL_USER }, { raw: '<html><body>proxy</body></html>', contentType: 'text/html' })
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const originalWarn = log.warn
  log.warn = (message, fields) => {
    warnings.push({ message, fields })
  }
  try {
    const profile = await capture.oauth.profile('tok')
    assert.equal(profile.email, null)
    assert.equal(profile.login, 'alice')
    const warning = warnings.find((entry) => entry.message === 'github email lookup failed')
    assert.ok(warning, 'the email lookup failure was not logged')
    const errorText = String(warning.fields?.error)
    assert.match(errorText, /could not be parsed/)
    assert.equal(errorText.includes('<html>'), false, 'the logged error carried the response fragment')
    assert.equal(errorText.startsWith('SyntaxError'), false, 'the logged error stayed a raw SyntaxError')
  } finally {
    log.warn = originalWarn
    await capture.close()
  }
})

test('#2058: malformed /user payloads are refused instead of returning a half profile', async () => {
  const capture = await withProfileServer({ json: {} }, { json: [] })
  try {
    const bodies: unknown[] = [
      {},
      null,
      [],
      { id: '7', login: 7, name: 42, email: 42, avatar_url: 9 },
      { id: 4242, name: 'Alice', email: null, avatar_url: null },
      { id: 4242, login: '', name: 'Alice', email: null, avatar_url: null },
      { id: 0, login: 'alice', name: 'Alice', email: null, avatar_url: null },
      { id: 1.5, login: 'alice', name: 'Alice', email: null, avatar_url: null },
      { id: 4242, login: 'alice', name: 42, email: null, avatar_url: null },
      { id: 4242, login: 'alice', name: 'Alice', email: 42, avatar_url: null },
      { id: 4242, login: 'alice', name: 'Alice', email: null, avatar_url: 9 },
    ]
    for (const body of bodies) {
      capture.user = { json: body }
      capture.emailsCalls = 0
      await assert.rejects(
        () => capture.oauth.profile('tok'),
        controlledMappingError,
        `payload ${JSON.stringify(body)} was accepted or rejected with an uncontrolled error`,
      )
      assert.equal(capture.emailsCalls, 0, `payload ${JSON.stringify(body)} still queried /user/emails`)
    }
  } finally {
    await capture.close()
  }
})

test('#2058: a malformed /user response maps to 401 on token login and 400 on the OAuth callback', async () => {
  const capture = await withProfileServer({ json: {} }, { json: [] })
  const base = testConfig()
  const config = testConfig({
    github: { ...base.github, apiBase: capture.url, oauthTokenUrl: `${capture.url}/login/oauth/access_token` },
  })
  const built = await buildApp({
    config,
    store: new Store(':memory:'),
    mailer: new MemoryMailer(),
    runner: new MockRunner(),
    startScheduler: false,
  })
  try {
    const tokenLogin = await built.app.inject({
      method: 'POST',
      url: '/auth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'token=test-token',
    })
    assert.equal(tokenLogin.statusCode, 401, `POST /auth/token answered ${tokenLogin.statusCode} for an unmappable /user`)

    const start = await built.app.inject({ method: 'GET', url: '/auth/github' })
    assert.equal(start.statusCode, 302)
    const state = new URL(String(start.headers.location)).searchParams.get('state') ?? ''
    const setCookie = start.headers['set-cookie']
    const lines = setCookie === undefined ? [] : (Array.isArray(setCookie) ? setCookie : [setCookie]).map(String)
    const binding = lines.find((line) => line.startsWith('fledge_oauth_state='))
    assert.ok(binding !== undefined && state !== '')
    const callback = await built.app.inject({
      method: 'GET',
      url: `/auth/github/callback?code=abc&state=${state}`,
      headers: { cookie: binding.split(';')[0]! },
    })
    assert.equal(callback.statusCode, 400, `OAuth callback answered ${callback.statusCode} for an unmappable /user`)
  } finally {
    await built.close()
    await capture.close()
  }
})

test('#2057/#2058: valid profile and email-lookup behavior is preserved', async () => {
  const capture = await withProfileServer({ json: VALID_USER }, { json: [] })
  try {
    const profile = await capture.oauth.profile('tok')
    assert.deepEqual(profile, {
      id: 4242,
      login: 'alice',
      name: 'Alice',
      email: 'alice@example.com',
      avatarUrl: 'https://avatars.example/alice',
    })
    assert.equal(capture.emailsCalls, 0, 'a profile with an email still queried /user/emails')

    capture.user = { json: NO_EMAIL_USER }
    capture.emailsCalls = 0
    capture.emails = { json: [{ email: 'alice@example.com', primary: true, verified: true, visibility: 'public' }] }
    const lookedUp = await capture.oauth.profile('tok')
    assert.equal(lookedUp.email, 'alice@example.com')
    assert.equal(capture.emailsCalls, 1)

    capture.user = { status: 404, json: { message: 'Not Found' } }
    await assert.rejects(
      () => capture.oauth.profile('tok'),
      (error: unknown) => error instanceof Error && error.message.startsWith('GitHub 404:'),
    )
  } finally {
    await capture.close()
  }
})

test('#2059: malformed /user/emails payloads never produce an email and log a controlled error', async () => {
  const capture = await withProfileServer({ json: NO_EMAIL_USER }, { json: [] })
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const originalWarn = log.warn
  log.warn = (message, fields) => {
    warnings.push({ message, fields })
  }
  try {
    const bodies: unknown[] = [
      {},
      [null],
      [{ email: 42, primary: true, verified: 'false' }],
      [{ email: 'x@example.test', primary: false, verified: 1 }],
      [{ email: 'y@example.test', primary: 'false', verified: true }],
      [{ email: '', primary: true, verified: true }],
    ]
    for (const body of bodies) {
      capture.user = { json: NO_EMAIL_USER }
      capture.emails = { json: body }
      warnings.length = 0
      const profile = await capture.oauth.profile('tok')
      assert.equal(profile.email, null, `payload ${JSON.stringify(body)} produced ${JSON.stringify(profile.email)}`)
      const warning = warnings.find((entry) => entry.message === 'github email lookup failed')
      assert.ok(warning, `payload ${JSON.stringify(body)} did not log an email lookup failure`)
      const errorText = String(warning.fields?.error)
      assert.match(errorText, /could not be mapped|malformed email list/)
      assert.equal(errorText.startsWith('TypeError'), false, 'the logged error stayed a raw TypeError')
    }
  } finally {
    log.warn = originalWarn
    await capture.close()
  }
})

test('#2059: valid email selection is preserved', async () => {
  const capture = await withProfileServer({ json: NO_EMAIL_USER }, { json: [] })
  try {
    const cases: Array<{ body: unknown; expected: string | null }> = [
      { body: [{ email: 'alice@example.com', primary: true, verified: true }], expected: 'alice@example.com' },
      { body: [{ email: 'verified@example.com', primary: false, verified: true }], expected: 'verified@example.com' },
      {
        body: [
          { email: 'primary-unverified@example.com', primary: true, verified: false },
          { email: 'second@example.com', primary: false, verified: true },
        ],
        expected: 'second@example.com',
      },
      { body: [], expected: null },
      {
        body: [{ email: 'extra@example.com', primary: true, verified: true, visibility: 'private', source: 'profile' }],
        expected: 'extra@example.com',
      },
    ]
    for (const entry of cases) {
      capture.emails = { json: entry.body }
      const profile = await capture.oauth.profile('tok')
      assert.equal(profile.email, entry.expected, `payload ${JSON.stringify(entry.body)} selected the wrong email`)
    }
  } finally {
    await capture.close()
  }
})
