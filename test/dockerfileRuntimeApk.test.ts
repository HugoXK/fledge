import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// CVE-2026-124709: `node:22-alpine` (alpine 3.24) ships libcrypto3/libssl3
// 3.5.9-r0, and the `docker` job scans only the final stage. A runtime-stage
// refresh is the fix; this test pins it so a later Dockerfile edit cannot drop
// the only step that clears the scan without turning this suite red.

const FROM = /^FROM\s+\S+\s+AS\s+runtime\s*$/i
const UPGRADE = /^RUN\s+apk\s+upgrade\s+--no-cache\s+(.+)$/

test('the runtime stage refreshes libcrypto3 and libssl3 before dropping to node', () => {
  const lines = readFileSync(fileURLToPath(new URL('../Dockerfile', import.meta.url)), 'utf8').split('\n')
  const start = lines.findIndex((line) => FROM.test(line.trim()))
  assert.notEqual(start, -1, 'the Dockerfile must declare `FROM … AS runtime`')
  const next = lines.findIndex((line, index) => index > start && /^FROM\s/i.test(line.trim()))
  const stage = lines.slice(start + 1, next === -1 ? lines.length : next)

  const upgrade = stage.findIndex((line) => UPGRADE.test(line.trim()))
  assert.notEqual(
    upgrade,
    -1,
    'Dockerfile: the runtime stage needs `RUN apk upgrade --no-cache libcrypto3 libssl3`; without it the image keeps 3.5.9-r0 and trivy reports CVE-2026-124709',
  )
  assert.deepEqual(
    UPGRADE.exec(stage[upgrade]!.trim())?.[1]?.split(/\s+/).sort(),
    ['libcrypto3', 'libssl3'],
    'name exactly the two reported packages: a bare `apk upgrade` moves the whole image, and the `openssl` CLI package is not installed here',
  )
  assert.equal(
    upgrade,
    stage.findIndex((line) => /^RUN\s/.test(line.trim())),
    'the refresh must be the first runtime-stage RUN, before packages are layered over it',
  )

  const user = stage.findIndex((line) => /^USER\s+node\s*$/.test(line.trim()))
  assert.ok(user > upgrade, 'the refresh must run while the stage is still root, before `USER node`')
})
