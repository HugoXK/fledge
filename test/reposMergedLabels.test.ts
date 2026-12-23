import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { startFakeServer } from './helpers.js'

// #2072: the release-window read silently dropped labels whose shape it could
// not map, so a missing `enhancement` label could make a user-visible change read
// as ordinary. A present labels field must now be an array of objects with a
// non-empty string name; a missing field still maps to no labels.

function unmappable(pattern: RegExp) {
  return (error: unknown): boolean => error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && pattern.test(error.message)
}

function mergedPage(labels: unknown) {
  return [{
    number: 7,
    title: 'Fix it',
    html_url: 'https://github.com/o/r/pull/7',
    merged_at: '2026-12-01T00:00:00Z',
    labels,
  }]
}

test('#2072 listMergedPullRequestsSince refuses malformed present labels', async () => {
  const malformed: unknown[] = [
    null,
    'enhancement',
    { name: 'enhancement' },
    [null],
    ['enhancement'],
    [{}],
    [{ name: 1 }],
    [{ name: '' }],
    [{ name: 'bug' }, null],
  ]
  for (const labels of malformed) {
    const github = await startFakeServer((request, response) => {
      if (request.url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(mergedPage(labels)))
        return
      }
      response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
    })
    try {
      await assert.rejects(
        () => new GithubClient('token', github.url).listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z'),
        unmappable(/merged pull request list page 1 could not be mapped/),
        `labels ${JSON.stringify(labels)} must refuse the page rather than drop a label`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2072 listMergedPullRequestsSince maps valid and missing labels', async () => {
  let labels: unknown = [{ name: 'bug' }, { name: 'enhancement' }]
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(mergedPage(labels)))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    const valid = await client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.deepEqual(valid.pulls.map((pull) => pull.labels), [['bug', 'enhancement']])

    labels = []
    const empty = await client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.deepEqual(empty.pulls.map((pull) => pull.labels), [[]])

    labels = undefined
    const missing = await client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.deepEqual(missing.pulls.map((pull) => pull.labels), [[]], 'a missing labels field still maps to []')
    assert.equal(valid.complete, true)
  } finally {
    await github.close()
  }
})

test('#2072 keeps the #2032 number validation', async () => {
  let body = ''
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body)
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const client = new GithubClient('token', github.url)
    for (const entry of [null, { number: '7', merged_at: '2026-12-01T00:00:00Z' }]) {
      body = JSON.stringify([entry])
      await assert.rejects(
        () => client.listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z'),
        unmappable(/merged pull request list page 1 could not be mapped/),
        `entry ${JSON.stringify(entry)} must still refuse through the number validation`,
      )
    }
  } finally {
    await github.close()
  }
})

test('#2072 keeps the merged window and number refusal unchanged', async () => {
  const github = await startFakeServer((request, response) => {
    if (request.url === '/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([
        { number: 7, merged_at: '2025-01-01T00:00:00Z', labels: [{ name: 'bug' }] },
        { number: 8, merged_at: '2026-12-01T00:00:00Z' },
      ]))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
  })
  try {
    const window = await new GithubClient('token', github.url).listMergedPullRequestsSince('o', 'r', '2026-01-01T00:00:00Z')
    assert.deepEqual(window.pulls.map((pull) => ({ number: pull.number, labels: pull.labels })), [{ number: 8, labels: [] }])
  } finally {
    await github.close()
  }
})
