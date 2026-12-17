# UI tokens

The console is server-rendered HTML styled by one stylesheet, `public/app.css`.
This page is the contract for its design tokens: every colour, space, radius,
font size and duration is named in the `:root` block and used through `var()`.
Components, states and responsive rules are documented with the issues that add
them; this page only fixes the names and the values.

## Token table

| Group | Token | Value | Used for |
|---|---|---|---|
| Surface | `--bg` | `#0b100e` | page background |
| Surface | `--bg-soft` | `#0e1512` | alternate page background |
| Surface | `--panel` | `#101814` | cards |
| Surface | `--panel-2` | `#16211b` | raised panel, lightest surface |
| Surface | `--surface-sunken` | `#0c130f` | inset blocks (lists, forms) |
| Surface | `--surface-inset` | `#0e1612` | inline code, chips, option rows |
| Surface | `--surface-raised` | `#121c17` | bubbles, tooltips |
| Surface | `--field` | `#0c130f` | input, textarea, select |
| Surface | `--track` | `#080d0a` | progress track |
| Surface | `--paper` | `#f7faf5` | the white workspace iframe |
| Surface | `--raised-top` | `#141f19` | gradient start of a raised card |
| Surface | `--raised-bottom` | `#0e1511` | gradient end of a raised card |
| Line | `--line` | `#223028` | default border and divider |
| Line | `--field-line` | `#6f8376` | input, textarea, select resting boundary (4.04:1 on `--field`) |
| Line | `--line-strong` | `#33453a` | emphasised border |
| Line | `--row-line` | `#1d2a22` | table row divider |
| Line | `--scroll-track` | `#5a6b5e` | .table-scroll scrollbar track, 641-960px only (4.74:1 on `--panel`) |
| Line | `--scroll-thumb` | `#c4d1c6` | .table-scroll scrollbar thumb, 641-960px only (3.16:1 on `--scroll-track`) |
| Text | `--text` | `#e9efe9` | body copy and headings |
| Text | `--muted` | `#b3c0b5` | secondary copy |
| Text | `--muted-2` | `#94a398` | 10-13px meta text: `.fine`, `<small>`, `.count`, `.foot`, table headers |
| Text | `--lede-ink` | `#c2cec4` | landing page lede |
| Text | `--tip-ink` | `#e2eae4` | tooltip body |
| Accent | `--accent` | `#8fbfa8` | links, focus ring, selected state |
| Accent | `--accent-strong` | `#2f6b57` | primary button fill |
| Accent | `--accent-hover` | `#3b7d65` | primary button hover |
| Accent | `--accent-ink` | `#f4f8f2` | text on the primary fill |
| Accent | `--brand` | `#c49a5a` | brand mark, highlight (sage) |
| Accent | `--brand-2` | `#8fb39a` | brand mark gradient end (sand) |
| Accent | `--good` | `#8fbfa8` | success |
| Accent | `--warn` | `#d6a75b` | warning |
| Accent | `--danger` | `#e08a7e` | error |
| Accent | `--mint` | `#8fbfa8` | feature accent |
| Accent | `--blue` | `#9fb4bd` | feature accent |
| Accent | `--violet` | `#b7a3c2` | feature accent |
| Accent | `--mark-ink` | `#0b100e` | letter inside the brand mark |
| Accent | `--badge-bg` | `#1b2a22` | neutral badge fill |
| Accent | `--badge-ink` | `#c5d2c8` | neutral badge text |
| Spacing | `--space-1` | `4px` | tightest gap |
| Spacing | `--space-2` | `8px` | inline gap, chip padding |
| Spacing | `--space-3` | `12px` | list row gap |
| Spacing | `--space-4` | `16px` | card padding |
| Spacing | `--space-5` | `24px` | section gap |
| Spacing | `--space-6` | `32px` | block gap |
| Spacing | `--space-7` | `48px` | page section |
| Spacing | `--space-8` | `64px` | hero spacing |
| Type | `--text-xs` | `12px` | eyebrow, table header, badge |
| Type | `--text-sm` | `13px` | `.fine`, meta lines |
| Type | `--text-md` | `14px` | table cell, list item |
| Type | `--text-lg` | `16px` | card heading |
| Type | `--text-xl` | `19px` | section heading |
| Type | `--text-2xl` | `32px` | page heading |
| Radius | `--radius-xs` | `4px` | small chips and inline code |
| Radius | `--radius-sm` | `6px` | controls, inputs and small panels |
| Radius | `--radius-md` | `8px` | rows, inputs and inset blocks |
| Radius | `--radius-lg` | `10px` | feature, hero and dialog shells |
| Radius | `--radius` | `10px` | the card shell |
| Radius | `--radius-pill` | `999px` | badges, pills and the meter |
| Motion | `--motion-fast` | `120ms` | hover, colour change |
| Motion | `--motion-base` | `180ms` | layout and opacity change |
| Motion | `--ease` | `cubic-bezier(0.2, 0.7, 0.3, 1)` | standard easing |
| Motion | `--shadow` | 0 8px 24px rgba(0, 0, 0, 0.28) | menus, popovers and dialogs only |
| Layout | `--touch` | `44px` | minimum height for a tappable control |
| Layout | `--content` | `1180px` | content max width |
| Layout | `--nav-h` | `61px` | section nav height; `scroll-margin-top` reads it so an anchor clears the bar |
| Layout | `--mono` | `ui-monospace, …` | code and numeric columns |
| Layout | `--display` | `"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, "Songti SC", "Noto Serif CJK SC", serif` | serif display face for `h1`, the wordmark and the hero heading |
| Layout | `--page-pad` | `clamp(16px, 4vw, 32px)` | page and header horizontal padding |
| Layout | `--section-gap` | `clamp(24px, 4vw, 48px)` | page and section rhythm |
| Layout | `--card-pad` | `clamp(18px, 2.4vw, 28px)` | card padding |

