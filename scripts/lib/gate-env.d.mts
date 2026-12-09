// Types for the shared gate wiring. Only the members a TypeScript suite reads are
// declared: the CLIs import the rest of this module and are exercised as commands
// (`test/gateRepairSummary.test.ts`), so a declaration here would be a second,
// unchecked copy of their shapes.
export declare function readEvent(eventPath: string): Record<string, unknown>

export declare function arg(argv: string[], name: string, fallback: string | undefined): string | undefined

// The payload fields `pullRequestNumber` reads. `issue.pull_request` is the marker
// GitHub puts on an `issue_comment` payload when the issue is a pull request; its
// value is an object and is never read (#1760).
export interface GateEvent {
  pull_request?: { number?: number }
  issue?: { number?: number; pull_request?: unknown }
  merge_group?: { head_ref?: string }
  // Carried by an `issue_comment` payload and never read: the comment body is
  // judged by the matcher, not by the resolver.
  comment?: { body?: string }
}

export declare function pullRequestNumber(ev: GateEvent, override: string | undefined): number
