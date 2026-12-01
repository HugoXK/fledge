import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// #1388: the PostgreSQL service is verification-only and sits behind a compose
// profile, so `docker compose up` on a host that has never heard of Postgres
// keeps starting the one container it always started. Compose interpolates every
// service in the file before it applies profiles, so a required variable in the
// gated service breaks the default invocation too — measured on this file:
//
//   $ docker compose config -q
//   error while interpolating services.postgres.environment.POSTGRES_PASSWORD:
//   required variable POSTGRES_MIGRATION_PASSWORD is missing a value
//
// Without `POSTGRES_PASSWORD` the postgres image refuses to initialize a fresh
// volume anyway, so the profile is still a deliberate act; the difference is
// that the refusal lands on the operator who asked for the profile instead of on
// every `docker compose up`.
const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8')

function serviceBlock(name: string): string {
  const lines = compose.split('\n')
  const start = lines.findIndex((line) => line === `  ${name}:`)
  assert.ok(start !== -1, `docker-compose.yml declares the ${name} service`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/.test(line))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

test('the postgres service cannot start on the default `docker compose up`', () => {
  const block = serviceBlock('postgres')
  assert.match(block, /^ {4}profiles: \["postgres"\]$/m, 'the profile is what keeps it out of the default up')
  assert.match(block, /image: postgres:16\b/, 'the version the schema is written for')
  // Loopback only: a migration port on a public interface is a database on the
  // internet, and the password in it is a throwaway.
  assert.match(block, /^ {6}- "127\.0\.0\.1:5432:5432"$/m, 'the port binds loopback, never 0.0.0.0')
})

test('no service makes a variable required, because compose interpolates before profiles', () => {
  // `:?` is compose's "fail the whole file"; `:-` supplies a default and leaves
  // the refusal to whatever actually needs the value.
  const required = compose
    .split('\n')
    .map((line, index) => ({ line: index + 1, text: line }))
    .filter((entry) => /\$\{[A-Za-z0-9_]+:\?/.test(entry.text))
  assert.deepEqual(
    required.map((entry) => `docker-compose.yml:${String(entry.line)} ${entry.text.trim()}`),
    [],
    'a required variable in a profiled service breaks `docker compose up` for the default profile',
  )
})

test('an unset migration password leaves the postgres container refusing to initialize', () => {
  const block = serviceBlock('postgres')
  const password = /POSTGRES_PASSWORD: (.+)$/m.exec(block)?.[1]
  assert.ok(password !== undefined, 'the service sets POSTGRES_PASSWORD')
  // No default credential: a literal here would be a password nobody rotated.
  // An empty value makes the image exit with "Database is uninitialized and
  // superuser password is not specified", which is the refusal we want.
  assert.equal(password.trim(), '${POSTGRES_MIGRATION_PASSWORD:-}', 'the default is empty, never a usable password')
  assert.match(block, /pg_isready/, 'a healthcheck keeps the first statement from racing initdb')
})