The console's card budget is part of that rhythm: counting the exact `class="card"`
attribute only, `test/layout.test.ts` caps `/dashboard` at 4 (base 5: four plain
cards plus the pending-action queue — the notification banner renders
`class="card notices"` and that metric never sees it), `/settings` at 3 (base 4)
and `/admin` at 5 (base 9). A block leaves the card system by dropping the
box chrome, not by renaming the class: `.band` and `.sub` paint no panel.

### Alpha tints

Every rgba() a component rule paints is one of these tokens, so a palette change
never leaves a blue focus ring behind: `rgba()` cannot name a solid token and
keep its alpha.

| Family | Token | Value | Used for |
|---|---|---|---|
| accent | `--accent-a05` | rgba(143, 191, 168, 0.05) | 5% accent tint |
| accent | `--accent-a10` | rgba(143, 191, 168, 0.10) | 10% accent tint |
| accent | `--accent-a12` | rgba(143, 191, 168, 0.12) | 12% accent tint |
| accent | `--accent-a16` | rgba(143, 191, 168, 0.16) | 16% accent tint |
| accent | `--accent-a18` | rgba(143, 191, 168, 0.18) | 18% accent tint |
| accent | `--accent-a26` | rgba(143, 191, 168, 0.26) | 26% accent tint |
| accent | `--accent-a32` | rgba(143, 191, 168, 0.32) | 32% accent tint |
| accent | `--accent-a34` | rgba(143, 191, 168, 0.34) | 34% accent tint |
| accent | `--accent-a42` | rgba(143, 191, 168, 0.42) | 42% accent tint |
| brand | `--brand-a08` | rgba(196, 154, 90, 0.08) | 8% brand tint |
| brand | `--brand-a10` | rgba(196, 154, 90, 0.10) | 10% brand tint |
| brand | `--brand-a14` | rgba(196, 154, 90, 0.14) | 14.000000000000002% brand tint |
| brand | `--brand-a28` | rgba(196, 154, 90, 0.28) | 28.000000000000004% brand tint |
| brand | `--brand-a30` | rgba(196, 154, 90, 0.30) | 30% brand tint |
| brand | `--brand-a35` | rgba(196, 154, 90, 0.35) | 35% brand tint |
| warn | `--warn-a12` | rgba(214, 167, 91, 0.12) | 12% warn tint |
| warn | `--warn-a14` | rgba(214, 167, 91, 0.14) | 14.000000000000002% warn tint |
| warn | `--warn-a28` | rgba(214, 167, 91, 0.28) | 28.000000000000004% warn tint |
| warn | `--warn-a30` | rgba(214, 167, 91, 0.30) | 30% warn tint |
| warn | `--warn-a32` | rgba(214, 167, 91, 0.32) | 32% warn tint |
| danger | `--danger-a08` | rgba(224, 138, 126, 0.08) | 8% danger tint |
| danger | `--danger-a10` | rgba(224, 138, 126, 0.10) | 10% danger tint |
| danger | `--danger-a14` | rgba(224, 138, 126, 0.14) | 14.000000000000002% danger tint |
| danger | `--danger-a26` | rgba(224, 138, 126, 0.26) | 26% danger tint |
| danger | `--danger-a35` | rgba(224, 138, 126, 0.35) | 35% danger tint |
| danger | `--danger-a40` | rgba(224, 138, 126, 0.40) | 40% danger tint |
| danger | `--danger-a58` | rgba(224, 138, 126, 0.58) | 57.99999999999999% danger tint |

## Naming rules (命名规则)

- `--<group>-<step>` for a scale (`--space-3`, `--text-lg`, `--radius-md`) and
  `--<role>` for a single value (`--bg`, `--accent`, `--touch`).
- A token names a role, never a colour or a size: `--danger`, not `--red-2`;
  `--space-4`, not `--margin-16`.
- Steps increase with size and stay monotonic, so a component can move one step
  without inventing a value.
- A colour that only exists to give a tint to a surface is a surface token
  (`--surface-*`), not a `rgba()` literal repeated in a rule.
- No new token without a row in this table. Test `test/uiTokens.test.ts` fails
  when a token exists in `:root` and this page does not name it.

## Chinese typography (中文排版)

The console renders both locales from one stylesheet, so a heading rule tuned for
Latin is used for Chinese too. Latin heading tracking is negative — `h1` at
`-0.02em`, `.brand` at `-0.03em`, `.workspace-user h1` and `.stat strong` at
`-0.045em` — which tightens a Latin word and sets a Chinese heading as a solid
block, because a Chinese glyph is square and already carries its own side
bearing. The base stack is Latin-first, so a Chinese run inside an English
sentence falls through two Latin faces before it reaches a CJK one and is set in
two faces on one line.

`public/app.css` keys a `:lang(zh)` block off `<html lang="zh-CN">`, which
`src/views/layout.ts` already renders. The rules:

- Every heading rule that carries negative tracking has a `:lang(zh)`
  counterpart whose `letter-spacing` is `0`; the Latin rules keep theirs.
- `h1`, `.hero-copy h1` and `.stat strong` get a taller Chinese `line-height`
  (`1.18`, `1.14`, `1.15`). A Chinese rule never declares a different
  `font-size`, so the locale changes the texture, never the scale.
- `html:lang(zh) body` sets a CJK-first `font-family` and nothing else: the base
  rule at `:215` is the `font` shorthand, so re-declaring `font` there would
  reset the size and the line-height this block exists to protect.
- Nothing is downloaded: the stack names faces the platform already has, so the
  CSP and the request count are unchanged.

`test/chineseTypography.test.ts` computes those relationships from
`test/cssRules.ts`'s `parseRules` — coverage, scale equality, line-height, the
stack — and pins the precondition that a Chinese render declares
`<html lang="zh-CN"`, without which no `:lang(zh)` rule can match. The 360/768
overflow half belongs to the visual matrix (`## Visual matrix (多设备视觉矩阵)`),
not to a second harness.

