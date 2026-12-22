import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { FlyBotRunner } from '../src/jobs/flybot.js'
import { MockRunner } from '../src/jobs/mock.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import type { Logger } from '../src/lib/log.js'
import type { LiveRunner, RunnerContext } from '../src/jobs/runner.js'
import { createRunner } from '../src/jobs/runner.js'
import { readBody, startFakeServer, testConfig } from './helpers.js'

// #1242: the runner port has two adapters (`flybot` and `mock`) and one contract.
// This suite runs both through the same lifecycle cases: a dispatch, an adapter
// error, a stop before the dispatch, a second stop, and health after a stop.
//
// It only covers what a port can decide. A timeout, a lost heartbeat and a lost
// callback are classified in `JobsService` and `LeaseHeartbeats`, so they are
// asserted there — no case below pretends to reach a layer the port cannot see.
// The mock has no transport, so the adapter-error case runs against `flybot`
// alone; the service's treatment of a throwing runner is asserted in
// test/jobs.test.ts ("a dispatch that dies before the bridge accepts").

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  with: () => silent,
}

function contextFor(jobId: string, overrides: Partial<RunnerContext> = {}): RunnerContext {
  const ref = { owner: 'o', name: 'r', defaultBranch: 'main', htmlUrl: 'https://github.com/o/r' }
  return {
    job: { id: jobId } as unknown as JobRow,
    log: silent,
    repo: { id: 'repo_conformance', owner: 'o', name: 'r' } as unknown as RepoRow,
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
    ...overrides,
  }
}

function flybotRunner(bridgeUrl: string): LiveRunner {
  return new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl, bridgeToken: 'bridge-token' } }))
}

// The factory returns `LiveRunner`, so a production adapter that forgets
// `stop()` or `health()` does not compile. The two adapters are listed here so
// the compile-time half is part of the suite.
const adapters = (bridgeUrl: string): Array<{ name: string; runner: LiveRunner; live: boolean }> => [
  { name: 'mock', runner: new MockRunner(), live: false },
  { name: 'flybot', runner: flybotRunner(bridgeUrl), live: true },
]

test('both adapters dispatch and report what the runtime did, not a conclusion', async () => {
  const requests: string[] = []
  const bridge = await startFakeServer((request, response) => {
    void readBody(request).then(() => {
      requests.push(request.url ?? '')
      response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}')
    })
  })
  try {
    for (const { name, runner } of adapters(`${bridge.url}/run`)) {
      const dispatched = await runner.run(contextFor(`job-${name}`, {
        flybot: { url: `${bridge.url}/run`, token: 'bridge-token', sessionId: 's', role: 'lead', leadName: 'Lead' },
      }))
      assert.ok(['running', 'succeeded'].includes(dispatched.status), `${name} reports a runtime status`)
      assert.equal(dispatched.status, name === 'flybot' ? 'running' : 'succeeded', `${name} reports its own outcome`)
    }
    assert.equal(requests.length, 1, 'only the live adapter reaches a transport')
  } finally {
    await bridge.close()
  }
})

test('a stopped job is refused before the transport and reported as not run', async () => {
  const requests: string[] = []
  const bridge = await startFakeServer((request, response) => {
    void readBody(request).then(() => {
      requests.push(request.url ?? '')
      response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}')
    })
  })
  try {
    for (const { name, runner } of adapters(`${bridge.url}/run`)) {
      const context = contextFor(`job-stop-${name}`, {
        flybot: { url: `${bridge.url}/run`, token: 'bridge-token', sessionId: 's', role: 'lead', leadName: 'Lead' },
      })
      await runner.stop(context.job.id)
      const result = await runner.run(context)
      assert.equal(result.status, 'failed', `${name} does not start a job it was told to stop`)
      assert.match(String(result.error), /stopped/, `${name} says why it did not run`)
    }
    assert.equal(requests.length, 0, 'a stopped job never reaches the transport')
  } finally {
    await bridge.close()
  }
})

