# 0029 — coverage measurement: a measured line is executable code, and the type/value boundary is decided on the line

Status: **accepted** — the Lead's sign-off is recorded at [`7233109755`](https://github.com/HugoXK/fledge/issues/1313#issuecomment-7233109755) (2026-11-28T03:29:10Z), and the T3 PASS at the reviewed tip carries the rule; implemented in the same pull request as [`#1313`](https://github.com/HugoXK/fledge/issues/1313)
Date: 2026-11-28
Decision owner: Fledge Platform Lead (sign-off); written by Fledge Platform Dev-2
Settles: [`#1313`](https://github.com/HugoXK/fledge/issues/1313), which folds in the Lead's four T3 conditions. It records the rule the classifier applies and rejects the alternative that card named.
Pin: `4099d7f85df8ba801edf0fbbc6ff7b4350ca41da` — every `file:line` here resolves at it.

## Context

`scripts/lib/coverage-diff.mjs` decides which added `src/**` lines the
changed-lines floor measures. Its classifier was a keyword list: comments,
`import`, and lines opening `type`/`interface`/`declare`/`namespace` were exempt.
That list was wrong in both directions.

- **False positive.** A TypeScript interface member standing alone
  (`instancesUsed: boolean`) is measured, because the list only exempts a line
  that *opens* a declaration. The #1302 coverage job refused an honest one-file
  refactor for a line no test can execute, and it went green only when the same
  member was moved onto a one-line `export interface`.
- **False negative.** A one-line `namespace` body that runs code and a dynamic
  `import(...)` call are skipped by the same list. A diff of only those lines
  measures nothing, and `scripts/coverage-diff.mjs` turns `measured: 0` into a
  green `skip` (exit 0) while the report the same run produced lists both lines
  as uncovered.

The module's original rationale — "a line the report does not list has nothing
for a test to execute" — is the assumption the #1302 log falsified: the report
can list a type-only line.

## Decision

The classifier stays line-level (the card's resolution 2); the file text and the
enclosing block are not read.

1. **A declaration member is not measured only when its right-hand side is a
   type expression.** `name: Type`, with optional `readonly`/`?` and optional
   `,`/`;`, is exempt when `Type` is a built-in type keyword; a capitalized
   (possibly dotted) type name with generic arguments and array suffixes; a
   `readonly` array; a function type `(params) => T`; or a union of those, with
   literal types allowed inside a union. A lone literal (`key: 'instance',`), a
   call, any other operator, or a lowercase identifier stays measured: those are
   values far more often than types, and the pair (`instancesUsed: boolean`
   unmeasured, `key: 'instance',` measured) is the boundary the review checks.
   A **call signature** member is a declaration by the same line-level test:
   `name(args): Type`, with optional `readonly`, optional `<T>` and optional `?`
   on the name, and no body on the line, is exempt
   ([`#1420`](https://github.com/HugoXK/fledge/issues/1420)). The head is
   matched by shape, not by the block it sits in, so it holds inside an
   `interface`, an object type literal or a class declaration alike. A head that
   carries a body (`update(id: string): void {`) or continues on the next line
   (`claimNextQueued(`) stays measured: those run when the method is called, and
   the multi-line head is [`#1411`](https://github.com/HugoXK/fledge/issues/1411)'s
   case, not this rule's.
2. **A one-line `namespace` body is measured when the line retains statements
   after `{`.** A namespace header alone and an empty body declare only.
3. **Static imports stay unmeasured; `import(` and `import.meta` are measured.**
   A dynamic import runs code, and `import.meta` is an expression.
4. **Nothing else moves.** The report parser, the `No-test:` waiver and the floor
   are unchanged, a file the report does not list still fails closed, and
   `NO_SOURCE_LINES`/`skip` must not be reachable on a diff of executable lines the
   classifier can tell apart — the end-to-end test in `test/coverageDiff.test.ts`
   is that guard. A line whose right-hand side is ambiguous (the union residual
   below) can still reach the skip; that is named, not hidden.

## Alternatives

- **Keep the classifier and document the trap only.** Rejected: a documented trap
  does not bind the gate. `scripts/coverage-diff.mjs` still exits 0 on a diff
  whose own report lists every added line as uncovered, and #1302's false
  positive still turns a formatting change into a coverage failure.
- **Resolve the enclosing block from the file at head** (the card's resolution
  1). Not taken in this slice: it changes the CLI to pass file text and widens
  the classifier's input for the same type/value judgement a line-level rule
  makes. The residual below is where it would pay off, and it can replace this
  rule later without changing the contract.

## Consequences

- The residual is explicit: a lowercase type alias (`id: uuid`) is measured; an
  object literal whose value is a capitalized identifier (`node: SomeComponent`)
  or an arrow function returning a capitalized name is exempt; a member whose
  type is a lone literal (`kind: 'a'`) is measured, because the line cannot tell
  it from a value; and a member whose right-hand side reads as a union of
  capitalized names (`flags: READ | WRITE,`) is exempt although it is a value —
  Security's probe on this tip returns `NO_SOURCE_LINES, ok:true` for exactly that
  line. This union case is the same family as `node: SomeComponent`: rarer than
  the two errors this closes, and the block-resolving alternative above would
  remove it. Two declaration shapes stay measured for the same reason — the rule
  sees the line, not the block: a construct signature (`new (x: string): Foo`)
  and a `get`/`set` accessor member (`get value(): string`). `#1420`'s card names
  the named call signature, so those are named here and not widened silently.
- The skip itself is unchanged: `measured === 0` still exits 0 at
  `scripts/lib/coverage-diff.mjs:648-649`. This record narrows which shapes can
  reach that skip; it does not remove the skip, and the separate card for a
  block-resolving or stricter rule is the right home for removing it.
- The per-line rule is still checkable by reading the one line it is given, and
  it remains the fallback when the gate has only a diff. `#1411` adds the file to
  the input where the gate can read it: `measuredLines` carries the state a
  single line cannot see (an `import` statement, a wrapped `interface` head, an
  open parameter list inside an interface or an object initializer), and
  `evaluateChangedLines` uses it when `sources[path]` is supplied. A span ends at
  its closing token, not at the end of the line: a closing line whose tail still
  carries a body or a statement (`): void { save() }`) stays measured, and an
  inline object literal reads as a type only on a call signature (S3), never on a
  `name: value` line. The tests for those shapes use fixtures rather than the
  live file text, so a legitimate edit to `src/store.ts` does not turn a
  coverage-gate test red; the pinned numbers for `911985bf` are evidence in
  `#1411`'s pull request.
- `scripts/coverage-diff.mjs` reads the head tree with `git show` in
  `--base/--head` mode; with `--diff` it reads the working tree only after every
  added line's text matches the line at its number, and otherwise prints the
  mismatch and judges that file by line text.
- This is gate contract, so a future change to this rule is a T3 diff with a PASS
  at its tip; the tests in `test/coverageDiff.test.ts` name every case the
  contract has to keep.
- The number is assigned by merge order. This record takes `0029`: it lands
  before #1315's record, which also planned `0029` and therefore takes `0030`.
  If #1315's record lands first after all, this file is renumbered to `0030` in
  the same rebase and the ADR link in `docs/autonomous-dev.md` follows it.
