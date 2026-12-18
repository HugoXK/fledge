import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { applyGatePlan } from '../src/gates/apply.js'
import { validateGatePlan, type GatePlan } from '../src/gates/plan.js'
import { json, readBody, startFakeServer } from './helpers.js'

// #2044: the gate writer's two write endpoints must map the GitHub answer they
// get. An empty 2xx used to resolve into a fabricated branch/ref and an empty
// blob/commit sha, so `applyGatePlan` went on to open a PR for files that were
// never written. These tests pin the unmappable refusal and the end-to-end stop.

const BRANCH = 'fledge/gate-1'
const BASE_SHA = 'a'.repeat(40)
const PATH = '.github/workflows/ci.yml'

const isBranchUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
  /could not be mapped/.test(error.message) &&
  new RegExp(`branch ${BRANCH} could not be mapped`).test(error.message) &&
  /refusing to report an unreadable body as a created branch/.test(error.message)

const isPutUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' &&
  /could not be mapped/.test(error.message) &&
  /writing \.github\/workflows\/ci\.yml on fledge\/gate-1 could not be mapped/.test(error.message) &&
  /refusing to report an unreadable body as a written file/.test(error.message)

async function withResponse(
  route: (body: Record<string, unknown>) => { status: number; payload: unknown | 'EMPTY' },
  method: 'POST' | 'PUT',
  target: string,
  run: (client: GithubClient) => Promise<void>,
): Promise<void> {
  const server = await startFakeServer(async (request, response) => {
    if (request.method === method && (request.url ?? '') === target) {
      const raw = await readBody(request)
      const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
      const answer = route(body)
      if (answer.payload === 'EMPTY') {
        response.writeHead(answer.status, { 'content-type': 'application/json' }).end()
        return
      }
      json(response, answer.status, answer.payload)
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

test('#2044 createBranch refuses an unmappable 2xx branch answer', async () => {
  const malformed: Array<[string, unknown | 'EMPTY']> = [
    ['empty 201', 'EMPTY'],
    ['empty object', {}],
    ['wrong ref', { ref: 'refs/heads/other', object: { sha: 'b'.repeat(40) } }],
    ['missing object', { ref: `refs/heads/${BRANCH}` }],
    ['numeric object sha', { ref: `refs/heads/${BRANCH}`, object: { sha: 123 } }],
  ]
  for (const [label, payload] of malformed) {
    await withResponse(
      () => ({ status: 201, payload }),
      'POST',
      '/repos/o/r/git/refs',
      async (client) => {
        await assert.rejects(() => client.createBranch('o', 'r', BRANCH, BASE_SHA), isBranchUnmappable, label)
      },
    )
  }
})

test('#2044 putFile refuses an unmappable 2xx file answer', async () => {
  const malformed: Array<[string, unknown | 'EMPTY']> = [
    ['empty 200', 'EMPTY'],
    ['empty object', {}],
    ['wrong path', { content: { path: 'other.txt', sha: 'b' }, commit: { sha: 'c' } }],
    ['missing commit', { content: { path: PATH, sha: 'b' } }],
    ['empty blob sha', { content: { path: PATH, sha: '' }, commit: { sha: 'c' } }],
  ]
  for (const [label, payload] of malformed) {
    await withResponse(
      () => ({ status: 200, payload }),
      'PUT',
      `/repos/o/r/contents/${PATH}`,
      async (client) => {
        await assert.rejects(
          () => client.putFile('o', 'r', { path: PATH, content: 'x', message: 'msg', branch: BRANCH }),
          isPutUnmappable,
          label,
        )
      },
    )
  }
})

test('#2044 createBranch and putFile keep legal answers unchanged', async () => {
  await withResponse(
    (body) => ({ status: 201, payload: { ref: body.ref, object: { sha: body.sha } } }),
    'POST',
    '/repos/o/r/git/refs',
    async (client) => {
      assert.deepEqual(await client.createBranch('o', 'r', BRANCH, BASE_SHA), {
        ref: `refs/heads/${BRANCH}`,
        sha: BASE_SHA,
      })
    },
  )
  await withResponse(
    (body) => ({
      status: 200,
      payload: { content: { path: PATH, sha: 'blob1' }, commit: { sha: 'commit1' }, branch: body.branch },
    }),
    'PUT',
    `/repos/o/r/contents/${PATH}`,
    async (client) => {
      assert.deepEqual(
        await client.putFile('o', 'r', { path: PATH, content: 'x', message: 'msg', branch: BRANCH }),
        { path: PATH, sha: 'blob1', commitSha: 'commit1' },
      )
    },
  )
})

test('#2044 createBranch and putFile keep non-2xx failures as GithubError', async () => {
  await withResponse(
    () => ({ status: 422, payload: { message: 'Reference already exists' } }),
    'POST',
    '/repos/o/r/git/refs',
    async (client) => {
      await assert.rejects(
        () => client.createBranch('o', 'r', BRANCH, BASE_SHA),
        (error: unknown) => error instanceof GithubError && error.status === 422,
      )
    },
  )
  await withResponse(
    () => ({ status: 422, payload: { message: 'Invalid request' } }),
    'PUT',
    `/repos/o/r/contents/${PATH}`,
    async (client) => {
      await assert.rejects(
        () => client.putFile('o', 'r', { path: PATH, content: 'x', message: 'msg', branch: BRANCH }),
        (error: unknown) => error instanceof GithubError && error.status === 422,
      )
    },
  )
})

function gatePlan(): GatePlan {
  const checked = validateGatePlan({
    baseSha: BASE_SHA,
    mergeQueue: false,
    lanes: {
      'pr-ready': { commands: ['npm run lint'], observe: false, source: 'analysis' },
      'pr-merge': { commands: ['npm run check'], observe: false, source: 'analysis' },
      daily: { commands: [], observe: true, source: 'default' },
      release: { commands: ['npm run build'], observe: false, source: 'analysis' },
    },
    existingFiles: [],
    gaps: [],
    notes: [],
  })
  if (!checked.ok) throw new Error(`the fixture plan must validate: ${checked.message}`)
  return checked.plan
}

async function applyAgainstFake(options: { refs: 'valid' | 'empty'; contents: 'valid' | 'empty' }) {
  const counts = { refs: 0, contents: 0, pulls: 0 }
  const prefix = '/repos/o/r'
  const server = await startFakeServer(async (request, response) => {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', 'http://fake')
    const raw = method === 'GET' ? '' : (await readBody(request)).toString('utf8')
    const body = raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>
    if (method === 'GET' && url.pathname === `${prefix}/branches/main`) {
      json(response, 200, { name: 'main', commit: { sha: BASE_SHA } })
      return
    }
    if (method === 'GET' && url.pathname.startsWith(`${prefix}/branches/`)) {
      json(response, 404, { message: 'Branch not found' })
      return
    }
    if (method === 'GET' && url.pathname.startsWith(`${prefix}/contents/`)) {
      json(response, 404, { message: 'Not Found' })
      return
    }
    if (method === 'POST' && url.pathname === `${prefix}/git/refs`) {
      counts.refs += 1
      if (options.refs === 'empty') {
        json(response, 201, {})
        return
      }
      json(response, 201, { ref: body.ref, object: { sha: body.sha } })
      return
    }
    if (method === 'PUT' && url.pathname.startsWith(`${prefix}/contents/`)) {
      counts.contents += 1
      if (options.contents === 'empty') {
        json(response, 200, {})
        return
      }
      const path = decodeURIComponent(url.pathname.slice(`${prefix}/contents/`.length))
      json(response, 200, { content: { path, sha: `blob-${path}` }, commit: { sha: 'commit-new' } })
      return
    }
    if (method === 'POST' && url.pathname === `${prefix}/pulls`) {
      counts.pulls += 1
      json(response, 201, {
        number: 7,
        html_url: 'https://github.com/o/r/pull/7',
        title: String(body.title ?? ''),
        state: 'open',
        head: { ref: String(body.head ?? ''), sha: 'branchsha' },
        base: { ref: String(body.base ?? '') },
        mergeable: true,
        mergeable_state: 'blocked',
        draft: false,
        merged: false,
        changed_files: 3,
        body: String(body.body ?? ''),
      })
      return
    }
    json(response, 404, { message: `unexpected ${method} ${url.pathname}` })
  })
  try {
    const client = new GithubClient('token', server.url)
    const result = await applyGatePlan({
      client,
      owner: 'o',
      name: 'r',
      baseBranch: 'main',
      plan: gatePlan(),
      planHash: 'plan-hash',
    })
    return { result, counts }
  } finally {
    await server.close()
  }
}

test('#2044 applyGatePlan stops with write_failed when createBranch gets an empty 2xx', async () => {
  const { result, counts } = await applyAgainstFake({ refs: 'empty', contents: 'valid' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'write_failed')
  assert.equal(counts.refs, 1)
  assert.equal(counts.contents, 0, 'no file may be written after an unmappable branch answer')
  assert.equal(counts.pulls, 0, 'no pull request may be opened after an unmappable branch answer')
})

test('#2044 applyGatePlan stops with write_failed when putFile gets an empty 2xx', async () => {
  const { result, counts } = await applyAgainstFake({ refs: 'valid', contents: 'empty' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'write_failed')
  assert.equal(counts.refs, 1)
  assert.ok(counts.contents >= 1)
  assert.equal(counts.pulls, 0, 'no pull request may be opened after an unmappable file answer')
})
