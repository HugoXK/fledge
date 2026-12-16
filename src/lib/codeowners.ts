// #1394: read `CODEOWNERS` and decide who owns a changed path — parsing and
// matching only. No routing, no store, no UI, and no network: owner tokens are
// kept verbatim (`@user`, `@org/team`, an address) and never resolved here, so
// the ownership question can be tested before it is given authority.
//
// #1395 Security ①: a `CODEOWNERS` file is untrusted input. Matching used to
// compile one `RegExp` per rule and run it per path, so a pattern with many
// `[^/]*` groups against a long path could backtrack without bound. The matcher
// below is a dynamic program over (pattern token, path character) — worst case
// `tokens × path` steps, no backtracking — and the parser refuses a pattern
// longer than `MAX_PATTERN_LENGTH`, with more than `MAX_PATTERN_STARS` stars, a
// file over `MAX_FILE_BYTES`, or more than `MAX_RULES` rules (#1395 Security ②).

/** GitHub's documented locations, in the order they are tried; the first found wins. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const

/** Longest accepted pattern, in characters. */
export const MAX_PATTERN_LENGTH = 200
/** Most `*` characters accepted in one pattern. */
export const MAX_PATTERN_STARS = 16
/** Most rules accepted in one file. */
export const MAX_RULES = 128
/** Largest accepted file, in bytes. */
export const MAX_FILE_BYTES = 64 * 1024
/**
 * Most DP slots one decision may spend before matching. The caps above bound
 * the parse, not the decision: 128 rules × 3000 paths × 255 characters is
 * ~2×10¹⁰ slots, which the iterative matcher turns at a measured
 * ~1.5×10⁸ slots/s — over two minutes. This estimate keeps the worst admitted
 * decision under a second (~0.67 s at that rate), so `buildReviewPacket`
 * compares it first and falls back instead of running the matrix
 * (#1395 Security ②/⑥, follow-up).
 */
export const MAX_DECISION_SLOTS = 100_000_000

export interface CodeownersRule {
  /** The pattern exactly as the file spells it, for reporting. */
  pattern: string
  owners: string[]
  line: number
}

export interface Matched {
  kind: 'matched'
  owners: string[]
  pattern: string
  /** The file that was read, one of `CODEOWNERS_PATHS`. */
  file: string
  /** The rule's line in that file, so a decision can quote it. */
  line: number
}

export interface NoMatch {
  kind: 'no-match'
  owners: null
  file: string
}

export interface Missing {
  kind: 'missing'
  owners: null
  file: null
}

export type CodeownersResult = Matched | NoMatch | Missing

/** A parsed file whose patterns are compiled once, so a decision matches every path against one parse. */
export interface CompiledCodeowners {
  file: string
  rules: readonly CodeownersRule[]
}

/** A malformed file is refused by name and by line; it is never "no owners". */
export class CodeownersParseError extends Error {
  readonly line: number

  constructor(message: string, line: number) {
    super(`CODEOWNERS line ${String(line)}: ${message}`)
    this.name = 'CodeownersParseError'
    this.line = line
  }
}

const OWNER = /^@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/
const ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

/**
 * A malformed owner token is quoted back in the parse error, and that error
 * reaches the audit detail. The token may be someone's address, so the message
 * keeps the shape and drops the identity.
 */
function maskOwner(token: string): string {
  const head = token.startsWith('@') ? '@' : ''
  const rest = token.slice(head.length)
  return rest.length === 0 ? `${head}***` : `${head}${rest.slice(0, 1)}***`
}

