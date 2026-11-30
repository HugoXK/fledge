// #1394: read `CODEOWNERS` and decide who owns a changed path — parsing and
// matching only. No routing, no store, no UI, and no network: owner tokens are
// kept verbatim (`@user`, `@org/team`, an address) and never resolved here, so
// the ownership question can be tested before it is given authority.

/** GitHub's documented locations, in the order they are tried; the first found wins. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const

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

function normalize(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function patternToRegExp(pattern: string): RegExp {
  // A trailing slash names a directory, so it owns everything under it.
  const directory = pattern.endsWith('/')
  const body = pattern.replace(/^\/+/, '').replace(/\/+$/, '')
  const anchored = pattern.startsWith('/') || pattern.includes('/')
  let source = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '*') {
      if (body[index + 1] === '*') {
        index += 1
        // `**` crosses slashes; a following slash is part of the crossing so
        // `docs/**/guide.md` also matches `docs/guide.md`.
        source += body[index + 1] === '/' ? '(?:.*/)?' : '.*'
        if (body[index + 1] === '/') index += 1
        continue
      }
      source += '[^/]*'
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += char !== undefined && /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : (char ?? '')
  }
  const prefix = anchored ? '^' : '(?:^|.*/)'
  const suffix = directory ? '(?:/.*)?$' : '$'
  return new RegExp(`${prefix}${source}${suffix}`)
}

/**
 * Parse the text into ordered rules. A line is `<pattern> <owner> [owner…]`;
 * blank lines and `#` comments are skipped. The precedence is "last match wins",
 * which is the specification's rule — not the first match, which is the common
 * misreading.
 */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const [index, raw] of lines.entries()) {
    const line = index + 1
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const parts = trimmed.split(/\s+/)
    const pattern = parts[0] ?? ''
    const owners = parts.slice(1)
    // `!` negation is not part of the CODEOWNERS specification, and silently
    // treating it as a pattern would hide a file the author expected to exclude.
    if (pattern === '' || pattern.startsWith('!')) throw new CodeownersParseError('a pattern is not a negation or empty', line)
    if (owners.length === 0) throw new CodeownersParseError('the rule names no owner', line)
    for (const owner of owners) {
      if (!OWNER.test(owner) && !ADDRESS.test(owner)) {
        throw new CodeownersParseError(`"${owner}" is not @user, @org/team or an address`, line)
      }
    }
    // Compile now so a bad pattern is reported at parse time, with its line.
    try {
      patternToRegExp(pattern)
    } catch (error) {
      throw new CodeownersParseError(error instanceof Error ? error.message : String(error), line)
    }
    rules.push({ pattern, owners, line })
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
 * Match one changed path. A missing file and an unmatched path are different
 * outcomes: the first asks the caller to fall back, the second says this
 * repository's rules did not claim the path.
 */
export function codeownersFor(files: Readonly<Record<string, string>>, changedPath: string): CodeownersResult {
  const located = locateCodeowners(files)
  if (located === null) return { kind: 'missing', owners: null, file: null }
  const path = normalize(changedPath)
  const rules = parseCodeowners(located.text)
  let winner: CodeownersRule | null = null
  for (const rule of rules) {
    if (patternToRegExp(rule.pattern).test(path)) winner = rule
  }
  if (winner === null) return { kind: 'no-match', owners: null, file: located.file }
  return { kind: 'matched', owners: [...winner.owners], pattern: winner.pattern, file: located.file }
}
