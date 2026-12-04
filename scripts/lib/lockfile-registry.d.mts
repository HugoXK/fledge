// Types for the lockfile registry checker, so the TypeScript suite can call the
// real implementation and build its own fixtures instead of restating the rules.

export type LockfileProblem =
  | 'off-allowlist-host'
  | 'missing-integrity'
  | 'unparsable-resolved'
  | 'unreadable-entry'
  | 'missing-packages'

export interface LockfileFinding {
  entry: string
  problem: LockfileProblem
  host?: string | null
}

export interface LockfileReport {
  findings: LockfileFinding[]
  skippedLinks: string[]
  resolvedCount: number
}

/** The hosts a resolved tarball may name. A second host is a change to this list. */
export declare const ALLOWED_HOSTS: string[]

/** The only lockfile format this gate reads: v3, the one npm 9+ writes. */
export declare const SUPPORTED_LOCKFILE_VERSION: number

export declare function checkLockfile(lock: unknown): LockfileReport

/** The lockfileVersion problem, or `null` when the file is the format this reads. */
export declare function versionProblem(lock: unknown): string | null

export declare function describeFinding(finding: LockfileFinding): string
