// #641: the changed-lines half of the coverage gate. The total floor in
// `package.json` measures `src/**` as one number, so a pull request can add an
// untested branch to a large, well-covered tree and still clear it. This module
// joins the pull request's added lines to the coverage report the same run
// produced, and answers one question: are the lines this diff adds covered?
//
// The report is Node's test-runner report. It lists only the *uncovered* lines,
// so a line is judged by that list rather than by a per-line hit count. Which
// changed lines are measured is a line-shape rule, not a promise that the report
// agrees: comments, static imports, declaration heads, declaration members
// whose right-hand side is a type expression, and call signatures
// (`name(args): Type` with no body on the line) are exempt, because no test can
// execute them, while a line that carries a value, a call or an operator is
// measured. ADR 0029 (`docs/decisions/0029-coverage-measurement-semantics.md`)
// records the rule and its residual.
//
// A file with no row at all is the one case the report cannot speak to: Node
// prints a file only when the suite loaded it, so a new module no test imports
// has no row and no uncovered list. That silence is the defect #641 is about, so
// it fails closed — every measured line in such a file is a violation.

const SOURCE = /^src\//
const GENERATED = [/\.d\.[cm]?ts$/, /(?:^|\/)generated\//, /\.generated\.[cm]?ts$/]

function normalize(path) {
  return String(path ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
}

export function isGeneratedPath(path) {
  const normalized = normalize(path)
  return GENERATED.some((pattern) => pattern.test(normalized))
}

// A declaration member: `name: Type`, with optional `readonly` and `?`, and an
// optional `,`/`;`. The right-hand side must parse as a type expression: a
// built-in keyword, a capitalized (possibly dotted) type name with generic
// arguments and array suffixes, a function type, or a union of those (literal
// types are allowed inside a union). A lone literal (`key: 'instance',`), a
// call, or any other operator keeps the line measured: those are values far more
// often than types. ADR 0029 records the residual.
const TYPE_KEYWORD = /^(?:boolean|number|string|any|unknown|never|void|object|symbol|bigint|null|undefined)$/
const LITERAL_TYPE = /^(?:'[^']*'|"[^"]*"|\d+(?:\.\d+)?|true|false)$/
const MEMBER_NAME = /^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*:\s*(.+?)\s*[,;]?$/

// Split on a separator that sits outside (), [], {}, angle brackets and string
// literals, so `Map<string, A | B>` is one type with two generic arguments.
function splitTopLevel(text, separator) {
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quote !== '') {
      if (character === quote && text[index - 1] !== '\\') quote = ''
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if ('([{<'.includes(character)) depth += 1
    else if (')]}>'.includes(character)) depth -= 1
    else if (character === separator && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function isTypeAtom(text, options = STRICT_TYPE) {
  let t = text.trim()
  if (t === '') return false
  if (/^readonly\s+/.test(t)) return isTypeAtom(t.replace(/^readonly\s+/, ''), options)
  while (t.endsWith('[]')) t = t.slice(0, -2).trim()
  if (TYPE_KEYWORD.test(t)) return true
  const fn = /^\(([^()]*)\)\s*=>\s*(.+)$/.exec(t)
  if (fn !== null) {
    // A function type has an empty parameter list or typed parameters; an arrow
    // function value with a bare parameter (`() => save()`) fails on its return.
    const params = fn[1].trim()
    if (params !== '' && !/^[A-Za-z_$][A-Za-z0-9_$]*\??\s*:/.test(params)) return false
    return isTypeExpression(fn[2], options)
  }
  if (/^\(.+\)$/.test(t)) return isTypeExpression(t.slice(1, -1), options)
  const name = /^([A-Z][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)(.*)$/.exec(t)
  if (name === null) return false
  let rest = name[2].trim()
  if (rest.startsWith('<')) {
    let depth = 0
    let close = -1
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === '<') depth += 1
      else if (rest[index] === '>' && --depth === 0) {
        close = index
        break
      }
    }
    if (close === -1) return false
    const args = splitTopLevel(rest.slice(1, close), ',')
    if (args.some((arg) => !isTypeExpression(arg, options))) return false
    rest = rest.slice(close + 1).trim()
  }
  return rest === ''
}

// #1411 S3: an inline object literal is a type annotation on a *call signature*
// only — `cleanup(): { retries: number }`, `Array<{ day: string }>`. It is not a
// type expression for the `name: Type` rule: `arguments: {}` and
// `schema: { type: 'string' }` are values, and the base classifier measured them.
// `options.annotation` is what tells the two callers apart: the annotation
// grammar of a call signature also accepts an intersection (`A & B`), because a
// return type is a declaration whatever operator it holds. The `name: value`
// rule does not: ADR 0029 decision item 1 keeps any other operator measured, so
// `mask: READ & WRITE,` and `healthz: DeploymentHealth & { … }` stay measured.
const STRICT_TYPE = { annotation: false }
const ANNOTATED_TYPE = { annotation: true }

function isObjectLiteralType(text, options) {
  const t = text.trim()
  if (!t.startsWith('{') || !t.endsWith('}')) return false
  const body = t.slice(1, -1).trim()
  if (body === '') return true
  const members = splitTopLevel(body, ';').flatMap((part) => splitTopLevel(part, ','))
  // Inside a type literal a member may be a literal type (`ok: true`, `code: 'x'`);
  // the same shape on a value line stays measured, which is the residual ADR 0029
  // records for `key: 'instance',`.
  const literalMember = /^(?:readonly\s+)?[A-Za-z_$][A-Za-z0-9_$]*\??\s*:\s*(?:'[^']*'|"[^"]*"|\d+(?:\.\d+)?|true|false)\s*[,;]?$/
  return members.every((member) => member.trim() === '' || isDeclarationMember(member.trim(), options) || literalMember.test(member.trim()))
}

function isTypeExpression(text, options = STRICT_TYPE) {
  const t = text.trim()
  if (t === '') return false
  if (options.annotation && isObjectLiteralType(t, options)) return true
  const parts = splitTopLevel(t, '|')
  if (parts.length > 1) return parts.every((part) => isTypeExpression(part, options) || LITERAL_TYPE.test(part.trim()))
  if (options.annotation) {
    const intersections = splitTopLevel(t, '&')
    if (intersections.length > 1) return intersections.every((part) => isTypeExpression(part, options))
  }
  return isTypeAtom(t, options)
}

function isDeclarationMember(trimmed, options = STRICT_TYPE) {
  const match = MEMBER_NAME.exec(trimmed)
  return match !== null && isTypeExpression(match[2], options)
}

// #1420: a call signature declares a method, and the `name: Type` rule above
// cannot see it — the name is followed by `(`, not `:`. `MEMBER_NAME` never
// matches a call signature, so every method declared inside an `interface`
// joined the changed-lines denominator and `#1418` read 6/256 on a diff whose
// added lines are declarations no test can execute.
//
// The head is `name` with optional `readonly`, an optional type-parameter block
// and an optional `?` on either side of it, then a balanced parameter list and a
// `: Type` annotation. A line that carries a body stays measured (`): void {`),
// and so does a head that continues on the next line (`claimNextQueued(`): those
// run when the method is called. Whether the line sits inside an `interface` is
// not consulted — the block is not read.
//
// #1437: the type-parameter block nests (`<T extends Record<string, Array<number>>>`),
// so it is scanned with a depth counter instead of matched by a regex, and `?`
// is accepted before the block too (`m?<T>(`). A fixed-depth regex stops
// silently at two levels and reproduces the bug it was written to fix.
const CALL_SIGNATURE_NAME = /^(?:readonly\s+)?[A-Za-z_$][A-Za-z0-9_$]*/

function typeParameterEnd(text, start) {
  let depth = 0
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]
    if (character === '<') depth += 1
    else if (character === '>') {
      // `=>` inside a constraint is an arrow, not a closing bracket.
      if (text[index - 1] === '=') continue
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return -1
}

// The index of the `(` that opens the parameter list, or -1 when the line is not
// a call-signature head. The multi-line walker uses the same shape, so a nested
// type-parameter block opens a span there too.
function callSignatureOpenParen(trimmed) {
  const name = CALL_SIGNATURE_NAME.exec(trimmed)
  if (name === null) return -1
  let index = name[0].length
  const skipSpace = () => {
    while (index < trimmed.length && /\s/.test(trimmed[index])) index += 1
  }
  skipSpace()
  if (trimmed[index] === '?') {
    index += 1
    skipSpace()
  }
  if (trimmed[index] === '<') {
    const end = typeParameterEnd(trimmed, index)
    if (end === -1) return -1
    index = end
    skipSpace()
    if (trimmed[index] === '?') {
      index += 1
      skipSpace()
    }
  }
  return trimmed[index] === '(' ? index : -1
}

function isCallSignature(trimmed) {
  // `new (x: string): Foo` and `new<T>(x: T): T` are construct signatures, and
  // `get value(): string` is an accessor member: ADR 0029 names both as residuals
  // this rule does not take, and `new` with type parameters or a spaced `(`
  // would otherwise read as a method named "new". `new` is a construct signature
  // only when no identifier character follows, so a name that merely starts with
  // `new` (`newThing(`, `new$foo(`) keeps its `(` directly and stays exempt.
  if (/^(?:new(?![\w$])|(?:get|set)\s)/.test(trimmed)) return false
  const open = callSignatureOpenParen(trimmed)
  if (open === -1) return false
  // The parameter list may nest a function type: `on(cb: (row: Row) => void): void`.
  let depth = 0
  let close = -1
  for (let index = open; index < trimmed.length; index += 1) {
    if (trimmed[index] === '(') depth += 1
    else if (trimmed[index] === ')' && --depth === 0) {
      close = index
      break
    }
  }
  if (close === -1) return false
  let rest = trimmed.slice(close + 1).trim()
  if (rest.endsWith(',') || rest.endsWith(';')) rest = rest.slice(0, -1).trim()
  if (rest === '' || rest.endsWith('{') || rest.endsWith('=')) return false
  const annotation = /^:\s*(.+)$/.exec(rest)
  return annotation !== null && isTypeExpression(annotation[1], ANNOTATED_TYPE)
}

// `namespace A { const x = 1 }` runs statements on the same line; the header
// `namespace A {` and an empty body (comments aside) declare only. The keyword
// list this replaces measured neither, so it hid an executable body.
function namespaceIsDeclaration(trimmed) {
  const open = trimmed.indexOf('{')
  if (open === -1) return true
  const body = trimmed
    .slice(open + 1)
    .replace(/\}\s*$/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .trim()
  return body === ''
}

// A line worth measuring. Comments, static imports and declaration heads are
// not executable, and a declaration member is not either. `import(` and
// `import.meta` are expressions, not static imports, so they stay measured.
export function isMeasuredLine(line) {
  const trimmed = String(line ?? '').trim()
  if (trimmed === '') return false
  if (/^(?:\/\/|\/\*|\*(?:\/|\s|$)|\*\/)/.test(trimmed)) return false
  if (/^import\b/.test(trimmed) && !/^import\s*[.(]/.test(trimmed)) return false
  if (/^export\s+(?:type|interface|declare)\b/.test(trimmed)) return false
  if (/^(?:type|interface|declare)\b/.test(trimmed)) return false
  if (/^(?:export\s+)?(?:declare\s+)?namespace\b/.test(trimmed)) return !namespaceIsDeclaration(trimmed)
  if (isDeclarationMember(trimmed)) return false
  if (isCallSignature(trimmed)) return false
  if (!/[A-Za-z0-9_$]/.test(trimmed)) return false
  return true
}

// #1411: a line-shape rule cannot see across lines. The head `import type {`,
// the wrapped `export interface X extends` and the open parameter list of a
// method all sit on one line while the lines that finish them carry text a
// line-local rule measures (`FromDb,`, `SecondStore {`, `attempt?: { … },`,
// `): JobRow | undefined {`). Those lines are declarations: nothing executes
// until the statement or the parameter list closes.
//
// The walker carries three states:
//   - an `import` statement, from its head to its `} from '…'` line;
//   - an `interface` head that wraps before its `{`;
//   - an open parameter list inside an `interface` or an object initializer,
//     whose closing line belongs to the head, including a body brace it opens.
// Braces inside parentheses are type annotations and never open a block. A bare
// call inside a function body is not a declaration head: the enclosing context
// is `block`, and its argument lines stay measured.
// Blank strings and comments so their braces and parentheses cannot move the
// state. The state spans lines for a block comment or a template literal.
function scrubForStructure(line, state) {
  let out = ''
  let index = 0
  while (index < line.length) {
    const character = line[index]
    if (state.blockComment) {
      const end = line.indexOf('*/', index)
      if (end === -1) return out
      state.blockComment = false
      index = end + 2
      continue
    }
    if (state.quote !== '') {
      const end = line.indexOf(state.quote, index)
      if (end === -1) return out
      out += state.quote
      state.quote = ''
      index = end + 1
      continue
    }
    if (character === '/' && line[index + 1] === '/') break
    if (character === '/' && line[index + 1] === '*') {
      state.blockComment = true
      index += 2
      continue
    }
    if (character === "'" || character === '"' || character === '`') {
      state.quote = character
      out += character
      index += 1
      continue
    }
    out += character
    index += 1
  }
  return out
}

// The measured line numbers of one file's text, 1-based. `isMeasuredLine` keeps
// its one-line contract for callers that only have a line; this walker is the
// contract the changed-lines gate reads when it can read the file.
//
// #1411 review: a declaration span ends at its closing token, not at the end of
// the line. `): Row { return store.next() },` closes a parameter list and then
// runs a body, and `} from './x.js'; boot()` closes an import and then runs a
// statement. Those tails execute, so the line is not exempt merely because the
// span closes there — the tail has to be an annotation, a terminator or a brace
// that opens a body.
function parenCloseIndex(code, depth) {
  let level = depth
  for (let index = 0; index < code.length; index += 1) {
    if (code[index] === '(') level += 1
    else if (code[index] === ')' && (level -= 1) === 0) return index
  }
  return -1
}

// The scrubber keeps a string as its two quote characters, so an import's module
// specifier reads as `''` and everything after it is the line's tail.
function importCloseTail(code) {
  const match = /}\s*from\s*(['"])\1(.*)$/.exec(code)
  return match === null ? null : match[2]
}

// A span-closing tail is part of the declaration while it is an annotation, a
// terminator, or a brace that opens a body: `: void`, `: void {`, `;`, `{}`.
// `: void { save() }` and `; boot()` carry code and are not.
function spanTailIsDeclaration(text) {
  const rest = String(text ?? '').trim()
  if (rest === '') return true
  if (/^[,;{}]+$/.test(rest)) return true
  const annotation = /^:\s*(.+)$/.exec(rest)
  if (annotation === null) return false
  let candidate = annotation[1].trim()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (isTypeExpression(candidate, ANNOTATED_TYPE)) return true
    if (!/[{,;}]$/.test(candidate)) return false
    candidate = candidate.slice(0, -1).trim()
  }
  return false
}

export function measuredLines(text) {
  const raw = String(text ?? '').split('\n')
  const measured = new Set()
  const scan = { blockComment: false, quote: '' }
  let importSpan = false
  let interfaceHead = false
  let pendingInterface = false
  let paramsDepth = 0
  let parens = 0
  const contexts = []
  const top = () => contexts[contexts.length - 1]
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index]
    const code = scrubForStructure(line, scan)
    const trimmedCode = code.trim()
    let exempt = false
    if (paramsDepth > 0) {
      const close = parenCloseIndex(code, paramsDepth)
      if (close === -1) {
        exempt = true
        paramsDepth += parenBalance(code)
        if (paramsDepth < 0) paramsDepth = 0
      } else {
        paramsDepth = 0
        exempt = spanTailIsDeclaration(code.slice(close + 1))
      }
    } else if (importSpan) {
      const tail = importCloseTail(code)
      if (tail === null) {
        exempt = true
      } else {
        importSpan = false
        exempt = spanTailIsDeclaration(tail)
      }
    } else if (interfaceHead) {
      exempt = true
      if (trimmedCode.includes('{')) interfaceHead = false
    } else if (/^import\b/.test(trimmedCode) && !/^import\s*[.(]/.test(trimmedCode) && !/\bfrom\s*['"]/.test(trimmedCode) && trimmedCode.includes('{')) {
      exempt = true
      importSpan = true
    } else if (/^(?:export\s+)?interface\b/.test(trimmedCode) && !trimmedCode.includes('{')) {
      exempt = true
      interfaceHead = true
      pendingInterface = true
    }

    const before = parens
    const balance = parenBalance(code)
    const after = before + balance
    // A member head whose parameter list is open on the line, inside an
    // interface or an object initializer, is a declaration until that list
    // closes. In a function body the same shape is a call and stays measured.
    if (!exempt && before === 0 && after > 0 && (top() === 'interface' || top() === 'object') && callSignatureOpenParen(trimmedCode) !== -1) {
      exempt = true
      paramsDepth = after
    }
    if (!exempt && isMeasuredLine(line)) measured.add(index + 1)

    // Walk the braces at paren depth 0: a `{` opens a context, a `}` closes it.
    let depth = before
    for (const character of code) {
      if (character === '(') depth += 1
      else if (character === ')') depth -= 1
      else if (depth === 0 && character === '{') {
        if (pendingInterface || /^(?:export\s+)?(?:interface|type)\b/.test(trimmedCode)) {
          contexts.push('interface')
          pendingInterface = false
        } else if (/=\s*$/.test(trimmedCode.slice(0, trimmedCode.lastIndexOf('{')))) {
          contexts.push('object')
        } else {
          contexts.push('block')
        }
      } else if (depth === 0 && character === '}') {
        contexts.pop()
      }
    }
    parens = after
  }
  return [...measured].sort((left, right) => left - right)
}

function parenBalance(code) {
  let depth = 0
  for (const character of code) {
    if (character === '(') depth += 1
    else if (character === ')') depth -= 1
  }
  return depth
}

// git C-quotes a path that holds a byte it will not print: `"a/src/lib/\346\227\245.ts"`.
// Left quoted, the name starts with `"`, fails the `src/` test, and its whole file
// is dropped — which the gate would report as `skip`, not as a refusal.
function unquotePath(target) {
  const text = String(target ?? '').trim()
  if (!text.startsWith('"')) return text
  const body = text.endsWith('"') ? text.slice(1, -1) : text.slice(1)
  const bytes = []
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]
    if (character !== '\\') {
      bytes.push(...Buffer.from(character, 'utf8'))
      continue
    }
    const next = body[index + 1] ?? ''
    if (Object.hasOwn(simple, next)) {
      bytes.push(simple[next])
      index += 1
      continue
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(index + 1))
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8))
      index += octal[0].length
      continue
    }
    bytes.push(...Buffer.from(next, 'utf8'))
    index += 1
  }
  return Buffer.from(bytes).toString('utf8')
}

