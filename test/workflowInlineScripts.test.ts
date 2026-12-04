import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// #1543: the daily planner went red on main because `.github/workflows/daily-release.yml`
// ran its module as `node --input-type=module -e '…'` and the JavaScript carried a `'`.
// Bash closes a single-quoted string at the first `'`, so the module node received was
// truncated at `startsWith(` and the step died with `ReferenceError: unreleased is not
// defined` — an hour of main red from two characters. Nothing in `npm run check` read a
// workflow's `run:` body, so the only place the break showed was a scheduled run.
//
// These cases read every workflow as text and walk each inline body with the shell's own
// rule rather than a regex guess: inside `'…'` bash ends the string at the next `'` and
// recognises exactly one escape, `'"'"'`. A body that does not close, or that closes and
// leaves node with a module that cannot parse, fails here.

const WORKFLOW_DIR = fileURLToPath(new URL('../.github/workflows/', import.meta.url))

// `node`, any flags, then `-e` and the opening quote of a single-quoted body. A
// double-quoted body is not scanned: it is a different defect class (bash expands inside
// it) and no workflow in this tree uses one for a whole module.
//
// A flag must start with a letter after its dashes (`--?[A-Za-z]`). With `[A-Za-z-]+` a
// bare `--` had two readings — one flag `--` or two `-` — and CodeQL read the repetition
// as exponential backtracking (alert 213 on the first tip of this branch).
const OPEN = /node\b(?:[ \t]+--?[A-Za-z][A-Za-z-]*(?:=\S+)?)*[ \t]+-e[ \t]+'/g

interface InlineScript {
  file: string
  line: number
  body: string
  closed: boolean
}

function inlineScripts(file: string, text: string): InlineScript[] {
  const found: InlineScript[] = []
  for (const match of text.matchAll(OPEN)) {
    const start = (match.index ?? 0) + match[0].length
    let pos = start
    let body = ''
    let closed = false
    while (pos < text.length) {
      if (text[pos] === "'") {
        if (text.slice(pos, pos + 5) === `'"'"'`) {
          body += "'"
          pos += 5
          continue
        }
        closed = true
        pos += 1
        break
      }
      body += text[pos]
      pos += 1
    }
    found.push({
      file,
      line: text.slice(0, match.index ?? 0).split('\n').length,
      body: body.replace(/^\n/, '').replace(/\s+$/, ''),
      closed,
    })
  }
  return found
}

function workflows(): Array<{ file: string; text: string }> {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((name) => ({ file: name, text: readFileSync(join(WORKFLOW_DIR, name), 'utf8') }))
}

function firstLine(error: unknown): string {
  const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
  const text = stderr.trim() === '' ? String(error) : stderr
  return text.split('\n').find((line) => line.trim() !== '') ?? 'node --check failed'
}

const scripts = workflows().flatMap(({ file, text }) => inlineScripts(file, text))

test('the scan finds the inline modules it exists to guard', () => {
  assert.ok(
    scripts.length >= 10,
    `only ${scripts.length} single-quoted node -e bodies found under .github/workflows; the scan must not pass by finding nothing`,
  )
  assert.ok(
    scripts.every((script) => script.file.endsWith('.yml') || script.file.endsWith('.yaml')),
    'every script must name the workflow it came from',
  )
})

test('every single-quoted node -e body closes its quote', () => {
  const broken = scripts.filter((script) => !script.closed).map((script) => `${script.file}:${script.line}`)
  assert.deepEqual(
    broken,
    [],
    'a single quote inside a single-quoted body ends the bash string early; write the JavaScript with " or escape it as \'"\'"\'',
  )
})

test('every single-quoted node -e body parses as the module node receives it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-inline-'))
  try {
    const broken: string[] = []
    for (const script of scripts) {
      if (!script.closed) continue
      const file = join(dir, 'body.mjs')
      writeFileSync(file, script.body)
      try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
      } catch (error) {
        broken.push(`${script.file}:${script.line} — ${firstLine(error)}`)
      }
    }
    assert.deepEqual(broken, [], 'these bodies are not the module node would receive; the quote closed early')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the walker stops where bash stops, which is what made main red', () => {
  // The pre-#1540 shape, byte for byte: the body the shell hands node ends at the quote
  // inside `startsWith(`. This pins the walker itself, so a later simplification of the
  // scan cannot make the cases above pass by finding nothing.
  const fixture = [
    "          node --input-type=module -e '",
    "            if (String(result.reason).startsWith('unreleased-tag')) {",
    '              console.error(`::error::${result.reason}`)',
    '            }',
    "          '",
  ].join('\n')

  const [script] = inlineScripts('fixture.yml', fixture)
  assert.ok(script, 'the fixture must be found')
  assert.equal(script.closed, true)
  assert.equal(script.body, '            if (String(result.reason).startsWith(')
})
