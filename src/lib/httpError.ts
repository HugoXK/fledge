// A request failure the error handler reads: `statusCode` decides the response
// and `code` is the stable machine token (`REPO_NOT_FOUND`, `JOB_NOT_FINISHED`).
// It lives here because `src/app.ts` is at its recorded line entry, and a helper
// with no app state does not need to sit in the app.
export function httpError(statusCode: number, message: string, code = 'REQUEST_FAILED'): Error {
  return Object.assign(new Error(message), { statusCode, code })
}
