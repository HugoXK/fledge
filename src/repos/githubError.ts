export class GithubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: 'http' | 'network' | 'unmappable' = 'http',
  ) {
    super(message)
    this.name = 'GithubError'
  }
}
