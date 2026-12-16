// Types for the pure pull request body rules, so the TypeScript suite can call
// them directly instead of only through the CLI.
export interface ReviewPolicyNames {
  writers?: string[]
  authors?: string[]
  [key: string]: unknown
}

export interface AttributionList {
  name: 'authors' | 'writers'
  names: string[]
}

export declare function firstLine(body: unknown): string
// The fence view: the body with fenced code blocks removed. Exported so the
// suite can assert on the scanner directly.
export declare function unfenced(body: unknown): string
// The prose view the body rules read (fences, indented code, comments and inline
// code removed); the suite asserts on it directly, not only through a rule.
export declare function proseOnly(body: unknown): string
export declare function hasRanSection(body: unknown): boolean
export declare function hasNotRunSection(body: unknown): boolean
export declare function ranHeading(body: unknown): string | null
export declare function notRunHeading(body: unknown): string | null
export declare function attributionList(policy: ReviewPolicyNames | undefined): AttributionList
export declare function checkAttribution(body: unknown, policy: ReviewPolicyNames | undefined): string | null
// `author` is the pull request author login; it only ever narrows the four body
// rules for a generated dependency bump (#982) and never relaxes the attribution
// check.
export declare function isDependabotBump(body: unknown, author: unknown): boolean
export declare function checkBody(body: unknown, policy: ReviewPolicyNames | undefined, author?: string): string[]
