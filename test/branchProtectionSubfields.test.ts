import test from 'node:test'
import assert from 'node:assert/strict'
import { GithubClient, GithubError } from '../src/repos/github.js'
import { json, startFakeServer } from './helpers.js'

const OWNER = 'o'
const NAME = 'r'
const BRANCH = 'main'

function protectionServer(body: unknown) {
  return startFakeServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    if (url.pathname === `/repos/${OWNER}/${NAME}/branches/${BRANCH}/protection`) return json(response, 200, body)
    return json(response, 404, { message: 'Not Found' })
  })
}

function refused(error: unknown): boolean {
  return error instanceof GithubError
    && error.status === 500
    && error.reason === 'unmappable'
    && /could not be mapped/.test(error.message)
}

test('#2060: malformed approval and status-check subfields are refused, not mapped to zero approvals or bad check names', async () => {
  const bodies: unknown[] = [
    { required_status_checks: null, required_pull_request_reviews: {} },
    { required_pull_request_reviews: { required_approving_review_count: null } },
    { required_pull_request_reviews: { required_approving_review_count: undefined } },
    { required_pull_request_reviews: 'yes' },
    { required_pull_request_reviews: [] },
    { required_status_checks: { contexts: ['ci-ok', 42] } },
    { required_status_checks: { contexts: ['ci-ok', ''] } },
    { required_status_checks: { contexts: [null] } },
    { required_status_checks: {} },
    { required_status_checks: 'yes' },
    { required_status_checks: [] },
  ]
  for (const body of bodies) {
    const github = await protectionServer(body)
    try {
      const client = new GithubClient('token', github.url)
      await assert.rejects(
        () => client.getBranchProtection(OWNER, NAME, BRANCH),
        refused,
        `body ${JSON.stringify(body)} was mapped instead of refused`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2060: null, absent and zero requirement fields keep their legal defaults', async () => {
  const cases: Array<{ body: unknown; expected: { protected: boolean; requiredChecks: string[]; requiredApprovals: number } }> = [
    {
      body: { required_status_checks: null, required_pull_request_reviews: null },
      expected: { protected: true, requiredChecks: [], requiredApprovals: 0 },
    },
    {
      body: { required_status_checks: { contexts: ['ci-ok'] } },
      expected: { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 0 },
    },
    {
      body: { required_pull_request_reviews: { required_approving_review_count: 2 } },
      expected: { protected: true, requiredChecks: [], requiredApprovals: 2 },
    },
    {
      body: {
        required_status_checks: { contexts: [] },
        required_pull_request_reviews: { required_approving_review_count: 0 },
      },
      expected: { protected: true, requiredChecks: [], requiredApprovals: 0 },
    },
    {
      body: {
        required_status_checks: { contexts: ['ci-ok', 'lint'] },
        required_pull_request_reviews: { required_approving_review_count: 1 },
      },
      expected: { protected: true, requiredChecks: ['ci-ok', 'lint'], requiredApprovals: 1 },
    },
  ]
  for (const { body, expected } of cases) {
    const github = await protectionServer(body)
    try {
      const client = new GithubClient('token', github.url)
      assert.deepEqual(
        await client.getBranchProtection(OWNER, NAME, BRANCH),
        expected,
        `legal body ${JSON.stringify(body)} changed its mapping`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2114: a required_status_checks.checks list that contradicts contexts is refused', async () => {
  const bodies: unknown[] = [
    { required_status_checks: { contexts: [], checks: [{ context: 'ci-ok', app_id: 1 }] } },
    { required_status_checks: { contexts: ['ci-ok'], checks: [{ context: 'lint' }] } },
    { required_status_checks: { contexts: ['ci-ok'], checks: 'ci-ok' } },
    { required_status_checks: { contexts: ['ci-ok'], checks: [{ context: '' }] } },
    { required_status_checks: { contexts: ['ci-ok'], checks: [{ context: 42 }] } },
    { required_status_checks: { contexts: ['ci-ok'], checks: [null] } },
    { required_status_checks: { contexts: ['ci-ok'], checks: [['ci-ok']] } },
  ]
  for (const body of bodies) {
    const github = await protectionServer(body)
    try {
      const client = new GithubClient('token', github.url)
      await assert.rejects(
        () => client.getBranchProtection(OWNER, NAME, BRANCH),
        refused,
        `body ${JSON.stringify(body)} was mapped instead of refused`,
      )
    } finally {
      await github.close()
    }
  }
})

test('#2114: checks consistent with contexts keep today\'s mapping', async () => {
  const cases: Array<{ body: unknown; expected: { protected: boolean; requiredChecks: string[]; requiredApprovals: number } }> = [
    {
      body: { required_status_checks: { contexts: ['ci-ok'], checks: [{ context: 'ci-ok', app_id: 1 }] } },
      expected: { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 0 },
    },
    {
      body: { required_status_checks: { contexts: ['ci-ok'] } },
      expected: { protected: true, requiredChecks: ['ci-ok'], requiredApprovals: 0 },
    },
    {
      body: { required_status_checks: { contexts: [], checks: [] } },
      expected: { protected: true, requiredChecks: [], requiredApprovals: 0 },
    },
    {
      body: { required_status_checks: null },
      expected: { protected: true, requiredChecks: [], requiredApprovals: 0 },
    },
    {
      body: { required_status_checks: { contexts: ['ci-ok', 'lint'], checks: null } },
      expected: { protected: true, requiredChecks: ['ci-ok', 'lint'], requiredApprovals: 0 },
    },
  ]
  for (const { body, expected } of cases) {
    const github = await protectionServer(body)
    try {
      const client = new GithubClient('token', github.url)
      assert.deepEqual(
        await client.getBranchProtection(OWNER, NAME, BRANCH),
        expected,
        `legal body ${JSON.stringify(body)} changed its mapping`,
      )
    } finally {
      await github.close()
    }
  }
})
