import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubOAuth } from '../src/auth/github.js'
import { startFakeServer, testConfig } from './helpers.js'

async function withTokenServer(
  run: (oauth: GithubOAuth, setResponse: (status: number, body: string) => void) => Promise<void>,
): Promise<void> {
  let status = 200
  let rawBody = ''
  const server = await startFakeServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(rawBody)
  })
  try {
    const base = testConfig()
    const oauth = new GithubOAuth(testConfig({
      github: { ...base.github, oauthTokenUrl: `${server.url}/login/oauth/access_token` },
    }))
    await run(oauth, (nextStatus, nextBody) => {
      status = nextStatus
      rawBody = nextBody
    })
  } finally {
    await server.close()
  }
}

test('#2055: non-JSON 2xx OAuth token bodies are refused with a controlled parse error', async () => {
  await withTokenServer(async (oauth, setResponse) => {
    for (const body of ['', '<!doctype html><html><body>proxy page</body></html>', '{"access_token":', 'error']) {
      setResponse(200, body)
      await assert.rejects(
        () => oauth.exchangeCode('code'),
        (error: unknown) => error instanceof Error
          && !(error instanceof SyntaxError)
          && /could not be parsed/.test(error.message)
          && !error.message.includes('<html>'),
        `body ${JSON.stringify(body)} did not produce a controlled parse refusal`,
      )
    }
  })
})

test('#2055/#2056: valid token exchange and non-2xx failure behavior are preserved', async () => {
  await withTokenServer(async (oauth, setResponse) => {
    setResponse(200, '{"access_token":"tok","scope":"read:user"}')
    assert.deepEqual(await oauth.exchangeCode('code'), { token: 'tok', scopes: 'read:user' })

    setResponse(200, '{"access_token":"tok"}')
    assert.deepEqual(await oauth.exchangeCode('code'), { token: 'tok', scopes: '' })

    setResponse(200, '{"access_token":"tok","scope":null}')
    assert.deepEqual(await oauth.exchangeCode('code'), { token: 'tok', scopes: '' })

    setResponse(500, '{"error":"server_error"}')
    await assert.rejects(
      () => oauth.exchangeCode('code'),
      (error: unknown) => error instanceof Error && error.message === 'GitHub OAuth exchange failed: 500',
    )
  })
})

test('#2056: malformed OAuth token payloads are refused instead of accepted', async () => {
  await withTokenServer(async (oauth, setResponse) => {
    const bodies = [
      '{"access_token":""}',
      '{"access_token":null}',
      '{"access_token":123}',
      '{"access_token":{}}',
      '{"scope":"read:user"}',
      '{"access_token":"tok","scope":42}',
      '{"error":42}',
      '{"access_token":"tok","error_description":42}',
      'null',
      '[]',
      '"ok"',
      '7',
    ]
    for (const body of bodies) {
      setResponse(200, body)
      await assert.rejects(
        () => oauth.exchangeCode('code'),
        (error: unknown) => error instanceof Error
          && !(error instanceof SyntaxError)
          && !(error instanceof TypeError)
          && /could not be mapped|invalid OAuth token response/.test(error.message),
        `body ${body} was accepted or rejected with an uncontrolled error`,
      )
    }
  })
})

test('#2056: an OAuth error response still rejects through the existing error branch', async () => {
  await withTokenServer(async (oauth, setResponse) => {
    setResponse(200, '{"error":"bad_verification_code","error_description":"The code passed is incorrect."}')
    await assert.rejects(
      () => oauth.exchangeCode('code'),
      (error: unknown) => error instanceof Error
        && /bad_verification_code/.test(error.message)
        && !(error instanceof SyntaxError)
        && !(error instanceof TypeError),
    )
  })
})
