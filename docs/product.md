# Product

Fledge's promise is specific: a repository that grows itself through **one good
pull request at a time**, under human review, in a product a maintainer actually
wants to open. This page is the product thesis. It is what the issue list is
filtered through, not a summary of the issue list.

## The one loop

```
connect a repository -> state a goal -> Fledge opens one focused PR
-> the person reviews the diff, tests, CI and cost -> merge -> repeat
```

Everything Fledge builds must make this loop faster, safer, clearer or more
pleasant. If it does not, it is operator scaffolding at best and feature bloat at
worst.

## Product identity

- **The quiet maintainer.** Fledge is not a dashboard you visit; it is a
  contributor that does one useful thing and tells you when it needs a decision.
- **The repository is the product.** Decisions, rules, skills and evidence live
  in the repo; Fledge keeps the loop and the audit.
- **Proof over promises.** Every claim is a diff, a test, a check, a cost, a
  source link or an honest unknown.
- **Calm, finite, legible.** One active job per repository by default, explicit
  budgets, no infinite feed, no generic chat, no wall of metrics.
- **Human authority.** A person merges. Auto-merge is an explicit maintainer
  opt-in, never a default.
- **Software RSI, not an experiment lab.** Fledge improves two things: the
  repository (code, tests, docs, CI) through normal PRs, and the development
  strategy that produces those PRs (rules, skills, prompt sections, rubric,
  templates). Datasets, evidence and promotion are internal plumbing; only
  improved outcomes and a single approval action surface.

## Principles

1. **One next action.** Every screen answers "what needs me now?" and offers one
   primary action; everything else is secondary.
2. **Progressive disclosure.** Simple by default; the operator view exists, but
   is not the home.
3. **Explain the work, not the machinery.** No internal codes, role jargon or raw
   IDs in the primary path.
4. **Show the proof.** SHA, diff, tests, CI, cost, sources and unknowns are one
   click from the decision.
5. **Fail closed, say why, offer the next step.** No confident zero, no silent
   skip, no dead end.
6. **Repo-native.** Rules and skills are reviewable files; decisions are linked
   to real commits and PRs.
7. **Finite by design.** Budgets, concurrency, retention and scope are explicit;
   no runaway autonomy.
8. **Delight is a feature.** Fast first PR, calm copy, bilingual, mobile,
   keyboard, accessibility, no unnecessary choice.

## Anti-patterns

- A control-plane home page with every repository, every job and every metric at
  once.
- A generic chat product bolted onto a repository tool.
- A dataset/experiment console that is not tied to a repository outcome.
- A settings maze before the first PR.
- Adding a capability without a user job it makes easier.
- Vanity dashboards that do not change a decision.
- A second agent runtime, a shell runner, a git mirror or a public board that
  does not grow the repo.

## Feature admission test

A feature is admitted only when it answers at least two of these with evidence:

1. Does it reduce time-to-first-good-PR or time-to-merge for a real maintainer?
2. Does it increase trust in a decision (proof, provenance, honest failure, cost,
   scope)?
3. Does it reduce the number of concepts or clicks needed for the one loop?
4. Does it make a returning maintainer more likely to open Fledge this week?
5. Does it remove a class of human rescue (a stuck job, a bad plan, an unclear
   failure)?

If it only adds a surface, it is deferred. If it serves an operator but not the
loop, it goes behind the operator view.

## Success measures

- Median time from connecting a repo to the first merged PR.
- Median time from a ready PR to a human merge decision.
- Human-rescue rate: jobs that needed an operator to unstick, answer or retry.
- Weekly returning repositories (the product is used again without a prompt).
- Percentage of jobs with complete evidence (SHA, diff, test, CI, cost, sources).
- Qualitative: "I would recommend this to another maintainer."

---

_Read at `main` `7d676fcbda57c2c09c1f2d065168a85ad9d94ee9` (2026-12-06)._
