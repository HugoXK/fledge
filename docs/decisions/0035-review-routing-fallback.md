# 0035 — Review routing: the matched owner, the recorded fallback

- **Status:** accepted
- **Date:** 2026-12-02
- **Card:** #1395 (slices b–d of #393)
- **Supersedes:** nothing

## Context

`#1394` taught the tree to read `CODEOWNERS` and match a changed path, but the
module has no caller. The review of an opened pull request is still assigned by
`bridge.team.reviewer`, one name from the bridge, so "who is required" and "who
was assigned" are the same fact and neither is recorded. A change to `src/auth/`
or `deploy/` lands with whichever maintainer happens to pick it up.

## Decision

1. **The roster is the matched rule, not a global pool.** The router may only
   choose among the *individual logins* the rule that matched names. A
   `@org/team` entry is one opaque identity: the tree has no team expansion, so
   it is never chosen by load, and a rule that names only teams falls back with
   the token `team-entry-unexpanded`. An email address has no GitHub identity to
   route to and falls back with `owner-unavailable`. A mixed rule routes to its
   individual owner; the team entry does not fire a token because an approvable
   identity was found.
2. **Load is derived, never counted twice.** A reviewer's load is `count(*)` over
   `review_routing` rows whose `job_id` is still `queued` or `running` in `jobs`.
   There is no new counter and no load column: the number comes from rows the
   platform already maintains. `load_at_decision` stores the figure the decision
   saw, so a replay does not re-derive it; for `owner-overloaded` it is the
   skipped owner's load, which is what #1397 prints as the number of open reviews
   that caused the skip.
3. **An overloaded reviewer is skipped only with a record.** The threshold is
   two open reviews (`REVIEW_LOAD_LIMIT = 2`). When a rule names several
   individuals, the first one below the threshold is assigned. When none is
   below it, the decision stores `fallback_reason = 'owner-overloaded'` with that
   figure and assigns the maintainer — it never silently picks the next name.
4. **Persistence is the packet.** One row per decision in `review_routing`:
   `repo_id`, `job_id`, `pr_url`, `required_owners` (JSON array of logins, in
   rule order), `rule_path` (which `CODEOWNERS` file was read), `rule_line`,
   `reviewer` (nullable), `fallback_reason` (nullable), `load_at_decision`
   (integer, nullable), `decided_at`. The packet is rendered from the row and is
   never recomputed from the live file, so a later `CODEOWNERS` edit cannot
   rewrite the answer an opened pull request was reviewed under.
