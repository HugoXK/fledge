# Why the 2026-11-27 slot ran green and shipped nothing

Status: record — the mechanism half of `#1442`; recommends no code change.
Date: 2026-12-03
Card: `#1442` (P1, `area:ci`). Written-by: Fledge Platform Dev-1.

> Historical: this record describes the `02:00Z` daily slot that was current on
> 2026-12-03. ADR 0030 moved the slot to Friday `12:00Z` on 2026-12-04; the
> analysis of the mechanism still holds.

## 1. The question

On 2026-11-27 the `daily-release` workflow ran three times, succeeded three
times, and the day shipped no release: the newest release before that day was
`v0.5.0` (2026-11-23T04:29:39Z) and the next was `v0.5.2`
(2026-11-29T05:53:36Z). This record answers one question — *which step decided
that the night was over, and why could it say so while the slot stayed empty* —
and names the one record a reader should consult for the next occurrence.

It is not the detector's card and it changes no code. The detector's P0 half is
`#1318`; the failed `v0.5.1` publish is named there too.

Citations are split on purpose. Line numbers marked `at 9125478b` are read from
the file at the sha those runs executed (`git show` through the contents API);
unmarked ones are read from `main` at `af4baeb62dc8`. Several steps moved when
`#1480` added the decision artifact, and a record that quietly used today's
numbers for yesterday's run would send the next reader to the wrong step.

## 2. What each run decided

All three runs executed `9125478b40cf7b1f6fabbf277985c3afb83acf3f` and all three
wrote the same plan — `shouldRelease: true`, `nextVersion: "0.5.1"`,
`bump: "patch"`, `total: 34`, `features: 5`, `fragments: 20`, `reason: "ok"` — and
all three refused at the same line for the same reason.