function normalize(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

type Token =
  | { kind: 'literal'; char: string }
  | { kind: 'star' }
  | { kind: 'globstar' }
  | { kind: 'globstar-slash' }
  | { kind: 'one' }

interface CompiledPattern {
  anchored: boolean
  directory: boolean
  tokens: Token[]
  /** The longest literal run; a matching path must contain it contiguously. */
  literal: string
}

const compiled = new WeakMap<CodeownersRule, CompiledPattern>()

function compilePattern(pattern: string): CompiledPattern {
  // A trailing slash names a directory, so it owns everything under it.
  const directory = pattern.endsWith('/')
  const body = pattern.replace(/^\/+/, '').replace(/\/+$/, '')
  const anchored = pattern.startsWith('/') || pattern.includes('/')
  const tokens: Token[] = []
  let literal = ''
  let run = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string
    if (char === '*') {
      const start = index
      let stars = 1
      while (body[index + 1] === '*') {
        stars += 1
        index += 1
      }
      // A gitignore globstar is its own path segment: `**/`, `/**`, or `/**/`.
      // Consecutive asterisks inside a segment are regular asterisks, so they
      // must not cross `/`.
      const beforeBoundary = start === 0 || body[start - 1] === '/'
      const followedBySlash = body[index + 1] === '/'
      const afterBoundary = index === body.length - 1 || followedBySlash
      if (stars >= 2 && beforeBoundary && afterBoundary) {
        // A following slash is part of the crossing so `docs/**/guide.md` also
        // matches `docs/guide.md`.
        if (followedBySlash) {
          tokens.push({ kind: 'globstar-slash' })
          index += 1
        } else {
          tokens.push({ kind: 'globstar' })
        }
      } else {
        tokens.push({ kind: 'star' })
      }
      run = ''
      continue
    }
    if (char === '?') {
      tokens.push({ kind: 'one' })
      run = ''
      continue
    }
    tokens.push({ kind: 'literal', char })
    run += char
    if (run.length > literal.length) literal = run
  }
  return { anchored, directory, tokens, literal }
}

// The slot table is reused across calls: a decision matches thousands of paths,
// and one fresh array per (rule, path) pair would cost more than the matching.
let table = new Uint8Array(0)

/**
 * The DP is filled bottom-up, one row per pattern token, so the depth is
 * `tokens × path` slots and never the call stack: a 4096-character path is a
 * legal path, not a `RangeError` (#1395 Security ⑤).
 */
function matches(pattern: CompiledPattern, path: string): boolean {
  if (pattern.literal !== '' && !path.includes(pattern.literal)) return false
  const tokens = pattern.tokens
  const length = path.length
  const width = length + 1
  const rows = tokens.length + 1
  const size = rows * width
  if (table.length < size) table = new Uint8Array(size)
  const values = table

  // Row `tokens.length`: the pattern is consumed. A directory pattern owns
  // everything under its path, so a match may stop just before a `/`.
  const finalRow = tokens.length * width
  for (let si = length; si >= 0; si -= 1) {
    values[finalRow + si] = si === length || (pattern.directory && path[si] === '/') ? 1 : 0
  }

  for (let ti = tokens.length - 1; ti >= 0; ti -= 1) {
    const row = ti * width
    const below = row + width
    const token = tokens[ti] as Token
    // `globstar-slash` may cross any number of segments after `si`; carrying
    // the answer down from `si + 1` keeps each slot O(1), so the row stays
    // inside the estimate `decisionSlots` charges for it.
    let crossing = 0
    for (let si = length; si >= 0; si -= 1) {
      const char = si < length ? (path[si] as string) : ''
      let answer = values[below + si] === 1
      switch (token.kind) {
        case 'literal':
          answer = si < length && char === token.char && values[below + si + 1] === 1
          break
        case 'one':
          answer = si < length && char !== '/' && values[below + si + 1] === 1
          break
        case 'star':
          answer = answer || (si < length && char !== '/' && values[row + si + 1] === 1)
          break
        case 'globstar':
          answer = answer || (si < length && values[row + si + 1] === 1)
          break
        case 'globstar-slash':
          if (si < length && char === '/' && values[below + si + 1] === 1) crossing = 1
          answer = answer || crossing === 1
          break
      }
      values[row + si] = answer ? 1 : 0
    }
  }

  if (pattern.anchored) return values[0] === 1
  // An unanchored pattern may start at any segment boundary.
  for (let start = 0; start <= length; start += 1) {
    if ((start === 0 || path[start - 1] === '/') && values[start] === 1) return true
  }
  return false
}

/** The DP slots a decision spends: `Σ_rules (tokens+1) × (path+1)`. */
export function decisionSlots(parsed: CompiledCodeowners, changedPaths: readonly string[]): number {
  let perCharacter = 0
  for (const rule of parsed.rules) {
    const pattern = compiled.get(rule)
    if (pattern !== undefined) perCharacter += pattern.tokens.length + 1
  }
  let slots = 0
  for (const changedPath of changedPaths) {
    const added = perCharacter * (normalize(changedPath).length + 1)
    if (added > MAX_DECISION_SLOTS) return added
    slots += added
    if (slots > MAX_DECISION_SLOTS) return slots
  }
  return slots
}

