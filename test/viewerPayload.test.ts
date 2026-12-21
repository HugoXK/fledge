import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError, prepareRepo } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2037: `/user` is the identity every owner comparison and repo call names.
// A 200 that does not carry a string `login` and a positive safe integer `id`
// must fail as an unmappable identity, not resolve undefined fields into a raw
// TypeError on `viewer.login.toLowerCase()`.

const isViewerUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
  /viewer identity could not be mapped/.test(error.message)

test('#2037 getViewer refuses an unmappable /user payload', async () => {
  const malformed: Array<[string, unknown]> = [
    ['empty object', {}],
    ['null body', null],
    ['numeric login', { login: 7, id: 1 }],
    ['string id', { login: 'HugoXK', id: '1' }],
    ['empty login', { login: '', id: 1 }],
    ['zero id', { login: 'HugoXK', id: 0 }],
    ['fractional id', { login: 'HugoXK', id: 1.5 }],
  ]
  for (const [label, payload] of malformed) {
    const server = await startFakeServer((request, response) => {
      if ((request.url ?? '') === '/user') {
        json(response, 200, payload)
        return
      }
      json(response, 404, { message: 'Not Found' })
    })
    try {
      const client = new GithubClient('token', server.url)
      await assert.rejects(() => client.getViewer(), isViewerUnmappable, label)
    } finally {
      await server.close()
    }
  }
})

test('#2037 prepareRepo rejects an unmappable /user as GithubError rather than TypeError', async () => {
  const server = await startFakeServer((request, response) => {
    if ((request.url ?? '') === '/user') {
      json(response, 200, {})
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    await assert.rejects(
      () => prepareRepo('token', 'HugoXK', 'OwnRepo', 'HugoXK', server.url),
      (error: unknown) => isViewerUnmappable(error) && !(error instanceof TypeError),
      'prepareRepo must surface the unmappable identity error',
    )
  } finally {
    await server.close()
  }
})

test('#2037 getViewer returns the well-formed identity unchanged', async () => {
  const server = await startFakeServer((request, response) => {
    if ((request.url ?? '') === '/user') {
      json(response, 200, { login: 'HugoXK', id: 1 })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    assert.deepEqual(await client.getViewer(), { login: 'HugoXK', id: 1 })
  } finally {
    await server.close()
  }
})
