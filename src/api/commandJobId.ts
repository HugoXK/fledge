import type { CommandOutcome } from '../management/service.js'

// A succeeded command names what it wrote. A create says `jobId`; a resume or a
// retry says the job it queued. Anything else is a contract bug, so the caller
// falls back to the page it came from rather than inventing a link.
export function commandJobId(outcome: CommandOutcome): string | null {
  if (!outcome.ok) return null
  const jobId = outcome.result.jobId
  return typeof jobId === 'string' && jobId !== '' ? jobId : null
}
