import type { Config } from '../config.js'
import { incCounter, observeHistogram } from '../lib/metrics.js'
import { endSpan, jobTraceId, parseTraceparent, startSpan, traceparentOf } from '../lib/otel.js'
import type { Runner, RunnerContext, RunnerHealth, RunnerResult } from './runner.js'

interface BridgePayload {
  jobId: string
  kind: 'iterate' | 'review' | 'plan' | 'scope' | 'verify' | 'discover' | 'triage'
  branch?: string
  prUrl?: string
  sessionId?: string
  dispatchRole?: 'chief' | 'lead' | 'reviewer' | 'product' | 'test'
  leadName?: string
  repo: { owner: string; name: string; defaultBranch: string }
  upstream: { owner: string; name: string; defaultBranch: string; htmlUrl: string }
  fork: { owner: string; name: string; defaultBranch: string; htmlUrl: string }
  isFork: boolean
  permission: string
  repoRole: 'maintainer' | 'developer' | null
  autoMerge: boolean
  canReview: boolean
  canCreateIssue: boolean
  goal: string
  callbackUrl: string
  callbackSecret: string
  credentialUrl: string
  credentialSecret: string
  platform: { baseUrl: string; model: string; token: string }
  timeoutMinutes: number
  instructions: string
  rulesText?: string
  contextUrl?: string
  skills?: Array<{ name: string; path: string; description: string; bytes: number; sha256: string }>
  // #380: only bundles the dispatch attested. The bridge prints the set hash and
  // one line per bundle instead of trusting the rules list on its own.
  skillBundleHash?: string
  skillBundles?: Array<{ name: string; source: string; version: number; contentHash: string; state: string }>
}

function iterateInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  const fork = context.fork
  const target = context.isFork
    ? `Push your branch to the fork ${fork.owner}/${fork.name} and open the pull request against ${upstream.owner}/${upstream.name} with base "${upstream.defaultBranch}" and head "${fork.owner}:<branch>".`
    : `This is the user's own repository. Push your branch to ${upstream.owner}/${upstream.name} and open the pull request with base "${upstream.defaultBranch}".`
  return [
    `Mode: iterate. Repository: ${upstream.owner}/${upstream.name} (base ${upstream.defaultBranch}).`,
    `Before doing any work, read the latest upstream branch ${upstream.defaultBranch} and the open issues/PRs. If the defect is already fixed or an open PR already covers it, do not duplicate it: report the existing link and finish successfully without creating a branch or PR.`,
    context.isFork ? `If the fork ${fork.owner}/${fork.name} is behind upstream, sync the fork target branch from upstream before creating the working branch. Never open a PR from a stale fork.` : 'Work from the latest upstream target branch; do not start from a stale local branch.',
    `Fork: ${fork.owner}/${fork.name}${context.isFork ? ' (Fledge will use this fork)' : ' (same as upstream)'}.`,
    target,
    context.canCreateIssue
      ? `Create one focused issue on the upstream repository ${upstream.owner}/${upstream.name} before opening the PR (or reuse an existing related issue). The PR body must reference it with "Fixes #<number>".`
      : `The token cannot create issues on the upstream repository; if an issue is required, report a clear error in the callback instead of inventing a PR.`,
    ...(context.job.pr_url === null || context.job.pr_url === ''
      ? ['Create exactly one branch and one focused pull request. Never push to the upstream base branch.']
      : [
          `This is a follow-up on the existing pull request ${context.job.pr_url} and branch ${context.job.branch ?? ''}.`,
          'Push to the same branch and update that PR. Do not open a second PR and do not create a new issue.',
        ]),
    'Team participation is mandatory: Product scopes the issue, Test writes/verifies the failing test, Dev-1 or Dev-2 implements, Security reviews material risk, and Reviewer reviews the PR. Do not let the Lead implement the whole change alone; if a role is unavailable, say so in the callback.',
    'Write a failing test first when a test is possible. Never force-push or change repository settings.',
    'Never merge. Fledge performs the maintainer-enabled auto-merge only after independently checking the PR checks and reviews.',
  ]
}

function discoverInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: discover. Repository: ${upstream.owner}/${upstream.name}. Do not write code, create a branch, push, open a PR or change settings.`,
    `Read the latest upstream branch ${upstream.defaultBranch}, open issues/PRs, README/docs, tests and recent CI. Look for one concrete, reproducible defect or high-value improvement that is not already covered.`,
    context.canCreateIssue
      ? `If you find one concrete issue, create exactly one focused issue on the upstream with evidence and a failing-test idea, and finish with status succeeded and issueUrl. If nothing concrete is found, finish succeeded with zero output and no issueUrl.`
      : `The token cannot create issues; if you find a concrete issue, report it in summary and finish succeeded with no issueUrl. Do not open a PR.`,
    'Never create an inventory, backlog, 盘点, 清账, reconcile or "audit the backlog" issue. Do not duplicate an open issue or PR.',
    'Finish with the callback; do not send branch or prUrl.',
  ]
}

// #390: triage reads and ranks; it is the one work type that must never leave a
// branch, a pull request or a merge behind. The board it returns is the whole
// output, so the callback carries it as data and the job page renders it.
function triageInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: triage. Repository: ${upstream.owner}/${upstream.name}. Do not write code, create a branch, push, open a pull request or merge; this work type may not touch the repository.`,
    `Read the open issues and pull requests of ${upstream.owner}/${upstream.name}, the priority labels and any obvious duplicate pairs.`,
    'Rank the open issues that are still worth doing, highest first. Priority labels map to 30 (high), 20 (medium), 10 (low), 0 (none). Link a duplicate with "duplicateOf": <the issue number that stays open>; never list the same issue twice.',
    'Choose the one item the next work session should start with as "next": it must be the first ranked row and must not itself be a duplicate. If the board is empty, return "items": [] and "next": null.',
    'Return the board only; do not create an issue, a comment, a branch or a pull request. Finish with the callback and include this exact object:',
    `{"status":"succeeded","triage":{"items":[{"issue":12,"url":"https://github.com/${upstream.owner}/${upstream.name}/issues/12","title":"short title","priority":30,"duplicateOf":null}],"next":{"issue":12,"url":"https://github.com/${upstream.owner}/${upstream.name}/issues/12","title":"short title"}},"summary":"<one line: how many open, how many duplicates, which item is next>","evidence":{"tests":"not run: triage is read-only","checks":"read-only"}}`,
    'A triage callback without a valid "triage" object is failed as TRIAGE_UNVERIFIED, so do not send a prose summary in its place.',
  ]
}

function planInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: plan. Repository: ${upstream.owner}/${upstream.name}. Do not write code, create a branch, push, open a PR/issue or change settings.`,
    'Inspect the repository, README, docs, existing issues/PRs and tests. Produce one concrete plan for the next change.',
    'The plan must include: problem/evidence, files to touch, ordered steps, tests to add/run, acceptance criteria, risks, rollback and expected size.',
    'Finish by POSTing the callback with status succeeded and the plan in summary; no branch, prUrl or issueUrl.',
  ]
}

function scopeInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: scope. You are the Product role for ${upstream.owner}/${upstream.name}. Do not write code, create a branch, push, open a PR/issue or change settings.`,
    'Read the issue, repository docs, open issues/PRs and tests. Produce a scope with non-goals, acceptance criteria and a test plan.',
    'Finish with status succeeded and evidence.scope, evidence.acceptance and evidence.testPlan in the callback; do not send branch, prUrl or issueUrl.',
  ]
}

function verifyInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: verify. You are the Test role for ${upstream.owner}/${upstream.name}. Do not write code, push, open a PR or merge.`,
    'Read the existing PR/branch and run the relevant tests. Report the failing test evidence and the passing evidence after the fix, plus CI/check status.',
    'Finish with status succeeded and evidence.testRed, evidence.testGreen, evidence.tests and evidence.checks in the callback; do not send branch, prUrl or issueUrl.',
  ]
}

function reviewInstructions(context: RunnerContext): string[] {
  const upstream = context.upstream
  return [
    `Mode: review. You are a dedicated reviewer for ${upstream.owner}/${upstream.name}. Do not modify code, push branches or open pull requests.`,
    `List all open pull requests on the upstream repository with GET /repos/${upstream.owner}/${upstream.name}/pulls?state=open&per_page=100.`,
    'For each PR, inspect the diff and tests, assess correctness, scope, test coverage, security and regressions, then give an integer score from 0 to 100 with a short rationale.',
    'Post a COMMENT review with concrete findings. For every Fledge pull request that needs changes, return a followUps entry with the PR URL, branch, head SHA and reason so Fledge can schedule a same-branch fix. Never REQUEST_CHANGES, APPROVE, merge or push.',
    'Review all open PRs, including PRs not created by Fledge.',
    'Finish by POSTing the callback with JSON {status, summary, reviewScore, error, followUps}; reviewScore is the average across reviewed PRs. For each Fledge PR that needs changes, include followUps: [{prUrl, branch, headSha, baseBranch, reason:"review requested changes"}] so Fledge queues a same-branch fix after this review. Do not send branch or prUrl for the review itself.',
  ]
}

// #163: when the dispatch itself fails, the bridge is the component that did not
// answer, and the classifier can only read the string stored on the job. Name
// the target here and keep the transport cause inside the message (#55: the
// original error is never hidden or rewritten). The path and the host are enough
// to identify the target: the bridge URL can carry a token in its query or its
// userinfo, and this message is stored on the job and rendered on the job page.
function bridgeEndpoint(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return 'the configured bridge'
  }
}

// A bridge failure body is JSON (`{error, detail}`) since #260 and was a plain
// string before. Both shapes have to reach `jobs.error` unchanged, because the
// classifier reads that text and the job page shows it.
function bridgeFailureText(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; detail?: unknown }
    const parts = [parsed.error, parsed.detail].filter((part): part is string => typeof part === 'string' && part !== '')
    if (parts.length > 0) return parts.join(': ')
  } catch {}
  return text
}

export class FlyBotRunner implements Runner {
  readonly name = 'flybot'
  // #1242: the jobs the service told this runtime to abandon. The bridge exposes
  // no cancel call, so the honest half of `stop()` is "do not hand it over": an
  // id in this set is refused before the dispatch request is made, and a job the
  // bridge already accepted is left to the service's deadline. The set only
  // grows with stops, which the service issues one job at a time.
  private readonly stopped = new Set<string>()

  constructor(private readonly config: Config) {}

  async stop(jobId: string): Promise<void> {
    this.stopped.add(jobId)
  }

  async health(): Promise<RunnerHealth> {
    // A configuration read: no request reaches the bridge, so a status page
    // cannot be held open by a bridge that does not answer.
    if (this.config.runner.bridgeUrl === '' || this.config.runner.bridgeToken === '') {
      return { ok: false, live: true, detail: 'the FlyBot bridge is not configured' }
    }
    return { ok: true, live: true, detail: 'the FlyBot bridge is configured' }
  }

  async run(context: RunnerContext): Promise<RunnerResult> {
    if (this.stopped.has(context.job.id)) {
      // The service owns the transition; this is the runtime reporting that it
      // did nothing, not a status write.
      return { status: 'failed', error: 'the job was stopped before dispatch' }
    }
    // #1441: the dispatch uses the id the service recorded on the row, so the
    // link on the job page and the span it points at are the same value.
    const span = startSpan('bridge.dispatch', { kind: context.kind, job: context.job.id }, { kind: 3, traceId: context.traceId ?? jobTraceId(context.job.id) })
    const startedAt = Date.now()
    const bridgeUrl = context.flybot?.url ?? this.config.runner.bridgeUrl
    const bridgeToken = context.flybot?.token ?? this.config.runner.bridgeToken
    if (bridgeUrl === '' || bridgeToken === '') {
      throw new Error('FlyBot bridge is not configured for this repository')
    }
    const payload: BridgePayload = {
      jobId: context.job.id,
      kind: context.kind,
      branch: context.job.branch ?? undefined,
      prUrl: context.job.pr_url ?? undefined,
      sessionId: context.flybot?.sessionId,
      dispatchRole: context.flybot?.role,
      leadName: context.flybot?.leadName,
      repo: { owner: context.upstream.owner, name: context.upstream.name, defaultBranch: context.upstream.defaultBranch },
      upstream: context.upstream,
      fork: context.fork,
      isFork: context.isFork,
      permission: context.permission,
      repoRole: context.repoRole,
      autoMerge: context.autoMerge,
      canReview: context.canReview,
      canCreateIssue: context.canCreateIssue,
      goal: context.goal,
      callbackUrl: context.callback.url,
      callbackSecret: context.callback.secret,
      credentialUrl: context.credential.url,
      credentialSecret: context.credential.secret,
      platform: context.platform,
      timeoutMinutes: context.timeoutMinutes,
      ...(context.rules === undefined ? {} : {
        // `loadRepoRules` already refused a set over MAX_RULES_PROMPT_BYTES, so
        // the whole text fits and nothing is dropped here.
        rulesText: context.rules.effective,
        contextUrl: context.credential.url.replace(/\/credential$/, '/context'),
        skills: context.rules.skills.map((skill) => ({
          name: skill.name,
          path: skill.path,
          description: skill.description,
          bytes: skill.bytes,
          sha256: skill.sha256,
        })),
      }),
      ...(context.skillBundles === undefined ? {} : {
        skillBundleHash: context.skillBundles.hash,
        skillBundles: context.skillBundles.bundles.map((bundle) => ({
          name: bundle.name,
          source: bundle.source,
          version: bundle.version,
          contentHash: bundle.contentHash,
          state: bundle.state,
        })),
      }),
      instructions: [
        'You are the Fledge repository worker.',
        `Get the GitHub token with GET ${context.credential.url} and header "Authorization: Bearer ${context.credential.secret}".`,
        `Use the platform model at ${context.platform.baseUrl} with the job token as the API key; the model is ${context.platform.model}.`,
        ...(context.kind === 'review' ? reviewInstructions(context) : context.kind === 'discover' ? discoverInstructions(context) : context.kind === 'triage' ? triageInstructions(context) : context.kind === 'plan' ? planInstructions(context) : context.kind === 'scope' ? scopeInstructions(context) : context.kind === 'verify' ? verifyInstructions(context) : iterateInstructions(context)),
        ...(context.rules === undefined ? [] : [
          `Repository rules from ${context.rules.owner}/${context.rules.name} at ${context.rules.commit} are in the Rules section.`,
          `A skill's full text is readable at GET ${context.credential.url.replace(/\/credential$/, '/context')}?path=<skill path> with "Authorization: Bearer ${context.callback.secret}".`,
        ]),
        `Send a progress heartbeat after each major step and at least every 10 minutes: POST ${context.callback.url} with JSON {"status":"running","summary":"<one line progress>","checkpoint":"<done + next>"} and "Authorization: Bearer ${context.callback.secret}".`,
        'GitHub attribution: end every issue, PR and comment you create with one small line: "<sub>Fledge · <team> · <role> · <step></sub>" where step is claimed, implemented, tested or reviewed. Never claim a role that did not do the work.',
        'Final callback: include "attribution": {"writtenBy":"...","claimedBy":"...","implementedBy":"...","testedBy":"...","reviewedBy":"..."} with role names only (Lead, Product, Test, Security, Reviewer, Dev-1, Dev-2). Omit a key for a step that did not happen; never write "not run", "pending" or "(Team)".',
        'Also include "evidence": {"scope":"<scope>","acceptance":"<acceptance>","testPlan":"<test plan>","testRed":"<failing test>","testGreen":"<passing test>","tests":"<command and pass/fail>","checks":"<CI/check status>","files":<changed files>,"risk":"low|medium|high","rollback":"<one line>"}; use only what you actually ran.',
        'If you ran the failing test at the base commit, also send "baseRun": {"command":"<command>","baseSha":"<the base sha you ran it on>","exitCode":<exit code>,"output":"<output, at most 20 KB>"} inside "evidence", plus "repeat" with the same shape only if you ran that command twice. Fledge classifies it: a compile or environment failure is not the intended red.',
        `The job is failed after ${context.timeoutMinutes} minutes without a final callback; finish one focused change before then or report the concrete blocker.`,
        `When done, POST ${context.callback.url} with JSON {status, branch, prUrl, issueUrl, reviewScore, summary, error} and "Authorization: Bearer ${context.callback.secret}".`,
        ...(context.contextBundleHash === undefined ? [] : [
          `This job was dispatched under the sealed context bundle ${context.contextBundleHash}. Echo that value back unchanged as "contextBundleHash" in your final callback: it is how Fledge can tell that the policy the row recorded is the policy you were given.`,
        ]),
        'Do not print the GitHub token or the job token. Do not force-push. Do not merge; Fledge handles maintainer-enabled auto-merge.',
      ].join('\n'),
    }
    let response: Response
    try {
      response = await fetch(bridgeUrl, {
        method: 'POST',
        // #1408: the bridge runs on another host, so the trace context travels as
        // the W3C header. A bridge that ignores it is still a working bridge.
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridgeToken}`, traceparent: traceparentOf(span) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      incCounter('fledge_bridge_requests_total', { status: 0 }, 1, 'FlyBot bridge requests')
      const cause = error instanceof Error ? error.message : String(error)
      endSpan(span, 'ERROR', cause, { status: 0 })
      // #163: a bridge that is down (reboot, container restart, wrong port or
      // host) used to reach the job as a bare transport error, so the page said
      // "unknown — retry once" and the metrics counted an outage as a defect.
      const endpoint = bridgeEndpoint(bridgeUrl)
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new Error(`FlyBot bridge timed out after 20s: ${cause}`)
      }
      throw new Error(`FlyBot bridge unreachable (${endpoint}): ${cause}`)
    }
    const text = await response.text()
    // #1408: the bridge may answer with its own context. It joins this trace only
    // when the trace id matches; anything else, including a header that does not
    // parse, is dropped and the dispatch stays a success.
    const returned = parseTraceparent(response.headers.get('traceparent'))
    const bridgeSpan = returned !== null && returned.traceId === span.traceId ? returned : null
    incCounter('fledge_bridge_requests_total', { status: response.status }, 1, 'FlyBot bridge requests')
    observeHistogram('fledge_bridge_request_seconds', (Date.now() - startedAt) / 1000, { kind: context.kind }, 'Bridge request duration')
    if (!response.ok) {
      endSpan(span, 'ERROR', `bridge ${response.status}`, { status: response.status })
      // #260: the bridge now answers a refused send with `{error, detail}` where
      // `detail` is the DSH refusal (a provider budget or rate-limit answer).
      // Keep that text: it is the only provider signal Fledge ever receives.
      throw new Error(`FlyBot bridge ${response.status}: ${bridgeFailureText(text).slice(0, 400)}`)
    }
    // A 2xx only means a proxy or the bridge answered. The bridge contract
    // records a handoff as a JSON object carrying `accepted: true`; an HTML
    // login page, an empty or truncated body, or the bridge's explicit
    // `ignored` refusal must not mark the job running.
    let accepted: unknown
    try {
      accepted = JSON.parse(text)
    } catch {
      endSpan(span, 'ERROR', `bridge ${response.status} did not accept`, { status: response.status })
      throw new Error(`FlyBot bridge ${response.status} did not accept the job: the response body was not JSON`)
    }
    const acceptedObject = typeof accepted === 'object' && accepted !== null && !Array.isArray(accepted)
      ? accepted as Record<string, unknown>
      : null
    if (acceptedObject === null) {
      endSpan(span, 'ERROR', `bridge ${response.status} did not accept`, { status: response.status })
      throw new Error(`FlyBot bridge ${response.status} did not accept the job: the response was not a JSON object`)
    }
    if (acceptedObject.ignored === true) {
      endSpan(span, 'ERROR', `bridge ${response.status} ignored the job`, { status: response.status })
      throw new Error(`FlyBot bridge ${response.status} did not accept the job: the bridge marked it ignored`)
    }
    if (acceptedObject.accepted !== true) {
      endSpan(span, 'ERROR', `bridge ${response.status} did not accept`, { status: response.status })
      throw new Error(`FlyBot bridge ${response.status} did not accept the job: the response has no accepted: true`)
    }
    endSpan(span, 'OK', undefined, { status: response.status, ...(bridgeSpan === null ? {} : { 'fledge.bridge.span_id': bridgeSpan.spanId }) })
    context.log.info('job handed to FlyBot bridge', { kind: context.kind, status: response.status, ...(bridgeSpan === null ? {} : { trace: bridgeSpan.traceId }) })
    return { status: 'running' }
  }
}
