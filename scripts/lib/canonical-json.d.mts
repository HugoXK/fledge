// Types for canonical-json.mjs so the TypeScript suites can import it.

/** Throws a TypeError naming the path when `value` is not representable in JSON. */
export declare function canonicalJson(value: unknown): string
export declare function sha256Text(text: string): string
