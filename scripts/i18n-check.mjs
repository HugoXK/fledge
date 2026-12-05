// #1239: nothing proves a new string carries both languages. `t(zh, en)` cannot
// catch an empty argument, a `MESSAGES` key can carry an empty value, and a
// literal typed straight into a view is caught only by review. This script is the
// checker alone: it reads `src/views/**` and `src/i18n.ts`, prints one machine
// line per finding and exits 1. It is deliberately not wired into `ci.yml` — a
// head that adds a required job cannot reach green `ci-ok` through the agent path,
// so the wiring is its own owner-action card.
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const RULES = ['hardcoded-literal', 'empty-translation', 'empty-catalog', 'identical-pair']

/// Brand and protocol names a view may print without a translation, because they
/// are the same word in both languages.
const BRANDS = ['GitHub', 'UTC', 'Fledge', 'DSH', 'JSON', 'HTTP', 'API', 'SQL']

const BRAND_PATTERN = new RegExp(`\\b(?:${BRANDS.join('|')})\\b`, 'g')

export function emptyAllowlist() {
  return { 'hardcoded-literal': [], 'empty-translation': [], 'empty-catalog': [], 'identical-pair': [] }
}

/// The allowlist is one reviewed file, one list per rule, so a new exception is a
/// line in a diff rather than a regex buried in this script.
export function loadAllowlist(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`i18n-check: cannot read the allowlist ${path} (${error.code ?? error.message})`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`i18n-check: the allowlist ${path} is not JSON (${error.message})`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`i18n-check: the allowlist ${path} must be an object with one list per rule`)
  }
  const allowlist = emptyAllowlist()
  for (const [rule, value] of Object.entries(parsed)) {
    if (!RULES.includes(rule)) throw new Error(`i18n-check: the allowlist ${path} names an unknown rule '${rule}'`)
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      throw new Error(`i18n-check: the allowlist ${path} entry '${rule}' must be a list of strings`)
    }
    allowlist[rule] = value
  }
  return allowlist
}

function viewFiles(root) {
  const dir = join(root, 'src/views')
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      // A directory that carries a `.ts` name is kept in the list on purpose: the
      // read then fails and the failure names the path, which is what a gate that
      // cannot read has to do.
      if (entry.endsWith('.ts')) files.push(path)
      else if (entry.includes('.') === false) {
        try {
          if (readdirSync(path).length >= 0) walk(path)
        } catch {
          // Not a directory: not a view.
        }
      }
    }
  }
  try {
    walk(dir)
  } catch (error) {
    // A missing directory is an empty scan surface, not a crash: the check below
    // reports it with the path, which is what a gate that stops scanning must do.
    if (error.code !== 'ENOENT') throw error
  }
  return files
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`i18n-check: cannot read ${path} (${error.code ?? error.message})`)
  }
}

function lineAt(text, offset) {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index++) if (text[index] === '\n') line++
  return line
}

