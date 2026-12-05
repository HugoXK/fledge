# Merge drain authority: one computed tier, two presses

Status: proposed — a recommendation; the ops step needs the Owner's yes.
Date: 2026-12-01
Card: #1375 (P1, `area:ci`). Written-by: Fledge Platform Dev-1.

## 1. The question

`#1375` records one class twice in a day: a pull request whose diff is T3
reached a merge path that had not yet seen the `risk:T3` label. The card asks
which drain owns the decision, what a refusal must say, and which delivery path
should carry the decision. This record answers those from `main` at
`5208e75a` (re-read 2026-12-05), cites the lines it relies on, and names one
recommendation. It changes no code.

## 2. Two live drains, two tier sources

| | repo-owned `merge-clean` | operator `auto-merge.sh` |
|---|---|---|
| trigger | `.github/workflows/merge-clean.yml:16-21` — every ten minutes and on `workflow_dispatch` | host timer, five-minute cadence in `logs/auto-merge.log`; loops five repos (`for repo in fledge janus daythread latent lares`) in `teams/bin/auto-merge.sh` |
| tier source | `tierForChanges` over the pull-request file list, `scripts/merge-clean.mjs:143-151` | a `risk:T*` label, read by the row parser in `auto-merge.sh` (`if not (labels & {"risk:T0",…})`); the owner line is that script's `grep -q 'risk:T3'` branch; `check-verdict.sh` reads the same label with `index("risk:T3")` |
| may merge | T0/T1 only; T2/T3 reads `skip:tierT2` / `skip:tierT3` (`scripts/lib/merge-clean.mjs:148-151`) | T0/T1/T2 on one bot PASS; T3 on a PASS plus an `Owner approval — <sha>` line (`grep -q 'risk:T3'` plus its `owner_line_present` helper) |
| PASS floor | none for T0/T1 (`scripts/lib/review-gate.mjs:329` returns before verdicts) | a full verdict object for every tier (all of `check-verdict.sh`) |
| veto labels | `VETO_LABELS`: `security-block`, `needs-owner`, `hold`, `state:hold` (`scripts/lib/merge-clean.mjs:55`); an armed head is disarmed rather than skipped (`:120`), an unarmed one reads `skip:hold` (`:127`) | `state:hold`, `needs-owner` and `security-block` (row parser in `auto-merge.sh`: `labels & {"security-block","needs-owner","state:hold"}`) |
| `review:changes` | the label or any `CHANGES_REQUESTED` review (`scripts/lib/merge-clean.mjs:128`, `scripts/merge-clean.mjs:172`) | the newest bot review's state (`newest bot review state is … not APPROVED`); the label is not read |
| unconfirmed tier | holds: `skip:files-truncated` (`scripts/lib/merge-clean.mjs:129`), `skip:tier-unknown` (`:148-151`) | drops the pull request inside the row parser's filter in `auto-merge.sh` with no output |
| size | none | skips when `additions+deletions` exceeds 800 (row parser in `auto-merge.sh`, PLAYBOOK §7.4) |

`teams/bin/*` is not in any repository and changes without one, so the
operator column cites a function or a literal string, never a line number: the
first draft of this record used line numbers and six of them were wrong within
the hour, because `auto-merge.sh` was edited after its cited base.

**Which is authoritative today.** Neither, in the sense this record needs. The
requirement side (`review-gate`, `pr-lint`, `merge-clean`) computes the tier;
the press side (the operator drain) reads a label. The operator drain is the
only automated path that merges T2/T3, so it is the de facto authority for those
classes; the repo-owned drain is the only path that computes a tier, so it is
the authority for T0/T1. The disagreement is not academic: the two paths also differ
on the PASS floor, on `hold`, on `review:changes`, and on what an unconfirmed
tier means.

`AGENTS.md:146` is unambiguous — "The tier is **computed from the diff**, never
from a label" — and `AGENTS.md:163` adds that a path no rule names is T2, "never
silently T0/T1". `docs/autonomous-dev.md:406-407` goes further and claims the
computed tier, the `risk:T*` label and the PASS "cannot disagree". That is true
of the three repo gates that classify through `tierForChanges`
(`scripts/lib/review-gate.mjs:322`, `scripts/pr-lint.mjs:259`,
`scripts/merge-clean.mjs:150`) and false of the two operator readers, which live
outside the repository and outside that guarantee.

