import { loadConfig } from './config.js'
import { openStore } from './db.js'
import { createMailer } from './email/mailer.js'
import { InstanceManager } from './flybot/instances.js'
import { JOB_LEASE_MS } from './jobs/dispatch.js'
import { LeaseHeartbeats } from './jobs/leaseHeartbeat.js'
import { createRunner } from './jobs/runner.js'
import { Jobs } from './jobs/service.js'
import { WorkerLoop } from './jobs/workerLoop.js'
import { log } from './lib/log.js'
import { GithubApp } from './repos/app.js'

// #1389: a job runner, not a second HTTP server. It opens the same store the
// HTTP entrypoint does, claims through the #1387 seam, and drives the existing
// `JobsService` dispatch path, so the cap, the attempt row, the lease epoch and
// the runner contract all stay where they already live.
//
// Exit codes are the operator contract (docs/deploy.md#worker-process):
//   `0` the stop found no lease held, or the last job had already finished
//   `2` a job was still running and its lease was force-released and requeued
//   `1` anything that stopped the process from running jobs at all
const IDLE_WAIT_MS = 1_000

let loop: WorkerLoop | undefined

const stop = (signal: string): void => {
  if (loop === undefined) {
    // Startup has not reached the loop: nothing was claimed, so nothing is held.
    log.info('worker stopped before claiming', { signal })
    process.exit(0)
  }
  log.info('worker stopping', { signal })
  loop.stop()
}

process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))

try {
  const config = loadConfig()
  // #1388: the store is SQLite in this build. A deployment pointed at PostgreSQL
  // must refuse here instead of claiming jobs in a database nothing else reads.
  if (config.databaseUrl !== null) throw new Error('this build has no PostgreSQL job store, so the worker cannot claim from it')
  // #1389 review: without `QUEUE_DISPATCH=true` the HTTP process runs each job
  // inline and commits the row as `queued` first, so a worker polling the same
  // SQLite file would claim that row in the window and both processes would
  // drive one job. The doc already calls the flag a precondition; refuse here
  // instead of idling, so a misconfigured deployment fails loudly at boot.
  if (!config.runner.queueDispatch) throw new Error('QUEUE_DISPATCH is not true: jobs run inline in the HTTP process, so a worker would race it')
  const store = openStore(config.dbPath, { slowQueryMs: config.metrics.slowQueryMs })
  const runner = createRunner(config)
  const mailer = createMailer(config)
  const instances = new InstanceManager(store, config)
  const githubApp = new GithubApp(config)
  const jobs = new Jobs(store, config, runner, mailer, instances, githubApp)
  const worker = `worker:${process.pid}`
  loop = new WorkerLoop({
    store,
    worker,
    leaseMs: JOB_LEASE_MS,
    maxActive: config.runner.maxActiveJobs,
    heartbeats: new LeaseHeartbeats(),
    // #1389: the same dispatch path the in-process dispatcher uses. `heartbeat:
    // false` because the loop above already owns the one renewal timer for the
    // lease it claimed at `tick()`; a second timer for one lease is the
    // duplication this card forbids.
    runJob: (job) => jobs.dispatchClaimed(job, worker, { heartbeat: false }),
    idleWaitMs: IDLE_WAIT_MS,
  })
  const code = await loop.run()
  log.info('worker stopped', { code })
  process.exit(code)
} catch (error) {
  // A missing or invalid `DB_PATH`, a store that cannot open, and a configuration
  // that cannot load all land here, and none of them falls through to a clean `0`.
  log.error('worker cannot start', { error: String(error) })
  process.exit(1)
}
