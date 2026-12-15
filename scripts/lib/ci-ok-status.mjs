// #1828: publish the required context's second channel.
//
// A `ci-ok` check run belongs to a check suite. On `#1818` `2a54a47e` the head
// carried a run reporting `completed/success` inside suite `131296016912`, whose
// own `updated_at=14:58:44Z` preceded that run's `started_at=15:22:04Z`, and
// merge evaluation answered `"ci-ok" is expected` for 46 minutes, four presses
// and an armed auto-merge — the context had reported and could not be made to
// report again without moving the head. A commit status is keyed by
// `(sha, context)` and read from the combined status, so it is the channel a
// suite that never advanced cannot shadow.
//
// Both producers of the context — the verdict publisher and the policy sweep —
// call this function and nothing writes a status by hand. One implementation is
// the point: a red that only one of them wrote would leave the other channel
// standing, and a standing green beside a red is the `green retires red` shape
// the gate has refused since #1273.
//
// The client is injected (`api(path, options)`), so this module holds no token,
// no repository name and no retry policy; a failed write is returned, never
// swallowed, and the caller decides how loud it is.

import { STATUS_CONTEXT, statusPayload, statusPlan } from './ci-ok-run.mjs'

/**
 * Read the head's standing status for the context, plan one write, and append
 * the verdict when the plan says a `(head, conclusion)` pair is not published.
 *
 * Returns `{ reason, payload, error }`:
 *  - `reason` is the plan's own word (`first-publication`, `conclusion-changed`,
 *    `conclusion-unchanged`, `existing-unreadable`, `dry-run`);
 *  - `payload` is the status body that was — or on a dry run would be — sent;
 *  - `error` is null, or the sentence naming a write that GitHub refused.
 *
 * A failed *read* is logged and then published anyway: skipping is the
 * `missing` this card refuses, and a status POST is append-only, so the worst
 * case is a second identical entry rather than a retraction.
 */
export async function publishStatus({
  api,
  repo,
  headSha,
  conclusion,
  title,
  runUrl,
  dryRun = false,
  warn = () => {},
}) {
  // Built before anything is read: an unrepresentable conclusion is a bug in
  // the caller, not a state to publish.
  const payload = statusPayload({ headSha, conclusion, title, runUrl })
  if (dryRun) return { reason: 'dry-run', payload, error: null }
  let existing
  try {
    const body = await api(`/repos/${repo}/commits/${headSha}/status`)
    if (!Array.isArray(body?.statuses)) throw new Error('the response carried no statuses array')
    existing = body.statuses.find((status) => status?.context === STATUS_CONTEXT)
  } catch (error) {
    warn(`could not read the ${STATUS_CONTEXT} status for ${headSha}: ${error instanceof Error ? error.message : String(error)}`)
    existing = null
  }
  const plan = statusPlan({ existing, conclusion })
  if (!plan.publish) return { reason: plan.reason, payload, error: null }
  try {
    await api(`/repos/${repo}/statuses/${headSha}`, { method: 'POST', body: JSON.stringify(payload) })
  } catch (error) {
    // The check run is published before this call, so the context does not go
    // missing; a refused append cannot have mutated a standing conclusion. What
    // must not happen is a silent half-published verdict.
    return {
      reason: plan.reason,
      payload,
      error: `the ${STATUS_CONTEXT} status for ${headSha} could not be published: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return { reason: plan.reason, payload, error: null }
}
