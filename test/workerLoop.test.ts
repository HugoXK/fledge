import test from 'node:test'
import assert from 'node:assert/strict'

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { JobRow } from '../src/db.js'
import { LeaseHeartbeats } from '../src/jobs/leaseHeartbeat.js'
import { FORCED_RELEASE_REASON, WorkerLoop } from '../src/jobs/workerLoop.js'
import type { WorkerStore } from '../src/store.js'

// #1389: the worker process is a loop over the #1387 claim seam. These tests drive
// that loop with a fake store, so each lifecycle claim is checked on the store
// itself (a released lease, a requeued row, the recorded reason) instead of on
// the exit code alone — an exit `2` with no release behind it is a lost job.

function queuedJob(id: string): JobRow {
  return {
    id,
    repo_id: `repo_${id}`,
    user_id: 'user_1',
    kind: 'review',
    status: 'queued',
    lease_owner: null,
    lease_until: null,
    lease_epoch: 1,
    finished_at: null,
  } as unknown as JobRow
}

/**
 * The store as the loop sees it: `claimQueuedJob` hands out the lease and leaves
 * the status alone (as `src/db.ts:7626` does), and running is a state the
 * dispatch path sets — the loop never writes it itself.
 */
class FakeWorkerStore implements WorkerStore {
  readonly jobs: JobRow[]
  readonly claims: string[] = []
  readonly renewals: string[] = []
  readonly releases: string[] = []
  readonly terminal: Array<{ jobId: string; status: string; patch: Record<string, unknown>; epoch: number | null; outcome: string | null }> = []
  readonly refusals: string[] = []
  readonly patches: Array<{ id: string; patch: Record<string, unknown> }> = []
  readonly events: Array<{ jobId: string; kind: string; step?: string | null }> = []
  readonly audits: string[] = []

  constructor(jobs: JobRow[]) {
    this.jobs = jobs
  }

  private find(id: string): JobRow | undefined {
    return this.jobs.find((job) => job.id === id)
  }

  countRunningJobs(): number {
    return this.jobs.filter((job) => job.status === 'running').length
  }

  claimQueuedJob(owner: string, leaseMs: number): JobRow | undefined {
    const job = this.jobs.find((row) => row.status === 'queued' && (row.lease_until === null || row.lease_until < new Date().toISOString()))
    if (job === undefined) return undefined
    job.lease_owner = owner
    job.lease_until = new Date(Date.now() + leaseMs).toISOString()
    this.claims.push(job.id)
    return { ...job }
  }

  renewJobLease(id: string, owner: string, leaseMs: number): boolean {
    const job = this.find(id)
    if (job === undefined || job.lease_owner !== owner) return false
    this.renewals.push(id)
    job.lease_until = new Date(Date.now() + leaseMs).toISOString()
    return true
  }

  getJob(id: string): JobRow | undefined {
    const job = this.find(id)
    return job === undefined ? undefined : { ...job }
  }

  // #1585: the fake stays open for the life of the test.
  isClosed(): boolean {
    return false
  }

  releaseJobLease(id: string): void {
    this.releases.push(id)
    const job = this.find(id)
    if (job === undefined) return
    job.lease_owner = null
    job.lease_until = null
  }

  /**
   * The guarded transition `src/db.ts` performs in one transaction (#247): the
   * row leaves its dispatch only while the caller still holds that lease epoch,
   * and a caller that lost the epoch writes nothing at all.
   */
  claimJobTerminal(
    jobId: string,
    status: string,
    _fingerprint: string | null,
    patch: Record<string, unknown>,
    attempt?: { epoch: number; outcome: string; error?: string | null },
  ): boolean {
    const job = this.find(jobId)
    this.terminal.push({ jobId, status, patch, epoch: attempt?.epoch ?? null, outcome: attempt?.outcome ?? null })
    if (job === undefined || (job.status !== 'queued' && job.status !== 'running')) {
      this.refusals.push(jobId)
      return false
    }
    if (attempt !== undefined && (job as unknown as { lease_epoch?: number }).lease_epoch !== attempt.epoch) {
      this.refusals.push(jobId)
      return false
    }
    Object.assign(job, patch, { status })
    return true
  }

