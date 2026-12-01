import { Pool } from 'pg'

import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { log } from './lib/log.js'
import { guardPostgresStartup } from './lib/pgGuard.js'

const config = loadConfig()

// #1388 b1: a process pointed at PostgreSQL checks the schema and refuses while
// the migration it needs is pending, or because this build has no adapter yet.
// Either refusal is a sentence with the fix in it, and neither touches the
// schema: only `npm run db:migrate -- --apply` moves it.
if (config.databaseUrl !== null) {
  // #1421 review: a dead host must exit 1 with a sentence instead of hanging
  // boot for as long as the TCP stack allows.
  const pool = new Pool({ connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 })
  try {
    await guardPostgresStartup(pool)
  } catch (error) {
    log.error('fledge cannot start against this database', { error: String(error) })
    await pool.end()
    process.exit(1)
  }
  await pool.end()
}

const built = await buildApp({ config })

try {
  await built.app.listen({ port: config.port, host: config.host })
  log.info('fledge ready', {
    baseUrl: config.baseUrl,
    host: config.host,
    port: config.port,
    runner: config.runner.mode,
    queueDispatch: config.runner.queueDispatch,
    mail: config.mail.transport,
  })
} catch (error) {
  log.error('fledge failed to listen', { error: String(error) })
  await built.close()
  process.exit(1)
}

let closing = false
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return
  closing = true
  log.info('fledge stopping', { signal })
  await built.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
