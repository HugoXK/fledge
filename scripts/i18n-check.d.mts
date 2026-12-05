// Types for the i18n gate, so the TypeScript suite can drive the checker the
// same way the CLI does and read the report without a cast.

export const RULES: readonly I18nRule[]

export type I18nRule = 'hardcoded-literal' | 'empty-translation' | 'empty-catalog' | 'identical-pair'

export interface I18nFinding {
  file: string
  line: number
  rule: I18nRule
  detail: string
}

export interface I18nAllowlist {
  'hardcoded-literal': string[]
  'empty-translation': string[]
  'empty-catalog': string[]
  'identical-pair': string[]
}

export interface I18nReport {
  findings: I18nFinding[]
  scanned: { views: number; catalog: boolean }
}

export interface TemplateChunk {
  start: number
  end: number
  /** The chunk stops at a `${` hole rather than at the closing backtick. */
  cut: boolean
  /** The literal is an argument of `t(…)`, so it is already translated. */
  translated: boolean
}

export function emptyAllowlist(): I18nAllowlist

export function loadAllowlist(path: string): I18nAllowlist

/** Template chunks in source order; a template nested inside a `${…}` hole is omitted. */
export function templateChunks(text: string): TemplateChunk[]

export function checkI18n(options: { root: string; allowlist?: I18nAllowlist }): Promise<I18nReport>
