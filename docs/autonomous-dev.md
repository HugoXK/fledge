# Maintenance and release workflow

This page is the operating contract for every change to Fledge, whether it comes
from a person or an automation. It is intentionally small: one Node service, one
required check, one review gate.

## Roles

| Role | May do | Must not do |
|---|---|---|
| Owner | Everything; deploy; rotate keys; change policy | — |
| Maintainer | Triage, claim, implement, open PRs, run gates, merge within the gates | Deploy, change quotas on live users, rotate keys |
| Reviewer | Read the diff at a tip, re-run the gates, post PASS / INC / REQUEST_CHANGES | Push code, edit the implementer's PR body |
| Release manager | Assemble fragments, bump version, tag, publish | Change product code |
| Contributor | Pick an `agent-ready` issue, write a test, open one PR | Push to `main`, merge their own PR |

A human contributor does not approve their own PR, and neither does a bot: the
author of the tip may never PASS it, and `.github/agent/review-policy.json`
carries no self-review waiver. A PASS never replaces green CI.

The required reviewer/PASS identity is `HugoXK-bot`, the GitHub account for
`hugo2001xk@gmail.com`. The owner `HugoXK` keeps repository merge authority and
remains a valid PR author; the bot gets write access so it can post the required
PASS and merge when delegated. A T2/T3 PASS must be written and posted by the
bot, and a T3 needs `t3Seats` distinct declared seats at the tip (`t3Seats: 1`
today; one admitted login may hold every declared seat, which the Owner ratified
in comment `7480323201`). Both the review gate and `pr-lint`
read the policy from the base branch, so a PR cannot relax the requirement that
applies to its own merge.

## The loop

```
issue → claim → branch/worktree → red test → fix → gates → PR
      → review at the tip → risk tier → merge queue → release
```

### 1. Issue

- A change starts from a reproducible defect or a concrete maintenance need.
- Search open and closed issues first. Never file a duplicate.
- A report contains: expected behaviour, actual behaviour, minimal reproduction,
  `file:line` where possible, environment.

### 2. Claim

- Skip an issue with a human assignee or a live claim.
- Assign the maintainer account, add `agent-working`, and comment with the
  branch name and a one-line plan.
- Name the instruction the work answers beside them: the card's live body hash
  as `node scripts/issue-gate.mjs --issue <N>` prints it, or the id of the review
  or blocker comment a later push answers. A branch name on its own is not a
  citation, so a push that carries one cannot be matched to what it was asked to
  do.
- A "you told me to" is answered with a quote, not an argument. If the Lead's
  record has no such instruction, freeze the tip — no push on that branch until
  the next step is recorded — and post the instruction verbatim on the card. A
  quote that cannot be produced is invented work; a quote that is real but from
  another conversation is crossed delivery. Both are card comments, not room
  chat.
- Heartbeat every 2 h for long work. Release the claim with a comment if you
  stop.
- An open PR outranks a comment: if a PR exists, join that branch.

### 3. Branch

- Branch from the latest `main`; use a separate worktree when the local tree is
  dirty.
- One issue, one branch, one PR. Never open a second PR and close the first.
- If an issue already has a PR, push to that branch (rebase, `update-branch`, or
  a new commit) and put the new tests there.
- A branch pushed or a pull request opened with the automatic `GITHUB_TOKEN`
  starts no `push` or `pull_request` workflow. Automation that writes a branch or
  opens a PR uses a PAT or a GitHub App installation token with the needed
  `contents` and `pull-requests` scopes, so the ordinary `pull_request` run still
  starts. The watchdog below is the backstop for when it does not.

### 4. Red test

- Write the smallest test that fails on the unbroken tip.
- Keep the red output and the green output; a reviewer re-verifies them.
- Test the class, not one sample.

### 5. Gates

At the exact tip you will link:

```sh
npm ci
npm run check
node scripts/risk-gate.mjs --base origin/main
node scripts/changelog.mjs check
```

Add a changelog fragment for a user-visible change. Update the owned doc or add
`Docs-not-needed:` to the PR body **and** a branch commit.

### 6. PR

- Imperative English title; `Fixes #N` on its own line.
- Body: what changed, why, `Ran:` with real commands, `Not run:` with reasons,
  risks, tier, and `Docs-not-needed:` if used.
- Assign the maintainer account, label `agent-pr`.

### 7. Review

- The reviewer reads the diff at the tip, checks out a fresh worktree, re-runs the
  gates and re-verifies red-at-base.
- Findings are fixed on the same branch; push a new tip and reply once.
- A tip move voids the PASS. One tip carries one conclusion.
- A non-blocking finding outside the diff becomes a follow-up issue immediately.
- A repaired tip, or a body-only evidence edit, asks for one new read: see
  “Re-review after a change request” below.

### Re-review after a change request

A change request is not a dead end, and it does not need the reviewer to happen to
look again. `.github/workflows/rereview.yml` turns two events into one request; the
decision is `scripts/lib/rereview.mjs`, and `scripts/rereview.mjs` performs it:

- **the head moved** after `CHANGES_REQUESTED` (`pull_request: synchronize`) — the
  blocker was fixed and pushed, and the newest verdict still points at the old tree;
- **a maintainer wrote** `Re-review: <reason>` on the pull request
  (`issue_comment`) — the only form that works when the tip does not move and only
  the evidence changed, such as a body edit.

Either source posts one comment `Re-review: <reason> — head <sha>`, asks the base
branch policy's `requiredPass` account for one review, and re-runs the newest
completed `Review gate` run at that head while it is at attempt 1 (one re-run), so
the check is re-decided and not just the thread. The comment is written last: it is
the record that a request is open, so a failed write leaves nothing to no-op
against. The marker is accepted on its own line anywhere in a comment body, which
is the rule the library and the workflow guard share. The write job's concurrency
group is the head SHA: a second event at the same head queues behind the first,
then finds its request open and writes nothing. A verdict review submitted at that
head after the request answers it; a `COMMENTED` review does not.

The request is never a PASS and carries no evidence — the reviewer still checks out
the head, re-runs the gates and writes the verdict at it. A head with no
`CHANGES_REQUESTED` at its base, a marker with no reason, and a comment from a
non-maintainer are refused by name in the job log. `node scripts/rereview.mjs
--dry-run` prints one line per open pull request (`PR <n> head=<sha>
decision=<request|no-op|refused> reason=<code>`) and performs no write.

### 8. Merge

- T0/T1: `ci-ok` green, mergeable, design-conformant.
- T2/T3: a PASS at the same tip from another identity (the tip author never
  PASSes it) with a real `Ran:` command.
- T3 additionally: `t3Seats` distinct declared seats at that tip, each carried by
  a PASS review from a login in the policy's `seatLogins` (`requiredPass` plus
  `reviewers` when the key is absent). A seat is the `Reviewer:` name a PASS body
  declares, deduplicated by that name: two bodies declaring the same seat are one
  seat, an undeclared PASS sits in its login's single implicit seat, a `Seat:`
  line adds nothing, and the pull request's own author is never a seat. One
  admitted login may therefore hold every declared seat — ratified by the Owner
  in comment `7480323201` (2026-12-07) — so `t3Seats` is the number of declared
  seats the maintainers attest (`t3Seats: 1` today), not the number of logins.
  The team merge helper `check-verdict.sh` still counts unique admitted logins
  and refuses a policy that asks for more seats than it names, so it is the
  activation pull request that raises `t3Seats` to 2 and teaches that helper to
  count declared seats; merging this policy arms no rule the helper cannot read.
  A base branch that
  predates the key reads as one seat. A policy whose `t3Seats` is unusable fails
  the tip as a verdict rather than defaulting to one seat.
- Enqueue with `gh pr merge --auto --squash --match-head-commit <sha>`. A green
  T0/T1 pull request that nobody enqueued is merged by the `merge-clean` drain
  below, a direct squash pinned to the head SHA it read.
