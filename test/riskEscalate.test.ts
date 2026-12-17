import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #869: a T1 tip — tests, public assets — needed no independent PASS, so a
// test-only pull request could delete or weaken an assertion while `ci-ok` stayed
// green and changed-lines coverage stayed flat, and a `public/` change could ship
// client-side script the same way. The path rule alone cannot see that, so the
// rules now raise a tier by what the diff does to a file, and both readers — the
// CI job over `git diff` and the gates over the pull-request file list — go
// through the same classifier.

const rulesPath = fileURLToPath(new URL('../.github/agent/risk-rules.json', import.meta.url))
const riskModule = (await import('../scripts/lib/risk.mjs')) as {
  classify: (files: string[], diffText: string, rules?: unknown) => { tier: string; basis: string }
  tierForChanges: (changes: Array<{ path: string; patch?: string }>, rules?: unknown) => { tier: string; basis: string }
  tierForFiles: (files: string[], rules?: unknown) => { tier: string; basis: string }
  linesOfPatch: (patch: string) => { removed: string[]; added: string[] }
}

const rules = JSON.parse(readFileSync(rulesPath, 'utf8')) as unknown

/** A `git diff --unified=0` block for one file, from removed and added lines. */
function unifiedDiff(path: string, removed: string[], added: string[]): string {
  const body = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${String(removed.length)} +1,${String(added.length)} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ]
  return body.join('\n')
}

