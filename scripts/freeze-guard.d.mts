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

export interface TickOptions {
  scopePath: string
  listIssues: () => Promise<TickIssue[]>
  closeIssue: (number: number, comment: string) => Promise<void> | void
  log?: (line: string) => void
  now?: () => Date
}

export interface TickResult {
  scope: FreezeScope | null
  closed: number[]
  error: string | null
}

export function scopeLine(scope: FreezeScope): string
export function tick(options: TickOptions): Promise<TickResult>
