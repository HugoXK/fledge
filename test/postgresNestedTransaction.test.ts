import test from 'node:test'
import assert from 'node:assert/strict'

import { PostgresDialect } from '../src/db/postgres.js'

// #1789: the connection a transaction opens is the whole transaction. A nested
// call must ride it instead of taking a second one from the pool, because a
// second connection's inner COMMIT survives the outer ROLLBACK. These cases
// need no server: the pool is a recorder, so the invariant is asserted on the
// calls the adapter makes. The end-to-end shape (real rollback) stays in
// `dbContract.test.ts` under the `FLEDGE_TEST_PG_URL` gate.

interface RecordedCall {
  sql: string
  params: unknown[]
}

class RecordingClient {
  readonly calls: RecordedCall[] = []
  released = 0

  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    this.calls.push({ sql, params })
    return { rows: [], rowCount: 0 }
  }

  release(): void {
    this.released += 1
  }
}

interface Recorder {
  client: RecordingClient
  connects: number
}

function dialectWithRecorder(): { dialect: PostgresDialect; recorder: Recorder } {
  const dialect = new PostgresDialect('postgres://unused')
  const recorder: Recorder = { client: new RecordingClient(), connects: 0 }
  const pool = {
    connect: async () => {
      recorder.connects += 1
      return recorder.client
    },
    query: async () => ({ rows: [], rowCount: 0 }),
    end: async () => undefined,
  }
  // The adapter builds its own Pool in the constructor; replacing it here keeps
  // the test free of a server without widening the class's API for tests.
  Object.defineProperty(dialect, 'pool', { value: pool, configurable: true })
  return { dialect, recorder }
}

test('a nested transaction reuses the outer connection (#1789)', async () => {
  const { dialect, recorder } = dialectWithRecorder()
  const order: string[] = []

  await dialect.transaction(async () => {
    order.push('outer:begin')
    await dialect.transaction(async () => {
      order.push('inner')
    })
    order.push('outer:end')
  })

  assert.deepEqual(order, ['outer:begin', 'inner', 'outer:end'])
  assert.equal(recorder.connects, 1, 'the nested call must not open a second connection')
  assert.deepEqual(
    recorder.client.calls.map((call) => call.sql),
    ['BEGIN', 'COMMIT'],
    'only the outer boundary may open and close a transaction',
  )
  assert.equal(recorder.client.released, 1, 'the connection the call opened is released once')
})

test('a throw inside the nested block reaches the outer rollback (#1789)', async () => {
  const { dialect, recorder } = dialectWithRecorder()

  await assert.rejects(
    dialect.transaction(async () => {
      await dialect.transaction(async () => {
        throw new Error('inner refuses')
      })
    }),
    /inner refuses/,
  )

  assert.equal(recorder.connects, 1)
  assert.deepEqual(
    recorder.client.calls.map((call) => call.sql),
    ['BEGIN', 'ROLLBACK'],
    'the inner throw must roll the outer transaction back, not commit it',
  )
  assert.equal(recorder.client.released, 1)
})
