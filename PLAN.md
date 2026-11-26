# Context waterline & platform-aware composer band — Approved 0.6.0 Blueprint

## Problem / Objective

Upgrade `token-tax-weather` from the `0.5.0` stacked environment-row milestone
(recorded in `CHANGELOG.md` and git history at `783d6c5`) to `0.6.0` with:

1. **Platform-aware composer layout in one unified codebase:** Windows (and
   non-macOS hosts) show Row 1 (folder, branch outline icon, bold `[ X/T | Y/T ]`,
   `Cache`, and right-aligned diff counts) above Row 2; macOS omits Row 1 and
   places `[Cache]` at the end of Row 2 right after `<speed> tok/s`.
2. **Context waterline & live mid-turn fill:** `Follow forecast` muted
   background tint and bottom track (`Edge pulse + sweep` while waiting, white
   compaction tick at `compactAt / window`), advancing live per completed
   main-loop `turn.step`.
3. **Turn-only band telemetry & cumulative session footer:** Right-align
   `<n> calls / cache <tokens> / <hit>% · <speed> tok/s` on Row 2, reword
   headroom to `<toGo> (<share>%) to go`, and move cumulative session totals
   together into the footer as `session <tokens>, <hit>% hit` with `unarmed`
   wording.
4. **Interactive panes (`$.ui.open`):** `Cache`, `Background`, and
   `Context & compaction` panes opened from `[Cache]`, `[ X/T | Y/T ]`, and
   clickable `<toGo>`.

Approved on 2026-11-25 after interactive Browser design-study verification
(`preview/composer-design-study.html`) and `advisor` review. `main` (`1b1279d`,
`0.4.27`) and the installed Windows `0.4.27` plugin stay untouched until
explicit integration/deployment approval.

## Approach & Implementation Decisions

### Platform-aware layout & single-codebase management

One unified `token-tax-weather` codebase (`0.6.0`) serves both Windows and
macOS from the same marketplace (`gelwuyl/token-tax-weather`):

- At `session.start`, read `$.session.info()` (`platform?: 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'`).
  If `$.session.info()` is unavailable or rejects on an older host, default to
  showing Row 1.
- Optional `userConfig.environmentRow` (`"auto" | "show" | "hide"`, default
  `"auto"`) lets `"auto"` hide Row 1 on `platform === 'macos'` and show it
  elsewhere, while allowing manual override in plugin config without maintaining
  separate branches or plugins.
- When Row 1 is shown (Windows / non-macOS / `"show"`): Row 1 renders above
  Row 2 with `[ X/T | Y/T ]` and `[Cache]` left-aligned after the branch.
- When Row 1 is hidden (macOS / `"hide"`): Row 1 is omitted and `[Cache]`
  renders at the end of Row 2 after `<speed> tok/s` (or after the last
  weather/telemetry slot when speed is absent).

### Row 1 (Environment & actions, when shown)

- **Left:** Folder button (`📁  <folder>`, click copies full `rootPath`) ·
  branch outline `Svg` (`desktop`) or `🌿` (`terminal`) + branch button
  (`<branch>`, click copies full branch name or 7-char detached rev without `@`).
- **Actions (left-aligned after branch, `env-actions` `gap: 1`):**
  - Bold `[ X/T | Y/T ]` button (`' ' + bold liveX + '/' + turnX + ' | ' + bold liveY + '/' + turnY + ' '`,
    omitting `label` so Desktop renders bold `children`):
    - `X/T` (subagents): `X` = currently active subagents/teammates from
      `$.agent.list()` (`pending`, `running`, `waiting`) or in-flight `Agent`
      calls; `T` = unique subagents spawned/active in the current turn (reset on
      next user prompt).
    - `Y/T` (shells/monitors/previews): `Y` = currently running background
      shells/monitors (`Bash` `backgroundTaskId`, `Monitor` `taskId`, reconciled
      via `prompt.submit` `task-notification` and `$.session.messages({ last: 20 })`)
      plus in-flight foreground `Bash`/`Monitor` calls; `T` = main-loop `Bash` +
      `Monitor` calls run this turn plus non-reused `mcp__Claude_Browser__preview_start`
      servers started this turn (decremented on same-turn `preview_stop`, reset
      on next user prompt). Never relies on `classic.*` or `session.append` hooks
      (both bypassed by `cc-plugin-sec-default`).
  - `[Cache]` button.
