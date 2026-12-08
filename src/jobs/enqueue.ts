// #1227: the admission chain is the part of a job that decides whether work
// starts at all. It owns the duplicate preflight, so it can be read without the
// 5k-line service beside it. `src/jobs/service.ts` keeps the delegating methods;
// the arguments are handed over explicitly instead of through `this`.

import type { Config } from '../config.js'
import type { RepoRow, Store } from '../db.js'
import type { EnqueueRefusalCode } from '../lib/failure.js'
import { log } from '../lib/log.js'
import { duplicateOutcome, issueNumberFromText } from '../lib/duplicates.js'
import { sourceForToken } from '../repos/source.js'
import type { GithubApp } from '../repos/app.js'
import { repoGithubToken } from '../repos/token.js'
import type { Runner } from './runner.js'

export interface EnqueueDeps {
  store: Store
  config: Config
  githubApp: GithubApp
  runner: Runner
}

export type DuplicatePreflight = { ok: boolean; error?: string; code?: EnqueueRefusalCode; detail?: string }

export async function duplicatePreflight(deps: EnqueueDeps, repo: RepoRow, goal: string, workItemId?: string): Promise<DuplicatePreflight> {
  // Only the FlyBot runner reads the upstream repository; the sibling
  // `preflight` in `src/jobs/service.ts` has the same guard at its first line.
  // Without it a deployment on another runner decrypted the repo token and made
  // GitHub reads it never made before this feature.
  if (deps.runner.name !== 'flybot') return { ok: true }
  const owner = repo.upstream_owner || repo.owner
  const name = repo.upstream_name || repo.name
  const repository = `${owner}/${name}`
  const item = workItemId === undefined ? undefined : deps.store.getWorkItem(workItemId)
  const issue = issueNumberFromText(item?.issue_url ?? goal, repository)
  if (issue === null) return { ok: true }
  try {
    const token = await repoGithubToken(repo, deps.config, deps.githubApp, deps.store)
    const client = sourceForToken(token, deps.config.github.apiBase)
    const outcome = await duplicateOutcome(
      issue,
      repository,
      await client.listOpenPullRequests(owner, name),
      () => client.listMergedPullRequests(owner, name),
      () => client.issueIsClosed(owner, name, issue),
    )
    if (outcome === null) return { ok: true }
    // #1747: the open read stopped at its page cap, so "no pull request in flight"
    // is not a fact this preflight can write. The work is admitted as before (this
    // preflight fails open by design); the record says the open check was partial
    // and how many rows it saw.
    if (outcome.kind === 'partial-inflight') {
      deps.store.audit(
        repo.user_id,
        'job.duplicate_work',
        `${repository} issue #${issue} -> duplicate check partial: ${outcome.read} open pull requests read, the open list continues past the page cap`,
      )
      deps.store.event('job_duplicate_work', {
        userId: repo.user_id,
        repoId: repo.id,
        meta: `issue=${issue};outcome=partial-inflight;read=${outcome.read}`.slice(0, 400),
      })
      return { ok: true }
    }
    // #1736: the merged read stopped at its page cap, so the absence of a match is
    // not evidence that nothing landed. The work is still admitted — this preflight
    // fails open by design — and the record says the check was partial instead of
    // writing "nothing landed" as a fact.
    if (outcome.kind === 'partial-history') {
      deps.store.audit(
        repo.user_id,
        'job.duplicate_work',
        `${repository} issue #${issue} -> duplicate check partial: ${outcome.read} most recently updated closed pull requests read, no match in that window`,
      )
      deps.store.event('job_duplicate_work', {
        userId: repo.user_id,
        repoId: repo.id,
        meta: `issue=${issue};outcome=partial;read=${outcome.read}`.slice(0, 400),
      })
      return { ok: true }
    }
    // #174: the two outcomes are recorded apart on purpose — an open pull request
    // is work in flight, a merged one is the fix already being in, and only the
    // second carries the commit that proves it. The record is the audit detail
    // and the event meta (no job row exists at this point, by design).
    const evidence =
      outcome.kind === 'already-fixed'
        ? ` (${outcome.mergeCommitSha ?? 'merge commit not reported'}, merged ${outcome.mergedAt.slice(0, 10)})`
        : ''
    deps.store.audit(
      repo.user_id,
      'job.duplicate_work',
      `${repository} issue #${issue} -> ${outcome.kind === 'already-fixed' ? 'already fixed by' : 'open PR'} ${outcome.url}${evidence}`,
    )
    deps.store.event('job_duplicate_work', {
      userId: repo.user_id,
      repoId: repo.id,
      meta: `issue=${issue};outcome=${outcome.kind};pr=${outcome.url}${outcome.kind === 'already-fixed' ? `;commit=${outcome.mergeCommitSha ?? ''}` : ''}`.slice(0, 400),
    })
    if (outcome.kind === 'already-fixed') {
      return {
        ok: false,
        code: 'ALREADY_FIXED',
        error: `这个 issue 的修复已经合入上游：${outcome.url}`,
        detail: outcome.url,
      }
    }
    return { ok: false, code: 'DUPLICATE_WORK', error: `已有 PR 覆盖这个 issue：${outcome.url}`, detail: outcome.url }
  } catch (error) {
    log.warn('duplicate preflight failed', { repo: repo.id, error: String(error) })
    return { ok: true }
  }
}
