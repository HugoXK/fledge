export declare const GATE_ENTRYPOINTS: string[]
export declare function importSpecifiers(source: string): string[]
export declare function resolveSpecifier(fromPath: string, specifier: string): string | null
export declare function moduleClosure(options: { entryPaths?: string[]; read: (path: string) => string }): string[]
export declare function closureSha(options: { entryPaths?: string[]; read: (path: string) => string }): string
export declare function stripComments(source: string): string
