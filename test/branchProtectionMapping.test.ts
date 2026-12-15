import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

function protectionServer(status: number, body: unknown) {
  return startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    if (url.pathname === '/repos/o/r/branches/main/protection') return json(response, status, body)
    return json(response, 404, { message: 'Not Found' })
  })
}

test('an unmappable protection body is refused instead of reading as no required checks', async () => {
  const github = await protectionServer(200, { message: 'not a list' })
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(
      () => client.getBranchProtection('o', 'r', 'main'),
      /could not be mapped/,
      'a 200 that carries no protection key is a failed read, not "protected with zero requirements"',
    )
  } finally {
    await github.close()
  }
})

test('a protection body whose contexts are not an array is refused', async () => {
  const github = await protectionServer(200, { required_status_checks: { contexts: 'ci-ok' } })
  try {
    const client = new GithubClient('token', github.url)
    await assert.rejects(() => client.getBranchProtection('o', 'r', 'main'), /could not be mapped/)
  } finally {
    await github.close()
  }
})

test('a protected branch with null requirement objects maps to zero requirements', async () => {
  const github = await protectionServer(200, { required_status_checks: null, required_pull_request_reviews: null })
  try {
    const client = new GithubClient('token', github.url)
    assert.deepEqual(await client.getBranchProtection('o', 'r', 'main'), { protected: true, requiredChecks: [], requiredApprovals: 0 })
  } finally {
    await github.close()
  }
})

test('a well-shaped protection body keeps its requirements', async () => {
  const github = await protectionServer(200, {
    required_status_checks: { contexts: ['ci-ok'] },
    required_pull_request_reviews: { required_approving_review_count: 1 },
  })
  try {
    const client = new GithubClient('token', github.url)
    assert.deepEqual(await client.getBranchProtection('o', 'r', 'main'), { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 1 })
  } finally {
    await github.close()
  }
})

test('404 still means unprotected and 403 still means unreadable', async () => {
  const missing = await protectionServer(404, { message: 'Not Found' })
  try {
    const client = new GithubClient('token', missing.url)
    assert.deepEqual(await client.getBranchProtection('o', 'r', 'main'), { protected: false, requiredChecks: [], requiredApprovals: 0 })
  } finally {
    await missing.close()
  }
  const forbidden = await protectionServer(403, { message: 'Forbidden' })
  try {
    const client = new GithubClient('token', forbidden.url)
    assert.equal(await client.getBranchProtection('o', 'r', 'main'), null)
  } finally {
    await forbidden.close()
  }
})

test('a protection body that is not an object is refused rather than thrown as a TypeError', async () => {
  for (const body of [null, 'ok', 7]) {
    const github = await protectionServer(200, body)
    try {
      const client = new GithubClient('token', github.url)
      await assert.rejects(() => client.getBranchProtection('o', 'r', 'main'), /could not be mapped/)
    } finally {
      await github.close()
    }
  }
})

test('an approvals count that is not a non-negative integer is refused instead of mapping to NaN', async () => {
  for (const count of [{}, '1', -1, 1.5]) {
    const github = await protectionServer(200, { required_pull_request_reviews: { required_approving_review_count: count } })
    try {
      const client = new GithubClient('token', github.url)
      await assert.rejects(
        () => client.getBranchProtection('o', 'r', 'main'),
        /could not be mapped/,
        `required_approving_review_count ${JSON.stringify(count)} must not read as "no approvals required"`,
      )
    } finally {
      await github.close()
    }
  }
})
