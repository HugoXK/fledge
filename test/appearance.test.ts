// #1238: theme and density were cookie-only, so a second device started at the
// default. The preference becomes a column on the user, and the resolver reads
// stored → cookie → OS default.
//
// Two things are asserted at the level the card asks for: an existing database
// upgrades without a backfill, and the rendered document proves the precedence —
// never a literal that would survive a deleted branch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { setUserDensity, setUserTheme } from '../src/users/appearance.js'
import { MockRunner } from '../src/jobs/mock.js'
import { MemoryMailer, makeUser, sessionFor, testConfig } from './helpers.js'

// The `users` shape an existing install has at `PRAGMA user_version = 49`: the
// statement this build ships, minus the two columns this card adds. Reading it
// from `src/db.ts` keeps the fixture the real shape after the next column moves
// instead of a copy that drifts; the assertion below is what makes the "minus"
// honest.
function usersTableV49(): string {
  const source = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8')
  const start = source.indexOf('CREATE TABLE IF NOT EXISTS users (')
  assert.notEqual(start, -1, 'src/db.ts declares the users table')
  const end = source.indexOf(');', start)
  assert.notEqual(end, -1, 'the users table statement ends')
  const statement = source
    .slice(start, end + 2)
    .split('\n')
    .filter((line) => !/^\s*(?:theme|density)\s+TEXT,?\s*$/.test(line))
    .join('\n')
    // A removed last column would leave the preceding comma dangling.
    .replace(/,(\s*\n\s*\))/, '$1')
  assert.doesNotMatch(statement, /\b(?:theme|density)\b/, 'the fixture is the users shape before this card')
  return statement
}

test('a database at user_version 49 gains both columns and keeps the old row NULL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-appearance-'))
  const path = join(dir, 'fledge.db')
  try {
    // A real file, not `:memory:`: the upgrade path is open → read → reopen.
    const raw = new DatabaseSync(path)
    raw.exec(usersTableV49())
    raw
      .prepare('INSERT INTO users (id, github_id, login, status, role, quota_cny, quota_used_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('user_old', 7318, 'appearance-old', 'approved', 'user', 1, 0, '2026-01-01T00:00:00Z')
    raw.exec('PRAGMA user_version = 49')
    raw.close()

    const store = new Store(path)
    // The read the upgrade has to make possible: before the migration this
    // `SELECT` names a column that does not exist.
    const row = store.get<{ theme: string | null; density: string | null }>('SELECT theme, density FROM users WHERE id = ?', 'user_old')
    assert.deepEqual({ ...row }, { theme: null, density: null }, 'no backfill rewrote the existing row')

    const columns = (store.all('PRAGMA table_info(users)') as Array<{ name: string }>).map((column) => column.name)
    assert.ok(columns.includes('theme'), 'the upgrade adds users.theme')
    assert.ok(columns.includes('density'), 'the upgrade adds users.density')

    // And the resolver falls back to the cookie for that row.
    const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
    try {
      const user = store.userById('user_old')
      assert.notEqual(user, undefined)
      const session = sessionFor(built, user!)
      const response = await built.app.inject({
        method: 'GET',
        url: '/dashboard',
        headers: { cookie: `${session.cookie}; fledge_theme=light; fledge_density=compact` },
      })
      assert.equal(response.statusCode, 200, 'the upgraded database still serves an approved owner')
      assert.match(response.body, /data-theme="light"/, 'an unstored preference still reads the cookie')
      assert.match(response.body, /data-density="compact"/, 'the density cookie is still read too')
    } finally {
      // `buildApp`'s close closes the store it was handed.
      await built.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the stored preference wins over the cookie, and the cookie wins over the default', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'appearance-owner', status: 'approved' })
    const session = sessionFor(built, user)
    const render = async (cookie: string): Promise<string> => {
      const response = await built.app.inject({
        method: 'GET',
        url: '/dashboard',
        headers: { cookie: `${session.cookie}${cookie === '' ? '' : `; ${cookie}`}` },
      })
      assert.equal(response.statusCode, 200)
      return response.body
    }

    setUserTheme(store, user.id, 'dark')
    setUserDensity(store, user.id, 'compact')
    const storedWins = await render('fledge_theme=light; fledge_density=comfortable')
    assert.match(storedWins, /data-theme="dark"/, 'stored dark beats cookie light')
    assert.match(storedWins, /data-density="compact"/, 'stored compact beats cookie comfortable')

    setUserTheme(store, user.id, null)
    setUserDensity(store, user.id, null)
    const cookieWins = await render('fledge_theme=light; fledge_density=comfortable')
    assert.match(cookieWins, /data-theme="light"/, 'stored NULL falls back to the cookie')
    assert.match(cookieWins, /data-density="comfortable"/, 'and the density does the same')

    const neither = await render('')
    assert.match(neither, /data-theme="system"/, 'nothing stored and no cookie is the OS preference')
    assert.match(neither, /data-density="comfortable"/, 'nothing stored and no cookie is the comfortable layout')
  } finally {
    await built.close()
  }
})