| run | trigger | created | `drive.action` | `drive.reason` | plan artifact |
|---|---|---|---|---|---|
| [45975298851](https://github.com/HugoXK/fledge/actions/runs/45975298851) | `push` | 2026-11-27T09:37:48Z | `none` | the latest ci-ok on main is failure (run 140427467566, completed): a concluded failure blocks the release | [`release-plan` 15187650553](https://api.github.com/repos/HugoXK/fledge/actions/artifacts/15187650553) |
| [45981378209](https://github.com/HugoXK/fledge/actions/runs/45981378209) | `schedule` | 2026-11-27T10:21:14Z | `none` | same sentence | [`release-plan` 15189117564](https://api.github.com/repos/HugoXK/fledge/actions/artifacts/15189117564) |
| [45990938192](https://github.com/HugoXK/fledge/actions/runs/45990938192) | `schedule` | 2026-11-27T11:29:52Z | `none` | same sentence | [`release-plan` 15193663834](https://api.github.com/repos/HugoXK/fledge/actions/artifacts/15193663834) |

The three artifacts differ in one pair of fields, and the difference is the
bounded re-read: the 09:37Z run recorded `ciOkReads: 2` and
`ciOkWaitedMs: 300000` because it saw the `ci-ok` conclusion arrive while it was
polling; the 10:21Z and 11:29Z runs recorded `ciOkReads: 1` and
`ciOkWaitedMs: 0` because the conclusion was already there. The re-read is
`.github/workflows/daily-release.yml:258-263`; it is what keeps a busy tip from
being judged by a stale `pending`.

Each artifact is the file `release-plan.json` inside the artifact zip, uploaded
by `Keep the plan artifact` (`daily-release.yml:594-599` at `9125478b`;
`:624-629` on `main`). The three zips were downloaded and read on 2026-12-03 and
each answered `expired: false`.

## 3. What the trigger layer said, and why it is not the answer

The same three runs answered the trigger question differently — and that
difference is the trap this record exists to remove:

```
45975298851  trigger=push      plan=true catchUp=false reason=slot-open: the 2026-11-27T02:00:00.000Z boundary has not shipped
45981378209  trigger=schedule  plan=true catchUp=false reason=slot-open: the 2026-11-27T02:00:00.000Z boundary has not shipped
45990938192  trigger=schedule  plan=true catchUp=false reason=slot-open: the 2026-11-27T02:00:00.000Z boundary has not shipped
```

`decideTrigger` (`scripts/lib/release-trigger.mjs:94`) returns
`{ plan, catchUp, boundary, reason }`, and `plan: true` means *the slot is still
open and worth filling*, never *a release will be produced*. Its reason tokens
are `unknown-event`, `guard`, `invalid-version`, `invalid-clock`,
`before-boundary`, `tag-exists`, `open-pr`, `branch-exists`, `invalid-tag-time`,
`slot-shipped`, `catch-up`, `slot-open`; `plan` and `slot-late` are not values
here, and `slot-late` is the slot check's own state
(`scripts/trigger-release.mjs:131-150`). A reader who stops at `plan=true` reads
the night as "the workflow intended to ship", which is exactly the reading that
cost this card its question.

## 4. Which step can be green with an empty slot

Not `Trigger` (`daily-release.yml:306` at `9125478b`; `:336` on `main`): that
step appends its answer to the summary and never sets an exit code.

Not the opener (`Open the release pull request`, `daily-release.yml:462` at
`9125478b`; `:492` on `main`): with `drive.action: none` its `if:` never lets it
run, so it never reports anything.

It is **`Decide`** (`daily-release.yml:222` in both files). On the 11-27 file
that step's only failing exit is the orphan-branch branch:

```
299:            if (decision.action === "report-blocked" && String(decision.reason).startsWith("orphan-branch")) {
300:              appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- STATE=orphan-branch — ${decision.reason}\n`)
301:              console.error(`::error::${decision.reason}`)
302:              process.exitCode = 1
```

`none` is not `report-blocked`, so the step ended 0 and the job concluded
`success`. The decision was written down — the job summary carried
`- action: **none** — <reason>` (`daily-release.yml:294-295` at `9125478b`;
`:295-296` on `main`) and the console printed the same object — but nothing red,
nothing durable, nothing that left the run page.

## 5. Why the slot was empty: the `ci-ok` guard, not the planner

The plan said release; the drive refused. `decide()` in
`scripts/lib/release-drive.mjs:151-157` returns `none` when the latest `ci-ok`
conclusion on the tip is a concluded non-success, and `ci-ok` on `9125478b` was
a concluded failure:

| check | check-run | conclusion |
|---|---|---|
| `Analyze JavaScript/TypeScript` | 140425413626 | failure, 2026-11-27T09:41:01Z |
| `codeql-required` | 140425498286 | failure, 2026-11-27T09:41:16Z |
| `ci-ok-head` | 140427180268 | failure, 2026-11-27T09:41:53Z |
| `ci-ok` | 140427467566 | failure, 2026-11-27T09:42:17Z |
| `coverage` | 140425414190 | success, 2026-11-27T09:41:40Z |

The refusal is correct. The release rule is met only on a green `ci-ok`
(`docs/decisions/0008-release-cadence.md`), and CodeQL was red. What was wrong
was not the decision but that the run reported it as a green night.

## 6. Why there was no run at 02:00Z at all

Worth naming because a reader will look for a 02:00Z run and find none. The
workflow at `9125478b` schedules `0 2 * * *` and `0 3 * * *`
(`.github/workflows/daily-release.yml:48-49`), and the slot check schedules
`10 2 * * *` (`.github/workflows/release-slot.yml:17`). The deliveries arrived
like this:

| cron (UTC) | delivered | lag |
|---|---|---|
| 02:00 | 10:21:14Z (run 45981378209) | 8h21m |
| 03:00 | 11:29:52Z (run 45990938192) | 8h29m |
| 02:10 (slot check) | 10:45:43Z (run 45984814861) | 8h35m |

The same lag on all three schedules is the runner's delivery, not this
repository's configuration; the 09:37:48Z run is the filtered `push` and is not
a cron at all. So the slot had nothing to fill it until 10:21Z, and the detector
that promises a reading at 02:10Z (`release-slot.yml:29`, job name
`no dispatch by 02:05Z fails`) also read 8h late — it went red at 10:45:59Z and
is the only red this day produced. The watchdog script did file the card,
`#1318` at 2026-11-27T11:41:12Z with API Date `2026-11-27T11:41:05.000Z`, which
is how the day is remembered at all.

## 7. `#1328` was the next day's plan, not this day's

`v0.5.1`'s pull request is easy to mistake for the 11-27 plan, because it carries
the same version and the same count basis:

- opened 2026-11-28T03:47:18Z, from `release/v0.5.1` (head `66dda39b`) at base
  `main` `a86ff5f0`;
- opened by run [46104072221](https://github.com/HugoXK/fledge/actions/runs/46104072221)
  (push at 2026-11-28T03:41:42Z), whose `release-plan` artifact (15247080834)
  records `drive.action: "open-pr"` for `0.5.1` — the action the three 11-27 runs
  never reached;
- merged 2026-11-28T04:00:26Z as `9343a5d9`.

The 2026-11-27 window is `2026-11-27T02:00:00Z` → `2026-11-28T02:00:00Z`, so the
open (03:47Z) and the merge (04:00Z) both fall outside it: `#1328` is the
2026-11-28 slot's release. Its tag `v0.5.1` is annotated `331d9bee` on commit
`9343a5d9` (tagger date 2026-11-28T04:00:39Z), and `GET /releases/tags/v0.5.1`
answers 404 because the publish run 46105511625 failed at step
`Run npm run check` — the publish half, which `#1318` owns.

## 8. The one record to consult next time

For any `Daily minor release` run, open the **`Decide`** step's artifact
**`release-plan.json`** and read `drive.action` / `drive.reason`. That pair is
the decision the run actually took, with the sentence that explains it, and the
`Keep the plan artifact` step retains it on every outcome.

Since `#1480` (squash `283af207`, merged 2026-12-02T14:10:19Z, closing `#1432`
and `#1374`) there is a second, better-named record: the same step writes
`release-decision.json` with one of five values — `pushed`,
`declined-no-fragments`, `preview`, `blocked-missing-ci-ok`, `failed` — and the
run is red unless that value means the slot got what it was owed
(`scripts/lib/release-decision.mjs:1-26`, `:32-40`, and the `Record the decision
artifact` step at `daily-release.yml:324-335`). For a run from 2026-12-03
onward, read `release-decision.json` first; for a run before it, read
`release-plan.json`.

The step summary carries the same sentence, but it lives in the run UI and
expires with the run; neither artifact is a substitution for a card. The
watchdog is what turns a missed slot into a card, and it now reads the recorded
decision rather than inferring a decline from a green conclusion
(`scripts/lib/release-slot-watchdog.mjs:118-136`).

## 9. Recommendation: no change

Report at decision time — the option this card was written to consider — has
already landed. Replaying the exact 11-27 drive shape through today's module
records a red run:

```
$ node --input-type=module -e '... decideRelease({action:"none", plan:{shouldRelease:true...},
  reason:"the latest ci-ok on main is failure (run 140427467566, completed)..."})'
{"recorded":{"decision":"failed","reason":"the latest ci-ok on main is failure (run 140427467566, completed): a concluded failure blocks the release"},"conclusion":"failure"}
```

`{ action: "none", plan: <shouldRelease true> }` maps to `failed` and
`conclusionFor('failed') === 'failure'` (`scripts/lib/release-decision.mjs:82`,
table row in `test/releaseDecision.test.ts:30`), so the 2026-11-27 shape would
today produce a red `Decide` step, a named `release-decision.json`, and a
watchdog sentence that says the workflow did not finish green instead of "the
planner said release".

Choosing **no change** therefore means:

- **Blast radius:** none — no file, workflow, script or label moves.
- **Rollback:** not applicable.
- **Delivery:** neither a repository pull request nor an ops step. The residual
  this record found (section 6: cron deliveries arriving hours late, with the
  detector arriving just as late) is the runner's clock, not this repository's;
  a repo-side change cannot make a delivery earlier than GitHub schedules it.
- **What is left for a person:** nothing in this card's scope. If the late
  delivery ever recurs, the check-run `created_at` against the cron in
  `release-slot.yml:17` is the measurement, and the red still lands.

Two candidate follow-ups are deliberately **not** recommended here, so that
nothing is smuggled into a docs card: a delivery-lag alarm (compare a scheduled
run's `created_at` with its cron and red when the lag exceeds ~30 minutes), and a
longer retention for `release-decision.json`. Either would be a code change and
would need its own card before it is worked; this record files none, because it
recommends no code change.

## 10. What this record did not touch

The watchdog's detector and marker, `#1318`'s replay, the cadence in ADR
0008/0024, the failed `v0.5.1` tag, and `.github/workflows/**` — all unchanged.
No run was re-dispatched, no tag or release was written, and `#1439`'s in-flight
run and `#1374`'s `slot-late` reading are left as they are.
