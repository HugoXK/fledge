// Types for the publisher entrypoint, so a test can import the entry itself and
// exercise the guarded range. A lib-level test cannot see the entry's wiring:
// the two `ReferenceError`s on main and the hoisted-throw below are all defects
// that only a test importing the entry can fail on.
export interface JudgedRange {
  from: { base: string | undefined; ref: string | undefined }
  refusal: string | null
}

/** The range `range()` would return, or the refusal its throw becomes. Never throws. */
export declare function judgedRange(run: unknown): JudgedRange
