import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2038: a release payload that cannot be mapped is refused instead of being
// coerced into `{id: 0, tagName: '', draft: false}` — an empty 200 must not read
// as an existing external Release or a created draft with no id or URL.

const VALID = {
  id: 88,
  tag_name: 'v1.0.0',
  name: 'v1.0.0',
  draft: true,
  prerelease: false,
  html_url: 'https://github.com/o/r/releases/88',
  target_commitish: 'main',
}

const isReleaseUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
  /release could not be mapped/.test(error.message)

const malformed: Array<[string, unknown]> = [
  ['empty object', {}],
  ['null body', null],
  ['array body', []],
  ['string id', { ...VALID, id: '88' }],
  ['zero id', { ...VALID, id: 0 }],
  ['missing html_url', { ...VALID, html_url: undefined }],
  ['empty html_url', { ...VALID, html_url: '' }],
  ['missing tag_name', { ...VALID, tag_name: undefined }],
  ['string draft', { ...VALID, draft: 'yes' }],
  ['missing prerelease', { ...VALID, prerelease: undefined }],
  ['non-string name', { ...VALID, name: 7 }],
  ['non-string target_commitish', { ...VALID, target_commitish: 7 }],
]

test('#2038 getReleaseByTag refuses an unmappable release payload', async () => {
  for (const [label, payload] of malformed) {
    const server = await startFakeServer((request, response) => {
      if ((request.url ?? '').startsWith('/repos/o/r/releases/tags/')) {
        json(response, 200, payload)
        return
      }
      json(response, 404, { message: 'Not Found' })
    })
    try {
      const client = new GithubClient('token', server.url)
      await assert.rejects(() => client.getReleaseByTag('o', 'r', 'v1.0.0'), isReleaseUnmappable, label)
    } finally {
      await server.close()
    }
  }
})

test('#2038 createRelease and updateRelease refuse unmappable release payloads', async () => {
  for (const [label, payload] of [['empty object', {}], ['missing html_url', { ...VALID, html_url: undefined }]] as Array<[string, unknown]>) {
    const server = await startFakeServer((request, response) => {
      const url = request.url ?? ''
      if (request.method === 'POST' && url === '/repos/o/r/releases') {
        json(response, 201, payload)
        return
      }
      if (request.method === 'PATCH' && url === '/repos/o/r/releases/88') {
        json(response, 200, payload)
        return
      }
      json(response, 404, { message: 'Not Found' })
    })
    try {
      const client = new GithubClient('token', server.url)
      await assert.rejects(
        () => client.createRelease('o', 'r', { tagName: 'v1.0.0', targetCommitish: 'main', name: 'v1.0.0', body: 'notes', prerelease: false }),
        isReleaseUnmappable,
        `createRelease ${label}`,
      )
      await assert.rejects(
        () => client.updateRelease('o', 'r', 88, { name: 'v1.0.0' }),
        isReleaseUnmappable,
        `updateRelease ${label}`,
      )
    } finally {
      await server.close()
    }
  }
})

test('#2038 a well-formed release still maps and a 404 is still absent', async () => {
  const server = await startFakeServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/repos/o/r/releases/tags/v1.0.0') {
      json(response, 200, VALID)
      return
    }
    if (url === '/repos/o/r/releases/tags/missing') {
      json(response, 404, { message: 'Not Found' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    assert.deepEqual(await client.getReleaseByTag('o', 'r', 'v1.0.0'), {
      id: 88,
      tagName: 'v1.0.0',
      name: 'v1.0.0',
      draft: true,
      prerelease: false,
      htmlUrl: 'https://github.com/o/r/releases/88',
      targetCommitish: 'main',
    })
    assert.equal(await client.getReleaseByTag('o', 'r', 'missing'), null)
  } finally {
    await server.close()
  }
})
