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
}

export function emptyAllowlist(): I18nAllowlist

export function loadAllowlist(path: string): I18nAllowlist

export function templateChunks(text: string): TemplateChunk[]

export function checkI18n(options: { root: string; allowlist?: I18nAllowlist }): Promise<I18nReport>
