import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// #1241: the port is only worth having if the job path cannot reach around it.
// These are the source-level halves of the contract; the behavioural half is in
// `sourceProviderContract.test.ts`.

const root = process.cwd()

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

function naming(dir: string, pattern: RegExp): string[] {
  return walk(join(root, dir))
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => relative(root, file))
    .sort()
}

test('#1241 AC: no file under src/jobs names the GitHub adapter', () => {
  assert.deepEqual(naming('src/jobs', /\bGithubClient\b/), [])
})

test('#1241 AC: the adapter is constructed only by the port factory and the adapter itself', () => {
  // `src/repos/source.ts` is the port's own factory and `src/repos/github.ts`
  // builds the client inside its own auth helpers (the card keeps those call
  // sites). #1652 moved the last caller, `src/app.ts`, onto `sourceForToken`.
  assert.deepEqual(naming('src', /new GithubClient\(/), ['src/repos/github.ts', 'src/repos/source.ts'])
})

test('#1241 AC: no file outside src/repos names the adapter', () => {
  // No allowlist any more: `src/app.ts` was the last entry and #1652 removed it.
  // A file appearing here is a module that keeps the GitHub shape instead of the
  // port, and the fix is a `SourceProvider` signature, never a second entry.
  // `\bGithubClient\b` is the class; `ReleaseGithubClient` in
  // `src/releases/release.ts` is a narrow two-method type for the tag writer, not
  // the adapter, so it does not count as a name.
  assert.deepEqual(
    naming('src', /\bGithubClient\b/).filter((file) => !file.startsWith('src/repos/')),
    [],
  )
})

test('#1241 AC: the job path builds clients through the port factory', () => {
  assert.deepEqual(naming('src/jobs', /sourceForToken\(/), ['src/jobs/enqueue.ts', 'src/jobs/reviewRouting.ts', 'src/jobs/service.ts'])
})

test('#1241 AC: every public adapter method is on the port or named adapter-internal', () => {
  const adapter = readFileSync(join(root, 'src/repos/github.ts'), 'utf8')
  const body = adapter.slice(adapter.indexOf('export class GithubClient'))
  const names = [
    ...new Set([...body.matchAll(/^  (?:async )?([a-zA-Z]\w*)\(/gm)].map((match) => match[1] ?? '')),
  ].filter((name) => name !== '' && name !== 'constructor')
  const declared = new Set(
    [...readFileSync(join(root, 'src/repos/source.ts'), 'utf8').matchAll(/^  (?:readonly )?([a-zA-Z]\w*)\(/gm)].map(
      (match) => match[1] ?? '',
    ),
  )
  // `prepareRepo` keeps its own call sites (decision 5 on #1241) and
  // `updateRelease` has no caller, so those four are adapter surface and the rest
  // is the port's. A new adapter method left out of the port fails here, which is
  // what keeps #1652 an import swap.
  const adapterInternal = ['createFork', 'getViewer', 'waitForRepo', 'updateRelease']
  assert.deepEqual(
    names.filter((name) => !declared.has(name) && !adapterInternal.includes(name)),
    [],
  )
})
