export interface FreezeScope {
  start: string
  end: string | null
  repos: string[]
}

export interface TickIssue {
  number: number
  repository?: { name?: string }
  created_at?: string
}

// A close names its repository: issue numbers are per repository, so a bare
// number (`#42` in `alpha` and in `beta`) is not an identity.
export interface CloseRequest {
  repo: string
  number: number
  comment: string
}

export interface TickOptions {
  scopePath: string
  listIssues: (scope: FreezeScope) => Promise<TickIssue[]>
  closeIssue: (request: CloseRequest) => Promise<void> | void
  writer: string
  log?: (line: string) => void
  now?: () => Date
}

export interface TickResult {
  scope: FreezeScope | null
  // `repo#number` for each closed card, because the number alone is ambiguous.
  closed: string[]
  error: string | null
}

export interface HttpAnswer {
  ok: boolean
  status: number
  json?: () => Promise<unknown>
}

export interface HttpCall {
  (method: string, path: string, body?: unknown): Promise<HttpAnswer>
}

export const FREEZE_LABEL: string

export function scopeLine(scope: FreezeScope): string
export function tick(options: TickOptions): Promise<TickResult>
export function closeFrozenIssue(options: {
  call: HttpCall
  owner: string
  repo: string
  number: number
  comment: string
  label?: string
}): Promise<void>
export function listScopedIssues(options: {
  call: HttpCall
  owner: string
  scope: FreezeScope
  pageSize?: number
  maxPages?: number
}): Promise<TickIssue[]>
