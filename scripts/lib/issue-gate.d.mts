// Types for issue-gate.mjs, the pairing every `scripts/lib/*.mjs` module carries,
// so `scripts/pr-lint.mjs` can import the decision without `allowJs`.

/** The two reads the decision needs; the CLI builds them, a test can fake them. */
export interface IssueGateApi {
  /** Base URL without a trailing slash: `https://api.github.com`. */
  base: string
  /** One JSON read that must succeed; a non-OK answer is the caller's failure. */
  getJson(url: string): Promise<{ value: unknown; link: string | null | undefined }>
  /** One JSON read that may fail: `null` means the caller was not judged on it. */
  tryJson(url: string): Promise<unknown>
}

export interface IssueGateDecision {
  /** The 0–8 code the CLI exits with. 6 is never returned: it is thrown. */
  exitCode: 0 | 1 | 2 | 3 | 4 | 5 | 7 | 8
  /** The exact `issue-gate: …` line the CLI prints on stdout. */
  machineLine: string
  /** The stderr sentence, or `null` for `ok`. */
  reason: string | null
  /** stderr notes that ride beside the line, in print order. */
  notes: string[]
  /** The card's labels, so a bundle caller can compare `area:` without a second read. */
  labels: string[]
}

export function judgeIssue(options: {
  api: IssueGateApi
  /** The one body comparator, `bodyHashes` from `issue-body-hash.mjs`. */
  hash(body: string): { raw: string; trimmed: string }
  repo: string
  issueNumber: number
  policyPath?: string
}): Promise<IssueGateDecision>
