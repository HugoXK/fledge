// Classify a pull request's changed paths so a gate that cannot learn anything
// from the diff is skipped before a runner starts.
//
// Safety rule: every "not applicable" answer is an allowlist. A path this module
// does not recognise is treated as code and as a Docker input, so an unknown new
// top-level directory runs the full gate instead of silently skipping it. An
// empty path list also runs everything: an unreadable diff must not shrink the
// gate.

const DOC_PATHS = [
  /^docs\//,
  /^README(?:\.zh)?\.md$/,
  /^CHANGELOG\.md$/,
  /^changelog\.d\//,
  /^CONTRIBUTING\.md$/,
  /^CODE_OF_CONDUCT\.md$/,
  /^SECURITY\.md$/,
  /^LICENSE$/,
  /^AGENTS\.md$/,
  /^LESSONS\.md$/,
  /^\.github\/ISSUE_TEMPLATE\//,
  /^\.github\/PULL_REQUEST_TEMPLATE\.md$/,
]

const SOURCE_PATHS = [
  /^src\//,
  /^bridge\//,
  /^scripts\//,
  /^test\//,
  /^mock\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig(?:\.[a-z]+)?\.json$/,
]

const FRONTEND_PATHS = [
  /^public\//,
  /^src\/views\//,
  /^src\/email\//,
  /^src\/app\.ts$/,
]

// #1103: a gate must run on a diff that changes its own rules. The matrix lives
// in `src/lib/visualMatrix.ts`, is driven by `scripts/visual-matrix.ts` and is
// pinned by `test/visualMatrix.test.ts`; none of those is a page, so the
// `frontend` flag never saw them and `#1095` widened the touch tolerance to
// 0.35 with the `visual` leg absent. The set is `FRONTEND_PATHS` plus the matrix
// code, so no page loses the gate and the only new runs are diffs that change
// what the gate measures.
const VISUAL_PATHS = [
  ...FRONTEND_PATHS,
  /^src\/lib\/visualMatrix[^/]*\.ts$/,
  /^test\/visualMatrix[^/]*\.test\.ts$/,
  /^scripts\/visual-matrix\.ts$/,
]

const DEPENDENCY_PATHS = [/^package\.json$/, /^package-lock\.json$/]

const DB_PATHS = [
  /^src\/db\.ts$/,
  /^scripts\/backup\.mjs$/,
  /^scripts\/restore-drill(?:-ci)?\.mjs$/,
  /^scripts\/lib\/backup[^/]*\.mjs$/,
]

// #1388: `db/postgres/` is a second schema, and neither existing database job
// can read it. `restore-drill` inspects the SQLite file; the SQLite suite never
// opens a server, so a statement Postgres rejects, or a migration the loader
// refuses, would first surface on an operator's `db:migrate` against a real
// database. The flag is deliberately narrower than `db`: a backup-script change
// needs no server, and a schema change needs no restore drill.
//
// The set is what the migration contract actually reads — the SQL directory, the
// loader that plans and applies it, the CLI an operator runs, and the store seam
// the adapter will implement — plus the suites that drive them. `src/db.ts` is
// here because the Postgres DDL mirrors the SQLite columns of `jobs` and
// `events`, so a column added on one side and not the other is the drift this
// gate exists to catch.
const POSTGRES_PATHS = [
  /^db\/postgres\//,
  /^src\/db\.ts$/,
  /^src\/store\.ts$/,
  /^src\/store\//,
  /^src\/lib\/pg[A-Za-z]*\.ts$/,
  /^scripts\/db-migrate\.ts$/,
  /^test\/postgres[^/]*\.test\.ts$/,
  /^test\/dbContract[^/]*\.test\.ts$/,
]

// The Docker build copies these trees and files. A test-only change does not
// affect the image, and a documentation-only change is excluded separately.
const DOCKER_PATHS = [
  /^Dockerfile$/,
  /^src\//,
  /^bridge\//,
  /^public\//,
  /^scripts\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig(?:\.[a-z]+)?\.json$/,
  /^CHANGELOG\.md$/,
  /^changelog\.d\//,
]

// The workflow checks (action pinning and shell-injection linting) read the
// workflow tree and this small set of scripts; nothing else can change their
// answer.
const WORKFLOW_PATHS = [
  /^\.github\//,
  /^scripts\/action-pins\.mjs$/,
  /^scripts\/lib\/action-pins[^/]*\.mjs$/,
  /^scripts\/workflow-injection\.mjs$/,
  /^scripts\/lib\/workflow-injection[^/]*\.mjs$/,
]