/// Every template-literal text chunk in a file, with its absolute offset. A chunk
/// is the literal part between two `${…}` holes, so in a view it is exactly the
/// markup a user sees — which is what makes a text node readable without parsing
/// HTML out of TypeScript. A template literal nested inside a hole is not part of
/// the outer markup, so it forms its own group: the outer literal still joins across
/// one HOLE marker, and the nested literal's text is scanned on its own (a nested
/// `<b>Saved</b>` is user-facing copy, not expression noise).
export function templateChunks(text) {
  const chunks = []
  const stack = []
  let index = 0
  const skipString = (quote) => {
    let cursor = index + 1
    while (cursor < text.length) {
      if (text[cursor] === '\\') {
        cursor += 2
        continue
      }
      if (text[cursor] === quote) break
      cursor++
    }
    index = cursor + 1
  }
  // A regex literal can carry a quote, a brace or a backtick (`/'/g`), which would
  // desync a scanner that only knows strings. Skip one when the previous token
  // cannot end an expression.
  const skipRegex = () => {
    let cursor = index + 1
    let inClass = false
    while (cursor < text.length) {
      const current = text[cursor]
      if (current === '\\') {
        cursor += 2
        continue
      }
      if (current === '[') inClass = true
      else if (current === ']') inClass = false
      else if (current === '/' && !inClass) break
      else if (current === '\n') break
      cursor++
    }
    index = cursor + 1
  }
  // `of` is deliberately absent: it is contextual, so `(of: number) => of / 2`
  // is a legal division and treating it as a regex prefix hides the text node.
  const REGEX_KEYWORDS = new Set([
    'typeof', 'instanceof', 'in', 'return', 'case', 'delete', 'void',
    'new', 'throw', 'yield', 'await', 'else', 'do',
  ])
  // A member name follows a dot through whitespace and comments only; anything
  // else between them is code. `lastDot` is recorded by the main loop, which
  // already skips comments, strings, regex literals and template text, so a dot
  // inside any of those is never a candidate (review 6203830951 T1).
  // True when `gap` is only whitespace and comments — the text allowed between
  // a property dot and its member name. This is a hand-written scan on purpose:
  // the obvious regex nests a `*` inside a `*`, and CodeQL rightly reports that
  // as js/redos on this line (run 47535319997).
  const isCommentGap = (gap) => {
    let i = 0
    while (i < gap.length) {
      if (/\s/.test(gap[i])) {
        i++
        continue
      }
      if (gap[i] === '/' && gap[i + 1] === '/') {
        const newline = gap.indexOf('\n', i + 2)
        if (newline < 0) return true
        i = newline + 1
        continue
      }
      if (gap[i] === '/' && gap[i + 1] === '*') {
        const close = gap.indexOf('*/', i + 2)
        if (close < 0) return false
        i = close + 2
        continue
      }
      return false
    }
    return true
  }
  // Comments are recorded as the forward loop skips them, so the scan back from a
  // slash steps over one instead of reading its last word (#1591): `// do not delete`
  // used to make the division after it look like a regex and swallow the template.
  const comments = []
  const commentStartingAt = (position) => {
    for (let i = comments.length - 1; i >= 0; i--) {
      const [start, end] = comments[i]
      if (position >= end) return -1
      if (position >= start) return start
    }
    return -1
  }
  // The last significant character before `from`, stepping over whitespace and
  // the comments recorded above. -1 when nothing precedes it.
  const previousIndex = (from) => {
    let cursor = from - 1
    while (cursor >= 0) {
      const commentStart = commentStartingAt(cursor)
      if (commentStart >= 0) {
        cursor = commentStart - 1
        continue
      }
      if (!/\s/.test(text[cursor])) return cursor
      cursor--
    }
    return -1
  }
  // `obj.delete / 2` reads a property; the word is a member name, never a
  // keyword, and the slash is division (review 6203449770 B3). Whitespace and
  // comments may sit between the dot and the name (`obj. delete`,
  // `obj./* c */delete`, `obj.// note\ndelete`). A private member name is written
  // `this.#delete`: the `#` is part of the name, not code between the dot and it
  // (review 6204083351 B1).
  const isMemberName = (nameStart) => {
    const exprFrame = stack[stack.length - 1]
    const start = nameStart > 0 && text[nameStart - 1] === '#' ? nameStart - 1 : nameStart
    return Boolean(
      exprFrame &&
      exprFrame.kind === 'expr' &&
      exprFrame.lastDot >= 0 &&
      exprFrame.lastDot < start &&
      isCommentGap(text.slice(exprFrame.lastDot + 1, start)),
    )
  }
  // True when the token ending at `cursor` can end an expression, so a `/` after
  // it divides instead of opening a regex. A keyword (`return`, `delete`,
  // `typeof`) cannot, unless it names a property.
  const endsExpression = (cursor) => {
    if (cursor < 0) return false
    const char = text[cursor]
    if (char === ')' || char === ']' || char === '"' || char === "'" || char === '`') return true
    if (/[0-9]/.test(char)) return true
    if (!/[A-Za-z_$]/.test(char)) return false
    let start = cursor
    while (start >= 0 && /[\w$]/.test(text[start])) start--
    start += 1
    if (!REGEX_KEYWORDS.has(text.slice(start, cursor + 1))) return true
    return isMemberName(start)
  }
  // A run of postfix `!`, `++` and `--` ends an expression when the token before
  // the run does. Comments and whitespace may sit between the run and the slash
  // (#1605), but a line break or a control-header `)` starts a new statement, so
  // the `!` there is the prefix operator instead of a non-null assertion.
  const postfixEndsExpression = (position) => {
    let cursor = position
    while (cursor >= 0) {
      const char = text[cursor]
      if (char === '!') {
        let start = cursor
        while (start > 0 && text[start - 1] === '!') start--
        const before = previousIndex(start)
        if (before < 0) return false
        if (text.slice(before + 1, start).includes('\n')) return false
        if (text[before] === ')' && controlEnds.has(before)) return false
        cursor = before
        continue
      }
      if ((char === '+' || char === '-') && text[cursor - 1] === char) {
        cursor = previousIndex(cursor - 1)
        continue
      }
      break
    }
    return endsExpression(cursor)
  }
  const regexAllowed = () => {
    const cursor = previousIndex(index)
    if (cursor < 0) return true
    const char = text[cursor]
    // #1605: `n!`, `i++` and `i--` end an expression, so a `/` after one divides.
    // A comment between the run and the slash cannot change that. The run is
    // consumed as a whole (`n!!`, `n!!!`), and a prefix `!` stays a regex prefix.
    if (char === '!') return !postfixEndsExpression(cursor)
    if ((char === '+' || char === '-') && text[cursor - 1] === char) {
      return !postfixEndsExpression(cursor)
    }
    if ('(,=:[!&|?{};+-*%<>~^'.includes(char)) return true
    // `typeof /}/` and `return /x/` put a keyword before the slash. Without this,
    // the slash reads as division, the regex's `}` closes the hole early and the
    // rest of the literal is scanned as source (review 6203289824 B2).
    if (/[A-Za-z_$]/.test(char)) {
      let start = cursor
      while (start >= 0 && /[\w$]/.test(text[start])) start--
      start += 1
      if (isMemberName(start)) return false
      return REGEX_KEYWORDS.has(text.slice(start, cursor + 1))
    }
    return false
  }
  // A `)` that closes an `if`/`for`/`while`/`switch`/`catch`/`with` header ends a
  // statement head, so a `!` after it is a prefix operator even when no space
  // separates them (#1605 review 6205310353). The forward loop skips strings,
  // regexes, comments and template text, so only code parentheses are tracked.
  const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with'])
  const controlParens = []
  const controlEnds = new Set()
  const trackParen = (char) => {
    if (char === '(') {
      const before = previousIndex(index)
      let control = false
      if (before >= 0 && /[A-Za-z_$]/.test(text[before])) {
        let start = before
        while (start >= 0 && /[\w$]/.test(text[start])) start--
        start += 1
        control = CONTROL_KEYWORDS.has(text.slice(start, before + 1)) && !isMemberName(start)
      }
      controlParens.push(control)
      return
    }
    if (char === ')' && controlParens.pop() === true) controlEnds.add(index)
  }
  // A template literal opened inside a `${…}` hole is source, not part of the outer
  // markup, but its literal text can still be user-facing (`<b>Saved</b>`). It gets
  // its own group: the outer literal keeps one HOLE marker at the cut, and the nested
  // group is masked and scanned independently. A continuation after a hole inherits
  // the group of the template it continues.
  let nextGroup = 0
  const pushTemplate = (start, translated, group) => {
    stack.push({
      kind: 'template',
      start,
      translated,
      nested: stack.some((entry) => entry.kind === 'expr'),
      group: group === undefined ? nextGroup++ : group,
    })
  }
  const pushChunk = (frame, end, cut) => {
    chunks.push({
      start: frame.start,
      end,
      cut,
      translated: frame.translated === true,
      group: frame.group,
    })
  }
  // A template literal can be the argument of `t(…, …)` — the bilingual sentence is
  // written as two template literals so a value can sit inside both. Those chunks
  // are already translated, so they are not markup and rule 2 must not read them.
  const insideTCall = (backtick) => {
    let cursor = backtick - 1
    let depth = 0
    while (cursor >= 0 && backtick - cursor < 4000) {
      const current = text[cursor]
      if (current === ')' || current === ']' || current === '}') depth++
      else if (current === '(' || current === '[' || current === '{') {
        if (depth === 0) {
          if (current !== '(') return false
          let before = cursor - 1
          while (before >= 0 && /\s/.test(text[before])) before--
          return before >= 0 && text[before] === 't' && !/[\w$]/.test(text[before - 1] ?? '')
        }
        depth--
      }
      cursor--
    }
    return false
  }
  while (index < text.length) {
    const char = text[index]
    const frame = stack[stack.length - 1]
    if (frame === undefined) {
      if (char === "'" || char === '"') {
        skipString(char)
        continue
      }
      if (char === '`') {
        pushTemplate(index + 1, insideTCall(index))
        index++
        continue
      }
      if (char === '/' && text[index + 1] === '/') {
        const end = text.indexOf('\n', index)
        const stop = end < 0 ? text.length : end
        comments.push([index, stop])
        index = stop
        continue
      }
      if (char === '/' && text[index + 1] === '*') {
        const end = text.indexOf('*/', index + 2)
        const stop = end < 0 ? text.length : end + 2
        comments.push([index, stop])
        index = stop
        continue
      }
      if (char === '/' && regexAllowed()) {
        skipRegex()
        continue
      }
      trackParen(char)
      index++
      continue
    }
    if (frame.kind === 'template') {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        pushChunk(frame, index, false)
        stack.pop()
        index++
        continue
      }
      if (char === '$' && text[index + 1] === '{') {
        pushChunk(frame, index, true)
        stack.pop()
        stack.push({
          kind: 'expr',
          depth: 1,
          translated: frame.translated === true,
          group: frame.group,
          start: index + 2,
          lastDot: -1,
        })
        index += 2
        continue
      }
      index++
      continue
    }
    if (char === "'" || char === '"') {
      skipString(char)
      continue
    }
    if (char === '`') {
      pushTemplate(index + 1, insideTCall(index))
      index++
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index)
      const stop = end < 0 ? text.length : end
      comments.push([index, stop])
      index = stop
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      const stop = end < 0 ? text.length : end + 2
      comments.push([index, stop])
      index = stop
      continue
    }
    if (char === '/' && regexAllowed()) {
      skipRegex()
      continue
    }
    trackParen(char)
    if (char === '.') frame.lastDot = index
    if (char === '{') frame.depth++
    else if (char === '}') {
      frame.depth--
      if (frame.depth === 0) {
        // The hole closed: what follows is template text again, up to the next
        // `${` or the closing backtick. It is the same literal, so it keeps the
        // frame's group even when the larger template is nested in a hole.
        stack.pop()
        pushTemplate(index + 1, frame.translated === true, frame.group)
      }
    }
    index++
  }
  return chunks
}