test('stop() is idempotent and writes no job status', async () => {
  const bridge = await startFakeServer((request, response) => {
    void readBody(request).then(() => response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}'))
  })
  try {
    for (const { name, runner } of adapters(`${bridge.url}/run`)) {
      const context = contextFor(`job-twice-${name}`, {
        flybot: { url: `${bridge.url}/run`, token: 'bridge-token', sessionId: 's', role: 'lead', leadName: 'Lead' },
      })
      // The job row is the service's to write, so the port is handed only the id;
      // a second stop must be a no-op rather than a second obligation.
      await runner.stop(context.job.id)
      await runner.stop(context.job.id)
      assert.equal((await runner.run(context)).status, 'failed', `${name} still refuses the stopped job`)
    }
  } finally {
    await bridge.close()
  }
})

test('health() answers without a network write, and a stopped job is not an outage', async () => {
  let requests = 0
  const bridge = await startFakeServer((request, response) => {
    requests += 1
    void readBody(request).then(() => response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true,"accepted":true}'))
  })
  try {
    for (const { name, runner, live } of adapters(`${bridge.url}/run`)) {
      let health = await runner.health()
      assert.equal(health.ok, true, `${name} is healthy while configured`)
      assert.equal(health.live, live, `${name} says whether it acts on a repository`)
      await runner.stop(`job-health-${name}`)
      health = await runner.health()
      assert.equal(health.ok, true, `${name}: stopping one job does not take the runtime out of service`)
      assert.equal(requests, 0, `${name} health() makes no network write`)
    }
    const unconfigured = new FlyBotRunner(testConfig({ runner: { ...testConfig().runner, bridgeUrl: '', bridgeToken: '' } }))
    const health = await unconfigured.health()
    assert.equal(health.ok, false, 'a live adapter with no bridge answers unhealthy')
    assert.equal(health.live, true, 'and it is still the live adapter')
    assert.match(health.detail, /not configured/, 'the reason is a sentence, never a token')
  } finally {
    await bridge.close()
  }
})

test('an adapter error rejects the dispatch instead of inventing a status', async () => {
  const bridge = await startFakeServer((_request, response) => {
    response.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"provider budget","detail":"quota exhausted"}')
  })
  try {
    const runner = flybotRunner(`${bridge.url}/run`)
    await assert.rejects(
      runner.run(contextFor('job-error', { flybot: { url: `${bridge.url}/run`, token: 'bridge-token', sessionId: 's', role: 'lead', leadName: 'Lead' } })),
      /FlyBot bridge 502: provider budget: quota exhausted/,
      'the bridge refusal reaches the service unchanged, so it can classify the failure',
    )
  } finally {
    await bridge.close()
  }
})

test('no dispatch implementation imports src/flybot/, with the management allowlist named', async () => {
  // #1242 acceptance narrowed to runtime dispatch: the three instance/playbook
  // imports in `service.ts` are management, not a run/stop/health decision.
  const allowlist = new Set([
    "import { parseTeam } from '../flybot/instances.js'",
    "import { playbookFor, teamLabelFor, type TeamRole } from '../flybot/playbook.js'",
    "import type { InstanceManager } from '../flybot/instances.js'",
  ])
  for (const file of ['src/jobs/runner.ts', 'src/jobs/flybot.ts', 'src/jobs/mock.ts', 'src/jobs/service.ts']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    const imports = text.split('\n').filter((line) => line.startsWith('import') && line.includes("'../flybot/"))
    for (const line of imports) {
      assert.ok(allowlist.has(line), `${file}: ${line} is not a runtime dispatch decision, so it may not import src/flybot/`)
    }
  }
  // The factory hands the service a live port: both adapters answer the lifecycle.
  const created = createRunner(testConfig())
  assert.equal(typeof created.stop, 'function', 'the factory returns the full port')
  assert.equal(typeof created.health, 'function', 'the factory returns the full port')
  assert.equal((await created.health()).live, false, 'the default test config builds the mock, not a live runtime')
})