  updateJob(id: string, patch: Record<string, unknown>): void {
    this.patches.push({ id, patch })
    const job = this.find(id)
    if (job !== undefined) Object.assign(job, patch)
  }

  recordJobEvent(input: { jobId: string; kind: string; step?: string | null }): void {
    this.events.push({ jobId: input.jobId, kind: input.kind, step: input.step ?? null })
  }

  audit(_userId: string | null, action: string, detail: string | null = null): void {
    this.audits.push(`${action}: ${detail ?? ''}`)
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('the worker never reached the state the test waits for')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('#1389 one claim runs the job, renews its lease while it runs, and leaves nothing released', async () => {
  const store = new FakeWorkerStore([queuedJob('job_1')])
  const running = deferred()
  const loop = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: () => running.promise,
  })

  const tick = loop.tick()
  await until(() => store.claims.length === 1)
  // One renewal timer per lease, at `leaseMs / 5` (src/jobs/leaseHeartbeat.ts:29).
  await until(() => store.renewals.length >= 1, 3_000)
  running.resolve()
  assert.equal(await tick, 'claimed', 'the tick that claimed a job reports it')
  assert.deepEqual(store.terminal, [], 'a finished job releases nothing')
  assert.equal(store.jobs[0]?.lease_owner, 'worker:1', 'the lease stays with the worker that ran the job')
})

test('#1389 an idle worker and a worker whose job finished both exit 0', async () => {
  const idleStore = new FakeWorkerStore([])
  const idle = new WorkerLoop({
    store: idleStore,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: async () => {},
    idleWaitMs: 5,
  })
  const idleRun = idle.run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  idle.stop()
  assert.equal(await idleRun, 0, 'an idle worker exits 0')
  assert.deepEqual(idleStore.releases, [], 'an idle worker releases nothing')

  const store = new FakeWorkerStore([queuedJob('job_1')])
  const busy = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: async (job) => {
      store.updateJob(job.id, { status: 'succeeded' })
    },
    idleWaitMs: 5,
  })
  const busyRun = busy.run()
  await until(() => store.jobs[0]?.status === 'succeeded')
  busy.stop()
  assert.equal(await busyRun, 0, 'a stop after the job finished exits 0')
  assert.deepEqual(store.terminal, [], 'the finished job keeps its own release path')
})

test('#1389 SIGTERM with a lease in flight releases it, requeues it, records the reason and exits 2', async () => {
  const store = new FakeWorkerStore([queuedJob('job_1')])
  const running = deferred()
  const loop = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: () => running.promise,
    idleWaitMs: 5,
  })

  const runPromise = loop.run()
  await until(() => store.claims.length === 1)
  loop.stop()
  assert.deepEqual(
    store.terminal.map(({ jobId, status, epoch, outcome }) => ({ jobId, status, epoch, outcome })),
    [{ jobId: 'job_1', status: 'queued', epoch: 1, outcome: 'failed' }],
    'one guarded transition: the row is requeued and the attempt it started is closed on the same epoch',
  )
  assert.deepEqual(
    store.terminal[0]?.patch,
    { lease_owner: null, lease_until: null, finished_at: null },
    'the lease is cleared in the same statement that requeues the row',
  )
  assert.deepEqual(store.patches, [], 'no unguarded patch beside the transition')
  assert.equal(store.jobs[0]?.status, 'queued', 'the job goes back on the queue, not to failed and not to a duplicate row')
  assert.equal(store.jobs[0]?.status, 'queued')
  assert.equal(store.jobs[0]?.lease_owner, null)
  assert.deepEqual(store.events, [{ jobId: 'job_1', kind: 'job.lease_released', step: FORCED_RELEASE_REASON }])
  assert.deepEqual(store.audits, [`job.lease_forced_release: job_1: ${FORCED_RELEASE_REASON}`])
  assert.equal(await runPromise, 2, 'a forced release exits 2')
  running.resolve()
})

