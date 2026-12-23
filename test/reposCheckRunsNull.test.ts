import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { startFakeServer } from './helpers.js'

// #2071: `listCheckRuns` dereferenced `page.data.check_runs` before the page
// guard, so a 200 null body escaped as a raw TypeError. Null and non-object
// bodies now produce `data: null`, and `collectMergeInput` raises the existing
// page-level refusal. Existing shapes keep their entry-level/page-level answers.

function unmappable(pattern: RegExp) {
  return (error: unknown): boolean => error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && pattern.test(error.message)
}

test('#2071 listCheckRuns refuses a null 200 page through the page guard', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/check-runs?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('null')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    await assert.rejects(
      () => new GithubClient('token', github.url).listCheckRuns('o', 'r', 'sha'),
      unmappable(/check run list page 1 could not be mapped/),
      'a null page must be refused by collectMergeInput, not dereferenced',
    )
  } finally {
    await github.close()
  }
})

test('#2071 listCheckRuns keeps the page-level refusal for non-object and missing arrays', async () => {
  let body = ''
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/check-runs?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body)
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    for (const value of ['[]', '{}', '{"check_runs":"not-an-array"}', '"not-an-object"', '7']) {
      body = value
      await assert.rejects(
        () => client.listCheckRuns('o', 'r', 'sha'),
        unmappable(/check run list page 1 could not be mapped/),
        `check-run page ${value} must refuse as an unmappable page`,
      )
    }
  } finally {
    await github.close()
  }
})

test('#2071 listCheckRuns keeps entry and valid behavior', async () => {
  let body = ''
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/commits/sha/check-runs?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body)
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)

    body = '{"check_runs":[null]}'
    await assert.rejects(
      () => client.listCheckRuns('o', 'r', 'sha'),
      unmappable(/check run list page 1 could not be mapped/),
      'a null run remains an entry-level refusal',
    )

    body = '{"check_runs":[]}'
    assert.deepEqual(await client.listCheckRuns('o', 'r', 'sha'), [], 'an empty run list is a valid answer')

    body = '{"check_runs":[{"name":"ci-ok","status":"completed","conclusion":"success"}]}'
    assert.deepEqual(await client.listCheckRuns('o', 'r', 'sha'), [
      { name: 'ci-ok', status: 'completed', conclusion: 'success' },
    ])
  } finally {
    await github.close()
  }
})
