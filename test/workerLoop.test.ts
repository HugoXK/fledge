import test from 'node:test'
import assert from 'node:assert/strict'

import { readFileSync } from 'node:fs'

import type { JobRow } from '../src/db.js'
import { registeredRoutes } from './apiDocReader.js'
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

  releaseJobLease(id: string): void {
    this.releases.push(id)
    const job = this.find(id)
    if (job === undefined) return
    job.lease_owner = null
    job.lease_until = null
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
  assert.deepEqual(store.releases, [], 'a finished job releases nothing')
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
  assert.deepEqual(store.releases, [], 'the finished job keeps its own release path')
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
  assert.deepEqual(store.releases, ['job_1'], 'the in-flight lease is released')
  assert.deepEqual(
    store.patches.map((entry) => entry.patch),
    [{ status: 'queued', lease_owner: null, lease_until: null, finished_at: null }],
    'the job goes back on the queue, not to failed and not to a duplicate row',
  )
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

  assert.deepEqual(store.releases, ['job_1'], 'the second signal does not release a second time')
  assert.equal(store.patches.length, 1, 'one patch per shutdown')
  assert.equal(store.events.length, 1, 'one event per shutdown')
  assert.equal(store.audits.length, 1, 'one audit per shutdown')
  assert.equal(await runPromise, 2)
  running.resolve()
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

test('#1389 the worker process adds no HTTP surface', () => {
  const fixture = readFileSync(new URL('./fixtures/appRoutes.txt', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
  // A second entrypoint over the same store must not be reachable over HTTP: the
  // route table of the app is the whole surface, and this commit leaves it as it
  // found it. A worker that needed a route would edit this file on purpose.
  assert.deepEqual([...registeredRoutes()].sort(), fixture)
})