const ENTITY = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);/gi

/// A text node is user-facing when, after the brand list and HTML entities are
/// removed, it still carries a CJK character or an ASCII letter. Digits and
/// punctuation alone are not copy.
function userFacing(text) {
  const stripped = text.replace(ENTITY, ' ').replace(BRAND_PATTERN, ' ')
  return /[\u4e00-\u9fff]/.test(stripped) || /[A-Za-z]/.test(stripped)
}

const CALL = /\bt\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*(['"])((?:\\.|(?!\3)[^\\])*)\3\s*\)/g
// A barrier stands between two template literals that no hole joins, so a `>` in one
// string and a `<` in a later one can never read as a single text node.
const BARRIER = '\uE000'
const TEXT_NODE = />([^\uE000<>]*)</g
// Quoted attribute values are the shape a view writes and the one this scanner
// guarantees. An attribute supplied as a whole template expression
// (`title=${`Close ${x}`}`) is not covered: the value is a `${…}` hole, so it is
// masked with the hole, and the generated HTML is unquoted. No view uses that shape.
const ATTRIBUTE = /\b(aria-label|title|placeholder)\s*=\s*"([^\uE000"]*)"/g

function findingsInCall(relPath, text, call, allowlist, findings) {
  const [, , zh, , en] = call
  const line = lineAt(text, call.index)
  if (en.trim() === '' && !allowlist['empty-translation'].includes(zh)) {
    findings.push({ file: relPath, line, rule: 'empty-translation', detail: `t(${JSON.stringify(zh)}, …) has no English` })
  }
  if (zh === en && !allowlist['identical-pair'].includes(zh)) {
    findings.push({ file: relPath, line, rule: 'identical-pair', detail: `t(${JSON.stringify(zh)}, …) is the same in both languages` })
  }
}

