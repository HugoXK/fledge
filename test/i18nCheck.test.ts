// #1239: nothing proves a new string has both languages. `t(zh, en)` cannot catch
// an empty argument, a `MESSAGES` key can carry an empty value, and a literal
// typed straight into a view is caught only by review. These cases pin one rule at
// a time, then pin that the real tree passes and that the checker stays unwired
// from the gate (the wiring is an owner-action card).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkI18n, loadAllowlist, emptyAllowlist } from '../scripts/i18n-check.mjs'
import type { I18nFinding, I18nReport } from '../scripts/i18n-check.mjs'

const run = promisify(execFile)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'i18n-check-'))
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  return root
}

function first(report: I18nReport): I18nFinding {
  const [finding] = report.findings
  assert.ok(finding, `expected a finding, got ${JSON.stringify(report.findings)}`)
  return finding
}

const view = (body: string): Record<string, string> => ({ 'src/views/sample.ts': body })

// A view with user-facing text on both sides of a hole that runs `body`, so a
// hidden template shows up as a missing `Hello` or `Welcome` finding (#1605).
const holeView = (body: string): string =>
  `export const card = (i: number): string => \`<p>Hello \${(() => { ${body} })()} Welcome \${i}</p>\`\n`


test('an empty English argument fails, and only on that rule', async () => {
  const root = fixture(view("export const card = (t: Translate): string => `<button>${t('保存', '')}</button>`\n"))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.equal(report.findings.length, 1, `expected one finding, got ${JSON.stringify(report.findings)}`)
  assert.equal(first(report).rule, 'empty-translation')
  assert.equal(first(report).file, 'src/views/sample.ts')
  assert.equal(first(report).line, 1)
})

