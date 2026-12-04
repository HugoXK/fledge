# 0030 — One release a week, Friday evening

Status: **accepted** (2026-12-04)
Date: 2026-12-04
Amends: [0008](0008-release-cadence.md), [0024](0024-release-slot-1000.md)

## Context

The owner asked for one release a week, on Friday evening. The daily slot from
0024 produced a release pull request every day, most of which the rule in issue
#80 declined (`not-enough-prs`). The declined runs still cost a full plan job,
and the daily schedule made "when does a release happen" depend on which
`schedule` event GitHub delivered and when a person merged the release pull
request.

The release chain also had a defect that the daily cadence made expensive: the
tag was written before the release gate ran. `v0.5.1` and `v0.6.0` were tagged
from trees that passed pull-request CI and failed `npm run check` in the release
event, so both tags were stranded and both version numbers were consumed. The
planner read the tag list, so it advanced past them without recording why, and
the release feed skipped two versions.

## Decision

1. The slot is **Friday 12:00Z**, which is Friday 20:00 Asia/Shanghai, with a
   `13:00Z` Friday catch-up. The external trigger runs at `12:00Z`, the slot
   check at `12:10Z`, and the watchdog's grace window ends at `13:00Z`. The
   boundary and the week window live in `scripts/lib/release-trigger.mjs`.
2. The version rule from 0008 is unchanged: the first release of a UTC week
   bumps the minor, a later release in the same week bumps the patch. With one
   slot a week the normal case is the minor.
3. The plan job runs `npm run check` on the base the release branch is cut from,
   before it pushes a branch. The release event and the pull-request event must
   agree about the tree; running the publish job's own command in the plan job is
   what makes them agree. A red tree now costs a red plan, not an immutable tag.
4. A tag without a GitHub Release is a decision, not a gap. The planner refuses
   to advance while the highest tag is neither published nor listed in
   `docs/releases/abandoned.json`; the tag job never re-dispatches an abandoned
   tag; the next release names the abandoned versions it carries past.

## Rejected

- **Keep the daily slot and only filter it.** The owner asked for a weekly
  cadence; a filtered daily run still wakes the planner every day and still makes
  the release time depend on GitHub's scheduler.
- **Republish `v0.5.1` and `v0.6.0`.** The release tag ruleset refuses to move or
  delete a tag, and the tagged trees fail the gate. Republishing would ship a
  tree the gate refused. Their changes shipped in `v0.5.2` and `v0.6.1`; the
  ledger records that.
- **Let the version planner keep reading the tag list and "just bump".** That is
  the exact mechanism that produced the silent skip. The tag list stays the
  identity of the highest version; the release feed decides whether it is
  allowed to advance.

## Consequences

- A week with fewer than 10 merged pull requests, 5 features or 1 fragment is a
  green declined run and no card. The watchdog only opens a card when a slot
  that should have shipped did not.
- A publish failure is handled once: the tag job retries the next Friday, and if
  it fails again the owner records the tag abandoned. The ledger is the only way
  a version number is skipped, and the next release says so.
- The external trigger is still required for the 12:00Z promise. Without it the
  GitHub `schedule` fallback is late; `release-slot.yml` names that as
  `slot-late`, not as the promise kept.
