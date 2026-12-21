import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import type { StrategyBundleRow, StrategyPointers } from '../src/db.js'
import { strategyPage } from '../src/views/strategy.js'
import { makeUser, testConfig } from './helpers.js'

// #2092: stored sections must be a plain object whose values are strings, and
// the page distinguishes no candidate, unreadable/missing bundle, and empty {}.

function render(input: {
  locale?: 'en' | 'zh'
  candidateVersion?: number | null
  bundles?: Array<{ version: number; sections_json: string }>
}): string {
  const locale = input.locale ?? 'en'
  const store = new Store(':memory:')
  try {
    const config = testConfig()
    const user = makeUser(store, { login: 'strategy-sections-viewer', status: 'approved' })
    const viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
    const candidateVersion = input.candidateVersion === undefined ? 3 : input.candidateVersion
    const candidate = candidateVersion === null
      ? null
      : { repo_id: 'repo_strategy_sections', name: 'candidate', version: candidateVersion, hash: 'h3', updated_at: '2026-12-21T00:00:00.000Z' }
    const pointers: StrategyPointers = { candidate, canary: null, stable: null }
    const bundles: StrategyBundleRow[] = (input.bundles ?? []).map((bundle, index) => ({
      id: `bundle_${index}`,
      repo_id: 'repo_strategy_sections',
      version: bundle.version,
      hash: `h${bundle.version}`,
      parent_version: null,
      sections_json: bundle.sections_json,
      created_by: 'strategy-sections-viewer',
      created_at: '2026-12-21T00:00:00.000Z',
    }))
    return strategyPage({
      config,
      locale,
      viewer,
      repoId: 'repo_strategy_sections',
      repoLabel: 'o/strategy-sections',
      pointers,
      bundles,
    })
  } finally {
    store.close()
  }
}

test('strategy page: a missing candidate bundle says sections could not be read', () => {
  const en = render({ locale: 'en', candidateVersion: 3, bundles: [] })
  assert.match(en, /This candidate's sections could not be read/)
  assert.doesNotMatch(en, /There is no candidate yet: freezing once produces v1\./)
  const zh = render({ locale: 'zh', candidateVersion: 3, bundles: [] })
  assert.match(zh, /当前 candidate 的节无法读取/)
  assert.doesNotMatch(zh, /当前没有 candidate/)
})

test('strategy page: an array sections_json is unreadable, not numeric sections', () => {
  const html = render({ bundles: [{ version: 3, sections_json: '["first","second"]' }] })
  assert.match(html, /This candidate's sections could not be read/)
  assert.doesNotMatch(html, /<code>0<\/code>/)
  assert.doesNotMatch(html, /<code>1<\/code>/)
  assert.doesNotMatch(html, /<code>first<\/code>/)
})

test('strategy page: an object section value is unreadable, not [object Object]', () => {
  const html = render({ bundles: [{ version: 3, sections_json: '{"rules:review":{"nested":1}}' }] })
  assert.match(html, /This candidate's sections could not be read/)
  assert.doesNotMatch(html, /\[object Object\]/)
  assert.doesNotMatch(html, /<code>rules:review<\/code>/)
})

test('strategy page: invalid JSON and non-object or non-string values are unreadable', () => {
  for (const raw of ['not json', 'null', '"str"', '123', '{"a":1}']) {
    const html = render({ bundles: [{ version: 3, sections_json: raw }] })
    assert.match(html, /This candidate's sections could not be read/, `${raw} should be unreadable`)
    assert.doesNotMatch(html, /<code>a<\/code>/, `${raw} should not render a section`)
    assert.doesNotMatch(html, /\[object Object\]/)
  }
})

test('strategy page: a valid empty object says the candidate has no sections', () => {
  const en = render({ bundles: [{ version: 3, sections_json: '{}' }] })
  assert.match(en, /This candidate has no sections/)
  assert.doesNotMatch(en, /There is no candidate yet/)
  assert.doesNotMatch(en, /could not be read/)
  const zh = render({ locale: 'zh', bundles: [{ version: 3, sections_json: '{}' }] })
  assert.match(zh, /当前 candidate 没有节/)
  assert.doesNotMatch(zh, /当前没有 candidate：/)
  assert.doesNotMatch(zh, /无法读取/)
})

test('strategy page: valid sections are sorted, rendered and escaped', () => {
  const html = render({ bundles: [{ version: 3, sections_json: '{"b":"2","a":"1"}' }] })
  assert.match(html, /<code>a<\/code> <span class="fine">1<\/span>/)
  assert.match(html, /<code>b<\/code> <span class="fine">2<\/span>/)
  assert.ok(html.indexOf('<code>a</code>') < html.indexOf('<code>b</code>'), 'sections are sorted by key')
  assert.doesNotMatch(html, /could not be read/)
  assert.doesNotMatch(html, /has no sections/)

  const escaped = render({ bundles: [{ version: 3, sections_json: '{"a":"<x>"}' }] })
  assert.match(escaped, /<code>a<\/code> <span class="fine">&lt;x&gt;<\/span>/)
  assert.doesNotMatch(escaped, /<span class="fine"><x><\/span>/)
})

test('strategy page: no candidate pointer keeps the original empty state', () => {
  const en = render({ locale: 'en', candidateVersion: null, bundles: [] })
  assert.match(en, /There is no candidate yet: freezing once produces v1\./)
  assert.doesNotMatch(en, /could not be read/)
  const zh = render({ locale: 'zh', candidateVersion: null, bundles: [] })
  assert.match(zh, /当前没有 candidate：冻结一次会得到 v1。/)
  assert.doesNotMatch(zh, /无法读取/)
})
