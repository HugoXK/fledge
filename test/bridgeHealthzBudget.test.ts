// A spawned bridge imports its whole runtime before it listens, so `startBridge`'s
// wait for `/healthz` is a fixture budget rather than a product timeout. Two
// full-suite runs failed a *green* bridge at 10.1 s, each in a different suite,
// while the same file passed alone — so the budget is generous now. The other
// half of that wait was worse: a bridge that died on its first line still burned
// the whole deadline and reported "did not answer", hiding the reason it never
// could. This case pins the failure that must be reported as itself.

import test from 'node:test'
import assert from 'node:assert/strict'
import { startBridge } from './helpers.js'
import { testConfig } from './helpers.js'

test('a bridge that exits before listening reports its exit, not a deadline', async () => {
  const config = testConfig()
  // `MODEL_PROXY_PORT > 0` without the gateway trio is the bridge's own first-line
  // refusal: it prints what is missing and exits 1 before it ever binds a port.
  await assert.rejects(
    startBridge({ web: 'http://127.0.0.1:1', log: config.dataDir + '/missing-dsh.log', env: { MODEL_PROXY_PORT: '45999' } }),
    /exited before it answered \/healthz \(1\)/,
  )
})