// The added lines of a unified diff, per file under `src/**`. `git diff
// --unified=0` is the input: every `+` line is an added line, and its number is
// the running new-file counter of the hunk header. `---`/`+++` are headers and
// `-` lines advance only the old file, so neither is added.
//
// A `+++ ` line is a header only outside a hunk. Inside one it can be content: an
// added line whose text begins with `++ ` prints as `+++ …`, and reading that as
// a header used to reset the path, drop the rest of the file and let the run
// print `skip`. The `inHunk` flag is that state, and `diff --git` is what ends it.
export function addedLinesFromDiff(diffText) {
  const added = {}
  let path = ''
  let line = 0
  let inHunk = false
  for (const raw of String(diffText ?? '').split('\n')) {
    if (!inHunk && raw.startsWith('+++ ')) {
      const target = unquotePath(raw.slice(4)).replace(/^b\//, '')
      const candidate = normalize(target)
      path = target === '/dev/null' || !SOURCE.test(candidate) || isGeneratedPath(candidate) ? '' : candidate
      if (path !== '') added[path] ??= []
      continue
    }
    if (raw.startsWith('diff --git ')) {
      inHunk = false
      path = ''
      continue
    }
    if (raw.startsWith('@@')) {
      const match = /\+(\d+)/.exec(raw)
      line = match === null ? 0 : Number(match[1])
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (raw.startsWith('+')) {
      if (path !== '') added[path].push({ line, text: raw.slice(1) })
      line += 1
      continue
    }
    if (raw.startsWith('-') || raw.startsWith('\\')) continue
    if (raw.startsWith(' ')) {
      line += 1
      continue
    }
    // Not hunk content: the next file's header starts here.
    inHunk = false
    path = ''
  }
  return added
}

// `337-339 347` is one cell: a range of uncovered lines and a single line.
function parseRanges(cell) {
  const lines = []
  for (const token of String(cell ?? '').split(/[\s,]+/).filter((part) => part !== '')) {
    const range = /^(\d+)-(\d+)$/.exec(token)
    if (range !== null) {
      for (let number = Number(range[1]); number <= Number(range[2]); number += 1) lines.push(number)
      continue
    }
    if (/^\d+$/.test(token)) lines.push(Number(token))
  }
  return lines
}

// The report nests directories: `src` is a row, `lib` is a row under it and the
// file is a row under that, so a file's path is the join of its ancestors. The
// `line %` cell is what tells a directory row from a file row — a directory is
// printed with the three percentage cells empty.
export function parseCoverageReport(reportText) {
  const uncovered = {}
  const stack = []
  let inside = false
  for (const raw of String(reportText ?? '').split('\n')) {
    if (raw.includes('start of coverage report')) {
      inside = true
      continue
    }
    if (raw.includes('end of coverage report')) {
      inside = false
      continue
    }
    if (!inside || !raw.includes('|')) continue
    // Node prints the report behind `# ` when stdout is not a terminal and `ℹ `
    // when it is. The spaces after that bullet carry the directory depth.
    const body = raw.replace(/^\s*(?:[#ℹ*]\s?)?/, '')
    const cells = body.split('|')
    if (cells.length < 5) continue
    const rawName = cells[0]
    const name = rawName.trim()
    if (name === '' || name === 'file' || name === 'all files') continue
    const depth = rawName.length - rawName.trimStart().length
    const numeric = cells.slice(1, 4).some((cell) => cell.trim() !== '')
    if (!numeric) {
      stack.length = depth
      stack[depth] = name
      continue
    }
    const full = [...stack.slice(0, depth), name].join('/')
    uncovered[full] = parseRanges(cells[cells.length - 1])
  }
  return uncovered
}

// The waiver is a line of its own in the pull request body: an explicit
// justification a reviewer can read and object to. A body that merely mentions
// the marker does not waive anything.
export function waiverFromBody(body) {
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^No-test:\s*\S/.test(trimmed)) return trimmed
    if (/^coverage:no-test\s*(?:[—:-]\s*)?\S/.test(trimmed)) return trimmed
  }
  return null
}

// Join the two inputs and answer. `measured` counts the added lines that are
// code, `covered` the ones the report does not list as uncovered, and a
// violation is a measured line the report does list.
export function evaluateChangedLines({ diff, report, floor = 80, sources = {} }) {
  const added = addedLinesFromDiff(diff)
  const uncoveredByPath = parseCoverageReport(report)
  // #1411: when the caller can read the file at the head, a changed line is
  // judged with the declaration state around it; without the file the line-local
  // rule is still the contract.
  const measuredByPath = {}
  for (const path of Object.keys(added)) {
    if (typeof sources[path] === 'string') measuredByPath[path] = new Set(measuredLines(sources[path]))
  }
  let measured = 0
  let covered = 0
  const violations = []
  const missing = []
  for (const [path, entries] of Object.entries(added)) {
    // A missing row is not "fully covered": it means the suite never loaded the
    // file, which is exactly what a changed-lines gate has to refuse.
    const listed = Object.hasOwn(uncoveredByPath, path)
    const uncovered = new Set(uncoveredByPath[path] ?? [])
    if (!listed) missing.push(path)
    const perFile = measuredByPath[path]
    for (const entry of entries) {
      if (perFile !== undefined ? !perFile.has(entry.line) : !isMeasuredLine(entry.text)) continue
      measured += 1
      if (uncovered.has(entry.line) || !listed) violations.push({ path, line: entry.line })
      else covered += 1
    }
  }
  violations.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line)
  const ratio = measured === 0 ? 0 : Math.round((covered / measured) * 1000) / 10
  const ok = measured === 0 || covered * 100 >= floor * measured
  const code = measured === 0 ? 'NO_SOURCE_LINES' : ok ? 'OK' : 'BELOW_FLOOR'
  return { ok, code, measured, covered, ratio, floor, violations, missing }
}
