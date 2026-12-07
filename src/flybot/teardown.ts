import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { RepoInstanceRow, Store } from '../db.js'
import { nowIso } from '../lib/time.js'

// #1682 teardown path rules. A `repo_instances` row is the only pointer to a
// workspace directory, so everything that names the delete target is decided
// here from the authoritative `repos` row; `InstanceManager` only carries out
// the plan and records the outcome.

export type RemoveTree = (path: string) => void

// `safe()` in instances.ts keeps `.` and `..` intact because they are dot
// characters, so an id spelled that way would join into a parent component.
// Generated ids are `usr_`/`repo_` plus hex, so nothing legitimate uses them.
function usableId(value: string): boolean {
  return value !== '.' && value !== '..'
}

export type TeardownPlan = { ok: true; workspace: string } | { ok: false }

// One value for the whole teardown: the delete target is `dirname()` of the
// data directory that was validated, never `dirname()` of the raw row string,
// so `data/.` and `data/../data` still delete the workspace instead of leaving
// `bridge.env` behind. The workspace must also be the repository's real path,
// strictly inside the instance root and reached without a symlink: `resolve()`
// is lexical, so an ancestor link would otherwise let `rmSync` walk out.
export function planTeardown(input: {
  dataDir: string
  expectedData: string
  instanceRoot: string
  ownerId: string
  repoId: string
}): TeardownPlan {
  if (!usableId(input.ownerId) || !usableId(input.repoId)) return { ok: false }
  if (resolve(input.dataDir) !== resolve(input.expectedData)) return { ok: false }
  const workspace = dirname(resolve(input.dataDir))
  const root = resolve(input.instanceRoot)
  if (workspace === root) return { ok: false }
  const path = relative(root, workspace)
  if (path === '' || path.startsWith('..') || isAbsolute(path)) return { ok: false }
  let current = root
  try {
    for (const part of path.split(sep)) {
      current = join(current, part)
      if (lstatSync(current).isSymbolicLink()) return { ok: false }
    }
    const realRoot = realpathSync(root)
    const realWorkspace = realpathSync(workspace)
    const realPath = relative(realRoot, realWorkspace)
    if (realPath === '' || realPath.startsWith('..') || isAbsolute(realPath)) return { ok: false }
  } catch {
    return { ok: false }
  }
  return { ok: true, workspace }
}

// The row only goes when the validated target is actually gone: a silent no-op
// delete must not erase the pointer to a directory that survived.
export function deleteWorkspace(workspace: string, removeTree: RemoveTree | null): void {
  if (removeTree !== null) removeTree(workspace)
  else rmSync(workspace, { recursive: true, force: true })
  if (existsSync(workspace)) throw new Error('the workspace directory still exists after the delete')
}

type TeardownWrites = Pick<Store, 'updateRepoInstance' | 'audit'>

export function refuseTeardown(store: TeardownWrites, instance: RepoInstanceRow, repoId: string): never {
  const detail = `teardown refused: ${repoId}`
  store.updateRepoInstance(repoId, { last_error: detail, updated_at: nowIso() })
  store.audit(instance.user_id, 'flybot.instance.teardown_refused', detail)
  throw new Error(`workspace directory for ${repoId} is outside the instance root`)
}

export function failDelete(store: TeardownWrites, repoId: string, text: string): never {
  const detail = `the workspace directory could not be deleted: ${text}`.slice(0, 500)
  store.updateRepoInstance(repoId, { status: 'teardown_failed', last_error: detail, updated_at: nowIso() })
  throw new Error(`workspace directory for ${repoId} could not be removed`)
}
