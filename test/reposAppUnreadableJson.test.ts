import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GithubApp } from '../src/repos/app.js'
import { GithubError } from '../src/repos/github.js'
import { json, startFakeServer, testConfig } from './helpers.js'

// #2068: the App-JWT transport parsed a non-empty 2xx body with a bare
// `JSON.parse`, so an HTML proxy page or a truncated body escaped as a raw
// SyntaxError. The transport now refuses the unreadable body as `unmappable`,
// while valid JSON, the empty 200, 404 handling and retries keep their answers.

const dir = mkdtempSync(join(tmpdir(), 'fledge-app-json-'))
const keyPath = join(dir, 'app.pem')
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
writeFileSync(keyPath, privateKey)

after(() => {
  rmSync(dir, { recursive: true, force: true })
})

function appFor(apiBase: string): GithubApp {
  const config = testConfig()
  return new GithubApp(testConfig({
    github: { ...config.github, apiBase },
    githubApp: { id: '1', slug: 'fledge-platform', privateKeyPath: keyPath, webhookSecret: 'secret', useUserToken: false },
  }))
}

async function withApp(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (app: GithubApp) => Promise<void>,
): Promise<void> {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/rate_limit') {
      response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() }).end('{}')
      return
    }
    handler(request, response)
  })
  try {
    const app = appFor(github.url)
    await app.measureSkew()
    await run(app)
  } finally {
    await github.close()
  }
}

function unreadable(error: unknown): boolean {
  return error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && /could not be (mapped|parsed)/.test(error.message)
    && !/<html>/.test(error.message)
}

test('#2068 listInstallations refuses a 2xx HTML body as an unmappable JSON read', async () => {
  await withApp((request, response) => {
    if (request.url === '/app/installations?per_page=100') {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>proxy error</body></html>')
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    await assert.rejects(
      () => app.listInstallations(),
      (error: unknown) => unreadable(error),
      'an HTML 2xx must not escape as a native SyntaxError or include the body',
    )
  })
})

test('#2068 listInstallations refuses a truncated 2xx JSON body', async () => {
  await withApp((request, response) => {
    if (request.url === '/app/installations?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('[{"id":1')
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    await assert.rejects(
      () => app.listInstallations(),
      (error: unknown) => unreadable(error) && /could not be parsed/.test((error as GithubError).message),
      'a truncated 2xx must be refused as an unreadable JSON response',
    )
  })
})

test('#2068 getApp refuses a truncated 2xx JSON body', async () => {
  await withApp((request, response) => {
    if (request.url === '/app') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"id":1,"slug":"fledge-platform"')
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    await assert.rejects(
      () => app.getApp(),
      (error: unknown) => unreadable(error),
      'the App read must not escape with a parse SyntaxError',
    )
  })
})

test('#2068 installationToken refuses a POST 2xx HTML body', async () => {
  await withApp((request, response) => {
    if (request.method === 'POST' && request.url === '/app/installations/7/access_tokens') {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<html>token page</html>')
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    await assert.rejects(
      () => app.installationToken(7),
      (error: unknown) => unreadable(error),
      'a POST token read needs the same JSON boundary as a GET read',
    )
  })
})

test('#2068 keeps valid, empty, 404 and literal-null 2xx responses unchanged', async () => {
  let appBody = '{"id":1,"slug":"fledge-platform","name":"Fledge"}'
  await withApp((request, response) => {
    if (request.url === '/app') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(appBody)
      return
    }
    if (request.url === '/app/installations?per_page=100') {
      json(response, 200, [{ id: 7, account: { login: 'octocat', type: 'User' }, repository_selection: 'all' }])
      return
    }
    if (request.url === '/app/installations/1') {
      json(response, 404, { message: 'Not Found' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    assert.deepEqual(await app.getApp(), { id: 1, slug: 'fledge-platform', name: 'Fledge' })
    assert.deepEqual(await app.listInstallations(), [{
      id: 7,
      account: { login: 'octocat', type: 'User' },
      repositorySelection: 'all',
    }])

    appBody = ''
    assert.deepEqual(await app.getApp(), {}, 'an empty 200 still maps to {}')

    appBody = 'null'
    await assert.rejects(
      () => app.getApp(),
      (error: unknown) => !(error instanceof GithubError) && error instanceof Error && /GitHub App 不可用/.test(error.message),
      'literal null remains a valid JSON payload, not a parse refusal',
    )

    assert.equal(await app.getInstallation(1), null, 'an allowed 404 still maps to null')
  })
})

test('#2068 still retries an allowed GET 500 three times and then throws GithubError', async () => {
  let attempts = 0
  await withApp((request, response) => {
    if (request.url === '/app') {
      attempts += 1
      json(response, 500, { message: 'temporary upstream failure' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  }, async (app) => {
    await assert.rejects(
      () => app.getApp(),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason !== 'unmappable' && /temporary upstream failure/.test(error.message),
      'a persistent 500 still ends in the transport error after the existing retry budget',
    )
    assert.equal(attempts, 3, 'the retry count is unchanged')
  })
})