/// The marker that stands where a `${…}` hole sat, so a text node or an attribute
/// value cut by a hole is still one piece of markup: `<p>Hello ${name}</p>` reads
/// as `<p>Hello \u0001</p>` and both literal halves reach the rules. Code outside a
/// template stays blank, so nothing in it can look like markup.
const HOLE = '\u0001'

function maskedMarkup(text, chunks) {
  // `<style>` and `<script>` bodies are not copy. Blank them on the raw text, before
  // any hole is masked, so a hole inside a block cannot keep the block from matching.
  const blanked = text.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, (block) => block.replace(/[^\n]/g, ' '))
  const chars = Array.from({ length: text.length }, (_unused, index) => (blanked[index] === '\n' ? '\n' : ' '))
  let previous = null
  for (const chunk of chunks) {
    if (previous !== null) {
      const joined = previous.cut === true && previous.translated === chunk.translated
      if (!joined) chars[previous.end] = BARRIER
    }
    previous = chunk
    if (chunk.translated === true) {
      chars[chunk.start] = BARRIER
      continue
    }
    for (let index = chunk.start; index < chunk.end; index++) chars[index] = blanked[index]
    if (chunk.cut) chars[chunk.end] = HOLE
  }
  return chars.join('')
}

function literalParts(value) {
  let cursor = 0
  const parts = []
  for (const part of value.split(HOLE)) {
    parts.push({ text: part, offset: cursor })
    cursor += part.length + 1
  }
  return parts
}

