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
  audit(userId: string | null, action: string, detail: string | null): void
}

// A type literal, not an interface: `log.info` takes a `LogFields` index
// signature, and only an anonymous object type gets the implicit one.
export type OrphanSweepResult = {
  retries: number
  reconciles: number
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
    const jobId = row.key.slice('retry_pending:'.length)
    if (jobs.has(jobId)) continue
    // #1714: a retry is a promise to a user, so the sweep names the drop the way
    // the live path does (`dropRetry` writes `job.retry_dropped`) instead of
    // leaving the aggregate counter as the only evidence.
    store.audit(null, 'job.retry_dropped', `${jobId}: job_unavailable sweep=startup`.slice(0, 600))
    store.deleteSetting(row.key)
    retries += 1
  }
  let reconciles = 0
  for (const row of store.listSettings('merge_reconcile:')) {
    if (jobs.has(row.key.slice('merge_reconcile:'.length))) continue
    store.deleteSetting(row.key)
    reconciles += 1
  }
  let followups = 0
  // #1702: the release pass names every follow-up it drops and takes the
  // `pending_followup_tries:` row with it; this sweep is the other door to the
  // same loss, so it writes the same action and code and reclaims the sibling.
  // The repository id is the first segment after the prefix — repository ids hold
  // no `:` — and an empty one cannot name a repository, so it is malformed rather
  // than live.
  for (const row of store.listSettings('pending_followup:')) {
    const rest = row.key.slice('pending_followup:'.length)
    const repoId = rest.split(':')[0] ?? ''
    const malformed = repoId === ''
    if (!malformed && repos.has(repoId)) continue
    store.deleteSetting(row.key)
    store.deleteSetting(`pending_followup_tries:${rest}`)
    const code = malformed ? 'malformed_key' : 'repo_unavailable'
    store.audit(null, 'trigger.follow_up_dropped', `${repoId} ${row.key} code=${code} sweep=startup`.slice(0, 600))
    followups += 1
  }
  // A tries row whose repository is gone is reclaimed on its own: a crash between
  // the two deletes above would otherwise leave it here forever, since the family
  // has no retention entry.
  for (const row of store.listSettings('pending_followup_tries:')) {
    const rest = row.key.slice('pending_followup_tries:'.length)
    const repoId = rest.split(':')[0] ?? ''
    if (repos.has(repoId)) continue
    store.deleteSetting(row.key)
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
  return { retries, reconciles, followups, refusals, jobEvents, instances }
}
