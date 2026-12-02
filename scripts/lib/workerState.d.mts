export interface LeaseRow {
  id: string
  owner: string | null
  lease_until: string | null
}

export declare const USAGE: string
export declare class UsageError extends Error {}
export declare function defaultDbPath(env?: NodeJS.ProcessEnv): string
export declare function parseArgs(argv: string[], env?: NodeJS.ProcessEnv): { help: boolean; db: string }
export declare function leaseLine(row: LeaseRow, now?: number): string
export declare function formatLeases(rows: LeaseRow[], now?: number): string
export declare function readLeases(dbPath: string): LeaseRow[]