function findingsInMarkup(relPath, text, chunks, allowlist, findings) {
  // Chunks are grouped by the template literal they came from. The root literal and
  // each template nested in one of its holes are masked independently, so a nested
  // literal cannot break the outer HOLE marker and its own markup is still read.
  const groups = new Map()
  for (const chunk of chunks) {
    if (!groups.has(chunk.group)) groups.set(chunk.group, [])
    groups.get(chunk.group).push(chunk)
  }
  for (const group of groups.values()) {
    const body = maskedMarkup(text, group)
    for (const match of body.matchAll(TEXT_NODE)) {
      for (const part of literalParts(match[1])) {
        const candidate = part.text.trim()
        if (candidate === '' || !userFacing(candidate)) continue
        // A tag that ends inside a hole (`<p class="muted" data-key="${…}">`) leaves the
        // attribute syntax in front of the hole, and it reads as text to a scanner that
        // only knows `>` and `<`. Attribute values have their own rule above.
        if (candidate.includes('="')) continue
        if (allowlist['hardcoded-literal'].includes(candidate)) continue
        findings.push({
          file: relPath,
          line: lineAt(text, match.index + 1 + part.offset),
          rule: 'hardcoded-literal',
          detail: `text node ${JSON.stringify(candidate)} is not inside t(…, …)`,
        })
      }
    }
    for (const match of body.matchAll(ATTRIBUTE)) {
      const kind = match[1]
      for (const part of literalParts(match[2])) {
        const candidate = part.text.trim()
        if (candidate === '' || !userFacing(candidate)) continue
        if (allowlist['hardcoded-literal'].includes(candidate)) continue
        findings.push({
          file: relPath,
          line: lineAt(text, match.index),
          rule: 'hardcoded-literal',
          detail: `attribute ${kind} ${JSON.stringify(candidate)} is not inside t(…, …)`,
        })
      }
    }
  }
}

