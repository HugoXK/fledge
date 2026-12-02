// #1486: the `/settings` surface for the stored appearance preference. The data
// layer already lands (`#1238`): `users.theme` / `users.density`, the setters and
// the resolvers. What is missing is one card and one form that writes the row
// through a CSRF-checked POST, so the five cases below are the card's AC8:
// valid input writes both preferences, an unknown value writes nothing, a
// missing token is refused before any write, and the page renders the stored
// row (NULL shows the compiled default, not the cookie).
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { setUserDensity, setUserTheme } from '../src/users/appearance.js'
import { DENSITY_COOKIE } from '../src/views/density.js'
import { THEME_COOKIE } from '../src/views/theme.js'
import { MemoryMailer, flashOf, formBody, makeUser, sessionFor, testConfig } from './helpers.js'

type Built = Awaited<ReturnType<typeof buildApp>>

async function withApp(run: (built: Built, store: Store) => Promise<void>): Promise<void> {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  try {
    await run(built, store)
  } finally {
    await built.close()
  }
}

function cookies(response: { headers: Record<string, unknown> }): string[] {
  const header = response.headers['set-cookie']
  return header === undefined ? [] : (Array.isArray(header) ? header : [header]).map(String)
}

function appearancePost(built: Built, cookie: string, fields: Record<string, string | undefined>) {
  return built.app.inject({
    method: 'POST',
    url: '/settings/appearance',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: formBody(fields),
  })
}

test('valid theme and density write both cookies and the stored row, then redirect with 303', async () => {
  await withApp(async (built, store) => {
    const user = makeUser(store, { login: 'appearance-valid', status: 'approved' })
    const session = sessionFor(built, user)

    const response = await appearancePost(built, session.cookie, { csrf: session.csrf, theme: 'dark', density: 'compact' })

    assert.equal(response.statusCode, 303, 'the save redirects instead of re-rendering the form')
    assert.match(String(response.headers['location'] ?? ''), /^\/settings/)
    const set = cookies(response).join('\n')
    assert.match(set, new RegExp(`${THEME_COOKIE}=dark`), 'the theme cookie is written for this browser')
    assert.match(set, new RegExp(`${DENSITY_COOKIE}=compact`), 'the density cookie is written too')
    const saved = store.userById(user.id)
    assert.equal(saved?.theme, 'dark', 'the stored preference follows the person to other devices')
    assert.equal(saved?.density, 'compact')
  })
})

test('an unknown density is refused with the error banner and writes nothing', async () => {
  await withApp(async (built, store) => {
    const user = makeUser(store, { login: 'appearance-bad-density', status: 'approved' })
    const session = sessionFor(built, user)

    const response = await appearancePost(built, session.cookie, { csrf: session.csrf, theme: 'light', density: 'wide' })

    assert.equal(response.statusCode, 303, 'a refusal follows the same banner path as the other settings forms')
    assert.match(String(response.headers['location'] ?? ''), /^\/settings/)
    assert.ok((flashOf(response)?.error?.text ?? '').length > 0, 'the refusal names itself in the banner')
    assert.equal(cookies(response).some((entry) => entry.startsWith(`${THEME_COOKIE}=`)), false, 'no theme cookie on a refusal')
    assert.equal(cookies(response).some((entry) => entry.startsWith(`${DENSITY_COOKIE}=`)), false, 'no density cookie on a refusal')
    const saved = store.userById(user.id)
    assert.equal(saved?.theme, null, 'the stored row is untouched')
    assert.equal(saved?.density, null)
  })
})

test('an unknown theme is refused the same way, without a partial write', async () => {
  await withApp(async (built, store) => {
    const user = makeUser(store, { login: 'appearance-bad-theme', status: 'approved' })
    const session = sessionFor(built, user)

    const response = await appearancePost(built, session.cookie, { csrf: session.csrf, theme: 'neon', density: 'compact' })

    assert.equal(response.statusCode, 303)
    assert.ok((flashOf(response)?.error?.text ?? '').length > 0)
    assert.equal(cookies(response).some((entry) => entry.startsWith(`${DENSITY_COOKIE}=`)), false, 'the valid half is not written either')
    assert.equal(store.userById(user.id)?.density, null)
  })
})

test('a missing csrf field is refused before any write', async () => {
  await withApp(async (built, store) => {
    const user = makeUser(store, { login: 'appearance-no-csrf', status: 'approved' })
    const session = sessionFor(built, user)

    const response = await appearancePost(built, session.cookie, { theme: 'dark', density: 'compact' })

    assert.equal(response.statusCode, 403, 'the handler calls the guard itself, so the request cannot pass without the field')
    assert.equal(cookies(response).some((entry) => entry.startsWith(`${THEME_COOKIE}=`) || entry.startsWith(`${DENSITY_COOKIE}=`)), false)
    const saved = store.userById(user.id)
    assert.equal(saved?.theme, null)
    assert.equal(saved?.density, null)
  })
})

test('the settings page renders the appearance card with the stored row checked', async () => {
  await withApp(async (built, store) => {
    const stored = makeUser(store, { login: 'appearance-stored', status: 'approved' })
    setUserTheme(store, stored.id, 'dark')
    setUserDensity(store, stored.id, 'compact')
    const storedPage = await built.app.inject({ method: 'GET', url: '/settings', headers: { cookie: sessionFor(built, stored).cookie } })
    assert.equal(storedPage.statusCode, 200)
    assert.match(storedPage.body, /id="appearance"/, 'the card is a deep-link target')
    assert.match(storedPage.body, /name="theme" value="dark" checked/, 'the stored theme is the checked option')
    assert.match(storedPage.body, /name="density" value="compact" checked/, 'the stored density is the checked option')

    // NULL is "nothing stored": the form shows the compiled default, and the
    // browser cookie is not the form's state (it only drives the two GET links).
    const unstored = makeUser(store, { login: 'appearance-unstored', status: 'approved' })
    const unstoredPage = await built.app.inject({
      method: 'GET',
      url: '/settings',
      headers: { cookie: `${sessionFor(built, unstored).cookie}; ${THEME_COOKIE}=light; ${DENSITY_COOKIE}=compact` },
    })
    assert.equal(unstoredPage.statusCode, 200)
    assert.match(unstoredPage.body, /name="theme" value="system" checked/, 'a NULL row shows the compiled theme default')
    assert.match(unstoredPage.body, /name="density" value="comfortable" checked/, 'a NULL row shows the compiled density default')
    assert.doesNotMatch(unstoredPage.body, /name="theme" value="light" checked/, 'the cookie choice is not the stored preference')
  })
})