/**
 * Parse the text into ordered rules. A line is `<pattern> <owner> [owner…]`;
 * blank lines and `#` comments are skipped. The precedence is "last match wins",
 * which is the specification's rule — not the first match, which is the common
 * misreading.
 */
export function parseCodeowners(text: string): CodeownersRule[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
    throw new CodeownersParseError(`the file is larger than ${String(MAX_FILE_BYTES)} bytes`, 1)
  }
  const rules: CodeownersRule[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const [index, raw] of lines.entries()) {
    const line = index + 1
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (rules.length >= MAX_RULES) throw new CodeownersParseError(`the file has more than ${String(MAX_RULES)} rules`, line)
    const parts = trimmed.split(/\s+/)
    const pattern = parts[0] ?? ''
    const owners = parts.slice(1)
    // `!` negation is not part of the CODEOWNERS specification, and silently
    // treating it as a pattern would hide a file the author expected to exclude.
    if (pattern === '' || pattern.startsWith('!')) throw new CodeownersParseError('a pattern is not a negation or empty', line)
    if (pattern.length > MAX_PATTERN_LENGTH) throw new CodeownersParseError(`the pattern is longer than ${String(MAX_PATTERN_LENGTH)} characters`, line)
    let stars = 0
    for (const char of pattern) if (char === '*') stars += 1
    if (stars > MAX_PATTERN_STARS) throw new CodeownersParseError(`the pattern has more than ${String(MAX_PATTERN_STARS)} stars`, line)
    if (owners.length === 0) throw new CodeownersParseError('the rule names no owner', line)
    for (const owner of owners) {
      if (!OWNER.test(owner) && !ADDRESS.test(owner)) {
        throw new CodeownersParseError(`"${maskOwner(owner)}" is not @user, @org/team or an address`, line)
      }
    }
    // Compile now so a bad pattern is reported at parse time, with its line.
    const rule: CodeownersRule = { pattern, owners, line }
    try {
      compiled.set(rule, compilePattern(pattern))
    } catch (error) {
      throw new CodeownersParseError(error instanceof Error ? error.message : String(error), line)
    }
    rules.push(rule)
  }
  return rules
}

/** The file that is read, in the documented order; the first one found wins. */
export function locateCodeowners(files: Readonly<Record<string, string>>): { file: string; text: string } | null {
  for (const candidate of CODEOWNERS_PATHS) {
    const text = files[candidate]
    if (typeof text === 'string') return { file: candidate, text }
  }
  return null
}

/**
 * Parse the located file once, so a decision can match every changed path
 * against the same rules instead of re-reading and re-compiling per path
 * (#1395 Security ②). A missing file is `null`, the same outcome
 * `codeownersFor` reports as `missing`.
 */
export function compileCodeowners(files: Readonly<Record<string, string>>): CompiledCodeowners | null {
  const located = locateCodeowners(files)
  if (located === null) return null
  return { file: located.file, rules: parseCodeowners(located.text) }
}

/** Match one normalized path against an already compiled file. Last match wins. */
export function matchCodeowners(parsed: CompiledCodeowners, changedPath: string): CodeownersResult {
  const path = normalize(changedPath)
  let winner: CodeownersRule | null = null
  for (const rule of parsed.rules) {
    const pattern = compiled.get(rule)
    if (pattern !== undefined && matches(pattern, path)) winner = rule
  }
  if (winner === null) return { kind: 'no-match', owners: null, file: parsed.file }
  return { kind: 'matched', owners: [...winner.owners], pattern: winner.pattern, file: parsed.file, line: winner.line }
}

/**
 * Match one changed path. A missing file and an unmatched path are different
 * outcomes: the first asks the caller to fall back, the second says this
 * repository's rules did not claim the path.
 */
export function codeownersFor(files: Readonly<Record<string, string>>, changedPath: string): CodeownersResult {
  const parsed = compileCodeowners(files)
  if (parsed === null) return { kind: 'missing', owners: null, file: null }
  return matchCodeowners(parsed, changedPath)
}