5. **The fallback vocabulary is fixed here.** `owner-unavailable`,
   `owner-overloaded`, `no-rule-maintainer-fallback`, `no-codeowners-file`,
   `no-rule-matched-paths`, `team-entry-unexpanded`, `routing-budget`,
   `routing-unavailable`. Exactly one may be set; it is set with the fallback
   reviewer (the maintainer), or with `reviewer = null` for
   `no-rule-maintainer-fallback` and `routing-unavailable`. #1523 split the
   absence in two, because the reader has to act differently: a repository with
   no `CODEOWNERS` file stores `no-codeowners-file` (add one), and a file whose
   rules claimed none of the changed paths stores `no-rule-matched-paths` (widen
   the rules). Rows written before the split keep
   `no-rule-maintainer-fallback`, which still renders the merged cause and still
   decides the same way at the gate. `routing-budget` is the
   refusal to run an over-costly decision at all: the caps bound the parse, not
   the match, so the estimated DP slots (`Σ_rules (tokens+1) × (path+1)`) are
   checked first and an over-budget decision falls back to the maintainer and
   audits `review.routing_budget`, not `routing_unavailable`. The budget is
   `MAX_DECISION_SLOTS = 1×10⁸`, calibrated to the iterative matcher's measured
   ~1.5×10⁸ slots/s: the worst admitted decision costs ~0.67 s instead of the
   ~2×10¹⁰-slot shape, which would run for over two minutes. A new matcher
   changes that rate, so the constant is pinned by a test rather than left to
   drift with the comment (#1395 Security ⑥).
6. **The row is written before the review job is used, and it outlives a refused
   enqueue as an unavailable decision.** The decision is inserted with the review
   job id before that job is enqueued; a refused or throwing enqueue rewrites the
   row to `routing-unavailable` (#1396 review) instead of deleting it, and a
   failed insert refuses the transition rather than leaving an assignment with no
   record. Deleting it made the absence indistinguishable from a repository that
   never routed reviews, which the merge gate reads as "nothing was required".
7. **The assigned reviewer does not change the dispatch identity in this slice.**
   The bridge still runs the review with its own reviewer session. What this
   slice adds is the record; #1396 makes the recorded owner's `APPROVED` review
   load-bearing in the merge gate, and #1397 renders the row. `requiredPass` (the
   reviewer identity) is unchanged: ownership adds a requirement, it does not
   replace the PASS identity.

## Absence of an assignable reviewer

A rule with no individual login, or no matching rule at all, is recorded, not
guessed: the maintainer is the fallback assignee, and the token says why. In the
gate slice, an owner with no recorded fallback refuses with
`OWNERSHIP_APPROVAL_MISSING` and is `needs-human` — the platform does not pick
"any collaborator" as a best effort. Picking a collaborator outside the matched
rule would silently reassign ownership, which is exactly the fact this record
exists to preserve.

## Consequences

- A repository with no `CODEOWNERS` behaves as before at dispatch time, but the
  decision is now visible and carries `no-rule-maintainer-fallback`.
- A team-only rule is honest about what the tree cannot expand; it does not
  pretend a team reviewed the change.
- The packet has one rule path and one line even when a pull request touches
  several matched rules; `required_owners` is the union, in changed-path order,
  and the stored rule is the first match. The gate (#1396) compares against
  `required_owners`, so the union is the load-bearing field: **one `APPROVED`
  review from any owner across the union of all matched rules satisfies the
  gate**, and a refusal quotes the first matched rule's `path:line`, not the
  whole set. Per-rule approval — every matched rule needing its own owner — is a
  product change with a real cost (a pull request touching five owned areas would
  need five approvals), so it is not what this slice implements.
- Reverting this change removes a table and one call site; no existing row or
  check reads it.

## The merge gate (#1396)

The gate reads the row, never the live file, and applies these rules:

- **A fallback is a stand-in reviewer, never a pass.** `owner-overloaded` knows
  the owners and requires one of them (any one, `some` over the union — never
  `every`); the maintainer the row records is not a substitute, so the refusal is
  `OWNERSHIP_APPROVAL_MISSING` and its detail names the owners, the token and the
  load figure. `team-entry-unexpanded` never lifts. `owner-unavailable` and
  `routing-budget` record a maintainer login on the row, and the gate lifts only
  when that login itself carries an `APPROVED` review; the merge then quotes
  `<token>:<login>`, and a renamed or deleted login refuses with
  `OWNERSHIP_FALLBACK_NOT_APPROVED`. `no-rule-maintainer-fallback` lifts on the
  recorded login's `APPROVED` review; a legacy row that named nobody
  (`reviewer: null`) accepts any `APPROVED`, because the row named nobody.
- **`routing-budget` is an accepted residual, not a bug.** The budget stopped the
  matching before any owner was known, so the merge can go on the recorded
  login's approval while an owner of a touched path exists. Narrowing it further
  would need a match the budget already refused to run.
- **A row outside the written contract refuses.** A fallback token that is not in
  `FALLBACK_REASONS`, a `required_owners` cell that is not a JSON string array, or
  a row that breaks the insert invariants decodes as unreadable, and the gate
  refuses with `OWNERSHIP_ROUTING_UNREADABLE` naming the column — it never falls
  through to "no requirement".
- **The row is bound to the head it decided at.** `decided_head_sha` records the
  pull request tip at decision time; a merge at another tip refuses with
  `OWNERSHIP_APPROVAL_MISSING` and the detail `row records <sha>, head is <sha>`,
  including a row written before the column existed (it carries NULL and says
  `head unknown (row predates binding)`). NULL means "head unknown", and unknown
  is a refusal, never a pass — a row from before the migration cannot bless a
  merge, so after this release every pre-existing row refuses until review routing
  enqueues a review job, which writes a fresh row. A push alone only moves the head
  and leaves the row stale; the manual review route, the scheduled review scan, a
  plan occurrence, a resume and a retry start a review job without writing a row, so
  none of them clears the refusal. A manual merge on GitHub is unaffected. A later decision at the new tip writes a new row, which is the answer
  that applies.
- **A failed or missing decision refuses.** `routing-unavailable` is written by
  the routing slice when the read or the enqueue fails, so the gate refuses with
  `OWNERSHIP_DECISION_UNAVAILABLE` — after the head check, which runs first: the
  row carries `decided_head_sha` `NULL` when the head read was what failed, and that
  shape refuses as `OWNERSHIP_APPROVAL_MISSING` (`head unknown (row predates
  binding)`) before the token is consulted. In a repository that routes reviews a
  pull request with no row at all refuses with `OWNERSHIP_APPROVAL_MISSING`
  (`routing row absent: <owner>/<name> (<url>)`) — the same code as a missing
  approval, because no owner was asked to approve anything. A repository that
  never routes records no decision and keeps merging as before. Turning
  `reviewer_enabled` or `can_review` off releases a pull request that never got a
  row, because no row is written while routing is off — while it stays off, since
  the expectation is recomputed at merge time and turning either switch back on
  restores the refusal. It does not release a decision already recorded — that row
  stays enforced, and because no new decision is written either, the next head move
  leaves it stale (`row records <sha>, head is <sha>`) and it refuses until review
  routing enqueues a review job that writes a fresh decision at the new head, or the
  merge is done by hand.
- **The pull request author is never a required approver.** GitHub does not let
  an author approve their own change, so the author is excluded from every login
  the gate would require: the recorded owners and the recorded substitute alike.
  When that empties the requirement it is exempt and the merge audits
  `job.ownership_author_exempt`, once the merge answers, as `<job id>:
  <token-or-none>:@<excluded login>
  (<repo id>)` — the row's fallback reason, or `none` for a token-less owner row —
  on the merge path rather than at routing time, so a later push cannot inherit a
  stale exemption; a maintainer who is the recorded owner of their own pull
  request can therefore still merge. That audit row is the evidence the gate ran:
  with the author excluded the merge can complete with no approval at the tip,
  which is the shape the absent-row bug had.
