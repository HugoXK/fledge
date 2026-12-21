import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2043: `PUT /pulls/{n}/merge` answers a boolean `merged` and, when it merged,
// the merged commit `sha`. A malformed 2xx used to read as `{merged: false}`
// (GitHub refused the merge) or as `{merged: true}` with no sha, so this test
// pins the unmappable refusal instead.

const MERGE_PATH = '/repos/o/r/pulls/7/merge'

const isMergeUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
  /could not be mapped/.test(error.message) &&
  /refusing to read an unreadable answer as a refused merge/.test(error.message)

async function withMergeResponse(
  payload: unknown | 'EMPTY',
  run: (client: GithubClient) => Promise<void>,
): Promise<void> {
  const server = await startFakeServer((request, response) => {
    if (request.method === 'PUT' && request.url === MERGE_PATH) {
      if (payload === 'EMPTY') {
        response.writeHead(200, { 'content-type': 'application/json' }).end()
        return
      }
      json(response, 200, payload)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    await run(new GithubClient('token', server.url))
  } finally {
    await server.close()
  }
}

test('#2043 mergePullRequest refuses an unmappable 2xx merge answer', async () => {
  const malformed: Array<[string, unknown | 'EMPTY']> = [
    ['empty 200', 'EMPTY'],
    ['empty object', {}],
    ['non-boolean merged', { merged: 'yes' }],
    ['merged true without sha', { merged: true }],
    ['numeric sha', { merged: true, sha: 123 }],
    ['empty sha', { merged: true, sha: '' }],
    ['refused merge with numeric sha', { merged: false, sha: 5 }],
    ['refused merge with numeric message', { merged: false, message: 5 }],
  ]
  for (const [label, payload] of malformed) {
    await withMergeResponse(payload, async (client) => {
      await assert.rejects(
        () => client.mergePullRequest('o', 'r', 7, { sha: 'a'.repeat(40), mergeMethod: 'squash' }),
        isMergeUnmappable,
        label,
      )
    })
  }
})

test('#2043 mergePullRequest keeps legal merge answers unchanged', async () => {
  const legal: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['merged with short sha', { merged: true, sha: 'def' }, { merged: true, sha: 'def' }],
    ['refused with no fields', { merged: false }, { merged: false }],
    ['refused with message', { merged: false, message: 'not mergeable' }, { merged: false, message: 'not mergeable' }],
    ['merged with message', { merged: true, sha: 'def', message: 'ok' }, { merged: true, sha: 'def', message: 'ok' }],
  ]
  for (const [label, payload, expected] of legal) {
    await withMergeResponse(payload, async (client) => {
      assert.deepEqual(
        await client.mergePullRequest('o', 'r', 7, { sha: 'a'.repeat(40), mergeMethod: 'squash' }),
        expected,
        label,
      )
    })
  }
})

test('#2043 mergePullRequest keeps non-2xx failures as GithubError', async () => {
  const server = await startFakeServer((request, response) => {
    if (request.method === 'PUT' && request.url === MERGE_PATH) {
      json(response, 405, { message: 'Pull Request is not mergeable' })
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
  try {
    const client = new GithubClient('token', server.url)
    await assert.rejects(
      () => client.mergePullRequest('o', 'r', 7, { sha: 'a'.repeat(40) }),
      (error: unknown) => error instanceof GithubError && error.status === 405,
    )
  } finally {
    await server.close()
  }
})