## 3. Where they disagree, measured

On 2026-12-01 between `00:25Z` and `00:35Z` all eight open pull requests were T3
by diff. Three carried no `risk:*` label, five carried `state:hold`, three
carried `needs-owner`, one carried `review:changes`. The two paths disagreed on
the tier in the three that carried no `risk:*` label; on the five that carried
`risk:T3` both named the same tier, and only the veto in front of the press
differs:

| PR | computed tier (basis) | `risk:*` | repo drain line | `check-verdict.sh` |
|---|---|---|---|---|
| `#1444` | T3 (`package-lock.json`) | none | `skip:hold` | `MERGE OK` — one APPROVED object; the T3 two-seat rule is skipped because the label is absent |
| `#1445` | T3 (`.github/workflows/codeql.yml`) | none | `skip:hold` | same shape |
| `#1447` | T3 (`bridge/README.md`) | none | `skip:hold` | no PASS at the tip |
| `#1433` | T3 (`docs/autonomous-dev.md`) | `risk:T3` | `skip:tierT3` | two-seat rule applies |
| `#1421` | T3 (`.github/workflows/ci.yml`) | `risk:T3` | `skip:tierT3` | two-seat rule applies |
| `#1402` | T3 (`.github/workflows/ci.yml`, `scripts/coverage-diff.mjs`) | `risk:T3`, `state:hold` | `skip:hold` | two-seat rule applies |
| `#1428` | T3 (`src/app.ts`, `src/db.ts`) | `risk:T3`, `state:hold` | `skip:hold` | two-seat rule applies |
| `#1343` | T3 (`.github/workflows/ci.yml`) | `risk:T3` + `review:changes` | `skip:changes` | — |

Commands are in §8. The 2026-11-29 case is the same class before the current
guard: `logs/auto-merge.log:1064-1065` records
`run 2026-11-29T16:10:01Z apply` then `MERGED fledge#1371 at 236dd1c9`, while
the `risk:T3` label landed at `16:10:14Z`, after the merge. The guard that now
prevents a repeat requires an explicit `risk:*` label before a pull request is
considered: `auto-merge.sh`'s row parser drops any row without
one (`if not (labels & {"risk:T0","risk:T1","risk:T2","risk:T3"}): continue`),
and a filter drop prints no line. The protection is real and the refusal is
silent: only two refusals print today — the T3 owner-line skip
(`SKIP … T3 without 'Owner approval' line`) and the head-moved skip
(`SKIP … head moved`); a failed `check-verdict` is a bare `continue`, and a
filter drop prints nothing at all. On 2026-12-01 the filter dropped the three open
pull requests that carried no `risk:*` label before any verdict check; nothing
among the eight was merged or queued, and the run's only output was
`auto-merge done: 0 merged, 0 queued`.

`#1444` shows why the silent half still matters. `check-verdict.sh` reads the
tier from the same label (`index("risk:T3")`), so with the label absent it never
applies the T3 two-seat rule (`[ "$seats" -ge 2 ]`) and answers `MERGE OK` on one
APPROVED object. A silent
skip protects only until someone reads the run as "nothing to do" and adds the
label; a loud skip is a record.

## 4. The invariant and the contract line

Every merge path that decides the tier reads the diff with `tierForChanges`; a
path that cannot determine the tier at the head it is about to merge holds; it
never falls back to T0/T1. The refusal prints exactly:

```
skip <pr> at <sha>: no confirmed tier at head <sha>
```

