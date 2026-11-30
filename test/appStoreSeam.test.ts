import test from 'node:test'
import assert from 'node:assert/strict'

import { hasPlatformFundedRepo, jobStrategyView, ownModelConfigured, platformQuotaPausesSomething } from '../src/app.js'
import type { JobRow, RepoRow, UserRow } from '../src/db.js'
import type { JobsStore, ModelProvidersStore } from '../src/store.js'

// #1403: a fake typed by one declared group must drive the helper that reads that
// unit — at the base these helpers took the concrete `Store` and this file did not
// compile. A method the unit does not read throws instead of returning `undefined`,
// so a helper reaching outside its declared group fails here rather than passing.
function seam<T>(impl: Partial<T>): T {
  return new Proxy(impl, {
    get(target, key) {
      if (key in target) return target[key as keyof T]
      throw new Error(`store.${String(key)} is outside the unit this helper reads`)
    },
  }) as T
}

const repoOne = { id: 'repo_1' } as RepoRow
const repoTwo = { id: 'repo_2' } as RepoRow
const repos = [repoOne, repoTwo]
const user = (own: boolean): UserRow =>
  ({ id: 'user_1', own_llm_base_url: own ? 'https://model.example' : null, own_llm_key_enc: own ? 'enc' : null }) as UserRow

test('the checklist reads a selection, and only the model-provider unit', () => {
  const store = seam<ModelProvidersStore>({ listRepoModelSelection: (repoId) => (repoId === 'repo_2' ? [{} as never] : []) })
  assert.equal(ownModelConfigured(store, user(false), repos), true, 'one repository selecting its own model is enough')
  assert.equal(ownModelConfigured(store, user(false), [repoOne]), false, 'no selection and no legacy key is not an own model')
  assert.equal(ownModelConfigured(store, user(true), []), true, 'the legacy key stays a fact of the account')
})

test('the quota banner asks per repository, and only the model-provider unit', () => {
  const store = seam<ModelProvidersStore>({ platformFundedFor: (_user, repoId) => repoId === 'repo_2' })
  assert.equal(hasPlatformFundedRepo(store, user(true), repos), true, 'one funded repository keeps the account surfaced')
  assert.equal(platformQuotaPausesSomething(store, user(true), [repoOne], true), false, 'a mixed account keeps its own-model repository')
  assert.equal(platformQuotaPausesSomething(store, user(false), [repoOne], false), true, 'an account with no own model is always surfaced')
})

test('the strategy block reads one previous job, and only the jobs unit', () => {
  const previous = { id: 'job_1', repo_id: 'repo_1', strategy_hash: 'h1', strategy_version: 1, strategy_json: null } as JobRow
  const job = { id: 'job_2', repo_id: 'repo_1', strategy_hash: 'h2', strategy_version: 2, strategy_json: null } as JobRow
  const store = seam<JobsStore>({ previousStrategyJob: () => previous })
  const view = jobStrategyView(store, 'repo_1', job)
  // The whole block, not one field: a helper that calls the unit and drops its
  // answer returns the current job's pointers and no `previous`, and the shape
  // assertion is what catches that.
  assert.deepEqual(Object.keys(view).sort(), ['hash', 'previous', 'sections', 'version'])
  assert.equal(view.hash, 'h2', 'the current job keeps the job it was handed')
  assert.equal(view.version, 2)
  assert.deepEqual(view.previous, { jobId: 'job_1', hash: 'h1', version: 1, sections: null })
})
