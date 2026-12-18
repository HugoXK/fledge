import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { sha256Hex } from '../src/lib/secrets.js'
import { loadRepoRules } from '../src/rules.js'
import { json, startFakeServer } from './helpers.js'

const OWNER = 'o'
const NAME = 'r'
const REF = 'main'
const PATH = '.fledge/rules.md'
const SHA = 'a'.repeat(40)

function refused(error: unknown): boolean {
  return error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && /could not be mapped/.test(error.message)
}

test('#2052: a file body with an unreadable content shape is refused instead of read as an empty file', async () => {
  let responseBody: unknown = {}
  const server = await startFakeServer((_request, response) => json(response, 200, responseBody))
  try {
    const client = new GithubClient('token', server.url)
    const malformed: unknown[] = [
      { type: 'file' },
      { type: 'file', content: 123, encoding: 'base64' },
      { type: 'file', content: null },
      { type: 'file', content: 'aGVsbG8=', encoding: 'gzip' },
      { type: 'file', content: 'aGVsbG8=', encoding: 'none' },
      { type: 'file', content: 'aGVsbG8=', encoding: 'base64', size: 'oops' },
      { type: 'file', content: 'aGVsbG8=', encoding: 'base64', size: -1 },
      { type: 'file', content: 'aGVsbG8=', encoding: 'base64', sha: 42 },
      { type: 'file', content: 'aGVsbG8=', encoding: 'base64', sha: '' },
    ]
    for (const body of malformed) {
      responseBody = body
      await assert.rejects(
        () => client.getContentAtRef(OWNER, NAME, PATH, REF),
        refused,
        `a file body ${JSON.stringify(body)} was read as an empty or undecoded file`,
      )
    }
  } finally {
    await server.close()
  }
})

test('#2052: legal file, empty file and directory bodies keep their shapes', async () => {
  let responseBody: unknown = {}
  const server = await startFakeServer((_request, response) => json(response, 200, responseBody))
  try {
    const client = new GithubClient('token', server.url)

    responseBody = { type: 'file', content: Buffer.from('hello\n').toString('base64'), encoding: 'base64', sha: SHA, size: 6 }
    assert.deepEqual(await client.getContentAtRef(OWNER, NAME, PATH, REF), { type: 'file', sha: SHA, size: 6, content: 'hello\n' })

    responseBody = { type: 'file', content: '', encoding: 'base64', sha: SHA, size: 0 }
    assert.deepEqual(await client.getContentAtRef(OWNER, NAME, PATH, REF), { type: 'file', sha: SHA, size: 0, content: '' })

    responseBody = { type: 'file', content: 'plain' }
    assert.deepEqual(await client.getContentAtRef(OWNER, NAME, PATH, REF), {
      type: 'file',
      sha: sha256Hex('plain'),
      size: 5,
      content: 'plain',
    })

    responseBody = { type: 'dir', sha: 'b'.repeat(40), size: 0 }
    assert.deepEqual(await client.getContentAtRef(OWNER, NAME, PATH, REF), { type: 'dir', sha: 'b'.repeat(40), size: 0, content: '' })
  } finally {
    await server.close()
  }

  const notFound = await startFakeServer((_request, response) => json(response, 404, { message: 'Not Found' }))
  try {
    const client = new GithubClient('token', notFound.url)
    assert.equal(await client.getContentAtRef(OWNER, NAME, PATH, REF), null)
  } finally {
    await notFound.close()
  }

  const listing = await startFakeServer((_request, response) => json(response, 200, []))
  try {
    const client = new GithubClient('token', listing.url)
    assert.equal(await client.getContentAtRef(OWNER, NAME, PATH, REF), null)
  } finally {
    await listing.close()
  }
})

test('#2052: reading a repository rule refuses a malformed file body instead of accepting an empty rule', async () => {
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url.startsWith(`/repos/${OWNER}/${NAME}/contents/.fledge/rules.md`)) return json(response, 200, { type: 'file' })
    return json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => loadRepoRules(client, OWNER, NAME, REF),
      refused,
      'a file body without content was accepted as a valid empty rule',
    )
  } finally {
    await server.close()
  }
})
