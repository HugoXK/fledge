import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { startFakeServer } from './helpers.js'

// #2069: a 200 `null` branch body reached `data.name` before the mapping guard,
// so a malformed read surfaced as a raw TypeError. The guard now runs first and
// keeps the existing unmappable message for every unreadable shape.

function unmappable(pattern: RegExp) {
  return (error: unknown): boolean => error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && pattern.test(error.message)
}

test('#2069 getBranch maps a 200 null body to the existing unmappable refusal', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/branches/main') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('null')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).getBranch('o', 'r', 'main'),
      unmappable(/branch main could not be mapped/),
      'a 200 null must not dereference before the branch mapping guard',
    )
  } finally {
    await github.close()
  }
})

test('#2069 getBranch refuses every unreadable 200 shape with the same message', async () => {
  let body = ''
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/branches/main') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body)
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    for (const value of ['{}', '[]', '{"name":"main"}', '{"name":"main","commit":null}', '"main"']) {
      body = value
      await assert.rejects(
        () => client.getBranch('o', 'r', 'main'),
        unmappable(/branch main could not be mapped; a branch read must name its commit/),
        `branch body ${value} must refuse with the mapping message`,
      )
    }
  } finally {
    await github.close()
  }
})

test('#2069 getBranch still returns null for 404 and maps a valid branch', async () => {
  let missing = true
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/branches/main') {
      if (missing) response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
      else response.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"main","commit":{"sha":"abc123"}}')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    assert.equal(await client.getBranch('o', 'r', 'main'), null, '404 still means the branch is absent')
    missing = false
    assert.deepEqual(await client.getBranch('o', 'r', 'main'), { name: 'main', sha: 'abc123' })
  } finally {
    await github.close()
  }
})