function unescapeSimple(literal) {
  return literal.replace(/\\(['"\\])/g, '$1')
}

const CATALOG = /(['"])((?:\\.|(?!\1)[^\\])*)\1\s*:\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g

function findingsInCatalog(relPath, text, allowlist, findings) {
  const block = /const MESSAGES[^{]*\{([\s\S]*?)\n\}/.exec(text)
  if (block === null) throw new Error(`i18n-check: ${relPath} carries no MESSAGES block`)
  const offset = block.index + block[0].indexOf('{') + 1
  for (const match of block[1].matchAll(CATALOG)) {
    const key = unescapeSimple(match[2])
    const value = unescapeSimple(match[4])
    const line = lineAt(text, offset + match.index)
    if (value.trim() === '' && !allowlist['empty-catalog'].includes(key)) {
      findings.push({ file: relPath, line, rule: 'empty-catalog', detail: `MESSAGES entry ${JSON.stringify(key)} has no English` })
    }
    if (key === value && !allowlist['identical-pair'].includes(key)) {
      findings.push({ file: relPath, line, rule: 'identical-pair', detail: `MESSAGES entry ${JSON.stringify(key)} is the same in both languages` })
    }
  }
}

export async function checkI18n({ root, allowlist = emptyAllowlist() }) {
  const files = viewFiles(root)
  const findings = []
  for (const path of files) {
    const relPath = relative(root, path).split(sep).join('/')
    const text = readText(path)
    for (const call of text.matchAll(CALL)) findingsInCall(relPath, text, call, allowlist, findings)
    findingsInMarkup(relPath, text, templateChunks(text), allowlist, findings)
  }
  const catalogPath = join(root, 'src/i18n.ts')
  let catalog
  try {
    catalog = readFileSync(catalogPath, 'utf8')
  } catch (error) {
    // No catalog is a tree without one, not an unreadable one; an unreadable file
    // that exists still fails, because that is a scanner that cannot see.
    if (error.code !== 'ENOENT') throw new Error(`i18n-check: cannot read ${catalogPath} (${error.code ?? error.message})`)
  }
  if (files.length === 0 && catalog === undefined) {
    throw new Error(`i18n-check: no view file under ${join(root, 'src/views')} and no catalog at ${catalogPath}`)
  }
  if (catalog !== undefined) findingsInCatalog(relative(root, catalogPath).split(sep).join('/'), catalog, allowlist, findings)
  findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.rule.localeCompare(right.rule))
  return { findings, scanned: { views: files.length, catalog: catalog !== undefined } }
}

async function main(argv) {
  const args = { root: process.cwd(), allowlist: undefined, json: false }
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === '--root') args.root = argv[++index]
    else if (flag === '--allowlist') args.allowlist = argv[++index]
    else if (flag === '--json') args.json = true
    else throw new Error(`i18n-check: unknown argument ${flag}`)
  }
  const allowlist = args.allowlist === undefined ? emptyAllowlist() : loadAllowlist(args.allowlist)
  const report = await checkI18n({ root: args.root, allowlist })
  if (args.json) process.stdout.write(`${JSON.stringify(report.findings, null, 2)}\n`)
  else for (const finding of report.findings) process.stdout.write(`${finding.file}:${finding.line}: ${finding.rule}: ${finding.detail}\n`)
  return report.findings.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`${error.message}\n`)
      process.exit(2)
    },
  )
}
