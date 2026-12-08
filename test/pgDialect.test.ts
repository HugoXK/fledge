import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  appendReplaceClause,
  InsertOrReplaceConflictError,
  ReplaceWithoutPrimaryKeyError,
  translatePlaceholders,
} from '../src/db/postgres.js'

// #1648 acceptance 1: the translation is a scanner, not a regex, and these are
// the literals that break a regex. No database is needed for any case below.

test('#1648: a bare ? becomes $n; a quoted ? and a LIKE pattern are left alone', () => {
  assert.equal(translatePlaceholders(`SELECT '?' , ?`), `SELECT '?' , $1`)
  assert.equal(
    translatePlaceholders(`SELECT id FROM t WHERE name LIKE '%?%' AND id = ?`),
    `SELECT id FROM t WHERE name LIKE '%?%' AND id = $1`,
  )
})

test('#1648: a quoted identifier and a line comment are untouched', () => {
  assert.equal(
    translatePlaceholders('SELECT "a.b" FROM t -- ? is a comment\nWHERE id = ?'),
    'SELECT "a.b" FROM t -- ? is a comment\nWHERE id = $1',
  )
})

test('#1648: a block comment is skipped, and nesting is honoured', () => {
  assert.equal(translatePlaceholders('SELECT /* ? /* ? */ ? */ ?'), 'SELECT /* ? /* ? */ ? */ $1')
})

test('#1648: a $tag$ body keeps its question marks; a trailing ? is numbered', () => {
  assert.equal(translatePlaceholders('SELECT $tag$ ? $$ ? $tag$ , ?'), 'SELECT $tag$ ? $$ ? $tag$ , $1')
  assert.equal(translatePlaceholders('SELECT ?'), 'SELECT $1')
})

test('#1648: a statement with no placeholder is unchanged, and numbering is in order across lines', () => {
  assert.equal(translatePlaceholders('SELECT 1'), 'SELECT 1')
  assert.equal(translatePlaceholders('SELECT ?\n  , ?\n  , ?'), 'SELECT $1\n  , $2\n  , $3')
})

test('#1648 acceptance 6: the replace clause names the primary key and refreshes every other column', () => {
  assert.equal(
    appendReplaceClause('INSERT INTO keys (id, n) VALUES ($1, $2)', ['id'], ['id', 'n']),
    'INSERT INTO keys (id, n) VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "n" = EXCLUDED."n"',
  )
})

test('#1648 acceptance 6: no primary key and an existing ON CONFLICT are refused, not emitted', () => {
  assert.throws(() => appendReplaceClause('INSERT INTO nopk (a) VALUES ($1)', [], ['a']), ReplaceWithoutPrimaryKeyError)
  assert.throws(
    () => appendReplaceClause('INSERT INTO keys (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', ['id'], ['id']),
    InsertOrReplaceConflictError,
  )
})

test('#1648: the Postgres adapter is a sibling of the port, not an implementation of it', () => {
  // Deliberate and recorded in the PR body: `SqlDialect` is synchronous and `pg`
  // is not. This pin keeps a later change from claiming otherwise silently.
  assert.doesNotMatch(readFileSync('src/db/postgres.ts', 'utf8'), /implements\s+SqlDialect/)
})
