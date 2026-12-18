import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { createAnnotatedTag } from '../src/releases/release.js'
import { json, startFakeServer } from './helpers.js'

// #2045: tag writes must validate their 2xx bodies. An empty or misshapen tag
// object response cannot be reported as a created tag, and a ref response that
// names another ref cannot be accepted as the requested one. A malformed body
// is an unmappable 500, never a `tag_exists` refusal or a silent success.

type Reply = { status?: number; body?: unknown; empty?: boolean }

function reply(response: Parameters<typeof json>[0], value: Reply, okStatus: number): void {
  if (value.empty === true) {
    response.writeHead(okStatus, { 'content-length': '0' }).end()
    return
  }
  json(response, value.status ?? okStatus, value.body)
}

async function tagServer(state: { tag: Reply; ref: Reply; refCalls?: number }) {
  return startFakeServer((request, response) => {
    if (request.method === 'POST' && request.url === '/repos/o/r/git/tags') {
      reply(response, state.tag, 201)
      return
    }
    if (request.method === 'POST' && request.url === '/repos/o/r/git/refs') {
      if (state.refCalls !== undefined) state.refCalls += 1
      reply(response, state.ref, 201)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

const isUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' && /could not be mapped/.test(error.message)

const plan = {
  ok: true as const,
  version: 'v1.5.0',
  tagName: 'v1.5.0',
  targetSha: 'a'.repeat(40),
  prerelease: false,
  previousTag: null,
  commitsAfter: null,
  message: 'release v1.5.0',
}

test('#2045: malformed createAnnotatedTag 2xx responses reject with unmappable', async () => {
  for (const [label, tag] of [
    ['empty 201', { empty: true }],
    ['empty object', { body: {} }],
    ['numeric sha', { body: { sha: 123 } }],
    ['empty sha', { body: { sha: '' } }],
  ] as Array<[string, Reply]>) {
    const server = await tagServer({ tag, ref: { body: { ref: 'refs/tags/v1.5.0' } } })
    try {
      await assert.rejects(
        () => new GithubClient('token', server.url).createAnnotatedTag('o', 'r', { tag: 'v1.5.0', message: 'm', target: 'a'.repeat(40) }),
        isUnmappable,
        label,
      )
    } finally {
      await server.close()
    }
  }
  const valid = await tagServer({ tag: { body: { sha: 'e'.repeat(40) } }, ref: { body: { ref: 'refs/tags/v1.5.0' } } })
  try {
    assert.deepEqual(await new GithubClient('token', valid.url).createAnnotatedTag('o', 'r', { tag: 'v1.5.0', message: 'm', target: 'a'.repeat(40) }), { sha: 'e'.repeat(40) })
  } finally {
    await valid.close()
  }
})

test('#2045: malformed createTagRef 2xx responses reject with GithubError, not {ok:false}', async () => {
  for (const [label, ref] of [
    ['empty 201', { empty: true }],
    ['empty object', { body: {} }],
    ['wrong ref', { body: { ref: 'refs/tags/other' } }],
    ['numeric ref', { body: { ref: 123 } }],
  ] as Array<[string, Reply]>) {
    const server = await tagServer({ tag: { body: { sha: 'e'.repeat(40) } }, ref })
    try {
      await assert.rejects(
        () => new GithubClient('token', server.url).createTagRef('o', 'r', { ref: 'refs/tags/v1.5.0', sha: 'e'.repeat(40) }),
        isUnmappable,
        label,
      )
    } finally {
      await server.close()
    }
  }

  const valid = await tagServer({ tag: { body: { sha: 'e'.repeat(40) } }, ref: { body: { ref: 'refs/tags/v1.5.0' } } })
  try {
    assert.deepEqual(await new GithubClient('token', valid.url).createTagRef('o', 'r', { ref: 'refs/tags/v1.5.0', sha: 'e'.repeat(40) }), { ok: true })
  } finally {
    await valid.close()
  }

  const refused = await tagServer({ tag: { body: { sha: 'e'.repeat(40) } }, ref: { status: 422, body: { message: 'Reference already exists' } } })
  try {
    assert.deepEqual(await new GithubClient('token', refused.url).createTagRef('o', 'r', { ref: 'refs/tags/v1.5.0', sha: 'e'.repeat(40) }), { ok: false, status: 422, message: 'Reference already exists' })
  } finally {
    await refused.close()
  }
})

test('#2045: the release path refuses malformed tag writes before or instead of reporting success', async () => {
  const tagCalls: number[] = []
  const state = { tag: { body: {} } as Reply, ref: { status: 422, body: { message: 'Reference already exists' } } as Reply, refCalls: 0 }
  const server = await startFakeServer((request, response) => {
    if (request.method === 'POST' && request.url === '/repos/o/r/git/tags') {
      tagCalls.push(1)
      reply(response, state.tag, 201)
      return
    }
    if (request.method === 'POST' && request.url === '/repos/o/r/git/refs') {
      state.refCalls += 1
      reply(response, state.ref, 201)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => createAnnotatedTag(client, { owner: 'o', name: 'r', plan }),
      isUnmappable,
      'a tags {} response rejects instead of mapping to tag_exists through the ref write',
    )
    assert.equal(tagCalls.length, 1)
    assert.equal(state.refCalls, 0, 'no ref may be written after an unmappable tag object')

    state.tag = { body: { sha: 'e'.repeat(40) } }
    state.ref = { body: {} }
    state.refCalls = 0
    await assert.rejects(
      () => createAnnotatedTag(client, { owner: 'o', name: 'r', plan }),
      isUnmappable,
      'a ref {} response rejects instead of returning ok:true',
    )

    state.ref = { body: { ref: 'refs/tags/other' } }
    state.refCalls = 0
    await assert.rejects(
      () => createAnnotatedTag(client, { owner: 'o', name: 'r', plan }),
      isUnmappable,
      'a ref naming another tag rejects instead of returning ok:true',
    )
  } finally {
    await server.close()
  }
})
