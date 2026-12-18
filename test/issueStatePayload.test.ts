import test from 'node:test'
import assert from 'node:assert/strict'
import type { JobRow } from '../src/db.js'
import { buildCarryOver, parseCarryOverLink } from '../src/jobs/continuity.js'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2046: an unreadable issue response must not read as open. Only the exact
// strings 'open' and 'closed' are valid; anything else on a 2xx is unmappable.
// At the carry-over layer that refusal becomes `unverified`, not `open`.

type Reply = { status?: number; body?: unknown; empty?: boolean }

async function issueServer(value: Reply) {
  return startFakeServer((request, response) => {
    if (request.method === 'GET' && request.url === '/repos/o/r/issues/42') {
      if (value.empty === true) {
        response.writeHead(200, { 'content-length': '0' }).end()
        return
      }
      json(response, value.status ?? 200, value.body)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

const isUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' && /could not be mapped/.test(error.message)

test('#2046: malformed issueIsClosed 2xx responses reject with unmappable', async () => {
  for (const [label, value] of [
    ['empty 200', { empty: true }],
    ['empty object', { body: {} }],
    ['empty state', { body: { state: '' } }],
    ['unknown state', { body: { state: 'weird' } }],
    ['numeric state', { body: { state: 123 } }],
    ['null state', { body: { state: null } }],
    ['array body', { body: [] }],
  ] as Array<[string, Reply]>) {
    const server = await issueServer(value)
    try {
      await assert.rejects(
        () => new GithubClient('token', server.url).issueIsClosed('o', 'r', 42),
        isUnmappable,
        label,
      )
    } finally {
      await server.close()
    }
  }
})

test('#2046: open and closed map as before, and 404 still propagates its status', async () => {
  for (const [state, expected] of [['open', false], ['closed', true]] as Array<[string, boolean]>) {
    const server = await issueServer({ body: { state } })
    try {
      assert.equal(await new GithubClient('token', server.url).issueIsClosed('o', 'r', 42), expected)
    } finally {
      await server.close()
    }
  }
  const missing = await issueServer({ status: 404, body: { message: 'Not Found' } })
  try {
    await assert.rejects(
      () => new GithubClient('token', missing.url).issueIsClosed('o', 'r', 42),
      (error: unknown) => error instanceof GithubError && error.status === 404,
    )
  } finally {
    await missing.close()
  }
})

test('#2046: carry-over records an unreadable issue as unverified, not open', async () => {
  const issue = 'https://github.com/o/r/issues/42'
  const server = await issueServer({ empty: true })
  try {
    const client = new GithubClient('token', server.url)
    const block = await buildCarryOver({
      recent: [{
        id: 'job_unknown',
        issue_url: issue,
        pr_url: null,
        created_at: '2026-12-17T00:00:00.000Z',
        kind: 'iterate',
        status: 'succeeded',
        summary: 'did the thing',
        continuity_json: JSON.stringify({ schema_version: 1, job_id: 'job_prev', status: 'succeeded', output_kind: 'issue', issue_url: issue, pr_url: null }),
      } as unknown as JobRow],
      read: {
        read: async (link: string) => {
          const ref = parseCarryOverLink(link)
          assert.ok(ref !== null)
          const closed = await client.issueIsClosed(ref.owner, ref.name, ref.number)
          return closed ? 'closed' : 'open'
        },
      },
    })
    assert.equal(block.report.unverified, 1)
    assert.equal(block.report.observations.find((entry) => entry.link === issue)?.state, 'unverified')
    assert.match(block.text, /^carry-over: 1 used, 0 dropped \(closed\/merged\), 1 unverified$/m)
  } finally {
    await server.close()
  }
})
