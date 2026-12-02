import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readLeases } from '../scripts/lib/workerState.mjs'

// #1389: the entrypoint's own contract is its exit codes, and only a process can
// show those. The lifecycle behind them is asserted on the store in
// `test/workerLoop.test.ts`; here the worker is started the way a supervisor
// starts it and killed the way systemd kills it.
//
// `1` is the code that must never be a clean `0`: a store that cannot open and a
// configuration that cannot load both end the process before any claim.

const ENTRY = new URL('../src/worker.ts', import.meta.url).pathname
const ROOT = new URL('..', import.meta.url).pathname

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'fledge-worker-entry-'))
}

function childEnv(values: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    TMPDIR: join(tmpdir(), 'fledge-worker-entry-tmp'),
    // A deployment variable that reached this shell must not decide the fixture.
    DATABASE_URL: undefined,
    TOKEN_ENCRYPTION_KEYS_FILE: undefined,
    QUEUE_DISPATCH: undefined,
    ...values,
  }
  // A deployment variable that reached this shell must not decide the fixture.
  delete env.DATABASE_URL
  delete env.TOKEN_ENCRYPTION_KEYS_FILE
  mkdirSync(String(env.TMPDIR), { recursive: true })
  return env
}

function run(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], { cwd: ROOT, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    // A fixture that should fail before claiming must not hang the suite: a
    // worker that stayed alive here is itself the finding, so it is killed and
    // its output is reported instead.
    const guard = setTimeout(() => child.kill('SIGKILL'), 20_000)
    child.on('close', (code) => {
      clearTimeout(guard)
      resolve({ code, stdout, stderr })
    })
  })
}

async function untilChildLine(child: ChildProcess, needle: string, timeoutMs = 20_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the worker never logged ${needle}`)), timeoutMs)
    const onData = (chunk: Buffer): void => {
      if (!chunk.toString().includes(needle)) return
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      resolve()
    }
    child.stdout?.on('data', onData)
  })
}

test('#1389 a store that cannot be opened exits 1 with a named error and never a clean 0', async () => {
  const dir = tempDir()
  // A directory where the database file should be: the open itself must fail.
  const asDirectory = join(dir, 'fledge.db')
  mkdirSync(asDirectory)
  const result = await run(childEnv({ DB_PATH: asDirectory, DATA_DIR: dir, QUEUE_DISPATCH: 'true' }))
  assert.equal(result.code, 1, `expected exit 1, got ${result.code}: ${result.stderr}`)
  assert.match(result.stderr, /"msg":"worker cannot start"/)
})

test('#1389 a database path that cannot be created exits 1', async () => {
  // A regular file where a parent directory should be: `mkdirSync` and the
  // SQLite open both fail, so the worker never reaches a claim.
  const dir = tempDir()
  const blocker = join(dir, 'not-a-directory')
  writeFileSync(blocker, 'x\n')
  const result = await run(childEnv({ DB_PATH: join(blocker, 'fledge.db'), DATA_DIR: dir, QUEUE_DISPATCH: 'true' }))
  assert.equal(result.code, 1, `expected exit 1, got ${result.code}: ${result.stderr}`)
  assert.match(result.stderr, /"msg":"worker cannot start"/)
})

test('#1389 a configuration that cannot load exits 1 before any claim', async () => {
  const dir = tempDir()
  const result = await run(childEnv({ DB_PATH: join(dir, 'fledge.db'), DATA_DIR: dir, NODE_ENV: 'not-an-environment', QUEUE_DISPATCH: 'true' }))
  assert.equal(result.code, 1, `expected exit 1, got ${result.code}: ${result.stderr}`)
  assert.match(result.stderr, /"msg":"worker cannot start"/)
})

test('#1389 a worker without QUEUE_DISPATCH refuses to start instead of racing the inline dispatcher', async () => {
  const dir = tempDir()
  // The store path is valid here, so the only thing that can stop the process is
  // the dispatch precondition: inline dispatch in the HTTP process would let both
  // processes claim one row.
  const result = await run(childEnv({ DB_PATH: join(dir, 'fledge.db'), DATA_DIR: dir }))
  assert.equal(result.code, 1, `expected exit 1, got ${result.code}: ${result.stderr}`)
  assert.match(result.stderr, /"msg":"worker cannot start"/)
  assert.match(result.stderr, /QUEUE_DISPATCH is not true/)
})

test('#1389 an idle worker stops on SIGTERM, exits 0 and holds no lease', async () => {
  const dir = tempDir()
  const dbPath = join(dir, 'fledge.db')
  const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
    cwd: ROOT,
    env: childEnv({ DB_PATH: dbPath, DATA_DIR: dir, QUEUE_DISPATCH: 'true' }),
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const exited = new Promise<number | null>((resolve) => {
    child.on('close', (code) => resolve(code))
  })

  // The first line proves the store opened; the loop may or may not be claiming
  // yet, and both ends are the same clean stop.
  await untilChildLine(child, 'database ready')
  child.kill('SIGTERM')
  assert.equal(await exited, 0, `an idle worker exits 0: ${stderr}`)
  assert.deepEqual(readLeases(dbPath), [], 'the stopped worker left no lease behind')
})
