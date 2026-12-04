// Types for pr-bundle.mjs, the pairing every `scripts/lib/*.mjs` module carries,
// so a TypeScript suite can test the parser without `allowJs`.

export interface ClosingRefs {
  /** Card numbers in body order, deduplicated. */
  refs: number[]
  /** One sentence per body mistake; empty means the set is readable. */
  errors: string[]
  /** Whether any `Fixes` line was found at all. */
  present: boolean
}

export interface Bundle {
  /** Whether the body carries a `Bundle:` line. */
  present: boolean
  /** Card numbers in the order written; empty when the grammar rejected the line. */
  refs: number[]
  /** One sentence per grammar mistake; empty means the set is readable. */
  errors: string[]
}

export const BUNDLE_MAX: number

export function withoutCode(body: string): string

export function parseClosingRefs(body: string): ClosingRefs

export function parseBundle(body: string): Bundle

export function bundleMismatch(bundleRefs: number[], closingRefs: number[]): string | null