- **Right (`env-diff-wrap`):**
  - `+added −removed` diff counts (green/red text, omitted when outside a repo,
    when both counts are `0`, or on narrow widths below the Row 1 diff budget).
    Read via `$.vcs.diff({ path: root, vcs, base: 'head', isStatOnly: true })`
    when `$.vcs.detect` identifies a repo, with bounded `git diff --numstat HEAD`
    fallback when `$.vcs.detect` is unavailable/errors (never after an
    authoritative `null` no-repo answer).
- `Create PR` is omitted.
- All environment, diff, and background counts are cached in `State` across
  lifecycle hooks (`session.start`, `prompt.submit`, `turn.complete`,
  `session.end`, `tool.call`, `agent.spawn`, `agent.report`) — never queried
  inside synchronous `ui.render`.

### Row 2 (Weather & turn telemetry)

- **Left:** `<icon> <word>  <ctx> / <window> (<pct>%)  ·  <spark>  ·  <trend>  ·  <toGo> (<share>%) to go`
  (or `compact due` when `toGo <= 0`). `<toGo>` is a plain `Button` opening the
  read-only `Context & compaction` pane.
- **Right:** Last completed turn telemetry (`<n> calls / cache <tokens> / <hit>% · <speed> tok/s`),
  wrapping cleanly onto its own line on narrow widths without dropping figures.
  On macOS (or when Row 1 is hidden), `[Cache]` sits at the end of this group.

### Context waterline, forecast tint & mid-turn updates

