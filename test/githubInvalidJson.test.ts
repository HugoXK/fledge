import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

const OWNER = 'o'
const NAME = 'r'

function refused(error: unknown): boolean {
  return error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && /could not be (mapped|parsed)/.test(error.message)
}

test('#2054: a non-empty 2xx body that is not JSON is refused as an unreadable read', async () => {
  let rawBody = ''
  const server = await startFakeServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(rawBody)
  })
  try {
    const client = new GithubClient('token', server.url)
    for (const body of ['<!doctype html><html><body>proxy page</body></html>', '{"full_name":', 'error']) {
      rawBody = body
      await assert.rejects(
        () => client.getRepo(OWNER, NAME),
        refused,
        `body ${JSON.stringify(body)} produced a raw parse error instead of a named refusal`,
      )
    }
  } finally {
    await server.close()
  }
})

test('#2054: the shared transport refuses invalid JSON for other reads and writes too', async () => {
  let rawBody = ''
  const server = await startFakeServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(rawBody)
  })
  try {
    const client = new GithubClient('token', server.url)

    rawBody = '<html>proxy page</html>'
    await assert.rejects(() => client.getBranch(OWNER, NAME, 'main'), refused)

    rawBody = '{"full_name":'
    await assert.rejects(() => client.comment(OWNER, NAME, 7, 'a comment'), refused)
  } finally {
    await server.close()
  }
})

test('#2054: legal JSON objects, arrays and null still parse', async () => {
  let responseBody: unknown = {}
  const server = await startFakeServer((_request, response) => json(response, 200, responseBody))
  try {
    const client = new GithubClient('token', server.url)

    responseBody = {
      owner: { login: OWNER },
      name: NAME,
      full_name: `${OWNER}/${NAME}`,
      default_branch: 'main',
      private: false,
      html_url: `https://github.com/${OWNER}/${NAME}`,
      fork: false,
      parent: null,
      permissions: { push: true },
    }
    const repo = await client.getRepo(OWNER, NAME)
    assert.equal(repo.fullName, `${OWNER}/${NAME}`)
    assert.equal(repo.defaultBranch, 'main')

    responseBody = []
    assert.deepEqual(await client.listTags(OWNER, NAME), [])

    responseBody = null
    await assert.doesNotReject(() => client.comment(OWNER, NAME, 7, 'a comment'))
  } finally {
    await server.close()
  }
})

test('#2054: an empty 200 body still keeps the existing {} behavior', async () => {
  const server = await startFakeServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('')
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.doesNotReject(() => client.comment(OWNER, NAME, 7, 'a comment'))
  } finally {
    await server.close()
  }
})

test('#2054: a 4xx body still throws its original GithubError status and message', async () => {
  const server = await startFakeServer((_request, response) => json(response, 404, { message: 'Not Found' }))
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getRepo(OWNER, NAME),
      (error: unknown) => error instanceof GithubError && error.status === 404 && error.message === 'Not Found',
    )
  } finally {
    await server.close()
  }
})

test('#2054: a 502 still retries before a later valid 2xx maps', async () => {
  let hits = 0
  const sha = 'a'.repeat(40)
  const server = await startFakeServer((_request, response) => {
    hits += 1
    if (hits === 1) {
      json(response, 502, { message: 'Bad Gateway' }, { 'retry-after': '0.001' })
      return
    }
    json(response, 200, { name: 'main', commit: { sha } })
  })
  try {
    const client = new GithubClient('token', server.url)
    assert.deepEqual(await client.getBranch(OWNER, NAME, 'main'), { name: 'main', sha })
    assert.equal(hits, 2, 'the 502 was not retried')
  } finally {
    await server.close()
  }
})

test('#2054: a 501 that survives all retries still surfaces its HTTP status', async () => {
  let hits = 0
  const server = await startFakeServer((_request, response) => {
    hits += 1
    json(response, 501, { message: 'Not Implemented' }, { 'retry-after': '0.001' })
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getBranch(OWNER, NAME, 'main'),
      (error: unknown) => error instanceof GithubError && error.status === 501 && error.message === 'Not Implemented',
    )
    assert.equal(hits, 3, 'a GET 501 must keep the existing three-attempt retry')
  } finally {
    await server.close()
  }
})

test('#2054: the refusal does not echo the unreadable body', async () => {
  const server = await startFakeServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><title>secret-proxy-marker</title>')
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.getRepo(OWNER, NAME),
      (error: unknown) => error instanceof GithubError
        && error.status === 500
        && error.reason === 'unmappable'
        && !/doctype|secret-proxy-marker/.test(error.message),
    )
  } finally {
    await server.close()
  }
})
