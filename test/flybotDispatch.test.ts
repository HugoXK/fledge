import test from 'node:test'
import assert from 'node:assert/strict'

import { FlyBotRunner } from '../src/jobs/flybot.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import type { Logger } from '../src/lib/log.js'
import type { RunnerContext } from '../src/jobs/runner.js'
import { readBody, startFakeServer, testConfig } from './helpers.js'

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  with: () => silent,
}

function contextFor(bridgeUrl: string, jobId = 'job-dispatch'): RunnerContext {
  const ref = { owner: 'o', name: 'r', defaultBranch: 'main', htmlUrl: 'https://github.com/o/r' }
  return {
    job: { id: jobId } as unknown as JobRow,
    log: silent,
    repo: { id: 'repo_dispatch', owner: 'o', name: 'r' } as unknown as RepoRow,
    user: {} as UserRow,
    kind: 'iterate',
    goal: 'one focused change',
    upstream: ref,
    fork: ref,
    isFork: false,
    permission: 'admin',
    repoRole: 'maintainer',
    autoMerge: false,
    canReview: true,
    canCreateIssue: true,
    callback: { url: 'http://127.0.0.1:9/callback', secret: 'callback-secret' },
    credential: { url: 'http://127.0.0.1:9/credential', secret: 'credential-secret' },
    platform: { baseUrl: 'http://127.0.0.1:9/v1', model: 'model', token: 'job-token' },
    timeoutMinutes: 5,
    flybot: { url: bridgeUrl, token: 'bridge-token', sessionId: 's', role: 'lead', leadName: 'Lead' },
  }
}

function runnerFor(bridgeUrl: string): FlyBotRunner {
  return new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl, bridgeToken: 'bridge-token' } }))
}

// #2079: a 2xx from the bridge is only a handoff when the body is the documented
// accepted JSON object (`bridge/README.md`). A proxy login page, an empty 200,
// a missing `accepted` field and the bridge's own `ignored` answer must fail the
// dispatch instead of marking the job running.
test('#2079 a bridge 2xx is accepted only with a JSON object carrying accepted: true', async () => {
  const cases = [
    { label: '200 HTML login page', status: 200, type: 'text/html', body: '<!doctype html><title>Sign in</title>', reason: /not JSON/i, leak: 'Sign in' },
    { label: '200 empty body', status: 200, type: 'text/plain', body: '', reason: /not JSON/i, leak: '' },
    { label: '200 truncated JSON', status: 200, type: 'application/json', body: '{"ok":true', reason: /not JSON/i, leak: '{"ok":true' },
    { label: '200 JSON array', status: 200, type: 'application/json', body: '[]', reason: /not an object|JSON object/i, leak: '[]' },
    { label: '200 JSON null', status: 200, type: 'application/json', body: 'null', reason: /not an object|JSON object/i, leak: 'null' },
    { label: '200 JSON scalar', status: 200, type: 'application/json', body: '42', reason: /not an object|JSON object/i, leak: '42' },
    { label: '202 missing accepted', status: 202, type: 'application/json', body: '{"ok":true}', reason: /accepted/i, leak: '{"ok":true}' },
    { label: '200 ignored', status: 200, type: 'application/json', body: '{"ok":true,"ignored":true}', reason: /ignored/i, leak: '{"ok":true,"ignored":true}' },
  ]

  for (const entry of cases) {
    const bridge = await startFakeServer((request, response) => {
      void readBody(request).then(() => {
        response.writeHead(entry.status, { 'content-type': entry.type }).end(entry.body)
      })
    })
    try {
      const runner = runnerFor(`${bridge.url}/run`)
      await assert.rejects(
        runner.run(contextFor(`${bridge.url}/run`, `job-${entry.label.replace(/\W+/g, '-')}`)),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, new RegExp(`FlyBot bridge ${entry.status}`), entry.label)
          assert.match(error.message, entry.reason, entry.label)
          assert.match(error.message, /did not accept|ignored/i, entry.label)
          assert.ok(!error.message.includes('bridge-token'), `${entry.label}: the bridge token never reaches the error`)
          if (entry.leak !== '') {
            assert.ok(!error.message.includes(entry.leak), `${entry.label}: the response body is not copied into the error`)
          }
          return true
        },
      )
    } finally {
      await bridge.close()
    }
  }
})

test('#2079 an accepted 202 keeps the success path, and any accepted 2xx is a handoff', async () => {
  for (const status of [202, 200]) {
    const bridge = await startFakeServer((request, response) => {
      void readBody(request).then(() => {
        response.writeHead(status, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}')
      })
    })
    try {
      const result = await runnerFor(`${bridge.url}/run`).run(contextFor(`${bridge.url}/run`, `job-accepted-${status}`))
      assert.deepEqual(result, { status: 'running' }, `a ${status} accepted response is a handoff`)
    } finally {
      await bridge.close()
    }
  }
})