- Never `--admin`; never force-push `main`; never bypass a required check.
- If the merge API answers `405 Required status check "<ctx>" is expected.`
  while `<ctx>` is green at the head, the head's newest suite for that context
  is a run that never reported: `node scripts/required-check-repair.mjs --pr <n>`
  names it and `--apply` reruns it (see [A required context superseded by a run
  that never reported](#a-required-context-superseded-by-a-run-that-never-reported-1416)).
- After merge: fetch, fast-forward `main`, delete the branch/worktree, and file
  follow-ups as issues (not TODOs).

### Clean T0/T1 drain

`.github/workflows/merge-clean.yml` runs every ten minutes and on
`workflow_dispatch`. It is the queue entry `CLEAN` does not provide: a pull
request with every required check green sits in `CLEAN`, and
`enablePullRequestAutoMerge` refuses with "Pull request is in clean status", so a
green T0/T1 tip waited for a person to press squash (#1272).

- `node scripts/merge-clean.mjs --dry-run` prints one line per open pull request
  as `PR <n> head=<sha> tier=<T0|T1> action=<enqueue|disarm|skip:reason>` and
  performs no write.
- It merges only an open, non-draft pull request whose head repository is the
  base repository, whose base ref is the default branch, whose computed tier is
  T0/T1, whose `ci-ok`, `review-gate` and `pr-lint` checks are successful at the
  head SHA, and which is not already queued. A T2/T3 tip reads `skip:tierT2` /
  `skip:tierT3`: it still needs a PASS.
- A veto blocks: a `review:changes` label, any `CHANGES_REQUESTED` review, or a
  `hold`/`state:hold`/`needs-owner`/`security-block` label reads `skip:changes`
  or `skip:hold`. `security-block` is the Security veto (PLAYBOOK §10.4) and is
  read here as well as by the operator drain, so a green T0/T1 tip carrying it
  is never merged by this path — and an armed one is disarmed rather than left
  for native auto-merge, which does not read labels. The gate returns
  `ok` for a T0/T1 tip before it reads verdicts, so the drain reads both labels
  and reviews itself; the veto label alone blocks, stricter than the documented
  label-plus-comment pair.
- A held pull request whose `auto_merge` is still set is **disarmed**, not merely
  skipped (#1410): `DELETE /repos/{owner}/{repo}/pulls/{n}/auto-merge`, logged as
  `merge-clean: disarmed #<n> at <sha> (hold)`. Native auto-merge does not read
  labels, so a skip alone leaves the hold decorative. The disarm never merges,
  never removes the label and never touches a pull request without `auto_merge`
  set. It runs for every open pull request that carries the arm, including a
  draft, a fork head and a base that is not the default branch: the draft/fork/
  base refusals are about what may merge, and clearing an arm is not a merge.
  Once it has run the same pull request reads `skip:hold`, so a second pass
  writes nothing.
- A fork head reads `skip:fork` and a base that is not the default branch reads
  `skip:base`; the merge targets nothing else.
- The tier is computed from the diff with `tierForChanges`; a `risk:T*` label is
  never read as a tier. The file list is capped, so a list that fills the cap
  reads `skip:files-truncated` instead of tiering an incomplete diff.
- The newest run of a required check decides, ordered by `started_at`: a newer
  `queued`/`in_progress` run reads `skip:checks`, because a pending run never
  counts as green.
- The merge is a direct squash merge pinned to the head SHA the decision names.
  A head that moved between the checks and the read reads `skip:head-moved`; a
  move after the read is refused by the merge API and reported as "merge not
  taken", never merged. Any other refusal prints one reason line and the run
  ends instead of retrying.
- The labels are as stale as the head, because the hold and `review:changes`
  inputs come from the open-pull-request list read once per pass (#1440). The
  fresh read before the merge answers the head and the labels in one
  `GET /pulls/<n>`; when the hold or `review:changes` input differs from the
  snapshot the decision reads `skip:labels-moved` and names the label, as in
  `merge-clean: PR 1314 head=<sha> tier=T0 action=skip:labels-moved (state:hold)`.
  Nothing is merged on the stale snapshot. The window is narrowed to one round
  trip, not closed: a label added after that read is still invisible, and the
  merge API does not read labels.

### Missing CI backstop

`.github/workflows/ci-watchdog.yml` runs hourly and on
`workflow_dispatch`. It lists open same-repo, non-fork pull requests and, for each
head SHA with no `CI` run at all, dispatches `ci.yml` on the head branch. The run
is a backstop, not the primary path: it never replaces the `pull_request` run a
real identity starts.

- A fork pull request is skipped: a fork ref is not dispatchable with this
  repository's token.
- A pull request with a completed `CI` run at its head SHA is skipped, whatever
  that run's conclusion; another workflow's check run does not count, because
  `CodeQL` or a review bot can leave a check on a tip `CI` never visited.
- A queued or in-progress `CI` run is never duplicated.
- A cancelled run is not evidence that `CI` reached the tip: it can end before any
  job exists, so the head carries no `ci-ok` and nothing repairs it. A head whose
  `CI` runs are all `cancelled` is dispatched once. That repair is bounded per head
  SHA by the `workflow_dispatch` run it starts: when the repair is cancelled too,
  the watchdog prints the pull request as `stalled (cancelled-repair)` instead of
  dispatching it again on the next tick, and re-dispatching it becomes a human's
  decision.
- At most 5 pull requests are dispatched per tick, so an outage cannot start an
  unbounded number of full CI runs in one pass.

The job uses the automatic `GITHUB_TOKEN` with `contents: read`,
`pull-requests: read` and `actions: write`. `workflow_dispatch` is the documented
exception to the token-suppression rule, so the dispatch itself starts a run. The
watchdog does not bypass a required check and does not change branch protection;
it only gives an empty head a run to report.

### A required context superseded by a run that never reported (#1416)

GitHub keys the merge box on the **newest** check suite for a context, not on the
newest check run. When a later attempt at the same head completes
`startup_failure` — an Actions incident, a workflow file the runner could not
parse — that suite carries no check run at all, so the context reads as
`expected` and the merge API answers
`405 Required status check "<ctx>" is expected.` although an older suite at the
same head holds a green check run for it.

Measured on `#1705` (2026-12-07): `pr-lint` was green at `d734dd15` (suite
`129488709531`, `18:55:17Z`); a second `pr-lint` run at the same head ended
`startup_failure` (run `47900201421`, suite `129501322557`, `19:21:44Z`); the
merge API answered `"pr-lint" is expected` from `19:38:24Z` until a fresh run
reported at `19:48:03Z`, and the merge then landed.

`node scripts/required-check-repair.mjs --pr <n>` reads branch protection, the
head's check runs (`filter=all`), its check suites and its workflow runs, and
prints one line:

```
required-check-repair: RERUN pr=1705 head=<sha> required=ci-ok:ok,review-gate:ok,pr-lint:superseded would-rerun=pr-lint:47900201421
```

- `0` CLEAN — every required context is green at the head and no later suite
  superseded one.
- `10` RERUN — a green context was superseded by a suite whose owning workflow
  run never reported; `--apply` reruns that run, which makes the context report
  again. The tool publishes no check run, so it cannot turn a red context green.
- `11` BLOCKED — a required context is absent, pending or not `success` at the
  head. It still blocks, and this tool does not repair it.
- `12` the tool could not read its inputs; the reason is on stderr.
- `13` IN-FLIGHT — the rerun that restores the context is already queued at the
  head, so nothing is planned; the suite the merge box reads has not reported
  yet, so this is not CLEAN and no merge may be taken on it.

Only a suite from the **same workflow** as the green run counts as a
supersession: a `startup_failure` suite carries no check to attribute, so app
identity alone would blame an unrelated workflow. A suite whose owning run cannot
be read is not guessed at either.

A rerun already queued or running for that workflow at the head is reported
`repair-in-flight` and is not planned again: a second rerun answers 409 and would
loop on every tick. The entry reports that state as `IN-FLIGHT` and exits `13`,
never `CLEAN`: the merge box still reads the suite that never started, so a caller
that treats `0` as safe to merge must read `13` as "wait for the next poll".

Two known gaps are accepted in this version. `--apply` posts the planned reruns
before it looks at `blocked`, so a head with one repairable context and one
genuinely red one still receives the rerun (the tool writes no check, so the red
context still blocks). And the tool does not read a run's `run_attempt`, so it
cannot distinguish a first `startup_failure` from one that was already rerun and
failed the same way.

This is not `merge-probe.mjs`, which answers why a green head cannot merge and
writes nothing, and not the [missing CI backstop](#missing-ci-backstop), which
gives a head with no `CI` run at all a run to report. Three shapes, three tools;
none of them merges and none weakens a required context.

## Issue states and labels

Type (exactly one): `bug`, `enhancement`, `documentation`, `accessibility`.

Area: `area:auth`, `area:repos`, `area:jobs`, `area:gateway`, `area:ui`,
`area:deploy`, `area:security`, `area:docs`.

State:

| Label | Meaning |
|---|---|
| `needs-info` | The report is not reproducible or the spec is unclear |
| `needs-human` | An owner-only decision is required: a real signature, production, keys, data deletion, or opening a security surface. A design or policy question the team can settle is not `needs-human` — pick the answer and record it |
| `agent-ready` | Clear, unblocked, no open design conflict |
| `agent-working` | A claim is live |
| `agent-pr` | A PR exists |
| `hold` | Automation leaves it alone; on an issue it means approved but not claimable, and the gate refuses it |

Controller-managed (never by hand): `risk:T0`…`risk:T3`, `status:done`.

### When an issue is `agent-ready`

All four:

1. Every design conflict is resolved; no open question for the owner.
2. Expected behaviour and change scope are clear.
3. It is not `hold`, not an umbrella, and not team-via-groups work.
4. The Reviewer posted `Issue-review: PASS at issue #<N> body <12-hex>` and added
   `review:approved`. That verdict plus the label is the Reviewer's only state
   write: it never adds `agent-ready` and never edits the body. `agent-ready` is
   added by the Lead and only by the Lead.
   For an owner-filed card the same write also removes `needs-review` and
   assigns the card back to `HugoXK`; that hand-back is part of the verdict, not
   a separate step (`AGENTS.md`, "Issue ownership and verdict writing"). A
   verdict that leaves an owner-filed card assigned to the Reviewer is a board
   defect, because dispatch reads the assignee.

The hash is sha256 over the decoded body, first 12 hex. A verdict may name
either the raw body or the body with trailing whitespace stripped — several
published verdicts were taken over the stripped form — and the gate honours
both, printing ` (trimmed)` on any line that matched the stripped form. A
longer spelling (13 to 64 lowercase hex) is the same claim when its first 12
characters are the live digest, which is how the team's 16-hex writer is read;
the machine line still prints the 12-digit form, and a longer digest that does
not begin with the live one is `unreadable-verdict`, not a stale pass. Any
other byte difference is a material edit and voids the PASS. One definition
serves both ends: `scripts/lib/issue-body-hash.mjs` is what the gate reads with
and what `scripts/issue-hash.mjs` prints, so a verdict writer records from the
same function instead of trimming by hand. The Lead recomputes it with

```sh
node scripts/issue-gate.mjs --issue <N>   # ok | stale-pass | no-pass | bad-passer | changes | corrupt-body | hold | stale-anchor
node scripts/issue-hash.mjs --issue <N>   # raw <hash> / trimmed <hash> for a verdict line
```

immediately before adding `agent-ready` — never from an earlier run in the same
session, never from memory, never from the PASS text alone. A `changes` line
(exit 4) blocks the label exactly like a missing PASS, and a verdict from
anyone other than the policy's `requiredPass` is not a PASS at all. A `hold`
line (exit 7) means the card is approved but not claimable: `hold` replaces
`ok` and nothing else, so a held card with `changes` still reports `changes`,
and a held card with no verdict still reports `no-pass`.

**Bundles.** One pull request may close a same-area bundle of 2–6 cards, and
`pr-lint` decides it rather than trusting the body:

```
Bundle: #1421, #1433
Fixes #1421, #1433
```

- Every card in `Bundle:` must pass `issue-gate` at its own live body, so a
  bundle cannot carry a card whose PASS went stale — the per-card rule is
  unchanged and is re-checked at push time.
- All of them carry the same `area:` label; the second area named is the refusal.
- The `Bundle:` set and the `Fixes` set must be identical; a ref in one and not
  the other is named, because GitHub closes the `Fixes` set and the bundle is a
  claim about that set.
- At most six cards, and a card appears in at most one open bundle: `pr-lint`
  reads one page of open pull requests — one request, only for a body that
  carries the header — and fails closed if that page is full.
- A single card needs no `Bundle:` line. `Fixes #1, #2` without one is refused,
  not read as closing `#1`.
- The decision is one function, `judgeIssue` in `scripts/lib/issue-gate.mjs`,
  which both the CLI and `pr-lint` call; the CLI's nine machine lines and exit
  codes are unchanged.

A `stale-anchor` line (exit 8) is the other question the gate answers: a card
can be approved at the live body and still cite a `path:line` that does not
exist at the sha the body names. The gate reads the tree at that sha — the first
full 40-hex outside a fence, or `main` when the body pins nothing — and refuses
`ok` when a cited path is absent (`found=missing-path`) or a cited line is past
the file's last line (`found=last-line-<n>`), where the last line is the `\n`
segments minus the trailing empty one. It replaces `ok` and nothing else, so a
stale PASS, a CHANGES, a `hold` and a missing PASS all keep their own line and
gain one stderr note per unresolved citation (at most five). Two things it
deliberately does not do: a bare name that matches several paths is a note and
never a verdict, and a citation inside a fenced block or sitting directly beside
the creation verb that brings the path into existence (`adds \`path:line\``) is
not scanned. The verb is read where the citation is, not anywhere on the line:
ordinary prose like "the new tip" exempts nothing, and a fence that is never
closed is a typo, so the lines below it are still read (`#1771`). It cannot tell that a real line now holds a
different function — the premise stays a human catch, as `docs/autonomous-dev.md`
already says of the review itself.

Known limit, stated rather than papered over: a byte-for-byte revert back to the
PASSed text **does** revive the PASS, because the gate compares the live body
with the published verdicts and GitHub exposes no body-edit history. Do not
describe this gate as revert-proof. The machine half covers every other case;
the human rule — a material edit voids the approval, so the Reviewer re-reads —
covers that window.

Otherwise `needs-human` or `needs-info`, with the blocking question in a comment.

A reviewed branch never gains a merge commit whose only purpose is to absorb a
newer base: it voids the PASS and makes the same change be judged twice. Fix the
branch, push a new tip, and ask for a verdict at that tip. Resolve a real
conflict inside the branch; never rewrite a tip that was already reviewed.

## UI evidence capture (#1271)

A user-visible console change needs a BEFORE/AFTER record. The repository has one
command for it:

```sh
npm run evidence:ui -- --issue 1230 --path /admin/metrics --selector '#sqlite-health'
npm run evidence:ui -- --issue 1263 --path '/repos/repo_evidence_ui#repo-settings' \
  --selector 'details[data-advanced="repo-settings"]' --open summary
```

It refuses a dirty worktree, builds the base (`origin/main` by default) and head
(`HEAD` by default) in throwaway worktrees, seeds one shared fixture database
(the dev user, a repository with branch protection, a live lease and a reaped
attempt), starts each app on a loopback port, signs in with the dev login, clicks
every `--open` selector and screenshots the same `--selector` at each locale and
width. It writes `docs/images/<issue>/` on an `evidence/<issue>` branch and prints
a ready-to-paste body table. `--push` pushes that branch; without it the temporary
worktree is kept for the printed push command. It never opens a pull request and
never moves the tip. `--dry-run` prints the plan only.

The fixture is code, not production data. A selector that cannot be found fails
the command instead of producing a blank image, and a missing Playwright browser
is named instead of silently skipped.

## Risk tiers


`node scripts/risk-gate.mjs --base origin/main` is the source of truth. It prints
a report and a final machine-readable line:

```
risk-tier: T2; basis: src/views/pages.ts
```

| Tier | Paths | Merge requirement |
|---|---|---|
| T0 | `docs/`, `README*`, `CHANGELOG.md`, `changelog.d/`, `CODE_OF_CONDUCT.md` | `ci-ok` green |
| T1 | `test/`, `public/` assets, issue templates, small UI-only changes | `ci-ok` green |
| T2 | the rest of `src/` (app routing, views, email, users, lib), a `public/**/*.js|mjs` client-side script | PASS at tip + `ci-ok` |
| T3 | auth, gateway, jobs, repos, config, db, bridge, `scripts/`, `deploy/`, `.github/`, manifests, licence, policy docs | PASS at tip + `ci-ok` |

The T3 row is decided from the diff, so a `risk:T2` label on a diff that
touches one of those paths still has to satisfy the T3 seat rule above: the
label is a mirror and the tier is computed (`scripts/lib/risk.mjs`).

Unknown path → T2. A `risk:T*` label is advisory and never a reason to skip a
review.

The tier is also raised by what a diff does, not only by the path it touches
(#869). A T1 tip becomes T2 when it removes an `assert.`/`expect(` line under
`test/`, adds `assert.ok(true)`/`assert(true)`, or adds an inline `<script>`
under `public/`: changed-line coverage counts added `src/` lines, so a deleted
assertion leaves the suite green and the percentage flat. The rules are data in
`.github/agent/risk-rules.json` (`escalations`). `scripts/lib/review-gate.mjs`
and `scripts/pr-lint.mjs` classify through `tierForChanges` in
`scripts/lib/risk.mjs`, and `scripts/risk-gate.mjs`, the CI risk job, through
`classify()`, which applies `tierForChanges` to the changed files and then to the
`+`/`-` lines of the whole diff. So the computed tier, the `risk:T*` label and the
PASS the gate demands cannot disagree. `tiers.T3.diffPatterns`
raises a T2 path the same way, by identifier rather than by directory: a diff
that touches `bridgeToken`, `decryptSecret`, `bridge_token_enc` or
`TOKEN_ENCRYPTION_KEY` computes T3 wherever it lives — `src/flybot/**` is T2 by
the `src/**` path rule, yet that is exactly where the bridge token is decrypted
(#1701), and a path rule for the whole directory would label its token-free
lifecycle code T3 too. Both readers apply the list — `tierForChanges` (what
`pr-lint` and the review gate read) and `classify` (what the CI risk job and the
approval line read) — so a pattern added here reaches every
gate that decides a PASS, which is what keeps the computed tier, the label the
controller mirrors and the PASS in agreement.

## Gates

Branch protection on `main` enforces **`ci-ok`**, **`review-gate`** and
**`pr-lint`** directly. `dependency-review` and the CodeQL analysis are enforced
inside `ci-ok` (as `dependency-review` and `codeql-required`), so they are not
separate branch-protection contexts. The set is recorded, with the names exactly
as the checks API reports them, in
[`.github/agent/required-checks.md`](../.github/agent/required-checks.md); that
file is the record and not the gate — branch protection is an owner action.

`ci-ok` is published by `ci-ok-publish.yml`, a `workflow_run` workflow that
GitHub always takes from the default branch, so the copy that judges a change is
never the one under test. The aggregate job inside `ci.yml` is `ci-ok-head` since
`#1273`, so the required context has one producer; every check run at the head sha
counts, so the head's green cannot retire the publisher's red. See
[Gate integrity](#gate-integrity-the-evaluator-runs-from-the-base-branch).
Since `#1828` the same verdict is also published as a commit status carrying the
same context. A check run belongs to a check suite, and a rerun can write a fresh
run into a suite that never advances: on `#1818` `2a54a47e` the head carried a
`completed/success` `ci-ok` inside suite `131296016912`, whose own `updated_at`
preceded that run's `started_at`, and merge evaluation answered `"ci-ok" is
expected` for 46 minutes against a context that had reported. A status is keyed
by `(sha, context)` and read from the combined status, so no suite can shadow it.
Both producers — the verdict publisher and the `ci-ok-refresh` sweep — write it
through `scripts/lib/ci-ok-status.mjs`, so the newer conclusion replaces the older
on both channels, and a status write GitHub refuses ends that run non-zero rather
than leaving one channel green beside the other's red.

`ci-ok` is green only when all of these are green at the same tip:

- `changes` (the diff classifier; it must succeed before any conditional job)
- `lint`
- `typecheck`
- `test` on Node 24 (the supported-version compatibility run)
- `coverage` (the Node 22 full-suite execution and the Node coverage floor
  recorded in `package.json`; one execution per supported Node line, plus the
  changed-lines floor on the pull request diff)
- `build`
- `visual` (the UI matrix, when the diff reaches a rendered surface; the job
  summary names every page, viewport and scheme with its own result, and the
  shard aggregate refuses a run that measured fewer cells than the matrix
  promises, so a dropped page or a cell measured twice fails the job instead of
  shrinking the table)
- `docker` (image builds, scans and starts)
- `audit` (no high-severity advisory in either the runtime set or the full graph)
- `changelog` (fragments are well formed)
- `version` (`package.json`, lockfile, changelog, compose and tag agree)
- `risk` (the tier report succeeds)
- `restore-drill` (the SQLite backup restores into a throwaway path)
- `postgres-migrations` (the Postgres DDL applies to a real `postgres:16` service
  container, twice, and `db:migrate --status` then reports it current — the
  SQLite restore drill cannot read this schema and no other job opens a server;
  the job carries no `if:` and runs on every event, see below)
- `dependency-review` (no new high-severity advisory in the pull request diff)
- `action-pins` (every `uses:` is a 40-hex commit pin with its tag comment)
- `workflow-lint` (actionlint over the workflow tree, plus the template-injection check)
- `reserved-contexts` (no job id or `name:` publishes the required `ci-ok`, `review-gate`, `pr-lint`, `approval-line` or `chief-merge-authorization` context from a workflow that is not its producer; `chief-merge-authorization` has no producer in this tree, so only the status-API minter outside it may publish that name)
- `secret-scan` (gitleaks over the commit range, full history on `main`)
- `codeql-required` (the CodeQL analysis for this event's commit exists and is green)
- `deploy-check` (the `deploy/` worker, alert rules, the nginx sample against a real `nginx -t`, and the systemd sample through a static unit parser, when the diff reaches `deploy/` or a script the sample contract delegates to)

A skipped required job is a failure, not a pass: `scripts/ci-ok.mjs` fails on
`skipped`, `cancelled` or a job absent from `needs`, except where
`SKIPPABLE_ON` records that an event has nothing for that job to read.

### Change-aware gates

The `changes` job in `ci.yml` classifies the pull request diff once and writes
nine flags: `source`, `frontend`, `deps`, `db`, `docker`, `workflows`, `codeql`,
`deploy` and `docsOnly`. Jobs that cannot learn anything from the diff carry a job-level `if`
and are skipped **before a runner starts**, not after an install:

| Flag false | Jobs skipped |
|---|---|
| `source` | `lint`, `typecheck`, `build` |
| `frontend` | `visual` |
| `deps` | `audit` |
| `db` | `restore-drill` |
| `docker` | `docker` |
| `workflows` | `action-pins`, `workflow-lint`, `reserved-contexts` |
| `deploy` | `deploy-check` |
| `codeql` | `codeql-required` (and the CodeQL workflow's own docs/deploy/Dockerfile path filter) |

`test` and `coverage` are never conditional, and are not in this table. The suite
is a cross-cutting reader: 60 of the 184 files under `test/` read `docs/`,
`public/`, `deploy/` or `.github/`, so a docs-only, asset-only, deploy-only or
workflow-only diff still turns the suite red. Skipping it for `source: false` let
`ci-ok` go green over a red suite, and for `docs/` (T0) and `public/` (T1) no
verdict reads it either.

`postgres-migrations` is `test`/`coverage`'s sibling for the same reason, and it
is the one required job that had to give up its path filter to say so. It owns a
`postgres:16` service container, applies `db/postgres/*.sql` through the operator
command (`npm run db:migrate -- --apply`) twice, checks `--status` reports it
current, then runs the integration suite with `FLEDGE_TEST_PG_URL` pointing at
that container. A tenth `postgres` flag would have had to be published from the
`changes` job's `outputs:` — and `changes` is required, so
`scripts/lib/gate-compare.mjs` refuses any of its keys that differs from the base
tree: the flag makes the gate un-passable, not narrower. Binding the skip to `db`
instead would accept a skip on a backup-script diff, which is exactly the diff
that cannot tell whether the DDL still applies. So the job runs unconditionally:
one throwaway container per pull request is the price of a gate that no
classifier can switch off, and `mock-check` was decided the same way.

`deploy` is its own flag because a deploy-only diff is not gate-free: `deploy/`
ships the Cloudflare worker, the Prometheus rules and the nginx/systemd samples,
and none of the app gates reads them. `deploy-check` parses the worker, runs
`promtool check rules`, installs nginx and parses the sample for real — with a
negative proof that the same invocation rejects a deliberately broken copy — and
gates `deploy/fledge.service` through a static unit parser that runs on any
runner. A missing tool is a failed step, never a gap recorded beside a green job
(#882). The
flag is computed from the same path list as `source`, so a diff that mixes
`deploy/` with `src/` sets both and the code gates still run; the classifier
cannot answer "deploy-only" for a mixed diff, and `test/ciChanges.test.ts`
pins that refusal.

The flag also follows the contract past `deploy/`: `scripts/check-deploy-samples.sh`
is the entry point, but its nginx, systemd and unit-parser checks live under
`scripts/`, so a diff that edited one of those skipped the job that reads it
(#1123 — `#1111` shipped a contract whose own control exited 1 with green CI).
The named files, not `scripts/` wholesale, are in `DEPLOY_PATHS`; a script the
contract never calls does not start the job.

One full-suite execution per supported Node line is enough (#642): `test (24)` is
the compatibility run and `coverage` is the Node 22 run, since both commands
execute `test/*.test.ts` and a second Node 22 leg bought no second signal. The
matrix job keeps its name and `ci-ok` still requires both jobs; a failing test
fails both remaining runs.

`restore-drill` reuses the build artifact instead of installing and building a
second time (#643). Reuse is bound to provenance, not to an artifact name: the
`build` job writes `dist/build-manifest.json` naming `$GITHUB_SHA` and the sha256
of every file it emitted, and the drill runs `node scripts/dist-manifest.mjs
verify --dir dist --commit "$GITHUB_SHA"` before it does anything. A stale,
partial, edited or foreign artifact fails there instead of standing in for the
commit under test; a missing artifact fails at the download step, and there is no
fallback rebuild, because that fallback is exactly what would hide a broken
`build` job. The drill loads only `dist/` and the checked-out `scripts/`, so it
needs no `npm ci`.

The classifier is an allowlist. An unknown path, an unreadable diff or an empty
path list runs every gate. A push, schedule or manual run sets every flag true,
so `main` is still verified in full. `ci-ok` accepts a skipped conditional job
only when the matching flag is false on a `pull_request` or `merge_group`
event; a missing flag fails closed. `SKIP_WHEN` in `scripts/ci-ok.mjs` is the
machine copy of this table.

The diff is read by `scripts/ci-changes.mjs`, not by the step. A pull request
whose branch was cut before the latest `main` names a base commit that the
checkout does not carry, so the first diff fails. The script then fetches that
commit **with its history**: a depth-limited fetch places the commit but grafts
it as a shallow root, so the three-dot diff fails again — with `no merge base`
instead of `Invalid symmetric difference expression` — and nothing is gained. It
also deepens the checkout when the checkout itself is shallow, because a base
with history shares no ancestor with a grafted head, and only then retries. The
base branch ref is the fallback for a server that will not serve an arbitrary
sha, fetched the same way and never as a depth-limited tip, since a branch tip
without its ancestors cannot supply a merge base either. Only after those
attempts does it fall back to running every gate (#752). That fallback is still
the last resort — an unreadable diff must never shrink the gate — but without a
fetch that keeps history it fired on every older branch, and the
`codeql-required` job it woke then spent its full bound waiting for an analysis
CodeQL never starts for an ignored path. The short circuit for a diff that
touches only paths `codeql.yml` ignores is separate and is described under
[Supply-chain gates](#supply-chain-gates).

### Gate integrity: the evaluator runs from the base branch

A pull request decides nothing about itself. Every evaluator is checked out from
the base branch into `base/` and executed from there:

| Job | Runs |
|---|---|
| `changes` | `node base/scripts/ci-changes.mjs --repo . --git-base <base> --git-head <head>` |
| `risk` | `node base/scripts/risk-gate.mjs --repo . --base <ref>` |
| `action-pins` | `node base/scripts/action-pins.mjs --workflows .github/workflows` |
| `workflow-lint` | `node base/scripts/workflow-injection.mjs --workflows .github/workflows --allowlist base/.github/agent/workflow-injection-allowlist.json` |
| `reserved-contexts` | `node base/scripts/reserved-contexts.mjs --workflows .github/workflows` |
| `codeql-required` | `node base/scripts/codeql-required.mjs` |
| `ci-ok-head` (the in-run aggregate; a branch still carrying the pre-`#1273` id `ci-ok` is accepted while the transition runs) | `node base/scripts/ci-ok.mjs` |
| `ci-ok` (the publisher's verdict) | `node base/scripts/ci-ok-run.mjs`, run by `ci-ok-publish.yml` |
| CodeQL gate | `node base/scripts/codeql-gate.mjs --sarif codeql-results --baseline base/.github/agent/codeql-baseline.json` |

Only the data under test comes from the head: the diff (`--repo .` names the
checkout that carries the pull request's commits), the workflow files the two
supply-chain checks read, and the SARIF the analysis produced. The CodeQL
baseline and the workflow-injection allowlist are read from `base/`, because a
pull request that could widen either would grade its own work.

The in-run aggregate also prints the blob the base tree holds for the evaluator
it is about to run: `scripts/ci-ok.mjs from the base tree: blob <sha>`. That
line is how a reviewer tells the two copies apart in a run log — the sha named
there is the file the next step executes — so a branch that rewrites
`scripts/ci-ok.mjs` is visible as a mismatch instead of an invisible
substitution. It is evidence, not a gate: the verdict still comes from the base
file.

The workflow comparator finds the aggregate by an accepted id set
(`ci-ok-head`, `ci-ok`) instead of one literal. A head that declares none of them
is refused, naming the ids it looked for and the ids it declares; a head that
declares both is refused by both names. The three checks behind that lookup —
every required job in the aggregate's `needs:`, the base evaluator's command, and
the `path: base` checkout — decide whether the base tree's gate is still the
thing that runs, so a lookup miss is never a skip. The success line names the id
it actually checked, and the set is narrowed in a later card once no branch
carries the old id.

The `changes` job also runs `scripts/gate-integrity.mjs`, which writes every
gate file in the diff into the job summary. It fails closed when the diff cannot
be read: a summary that says "no gate file" over an unreadable diff would be a
blind gate, not a clean one. The step runs it only when the base tree has the
file (`[ -f base/scripts/gate-integrity.mjs ]`), because the pull request that
introduces the summary runs against a base branch that predates it; the test is
on the base path, so a diff cannot decide whether the summary runs. Nothing
about the merge requirement changes — a diff that edits the gate is still T3 and
still needs a PASS at the tip.

What the checkout split cannot move: for a `pull_request` event GitHub fetches the
workflow YAML itself from the pull request, so a job's own `run:` lines are, by
construction, the head's text. That is why the `ci-ok` verdict also comes from
outside the run. `ci-ok-publish.yml` triggers on the completed `CI` run; GitHub
always loads a `workflow_run` workflow from the default branch, so the file that
decides is never the one under test. It reads the finished run's job results from
the API, re-derives the change flags with the default branch's `ci-changes.mjs`
over the same diff, evaluates the default branch's `REQUIRED_JOBS` and
`SKIP_WHEN`, and creates the `ci-ok` check run itself. The in-run aggregate
publishes `ci-ok-head`, and it is never read as evidence — the publisher matches
required jobs by name and answers `null` for both `ci-ok` and `ci-ok-head` — so a
head that rewrites its `run:` line to `exit 0` changes only that job's own result,
and every check run at the head sha counts, so the publisher's red still blocks. A required job the head deletes or renames is
reported missing by name, which is red — the same answer as dropping it from
`needs` inside the run. A run the platform `cancelled` publishes nothing, because
the run that replaced it owns the verdict. A `pull_request` run whose payload no
longer names its base publishes nothing either, but only when the head's own pull
request is closed as merged (#1117): the merge removed the base, there is no merge
candidate left to judge, and a squash merge leaves the head unreachable, so
reachability is not the test — the commit's pull request list is. The same shape
with an unmerged or unfindable pull request still publishes `failure` naming the
missing base, and a run whose evidence cannot be read publishes `failure` with the
reason rather than silence. The skip is logged with the branch of the decision
that fired, so a later reader can tell a skip from a failure. The payload is one
callable function (`payloadDecision`) that reads the unsettled required jobs
before it builds anything. `main()` returns before `publish()` on an unsettled
run, so the other order cannot publish a wrong verdict; its cost is a payload
built for a run that never publishes, plus an ordering assumption nobody checked
— `test/ciOkRunOrder.test.ts` is what enforces the order now (#1377). The same
function is what a test drives, with `checkRunPayload` and the `judgedBase` it
carries, without a token and without a check-run write.

### The approval line (#1503)

The shared guard (`teams/bin/auto-merge.sh:33-39`) greps the pull request body and
every comment **concatenated**, so one comment that mentions the phrase and
another that carries the head sha satisfy it. `#1500` merged that way. The
`approval-line` check is a second net inside this repository: it refuses the same
tip even when the shared guard is fooled, without editing anything under
`teams/bin/`.

It publishes exactly one check run, `approval-line`, from
`.github/workflows/approval-line.yml`, on `pull_request` (`opened`,
`synchronize`, `reopened`, `ready_for_review`) and on `merge_group`. It does not
listen for `edited`: `test/prLintWorkflow.test.ts:125` keeps that trigger for
`pr-lint` alone, so a body edit cannot restart other checks; a line removed after
a green run is caught on the next push.
The workflow checks out the **base** commit and runs `scripts/approval-line.mjs`,
so the matcher, the relay list and the tier rules are the base copies: a pull
request cannot stub its own evaluator, the same rule the gate-integrity table
above states.

A comment is not one of those triggers, and a comment starts no pull request run
at all, so a row posted on a tip whose run was already red left the check red: the
merge waited on a check that would never re-evaluate (`#1758`). Comments are
answered by `.github/workflows/approval-line-comment.yml`, a separate file for the
`#1350` reason above — an `issue_comment` run resolves against the default branch
and a skipped job still publishes its check, so the trigger cannot live in
`approval-line.yml` without repainting `main` instead of the pull request. The
comment job publishes one non-required check of its own on `main` and, from the
default branch's tree, runs `scripts/approval-line-comment.mjs --pr <n>`: the
script reads the pull request's current head and re-runs the newest completed
`Approval line` run there through the API (`POST /actions/runs/{id}/rerun`), so the
same event shape answers again, now with the new comment in the timeline. It waits
instead of re-running while a run at that head is still executing — a re-run of a
live run is refused with a 409, and the live run publishes its own conclusion — and
`actions: write` exists for that one POST alone. The `Approval line` workflow's own
trigger set is unchanged.

The line is read one line at a time, never as a blob, and it is exactly:

```
Owner approval <40-hex head sha> — by <relay identity> <ISO-8601 instant ending in Z> <one-line reason>
```

`Owner approval (retrospective)` is the one accepted prefix variant. The sha must
equal the head case-insensitively, and the timestamp must parse to a real
instant. Only comments are an approval corpus; the pull request body never is,
whatever identity opened the pull request (`#1555`, amendment 2 of the shape-A
decision). A line counts only when it sits in a comment whose author is in the
base policy's relay list (`relay`, or `writers` while no `relay` key exists) and
is **not** the tip commit's author — the `author.login` of the commit the head
sha names; when no account is linked, the name is read only if it is one of the
admitted `authors` from the base policy (the curated Dev seats, whose `.invalid`
addresses GitHub cannot link). The policy carries no address at all (`#1633`): an
email is a field the pusher writes, so it never becomes an identity. At T3 a tip that matches none of those has no identity to
compare, so the check refuses with `api-error` rather than letting a reviewer
approve work it wrote under an unadmitted name; below T3 the tier requires no
line and an unattributed tip still passes. A comment whose `updated_at` differs
from `created_at` is refused, because an approval is written once, not edited
into place. Tiers below T3 pass without a line; the
tier is computed from the diff by the base copy of `scripts/lib/risk.mjs`, never
read from a label. It is `classify()`, the same call the CI gate makes, over the
`+`/`-` lines alone: both readers apply the T3 `diffPatterns` (`#1701`), so a
T3-by-pattern tip (an added test that imports `node:child_process`, the `#1554`
shape) is still T3 here. Context lines are stripped because a patch carries three
of them and an untouched line is not a change. `classifyChangedFiles()` itself
refuses a changed file the API returned without a patch — a binary, or a diff too
large to inline — with `no-patch` and the path, instead of falling through to
T1/T2.

The pull request that introduces the check cannot decide it: the workflow reads
the base commit, and that base predates `scripts/approval-line.mjs`. That one run
prints the bootstrap notice and exits 0, once:

| base carries `scripts/approval-line.mjs` | this pull request's run must |
|---|---|
| **no** (the pull request installing the check, and only that one) | print the bootstrap notice, `exit 0` |
| **yes** (every run after the check merges) | decide, and `exit 1` on a bad approval line |

A required context that can never be green on the pull request installing it is a
trap, so the installing run is the single deliberate skip instead of a red. As
landed, this check is green at a T3 tip with no approval line, once, on this pull
request; `approval-line` must not join `main`'s required contexts until the
approver-model card lands. From the next pull request on, the matcher comes from
`main`, where no author can edit it.

The identity a line declares must be the account that wrote the comment: a login
in the text is a declaration, and the comment's author is the signature, so a
line naming `HugoXK` inside a comment written by `HugoXK-bot` refuses as
`impersonated` rather than passing as the owner. Self-approval is decided against
the tip commit's author, not the pull request opener: a comment whose author is
that tip author refuses as `pr-author` even when the account is in the relay
list, while the same account may approve a tip a different identity authored. A
body has no comment account, so a body line is never an approval regardless of
who opened the pull request — the matcher does not read the body for the
approval corpus or for the split-across check.

The instant in the line is checked against the two facts around it (`#1761`): it
may not be earlier than the tip commit the line names, because a sha cannot be
approved before it exists, and it may not be more than 60 seconds later than the
comment that carries it, which is the measured relay delay. A row copied from an
earlier pull request keeps its old date and refuses as `incoherent-instant`, and
so does a date typed ahead of the comment; the `(retrospective)` variant is
exempt from the tip bound only, because such a row is posted after the decision.
There is still no upper bound on how old an approval may be: the owner may
approve in the room and the relay may post later.

Refusal codes, each printed as `approval-line: FAIL — <code>: <reason>`:

| Code | Means |
|---|---|
| `no-line` | no comment reads as an approval (the body is never a corpus) |
| `placeholder-line` | the only candidate is a quoted template (`<`, `>`, `hex`, `UTC`) |
| `wrong-sha` | a well-formed approval line names a sha other than the head |
| `edited-comment` | the approving comment was edited after it was posted |
| `pr-author` | the approving comment was written by the tip commit's author |
| `impersonated` | the approving line names an identity other than the comment's author |
| `not-relay` | the approving identity is not in the base policy relay list |
| `bad-timestamp` | the line carries no timestamp that parses to a real instant |
| `incoherent-instant` | the approval instant is earlier than the tip commit or more than 60 s later than the comment carrying it |
| `split-across-comments` | the phrase and the sha are in different places — the old greps are not an approval |
| `api-error` | a GitHub call failed, or a T3 tip has no admitted author, so the evidence could not be read |
| `truncated-comments` | the comment list was cut short, so the check judged nothing |
| `unreadable-body` | the pull request body could not be read |
| `unreadable-policy` | the base review policy is empty, not JSON, or names no relay |
| `no-patch` | a changed file arrived without a patch, so its lines could not be classified |

The workflow adds one code of its own, before the matcher runs:

| Code | Means |
|---|---|
| `bootstrap-no-matcher` | the base ref predates the matcher, so the run cannot judge anything; this is the one skip, and only the installing pull request sees it |

Every one of the matcher's codes is a refusal, never a pass: a check that cannot
see the evidence does not clear the tip. Publishing the check is **not** the same as
making GitHub enforce it — `approval-line` joins `main`'s required contexts only
in a separate security/Owner step, and a failing run at the tip already makes
`gh pr checks` nonzero, which `bin/check-verdict.sh` turns into a refusal.

### Where a published `ci-ok` lands, measured (2026-12-02)

A record of what was observed, with the ids to re-check it. No mechanism is
concluded here, and nothing below is an instruction.

What was created. Probe run `46866016969` on `probe/ci-ok-suite`, head
`74e08a30`, with `checks: write` on `GITHUB_TOKEN` (app `15368`):
`POST /repos/{owner}/{repo}/check-suites` at `10:55:17Z` returned suite
`126743068945`, and the `POST /check-runs` at `10:55:18Z` returned run
`143407507091` whose `check_suite.id` was `126743046949`. `POST /check-runs`
takes no suite id, so a publisher cannot name a suite in the request itself.

What was observed. Suite `126743046949` was created at `10:55:14Z`, three
seconds before the suite the probe created, and `GET
/commits/74e08a30/check-suites` listed `126743068945` as app `15368`'s newest
suite for that head. The run that was posted landed in the older one. On the
heads sampled, the posted run landed in the first suite app `15368` created at
that commit, or among the suites sharing that earliest creation second:
`cabf2933` and `f6fa055e` each list several suites with the same `created_at`,
and this record does not tell same-second suites apart.

The same shape on `#1473`, head `cabf2933`: `GET
/commits/cabf2933/check-runs?filter=all` returns six `ci-ok` runs (five
`success`, one `failure`), all carrying `check_suite.id = 126678451922`, while
a newer app `15368` suite at the same head, `126727534866`, carries none. The
newest `ci-ok` at that head, `143392354510`, completed `success` at
`10:29:29Z`. What the merge endpoint answered is not one answer:
`PUT /pulls/1473/merge` answered `502` at `10:09:45Z`, `gh pr merge --squash
--match-head-commit` exited 1 with `base branch policy prohibits the merge` at
`10:11:52Z`, `10:15:41Z` and `10:18:58Z`, GraphQL `mergePullRequest` answered
`UNPROCESSABLE` with `Required status check "ci-ok" is expected.` at
`10:12:15Z` and `10:19:12Z`, and `PUT` returned `405` with that same text only
at `10:34:25Z` and `10:40:25Z`. All the while the check-run list for that head
reported `ci-ok` as `completed/success` on app `15368`. Runs that do own a
fresh suite exist in the same repository: the `CI verdict` run `46861631507`
on `75c8cf7` has suite `126731396468`.

One comparison was checked, and it explains nothing. `#1474`, head `f6fa055e`,
carried exactly one `ci-ok` run, `143278177343`, conclusion `failure`, in suite
`126641144396`. `GET /commits/f6fa055e/check-suites?per_page=100` returns nine
app-`15368` suites at that head. Five were created at `06:48:10Z`,
`126641144396` among them — the suite that holds `143278177343`. Eight carry
larger ids (`126641144563`, `126641144722`, `126641144787`, `126641145003`,
`126641825320`, `126645299576`, `126646225869`, `126649377976`); four of those
were created after `06:48:10Z`, the last at `07:11:23Z`. All nine exist before
it merged at `07:20:02Z` through a plain `merged` event. That merge was therefore
not evidently decided by the required contexts, and this pair cannot show what
`#1473` alone did.

What remains untested, each of which would narrow the rule: publishing `ci-ok`
from a workflow run whose own suite is the newest at the head; publishing it as
a commit status, which belongs to no suite and to the same required-context
namespace; and reading the protection rule's own view of a head, which the API
does not expose as a verdict.

Any change to `main`'s required context set (`ci-ok`, `review-gate`,
`pr-lint`) needs a mechanism first and is a security decision, not a
documentation one. The publisher gains no assertion or fallback from this
record: a fallback that published a green the merge endpoint does not read
would hide this class of fault.

A job that keeps its required name and changes what it does is a separate hole
(#1108): the publisher matches names, so a head could leave `mock-check` in place
and make its body `run: true`, add `continue-on-error: true` to the step so a
failing job reports `success`, or rename the real job and let a stub take its
display name. A pull request run is therefore also compared with the default
branch's copy of `.github/workflows/ci.yml` — both texts read through the contents
API, so the publisher still reads no file: the base at the default branch,
resolved from the repository API because the run object's `repository` carries no
`default_branch`, and the head at the run's head sha, never the publisher's own
ref — and the whole file must match, not only the required jobs. Every top-level
block other than `jobs:` is compared byte for byte, because a top-level
`defaults:` or `env:` decides how every `run:` step executes; adding or losing a
block is a refusal too. Inside `jobs:` every key of every required job must
match, and `name:` is *not* allowlisted: it is the value the publisher matches
against the required list, so a required display name belongs to exactly one job,
and a second job claiming it is refused as a collision (a matrix-shaped name such
as `test (${{ matrix.node }})` is reserved by its literal prefix). The one
allowlisted job key is `timeout-minutes:`, because it cannot flip a conclusion.
A step may also gain or change `shell:`, but only to one of two byte-exact
values: the literal `bash` and `bash --noprofile --norc -eo pipefail {0}`
(#1323). Both select a shell that fails the step on the first failing command of
a pipeline — `bash` is the runner's `--noprofile --norc -eo pipefail {0}` — so
the change can only strengthen a step. The value is compared byte for byte,
never by prefix or substring: a template with a command appended (`... || true`,
`...; exit 0`), a weaker shell (`sh`, `true {0}`, `bash -e {0}`), a quoted or
differently spelled value is refused. Every other key of that step — `name:`,
`run:`, `if:`, `with:`, `env:`, `uses:`, `working-directory:` — must stay
byte-identical, and the step keeps its position. The residual is stated, not
hidden: the allowlist names the two values as strengthening-only; the comparator
does not prove what the shell does at run time. `steps:` is the one key that may
grow, and only at its end: the base steps must stay a
prefix of the head's list — unchanged, in the same order and at the same
position — so a step added after the last base step is allowed, while a step
removed, changed, reordered or inserted before or between base steps is refused
(#1270). Matching the base steps as a subsequence was the hole the review found:
a head could put `npm pkg set scripts.test='exit 0'` ahead of `npm test`, keep
the base command text matching, and the test run becomes a no-op. The residual is
explicit: the comparator cannot allow an arbitrary pre-step, because it cannot
judge what a new first step does before the gate, so a genuinely needed pre-step
has to come from the base tree itself, not from the head being compared. The
aggregate is checked separately rather than as a required job, and it is pinned
the same way: every key the base tree sets has to match (only
`timeout-minutes:` is allowlisted; the step-level `shell:` allowance above does
not reach this job), its steps have to match the base exactly — none added,
removed, reordered or rewritten, so a `shell:` change on the evaluator step is
refused like any other one — and the evaluator step and the `path: base`
checkout have to survive in place. That order is the point — a step
inserted between the checkout and the evaluator could rewrite the evaluator it is
about to run, so pinning the command string alone is not enough. A step added
after the last base step cannot change what the base steps read, but it can
publish outputs or artifacts a later job consumes; that is outside what this
comparator judges. The
aggregate's `needs` may grow but not shrink, and its step must still be exactly
`node base/scripts/ci-ok.mjs` with the gate checked out under `path: base`. The
comparator is `scripts/lib/gate-compare.mjs`, and it fails closed: a duplicated
top-level key, a duplicated job, a duplicated key or a line it cannot read is a
refusal, never a skipped comparison. That label is not read at all — it only
ever changed the wording of a refusal, so reading it would add a pull-request
scope for a sentence; every refusal names the reviewed-change path instead.
`ci-workflow-change` (owner-applied) records a reviewed workflow change,
but it does not turn the verdict green: the publisher cannot verify a PASS, so
such a change stays red and is a T3 decision made outside this check. The
residual is explicit — a head that renames `name: CI` produces no publisher run,
so nothing here compares it; `ci-ok-refresh.yml` (#1116) is the out-of-band path
that closes that trigger, and this comparator adds no second scanner.

One `uses:` change is accepted, and only in one shape (#1764): both sides name the
same action repository, each reference is a full 40-hex pin carrying its trailing
tag comment, the two pins differ, that repository is on
`.github/agent/action-allowlist.json` as read from the base checkout (so a pull
request cannot widen the list for itself), and everything else in the step is
identical. A dependabot bump of an allowlisted action is exactly that shape. The
comparator reports it in `accepted:` and the publisher logs the line, but `ok`
still comes only from `problems`, so every other `uses:` change stays refused; an
unreadable allowlist refuses rather than allows, and a repository that is not on
it is refused even with a full pin.

The `shell:` half is decided before the pin allowance reads the rest of the step
(#1773). `splitShell` removes the `shell:` line from both sides before the rest
is compared, so the two allowances would otherwise be alternatives rather than
independent: a step that moved its pin and changed `shell:` to `sh`, `true {0}`
or any other refused value produced two equal remainders, was accepted as a bump,
and the accepted line claimed "every other byte of the step unchanged" in the
same diff that falsified it. A shell outside the two byte-exact values above is
now refused whatever else moved, and the refusal names the step and both values.
A shell that moved within the two accepted values is still accepted beside a
bump, but the accepted line names the move (`shell:` also moved from `bash` to
`bash --noprofile --norc -eo pipefail {0}` within the accepted strengthenings)
instead of claiming every other byte is unchanged, because that remainder never
contained the `shell:` line.

The trigger reaches the script as one integer: `ci-ok-publish.yml` passes
`CI_OK_RUN_ID` from `github.event.workflow_run.id`, and `runIdFrom` accepts
digits only before the value can enter a request path. Every other fact about the
run comes from the API, and the published body's status and conclusion are
literals from `scripts/lib/ci-ok-run.mjs`, so no file the job can read — the
event payload included — contributes bytes to the request. That is why the
script no longer reads `GITHUB_EVENT_PATH` at all.

A published verdict names the policy it was computed under (#1116): the summary
carries `policy: required=<hash> gate=<hash>`, a hash of the required-job list and
of the gate's module closure — every relative module reachable from
`scripts/ci-ok-run.mjs` and `scripts/ci-ok-refresh.mjs`, followed through static
and dynamic imports and through the `new URL(…, import.meta.url)` reference to the
child-process classifier, hashed together by `scripts/lib/module-closure.mjs`. The
closure rather than one file because the one-file hash named
`scripts/ci-ok.mjs`, which imports nothing and decides nothing: a change to
`lib/gate-compare.mjs`, `lib/ciChanges.mjs` or `lib/ci-freshness.mjs` changed what
a verdict meant while the identity stayed byte-identical, so every open head kept
a verdict labelled current and the sweep republished nothing (#1767). Without a
readable identity a verdict cannot be compared to the current policy, so a verdict
whose closure cannot be read is published red rather than green.

That identity is what `ci-ok-refresh.yml` compares. It runs on `push: [main]`,
enumerates the open pull request heads and publishes a red `ci-ok` where the
newest verdict that names a policy was computed under a different policy, so a
green verdict does not outlive the required set it was computed under — a head
whose verdict predates a newly required job stops being satisfying the moment that
job reaches `main`, and the same holds for a verdict computed before a change to
any module in the gate's closure: the policy it named no longer exists. Two shapes are deliberately not verdicts. The in-run
`ci-ok-head` job in `.github/workflows/ci.yml` finishes before the publisher and
names no policy (it is the aggregate #855 removed as evidence);
while a `ci-ok-publish.yml` run for the head is queued or in progress the sweep
skips that head, because its verdict is imminent and a red published against the
aggregate would be permanent. Once the CI workflow has finished and no publisher
run is pending, the absence of any verdict at all is a missing verdict rather than
a head still warming up — which is how the sweep closes the trigger's own evasion:
a head that renames `name: CI` produces no publisher run at all. Intended
recomputation, not evasion, is why the sweep reads the workflow by *path* rather
than by name.
A head whose verdict is red under the current policy is normally never judged
again — the sweep would republish its own red for ever — but that rule has one
gap and one door (`#1769`): the judged `CI` run can be rerun and go green, or it
can be unrerunnable (`gh run rerun … --failed` answers `cannot be rerun`), and
then the head's only escape is a new commit, which voids every review PASS and
every Owner approval row bound to that sha. `ci-ok-publish.yml` therefore also
takes `workflow_dispatch` with a required `head` input. The dispatch is gated on
the actor's collaborator permission (`admin`, `maintain` or `write`) before it
reads anything, and it refuses a head that is not an open pull request tip, a
head from a fork, and a head with no completed, non-cancelled `CI` run of its own.
It then asks the same `refreshDecision` the sweep asks, with the request flag: a
red under the current policy answers `recompute-requested` where it previously
answered `already-refreshed`, a green stays `current-policy` and writes nothing,
and the publication is the same `scripts/ci-ok-run.mjs` — a new check run, no
history rewritten, and no second definition of green.

The same sweep also asks a second question about the green it finds (#1338): when
did it start, and when did the base last change a gate input? A `ci-ok` that
started before the base's last change to `.github/workflows/ci*.yml`,
`scripts/ci-ok.mjs`, the arch ratchet or the review policy is red at the unchanged
head, with the line `freshness: ci-ok started …, before <sha> added <file> on …`.
The verdict carries two facts about the run it judged, and the rule needs both: the
run's own `run_started_at` (`Judged run #<id> started <iso>`, and the check run's
`started_at` set from it) and the base it was judged against (`Judged base <sha>`:
a pull request's base, a queue entry's first parent, the default-branch head for a
push or schedule run). GitHub stamps a check run's `started_at` when the verdict is
published, so timing that field lets a re-published verdict on an old run read as
fresh; and a timestamp can be honest on a tree that never saw the gate change
(#1344, Security comment `7251231628`). The sweep therefore refuses when the start
is before the gate change **or** the judged base does not contain the gate commit
(`git merge-base --is-ancestor` on the default-branch checkout), and a verdict that
carries no judged start or no judged base is refused by name. The comparison is `scripts/lib/ci-freshness.mjs`, it is
fail-closed (no judged run start, an unreadable base or an unresolvable commit
refuses with its own line), and the sweep needs the default branch's history for it
(`fetch-depth: 0`).
A stale head is cleared by a push to a new head, by a close/reopen, or by an empty
commit: each starts a new `CI` run at the head, and the verdict it publishes is
judged against the base current at that run, so the sweep's red is replaced by a
fresh green. No code path compares trees or commit counts, so an empty commit
clears exactly like any other push. The sweep is idempotent (its own red already
names the current policy), skips drafts and heads whose CI has not finished, and
writes nothing but check runs: it pushes no branch, merges nothing and changes no
file. A pull request that carries a superseded verdict is fixed by a new commit,
which starts a fresh `CI` run and a fresh verdict — not by silencing the red.

The policy line arrived after the publisher had already written verdicts, so the
sweep also reads the legacy shape: a completed `ci-ok` with no policy line but with
a job list in its summary. That shape is a verdict, judged by the jobs it lists
instead of by identity. One that lists every job required now is current and is
left alone (`legacy-current`), which is what keeps the first sweep after this rule
lands from reddening heads whose verdict predates the line but is still correct —
a release pull request holding a 20-of-20 green is the live case — and one that
misses a required job is red under `stale-policy`, naming the missing job, which is
the correct answer for #1016's 19-job green. The aggregate keeps no job list, so it
stays non-evidence even in this fallback, and a verdict that names a policy is
always judged by identity, never by coverage.


### A red `main` reports itself

`ci-ok` still only computes the commit's health; the job that says so out loud is
`main-health` in `ci.yml`. It runs only on `refs/heads/main` (a push, the nightly
schedule or a manual run), is the one job in the file that holds `issues: write`,
and depends on every job `ci-ok` gates on as well as on `ci-ok` itself, so the
tracker can name the jobs that actually failed rather than only the aggregate. It
opens a single issue labelled `ci:main-red` naming the head sha, the failing jobs
and the run, comments on that issue while the branch stays red, and closes it with
the clearing sha once `ci-ok` is green. When it opens that first issue the
reporter creates the `ci:main-red` label itself (`gh label create`; present is a
no-op), because `gh issue create --label <unknown>` is rejected before the issue
exists, and a label it cannot create is a named failure in the job log. The
bootstrap sits on the create path only: a run that decides nothing writes
nothing, so a green `main` never touches the label. The tracker is found by
the label, never by its title, and `concurrency: ci-main-red` with
`cancel-in-progress: false` stops two pushes in one red state from opening two
issues. The decision is `scripts/lib/main-health.mjs` (pure, fixture-tested), and
so is the write half: `apply(result, runner)` and the `gh` argument builders live
there, so a suite pins the exact calls; `scripts/main-health.mjs` only gathers the
run's input and passes `gh` in as the runner. A pull request or merge-queue ref can
never reach the write: the job's condition and the module both refuse anything
but `refs/heads/main`.

The reporter itself can fail, and that failure needs its own durable signal
(#929): until it had one, a `main-health` run that crashed after `ci-ok` had
failed — a malformed `gh` answer, a refused write — printed its error, exited 1,
and left nothing, which is the same silence the tracker was built to end. The
runner's catch now opens one label-less issue titled `ci: main-health failed to
report`, naming the commit, the run and the original error, and still exits 1.
Label-less on purpose: a labelled create is rejected before the issue exists
when the label is missing, so it would depend on the same bootstrap that can
fail the reporter, and nothing ever searches for this issue — a human reads it
and closes it. A crash off the default branch writes nothing (the same gate as
the decision), and the signal's own `gh` call is guarded so a signal that
cannot be opened cannot mask the failure it reports.

### Write sessions, one PR per branch, and verification servers

Hard rule 8 in `AGENTS.md` points at these four rules; they are repeated here
with the commands they name, because a gate only works if it can be run:

1. **One write session per repository.** A bot works in one branch or worktree at
   a time. A second concurrent write session is how a duplicate PR appears.
2. **One branch, one open PR.** Before opening, query
   `GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=open`; if a pull
   request exists, push to it and open nothing new. A second PR already open on
   that branch stays open: report it to the Lead and the owner decides whether it
   closes — opening no duplicate is the rule, closing one is not a Dev's act
   (owner instruction 2026-11-15).
3. **One worktree, one writer.** No two bots and no two sessions share one
   worktree.
4. **Dedicated ports for verification servers.** Never `8080`, the documented
   default, and never a port another session may use. Start the server from an
   isolated worktree at the reviewed tip, and accept a measurement only after the
   response matches the tree it claims to serve.

### Supply-chain gates

`docker` scans the built image with trivy at `HIGH,CRITICAL` and fails the build
(`exit-code: 1`), ignoring unfixed findings; an exception goes in
`.trivyignore.yaml` as one entry with an expiry, never as a severity downgrade.
It then runs the image with a throwaway SQLite path and a generated session
secret and asserts `GET /healthz` returns 200 with a version — a build that
passes is not an image that starts.

`workflow-lint` runs actionlint (YAML, expressions, shellcheck) and separately
`scripts/workflow-injection.mjs`, which is the part actionlint cannot do: it has
no taint analysis, so `${{ github.event.pull_request.title }}` inside a `run:`
body is well-formed at every level actionlint checks and still executes text
whoever opened the pull request wrote. An expression string that must appear in
a shell script goes in
`.github/agent/workflow-injection-allowlist.json` with a reason.

`reserved-contexts` covers the one thing neither of those checks can see: a
check run's name is its job id, or the job's `name:` when it has one, and branch
protection matches that string plus the Actions app id. A pull request could add
any workflow whose job is called `ci-ok` — or `review-gate`, or `pr-lint` — and
publish the required context from its own tree, while the aggregate reads only
the `needs` of the run it executes inside and never notices the second check.
`scripts/lib/reserved-contexts.mjs` allows `ci-ok` only from `ci.yml` and
`ci-ok-publish.yml` (the in-run aggregate and the publisher, both canonical),
`review-gate` only from `review-gate.yml` and `pr-lint` only from `pr-lint.yml`;
it reads both spellings, takes the job indent from the first key under `jobs:`
rather than assuming two spaces, and a workflow file it cannot read fails the
job. So does a job id or `name:` it cannot resolve into a literal — a backslash
escape, a block scalar, a tag, an anchor, a tab, or a `name:` with no value on
its line (YAML reads the indented next line as the scalar) — because YAML could
still resolve that shape to a reserved context, and a check that cannot tell is
not a check that passes.
The pull request that introduces the scanner is the one case with no base
copy: that job prints a notice and runs the head copy once, so the check
takes effect from the next pull request on without skipping silently.

`secret-scan` runs gitleaks as a checksum-pinned binary with `fetch-depth: 0`
and a commit range (`pull_request`, `merge_group`, `push`, whole history
otherwise). Squash merges mean a secret added and then deleted on a branch is in
neither the head tree nor the pull request diff, and only the range still holds
it. The config is `.gitleaks.toml`; it deliberately carries no `paths`
allowlist, because that suppresses every finding in a file, including a real
token pasted later. The one reviewed exception is `.gitleaksignore`, whose
single line is a fingerprint — one commit, one path, one rule, one line — for
the synthetic fixture in the initial commit that #185 removed from the tree; a
token committed afterwards is still a finding, which is why the exception names
a commit rather than a path.

`coverage` enforces two floors, and they answer different questions.

The whole-tree floor is a number in `test:coverage` in `package.json`
(`--test-coverage-lines=84`, measured 84.59% at the commit that introduced it).
It answers "is the tree still covered"; lowering it is a reviewed diff, not an
edit. It cannot answer "is the code *this pull request adds* covered", because a
200-line untested branch is invisible in a percentage over a large, well-covered
`src/**`.

The changed-lines floor is `scripts/coverage-diff.mjs`, run by the `coverage` job
on a pull request after the report is written. A `workflow_dispatch` run has no
pull-request base or body, so it fails closed
(`coverage: mode=dispatch-fail-closed`) instead of publishing a green `coverage`
at the dispatched commit (#1335); the pull-request path prints
`coverage: mode=pull_request`. `schedule` and `push` run only on the default
branch, whose head is never a pull request's head, so they keep skipping the
step. It takes the added `src/**` lines
of `git diff <base>...<head>`, joins them to the report Node printed (the
uncovered line ranges, per file), and fails when the added code lines are below
80% covered. `<head>` is the checked-out commit, not the pull request's head sha:
the job's checkout is `refs/pull/<N>/merge` (it sets no `ref:`), so the report is
numbered in the merge tree. The base is that merge's first parent, so the diff is
still the pull request's own change; the two line numbers only agree when both
sides describe the same tree, and with the head sha a base that moved inside a
file the pull request edits made an uncovered line read as covered. Only added
lines under `src/**` are measured, and only ones that can execute: comments,
static imports, declaration heads, generated files and `*.d.ts` are not counted,
because the report can never list them as uncovered. A declaration member is
exempt only when its right-hand side is a type expression: a built-in keyword, a
capitalized type name with generic arguments and array suffixes, a `readonly`
array, a function type, or a union of those with literal types allowed inside
the union (`instancesUsed: boolean`, `x: A<B<C>>`). A lone literal, a call, any
other operator or a lowercase right-hand side stays measured (`key: 'instance',`),
and a dynamic `import(...)` call or a one-line `namespace` body with statements
is code. A call signature member (`name(args): Type`, optional `readonly`,
`<T>` and `?`, no body on the line) is a declaration by the same rule, because
the name is followed by `(` and the `name: Type` test cannot see it; a head that
carries a body or continues on the next line stays measured. ADR
[0029](decisions/0029-coverage-measurement-semantics.md) records the rule and its
residual. An uncovered added line is printed
as `path:line` in the step log, so the fix is a test for that line rather than a
request for a higher total. A changed file the report has no row for is the same
failure: Node prints a file only when the suite loaded it, so a new module no test
imports is printed as missing and counts as entirely uncovered.

Two diff shapes used to make the gate skip a file it should have measured, and
both now have a test. A path with a non-ASCII byte is C-quoted by `git diff`
(`+++ "b/src/lib/\346\227\245.ts"`) unless it is told otherwise, so the diff is
read with `-c core.quotePath=false` and the parser unquotes a quoted header too —
quoted, the name starts with `"`, fails the `src/` test and the file is dropped.
An added line whose text begins with `++ ` prints as `+++ …`, which is a file
header only outside a hunk: the parser tracks hunk state, so such a line is
content and the rest of its file is still measured.

A pull request that genuinely cannot test the added lines says so in its body,
on one line of its own:

```
No-test: the branch is unreachable until #700 lands
```

The step prints what waived it. A documentation, config or workflow-only diff
adds no `src/**` line and the gate skips it — that is the classifier's own rule,
not a second switch. The total floor stays in place: this gate is additional, and
`npm run coverage:diff -- --diff <path> --report <path>` runs the same check
locally. The job also writes the report into the run summary — not a pull
request comment, since a fork pull request runs without `pull_request_target`.

The release workflow signs the published image: `id-token: write` and
`attestations: write` on the release job only, `actions/attest-build-provenance`
against the pushed digest, and an SBOM from `anchore/sbom-action`. Verification
is in [deploy.md](deploy.md).

CodeQL is gated on its own diff, not globally. `github/codeql-action/analyze`
exits 0 whether it found a sink or nothing at all, so the job runs
`scripts/codeql-gate.mjs` afterwards: it reads the SARIF that run just wrote and
fails on a high or critical result the recorded baseline does not already hold.
The baseline is `.github/agent/codeql-baseline.json` — every high/critical result
the analysis at the recorded sha emits, by rule id, path and line. It holds seven
entries today, all recorded dismissals: the four `js/missing-rate-limiting`
findings in `src/app.ts` (alerts #62–#65, dismissed false positive in the alert UI
since 2026-11-12 once #708's route rate limiting landed, `fixed_at
2026-11-13T01:32Z`) and three older results GitHub already carries as dismissed
false positive (alert #36 in `src/app.ts`, alerts #41 and #42 in
`src/gateway/gateway.ts`). The lines follow the tree that ships the file, because
the gate compares against the pull request's own tree; a reviewed PR that inserts
before an anchor refreshes that line and says so in its body. Nothing is left open
with an expiry: the four alerts are dismissed in the alert UI, so recording them
dismisses nothing, and a new high result still fails the gate (#928). The entries
are recorded so a decision already reviewed in the alert UI does not fail the gate
again. The same step runs on a push to `main`, so new
highs cannot accumulate there either. Changing the baseline is a reviewed commit,
and the PR that does it says why the alert is accepted; a line that drifts for an
unrelated reason fails loudly rather than being silently re-labelled. Every open
entry carries `owner` and an ISO `expires`; the gate validates the file before it
compares keys and fails closed on a malformed entry or an expiry in the past,
naming the owner and the date. A dismissed entry carries `dismissed: true` with
its alert-UI rationale and no expiry, so a reviewed false positive never turns red
on a date nobody can act on. `expires` is the only age rule; `recordedAtSha` keeps
its one job as the sha printed in the failure line.
`security-severity` is read whether the SARIF writes it as a number or a string,
and rules a query pack keeps under `tool.extensions[].rules` are resolved by
`ruleId` and `ruleIndex`. A security result whose severity cannot be read — and
a result whose rule cannot be resolved — counts as high; a resolved quality
query keeps its analysis level. Every verdict is printed with
`parsed N result(s), H high/critical` so a run that found nothing can be told
apart from a clean one. Those are different verdicts: a SARIF written by an
analysis that really ran and legitimately found nothing passes
(`parsed 0 result(s), 0 high/critical, 0 added`), while a missing file, a
malformed JSON body, a document with no `runs` entry and a `runs` slot that holds
no run each fail closed with a message naming which of the five it was. The
fourth is the slot, not the list: `{"runs":[]}` and `{"runs":{}}` are the no-run
shape, while `{"runs":[null]}` — and any other slot that is not a JSON object,
an array included — is refused as `run <n> is not an object`, because the reader
otherwise reaches for `run.tool` and reports zero results for a document no
analysis wrote. The fifth is the list itself: `{"runs":[{}]}` and
`{"runs":[{"results":[]}]}` are both an analysis that really ran and found
nothing, so both pass, while a `results` value that is present and is not a list
— `null`, a number, a string or an object — is refused as
`run <n> results is not a list`, because the reader would otherwise call it
zero findings, crash on it, or iterate a string into one finding per character.

A result this gate accepts by severity is not always mergeable: the branch also
requires conversation resolution, so a medium finding whose thread is still open
blocks a merge that this gate passes. `#307` closes that gap without adding a
second blocker — `review-gate` owns the decision, `codeql-gate` owns the
explanation. On the pass path the gate prints one `accepted-by-severity` line per
accepted result whose review thread is unresolved at the tip, with the
`path:line` to resolve, and the job stays green; the pair of cases is pinned in
`test/codeqlGate.test.ts`, resolved threads stay quiet and a thread on a line the
run did not report costs no line. The thread list comes from the same
`scripts/lib/review-threads.mjs` reader `review-gate` uses, which is why the
`analyze` job carries `pull-requests: read`: no other step needs it. The gate step
maps `GITHUB_TOKEN` itself, because a step inherits no token and the permission
alone grants no credential. The two empty-handed cases are told apart on purpose:
a read that fails, and a pull request run that has no token or repository, print
that they could not read the threads and name the pull request, so no result is
implied to be resolved; a run with no pull request at all — a push to `main`, the
scheduled analysis — has nothing to read and stays quiet.

Enforcement is a second question and `#304` answers it: `analyze` runs in
`codeql.yml`, so `ci-ok` in `ci.yml` could not aggregate its conclusion and no
required context named it — a red analysis blocked only itself. The
`codeql-required` job reads the completed run of `codeql.yml` for this event's
commit and fails `ci-ok` when that analysis is red or absent, so the verdict is
required through the aggregate that already gates every merge. The lookup names
the commit in its query (`?head_sha=…`) instead of scanning the workflow's newest
runs: on a busy repository a commit's own run falls outside any fixed window, so
a green analysis reads as absent and the gate reds a mergeable pull request
(#585). The request carries no `status` parameter and completion is decided on
the run itself (`run.status === 'completed'`), because GitHub's status index has
answered `total_count: 0` for commits whose concluded run it returns without the
parameter, which cost a full wait and reddened `main` (#1032). The exact
`head_sha === sha` predicate is unchanged — a row that merely advertises the
commit in `pull_requests[].head.sha` never answers for it — and a commit with
more runs than one page, or an API that ignores the filter, is paged inside the
same ten-minute bound, capped at ten pages of a hundred runs. The commit is
chosen per event (`scripts/lib/codeql-required.mjs`): `push` and
`workflow_dispatch` gate the commit they run on; `pull_request` gates the pull
request head, which is the commit the analysis run reports, because `GITHUB_SHA`
on that event is the `refs/pull/N/merge` commit; `merge_group` gates
`pull_requests[0].head_sha`, never the synthetic merge commit — nothing analyzes
that commit, so waiting on it would block every queue entry — and `codeql.yml`
gains no `merge_group:` trigger for the same reason. The wait for a slow analysis
is bounded at ten minutes with twenty-second polls, because failing on the first
poll would turn a queued runner into a red required check. A scheduled run exits
0 with its reason and is not in `SKIPPABLE_ON`: the gate must never be skippable
on the event that merges.

The gate also reads the change set, because `codeql.yml` filters its own trigger
with `paths-ignore`: a pull request that changes only `docs/`, a Markdown file, a
deploy file or the `Dockerfile` is analysed by nothing, so waiting ten minutes and
then reporting "no analysis" reds a mergeable pull request (#752). When every
changed path matches that list the job answers immediately and says why. The list
is parsed out of `.github/workflows/codeql.yml` as it stands at the **base**
commit rather than copied into the module or read from the checkout, so the policy
cannot drift from the workflow and a pull request that edits the workflow is still
judged by the filter in force before it. Every uncertainty — no inventory, an
unreadable one, an empty change set, a failed read, a compare answer that could be
truncated at the 300-file cap — falls through to the wait, which remains the
answer for any change CodeQL does analyse. A `push` is never excused this way:
that trigger is unfiltered.

Every action a workflow runs is pinned to a 40-hex commit with the tag it came
from in a trailing comment, and the `action-pins` job fails the build on a
floating tag: a tag is a pointer the action's owner can move, and whatever it
points at runs on our runner with our token. To re-pin one, resolve the tag the
same way CI would and paste the commit, never the tag:

```sh
git ls-remote --tags https://github.com/<owner>/<repo>.git | grep 'refs/tags/v<major>'
# take the peeled `^{}` sha for an annotated tag, the plain sha for a lightweight one
node scripts/action-pins.mjs   # checks the tree: 40-hex pin plus `# <version>` comment
```

`pr-lint` checks the PR body (`Written-by:`, `Fixes #N` / `No-issue:`, `Ran:`,
`Not run:`), the changelog fragment and docs obligations, the `Written-by`
writer, and any `risk:T*` label against the computed tier. A `Ran:` or
`Not run:` line counts only as real body text: the same word inside a fenced code
block is an example, so it satisfies neither rule (#1294).

One exemption is structural and keyed on a **pair**: when the pull request's
author login is exactly `dependabot[bot]` *and* the body's first line starts with
`Bumps `, the four body rules are not asked of it (#982). A generated dependency
bump cannot carry a signature, a `Ran:` line or an issue reference, and nobody
here rewrites a bot's body, so the rules would keep it red forever. The
exemption is the pair and never a label, a branch prefix, or `dependabot`
appearing somewhere in the text — a label is rights a person can grant
themselves, and a human account posting the same body is refused exactly as
before. Every later rule still applies to a bump: the changelog fragment, the
docs obligation, the `Large-PR:` line, the computed tier and its `risk:T*` label,
and the whole `ci-ok`/`review-gate` set. A PASS is still required at the tip for
T2/T3, and a dependency bump that changes a T3 path is judged at T3.

Both checks read the pull request's file and commit lists, and both used to stop
at a fixed page cap. A list longer than the cap was judged from its prefix, which
is enough to hide the only T3 path — or a reviewer-authored commit — past the cap
and let the pull request be classified below the tier it needs (#862). Each list
is now read until the API returns a short page, and both checks prove the read
list whole against the `changed_files` and `commits` counts the pull request
object reports. A short read, a count the API does not send, or a list that only
stops at the absurdity guard is refused by name — "the changed-file list is
incomplete: read N of M" — instead of being classified. `pr-lint` judges
completeness before any rule that reads the paths, so a truncated list is reported
as an incomplete list rather than as a body complaint.

`pr-lint` is its own workflow (`.github/workflows/pr-lint.yml`), so a fixed PR
body repaints that check and nothing else. Its activity types are `opened`,
`synchronize`, `reopened`, `ready_for_review` and `edited`; it does not answer
`labeled` or `unlabeled`. The tier is computed from the diff, `risk:*` is the
controller's advisory mirror of it, and a label that disagrees is reported as a
warning while the exit code stays 0 — the pull request's author cannot rewrite
that label, so failing on it would hold the pull request red for someone else's
write. A label write therefore cannot change this check's verdict, and a repaint
for one would be a wasted run (#1575). The warning goes to the step summary
beside the `pr-lint: FAIL` line, so a stale mirror is visible on the checks page
without opening a job log. What `#1511` required — a wrong label written after
the last push must not pass silently — is now held by that report instead of by a
refusal; the refusal is gone. The review gate keeps GitHub's default three and is
not restarted by a body edit or a label write, because `review-gate` is the check
that must move only when a verdict does.

`review-gate` runs on `pull_request`, `pull_request_review` and `merge_group`,
and it parses the newest conclusion at the PR head. A verdict posted as a comment
is answered by its own workflow, `.github/workflows/review-gate-comment.yml`,
which repaints the head through the API; the required context is never published
by a comment run (#1350 — see below):

```
Verdict: PASS at <sha>
Written-by: <GitHub account>
Author: <Bot identity>
Ran:
- `npm run check` — pass
Not run: Docker, real SMTP
```

- T2/T3 need a PASS at the head being merged.
- A PASS with no real `Ran:` or `Not run:` line is refused.
- A report with no `Written-by:` line, or a writer outside
  `.github/agent/review-policy.json`, is refused.
- Identity comes from the platform object, never from the body: a review is
  judged by `review.user.login` against the required reviewer, and `Author:` is
  a declaration the gate does not read.
- A comment-shaped verdict is the legacy shape. It decides only while the pull
  request has no review object at all and only until
  `COMMENT_VERDICT_FALLBACK_UNTIL` (`2026-12-14`) in
  `scripts/lib/review-gate.mjs`; it must carry `Posted-by:` matching its own
  author. After that date the gate refuses it.
- The PR author may never PASS its own tip: the policy carries no self-review
  waiver.
- The newest conclusion wins; a later INC overrides an earlier PASS.
- A new commit voids the PASS.
- A `hold` label blocks the queue.

`reviewer-authored` runs on `pull_request` (`opened`, `synchronize`, `reopened`) and
fails at the push that makes the condition true: a tip carrying a commit whose
`author.login` is a reviewer identity in `.github/agent/review-policy.json` cannot
be independently reviewed, and no verdict at any SHA can turn that green. It reads
the same `reviewerAuthoredCommit()` the gate reads, from the **base** ref, and it
is an early warning rather than a required context — `review-gate` still decides.
A commit that resolves to neither a linked login nor a name the base policy
admits is unattributable, and both readers fail closed on it instead of reading
"nobody can say who wrote this" as "not the reviewer" (`#1633`).
Every commit on the tip is authored by an admitted identity — a name in `authors`
in `.github/agent/review-policy.json`, never the reviewer address
`hugo2001xk@gmail.com`, which GitHub resolves to `HugoXK-bot`; `AGENTS.md`
("Commit identity") carries the rule and the shapes in use.
The fix is a rebuild, not a force-push: re-author the commits on a new branch with
the same tree and a `supersedes #<old> — same tree <sha>, author-identity fix only`
line in its PR body, and leave the old PR open until the owner approves closing
it — closing is the owner's action only, and a replacement does not authorise it
(owner instruction 2026-11-15); the trees do not change.
Before this job existed the condition was visible only in the job log of a red
`review-gate` run, which is how `#532`, `#533` and `#618` each spent a review round
on a tip that could never merge.

A verdict only paints the check that sits at the head SHA when a run at that SHA
is re-run, because a run started by `issue_comment` checks the default branch and
a review run only adds a check of its own. `scripts/gate-repair.mjs` therefore
evaluates the gate itself and re-runs at most one set of runs at the head.

"Standing" has one definition here, and it is the merge gate's: a `review-gate`
check run belongs to the check suite of the workflow run that produced it, the
newest attempt stands inside a suite, and every suite at the SHA counts. A re-run
replaces the check run inside its own suite, so a red that a re-run superseded is
history; a second workflow run at the same SHA opens a new suite and leaves the
earlier suite's conclusion where it is, so a newer green suite does not retire an
older red one. `#175` stayed blocked exactly that way while the newest check run
by name was green. The step reads check runs with `filter=all` for that reason:
`filter=latest` returned only the green one and the plan reported "nothing to do"
while the merge gate kept refusing.

The verdict's run does not start when the verdict lands. On `#1485` two
`HugoXK-bot` PASSes sit at the same head,
`0e1a917cc8f5708ce518f8b6ce53292dbdb4c507` — submitted `16:14:09Z` and
`16:15:03Z` — and two `Review gate` runs arrived on the `pull_request_review`
event: `46924167901` at `16:17:23Z`, and `46925022149` at `16:23:12Z`
(attempt 2). The API records no review-to-run link, so no pairing is claimed:
their arrival times bound the wait, they do not prove which review started
which run. Neither run's green retires the older suite's red, and the first
one's `16:18:11Z` green is a new suite at the SHA. The standing `review-gate`
red was retired by its own suite's attempt 2 — job `143616815707` in run
`46921057653` started `16:22:38Z` and went green `16:22:49Z`, so `review-gate`
alone was green `7 m 46 s` after the verdict — and every required context was
green only at `16:24:17Z`, when `pr-lint` run `46921057719` attempt 2 went
green: `9 m 14 s` after the verdict, not `3 m 08 s` — the single read counted
only the review-triggered green. The earlier reading, that attempt 2 started
after the review-triggered run repainted the head, had it backwards — attempt 2
is the repaint of the old suite that the gate actually waits for.

The reading rule for that window: read the head's contexts with `filter=all`
and count every suite at the SHA; the review-triggered run's green does not
retire an older suite's red, and that red is retired only when its own suite
runs a later attempt. A red that predates the verdict is the previous refusal
standing, not a failing tip, and not a real failure to record. This is a rule
for the person reading the head, not a new gate: nothing here changes what the
required checks ask for.

- a PASS re-runs the failed runs whose own job of that context failed, for every
  required context a verdict can invalidate — `review-gate`, owned by the
  `Review gate` workflow, and `pr-lint`, owned by `.github/workflows/pr-lint.yml`
  since `#753` — which clears the pre-PASS red that would otherwise block the
  merge. No failed suite may be left standing, because that is what the merge gate
  reads. One workflow never repaints another context: re-running `Review gate`
  cannot move `pr-lint`, and a stale red `pr-lint` blocked a merge while the step
  reported the tip was fine until `#770` paired each context with the workflow
  that owns it. A red in a context with no run left below the cap is reported as
  blocked, never passed;
- a rejection re-runs the newest repairable run of the `Review gate` workflow at
  the SHA, so a run that is currently green turns red. A run of any other
  workflow at the same SHA is never a target, and a red `pr-lint` does not count
  as the rejection being visible: re-running another workflow paints no
  `review-gate` check. When no repairable run is left but a `Review gate` run at
  the SHA is still live — `queued`, `in_progress`, `pending` (waiting for a runner
  or a concurrency slot), `waiting` (waiting on an environment rule) or
  `requested` (accepted, not started), the five GitHub reports as unpublished —
  the plan answers `STATE=wait` instead
  of `cannot be repainted`: that run evaluates the rejected tree, the API refuses a
  re-run of a live run with a 409, and "a new commit is needed" would be false
  (#1415 — five `Review gate retrigger` runs exited 1 as `blocked` on `main` heads
  for exactly this shape). That wait carries **no timestamp boundary**, unlike the
  `#1143` one: the rejection path runs only when no red stands, so there is no red
  to compare against, and a live run at the SHA is the run that will decide
  whatever its `created_at` says. It cannot loop — `wait` writes nothing, the
  caller exits before the rerun loop, and the run consumes no `run_attempt`; the
  only way to stay there is a run that never leaves `queued`, a GitHub-side stall
  the next push or trigger re-evaluates. The run that decides it is the one the
  `review-gate` context names, looked up by context rather than by position in the
  repaintable table (#1427), and the live set is the one `ci-watchdog` and
  `ci-ok-run` already use, `requested` included: a run object in that state exists,
  so leaving it out made this the only path that called such a run finished;
- a run is repairable while its `run_attempt` is at most 2
  (`MAX_REPAIR_ATTEMPT`), so a run that a person already re-ran by hand is still
  reachable — the state a PASS usually arrives into. The cap is the loop bound:
  each re-run raises the attempt, so one failed run is re-run automatically twice
  at most (1 → 2, then 2 → 3). Posting the same PASS twice is therefore not a
  no-op — the second trigger re-runs the attempt-2 run — while posting the same
  rejection twice writes nothing, because the red it painted is already standing;
- a run that concluded `cancelled` is repairable like a failure, and its job is
  matched on `cancelled` too (#1356). A fresh workflow run opens a new suite and
  cannot retire the suite the cancellation left behind, so the run itself has to
  be re-run; above the cap the advice is "a new commit is needed", never "a new
  run ... is needed";
- above the cap the count cannot decide, so the blocking red check's own
  `completed_at` does (#341). A red at or before the newest verdict was already
  there when the PASS arrived and is repainted once (`STATE=repainted run=<id>
  attempt=<n>`); a red after it is a genuine failure after the verdict and is
  reported as blocked on a new commit; an attempt that has not concluded is
  `STATE=wait` with no ids, because the API refuses a re-run of a live run. The
  comparison uses the check's timestamp, never the run's `updated_at`, which moves
  when any sibling job finishes. Without a verdict timestamp the plan fails closed,
  and the reason has to name which absence it is (#1425): the gate answers `ok:
  true` with no verdict for `T0`/`T1`, so a `verdictRequired: false` outcome is a
  tier that *has* no standing decision rather than a caller that forgot one. That
  plan still blocks the red — nothing can be ordered against a verdict that will
  never exist — but it names the attempt, the red's `completed_at` and the new
  commit that is the only way out, instead of asking for a timestamp nobody can
  supply.

  `#1143` applies the same rule to the non-gate contexts. A standing `pr-lint` red
  is not "cannot be repainted" while a run of `pr-lint`'s workflow is in one of the
  five unpublished statuses at that SHA and was created after the red started: the
  plan answers `STATE=wait`, names that run in the reason and keeps `ids` empty, so
  nothing can be posted against a live run. The repair job also reports the
  standing check's actual conclusion (`cancelled` vs `failure`) instead of a fixed
  word, because a suite whose newest check is `cancelled` was being described as a
  failed run.
  `cannot be repainted` stays for the case where no run is coming. The trigger
  that answers a settled `STATE=wait` is `review-gate-retrigger`
  (`.github/workflows/review-gate-retrigger.yml`, `workflow_run` on `pr-lint`
  completed, #1169), so the action after a `STATE=wait` is to let that run settle
  rather than re-run `review-gate-repair` by hand.

  What the plan decides from is a **snapshot**, and the snapshot is taken while
  another workflow may still be settling at the same SHA (#1489). On `#1485` the
  repair job read a standing `pr-lint` red (attempt 1, failure `15:58:24Z`),
  answered `cannot be repainted` at `16:23:38Z`, and the re-run it was waiting on
  published `success` inside the same suite 39 s later: attempt 2 replaces the
  red check run in suite 11, so by then there was nothing left to repaint — but
  the job had already failed, and the tip kept a red repair context under three
  green required checks until someone re-ran the job by hand. A `blocked` plan
  therefore waits once — `GATE_REPAIR_REREAD_MS`, 20 s by default and clamped to
  `[0, 60000]` — reads the snapshot again and makes the plan again: a newer
  attempt that is green answers `nothing to do`, one that is still running
  answers `STATE=wait`, and only a world that did not move keeps `blocked`.
  The 20 s default is a compromise and is stated as one: `#1485` measured 24 s
  from the failed repair to attempt 2's start and 39 s to its green, so a
  re-read at the default lands *before* that attempt exists and answers
  `blocked` again. It is not raised to cover the gap because a longer wait
  cannot see an in-progress re-attempt of the same run either (a re-run keeps
  the run's `created_at`, so `liveRunBehindRed` stays blind to it) and because
  every `blocked` reason would pay it, including the ones no settling run can
  change. The re-read catches the world that settles within seconds; the class
  fix for the slower one is the exit-0 shape below.
  The wait is bounded on purpose. It is one extra read inside the job's
  five-minute timeout, not a poller: it happens at most once, raises no
  `run_attempt`, and a second `blocked` is reported as the refusal it is (see
  below). The plan already reads a superseded red inside one suite correctly
  (`test/gateRepairSnapshotPlan.test.ts`), so the re-read serves only the case
  the plan cannot see from one read: a conclusion that had not landed yet.

  A `blocked` answer that survives the re-read is a fact about the tip, not a
  failure of the job, and a PASS must not answer it with a red of its own
  (#1489 Rev 2). On `#1485` the one failure the merge report had to clear was
  `review-gate-repair` itself — the repair job's check — while the blocking
  `pr-lint` red stood on its own context; repainting that repair context is
  deliberately outside `REPAIRABLE_CONTEXTS`, so a red there was the last thing
  `teams/bin/check-verdict.sh` refused, on a job that had correctly done
  everything it could. So a `blocked` plan with `expected === 'success'` prints
  one `::warning::gate-repair: <sha> cannot be repainted — <reason>` line (`%`,
  CR and LF escaped as `%25`/`%0D`/`%0A` by `scripts/lib/annotation.mjs`, so a
  reason carrying a response body in it cannot close the command and open a
  second one), writes the summary `gate-repair: blocked — see the job log` and
  exits 0. The blocking red stays visible on the context that owns it and the
  merge script still refuses on that, so nothing is softened. A `blocked`
  rejection (`expected === 'failure'`) keeps exit 1: there the `review-gate` red
  the job paints is the only place the refusal is visible, and every other
  failure (missing token, repository or number, an API read that failed, a
  re-run that could not be posted) is unchanged. The summary word is passed in
  rather than derived from the exit code for exactly this case — a green run
  whose summary said `ok` would be the one line a human reads telling them
  nothing is wrong.

The comment path is the job `review-gate-comment`, never `review-gate`, and since
#1350 it lives in its own file, `.github/workflows/review-gate-comment.yml`. Two
GitHub behaviours force that split: an `issue_comment` run resolves against the
default branch, and a skipped job still publishes a check run under its name — so
a workflow that both answers comments and defines the required job republished
`review-gate` on `main` on every verdict comment, and main's gate provenance was
erased by conversation. No workflow file that defines a required context is
triggered by a comment any more; the non-required `review-gate-comment` check
still lands on the default branch's SHA, which is a stated choice because a check
run is attached to the SHA its run resolves against. Its `if:` reaches the association test only for a pull request comment, so a
stranger cannot start the `actions: write` job; the file has no other event for
the association to be evaluated on.
The association gate is per job, not per workflow: any job holding `actions:
write` must test `author_association` on every event a stranger can trigger, and
`review-gate-repair` does the same for `pull_request_review` (reading
`github.event.review.author_association`). The comment job holds no second test of
the comment's shape: a word list in its `if:` was a second definition of "a
verdict" and it drifted — `## REVIEW` started nothing while the parser accepted it
(#931). The job now names only the event and the association, and the guard step
asks `parseConclusion` itself after checking the default branch out, so one
expression decides for both halves and a pull request cannot edit the copy that
decides. `scripts/action-pins.mjs` enforces the
rule for the whole tree — a job with `actions: write` on a stranger-reachable
event without the matching association test reds the required `action-pins` job.
The scan counts the permission in each form it takes: a block mapping, an inline
`{ actions: write }`, `write-all`, and a workflow-level block that a job without
its own inherits. Block indentation is not assumed: the jobs' width is taken from
the first key after `jobs:`, and the events' width from the first key after
`on:`, so a block indented three or four spaces is scanned like any other and a
header with a trailing comment is still a header. A shape the parser cannot read
is a finding rather than a skip — an unreadable `permissions:` value, an empty or
unreadable `jobs:` block, an `on:` value that is neither a list, a block mapping
nor a flow mapping, an entry under `jobs:` or `on:` that does not parse. The same
holds per job: a job holding `actions: write` whose triggers are empty or
unreadable is refused, and so is one on an event this gate cannot classify. The
classifiable events are the association map plus an explicit `SAFE_EVENTS` list of
triggers an outside account cannot start (`push`, `schedule`,
`workflow_dispatch`, `workflow_call`, `workflow_run`, `merge_group`, `release`,
`create`, `delete`, `repository_dispatch`, `deployment`, `deployment_status`,
`page_build`, `status`, `registry_package`, `branch_protection_rule`, `public`) —
any other event name reds until someone classifies it. `workflow_run` is the one
entry in that list with a guard per job: a fork's pull request produces a finished
run too, so a privileged job on it must name
`github.event.workflow_run.head_repository.full_name == github.repository` in its
`if:`, and one that does not is a `missing-head-repository-gate` finding instead of
a job a fork's commit can drive. The association list must
be exactly `OWNER`, `MEMBER` and `COLLABORATOR`: an extra role, a missing role or
a role-name substring is a finding.
A PASS that arrives after a rejection at the same SHA keeps the
check red until the repair step re-runs the failed run at that SHA. That now
happens without a hand step on two triggers: the verdict itself
(`pull_request_review` and `issue_comment`), and a `pr-lint` run that settled
after the gate had finished — the `review-gate-retrigger` workflow, a
`workflow_run` on `pr-lint` that resolves the pull request from the finished run's
head SHA and hands it to the same repair. It lives in its own file, so the only
path it offers is that event, and its job is skipped for a run from another
repository or one no pull request started — before it can use `actions: write`.
A run above
the attempt cap (attempt 3, after
two automatic re-runs) is repainted once when the red it owns predates the newest
verdict, and otherwise needs a new commit to move the tip; the step says which by
name instead of exiting quietly.

`main` is protected by required `ci-ok`, `review-gate` and `pr-lint` plus
conversation resolution; admins are enforced. This repository has no merge
queue available through its API plan, so auto-merge performs the squash merge
once the required checks pass. Never bypass these with a direct push or an
admin merge.

## Release

```sh
node scripts/changelog.mjs check
node scripts/changelog.mjs preview
node scripts/changelog.mjs release 0.1.1 --date 2026-10-31
git add CHANGELOG.md README.md README.zh.md changelog.d package.json package-lock.json
git commit -m "release: v0.1.1"
git tag v0.1.1
```

The nightly release is planned by `scripts/release-plan.mjs`, a pure function
with no I/O, no clock and no environment. It takes the latest tag, the package
version, the tagged commit time, the workflow's run time, the merged pull
requests since that tag (number, title, labels, `mergedAt`), how many
`changelog.d/` fragments are pending — a count, and the number the release body
prints — whether a release pull request is open and the existing tags; it
returns the counts, the next version, a `bump` of `minor` or `patch`, a named
reason and `shouldRelease`. The first release of an ISO week bumps the minor;
later releases in that same week bump the patch. If either timestamp is
unreadable the planner falls back to the minor. It releases only when at least
10 pull requests merged since the last tag (the last published tag when the
newest tag is recorded abandoned), at least 5 of them are features, at least
one fragment exists, the package version matches the tag and no release pull
request or `v<next>` tag already exists. Every other case is a reason and no
release; nothing is guessed. `git log` may only cross-check the pull-request
numbers, and a disagreement never changes the decision.

The release workflow runs `npm run check`, builds the image, publishes it to
GHCR and creates the GitHub release from the changelog. The tag must point at a
commit whose `CHANGELOG.md` has the matching section.

The release PR touches only `CHANGELOG.md`, `README.md`, `README.zh.md`,
`changelog.d/`, `package.json`, `package-lock.json` and `docker-compose.yml`;
anything else is a normal PR and needs a review. The two READMEs are on that list
because the routine writes their status line (`#348`) — one line each, version and
date, read back from the `package.json` it just wrote, and nothing else in either
file: a README hunk that is not the status line is outside the surface. No release
with no fragments.

### The daily drive

`.github/workflows/daily-release.yml` has two jobs on three triggers and no stored
credential: both run with the automatic `GITHUB_TOKEN`, and the token is scoped per
job rather than at file level (`release`: contents write, pull-requests read, checks
read, issues write; `tag`: contents write, pull-requests read, actions write).

The `release` job runs on Friday at 20:00 Asia/Shanghai (`0 12 * * 5`), again at 21:00
(`0 13 * * 5`) as a catch-up for a late or dropped delivery, on
`workflow_dispatch` (default `dry_run: true`) and on a push to `main` that
touches a release-shaped path: `package.json`, `package-lock.json`,
`CHANGELOG.md` or `docker-compose.yml`. The paths filter is the steady-state fix
(#548): an ordinary feature merge changed the pull-request count but started a
full plan job (`fetch-depth: 0`, several API calls) even when the Friday `12:00Z` slot
had already shipped. `changelog.d/**` is deliberately not in the filter, because
almost every feature pull request adds a fragment; including it would put the
per-merge noise back. The catch-up slot and the filtered push still go through the
same trigger predicate, which is unchanged. It collects the state, asks the
planner and the pure `decideDrive()` in `scripts/lib/release-drive.mjs`, and does
exactly one thing per run:

| Situation | Action |
|---|---|
| the rule is met and nothing is in flight | push `release/v<next>` with the mechanical commit and comment on `#80` with the counts, the branch and the pushed sha |
| the same branch already exists with the same tree | `already pushed` — report it and exit 0 |
| the same branch exists with other content | fail; the branch is never overwritten, so a review in progress cannot be discarded |
| a `release/v<next>` branch has no pull request in any state and no tag | `STATE=orphan-branch` in the summary, naming the branch and its sha, and the run is red: this is a slot wedged by an earlier run, and only the owner deletes or adopts that branch |
| a release PR is already open | no push; the drive decision goes to the artifact and the summary, and whoever calls `#187` owns the PR |
| the rule is not met | write the counts and the reason to the job summary and exit 0 |
| the trigger refuses: tag newer than the Friday `12:00Z` boundary, a release branch present, or a release pull request open | no push; the summary names the blocker. Exit 0 only when the Decide step above already cleared the branch: a `release/v<next>` branch with no pull request and no tag is the orphan row, red and named, and no run repairs it |
| a push before this Friday's boundary with the previous boundary unreleased | plan; the summary says `catch-up` |
| a dry run | the same summary and artifact, and no push and no comment |

The state collection measures the changelog fragments with
`scripts/fragment-count.mjs`, the same rule `scripts/changelog.mjs` folds with. A
directory holding only `README.md`, or no markdown at all, is zero fragments — a
legitimate answer the planner turns into its own first reason, not a failed step —
while a directory the process cannot read fails the job (#548). The `Plan`,
`Decide` and `Trigger` steps read the collected state only when the collect step
succeeded, so a missing state file is never dereferenced and the collect failure
is the single report.

A push is a planning trigger only when the paths filter above matched a
release-shaped change; the event name no longer decides. The quantity the rule
counts — merged pull requests since the tag — changes on every merge, but a full
plan job per merge was the steady-state cost #548 removed, so ordinary feature
merges no longer start one. What actually gates an eligible run is the pure
`decideTrigger()` in `scripts/lib/release-trigger.mjs`: it plans only when the
planner's guards pass, no `release/v<next>` branch exists, no release pull request
is open and the newest tag is older than the most recent Friday `12:00Z` boundary. That
boundary is the at-most-once marker: after a plan the branch exists, after the
merge the tag is newer than it, so no run has to remember an earlier one. A push
before this Friday's boundary that finds the previous boundary unreleased fills it and
says `catch-up`, deliberately — a dropped slot must not cost a week. The run prints
`trigger=`, `plan=`, `catchUp=` and `reason=` in the job summary, so a merge that
planned nothing and a slot that was refused are both visible in the run history.

The two `schedule` slots are the dependable planning path: the Friday 12:00Z delivery is
the slot, and the Friday 13:00Z delivery fills it again if the first was late or dropped;
the predicate makes the second run `slot-shipped` when the first already released,
so the catch-up cannot double-release. `workflow_dispatch` is the owner's manual
path. The push stays eligible so a release-shaped merge still reaches the same
predicate and the run history records what it decided; a delivery ratio of one
slot in 68 runs (6h27m late) is why it was made eligible in the first place
(`#315`).

The push and the pull request are one action, so the credential that opens the
pull request is a precondition checked **before** anything is pushed: with
`RELEASE_OPEN_TOKEN` unset the `release` job is red, pushes no branch and names the
missing secret. A branch is pushed only when the run can open its pull request, and
the push step's `if:` names that precondition, so the state that wedged the slot —
a pushed branch no pull request could be opened for — is not reachable again. The
tree-equality guard above the push is untouched: it is the last thing between a
stale branch and a wrong release. An orphan branch is reported, never repaired: no
step creates, deletes, resets, adopts or force-pushes a `release/*` ref.

The job never opens, merges or publishes a pull request, and the file contains no
`gh pr` command at all: the pull-request half is `#187`. Rule 4 (the latest
`ci-ok` on `main` is green) has no input in the planner, so the drive checks it
before the push; a red or missing `ci-ok` on `main` is a `none` night.

The `tag` job runs on the filtered `push` to `main` only: a merged release pull
request always changes `package.json` and `CHANGELOG.md`, so the paths filter
always lets it through. It reads `package.json` at the pushed
commit, asks `plan()` in `scripts/lib/release-tag.mjs` whether that commit is the
squash of the mechanical release, and — if it is — writes the annotated tag with
`POST /git/tags` and `POST /git/refs` on that merge commit, then dispatches
`release.yml` at the tag with `-f tag=<tag>`. There is no `git tag` and no tag push
in the file: a tag written with the automatic token starts no workflow, and the API
path is what pins the object to the merge commit. A short sha, an unreadable
version, an existing tag, an unmerged pull request, a foreign squash commit, a head
branch that is not `release/v<version>` and two claims on one version each return
`skip` with their reason.

Both jobs read the tag list through `GET /git/matching-refs/tags/v`, never through
the runner's own tag store. `test/dailyRelease.test.ts` holds the file to that
shape: no `secrets.` other than the automatic token, no file-level `permissions:`
block, no pull-request or release command, one branch push, and the tag write
present only as the two API calls.

The mechanical class is keyed on identity, never on the file set alone:
`scripts/lib/mechanical-release.mjs` requires the head branch `release/v<next>`,
the title `release: v<next>` for the same `<next>`, and every changed path inside
the seven allowed paths. `pr-lint` uses it to skip the size rule (a release PR is
~33 files) and the `docs/deploy.md` obligation; `risk-gate` reports
`risk-tier: T0; basis: mechanical release v<next>` when `ci.yml` passes
`--branch` and `--title`. The same seven-file diff without that key stays T3,
which is what keeps the `package.json` review gate in place.

A branch name and a title are written by whoever opens the PR, so the identity is
not enough on its own: `review-gate` asks `mechanicalDiffShape()` as well, and the
exemption holds only when the diff is what the release routine writes — the
version fields in `package.json` and `package-lock.json`, the image tag in
`docker-compose.yml`, and in each README exactly one status line replaced with the
same line at the identity's version and the release date, with any content allowed
in `CHANGELOG.md` and `changelog.d/`. A dependency line, an environment change or a file the API returned
without a patch keeps the PR at T3, where it needs a PASS like any other.
Otherwise a release-named branch could carry a dependency change into `main` on a
green `ci-ok` alone.

The state the drive reads is assembled by `scripts/release-state.mjs` from the
three API payloads; page flattening and the newest-`ci-ok` pick live in
`scripts/lib/release-state.mjs`, where the suite executes them. This exists because
the same logic inline in the workflow broke invisibly: `--slurp` plus
`jq -s 'add'` produced an array of page arrays, and the first `.title` selection
aborted the night before the planner ran.

The release PR is identified by a title match **and** a head in this repository:
the open list is newest-first, so a fork PR titled `release: v<next>` must not take
the slot of the routine's own PR. Such a PR is written to the run summary as a
notice and never counted as a release in flight — an outsider can neither stop the
nightly nor be enqueued. The planner gets that projection from `plannerInput` in
`scripts/lib/release-state.mjs`, where a test executes it instead of a `jq`
expression in the workflow.

`release.yml` publishes only a tag that is an ancestor of `main`, holds one run
per ref (`concurrency: release-<ref>`, no cancel), and still runs the checks,
builds and pushes the image, then creates or edits the GitHub release. Its job
holds the publish scopes, so the checkout that feeds `npm ci` sets
`persist-credentials: false` (#861): a dependency lifecycle script must not be
able to read a token from `.git/config`, and the steps that need the API pass
`secrets.GITHUB_TOKEN` explicitly instead. It never
deploys: a tag, an image and a release are artefacts, and the live service stays
owner-only.

## Automation (optional)

If the project uses an automation account:

- It follows every rule above; it gets no direct push to `main`.
- A scheduled task belongs to one session. An empty per-session list is evidence
  about that session only, never proof that a task does not exist. Read the
  project-wide list or ask the maintainer before deleting or recreating a task.
- It reports the tip SHA, what it ran and what it did not run, and the blocker.

## Reporting

One short report per change or per run:

```
Tip: <sha>
Tier: <T0..T3> (basis: <path>)
Ran: <commands and results>
Not run: <material checks>
Blocked: <who can unblock>
Next: <one line>
```

No screenshots with tokens. No full logs with credentials. No “should be fine”
without a command behind it.