// Paths that are not code and have no gate of their own. Keeping them out of
// the "unknown" fallback lets a deploy-doc-only change skip the code gates.
const NON_CODE_PATHS = [/^deploy\//, /^CODEOWNERS$/]

// `deploy/` is not code, but it ships executable and syntax-sensitive files
// (the Cloudflare worker, the Prometheus rules, nginx and systemd samples), so a
// deploy-only diff is not gate-free: `deploy-check` reads these paths. The flag
// is separate from `source`, and both are computed from the list independently,
// so a diff that mixes `deploy/` with `src/` sets both and still runs the code
// gates — a deploy file can never buy a source skip.
//
// #1123: the contract `deploy-check` runs is the entry point plus everything it
// delegates to, and three of those four files live under `scripts/`. A diff that
// edits one of them was judged by `deploy/` alone, so the job skipped on exactly
// the change that can break it. Name the delegated files, not `scripts/`: a
// script the contract never calls must not start the job.
const DEPLOY_PATHS = [
  /^deploy\//,
  /^scripts\/check-deploy-samples\.sh$/,
  /^scripts\/check-nginx-config\.sh$/,
  /^scripts\/check-systemd-unit\.mjs$/,
  /^scripts\/lib\/systemdUnit\.mjs$/,
]

function matches(patterns, path) {
  return patterns.some((pattern) => pattern.test(path))
}

function normalize(path) {
  return String(path ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
}

export function isDocPath(path) {
  return matches(DOC_PATHS, normalize(path))
}

export function isSourcePath(path) {
  return matches(SOURCE_PATHS, normalize(path))
}

export function isFrontendPath(path) {
  return matches(FRONTEND_PATHS, normalize(path))
}

export function isVisualPath(path) {
  return matches(VISUAL_PATHS, normalize(path))
}

export function isDependencyPath(path) {
  return matches(DEPENDENCY_PATHS, normalize(path))
}

export function isDbPath(path) {
  return matches(DB_PATHS, normalize(path))
}

export function isPostgresPath(path) {
  return matches(POSTGRES_PATHS, normalize(path))
}

export function isWorkflowPath(path) {
  return matches(WORKFLOW_PATHS, normalize(path))
}

export function isDeployPath(path) {
  return matches(DEPLOY_PATHS, normalize(path))
}

export function isDockerInputPath(path) {
  return matches(DOCKER_PATHS, normalize(path))
}

function isKnownNonCode(path) {
  return isDocPath(path) || isWorkflowPath(path) || matches(NON_CODE_PATHS, path)
}

export function allGateChanges() {
  return {
    docsOnly: false,
    source: true,
    frontend: true,
    visual: true,
    deps: true,
    db: true,
    postgres: true,
    docker: true,
    workflows: true,
    codeql: true,
    deploy: true,
  }
}

export function classifyChanges(paths) {
  const list = (Array.isArray(paths) ? paths : []).map(normalize).filter((path) => path !== '')
  if (list.length === 0) return allGateChanges()

  const docsOnly = list.every(isDocPath)
  // A new top-level directory is code until a rule says otherwise. This is the
  // one direction that must be conservative: a wrong skip hides a defect, a
  // wrong run only costs a runner.
  const unknown = list.some((path) => !isKnownNonCode(path) && !isSourcePath(path) && !isDockerInputPath(path))
  const source = unknown || list.some(isSourcePath)
  const frontend = list.some(isFrontendPath)
  const visual = list.some(isVisualPath)
  const deps = list.some(isDependencyPath)
  const db = list.some(isDbPath)
  const postgres = list.some(isPostgresPath)
  const workflows = list.some(isWorkflowPath)
  const deploy = list.some(isDeployPath)
  const docker = !docsOnly && (unknown || list.some(isDockerInputPath))
  // CodeQL analyses JavaScript/TypeScript. A documentation-only, deploy-only or
  // Dockerfile-only diff cannot add a source result. A workflow diff still runs
  // it: the CodeQL workflow and its baseline are policy files, and a PR that
  // edits them must not also remove the analysis that judges it.
  const codeql = source || frontend || workflows

  return { docsOnly, source, frontend, visual, deps, db, postgres, docker, workflows, codeql, deploy }
}

// #752: the changed paths of a pull request whose base commit is not in the
// checkout. `git diff base...head` needs both commits; when the base is missing
// the classify step used to fall straight through to `--all`, so every gate ran
// — including a `codeql-required` job that then waited out its ten-minute bound
// for an analysis CodeQL never starts for a path it ignores.
//
// The fetch is tried by sha first (one round trip for a reachable commit) and
// then by the base branch ref, and `null` — the caller's "run every gate" answer
// — comes back only after both attempts failed. A base that is present and
// still cannot be diffed is deepened instead: a depth-limited fetch grafts the
// commit as a shallow root, so every object is there and the merge base is not.
// `git` is injected so the suite drives the missing-base case without a
// repository.
export function changedPathsForPullRequest({ base, head, baseRef = '', git }) {
  if (base === '' || head === '') return null
  const first = git.diff(base, head)
  if (first !== null) return first
  if (!git.hasCommit(base) && git.fetchSha(base)) {
    const fetched = git.diff(base, head)
    if (fetched !== null) return fetched
  }
  // Present and still undiffable is the grafted shape: a depth-limited fetch put
  // the commit there and left no history under it. Only deepening can supply
  // the merge base the three-dot diff needs, so it runs before the every-gate
  // answer — and before the branch fallback, which would fetch the same graft.
  if (git.deepen()) {
    const deepened = git.diff(base, head)
    if (deepened !== null) return deepened
  }
  if (baseRef !== '' && git.fetchRef(baseRef)) return git.diff(base, head)
  return null
}