- **Desktop (`surface === 'desktop'`):**
  - `Follow forecast` muted background tint inside a full-bleed outer-card
    wrapper (`position: 'absolute'`, `top: -1`, `bottom: -1`, `left: -1`,
    `right: -1`) split by exact `usedW : 1000 - usedW` `flexGrow` so the wash
    edge aligns pixel-for-pixel with the bottom track fill across Desktop's
    outer card padding. A flow `band-sizer` (`paddingX: 0`, `paddingBottom: 0`,
    `gap: 'xs'`) precedes the bleed and track, and `band-content` (`paddingX: 0`,
    `gap: 'xs'`) sits last as `position: 'absolute'` (`top: 0, left: 0, right: 0`)
    so every button remains clickable above the bleed overlay.
  - Bottom waterline track via `Svg` (`height: 20`, `isInteractive: true`,
    `viewBox="0 0 1000 20"`, `preserveAspectRatio="none"`, positioned at
    `bottom: -1, left: -1, right: -1` so its top slice sits flush on the outer
    card's bottom border): muted track base, forecast-matched fill bar, white
    compaction tick at `compactAt / window`, and combined `Edge pulse + sweep`
    (feathered `<linearGradient>` clipped inside `<g clip-path>`) active only
    while `e.props.isWorking` is true.
- **Terminal (`surface === 'terminal'`):**
  - `terminal` lacks `Svg` and arbitrary hex washes, so it keeps `🌿` for the
    branch icon and renders a plain `Box`/`Text` waterline fallback without
    failing `ui.render` validation.
- **Mid-turn `turn.step` updates:**
  - On main-loop `turn.step` (`!e.agentId`), after `const res = yield* next(e)`,
    if `res?.usage` is present, compute that single call's prompt footprint
    (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`),
    update live `s.ctx` and `s.percent`, and call `$.ui.invalidate('ui.render')`.
  - `s.history` (sparkline/trend), `s.calls`, `s.lastRead`, `s.lastPrompt`,
    `s.speedToksPerSec`, `s.readSession`, and `s.promptSession` continue to
    update only on `turn.complete`.
  - When `$.session.usage()` omits `context.tokens` (e.g. zero-input gateway
    responses), `refreshWindow` falls back to `$.session.usage({ breakdown: 'full' })`
    only on `session.start`, `turn.complete`, and compaction sync (never on
    `turn.step` or ordinary prompts), preserving `s.ctxSource === 'full'` across
    zero-input `turn.step` calls.

### Interactive Panes (`$.ui.open`)

- **`Cache` (`id: 'ttw-cache'`):** Shows live cache/context summary plus three
  structured action rows (`View cache report` `/ttw-cache-tax`, `Check pricing
  sources` `/ttw-cache-tax-diagnostic`, and `Keep the cache warm` `/ttw-keepwarm`
  with a `Window` `Select` picker and `Review warming`) requiring explicit
  two-step confirmation before calling `startWindow` (never auto-arms on open;
  disabled in native preview).
- **`Background` (`id: 'ttw-background'`):** Read-only task list styled like
  Desktop's built-in `Background tasks` pane: `Running` cards (active subagents
  from `$.agent.list()` with formatted model name, running background
  shells/monitors from `s.bgTasks`, and main-loop in-flight calls from
  `s.inFlightTasks` with a 1s live elapsed ticker while open) plus a collapsible
  `Finished` section reconstructed from `$.session.messages()` (`Agent`, `Bash`,
  `Monitor` tool uses with terminal `<task-notification>` outcomes — omitting
  un-notified pre-load background launches) and live `tool.call` durations, with
  subagent child calls nested inside their parent agent card and a compact scope
  note (`Pre-load shells, Terminal tabs, and Workflow workers excluded`).
- **`Context & compaction` (`id: 'ttw-context'`):** Read-only Cycle-First
  dashboard (Variation A without Context window composition): compaction runway
  meter (`ctx / window`, `to auto-compact` / `Past threshold by`, `Svg` bar with
  white `compactAt` tick, and cycle build-up counter that resets on `/compact` or
  inferred compaction), proportional `Largest text additions this cycle` (single
  segmented bar with fixed entity colors and legend rows showing `+tokens` and
  `%` share estimated from `$.session.messages()` since the cycle boundary), and
  `Session token breakdown` (4 stat tiles for `Input`, `Output`, `Cache read`,
  `Cache write` surviving compaction and resetting on `/clear`, plus collapsible
  `Recent turns`). Pressing `<toGo>`, `[ X/T | Y/T ]`, or `Cache` toggles its
  pane open/closed when already shown (`$.ui.panes()`).

### Footer (`$.ui.status`)

- Replace `/ttw-keepwarm` wording with `unarmed` when off or stopped; drop
  `/ttw-cache-tax for the full card` and the static `93% saved` rate discount
  from the footer (rate comparisons remain in `/ttw-cache-tax` and the `Cache`
  pane).
- Add `promptSession` to `State` (accumulated in `turn.complete` alongside
  `readSession`, reset in `resetForClear`) and display cumulative session totals
  together in the footer as `session <readTokens>, <hit>% hit`
  (`readSession / promptSession`), working even when model rates are
  unconfigured.

### Native preview & scratch probe hygiene

- Update `preview/stage-native.mjs` to read the version dynamically from
  `token-tax-weather/.claude-plugin/plugin.json`, preserve `userConfig`, and
  disable warming in both `/preview-ttw-keepwarm` and the `[Cache]` pane.
- Scratch probe `C:\Users\gelwu\OneDrive\Desktop\script\token-tax-weather\.claude\probe-waterline`
  was kept until all waterline primitives were built and verified inside
  `token-tax-weather/`, then removed with user confirmation.

## Testing Decisions

Keep the highest existing test seam: engine event fixtures and `$.ui.mount` on
both `desktop` and `terminal` surfaces. Key the column children in `AbovePrompt`
so `bandOf` reads the weather row reliably even with the bottom waterline track
present.

Update intentional footer/telemetry/layout assertions in
`token-tax-weather/tests/custom.test.ts` and
`token-tax-weather/tests/diagnostic.test.ts` (`unarmed`, `session <tokens>, <hit>% hit`,
`<toGo> (<share>%) to go`, `cache <tokens>`, Row 1 `Svg`/diff/`[ X/T | Y/T ]`/`Cache`,
and macOS Row 2 `[Cache]` placement), while preserving all warming, guard,
command-ownership, and diagnostic invariants.

Add coverage for:
- `promptSession` accumulation and `/clear` reset, including unconfigured models.
- `turn.step` live `s.ctx`/`s.percent` updates without mutating `s.history` or
  completed-turn telemetry until `turn.complete`.
- Platform-aware layout (`platform: 'macos'` vs `'windows'` and `userConfig.environmentRow`
  overrides `'show'` / `'hide'`).
- `$.vcs.diff` + bounded `git diff --numstat HEAD` fallback + authoritative `null`
  no-repo omission.
- `[ X/T | Y/T ]` live/turn tracking (`$.agent.list()`, foreground + background `Bash`,
  `Monitor`, `TaskStop`, `preview_start`/`preview_stop`, `prompt.submit` `task-notification`,
  and `$.session.messages` reconciliation).
  `Monitor` `taskId`, `TaskStop` `task_id`, `prompt.submit` `task-notification`,
  and `$.session.messages` reconciliation).
- `Pane` rendering and explicit two-step warming confirmation in `Cache` pane
  (plus disabled warming in generated native preview).
- Both `desktop` (`Svg` + tint `Box`) and `terminal` (`🌿` + `Box`/`Text` fallback)
  mounts passing `claude plugin test`, `claude plugin validate`, and strict
  `tsc --noEmit`.

### Quality bar and stopping condition

- **Quality bar:** All `2.1.330` engine tests green, zero hook/manifest
  validation errors (pre-existing directory-only license/icon findings noted
  separately), strict `tsc --noEmit` clean, live native Desktop screenshots
  confirming full-width `Svg` stretch, rounded-corner tint clipping, narrow
  wrapping, and pane/copy interactions, and a passing fresh `judge` audit
  against this blueprint.
- **Stopping condition:** Stop at the committed `feat/env-band` branch and
  refreshed native preview for user review. `main` (`1b1279d` / `0.4.27`) and
  the installed Windows `0.4.27` plugin stay untouched, with no paid model
  calls, merge, rebase, or push.

## User Stories / Scope

| Ticket | End-to-end behaviour | Blocking edges | Acceptance; failure modes and mitigations |
| --- | --- | --- | --- |
| **T6. Cumulative session footer & turn-only telemetry** | Footer shows `unarmed` and `session <tokens>, <hit>% hit` (even without model rates); Row 2 right-aligns `<n> calls / cache <tokens> / <hit>% · <speed> tok/s` and formats `<toGo> (<share>%) to go`. | Approval | Add `promptSession` to `State` and `resetForClear`; keep `savedPct` and cost comparisons in `/ttw-cache-tax`; update intentional footer/telemetry assertions in `custom.test.ts` and `diagnostic.test.ts` while preserving warming, guard, and diagnostic invariants. |
| **T7. Live mid-turn fill & Desktop waterline** | Context fill and forecast advance per completed main-loop `turn.step`; Desktop band shows `Follow forecast` muted tint `Box` and bottom `Svg` track (`Edge pulse + sweep` while `isWorking`, white compaction tick at `compactAt / window`); terminal keeps `Box`/`Text` fallback. | T6 | Update `s.ctx`/`s.percent` + `$.ui.invalidate('ui.render')` in `turn.step` (`!e.agentId`, non-null `usage`); key column children so `bandOf` reads the weather row reliably; verify both `desktop` and `terminal` mounts in `claude plugin test`. |
| **T8. Row 1 expansion & platform-aware macOS/Windows layout** | Windows shows Row 1 (`folder · branch-svg branch` + bold `[ X/T \| Y/T ]` + `Cache` + right-aligned `+added −removed`); macOS omits Row 1 and places `[Cache]` at the end of Row 2 after `tok/s`. | T7 | Read `$.session.info().platform` + `userConfig.environmentRow`; refresh diff via `$.vcs.diff` (`isStatOnly: true`) with bounded `git diff --numstat HEAD` fallback and null-repo omission; refresh `X/T` via `$.agent.list()` + `agent.spawn`/`Agent` and `Y/T` via `tool.call` (foreground + background `Bash`/`Monitor`/`TaskStop`, `preview_start`/`preview_stop`), `prompt.submit` (`task-notification`), and `$.session.messages` reconciliation; keep `🌿` on `terminal`. |
| **T9. Interactive Panes (`Cache`, `Background`, `Context & compaction`)** | Clicking `[Cache]`, `[ X/T \| Y/T ]`, or `<toGo>` opens its `$.ui.open` pane; `[Cache]` offers report, diagnostic, and explicit-confirmation warming controls (disabled in native preview). | T6, T8 | Two-step confirmation before `startWindow` (never auto-arms on open); `Background` pane explicitly notes pre-load shells, Terminal tabs, and Workflow workers are excluded; update `preview/stage-native.mjs` to read version dynamically and disable warming in both `/preview-ttw-keepwarm` and the `[Cache]` pane. |
| **T10. Native Desktop demonstration & Stage B hardening** | Refreshed `token-tax-weather-preview` `0.6.0` runs in live Claude Desktop with verified Electron layout, interactions, updated docs, and fresh `judge` sign-off. | T7, T8, T9 | Stage refreshed native preview; observe live Desktop screenshots for full-width `Svg` stretch, rounded-corner clipping of the tint `Box`, narrow wrapping, pane opens, and copy toasts; pass `2.1.330` `claude plugin test`, `validate`, strict `tsc --noEmit`, and fresh `judge` audit. |

## Out of Scope

Changing `main` or `origin/main`; syncing or updating the installed Windows or
macOS marketplace copies before integration approval; paid warming/probes;
`Create PR` button; `classic.*` hook reliance; plugin-directory submission or
licensing changes; integration, pushing, or opening a pull request before
explicit approval.
