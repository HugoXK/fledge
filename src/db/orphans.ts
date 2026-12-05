// The startup orphan sweep, kept beside the store rather than inside it.
//
// `src/db.ts` is at its recorded size ceiling (`scripts/lib/arch-grandfather.json`)
// and the gate refuses growth, so #1568's fourth settings family lands here
// instead of as another loop in that file. The rules are the ones the method
// carried: every family is reclaimed by the row it names, never by age, because
// a live job's marker is what deduplicates the next pass.
//
// `ownership_refusal:<job id>:<pull request url>` is the one key that needs a
// parse: the job id is the first segment after the prefix and the url that
// follows brings colons of its own, so `split(':')[1]` would read `https`.

export interface OrphanSweepStore {
  all<T>(sql: string, ...params: unknown[]): T[]
  listSettings(prefix: string): Array<{ key: string; value: string }>
  deleteSetting(key: string): void
  runChanges(sql: string, ...params: unknown[]): number
  deleteExpiredJobTokens(): void
}

// A type literal, not an interface: `log.info` takes a `LogFields` index
// signature, and only an anonymous object type gets the implicit one.
export type OrphanSweepResult = {
  retries: number
  followups: number
  refusals: number
  jobEvents: number
  instances: number
}

export function sweepOrphans(store: OrphanSweepStore): OrphanSweepResult {
  const jobs = new Set(store.all<{ id: string }>('SELECT id FROM jobs').map((row) => row.id))
  const repos = new Set(store.all<{ id: string }>('SELECT id FROM repos').map((row) => row.id))
  let retries = 0
  for (const row of store.listSettings('retry_pending:')) {
    if (jobs.has(row.key.slice('retry_pending:'.length))) continue
    store.deleteSetting(row.key)
    retries += 1
  }
  let followups = 0
  for (const row of store.listSettings('merge_reconcile:')) {
    if (jobs.has(row.key.slice('merge_reconcile:'.length))) continue
    store.deleteSetting(row.key)
    followups += 1
  }
  for (const row of store.listSettings('pending_followup:')) {
    const repoId = row.key.split(':')[1] ?? ''
    if (repos.has(repoId)) continue
    store.deleteSetting(row.key)
    followups += 1
  }
  let refusals = 0
  for (const row of store.listSettings('ownership_refusal:')) {
    const jobId = row.key.slice('ownership_refusal:'.length).split(':')[0] ?? ''
    if (jobs.has(jobId)) continue
    store.deleteSetting(row.key)
    refusals += 1
  }
  const jobEvents = store.runChanges('DELETE FROM job_events WHERE job_id NOT IN (SELECT id FROM jobs)')
  const instances = store.runChanges('DELETE FROM repo_instances WHERE repo_id NOT IN (SELECT id FROM repos)')
  store.deleteExpiredJobTokens()
  return { retries, followups, refusals, jobEvents, instances }
}
