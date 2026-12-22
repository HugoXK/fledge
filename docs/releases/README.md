# Release ledger

`abandoned.json` is the owner's record of a version whose tag exists but whose
publish will never complete. A tag is immutable: redirecting or deleting it is
refused by the release tag ruleset, and re-dispatching the same tree only
reproduces the same failure. The version number stays consumed, so the release
feed would silently skip it unless the next release says it carries the change
past.

Two readers consume this file:

- `scripts/release-plan.mjs` refuses to plan the next version while the highest
  tag has neither a GitHub Release nor an entry here (`unreleased-tag`). A gap is
  therefore a recorded decision, never an accident. An entry whose
  `supersededBy` names the published release that carried its changes is
  evidence only: the planner no longer lists it in `supersedes`, so a release
  body does not claim the same versions forever.

  The refusal has one exception, because the tag job of a run writes the tag and
  dispatches `release.yml` at it in the same run: when a run for that tag is
  still `queued`/`in_progress` and was created within the last 15 minutes, the
  planner answers `publishing-tag` (green) instead of `unreleased-tag` — the
  Release exists minutes later. A finished run that produced no Release, or no
  run at all, keeps the refusal: that is the broken chain this must still catch.
  The window keeps a hung run from turning the guard off for good.

  The count window is the newest tag that carries a GitHub Release. When the
  newest tag is recorded abandoned, the planner still reads that tag for the
  refusal and still names it in `supersedes`, but counts merged pull requests and
  features from the newest published tag below it; counting from the abandoned
  tag's own commit would drop the changes that release carries past (#2134). If
  no published tag exists below it, the window is empty and the plan fails closed.
- `scripts/lib/release-tag.mjs` answers `skip` for an abandoned tag, so the
  weekly tag job stops re-dispatching a publish that cannot succeed.

The tag job reads the ledger at the tip **and** at the release commit it is
judging. A scheduled run judges an older release commit, but the decision to
abandon a tag is necessarily written after that commit, when the publish fails;
reading only the target would never see it.

Adding an entry is a normal reviewed change: name the tag, the commit it points
at, the pull request that produced it, the failing gate with the first error
line, and the release that carries the change. Do not add an entry to hide a
transient failure that a retry can still fix; the weekly retry is the recovery
path for those.

The two entries recorded on 2026-12-04 are the releases that exposed the
tag-before-gate defect: `v0.5.1` failed the architecture size ratchet and
`v0.6.0` failed a coverage fixture that inherited the release event. Their
changes shipped in `v0.5.2` and `v0.6.1`; the tag and the version number remain
as the audit trail.
