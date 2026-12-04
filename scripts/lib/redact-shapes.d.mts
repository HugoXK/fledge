// Types for the shared secret recogniser, so the TypeScript app and suite can
// import the implementation the bridge also runs without turning on allowJs
// (#1525).
export declare const LITERAL_MIN_LENGTH: number

/** The literal values worth replacing: strings of at least the floor, deduped, longest first. */
export declare function usableLiterals(values: readonly unknown[]): string[]

/** Redact every shape and every registered literal in `value`. */
export declare function redactText(value: unknown, literals?: readonly unknown[]): string
