import test from 'node:test'
import assert from 'node:assert/strict'
import { json, startFakeServer, testConfig } from './helpers.js'

// #1888: `compareReleaseRange` is the release-notes read. A 200 body that cannot
// be mapped used to come back as `{ status: 'unknown', aheadBy: 0, totalCommits: 0,
// commits: [] }`, and `src/releases/notes.ts` reads `totalCommits <= commits.length`
// as "the range was read whole" — so one unreadable body became a draft Release
// stating that the range contains no change at all.

const OWNER = 'o'
const NAME = 'r'
const BASE = 'v1.0.0'
const HEAD = 'a'.repeat(40)

async function clientFor(body: unknown): Promise<{ client: { compareReleaseRange: (owner: string, name: string, base: string, head: string) => Promise<{ status: string; aheadBy: number; totalCommits: number; commits: Array<{ sha: string; title: string; url: string }> }> }; close: () => Promise<void> }> {
  const server = await startFakeServer(async (request, response) => {
    const url = request.url ?? ''
    if (url.startsWith(`/repos/${OWNER}/${NAME}/compare/${BASE}...${HEAD}`)) return json(response, 200, body)
    return json(response, 404, { message: 'Not Found' })
  })
  const base = testConfig()
  const config = testConfig({ github: { ...base.github, apiBase: server.url } })
  const { GithubClient } = await import('../src/repos/github.js')
  const client = new GithubClient('gh-token', config.github.apiBase)
  return { client, close: () => server.close() }
}

test('#1888: a compare body that is not an object with a commits array is refused, not read as an empty range', async () => {
  for (const body of [{ message: 'not a list' }, { status: 'ahead', ahead_by: 3 }, { status: 'ahead', ahead_by: 3, total_commits: 3, commits: 'nope' }]) {
    const { client, close } = await clientFor(body)
    try {
      await assert.rejects(
        () => client.compareReleaseRange(OWNER, NAME, BASE, HEAD),
        /could not be mapped/,
        `body ${JSON.stringify(body)} was mapped instead of refused`,
      )
    } finally {
      await close()
    }
  }
})

test('#1888: a mapped range keeps every commit, its title and its url', async () => {
  const commits = [
    { sha: 'b'.repeat(40), html_url: 'https://github.com/o/r/commit/b', commit: { message: 'feat: one\n\nbody text' } },
    { sha: 'c'.repeat(40), html_url: 'https://github.com/o/r/commit/c', commit: { message: 'fix: two' } },
    { sha: 'd'.repeat(40), html_url: 'https://github.com/o/r/commit/d', commit: { message: 'chore: three' } },
  ]
  const { client, close } = await clientFor({ status: 'ahead', ahead_by: 3, total_commits: 3, commits })
  try {
    const range = await client.compareReleaseRange(OWNER, NAME, BASE, HEAD)
    assert.equal(range.totalCommits, 3)
    assert.equal(range.commits.length, 3)
    const first = range.commits[0]
    assert.ok(first, 'the mapped range dropped its first commit')
    assert.equal(first.title, 'feat: one', 'the commit body leaked into the title')
    assert.equal(first.url, 'https://github.com/o/r/commit/b')
    assert.equal(range.totalCommits, range.commits.length)
  } finally {
    await close()
  }
})

test('#1888: a body without total_commits cannot claim the range was read whole', async () => {
  // The old read fell back to `commits.length`, which makes `totalCommits <=
  // commits.length` true by construction and turns "I do not know how big the
  // range is" into "the range is complete". Refusing is the choice made on the
  // card: the notes are not written at all rather than written as a fact.
  const commits = [
    { sha: 'b'.repeat(40), html_url: 'https://github.com/o/r/commit/b', commit: { message: 'feat: one' } },
    { sha: 'c'.repeat(40), html_url: 'https://github.com/o/r/commit/c', commit: { message: 'fix: two' } },
    { sha: 'd'.repeat(40), html_url: 'https://github.com/o/r/commit/d', commit: { message: 'chore: three' } },
  ]
  for (const body of [{ status: 'ahead', ahead_by: 3, commits }, { status: 'ahead', ahead_by: 3, total_commits: '3', commits }]) {
    const { client, close } = await clientFor(body)
    try {
      await assert.rejects(
        () => client.compareReleaseRange(OWNER, NAME, BASE, HEAD),
        /could not be mapped/,
        `body ${JSON.stringify(body)} produced a totalCommits without a readable total`,
      )
    } finally {
      await close()
    }
  }
})

test('#1888: a mappable body with no status still reads, so the guard is not a blanket refusal', async () => {
  const { client, close } = await clientFor({ commits: [], total_commits: 0 })
  try {
    const range = await client.compareReleaseRange(OWNER, NAME, BASE, HEAD)
    assert.equal(range.status, 'unknown')
    assert.equal(range.aheadBy, 0)
    assert.equal(range.totalCommits, 0)
    assert.deepEqual(range.commits, [])
  } finally {
    await close()
  }
})

test('#1888: an unreadable range never reaches the release notes as "nothing changed, complete"', async () => {
  const { collectReleaseNotes } = await import('../src/releases/notes.js')
  const server = await startFakeServer(async (request, response) => {
    const url = request.url ?? ''
    if (url.startsWith(`/repos/${OWNER}/${NAME}/compare/`)) return json(response, 200, { message: 'not a list' })
    if (url.startsWith(`/repos/${OWNER}/${NAME}/commits/`)) return json(response, 200, { sha: 'e'.repeat(40), commit: { committer: { date: '2026-10-01T00:00:00Z' } } })
    if (url.startsWith(`/repos/${OWNER}/${NAME}/pulls?`)) return json(response, 200, [])
    return json(response, 404, { message: 'Not Found' })
  })
  try {
    const base = testConfig()
    const config = testConfig({ github: { ...base.github, apiBase: server.url } })
    const { GithubClient } = await import('../src/repos/github.js')
    const client = new GithubClient('gh-token', config.github.apiBase)
    await assert.rejects(
      () => collectReleaseNotes(client, { owner: OWNER, name: NAME, previousTag: BASE, targetSha: HEAD }),
      /could not be mapped/,
      'the notes were written from a range that was never read',
    )
  } finally {
    await server.close()
  }
})