test('#1389 two SIGTERMs during one shutdown still write one release and one exit code', async () => {
  const store = new FakeWorkerStore([queuedJob('job_1')])
  const running = deferred()
  const loop = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: () => running.promise,
    idleWaitMs: 5,
  })

  const runPromise = loop.run()
  await until(() => store.claims.length === 1)
  loop.stop()
  loop.stop()

  assert.equal(store.terminal.length, 1, 'the second signal does not release a second time')
  assert.equal(store.patches.length, 0, 'no second write path beside the transition')
  assert.equal(store.events.length, 1, 'one event per shutdown')
  assert.equal(store.audits.length, 1, 'one audit per shutdown')
  assert.equal(await runPromise, 2)
  running.resolve()
})

test('#1389 a shutdown whose lease was already taken elsewhere writes nothing and exits 0', async () => {
  const store = new FakeWorkerStore([queuedJob('job_1')])
  const running = deferred()
  const loop = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    runJob: () => running.promise,
    idleWaitMs: 5,
  })

  const runPromise = loop.run()
  await until(() => store.claims.length === 1)
  // The lease lapsed and another worker re-claimed the row: this process still
  // remembers `job_1`, but it no longer owns it, so requeueing it here would
  // interrupt that worker's run.
  const row = store.jobs[0]
  assert.ok(row !== undefined)
  row.lease_owner = 'worker:2'
  ;(row as unknown as { lease_epoch: number }).lease_epoch = 2
  loop.stop()

  assert.equal(store.renewals.includes('job_1'), false, 'the ownership test is the renewal, and it is refused')
  assert.deepEqual(store.terminal, [], 'a refused release writes no transition')
  assert.deepEqual(store.releases, [], 'and it does not fall back to the unguarded release')
  assert.deepEqual(store.patches, [], 'and it does not patch the row directly')
  assert.deepEqual(store.events, [], 'no release event for a job it did not release')
  assert.deepEqual(store.audits, [], 'no audit for a job it did not release')
  assert.equal(await runPromise, 0, 'a shutdown that released nothing exits 0')
  running.resolve()
})

test('#1389 a bridge that answers running keeps the worker renewing the lease past a lease interval', async (t) => {
  const store = new FakeWorkerStore([queuedJob('job_1')])
  const loop = new WorkerLoop({
    store,
    worker: 'worker:1',
    leaseMs: 5_000,
    maxActive: 2,
    heartbeats: new LeaseHeartbeats(),
    idleWaitMs: 5,
    // The bridge path: `dispatchClaimed` returns as soon as the bridge reports
    // `running`, and the job keeps going on the other side of the bridge.
    runJob: async (job) => {
      store.updateJob(job.id, { status: 'running' })
    },
  })

  // Stop on every path: a broken renewal makes `until` throw while the loop
  // still holds the lease, and without this hook the 5 ms sleep and the
  // renewal timer keep the test process alive until CI's timeout kills it.
  t.after(() => loop.stop())

  const runPromise = loop.run()
  // One renewal timer per lease, at `leaseMs / 5` — 1s here. Two renewals prove
  // the timer outlived the dispatch call; clearing it when the call returned
  // would leave the lease to lapse and the reap to fail a job that still runs.
  await until(() => store.renewals.length >= 2, 6_000)
  assert.equal(store.jobs[0]?.status, 'running', 'the row the bridge runs is still the row this worker holds')
  assert.ok(Date.parse(String(store.jobs[0]?.lease_until)) > Date.now(), 'the lease is still in the future')
  assert.deepEqual(store.terminal, [], 'a job that is still running is not requeued')

  // The bridge finishes it through the callback: the row leaves queued/running,
  // so the stop finds nothing to release.
  store.updateJob('job_1', { status: 'succeeded' })
  loop.stop()
  assert.equal(await runPromise, 0, 'a stop whose job already finished exits 0')
  assert.deepEqual(store.terminal, [], 'and writes no transition')
})

