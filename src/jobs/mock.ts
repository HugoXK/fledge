import type { Runner, RunnerContext, RunnerHealth, RunnerResult } from './runner.js'

export class MockRunner implements Runner {
  readonly name = 'mock'
  // #1242: the double answers the same lifecycle contract as the live adapter,
  // so the conformance suite can run both through one set of cases.
  private readonly stopped = new Set<string>()

  async stop(jobId: string): Promise<void> {
    this.stopped.add(jobId)
  }

  async health(): Promise<RunnerHealth> {
    // A test double is healthy by definition and never touches a repository, so
    // the service does not run a live base preflight for it.
    return { ok: true, live: false, detail: 'mock runner: a test double that dispatches nothing' }
  }

  async run(context: RunnerContext): Promise<RunnerResult> {
    if (this.stopped.has(context.job.id)) {
      return { status: 'failed', error: 'the job was stopped before dispatch' }
    }
    context.log.info('mock runner started', { repo: `${context.repo.owner}/${context.repo.name}`, kind: context.kind })
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (context.kind === 'review') {
      return {
        status: 'succeeded',
        summary: 'Mock review: no pull requests were reviewed. Set RUNNER_MODE=flybot to use the real FlyBot reviewer.',
        reviewScore: 0,
      }
    }
    return {
      status: 'succeeded',
      branch: `fledge/mock-${context.job.id.slice(-6)}`,
      prUrl: `https://github.com/${context.upstream.owner}/${context.upstream.name}/pull/0`,
      issueUrl: `https://github.com/${context.upstream.owner}/${context.upstream.name}/issues/0`,
      summary: 'Mock run: no code was changed. Set RUNNER_MODE=flybot to use the real FlyBot bridge.',
    }
  }
}