## Surfaces, radii and accents (#229)

The templates carry no layout of their own. `src/views/pages.ts` used to hold 25
inline `style="` attributes — 13 of them `flex:1`, the rest four different
spacing values, one 90px width and one right alignment — which is how the same
card ended up with a 10px corner in one view and a 12px corner in another. Three
rules replace them:

- **One spacing vocabulary.** A view asks for `.grow`, `.mt-12`, `.mt-14`,
  `.mt-16`, `.mt-24`, `.mb-6`, `.mb-12`, `.more-note`, `.text-right` or `.w-90`,
  declared once in `public/app.css`. A view that needs a fifth offset adds it
  there, not in an attribute. The only inline style left in a view is the quota
  meter's fill width, which is data (`used / initial`), not layout.
- **One radius scale.** Every `border-radius` in the stylesheet is one of the six
  Radius rows above; raw pixel corners are gone. `50%` stays legal for a circle.
- **One interactive accent.** `--accent`, `--accent-strong`, `--accent-hover` and
  `--accent-ink` are the only colours an interactive control may use — buttons,
  links, the current nav item, focus rings, selected chips, pills and badges.
  `--brand`, `--brand-2` and `--mint` are decoration only: the wordmark gradient
  and the meter's fill. A coloured panel never stands for something clickable.
- **One calm surface.** A section is a flat band with a 1px top rule; only the
  current action panel and dialogs carry a `--panel` fill and a border. The page
  uses one background, so the content, not the chrome, carries the hierarchy.

`test/uiSurfaces.test.ts` pins all three, including the count (`pages.ts` may
carry exactly one `style="`).

## Flight-deck foundation (#547)

The console reads as a working instrument, not as a warm-cream or dark-blue
AI template: cool graphite and mineral surfaces, sage/pine action, and brass as
the only warm note. The token names are unchanged, so a view written against
`var(--panel)` or `var(--accent)` did not move; only the values did.

- **One accent, cool.** `--accent` is sage in dark (`#8fbfa8`) and pine in light (`#2f6b57`)
  on every control and link. The brand pair is decorative: `--brand` is sage and
  `--brand-2` sand, so the wordmark gradient and the feature accents never read
  as something clickable, and the `--blue`/`--violet` feature hues are
  desaturated for the same reason.
- **A serif display face.** `h1`, `.brand` and `.hero-copy h1` set `--display`
  (Iowan Old Style / Palatino / Georgia / Songti SC / Noto Serif CJK SC); body
  copy keeps the system sans stack, and `--mono` stays for code and numeric
  columns. The CJK faces sit in the display stack so a mixed heading keeps one
  texture.
- **Smaller, flatter surfaces.** Radii are 4 / 6 / 8 / 10 with `--radius` 10,
  a card is a flat section with a 1px top rule; only the action panel and dialogs carry a `--panel` fill, and the one
  `--shadow` (`0 8px 24px`, the tightest the direction allows) is reserved for
  menus, popovers and dialogs; a card carries a border instead of a shadow.
- **No uppercase eyebrow.** The 12-13px meta text keeps its size and colour and
  sets its own case; the letter-spaced uppercase labels that made every section
  look like a landing page are gone.

`test/uiTokens.test.ts` pins the palette values, the serif/sans split and the AA
pairs; `test/lightTheme.test.ts` pins that the light palette is complete, light
and readable.

## Email shell (#468)

Every transactional email is rendered through `emailShell()` in
`src/email/templates.ts`, so job, digest, approval, quota, trial and test mail
share one frame instead of each builder carrying its own markup:

- **One table measure.** The card is a `role="presentation"` table at
  `width:100%;max-width:640px;box-sizing:border-box`, inside a fluid outer table
  with `width="100%"`. Outlook drops `max-width` from a `<div>`, so the 640px
  measure lives on the table; a 360px client narrows it instead of scrolling
  horizontally.
- **Inline styles only.** There is no `<style>` block, `<link>`, `@import`, web
  font or remote image. The head carries the dark-mode pair
  `<meta name="color-scheme" content="light dark">` and
  `<meta name="supported-color-schemes" content="light dark">`; the shell does
  not add a `prefers-color-scheme` media query, because that would need the
  forbidden `<style>` block.
- **One wordmark and footer.** The card opens with the `Fledge` wordmark and
  closes with the FlyBot line plus docs (`https://docs.fledge.hugoxk.online/`)
  and status (`https://hugoxk.online/status/`) links.
- **Text parity.** Every builder returns a `text` part beside the HTML; it keeps
  the same job, repository, PR, issue, score and link facts in a plain readable
  form rather than a stripped summary.
- **Failure stays loud.** The job-failure and digest failure headings keep the
  `#b42318` red banner, and the subject lines keep their `[Fledge] 任务失败` /
  `[失败 N]` marker. The shell never owns the subject, so the marker cannot drift.
- **Escaped values.** Every interpolated user, repository, URL, summary and error
  value passes through `escapeHtml` before it enters the shell; `test/emailShell.test.ts`
  pins the shell contract, the mobile width discipline, text parity, the failure
  banner and that escaping.

## Contrast (对比度)

Text must reach WCAG 2.1 AA — 4.5:1 — on every surface it can be painted on,
because most of the console's meta text is 10-13px. `test/uiTokens.test.ts`
computes the ratios from `:root` instead of trusting the palette:

- `--muted-2` paints the 10-13px meta text and used to fall below AA on the
  surface it lands on most (`4.13:1` on `--panel-2` at `#6f7a8a`). It is
  `#a99f91` in dark: 7.50 / 7.23 / 7.05 / 6.71 on `--bg`, `--bg-soft`, `--panel`
  and `--panel-2` in that order, and `#6d6355` in light: 5.79 on `--panel` and
  5.37 on `--panel-2`. It stays dimmer than `--muted` (`#c8bfb1`, 10.74 / 10.37
  / 10.10 / 9.62 on the same dark surfaces; `#5b5348`, 7.44 on the light
  `--panel`), so the hierarchy is unchanged.
