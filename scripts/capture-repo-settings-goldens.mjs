// Captures the repository page's settings column so the typed-model slice can
// prove it did not change a byte (#1226). Run from the tip whose renderer is
// still the inline literal:
//
//   npx tsx scripts/capture-repo-settings-goldens.mjs
//
// It renders `repoPage()` for the three fixtures the card names and writes the
// slice between `data-repo-section="settings">` and the danger section into
// `test/goldens/repo-settings/<fixture>.html`. The slice is the value of the
// settings literal itself: the marker's section wrapper opens before it and the
// wrapper's closing tag is the start of the cut, so what is written starts at
// `  <section class="cols">` and ends at its own `</section>`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { Store } from '../src/db.js'
import { repoPage } from '../src/views/pages.js'
import { makeUser, testConfig } from '../test/helpers.js'

const OUT = new URL('../test/goldens/repo-settings/', import.meta.url)
const FIXTURES = [
  { name: 'owner', permission: 'admin', repoRole: 'maintainer', instance: true },
  { name: 'developer', permission: 'read', repoRole: 'developer', instance: true },
  { name: 'disabled', permission: 'admin', repoRole: 'maintainer', instance: false },
]

const config = testConfig()
const store = new Store(':memory:')

function fixture({ name, permission, repoRole, instance }) {
  const user = makeUser(store, { login: `golden-${name}`, status: 'approved' })
  const repo = store.createRepo({
    id: `repo_golden_${name}`,
    userId: user.id,
    owner: 'octo',
    name: `golden-${name}`,
    defaultBranch: 'main',
    tokenEnc: 'x',
    permission,
    repoRole,
    goal: 'Ship the settings column',
    autoIterate: false,
    intervalMinutes: 1440,
  })
  if (instance) {
    store.saveRepoInstance({
      repo_id: repo.id,
      user_id: user.id,
      container: `fledge-golden-${name}`,
      network: 'n',
      data_dir: `/tmp/golden-${name}`,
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
  return repoPage({
    config,
    locale: 'zh',
    viewer: { user: store.userById(user.id), csrfToken: 'test-csrf-token' },
    repo,
    instance: instance ? store.getRepoInstance(repo.id) : undefined,
    jobs: [],
  })
}

function slice(html, name) {
  const open = 'data-repo-section="settings"'
  const close = '</section><section class="repo-section" id="danger"'
  const at = html.split(open)
  if (at.length !== 2) throw new Error(`${name}: the settings marker occurs ${at.length - 1} times, expected 1`)
  const tagEnd = at[1].indexOf('>')
  if (tagEnd < 0) throw new Error(`${name}: the settings section tag is unterminated`)
  const content = at[1].slice(tagEnd + 1)
  const start = content.indexOf(close)
  if (start < 0) throw new Error(`${name}: the danger section does not follow the settings section`)
  const out = content.slice(0, start)
  if (!out.startsWith('  <section class="cols">')) throw new Error(`${name}: the slice does not start at the settings column`)
  if (!out.endsWith('</section>')) throw new Error(`${name}: the slice does not end at the settings column's own close`)
  return out
}

mkdirSync(OUT, { recursive: true })
for (const spec of FIXTURES) {
  const html = fixture(spec)
  const text = slice(html, spec.name)
  writeFileSync(new URL(`${spec.name}.html`, OUT), text)
  console.log(`capture: ${spec.name} ${text.length} bytes ${text.split('\n').length} lines`)
}
store.close()
