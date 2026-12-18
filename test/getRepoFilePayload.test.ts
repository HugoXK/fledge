import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2042: a 2xx contents response that is not a readable file object must be
// refused as unmappable, not read as a missing file (null) or crash with a
// raw TypeError. 404 and a directory array keep their null meaning.

type Reply = { status?: number; body?: unknown; empty?: boolean }

async function contentsServer(replies: Record<string, Reply>) {
  return startFakeServer((request, response) => {
    const url = request.url ?? ''
    const key = Object.keys(replies).find((prefix) => url.startsWith(prefix))
    if (key === undefined) {
      json(response, 404, { message: 'Not Found' })
      return
    }
    const reply = replies[key]!
    if (reply.empty === true) {
      response.writeHead(200, { 'content-length': '0' }).end()
      return
    }
    json(response, reply.status ?? 200, reply.body)
  })
}

const filePath = '.github/workflows/release.yml'

async function assertUnmappable(reply: Reply, label: string): Promise<void> {
  const server = await contentsServer({ '/repos/o/r/contents/': reply })
  try {
    await assert.rejects(
      () => new GithubClient('token', server.url).getRepoFile('o', 'r', filePath, 'main'),
      (error: unknown) => error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' && /could not be mapped/.test(error.message),
      label,
    )
  } finally {
    await server.close()
  }
}

test('#2042: unreadable 200 contents bodies reject with GithubError(500, unmappable)', async () => {
  await assertUnmappable({ empty: true }, 'empty 200 body')
  await assertUnmappable({ body: {} }, 'empty object')
  await assertUnmappable({ body: null }, 'null body')
  await assertUnmappable({ body: { content: 123 } }, 'non-string content')
  await assertUnmappable({ body: { type: 'dir', content: 'x' } }, 'directory type in an object')
  await assertUnmappable({ body: { content: null } }, 'null content')
})

test('#2042: valid contents bodies and existing null meanings stay unchanged', async () => {
  const encoded = Buffer.from('name: release\n').toString('base64')
  const server = await contentsServer({
    '/repos/o/r/contents/full.yml': { body: { type: 'file', sha: 'a'.repeat(40), size: 5, content: encoded, encoding: 'base64' } },
    '/repos/o/r/contents/only-content.yml': { body: { content: encoded } },
    '/repos/o/r/contents/empty.yml': { body: { encoding: 'base64', content: '' } },
    '/repos/o/r/contents/none.yml': { body: { encoding: 'none', size: 0, content: '' } },
    '/repos/o/r/contents/dir': { body: [{}] },
  })
  try {
    const client = new GithubClient('token', server.url)
    assert.equal(await client.getRepoFile('o', 'r', 'full.yml', 'main'), 'name: release\n')
    assert.equal(await client.getRepoFile('o', 'r', 'only-content.yml', 'main'), 'name: release\n')
    assert.equal(await client.getRepoFile('o', 'r', 'empty.yml', 'main'), '')
    assert.equal(await client.getRepoFile('o', 'r', 'none.yml', 'main'), '')
    assert.equal(await client.getRepoFile('o', 'r', 'dir', 'main'), null, 'a directory array still maps to null')
    assert.equal(await client.getRepoFile('o', 'r', 'gone.yml', 'main'), null, '404 keeps its null meaning')
  } finally {
    await server.close()
  }
})