- `--accent-ink` on `--accent-strong` is 4.61:1 in dark (`#120d08` on
  `#c2602f`) and 6.90:1 in light (`#fffdf8` on `#93401f`) — the primary button
  passes in both palettes.
- The 641-960px table scrollbar is a graphical object too, so `--scroll-track`
  and `--scroll-thumb` keep 3:1 against `--panel` and against each other: 4.74
  and 3.16 in dark, 3.87 and 3.11 in light.
- The resting field boundary is non-text, so it answers a different rule:
  WCAG 2.2 1.4.11 asks 3:1 for the visual information that identifies a
  control, and a fill is not that information — `--field` is 1.03:1 against
  `--panel` in dark and 1.00:1 in light, so the hairline was the only edge a
  field had. `--field-line` carries it: `#7d7266` in dark (4.04 on `--field`,
  3.91 on `--panel`, 3.73 on `--panel-2`) and `#8a7f6d` in light (3.87 on
  `--field` and `--panel`, 3.59 on `--panel-2`, 3.50 on `--bg`). `--line`
  stays the surface divider so cards, tables and panels do not move (#596).
- A new text colour is added together with a row in the test's contrast list, so
  the ratio is checked in CI rather than in a browser.

## Light theme (浅色主题)

The console ships two palettes over one token set. A component asks for
`var(--panel)` and `var(--text)`; it never tests the scheme, and no view gained a
branch for it (#467). The token table above lists the dark palette, which is the
default; the light palette redefines the same colour names:

| Group | Token | Dark | Light | Light ratio |
|---|---|---|---|---|
| Surface | `--bg` | #0b100e | #eef1ea | `--text` 14.59:1
| Surface | `--bg-soft` | #0e1512 | #e8ece4 | `--muted-2` 4.82:1
| Surface | `--panel` | #101814 | #f8faf5 | `--muted-2` 5.49:1
| Surface | `--panel-2` | #16211b | #f0f3ec | `--muted-2` 5.15:1
| Surface | `--surface-inset` | #0e1612 | #e6eae2 | `--text` 13.66:1
| Surface | `--field` | #0c130f | #ffffff | `--text` 16.65:1
| Line | `--line` | #223028 | #d4dbd0 | 1px divider, non-text
| Line | `--field-line` | #6f8376 | #7b887c | 3.71:1 on `--field` and `--panel`, 3.31:1 on `--panel-2`, 3.25:1 on `--bg`
| Line | `--scroll-track` | #5a6b5e | #7d8a80 | 3.43:1 on `--panel`, 3.24:1 on `--scroll-thumb`
| Line | `--scroll-thumb` | #c4d1c6 | #2f3b33 | 11.14:1 on `--panel`
| Surface | `--header-bg` | rgba(11, 16, 14, 0.78) | rgba(238, 241, 234, 0.86) | translucent sticky row; its ink is `--text`/`--muted` at the ratios above
| Surface | `--chip-bg` | rgba(255, 255, 255, 0.03) | rgba(20, 30, 24, 0.04) | translucent account pill; its ink is `--muted`/`--muted-2`
| Text | `--text` | #e9efe9 | #18201b | 14.59:1 on `--bg`
| Text | `--muted` | #b3c0b5 | #4e5b52 | 6.79:1 on `--panel`
| Text | `--muted-2` | #94a398 | #5c695f | 5.49:1 on `--panel`, 5.15:1 on `--panel-2`
| Accent | `--accent` | #8fbfa8 | #2f6b57 | 5.94:1 on `--panel`, 5.48:1 on `--bg`
| Accent | `--accent-ink` | #f4f8f2 | #ffffff | 8.30:1 on `--accent-strong`
| Accent | `--brand` | #c49a5a | #8a5d26 | 5.44:1 on `--panel`
| Accent | `--brand-2` | #8fb39a | #3f6b57 | 5.79:1 on `--panel`
| Accent | `--good` / `--mint` | `#8fbfa8` | `#2f6b57` | 5.42:1 on `--panel` |
| Accent | `--warn` | #d6a75b | #8a5d26 | 5.44:1 on `--panel`
| Accent | `--danger` | #e08a7e | #a83e36 | 5.87:1 on `--panel`
| Accent | `--badge-ink` on `--badge-bg` | `#d0c6b7` / `#241f1a` | `#4a4237` / `#ece5d8` | 7.89:1 |

How it is selected:

- The system preference works with JavaScript off:
  `@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { … } }`.
  The dark palette is plain `:root`, so the stylesheet paints the right theme on
  the first frame — no class is added after load and there is no flash.
- An explicit choice wins over the system: `:root[data-theme="light"]` and
  `:root[data-theme="dark"]` re-declare the colours and pin `color-scheme`.
  `:root` carries `color-scheme: light dark`, so form controls, scrollbars and
  the selection colour follow the palette instead of the operating system.
  `::selection` uses `var(--text)`, which is dark ink on the pale tint in the
  light palette.
- `--paper` is `#fffdf8` in both palettes: it paints the workspace iframe, which
  stays the warm white the palette calls paper. `--accent-ink` is the ink on the
  primary fill, so it is dark in dark mode (`#120d08` on copper) and paper in
  light mode (`#fffdf8` on `#93401f`); it is never a fixed `#ffffff`.
- The light declarations appear twice (media query and attribute selector)
  because the two cannot share a declaration block; both are kept in step by
  `test/lightTheme.test.ts`, which reads each block out of the stylesheet,
  rejects a missing or extra colour token, and recomputes every ratio above with
  the same WCAG formula as `test/uiTokens.test.ts`.
- `--shadow` is the one editorial shadow, `0 8px 24px rgba(29, 26, 22, 0.14)` in
  light and `0 8px 24px rgba(0, 0, 0, 0.28)` in dark; only menus, popovers and
  dialogs consume it, and a card keeps its 1px border instead. It is a shadow,
  not text, so it carries no contrast requirement.
- **The reader can choose** (#657). The preference is saved by
  `GET /theme/system|light|dark` (an unknown mode is a 404 and `next` is
  same-origin only), so the server renders the palette on the first frame — no
  class is added after load and there is no flash. `data-theme` on `<html>` is
  always present: `system` inherits, `light` and `dark` override.
- **The choice follows the person** (#1238). A signed-in request to that route
  stores the choice in `users.theme` as well as the `fledge_theme` cookie, and the
  renderer reads stored → cookie → OS default; `NULL` means "nothing stored", so
  an existing row keeps answering from the cookie. A signed-out visitor writes no
  row and gets exactly the cookie-only behaviour the page had before.
- `system` is announced as **two** `<meta name="theme-color">` tags, one per
  `(prefers-color-scheme: …)` value, plus `color-scheme: light dark`; an explicit
  choice pins one colour and its scheme. A media query cannot read a custom
  property, so the two colours are the palette's `--bg` values in
  `src/views/theme.ts`, and `test/theme.test.ts` keeps them equal to the
  stylesheet's `--bg`.
- The control is one 44px icon button in the header, not three text links
  reading as `AutoLightDark`. Its `<summary>` shows the saved mode (auto/sun/moon
  through `data-theme`) and opens a `<details>` menu with the three choices. Each
  option is an icon plus a label and keeps the 44px touch floor; the saved choice
  carries `aria-current="true"`. The menu is plain links, so it works without
  JavaScript, and it is available signed-out because it no longer lives inside
  the signed-in navigation panel. On a phone the popover is pinned to the viewport under the header,
  so it cannot open past either edge whichever side the summary sits on; the
  quota pill is the one item that may leave the 420px row, never a 44px target.
  Below 360 the same row has to fit 320, the reflow width WCAG 1.4.10 names, so
  the 359px band takes the slack out of the spacing — the side padding, the row
  gap, the language switch's frame and the sign-out button's own padding — and
  every destination and 44px target stays (#950).
- **The command palette is one trigger and one search surface** (#1237). The
  header slot is empty in the server HTML; `public/app.js` creates the
  `palette-trigger` button from `data-trigger-label` on `#command-palette`, so a
  no-JavaScript reader keeps today's header and the dialog has no way to open.
  The dialog itself is server-rendered because the entry set is per viewer: the
  five action links, three theme links and two density links are plain `<a
  href>` rows, and the `管理 / Admin` row appears only when `!preview &&
  isAdminRole` — the exact condition of the nav item at `src/views/layout.ts:254`.
  Inside the dialog one listbox (`role="listbox"`, `aria-activedescendant` on the
  filter input, `aria-live="polite"` result count, a worded empty state) is the
  whole keyboard model: Cmd/Ctrl+K opens, typing filters on the bilingual
  `data-command-label`, arrows move, Enter follows the active row's link, Escape
  closes and returns focus to the trigger. The trigger is a 44px target beside
  the theme menu, so it leaves the header row below 641px: that row already
  spends its 320px budget on brand, theme, language, account and the menu toggle
  (#950), and a sixth target measured 416px wide inside a 360px viewport. On a
  phone only Cmd/Ctrl+K opens the palette; the dialog and the shortcut are the
  same. The theme and density rows keep
  `?next=` so the reader lands back on the page they opened the palette from, and
  the palette never posts, fetches, or carries a `command_key` or approval token.

### Provider metadata (提供方元数据)

The provider add/edit form keeps the primary path to label, Base URL, API key and
provider status. Region and data-policy URL are optional advanced metadata under
an `Advanced` disclosure: the region is a label used only when a repository sets
a region constraint, and the data-policy link is recorded for review, not
fetched. Empty values mean the provider does not declare them.

## Schedule builder (排期构建器)

`/schedule` is a product surface, not an operator console. The primary path is a
mode picker:

- Every N minutes/hours (`interval`), Every day at a time (`daily`), Weekdays at
  a time (`weekdays`), Weekly on a weekday (`weekly`), Monthly on a day
  (`monthly`) and Advanced cron (`custom`).
- Time uses a native `time` input; interval uses a number plus a unit select;
  weekday and day-of-month are selects; the timezone is a select of common IANA
  zones and the browser's zone is selected when script is available.
- `from`, `start_at` and `end_at` live under an optional advanced disclosure. A
  reader who only wants "every weekday at 09:30" never sees cron syntax or an
  ISO offset.
- Advanced cron remains available with the existing planner validation and the
  same local/UTC/offset/skipped preview table.

The server builds the planner input from `mode`, so the JSON preview and the page
cannot disagree, and JavaScript only hides the groups that do not match the
selected mode. With script off every group renders and the server still builds
from the selected mode.

### Admin modules (管理页工具入口)

The admin page is titled **Admin console / 管理控制台**, not Approvals & quota.
The opening paragraph names the role and the audit logging but carries no tool
links. Product metrics, Webhook deliveries, Deployments, Audit and jobs and
Preview trials are module tiles below the primary sections. A tile is one link
with a title, a one-line purpose and an "Open" action; it keeps the 44px touch
floor. Metrics and webhooks are rendered for superadmins only.

### Section navigation (区块导航)

The admin page orders its sections by the admin's work: Pending, Users, Jobs,
Audit, Release, Backups. The release facts and release chain are one `Release`
section. The sticky section nav is a tab row with a 2px underline on the current
item, 44px targets and horizontal scrolling on narrow screens; it is not a row of
pill buttons. An empty release chain is an expected state, and its operator
command stays under a disclosure with a `<DATA_DIR>` placeholder instead of the
real host path.

`/settings` is the one documented exception: below 961px it uses the same chip
strip, and from 961px up the same four links become a sticky left rail beside the
cards (`.settings-shell`), with a 2px left rule on the current group. One
`<nav class="section-nav">`, one set of links, both layouts by media query.

## Console states (控制台状态)

Every list, panel and stream in the console renders through `renderState` in
`src/views/states.ts`, so the five states cannot drift apart again. The markup
and the accessibility contract are fixed:

| State | Marker | Role | What it must carry |
|---|---|---|---|
| loading | `aria-busy="true"` | `status` | skeleton lines, never a spinner with no text |
| empty | `data-state="empty"` | `status` | a sentence and the next step as a link |
| error | `data-state="error"` | `alert` | the reason and a `Try again` action |
| success | `data-state="success"` | `status` | the result and where to go next |
| disabled | `aria-disabled="true"` | `data-state="disabled"` | the reason, and no working control |

- The icon is one inline `<svg>` per state from a literal map in
  `src/views/states.ts`: all five share one `viewBox`, `stroke="currentColor"`
  follows the state's own colour rule, and `aria-hidden="true"` plus
  `focusable="false"` keep the `<strong>` title the only announcement. The size
  comes from `.state-icon svg` in the stylesheet, never from an attribute, and no
  icon package, remote asset or CSP entry is involved.
- `stateCell(colspan, …)` is the table form; a table that still renders a bare
  `<td colspan class="muted">` is a leftover, not a style choice.
- A **control** mark is not a state icon and does not live in `states.ts`. The
  banner dismiss and the feedback close (`src/views/layout.ts`), the info tip and
  the finished setup step (`src/views/pages.ts`) draw from `icon(name, size)` in
  `src/views/icons.ts`, on the same `viewBox="0 0 24 24"` grid, with
  `stroke="currentColor"`, `aria-hidden="true"` and `focusable="false"`, and no
  colour literal in the stylesheet. Before it, those four sites typed `×`, `!`
  and `✓`: a typed glyph is drawn by whatever face the platform picks, so the
  same button was a different weight and baseline per OS and read as Latin
  punctuation inside a Chinese sentence. `test/layout.test.ts` now renders
  `/settings`, `/dashboard` and the shell and fails on any control whose whole
  visible content is one of those characters, so the next component does not
  type one again.
- The disclosure marker follows the same rule one layer down: a `<summary>`'s
  `::before` carries `content: ''` and draws its triangle from border geometry in
  `var(--accent)` (`.secondary`, `.job-more`, `.job-detail`), because generated
  `content` text can join the summary's accessible name and is set in whatever
  fallback face the platform picks. The sheet may not type a symbol as `content`
  anywhere, and `test/layout.test.ts` reads the stylesheet for that — the markup
  guard above cannot see generated content, which is not in `textContent`.
- The dashboard's decision queue (`#decisions`, `src/views/pages.ts`) is one row
  per repository, and a row carries at most one action: an answer, the
  repository's most urgent alert, or its newest failed job, ranked in that order
  and never stacked into two buttons. A repository that needs nothing is a calm
  row — no button, a muted title, the next automatic run and what it last
  produced — because a control a reader cannot use reads as a broken one. The
  account-level card above the queue keeps the page's only primary button, so the
  queue never competes with it; each row's action is a link with a 44px target,
  and rows stack rather than scroll at 360 px.
- A repository that cannot run is **not** calm, and neither is an account whose
  every repository cannot run (#655). `data-decision="locked"` names the lock —
  disabled, automatic work off, a paused schedule, or a workspace that is not
  ready — states what lifts it, and links the settings that do. The account card
  takes `data-next-action="locked"` in the same situation and points at
  `#repositories`, because the all-clear sentence was being printed over
  repositories that would never start on their own. `locked` marks no loop stage
  as current: a stopped loop is not standing on a step.
- The empty state's action comes from the page that renders it: a repository
  page offers that repository's own `Run now`, the dashboard offers
  `Add repository`, Settings offers `Add provider`. No page inherits another
  page's empty action, and a region blocked by config names the blocker instead
  of sending the user somewhere else.
- A control that cannot act uses `aria-disabled="true"` and the shared inert
  style, so a disabled link looks inert like a disabled button.
- The three live streams (notifications, questions, chief) announce
  `connecting`, `lost` and `recovered` in an `aria-live="polite"` status node
  (`[data-inbox-status]`, `[data-chief-status]`), instead of stopping silently.
- Evidence for this change: at the tree it was cut from, `5d848df8`, and again
  at the merged base `d63753ba`, `test/uiStates.test.ts` runs 14 assertions and
  fails only the three added here — `not ok 12/13/14` (11 pass / 3 fail) —
  because `/search` still wrote the literal `0` in `src/views/pages.ts` (2929 at
  `d63753ba`, 2908 at `5d848df8`) and `.state-icon` still carried the dead font
  declarations in `public/app.css` (743-746 at `d63753ba`, 737-741 before the
  fold); all 14 pass at the tip. The icon group's reds belong to the SVG set in
  `#502`: the 11-assertion file dropped
  onto `6271f9ec`, before that set, is 8 pass / 3 fail (`not ok 8/9/10`), and
  11 pass / 0 fail at `eef9cfa`, where the set landed. The icons have their own
  captures, `docs/images/ui-v2/476-before-*.jpg` and `476-after-*.jpg` at 1280,
  768 and 360, Chinese and English on one page.

## Plan decision (计划决定) (#634)

A completed plan is a decision, not a form at the foot of a page. The job page
renders one card, `data-plan-decision="pending|approved|rejected|incomplete"`,
above the evidence, and the card is the only place the decision is offered:

- **pending** — one primary **批准并运行 / Approve and run**, plus two ghost
  buttons on the same form: **说明理由后拒绝 / Reject with a reason** and
  **要求修改计划 / Ask for a revised plan**. The allow/deny path fields and the
  reason textarea are on that form. The button posts the plan hash it was
  rendered with, so an edit between the page and the POST is refused instead of
  approved.
- **incomplete** — the plan carries no structured evidence, so the same primary
  is rendered `disabled` with `aria-describedby` pointing at the sentence that
  says why. A plan nobody can evaluate is not approvable by pressing the button
  anyway. Reject stays on the card, and so does **要求修改计划 / Ask for a revised
  plan** when the row has a work item to queue one on; a plan row with no work
  item (written before that link existed) shows reject only, with a sentence
  saying why the revision is unavailable.
- **approved / rejected** — the card becomes the record: who decided, when, the
  first 12 characters of the plan fingerprint, and either the paths or the
  reason. No decision button is left on a decided plan.

Execute, Re-check, Retry and Pause/Cancel stay in the header and its **更多操作 /
More actions** disclosure (#865): the decision row carries one primary action and
nothing else competes with it.

## Review trend numbers (审核趋势)

The repository's **Delivery** section renders one card, `#review-trend`, with two
fixed windows — 7 and 30 days — over the reviews this repository already
recorded. No new table, job or model call is involved: the read model
(`Store.reviewTrend`) reads `jobs`, `work_items` and the audit row the job
service writes when a review finishes, because a work item's *current* state
moves on with the next fix and is not a review outcome.

| Cell | Meaning | When it is `—` |
|---|---|---|
| Reviews | completed review jobs with a score, terminated inside the window | no such review |
| Average score | mean of those scores, one decimal | no scored review |
| Changes requested | `changes_requested outcomes / outcomes recorded`, `x% (a/b)` | no outcome recorded in the window |
| PR→first decision | median `first review finished_at − PR opened_at`, one sample per work item, only when that first review is in the window | no linked PR review with a recorded opening |
| PR→merge | median `merged_at − PR opened_at` for work items merged in the window | no merge with a recorded PR opening |
| Model | the model each review ran, `label ×n` | no recorded model |
| Overrides | `overrides / recorded changes-requested decisions`, `x% (a/b)`, plus each override's review job, model and tip | no recorded blocking decision in the window |

An override is a merge that named a recorded `changes_requested` decision and
went ahead; the denominator is those decisions in the same window, so the number
cannot be read as a share of all reviews. A threshold-only block has no decision
row and is not in the rate. Each override names `<review job> · <model> · <tip>`,
and a field a row does not carry prints `not recorded` rather than an empty
placeholder.

Rules the card follows, because a reader cannot tell a confident zero from an
unknown one:

- A window with no sample shows `—` in every cell and adds a
  `data-trend-empty="<window>"` sentence. It never shows `0`, `0%` or `NaN`.
- A rate is `—` when no outcome was recorded, and it always prints its own
  denominator, so `50% (1/2)` cannot be misread as a percentage of all reviews.
- Fewer than 5 completed reviews in the window renders the number **and** a
  `data-trend-small-sample="1"` badge (`Small sample n=<n>`); the page never
  smooths a single review into a trend, and never hides it either.
- Every cell is scoped to one repository and its owner: another user's
  repository, or another repository of the same owner, is not counted.

## Visual matrix (多设备视觉矩阵)

`npm run visual:matrix` splits the sweep into one share per core (four by
default, `VISUAL_SHARDS` overrides it) and runs each share as its own process
with its own throwaway app on `127.0.0.1:18181` and up, the development login, a
temporary SQLite database and the mock runner. A share assigned no cells, a cell
missing from a share's results, and a result that never arrives all fail the run
(#1208): a gate that quietly checked less must not read green. It captures
the landing page first, in a signed-out context, because `/` answers 302 to
`/dashboard` for a visitor with a session: capturing it after the development
login photographed the dashboard twice. It then signs in and renders the
dashboard, settings, admin, add-repository and workspace surfaces at
360/390/430/640/768/1024/1280/1440/1920 in both languages. The workspace surface
is also rendered at 320×844, below the sweep: `VISUAL_NARROW_CASES` in
`src/lib/visualMatrix.ts` holds a page whose narrowest layout needs a width the
cross-product does not carry, so that width is measured for that page instead of
being swept over pages nobody has measured (#950). It fails when the
document leaves the viewport, or when an element does and nothing can scroll it
into view. An element is waived only on evidence: a `.table-scroll` ancestor, or
any ancestor whose computed `overflow-x` is `auto`/`scroll`, counts only while it
really scrolls (`scrollWidth` above `clientWidth` by more than a rounding pixel);
a box that merely carries the class waives nothing, an element that is itself the
overflowing scroller is never waived, and anything else that has to overflow needs
`data-allow-overflow` next to such a scrolling ancestor. It writes full-page
screenshots under `visual-matrix/` (ignored by git).
CI uploads that directory as the `visual-matrix` artifact. The matrix does not
contact GitHub, SMTP or a FlyBot instance. At 768 and 1280 it also runs the
command palette's keyboard contract (#1237): Cmd/Ctrl+K opens it, a typed query
filters to one row, Enter follows that row to `/dashboard#inbox`, and Escape
closes the dialog and hands focus back to the trigger.

On `/settings` it also checks the `#tokens` anchor — the target the zero-token
empty state links to. A page without that element is a failure
(`the page has no #tokens anchor to scroll to`), not a skipped measurement, and
a section that starts under the sticky header fails separately. `test/pages.test.ts`
pins the same rule for every in-page link the page renders.

Since #870 the job also runs a measured gate next to the screenshot sweep: the
six paths at 360, 768 and 1280 px, each rendered in a light and a dark context,
in both languages (three widths by two schemes, deliberately not the nine-width
sweep — a width added there photographs one surface and must not become a gate
every page has to pass). Four things are checked per page over the collected
in `src/lib/visualMatrix.ts`, over the controls the walk actually collects: the
selector `button`, `.btn`, `input`, `select`, `textarea`, `summary` and
`.section-nav a`, kept only where `checkVisibility()` reports the element as
rendered and its rect is non-zero. Every collected control is at least 44x44 px,
compared with a 0.05 px tolerance, so a 44 px control the browser rounds down to
43.99 px still passes while a 43.5 px control fails; its computed style changes
when focused on at least one of outline width/style, box-shadow, border colour
and background colour; an icon-only `button` or `a` carries `aria-label` or
`title`; and the rendered HTML contains no `{infoTip(`, `class="undefined"`,
`[object Object]` or unrendered `${`. A checkbox is measured through its
`<label>`, which is the box a pointer hits. A failure names all four coordinates
and the control (`en width=768 scheme=dark /settings: summary is 572x43px, under
the 44px touch floor`).

A fifth check reads the whole rendered document rather than the controls: since
#1240 the same gate cells run axe-core (`@axe-core/playwright`), and every
`serious` or `critical` violation fails the cell with the rule id and the element
it hit. `moderate` and `minor` findings are recorded in the axe result but do not
fail, because a best-practice hint is not a defect the gate forces into this PR.
A rule can be waived only by an entry in `AXE_WAIVERS` naming the rule, one path
and a `YYYY-MM-DD` expiry; an entry with no dated expiry is refused, and a lapsed
entry no longer hides the violation it names. The list ships empty: the three
findings the pass reported when it landed were fixed instead — the chat launcher
painted `--accent` behind `--accent-ink` (about 1.5:1 in the dark palette) and now
pairs `--accent-strong` with that ink like every button; a `.link` inside a
sentence had no underline, so it was marked by colour alone (WCAG 1.4.1); and the
wordmark carried `aria-label="Fledge"`, which the visible text "F Fledge羽巢"
does not contain (WCAG 2.5.3), so the visible wordmark is now the whole name.

That measured set is not every control on the page, and the gate does not claim
it is. Three surfaces stay outside it: the controls inside the four closed
`<dialog>`s (`#add-repo`, `#new-work-item`, `#feedback-dialog`,
`#command-palette`, `#confirm-dialog`) — the walk never opens a dialog, and
`checkVisibility()` is false while one is closed; controls inside a closed `<details>`, which the walk
skips on purpose; and every `a` outside `.section-nav`, including the
`class="link"` controls, which the selector does not collect. Focus is measured
by tabbing inside a bounded budget (`min(400, collected + 15)` presses), and the
walk stops as soon as it has seen every collected control: a page with more
controls than the budget leaves the ones it never reached without a focus
measurement, and nothing fails on that.

Two shapes are exempt by a documented attribute on the element itself, never by
a selector list: the banner dismiss button is 24x24 and carries
`data-compact-target`, which lowers its floor to WCAG 2.5.8's 24 px and no
further — a compact control under 24 px still fails; the info marker is 15x15
and carries `data-inline-target`, which WCAG 2.5.8's inline exception covers (a
target in a sentence is read with the sentence, and growing it would break the
line it sits in), so it is skipped by the size check but still needs an
accessible name. No category is exempt: a full-width `summary` disclosure row is
held to the same 44 px as every other control in the list, and the product
raises the row to that floor instead of waiving it. Both attributes live on
the element, so a new small control cannot inherit a waiver by being written
the same way; `test/visualMatrix.test.ts` pins what each floor is, counts the
inline opt-out exactly once against `src/views/pages.ts`, and requires exactly
one `data-compact-target` in `src/views/layout.ts`. The gate is computed style and
geometry plus a text scan; screenshots stay artifacts and are never compared.
One combination per width also sets the saved dark theme in a light host
preference and reads the rendered `data-theme` and `color-scheme` meta back, so
"the explicit choice wins" is measured rather than assumed. Focus is measured
by tabbing, not by calling `focus()`: programmatic focus does not match
`:focus-visible` in Chromium, so the resting style would read as unchanged for
every control.


## Owner search (#362)
`/search` searches only the signed-in owner's rows — repositories, jobs, work items
and audit — 20 per section with the cap stated. The route validates every filter and
the query is anchored on the user id, so it cannot return another user's row, an
email or a token column, and `%`/`_` match as text. A repository filter narrows the
three sections that own one; audit rows carry none, so that section says so. Rows
link to the existing pages; an empty result uses the shared empty state.

## Table header and density (#473)
A table taller than the window keeps its column names. Above 641px `.table-scroll`
is a bounded scrollport — `overflow-y: auto` with
`max-height: calc(100dvh - var(--header-h) - var(--space-7))`, and the same bound
minus `var(--subnav-h)` on a repository page — and every `thead th` inside it is
`position: sticky; top: 0` on `--panel`, so rows scroll under an opaque header
instead of replacing it. The pair is one contract: a sticky header in an
unbounded scroller does nothing, and a bound that ignores the subnav parks the
header under it; `test/density.test.ts` asserts both.

Density is a saved preference, not a client-side class flip: `/density/compact`
and `/density/comfortable` set the `fledge_density` cookie and redirect through
`safeLocalPath`, an unknown mode is a 404, and `<html data-density>` carries the
value (comfortable when nothing is saved). A signed-in choice also lands in
`users.density` (#1238) and is read before the cookie, so a second device that
never chose gets the stored value; a signed-out request writes no row. The
`/settings` Appearance card (`#appearance`) is the form for that stored choice:
`POST /settings/appearance` carries the theme and the density together, writes
both cookies and both columns on a valid pair, and a value the resolvers do not
know is refused with the error banner without writing either half. The card
renders the stored row, so a NULL column shows the compiled default while the
header's two toggles remain the cookie-only path. Compact trims only the cell padding —
a control inside a cell keeps its box. Below 641px the tables are the card stack
(#130), the `thead` is hidden and the 44px touch floor is untouched, so neither
the bound nor the density rules apply in that band.
