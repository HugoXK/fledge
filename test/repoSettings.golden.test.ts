// #1226: the repository page's settings column moved out of the `repoPage`
// literal into a typed model rendered by `src/views/repo/settings.ts`. The
// goldens under `test/goldens/repo-settings/` were captured from the unmodified
// renderer, so a byte that moves is a regression, not a matter of taste.
//
// Regenerate only when the same commit deliberately changes the column:
//
//   UPDATE_GOLDENS=1 npx tsx --test test/repoSettings.golden.test.ts
//
// The slice is the settings column alone: the `data-repo-section="settings"`
// wrapper opens before it and the danger section is the cut, so what is compared
// starts at `  <section class="cols">` and ends at its own `</section>`. Nothing
// outside the column can make this suite red, and no whitespace is normalized —
// the whole point is that the move changed nothing, including indentation.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { Store } from '../src/db.js'
import { repoPage } from '../src/views/pages.js'
import { makeUser, testConfig } from './helpers.js'

const DIR = new URL('./goldens/repo-settings/', import.meta.url)
const UPDATE = process.env.UPDATE_GOLDENS === '1'

interface Fixture {
  name: string
  permission: string
  repoRole: string
  instance: boolean
}

// The three cards the column branches on: a maintainer who may change
// everything, a developer who may change nothing, and a repo whose bridge is
// gone. A fourth shape would add a branch the column does not have.
const FIXTURES: Fixture[] = [
  { name: 'owner', permission: 'admin', repoRole: 'maintainer', instance: true },
  { name: 'developer', permission: 'read', repoRole: 'developer', instance: true },
  { name: 'disabled', permission: 'admin', repoRole: 'maintainer', instance: false },
]

function fixture(store: Store, spec: Fixture): string {
  const user = makeUser(store, { login: `golden-${spec.name}`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_golden_${spec.name}`,
    userId: user.id,
    owner: 'octo',
    name: `golden-${spec.name}`,
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission: spec.permission,
    repoRole: spec.repoRole,
    goal: 'Ship the settings column',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  if (spec.instance) {
    store.saveRepoInstance({
      repo_id: repo.id,
      user_id: user.id,
      container: `fledge-golden-${spec.name}`,
      network: 'n',
      data_dir: `/tmp/golden-${spec.name}`,
      bridge_script: '/tmp/bridge',
      dsh_port: 1,
      bridge_port: 2,
      model_port: 3,
      model_bind: '127.0.0.1',
      image: 'image',
      status: 'ready',
      chief_session: 'c',
      team_json: null,
      bridge_token_enc: 'x',
      bridge_pid: null,
      log_pid: null,
      last_error: null,
      created_at: '2026-11-15T08:00:00.000Z',
      updated_at: '2026-11-15T08:00:00.000Z',
      last_health_at: '2026-11-15T08:00:00.000Z',
    })
  }
  const html = repoPage({
    config: testConfig(),
    locale: 'zh',
    viewer: { user, csrfToken: 'test-csrf-token' },
    repo,
    instance: spec.instance ? store.getRepoInstance(repo.id) : undefined,
    jobs: [],
  })
  const at = html.split('data-repo-section="settings"')
  assert.equal(at.length, 2, `${spec.name}: the settings marker must occur once`)
  const tagEnd = at[1]!.indexOf('>')
  assert.notEqual(tagEnd, -1, `${spec.name}: the settings section tag must close`)
  const content = at[1]!.slice(tagEnd + 1)
  const start = content.indexOf('</section><section class="repo-section" id="danger"')
  assert.notEqual(start, -1, `${spec.name}: the danger section must follow the settings section`)
  const column = content.slice(0, start)
  assert.ok(column.startsWith('  <section class="cols">'), `${spec.name}: the slice must start at the column`)
  assert.ok(column.endsWith('</section>'), `${spec.name}: the slice must end at the column's close`)
  return column
}

// The first difference, described for a human; `null` when the two are equal.
function firstDifference(actual: string, expected: string): string | null {
  if (actual === expected) return null
  const a = actual.split('\n')
  const b = expected.split('\n')
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      const show = (line: string | undefined): string => (line === undefined ? '<end of file>' : JSON.stringify(line.slice(0, 300)))
      return `line ${i + 1} differs\n  rendered: ${show(a[i])}\n  golden:   ${show(b[i])}`
    }
  }
  return `same lines but different bytes (${actual.length} vs ${expected.length})`
}

function goldenPath(name: string): URL {
  return new URL(`${name}.html`, DIR)
}

for (const spec of FIXTURES) {
  test(`repo settings column renders byte-identically: ${spec.name}`, () => {
    const store = new Store(':memory:')
    try {
      const rendered = fixture(store, spec)
      if (UPDATE) {
        writeFileSync(goldenPath(spec.name), rendered)
        return
      }
      const golden = readFileSync(goldenPath(spec.name), 'utf8')
      const difference = firstDifference(rendered, golden)
      assert.equal(difference, null, `the settings column moved (${spec.name})\n${difference ?? ''}`)
    } finally {
      store.close()
    }
  })
}

test('the goldens differ from each other, so each fixture proves its own branch', () => {
  const owner = readFileSync(goldenPath('owner'), 'utf8')
  const developer = readFileSync(goldenPath('developer'), 'utf8')
  const disabled = readFileSync(goldenPath('disabled'), 'utf8')
  assert.notEqual(owner, developer, 'a maintainer and a developer must not render the same column')
  assert.notEqual(owner, disabled, 'a repo with a bridge and one without must not render the same column')
  assert.match(owner, /<option value="maintainer" selected>/)
  assert.match(developer, /<option value="developer" selected>/)
  assert.match(owner, /<input type="checkbox" name="autoMerge" value="1"   \/>/)
  assert.match(developer, /<input type="checkbox" name="autoMerge" value="1"  disabled \/>/)
})

test('the comparison is real: one added byte fails the golden check', () => {
  const store = new Store(':memory:')
  try {
    const rendered = fixture(store, FIXTURES[0]!)
    const golden = readFileSync(goldenPath('owner'), 'utf8')
    assert.equal(firstDifference(rendered, golden), null)
    assert.notEqual(firstDifference(rendered, `${golden} `), null, 'a trailing byte must be caught')
    assert.notEqual(firstDifference(rendered.replace('迭代目标', '迭代目標'), golden), null, 'a changed character must be caught')
  } finally {
    store.close()
  }
})