`<pr>` is the pull-request number, both `<sha>` fields are the 40-character head
the drain re-read immediately before the decision, and the line goes to the
drain log (`logs/auto-merge.log`), not to a bare `continue`. It is evaluated in
the operator drain where the label gate stands today (the `risk:*` test in
`auto-merge.sh`'s row parser), after the head re-read
(`now=$(gh pr view … --json headRefOid)`), under any of three conditions:

1. the repo-owned read has no line for the pull request;
2. its line says `tier=-` with `action=skip:files-truncated` — the list the tier
   would be computed from is incomplete (`scripts/lib/merge-clean.mjs:129`);
3. the head in that line is not the head the drain just re-read.

Cheap refusals (`skip:draft`, `skip:hold`, `skip:changes`, `skip:fork`,
`skip:base`, `skip:queued`) keep their own reason; they are not unconfirmed
tiers. The repo-owned drain already refuses the same class at
`scripts/lib/merge-clean.mjs:129` and `:148-151`, so it needs no change — the
operator path does.

## 5. Recommendation (one)

The operator drain stops deciding the tier and calls the repo-owned read. It
keeps the press, the 800-line ceiling and the break-glass path, but the tier it
acts on comes from `node scripts/merge-clean.mjs --dry-run` at the default
branch (`scripts/merge-clean.mjs:223-233`). The line format is already the machine
line — `PR <n> head=<sha> tier=<T> action=<...>` — and is documented at
`docs/autonomous-dev.md:162`. Per class:

- **T0/T1** — the repo-owned drain is the only press (`merge-clean.yml`); the
  operator drain does not merge them.
- **T2/T3** — the operator drain may press, but only with the computed tier in
  hand: the tier is passed to `check-verdict.sh` so the two-seat rule and the
  §11.16 owner line are keyed on the computed tier, never on the label
  (`check-verdict.sh`'s `index("risk:T3")` lookup becomes an argument).
- **No tier at the head** — the contract line from §4, and hold.

For a repository with no repo-owned read, the same rule makes the operator drain
hold every pull request it cannot confirm. That is the invariant's cost, stated
in §6, and it is the reason this is a recommendation and not a decision.

The alternative — retire the operator drain for fledge — is one line
(the five-repo loop in `auto-merge.sh`) and would also close the hole for this repository, but it
drops automatic T2 merges and leaves the other four repositories on the label
gate. It is recorded here as the rejected alternative, not as the recommendation.

The Owner's choice: adopt the recommendation (operator drain calls the
repo-owned read; every path that cannot confirm a tier holds), or take the
alternative and retire the drain for fledge.

## 6. Blast radius and rollback

Blast radius:

- two ops files outside every repository: `teams/bin/auto-merge.sh` and
  `teams/bin/check-verdict.sh`. No Fledge pull request can alter or test them
  (card point 2: `git -C /home/xuke/work/teams rev-parse --show-toplevel` →
  "not a git repository"), so the edit is reviewed as ops, not as code.
- fledge: T2/T3 keep their press, now with a computed tier; T0/T1 move wholly to
  `merge-clean`. The double-press race on T0/T1 ends because the classes become
  disjoint.
- janus, daythread, latent, lares: without a repo-owned read the drain holds
  every pull request it cannot confirm, so automatic merges stop there until
  each ships `scripts/merge-clean.mjs` or an equivalent read. Manual presses
  (`gh pr merge --auto --squash --match-head-commit <sha>`) keep working.
- the dry-run line becomes an interface: a repo PR that changes
  `scripts/merge-clean.mjs:187` (`line()`, printed at `:233`) changes what the
  ops parser reads; its contract is `docs/autonomous-dev.md:162`.
- no repository code changes, no changelog fragment, no new card. The §7.4
  ceiling stays where it is (`auto-merge.sh`'s 800-line row filter); its known gap — the
  repo-owned drain has no size guard — is pre-existing, not created here.

Rollback: one environment switch back to the label read, or a revert of the two
ops files. No schema, no data migration, `merge-clean.yml` untouched.

## 7. Who owns the step

Fledge Lead writes and tests the ops edit. The Owner says yes: the card calls
both delivery paths Lead/Owner ops decisions, and the edit is outside every
repository, so no Fledge gate can approve it. No repo PR is needed on the other
side; if the Owner prefers the alternative, that is the same file and a smaller
edit. Nothing in this record closes `#1375` on its own, and no repo-side change
is smuggled into the pull request that lands it.

## 8. Evidence

```
$ node scripts/merge-clean.mjs --dry-run     # the eight lines quoted in §3
$ /home/xuke/work/teams/bin/check-verdict.sh fledge 1444
MERGE OK: fledge #1444 at 91cebf4bfe33 — verdict bound to tip, detailed, checks green.
$ tierForChanges over pulls/<n>/files        # eight open PRs, all T3 (basis in §3)
```

## 9. Non-goals

No change to `teams/bin` in this pull request, no re-open of `#1371`, no
merge-queue rule change, no code in `scripts/merge-clean.mjs` or its tests, and
`#1376` and `#1374` are not touched. The record decides nothing by itself: it
names one recommendation and the step that owns the yes.