test('#1389 the cap stays cluster-wide: two workers, maxActive 2, the third job stays queued', async () => {
  const store = new FakeWorkerStore([queuedJob('job_1'), queuedJob('job_2'), queuedJob('job_3')])
  // The dispatch path is what marks a claimed row running (`startJobAttempt`),
  // which is the only thing `countRunningJobs()` counts.
  const runJob = async (job: JobRow): Promise<void> => {
    store.updateJob(job.id, { status: 'running' })
  }
  const first = new WorkerLoop({ store, worker: 'worker:1', leaseMs: 5_000, maxActive: 2, heartbeats: new LeaseHeartbeats(), runJob })
  const second = new WorkerLoop({ store, worker: 'worker:2', leaseMs: 5_000, maxActive: 2, heartbeats: new LeaseHeartbeats(), runJob })

  assert.equal(await first.tick(), 'claimed')
  assert.equal(await second.tick(), 'claimed')
  assert.equal(await first.tick(), 'empty', 'the cap refuses the third claim')

  assert.equal(store.countRunningJobs(), 2, 'two workers hold two running jobs')
  assert.deepEqual(store.claims, ['job_1', 'job_2'])
  assert.equal(store.jobs[2]?.status, 'queued', 'the third job is still queued and unclaimed')
  assert.equal(store.jobs[2]?.lease_owner, null)
})

test('#1389 the worker entrypoint reaches no HTTP module', () => {
  // A second entrypoint over the same store must not be reachable over HTTP and
  // must not build one: the whole point of a worker is that it registers no
  // route. Asserted on the import graph the entrypoint actually pulls in, so the
  // test names the property instead of diffing a 192-line route list that any
  // unrelated route addition would have to update.
  const root = fileURLToPath(new URL('../src/', import.meta.url))
  const seen = new Set<string>()
  const queue = ['worker.ts']
  const packages: string[] = []
  while (queue.length > 0) {
    const name = queue.pop()
    assert.ok(name !== undefined)
    if (seen.has(name)) continue
    seen.add(name)
    const source = readFileSync(resolve(root, name), 'utf8')
    // Both forms a static import takes: `from '<specifier>'` and a bare
    // `import '<specifier>'`. A dynamic `import(...)` is not matched on purpose;
    // it is not a module the entrypoint loads at boot.
    for (const match of source.matchAll(/(?:from|import)\s+'([^']+)'/g)) {
      const specifier = match[1]
      assert.ok(specifier !== undefined)
      // `import type` is erased before the process starts, so a shared module
      // may name a framework type without the worker loading a server.
      const statementStart = Math.max(source.lastIndexOf('\nimport ', match.index), source.lastIndexOf('\nexport ', match.index), 0)
      const head = source.slice(statementStart, match.index)
      const typeOnly = /^\s*(?:import|export)\s+type\b/.test(head) || /\btype\s*\{[^}]*\}\s*$/.test(head)
      if (specifier.startsWith('.')) {
        queue.push(relative(root, resolve(root, dirname(name), specifier)).replace(/\.js$/, '.ts'))
      } else if (!typeOnly) {
        packages.push(specifier)
      }
    }
  }
  assert.deepEqual([...new Set(packages)].filter((name) => name === 'fastify'), [], 'the worker loads no HTTP server (type-only imports are erased)')
  assert.equal(seen.has('app.ts'), false, 'the worker never reaches the app that registers routes')
  assert.equal(seen.has('index.ts'), false, 'the worker never reaches the server bootstrap')
  // Positive control: the walk reached the dispatch path, so an empty graph cannot pass this test.
  assert.ok(seen.has('jobs/service.ts'), `the walk reached ${[...seen].join(', ')}`)
})
