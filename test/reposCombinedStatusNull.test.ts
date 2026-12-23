import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { startFakeServer } from './helpers.js'

// #2070: a 200 `null` combined status reached `result.state` before the guard,
// so the merge gate's unreadable-status refusal became a raw TypeError. The
// guard now runs first; 200 null and malformed shapes share the existing refusal.

function unmappable(pattern: RegExp) {
  return (error: unknown): boolean => error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && pattern.test(error.message)
}

test('#2070 getCombinedStatus refuses a 200 null body with the existing message', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/status') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('null')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).getCombinedStatus('o', 'r', 'sha'),
      unmappable(/combined status could not be mapped; the merge gate cannot read an unreadable status as none/),
      'a 200 null must not be read as "no statuses" or escape as a TypeError',
    )
  } finally {
    await github.close()
  }
})

test('#2070 getCombinedStatus refuses malformed 200 shapes with the same message', async () => {
  let body = ''
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/status') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body)
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    for (const value of ['[]', '{}', '{"state":"success"}', '{"state":7,"statuses":[]}', '{"state":"success","statuses":"x"}', '{"state":"success","statuses":{}}']) {
      body = value
      await assert.rejects(
        () => client.getCombinedStatus('o', 'r', 'sha'),
        unmappable(/combined status could not be mapped/),
        `combined status body ${value} must refuse`,
      )
    }
  } finally {
    await github.close()
  }
})

test('#2070 getCombinedStatus still maps a valid status', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/status') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"state":"success","statuses":[{}]}')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    assert.deepEqual(
      await new GithubClient('token', github.url).getCombinedStatus('o', 'r', 'sha'),
      { state: 'success', count: 1 },
    )
  } finally {
    await github.close()
  }
})
