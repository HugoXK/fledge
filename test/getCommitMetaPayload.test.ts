import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { collectReleaseNotes } from '../src/releases/notes.js'
import { json, startFakeServer } from './helpers.js'

const OWNER = 'o'
const NAME = 'r'
const REF = 'main'
const SHA = 'a'.repeat(40)
const DATE = '2026-12-01T00:00:00Z'

function refused(error: unknown): boolean {
  return error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && /could not be mapped/.test(error.message)
}

test('#2051: a 2xx commit body that cannot be mapped is refused, not read as a missing commit', async () => {
  let responseBody: unknown = {}
  let emptyBody = false
  const server = await startFakeServer((_request, response) => {
    if (emptyBody) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('')
      return
    }
    json(response, 200, responseBody)
  })
  try {
    const client = new GithubClient('token', server.url)
    const malformed: unknown[] = [
      {},
      null,
      { commit: { committer: { date: DATE } } },
      { sha: 123, commit: { committer: { date: DATE } } },
      { sha: '', commit: { committer: { date: DATE } } },
      { sha: SHA },
      { sha: SHA, commit: { committer: { date: 123 } } },
      { sha: SHA, commit: { committer: {} } },
      { sha: SHA, commit: { committer: { date: 'not-a-date' } } },
    ]
    for (const body of malformed) {
      responseBody = body
      emptyBody = false
      await assert.rejects(
        () => client.getCommitMeta(OWNER, NAME, REF),
        refused,
        `a 2xx body ${JSON.stringify(body)} was read as a missing commit`,
      )
    }

    emptyBody = true
    await assert.rejects(
      () => client.getCommitMeta(OWNER, NAME, REF),
      refused,
      'a 2xx empty body was read as a missing commit',
    )
  } finally {
    await server.close()
  }
})

test('#2051: legal commit metadata still maps and only 404 is a missing commit', async () => {
  let responseBody: unknown = {}
  const server = await startFakeServer((_request, response) => json(response, 200, responseBody))
  try {
    const client = new GithubClient('token', server.url)
    responseBody = { sha: SHA, commit: { committer: { date: DATE } } }
    assert.deepEqual(await client.getCommitMeta(OWNER, NAME, REF), { sha: SHA, committedAt: DATE })

    responseBody = {
      sha: SHA,
      html_url: `https://github.com/${OWNER}/${NAME}/commit/${SHA}`,
      author: { login: 'someone' },
      commit: {
        message: 'a commit',
        author: { name: 'Someone', date: DATE },
        committer: { name: 'GitHub', date: DATE },
      },
    }
    assert.deepEqual(await client.getCommitMeta(OWNER, NAME, REF), { sha: SHA, committedAt: DATE })
  } finally {
    await server.close()
  }

  const missing = await startFakeServer((_request, response) => json(response, 404, { message: 'Not Found' }))
  try {
    const client = new GithubClient('token', missing.url)
    assert.equal(await client.getCommitMeta(OWNER, NAME, REF), null)
  } finally {
    await missing.close()
  }
})

test('#2051: release notes refuse a malformed commit read instead of writing an empty pull-request window', async () => {
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.startsWith(`/repos/${OWNER}/${NAME}/compare/`)) {
      return json(response, 200, {
        status: 'ahead',
        ahead_by: 1,
        total_commits: 1,
        commits: [{ sha: SHA, html_url: `https://github.com/${OWNER}/${NAME}/commit/${SHA}`, commit: { message: 'feat: one' } }],
      })
    }
    if (url.startsWith(`/repos/${OWNER}/${NAME}/commits/`)) return json(response, 200, {})
    return json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => collectReleaseNotes(client, { owner: OWNER, name: NAME, previousTag: 'v0.4.0', targetSha: SHA }),
      refused,
      'a malformed commit read was turned into release notes without a pull-request window',
    )
  } finally {
    await server.close()
  }
})