/** The patch shape the pull-request files API returns for one file. */
function apiPatch(removed: string[], added: string[]): string {
  return [
    `@@ -1,${String(removed.length)} +1,${String(added.length)} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join('\n')
}

test('a test-only diff that deletes an assertion is T2, so it needs a PASS', () => {
  const diff = unifiedDiff('test/example.test.ts', [
    "  assert.equal(page.statusCode, 200)",
    "  assert.equal(store.scheduleForRepo(repo.id)?.status, 'paused')",
  ], [
    "  assert.equal(page.statusCode, 200)",
  ])
  const result = riskModule.classify(['test/example.test.ts'], diff, rules)
  assert.equal(result.tier, 'T2', 'a deleted assertion must not merge without a review')
  assert.match(result.basis, /test\/example\.test\.ts/)
})

test('a test-only diff that adds an always-true assertion is T2', () => {
  const diff = unifiedDiff('test/example.test.ts', [], [
    "test('it works', () => {",
    "  assert.ok(true)",
    "})",
  ])
  const result = riskModule.classify(['test/example.test.ts'], diff, rules)
  assert.equal(result.tier, 'T2', 'assert.ok(true) proves nothing and must be reviewed')
})

test('a test-only diff that only adds a fixture or a new case stays T1', () => {
  const diff = unifiedDiff('test/example.test.ts', [], [
    "  const fixture = { name: 'x', status: 'paused' }",
    "  assert.equal(fixture.status, 'paused')",
  ])
  const result = riskModule.classify(['test/example.test.ts'], diff, rules)
  assert.equal(result.tier, 'T1', 'pure test data and new assertions keep the cheap tier')
})

test('a client-side script under public/ is T2 by path', () => {
  assert.equal(riskModule.tierForFiles(['public/app.js'], rules).tier, 'T2')
  assert.equal(riskModule.tierForFiles(['public/theme/app.mjs'], rules).tier, 'T2')
  assert.equal(riskModule.tierForFiles(['public/site.css'], rules).tier, 'T1', 'styles stay T1')
})

test('a public/ page that adds an inline script is T2', () => {
  const result = riskModule.tierForChanges([{
    path: 'public/index.html',
    patch: apiPatch(['<div id="app"></div>'], ['<div id="app"></div>', '<script>location.hash = "#x"</script>']),
  }], rules)
  assert.equal(result.tier, 'T2', 'an inline script runs in a browser and needs a review')
})

// #1941: HTML tag names are case-insensitive in a browser, but the escalation
// pattern was compiled case-sensitively. Only this rule can afford the flag:
// the always-true-assertion rule has a case-sensitive, lower-case control.
test('a public/ page that adds an uppercase inline script is T2', () => {
  const result = riskModule.tierForChanges([{
    path: 'public/index.html',
    patch: apiPatch([], ['<SCRIPT>alert(1)</SCRIPT>']),
  }], rules)
  assert.equal(result.tier, 'T2', 'HTML tag names are case-insensitive, so an uppercase script needs a review')
})

test('a public/ patch that adds a line beginning ++ is still T2', () => {
  const result = riskModule.tierForChanges([{
    path: 'public/index.html',
    patch: apiPatch([], ['++ <script>alert(1)</script>']),
  }], rules)
  assert.equal(result.tier, 'T2', 'the `+++` patch line is added content, not a file header')
})

test('the inline-script flag does not make every escalation case-insensitive', () => {
  const result = riskModule.tierForChanges([{
    path: 'test/example.test.ts',
    patch: apiPatch([], ['ASSERT.OK(TRUE)']),
  }], rules)
  assert.equal(result.tier, 'T1', 'the always-true-assertion rule stays case-sensitive')
})

test('linesOfPatch drops real headers but keeps content beginning --- or +++', () => {
  const patch = [
    'diff --git a/public/index.html b/public/index.html',
    '--- a/public/index.html',
    '+++ b/public/index.html',
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    '--- <script>old</script>',
    '+++ <script>new</script>',
  ].join('\n')
  const lines = riskModule.linesOfPatch(patch)
  assert.deepEqual(lines.removed, ['old', '-- <script>old</script>'])
  assert.deepEqual(lines.added, ['new', '++ <script>new</script>'])
})

// The fallback after tierForChanges reads any file the caller did not list.
// It used its own prefix filter, so a pattern added in a `+++` content line
// was invisible there as well. The parser is now shared.
test('classify reads a T3 pattern from an unlisted file when content begins ++', () => {
  const diff = unifiedDiff('scripts/tool.mjs', [], ['++ import { execFileSync } from "node:child_process"'])
  const result = riskModule.classify(['README.md'], diff, rules)
  assert.equal(result.tier, 'T3')
  assert.match(result.basis, /child_process/)
})

test('a test file the API returned no patch for cannot be raised, and is not guessed', () => {
  const result = riskModule.tierForChanges([{ path: 'test/example.test.ts' }], rules)
  assert.equal(result.tier, 'T1', 'nothing is inferred from lines nobody read')
})

test('the gates read the pull-request patches, not the file list alone', () => {
  const deleting = riskModule.tierForChanges([{
    path: 'test/example.test.ts',
    patch: apiPatch(["  assert.equal(a, 1)"], []),
  }], rules)
  assert.equal(deleting.tier, 'T2')

  const fixtureOnly = riskModule.tierForChanges([{
    path: 'test/example.test.ts',
    patch: apiPatch([], ["  const fixture = 1"]),
  }], rules)
  assert.equal(fixtureOnly.tier, 'T1')
})

test('a src/ change keeps its own tier and the strictest file still wins', () => {
  const mixed = riskModule.tierForChanges([
    { path: 'docs/deploy.md', patch: apiPatch(['old'], ['new']) },
    { path: 'test/example.test.ts', patch: apiPatch([], ["  const fixture = 1"]) },
  ], rules)
  assert.equal(mixed.tier, 'T1', 'docs plus a fixture is still T1')

  const withSource = riskModule.tierForChanges([
    { path: 'test/example.test.ts', patch: apiPatch([], ["  const fixture = 1"]) },
    { path: 'src/app.ts', patch: apiPatch(['old'], ['new']) },
  ], rules)
  assert.equal(withSource.tier, 'T2', 'a src file decides its own tier')
})

// #1701: `src/flybot/**` falls under the `src/**` rule, so a diff that read and
// decrypted `bridge_token_enc` there still computed T2 and merged on a T2 review.
// The escalation names the identifiers instead of the directory, because the same
// directory also holds instance lifecycle code with no token surface.
test('#1701 the bridge token surface raises src/flybot to T3 and nothing else does', () => {
  const path = 'src/flybot/instances.ts'
  // Both readers apply `diffPatterns` (#1701): naming only the reader that
  // happened to work would pass for the wrong reason.
  const decrypted = riskModule.classify([path], unifiedDiff(path, ['  return decryptSecret(row.bridge_token_enc)'], ['  return decryptSecret(row.bridge_token_enc, key)']), rules)
  assert.equal(decrypted.tier, 'T3')
  assert.match(decrypted.basis, /diff pattern/)

  // The gate and `pr-lint` read `tierForChanges`, so a rule that only reached
  // `classify()` would raise the CI risk job's tier and leave the gate deciding a
  // PASS at T2 — #1701 one layer up. Both readers must agree.
  const viaChanges = riskModule.tierForChanges([{
    path,
    patch: apiPatch(['  return decryptSecret(row.bridge_token_enc)'], ['  return decryptSecret(row.bridge_token_enc, key)']),
  }], rules)
  assert.equal(viaChanges.tier, 'T3', 'the reader the gate and pr-lint use raises the same tier')

  // A pull-request patch carries context lines. Only the lines the diff changes
  // decide the tier, so a hunk that merely sits next to the token surface stays
  // T2 and cannot cost a T3 seat.
  const contextOnly = riskModule.tierForChanges([{
    path,
    patch: [
      '@@ -1,3 +1,3 @@',
      '  async function refresh(row: Row) {',
      '    const key = row.key',
      '    return decryptSecret(row.bridge_token_enc)',
      '  }',
      '  const label = "old"',
      '+  const label = "new"',
    ].join('\n'),
  }], rules)
  assert.equal(contextOnly.tier, 'T2', 'a context line nobody changed does not raise the tier')

  const lifecycle = riskModule.classify([path], unifiedDiff(path, ['  const name = "old"'], ['  const name = "new"']), rules)
  assert.equal(lifecycle.tier, 'T2', 'the directory alone is not a token surface')
})

// #1576: the path rule was not the only consumer that saw the caller's spelling.
// The escalation loop matched the raw `change.path`, so a deleted assertion in
// `./test/x.test.ts` stayed T1 while the bare spelling was T2. The path names the
// same file; the escalation must see the same path the file rule saw.
test('#1576 a deleted assertion is T2 when the path is spelled ./test/x.test.ts', () => {
  const result = riskModule.tierForChanges([{
    path: './test/x.test.ts',
    patch: apiPatch(["  assert.equal(page.statusCode, 200)"], []),
  }], rules)
  assert.equal(result.tier, 'T2', 'the ./ spelling must not evade the deleted-assertion escalation')
  assert.match(result.basis, /\.\/test\/x\.test\.ts/)
})

// classify reads the patch map by the path the caller supplied. A diff header
// names the file bare while the pull-request file list can spell it `./...`, and
// the lookup used to miss, leaving an unread patch at T1.
test('#1576 classify reads the patch under every spelling of the same path', () => {
  for (const headerPath of ['test/x.test.ts', './test/x.test.ts']) {
    const diff = unifiedDiff(headerPath, ["  assert.equal(page.statusCode, 200)"], [])
    const result = riskModule.classify(['./test/x.test.ts'], diff, rules)
    assert.equal(result.tier, 'T2', `a deleted assertion under ${headerPath} must be T2`)
  }
})

test('#1576 classify keeps the script spellings at T3', () => {
  for (const path of ['./scripts/receipt.mjs', './scripts/', 'scripts/', 'scripts//receipt.mjs']) {
    assert.equal(riskModule.classify([path], '', rules).tier, 'T3', `${path} is under scripts/**`)
  }
})

test('#1576 a plain source path is still T2', () => {
  const diff = unifiedDiff('src/app.ts', ['old'], ['new'])
  assert.equal(riskModule.classify(['src/app.ts'], diff, rules).tier, 'T2')
  assert.equal(riskModule.tierForChanges([{
    path: 'src/app.ts',
    patch: apiPatch(['old'], ['new']),
  }], rules).tier, 'T2')
})
