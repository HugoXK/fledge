import type { Config } from '../config.js'
import type { JobRow, RepoRow, UserRow } from '../db.js'
import type { Logger } from '../lib/log.js'
import type { RepoRole } from '../lib/repoRole.js'
import type { RepoRules } from '../rules.js'
import type { SkillBundleRecord } from '../lib/skillBundle.js'
import { FlyBotRunner } from './flybot.js'
import { MockRunner } from './mock.js'

export type JobKind = 'iterate' | 'review' | 'plan' | 'scope' | 'verify' | 'discover' | 'triage'
// #540: the same closed set at runtime. A create command validates the kind it
// was handed against this one list, so a new kind cannot be added to the type and
// silently accepted (or refused) by the console.
export const JOB_KINDS: readonly JobKind[] = ['iterate', 'review', 'plan', 'scope', 'verify', 'discover', 'triage']

export interface JobCredential {
  url: string
  secret: string
}

export interface PlatformModel {
  baseUrl: string
  model: string
  token: string
}

export interface RepoRef {
  owner: string
  name: string
  defaultBranch: string
  htmlUrl: string
}

export interface RunnerContext {
  job: JobRow
  /**
   * #1441: the trace id the dispatch span must carry, already derived from the
   * job id and recorded on the row. Absent means the caller does not know it
   * (tracing is off, or a test built a context by hand) and the runner derives
   * its own, which is the value every other span of the job uses.
   */
  traceId?: string | null
  // #100: the job's own logger, already bound to `trace`. A runner writes its
  // lines through this one instead of the module logger, so the job id is on
  // every line of the handoff without each call site naming it.
  log: Logger
  repo: RepoRow
  user: UserRow
  kind: JobKind
  goal: string
  upstream: RepoRef
  fork: RepoRef
  isFork: boolean
  permission: string
  repoRole: RepoRole | null
  autoMerge: boolean
  canReview: boolean
  canCreateIssue: boolean
  callback: JobCredential
  credential: JobCredential
  platform: PlatformModel
  flybot?: { url: string; token: string; sessionId: string; role: 'chief' | 'lead' | 'reviewer' | 'product' | 'test'; leadName: string }
  rules?: RepoRules
  // #380: the bundles the dispatch attested. The bridge prompt names this set,
  // so the agent reads only skills the instance signed and the allowlist allowed.
  skillBundles?: SkillBundleRecord
  // #369: the sealed policy hash this dispatch carries. The prompt asks the
  // runner to echo it, and the callback compares the echo with the bytes the row
  // stored rather than with the hash the row reports.
  contextBundleHash?: string
  timeoutMinutes: number
}

export interface RunnerResult {
  status: 'running' | 'succeeded' | 'failed'
  branch?: string
  prUrl?: string
  issueUrl?: string
  reviewScore?: number
  summary?: string
  error?: string
}

/**
 * #1242: what a runtime reports about itself. It is an answer, not a probe: the
 * service reads it without a network write, so an enqueue cannot hang on a
 * bridge that is down.
 */
export interface RunnerHealth {
  /** True while this runtime can accept a new dispatch. */
  ok: boolean
  /**
   * True for a runtime that acts on a repository. The mock is a test double, so
   * the live base preflight is skipped for it.
   */
  live: boolean
  /** One short line for logs and the job page; never a token or an address. */
  detail: string
}

export interface Runner {
  readonly name: string
  run(context: RunnerContext): Promise<RunnerResult>
  /**
   * #1242: the runtime must not start this job, or abandon it once it has. It is
   * idempotent — a second call is a no-op — and it writes no status: the service
   * is the single writer of job rows.
   *
   * Optional only for a test double that dispatches nowhere; `LiveRunner` below
   * is the type a production adapter is built and injected as, and the factory
   * returns one, so a real adapter that forgets a lifecycle call does not
   * compile.
   */
  stop?(jobId: string): Promise<void>
  /** #1242: a cheap liveness answer, with no network write. See `runnerHealth`. */
  health?(): Promise<RunnerHealth>
}

/** #1242: the port a production runtime must satisfy. `Jobs` and `AppOptions`
 *  still take `Runner`, so every existing test double stays valid; only the
 *  factory and the adapters are held to the full lifecycle. */
export type LiveRunner = Runner & Required<Pick<Runner, 'stop' | 'health'>>

/**
 * #1242: the one reader of the port's liveness answer. A runner that cannot say
 * it is live is not treated as one, so an adapter that forgot the lifecycle
 * never receives the live base preflight by accident.
 */
export async function runnerHealth(runner: Runner): Promise<RunnerHealth> {
  if (runner.health === undefined) {
    return { ok: true, live: false, detail: 'the runtime reports no lifecycle, so it is treated as a test double' }
  }
  return runner.health()
}

export function createRunner(config: Config): LiveRunner {
  return config.runner.mode === 'flybot' || config.flybot.instanceImage !== '' ? new FlyBotRunner(config) : new MockRunner()
}
