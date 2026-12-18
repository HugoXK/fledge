import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

// #2050: a 2xx repository payload that cannot name a repository must be refused
// as unmappable in mapRepo, covering both getRepo and createFork, instead of
// crashing with a raw TypeError or mapping a numeric/missing identity field.

const good = {
  owner: { login: 'o' },
  name: 'r',
  full_name: 'o/r',
  default_branch: 'main',
  html_url: 'https://github.com/o/r',
  private: false,
  fork: false,
  parent: null,
}

async function repoServer(replies: { get?: unknown; fork?: unknown }) {
  return startFakeServer((request, response) => {
    if (request.method === 'GET' && request.url === '/repos/o/r') {
      if (replies.get === undefined) json(response, 404, { message: 'Not Found' })
      else json(response, 200, replies.get)
      return
    }
    if (request.method === 'POST' && request.url === '/repos/o/r/forks') {
      json(response, 202, replies.fork)
      return
    }
    json(response, 404, { message: 'Not Found' })
  })
}

const isUnmappable = (error: unknown): boolean =>
  error instanceof GithubError && error.status === 500 && error.reason === 'unmappable' && /could not be mapped/.test(error.message)

test('#2050: malformed getRepo payloads reject with GithubError(500, unmappable)', async () => {
  const cases: Array<[string, unknown]> = [
    ['null body', null],
    ['array body', []],
    ['empty object', {}],
    ['owner missing', { ...good, owner: undefined }],
    ['owner null', { ...good, owner: null }],
    ['owner array', { ...good, owner: [] }],
    ['numeric owner login', { ...good, owner: { login: 7 } }],
    ['empty owner login', { ...good, owner: { login: '' } }],
    ['numeric name', { ...good, name: 7 }],
    ['missing full_name', { ...good, full_name: undefined }],
    ['numeric default_branch', { ...good, default_branch: 7 }],
    ['empty html_url', { ...good, html_url: '' }],
  ]
  for (const [label, body] of cases) {
    const server = await repoServer({ get: body })
    try {
      await assert.rejects(
        () => new GithubClient('token', server.url).getRepo('o', 'r'),
        isUnmappable,
        label,
      )
    } finally {
      await server.close()
    }
  }
})

test('#2050: valid full and minimal payloads map as before and 404 stays null', async () => {
  const full = await repoServer({ get: { ...good, private: true, fork: true, parent: { full_name: 'up/r' }, permissions: { admin: true, push: true } } })
  try {
    const repo = await new GithubClient('token', full.url).getRepo('o', 'r')
    assert.deepEqual(repo, {
      owner: 'o',
      name: 'r',
      fullName: 'o/r',
      defaultBranch: 'main',
      private: true,
      canPush: true,
      htmlUrl: 'https://github.com/o/r',
      isFork: true,
      parent: 'up/r',
      permissions: { admin: true, maintain: false, push: true, triage: false, pull: false },
    })
  } finally {
    await full.close()
  }

  const minimal = await repoServer({ get: { owner: { login: 'o' }, name: 'r', full_name: 'o/r', default_branch: 'main', html_url: 'https://github.com/o/r' } })
  try {
    const repo = await new GithubClient('token', minimal.url).getRepo('o', 'r')
    assert.equal(repo.owner, 'o')
    assert.equal(repo.name, 'r')
    assert.equal(repo.fullName, 'o/r')
    assert.equal(repo.defaultBranch, 'main')
    assert.equal(repo.htmlUrl, 'https://github.com/o/r')
    assert.equal(repo.private, undefined)
    assert.equal(repo.isFork, false)
    assert.equal(repo.parent, null)
    assert.equal(repo.canPush, false)
  } finally {
    await minimal.close()
  }

  const missing = await repoServer({ get: undefined })
  try {
    assert.equal(await new GithubClient('token', missing.url).getRepoOrNull('o', 'r'), null)
  } finally {
    await missing.close()
  }
})

test('#2050: createFork refuses the same malformed payload and maps a valid one', async () => {
  const bad = await repoServer({ fork: { ...good, owner: { login: 7 } } })
  try {
    await assert.rejects(
      () => new GithubClient('token', bad.url).createFork('o', 'r'),
      isUnmappable,
    )
  } finally {
    await bad.close()
  }
  const valid = await repoServer({ fork: good })
  try {
    const repo = await new GithubClient('token', valid.url).createFork('o', 'r')
    assert.equal(repo.fullName, 'o/r')
  } finally {
    await valid.close()
  }
})