test('a literal typed outside t() fails', async () => {
  const root = fixture(view('export const card = (t: Translate): string => `<div><button>保存</button></div>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /保存/)
})

test('an aria-label outside t() fails the same way as a text node', async () => {
  const root = fixture(view('export const card = (): string => `<button aria-label="Close"> </button>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /^attribute aria-label "Close"/)
})

test('an empty catalog value fails', async () => {
  const root = fixture({ 'src/i18n.ts': "const MESSAGES: Record<string, string> = {\n  '保存': '',\n}\n" })
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['empty-catalog'])
  assert.equal(first(report).line, 2)
})

test('an identical pair fails unless it is allowlisted', async () => {
  const files = view("export const card = (t: Translate): string => `<p>${t('GitHub', 'GitHub')}</p>`\n")
  const failing = await checkI18n({ root: fixture(files), allowlist: emptyAllowlist() })
  assert.deepEqual(failing.findings.map((finding) => finding.rule), ['identical-pair'])

  const allowed = await checkI18n({
    root: fixture(files),
    allowlist: { ...emptyAllowlist(), 'identical-pair': ['GitHub'] },
  })
  assert.deepEqual(allowed.findings, [])
})

test('a brand name inside markup is not a hardcoded literal', async () => {
  const root = fixture(view('export const card = (): string => `<p>GitHub · 12 · —</p>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings, [])
})

test('an unreadable view is refused with its path', async () => {
  const root = fixture(view(''))
  // A directory where the walker expects a file makes the read fail.
  mkdirSync(join(root, 'src/views/nested.ts'), { recursive: true })
  await assert.rejects(() => checkI18n({ root, allowlist: emptyAllowlist() }), /src\/views\/nested\.ts/)
})

test('an empty scan surface is refused instead of passing', async () => {
  const root = fixture({ 'README.md': 'nothing to scan\n' })
  await assert.rejects(() => checkI18n({ root, allowlist: emptyAllowlist() }), /src\/views/)
})

test('a malformed allowlist is refused with its path', async () => {
  const root = fixture({ 'allow.json': '{ "hardcoded-literal": "not a list" }' })
  assert.throws(() => loadAllowlist(join(root, 'allow.json')), /allow\.json/)
  const broken = fixture({ 'allow.json': '{ nope' })
  assert.throws(() => loadAllowlist(join(broken, 'allow.json')), /allow\.json/)
})

test('a text node cut by a hole still has its literal half scanned', async () => {
  const root = fixture(view('export const card = (t: Translate, name: string): string => `<p>Hello ${name}</p>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /Hello/)
})

test('a mixed-script text node cut by a hole is caught on both sides', async () => {
  const root = fixture(view('export const card = (t: Translate, n: number): string => `<div>请稍候 ${n} 秒</div>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal', 'hardcoded-literal'])
  assert.match(report.findings.map((finding) => finding.detail).join('\n'), /请稍候/)
  assert.match(report.findings.map((finding) => finding.detail).join('\n'), /秒/)
})

test('an attribute value cut by a hole still has its literal part scanned', async () => {
  const root = fixture(view('export const card = (t: Translate, n: number): string => `<span title="Close ${n}">·</span>`\n'))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /^attribute title "Close"/)
})

test('a text node cut by a hole that nests a template is caught on both sides', async () => {
  const body = 'export const card = (ok: boolean): string => `<p>Hello ${ok ? `yes` : `no`} Welcome back</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal', 'hardcoded-literal'])
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome back"/)
  assert.doesNotMatch(details, /"(?:yes|no)"/)
})

test('an attribute value cut by a hole that nests a template still has its literal part scanned', async () => {
  const body = 'export const card = (ok: boolean): string => `<span title="Close ${ok ? `yes` : `no`}">·</span>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /^attribute title "Close"/)
})

test('markup inside a nested template is scanned, not dropped', async () => {
  const body = "export const card = (ok: boolean): string => `<p>${ok ? `<b>Saved</b>` : `<i>no</i>`}</p>`\n"
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Saved"/)
  assert.match(details, /text node "no"/)
})

test('markup inside a nested attribute template is scanned, not dropped', async () => {
  const body = 'export const card = (ok: boolean): string => `<span title="${ok ? `<b>Close</b>` : `<i>open</i>`}">x</span>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Close"/)
  assert.match(details, /text node "open"/)
})

test('a property named like a keyword is division, not a regex', async () => {
  const body = 'export const card = (obj: { delete: number }): string => `<p>Hello ${obj.delete / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('whitespace or a comment after a dot still makes the word a property', async () => {
  const body = [
    'export const a = (obj: { delete: number }): string => `<p>Hello ${obj. delete / 2} Welcome</p>`',
    'export const b = (obj: { delete: number }): string => `<p>Hello ${obj . delete / 2} Welcome</p>`',
    'export const c = (obj: { delete: number }): string => `<p>Hello ${obj./* c */delete / 2} Welcome</p>`',
    '',
  ].join('\n')
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(details.filter((detail) => /"Hello"/.test(detail)).length, 3)
  assert.equal(details.filter((detail) => /"Welcome"/.test(detail)).length, 3)
})

test('a line comment after a dot still makes the word a property', async () => {
  const body = [
    'export const d = (obj: { delete: number }): string => `<p>Hello ${obj.// note',
    'delete / 2} Welcome</p>`',
    'export const e = (obj: { delete: number }): string => `<p>Hello ${obj.//',
    'delete / 2} Welcome</p>`',
    '',
  ].join('\n')
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(details.filter((detail) => /"Hello"/.test(detail)).length, 2)
  assert.equal(details.filter((detail) => /"Welcome"/.test(detail)).length, 2)
})

test('template text before the hole is not a line comment inside it', async () => {
  const body = 'export const card = (a: string, obj: { delete: number }): string => `<p>Hello ${a} http://x ${obj.delete / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /http:\/\/x/.test(detail)), details.join('\n'))
})

test('a dot inside a nested template is not the property dot', async () => {
  const body = 'export const card = (obj: { delete: number }): string => `<p>Hello ${`x.//`} ${obj.delete / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a dot inside a regex is not the property dot', async () => {
  const body = 'export const card = (): string => `<p>Hello ${(() => { const r = /[.//]/; return /}/.test(String(r)) })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a private member name is a property read, not a keyword', async () => {
  const body = 'export const card = (): string => `<p>Hello ${(() => { class C { #delete = 4; value() { return this.#delete / 2 } } return new C().value() })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a line comment before the slash is not the token before it', async () => {
  // #1591: the scan back from the division used to land on the comment's last
  // word, `delete`, read it as a keyword and swallow the rest of the template.
  const body = [
    'export const card = (): string => `<p>Hello ${(() => { class C { #x = 4; m() { return this.#x // do not delete',
    ' / 2 } } return new C().m() })()} Welcome</p>`',
    '',
  ].join('\n')
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('a plain word before a line comment is division, not a keyword', async () => {
  const body = [
    'export const card = (n: number): string => `<p>Hello ${n // note',
    ' / 2} Welcome</p>`',
    'export const prop = (obj: { delete: number }): string => `<p>Hello ${obj.delete // note',
    ' / 2} Welcome</p>`',
    '',
  ].join('\n')
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(details.filter((detail) => /"Hello"/.test(detail)).length, 2, details.join('\n'))
  assert.equal(details.filter((detail) => /"Welcome"/.test(detail)).length, 2, details.join('\n'))
})

test('a keyword inside a block comment is not the token before the slash', async () => {
  const body = 'export const card = (): string => `<p>Hello ${(() => { class C { #x = 4; m() { return this.#x /* delete */ / 2 } } return new C().m() })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('a non-null assertion before a comment is division, not a regex', async () => {
  // #1605: the comment jump lands on the postfix `!`, which is also a regex
  // prefix, so the slash used to swallow the rest of the line and hide `Welcome`.
  const body = 'export const card = (): string => `<p>Hello ${(() => { const n: number | undefined = 4; return n! /* keep */ / 2 })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(report.findings.length, 2, details.join('\n'))
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a postfix increment before a comment is division, not a regex', async () => {
  const body = 'export const card = (i: number): string => `<p>Hello ${() => i++ /* keep */ / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(report.findings.length, 2, details.join('\n'))
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a postfix decrement before a comment is division, not a regex', async () => {
  const body = 'export const card = (i: number): string => `<p>Hello ${() => i-- /* keep */ / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(report.findings.length, 2, details.join('\n'))
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a postfix increment before a line comment is division, not a regex', async () => {
  const body = [
    'export const card = (i: number): string => `<p>Hello ${() => i++ // keep',
    ' / 2} Welcome</p>`',
    '',
  ].join('\n')
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(report.findings.length, 2, details.join('\n'))
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a property named delete before a comment is still division', async () => {
  const body = 'export const card = (obj: { delete: number }): string => `<p>Hello ${obj.delete /* c */ / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.equal(report.findings.length, 2, details.join('\n'))
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

// #1605 review 6205310353: the card's `n!!` fixture was still hidden, because the
// scan stopped at the first `!` and read the second one as a prefix. A run of
// postfix operators ends an expression, so the slash after the run divides.
test('a run of postfix operators before the slash is division', async (t) => {
  const shapes: Array<[string, string]> = [
    ['n!! with a block comment', 'const n: number | undefined = 4; return n!! /* keep */ / 2'],
    ['n!!! with a block comment', 'const n: number | undefined = 4; return n!!! /* keep */ / 2'],
    ['n!!!! without a comment', 'const n: number | undefined = 4; return n!!!! / 2'],
    ['x!! divided by y', 'const x: number | undefined = 8; const y = 2; return x!! /* c */ / y'],
    ['n! with a block comment', 'const n: number | undefined = 4; return n! /* keep */ / 2'],
    ['n! with no comment', 'const n: number | undefined = 4; return n! / 2'],
    // TypeScript accepts whitespace before a postfix assertion (`n ! / 2`, tsc
    // rc 0), so the spaced shape is pinned as division too, not as a regex.
    ['n ! spaced', 'const n: number | undefined = 4; return n ! / 2'],
  ]
  for (const [name, body] of shapes) {
    await t.test(name, async () => {
      const report = await checkI18n({ root: fixture(view(holeView(body))), allowlist: emptyAllowlist() })
      const details = report.findings.map((finding) => finding.detail).join('\n')
      assert.equal(report.findings.length, 2, `${name}: ${details}`)
      assert.ok(details.includes('text node "Hello"'), `${name}: ${details}`)
      assert.ok(details.includes('text node "Welcome"'), `${name}: ${details}`)
    })
  }
})

// #1605 review 6205310353: a prefix `!` at statement position was read as a
// postfix assertion, so a regex containing a quote, brace, backtick or `\/`
// started a string and swallowed the rest of the line.
test('a prefix at statement position still opens its regex', async (t) => {
  const shapes: Array<[string, string]> = [
    ["if (s) !/'/", "const s = 'x'; if (s) !/'/.test(s); return 1"],
    ["if (s) !/}/", "const s = 'x'; if (s) !/}/.test(s); return 1"],
    ['if (s) !/`/', "const s = 'x'; if (s) !/`/.test(s); return 1"],
    ['if (s) !/\\//', "const s = 'x'; if (s) !/\\//.test(s); return 1"],
    ["if (s)!/'/' with no space", "const s = 'x'; if (s)!/'/.test(s); return 1"],
    ["f() then a newline", "const s = 'x'; const f = (): number => 1; f()\n!/'/.test(s); return 1"],
    ["a[0] then a newline", "const s = 'x'; const a = [1]; a[0]\n!/'/.test(s); return 1"],
    ["an identifier then a newline", "const s = 'x'; const n = 1; n\n!/'/.test(s); return 1"],
    ["a number literal then a newline", "const s = 'x'; 1\n!/'/.test(s); return 1"],
  ]
  for (const [name, body] of shapes) {
    await t.test(name, async () => {
      const report = await checkI18n({ root: fixture(view(holeView(body))), allowlist: emptyAllowlist() })
      const details = report.findings.map((finding) => finding.detail).join('\n')
      assert.equal(report.findings.length, 2, `${name}: ${details}`)
      assert.ok(details.includes('text node "Hello"'), `${name}: ${details}`)
      assert.ok(details.includes('text node "Welcome"'), `${name}: ${details}`)
    })
  }
})

test('code between the dot and a keyword still opens a regex', async () => {
  const body = 'export const card = (): string => `<p>Hello ${(() => { const a = { b: 1 }; a.b; return /}/.test("}") })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail)
  assert.ok(details.some((detail) => /"Hello"/.test(detail)), details.join('\n'))
  assert.ok(details.some((detail) => /"Welcome"/.test(detail)), details.join('\n'))
})

test('a string containing a comment marker does not hide a real regex', async () => {
  const body = 'export const card = (): string => `<p>Hello ${(() => { const s = "x.//y"; return /}/.test(s) })()} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('an identifier named of is division, not a regex', async () => {
  const body = 'export const card = (of: number): string => `<p>Hello ${of / 2} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('a } inside a regex in a hole does not desync the scanner', async () => {
  const body = 'export const card = (x: unknown): string => `<p>Hello ${typeof /}/ === "object" ? `yes` : `no`} Welcome</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  const details = report.findings.map((finding) => finding.detail).join('\n')
  assert.match(details, /text node "Hello"/)
  assert.match(details, /text node "Welcome"/)
})

test('a value inside a hole is not read as a text node', async () => {
  const root = fixture(view("export const card = (t: Translate): string => `<p>${t('保存', 'Save')}</p>`\n"))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings, [])
})

test('a template literal that is an argument of t() is translated, not markup', async () => {
  const body = 'export const card = (t: Translate, n: number): string => `<p>${escapeHtml(t(`请稍候 ${n} 秒`, `Wait ${n} seconds`))}</p>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings, [])
})

test('two unrelated template literals never read as one text node', async () => {
  const body = 'const a = (x: string): string => `<div>${x}</div>`\nconst b = `<span>/repos/</span>`\n'
  const root = fixture(view(body))
  const report = await checkI18n({ root, allowlist: emptyAllowlist() })
  assert.deepEqual(report.findings.map((finding) => finding.rule), ['hardcoded-literal'])
  assert.match(first(report).detail, /text node "\/repos\/"/)
})

test('the CLI runs from a path the URL parser would read as a fragment', async () => {
  const root = fixture(view('export const card = (): string => `<p>Hello</p>`\n'))
  const bin = join(root, 'h#sh')
  mkdirSync(bin, { recursive: true })
  const script = join(bin, 'i18n-check.mjs')
  copyFileSync(join(repoRoot, 'scripts/i18n-check.mjs'), script)
  await assert.rejects(
    () => run(process.execPath, [script, '--root', root]),
    (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1)
      assert.match(String(error.stdout), /hardcoded-literal/)
      return true
    },
  )
})

test('the real tree passes with its own allowlist', async () => {
  const allowlist = loadAllowlist(join(repoRoot, 'scripts/i18n-allowlist.json'))
  const report = await checkI18n({ root: repoRoot, allowlist })
  assert.deepEqual(
    report.findings,
    [],
    `the tree carries findings: ${report.findings.map((finding) => `${finding.file}:${finding.line}: ${finding.rule}: ${finding.detail}`).join('\n')}`,
  )
  assert.ok(report.scanned.views > 10, `expected the view surface, scanned ${report.scanned.views} file(s)`)
})

test('the checker stays unwired from the gate', () => {
  for (const path of ['.github/workflows/ci.yml', 'scripts/ci-ok.mjs', 'test/ciOk.test.ts']) {
    assert.doesNotMatch(readFileSync(join(repoRoot, path), 'utf8'), /i18n-check/, `${path} must not mention i18n-check`)
  }
})

test('the CLI prints one machine line per finding and exits 1', async () => {
  const root = fixture(view("export const card = (t: Translate): string => `<button>${t('保存', '')}</button>`\n"))
  await assert.rejects(
    () => run(process.execPath, [join(repoRoot, 'scripts/i18n-check.mjs'), '--root', root]),
    (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1)
      assert.match(String(error.stdout), /src\/views\/sample\.ts:1: empty-translation: /)
      return true
    },
  )
})