// R1 on #1463, non-blocking and taken while the tip is open: the two columns are
// plain `TEXT` with no `CHECK`, so a row can hold a value this enum does not know
// — a hand edit, a downgrade, or a value a newer build wrote. The resolver has to
// treat it as "nothing stored" rather than render an attribute it cannot paint;
// the cookie then decides, and with no cookie the default does. This pins the
// guard, not the column, so the test keeps its meaning if the column ever gains a
// constraint.
test('a stored value outside the enum is ignored, and the cookie decides', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'appearance-outside-enum', status: 'approved' })
    const session = sessionFor(built, user)
    store.run('UPDATE users SET theme = ?, density = ? WHERE id = ?', 'solarized', 'dense', user.id)
    const row = store.get<{ theme: string | null; density: string | null }>('SELECT theme, density FROM users WHERE id = ?', user.id)
    assert.deepEqual({ ...row }, { theme: 'solarized', density: 'dense' }, 'the row really holds a value outside the enum')

    const render = async (cookie: string): Promise<string> => {
      const response = await built.app.inject({
        method: 'GET',
        url: '/dashboard',
        headers: { cookie: `${session.cookie}${cookie === '' ? '' : `; ${cookie}`}` },
      })
      assert.equal(response.statusCode, 200)
      return response.body
    }

    const cookieWins = await render('fledge_theme=dark; fledge_density=compact')
    assert.match(cookieWins, /data-theme="dark"/, 'an unknown stored theme falls back to the cookie')
    assert.match(cookieWins, /data-density="compact"/, 'an unknown stored density falls back to the cookie')

    const defaultWins = await render('')
    assert.match(defaultWins, /data-theme="system"/, 'and with no cookie the OS preference is what renders')
    assert.match(defaultWins, /data-density="comfortable"/, 'the comfortable layout is the density default')
    assert.doesNotMatch(defaultWins, /solarized|dense/, 'no value outside the enum reaches the document')
  } finally {
    await built.close()
  }
})

test('a signed-in choice is stored, and a cookie-less request on another device renders it', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'appearance-device', status: 'approved' })
    const session = sessionFor(built, user)

    const theme = await built.app.inject({
      method: 'GET',
      url: '/theme/dark?next=/dashboard',
      headers: { cookie: session.cookie },
    })
    assert.equal(theme.statusCode, 302, 'the route still redirects')
    assert.equal(theme.headers.location, '/dashboard')
    assert.match(String(theme.headers['set-cookie']), /fledge_theme=dark/, 'and still sets the cookie for this browser')
    assert.equal(store.userById(user.id)?.theme, 'dark', 'and stores it on the user row')

    const density = await built.app.inject({
      method: 'GET',
      url: '/density/compact?next=/dashboard',
      headers: { cookie: session.cookie },
    })
    assert.equal(density.statusCode, 302)
    assert.equal(store.userById(user.id)?.density, 'compact', 'the density is stored the same way')

    // The cross-device case: a second device signs in and carries no preference
    // cookie at all. The server, not a script, has to answer with the stored value.
    const second = await built.app.inject({ method: 'GET', url: '/dashboard', headers: { cookie: session.cookie } })
    assert.equal(second.statusCode, 200)
    assert.match(second.body, /data-theme="dark"/, 'the stored theme reaches a device that never chose one')
    assert.match(second.body, /data-density="compact"/, 'and so does the density')

    // An unknown mode is still refused, and it writes no row.
    setUserTheme(store, user.id, null)
    const unknown = await built.app.inject({ method: 'GET', url: '/theme/sepia', headers: { cookie: session.cookie } })
    assert.equal(unknown.statusCode, 404, 'an unknown theme is still a 404')
    assert.equal(store.userById(user.id)?.theme, null, 'and a refused mode persists nothing')
  } finally {
    await built.close()
  }
})

test('an anonymous visitor still gets the cookie path and writes no row', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    const before = (store.get<{ count: number }>('SELECT COUNT(*) AS count FROM users')?.count ?? 0)
    const theme = await built.app.inject({ method: 'GET', url: '/theme/light?next=/dashboard' })
    assert.equal(theme.statusCode, 302)
    assert.match(String(theme.headers['set-cookie']), /fledge_theme=light/, 'the anonymous visitor still gets the cookie')
    const density = await built.app.inject({ method: 'GET', url: '/density/compact?next=/dashboard' })
    assert.equal(density.statusCode, 302)
    assert.match(String(density.headers['set-cookie']), /fledge_density=compact/)
    const after = (store.get<{ count: number }>('SELECT COUNT(*) AS count FROM users')?.count ?? 0)
    assert.equal(after, before, 'no row was created or updated for a signed-out request')
    assert.equal(store.get('SELECT theme FROM users LIMIT 1'), undefined, 'and no preference row exists')
  } finally {
    await built.close()
  }
})
