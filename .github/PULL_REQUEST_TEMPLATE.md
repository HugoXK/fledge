Written-by: <HugoXK | HugoXK-bot | Fledge Platform Dev-1 … Dev-5>
<!-- pr-lint compares this whole string with `authors` in
     .github/agent/review-policy.json on the first non-empty line. "Fledge Dev 1",
     "Dev 3" and "Fledge Lead" are refused: a role is not an identity. Nothing may
     precede this line, and a heading is not a name. -->
Author: <the Bot identity that wrote this tip>
<!-- Carried for the review format; pr-lint never reads this line. -->

Fixes #N
<!-- Closes one card. A same-area bundle replaces this with a `Bundle: #a, #b`
     line and one `Fixes #a` line per card in that set, at most six. -->

## What changed

<!-- One paragraph. -->

## Why

<!-- The failure or product need. -->

Ran:
- `<command>` — pass
Not run: <what was not run, and why>
<!-- Both evidence lines must start a line of their own: "## Ran" and
     "## Not run" are refused as headings, and a `Ran:` inside a code fence is a
     quotation, not evidence. -->

## Security notes

<!-- Tokens, permissions, SSRF, quota, or "none". Add a Docs-not-needed line only
     when the docs really say nothing about this change; carrying it as boilerplate
     here would make pr-lint's doc-ownership check skip every pull request copied
     from this template. -->
