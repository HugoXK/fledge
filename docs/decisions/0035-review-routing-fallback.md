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
   `owner-overloaded`, `no-rule-maintainer-fallback`, `team-entry-unexpanded`,
   `routing-budget`. Exactly one may be set; it is set with the fallback reviewer
   (the maintainer), or with `reviewer = null` for
   `no-rule-maintainer-fallback`. An unmatched path or a missing file both name
   the maintainer with `no-rule-maintainer-fallback`. `routing-budget` is the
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

- **Only a no-rule fallback lifts the requirement.** `no-rule-maintainer-fallback`
  means no rule matched, so there is no owner to require and the maintainer is a
  legitimate stand-in; the token is still quoted in the merge record. Every token
  set by a *matched* rule refuses: `team-entry-unexpanded` (no approvable
  identity), `owner-unavailable` (the matched entry names no resolvable login),
  `routing-budget` (the match was too costly to run), and `owner-overloaded`
  (the owners exist and are merely busy — their approval is required, and the
  token is quoted when it is missing). The fallback substitutes the reviewer,
  never the requirement.
- **The row is bound to the head it decided at.** `head_sha` records the pull
  request tip at decision time; a merge at another tip refuses with
  `OWNERSHIP_DECISION_STALE`, including a row written before the column existed
  (it carries NULL). A later decision at the new tip writes a new row, which is
  the answer that applies.
- **A failed decision refuses.** `routing-unavailable` is written by the routing
  slice when the read or the enqueue fails, so the gate refuses with
  `OWNERSHIP_DECISION_UNAVAILABLE` instead of treating an absent row as "no
  requirement". An absent row still means the repository never routed reviews.
- **The pull request author is never a required approver.** GitHub does not let
  an author approve their own change, so the author is removed from the owner
  list before the approval check. When that empties the list, the requirement is
  exempt and the merge audits `job.ownership_author_exemption` with the
  `author-owner` token; a maintainer who is the recorded owner of their own pull
  request can therefore still merge.
