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

---

# 0.6.1 Layout Polish & Live Cache Layout Switcher — Approved Blueprint

## Problem / Objective

Polish the live `0.6.0` Desktop composer band on branch `feat/layout-polish`
based on live screenshot `8.png` observations:

1. **Live `Layout` switcher in `Cache` pane:** Add a `Layout` `Select`
   (`Auto` / `Windows` / `macOS`) inside `renderCachePane` backed by `$.store`
   and `$.ui.invalidate('ui.render')` so switching between Windows Row 1 and
   macOS compact Row 2 `[Cache]` is 1-click seamless in-session without restart.
2. **Fix `band-sizer` `weatherRows` false-wrap jump:** Calibrate Desktop
   proportional-width estimation in `band-sizer` so adding `▲ +13.5k` does not
   reserve a phantom blank line below Row 2 when Desktop's proportional font
   still fits Row 2 on one line.
3. **Increase `env-row.columnGap` from `2` to `10`, remove `+added −removed`, and flush `env-actions` right:**
   Remove the redundant `env-diff-wrap` / `$.vcs.diff` / `git diff --numstat HEAD`
   metric (already shown by Claude Desktop), set `env-row` `justifyContent: 'space-between'`
   with `ENV_ROW_GAP = 10` so `[ X/T | Y/T ]` + `Cache` flush cleanly to the
   right edge of Row 1, and sync `preview/composer-design-study.html`.
4. **Align Row 1 `📁` folder icon with Row 2 `☁` weather icon, sharpen `[ X/T | Y/T ]` contrast & relocate `sparkline`/`trend` to `Context and compaction` (Proposal 1):**
   Compensate for Desktop's native `<button>` horizontal padding on `env-folder`
   (`plain: true`) so `📁` and `☁` align cleanly on the left edge without
   shifting `terminal`, style `/turnX | ` and `/turnY` inside `env-bg`
   (`variant: 'secondary'`) with `dimColor: true, weight: 'regular'`, and move
   `sparkline` (expanded to all `HISTORY = 12` turns) and `trend` out of Row 2
   into `ctx-runway-card` inside `Context and compaction` (`ttw-context`).

Approved on 2026-11-26 after `advisor` review and user confirmation of
`Auto` / `Windows` / `macOS` option labels.

## Approach & Implementation Decisions (0.6.1)

### Live `Layout` switcher (`Cache` pane)

- **Store key & scope:** Per-session `$.store` key
  `token-tax-weather:layout:${s.sid}` (`KEY_LAYOUT`), matching `deadlineKey` and
  `everyKey` so a temporary layout preview survives hot-reloads and restarts of
  the active session without silently overriding `userConfig.environmentRow` in
  future sessions or across platforms, and resets cleanly on `/clear`.
- **Precedence:** `effectiveEnvPref(s, envPref)` returns `s.layoutOverride ?? envPref`.
  - `Auto` (`'auto'`): sets `s.layoutOverride = null` and deletes `KEY_LAYOUT`
    from `$.store`, following `options?.environmentRow` and `$.session.info().platform`.
  - `Windows` (`'show'`): sets `s.layoutOverride = 'show'` and persists `'show'`,
    forcing Row 1 above Row 2 regardless of `options?.environmentRow` or `platform`.
  - `macOS` (`'hide'`): sets `s.layoutOverride = 'hide'` and persists `'hide'`,
    omitting Row 1 and placing `Cache` at the end of Row 2.
- **Startup & live toggle:** `session.start` loads `KEY_LAYOUT` before calling
  `refreshEnv` so `macOS` / `'hide'` skips `refreshEnv` (`s.envLoaded = false`).
  `selectLayout` updates `s.layoutOverride` synchronously, calls
  `$.ui.invalidate('ui.render')`, persists to `$.store` guarded by a monotonic
  `layoutSeq` + `clearGen` (requiring a confirmed nonempty SID and catching store
  rejections without blocking UI refresh), and when switching to a state where
  `showEnvRow` becomes `true` (or `!s.envLoaded`), triggers a `clearGen`-guarded
  `refreshEnv($, s, '')` + `$.ui.invalidate('ui.render')` so folder/branch
  populate immediately. Changing `Layout` does not revoke a pending
  `paneWarmConfirm`.
- **UI placement:** Add a 4th `actionRow` (`cache-row-layout`) in
  `renderCachePane` with a non-command dim footnote subtitle showing the
  effective mode (e.g. `Auto · windows -> Row 1` or `Override · macOS (config: auto)`)
  and `Select({ key: 'cache-layout-select', label: 'Layout', options: [{ value: 'auto', label: 'Auto' }, { value: 'show', label: 'Windows' }, { value: 'hide', label: 'macOS' }] })`.

### `band-sizer` `weatherRows` proportional-width calibration

- Keep `band-sizer` first in normal flow and `band-content` last as
  `position: 'absolute'` (`top: 0, left: 0, right: 0`) so buttons remain
  clickable above `waterline-bleed` and `waterline-track-wrap`.
- Replace raw `leftLen + rightLen + 4 > columns - 2` and hardcoded `18` for
  headroom with the actual `headroomText` string weighted by `desktopCells(text)`
  (plus `1` cell for the headroom button), `columnGap: 2`, and `Cache` button
  width (`desktopCells('Cache') + 4` chrome cells, ~`8` cells total when `!env`),
  compared against `columns` (since `band-content` has `paddingX: 0` and
  `bodyColumns` already excludes `[-]`). Handle `leftEst > columns` multi-line
  wrapping up to 3 rows.

### `env-row` right-flushed actions, `[ X/T | Y/T ]` contrast, `3px` waterline & Row 1 / Row 2 left alignment

- Remove `diffAdded`, `diffRemoved`, `parseNumstat`, `diffFromGit`, `$.vcs.diff`,
  and `env-diff-wrap` / `env-diff` from `register.ts`.
- Define `ENV_ROW_GAP = 10` and set `justifyContent: 'space-between'`,
  `columnGap: ENV_ROW_GAP` on `env-row`, updating `leftRoom` in `envRow` to use
  `ENV_ROW_GAP` instead of `2` so `env-actions` (`[ X/T | Y/T ]` + `Cache`)
  flushes cleanly to the right edge of Row 1. Sync unified
  `preview/composer-design-study.html` (`DEFAULTS.envColumnGap = 10`, `steps` up
  to `12`).
- Keep `env-bg` as `Button({ variant: 'secondary' })` (matching `Cache`'s pill
  size and shade on Desktop) with `Text({ weight: 'bold' })` on `liveX`/`liveY`
  and `Text({ dimColor: true, weight: 'regular' })` on `/turnX | ` and `/turnY`.
- Set the visible waterline progress bar thickness in `waterlineTrackSvg` to
  `3px` (`y="3"`, `height="17"`, white compaction tick `y="1"`, `height="19"`
  inside `Svg height: 20` at `bottom: -1`).
- Gate Row 1/Row 2 left alignment on `Svg` (Desktop only, leaving `terminal`
  untouched at `x = 0`). Apply `marginLeft: -1` on `folderBtn` (`Box` wrapping
  `env-folder`) when `Svg` is present so `📁` aligns flush with `☁` at `x = 0`
  without indenting or narrowing Row 2; verified in live Desktop screenshots.

### Relocate `sparkline` (12 turns) & `trend` into `Context and compaction` (Proposal 1)

- Remove `sparkline` and `trend` from Row 2 (`band()`), leaving Row 2 left as
  `<icon> <word>  <ctx> / <window> (<pct>%)  ·  <toGo> (<share>%) to go` (or
  `compact due`) and updating `band-sizer` `leftEst` accordingly.
- Inside `renderContextPane` (`ctx-runway-card`), render `ctx-traj` when
  `s.history.length > 0 && s.window > 0`:
  - Header (`ctx-traj-head`): `Trajectory (<n>/12 turns)` on the left, and
    colored `trendText(s.history)` (`▲ +delta` / `▼ delta` / `steady`) +
    `avg +<rate>/turn · ~<N> turns to compact` on the right.
  - Chart: Desktop renders a `34px` `Svg` bar chart across up to `HISTORY = 12`
    turns colored by `forecastFor(pct).mark`, with a dashed `compactAt`
    threshold line and green compaction-drop markers (`<circle>`); `terminal`
    renders the full 12-bar Unicode `sparkline(s.history, s.window, HISTORY)`.

## Testing Decisions (0.6.1)

- Keep the existing `$.ui.mount` + engine event fixture seam on both `desktop`
  and `terminal`.
- Update narrow-width boundary tests in `token-tax-weather/tests/custom.test.ts`
  shifted by `ENV_ROW_GAP = 10` (`54`/`53`/`41` -> `62`/`61`/`49`), `env-row`
  `justifyContent: 'space-between'` + `columnGap: 10`, `env-bg` bright/dim
  child assertions (Desktop + terminal), `3px` waterline SVG coordinates,
  Row 2 without `sparkline`/`trend`, `Context and compaction` 12-turn trajectory
  `Svg` / terminal sparkline + colored trend assertions, and verify `$.vcs.diff` /
  `git diff --numstat HEAD` are never called.
- Add coverage for:
  - `Layout` `Select` (`Auto` / `Windows` / `macOS`) in `Cache` pane: live
    `$.ui.invalidate('ui.render')`, `$.store` per-session persistence across
    reload, override over `userConfig.environmentRow`, reset to `Auto`, `/clear`
    reset, `refreshEnv` branch fetch on `macOS -> Windows` switch (including
    rapid `Windows -> Auto` and `store.set` rejection resilience), `clearGen` /
    SID race guards, and non-revocation of `paneWarmConfirm`.
  - `band-sizer` `weatherRows` proportional-width calibration: Row 2 stays 1
    weather row at `columns: 96`, wraps to 2 rows at `columns: 64` (macOS `72`),
    and handles `leftEst > columns` at `columns: 30`.
  - Desktop-only `marginLeft: -1` on `folderBtn` (`Svg` present) vs omitted on
    `terminal`.

### Quality bar and stopping condition (0.6.1)

- **Quality bar:** All `2.1.330` engine tests green, `claude plugin validate`
  clean on both `token-tax-weather` and generated `token-tax-weather-preview`,
  strict `tsc --noEmit` clean, live native Desktop preview screenshots
  confirming all four `0.6.1` items with zero hook errors/skips in runtime logs,
  and a passing fresh Stage B `judge` audit against this blueprint.
- **Stopping condition:** Stop at committed `feat/layout-polish` branch and
  refreshed native preview for user review, then notify the main session. Keep
  `main` (`d5b57dd` / `0.6.0`), `release/0.4` / `v0.4.27` (`1b1279d`), and the
  installed Windows `0.6.0` plugin untouched until explicit integration approval.

## User Stories / Scope (0.6.1)

| Ticket | End-to-end behaviour | Blocking edges | Acceptance; failure modes and mitigations |
| --- | --- | --- | --- |
| **T11. Live `Layout` (`Auto` / `Windows` / `macOS`) `Select` in `Cache` pane** | Selecting `Auto`, `Windows`, or `macOS` in `Cache` pane switches the band immediately via `$.ui.invalidate('ui.render')`, persists per-session in `$.store`, overrides `options?.environmentRow` when set, and resets to `Auto` to follow `userConfig.environmentRow` / `platform`. | Approval | Load `KEY_LAYOUT` in `session.start` before `refreshEnv`; add `cache-row-layout` `Select` in `renderCachePane` with non-command effective-mode subtitle; guard `$.store` writes with monotonic `layoutSeq` + nonempty SID + error resilience; trigger `clearGen`-guarded `refreshEnv($, s, '')` when switching to `Windows`; verify `desktop` + `terminal` tests and `stage-native.mjs` isolation. |
| **T12. `band-sizer` `weatherRows` fix, right-flushed Row 1 (`columnGap: 10`, no diff), `[ X/T | Y/T ]` contrast, `3px` waterline, and Row 1/Row 2 left alignment** | Row 2 stays 1 line in `band-sizer` when `▲ +13.5k` fits in Desktop proportional text (wrapping only when genuinely narrow); Row 1 removes `+added −removed` and flushes `[ X/T \| Y/T ]` + `Cache` right (`justifyContent: 'space-between'`, `columnGap: 10`); `[ X/T \| Y/T ]` keeps `variant: 'secondary'` with dimmed `/turn` denominators; waterline bar is `3px` thick; `📁` and `☁` align cleanly on Desktop without shifting `terminal`. | Approval | Replace raw `leftLen + rightLen + 4 > columns - 2` and hardcoded `18` with actual `headroomText` weighted by `desktopCells` (+ `1` button cell) and `Cache` width (`desktopCells('Cache') + 4` chrome cells); remove `env-diff-wrap` / `$.vcs.diff` / `git diff --numstat HEAD`; set `ENV_ROW_GAP = 10` and `justifyContent: 'space-between'` in `envRow` and sync unified `preview/composer-design-study.html`; keep `variant: 'secondary'` on `env-bg` with `dimColor: true, weight: 'regular'` on `/turnX \| ` and `/turnY`; set `waterlineTrackSvg` bar to `y="3" height="17"` (`3px`); apply Desktop-only `marginLeft: -1` on `folderBtn`; update shifted narrow-width tests (`54`/`53`/`41` -> `62`/`61`/`49`) and add `weatherRows` + alignment tests. |
| **T13. Native Desktop preview demonstration, `0.6.1` docs/version bump, and Stage B `judge` hardening** | Refreshed `token-tax-weather-preview` `0.6.1` runs in live Claude Desktop with verified layout/interactions, updated docs/manifests, and fresh `judge` PASS. | T11, T12 | Bump `0.6.1` in `plugin.json` and `marketplace.json`; update `README.md`, `CHANGELOG.md`, `preview/stage-native.mjs`; stage native preview in `dev-mods`; verify `2.1.330` `test`, `validate`, strict `tsc`, and fresh `judge` audit; notify main session. |

# Windows-only release 0.7.8

## Problem / Objective

The Mac compatibility release is complete: `token-weather-mac` remains at `0.7.7`
with its accepted 3px waterline. Windows Desktop's `2.1.330` renderer needs a more
visible waterline and an explicit Windows plugin identity. Deliver
`token-weather-windows` at `0.7.8` without changing the Mac plugin or adopting its
new context-accounting behavior.

## Approach & Implementation Decisions

- Rename both the Windows plugin identity and its source directory to
  `token-weather-windows`. Replace the old Windows marketplace entry; do not add
  a compatibility alias. Keep the repository and marketplace named `token-weather`
  and keep the Mac entry unchanged at `0.7.7`.
- Preserve `/tw-*` commands, `tw-*` pane/SVG identifiers, and internal
  `token-weather:*` store-key prefixes. The plugin identity supplies store
  isolation; do not import the old identity's persisted state or automatically
  restore a warming window. Command descriptions and diagnostic log labels must
  identify the renamed Windows plugin.
- Use the existing waterline renderer, preserving sizing, tint, clipping behavior,
  pulse/sweep timing, and reduced-motion accessibility. The first candidate is a
  4px bar with a tick extending 2px higher. The macOS-derived clip (y=11.5)
  was measured wrong for Windows: a live 2560x1440, scale-1.0 capture showed the
  Windows composer clips this Svg at y≈9.5, so the shipped geometry is bar
  `y=5.5, height=14.5`, tick `y=3.5, height=16.5`, in the existing 20-unit
  viewBox (9.5 − 5.5 = 4px bar, 9.5 − 3.5 = 6px tick). Track, fill, animation
  clip, sweep, and pulse must agree. Windows native observation decides whether
  this candidate is adequate; tune to 5px if needed rather than treating Mac's
  host metrics as Windows evidence.
- Keep the native development preview's separate identity and warming-disabled
  behavior. Adapt exact source/identity references, avoid substring-based identity
  corruption, and suppress both old and renamed Windows rows only while a preview
  row exists. Never suppress unrelated plugins or issue an inference request.
- Keep the interactive design study useful for comparison: Windows preset follows
  the selected Windows thickness, Mac stays 3px, and 4px/5px values must be valid
  controls rather than silently resetting to a different step. This study is
  supporting evidence, not a replacement for native Windows acceptance.
- A normal update cannot change an installed plugin's identity. After release,
  replace `token-weather@token-weather` with
  `token-weather-windows@token-weather`, disabling the old identity before enabling
  the new one. Retain safe defaults and avoid duplicate command ownership. Do not
  edit or reinstall the Mac plugin, migrate warming state, or automatically
  restart Desktop.
- Shared changes are limited to the Windows marketplace entry, generated-output
  ignores, preview tooling/study, release documentation, and this blueprint.
  Adapt matching-engine type-check includes locally; no lockfile changes, new
  runtime interfaces, compatibility adapters, or new test seams are needed.

## Testing Decisions

Use the existing engine Desktop element-contract mounts to inspect the emitted
production SVG and interact with commands, Cache, Background tasks, and Context
and compaction panes. Update plugin identity mounts while preserving existing
store-key assertions. Check idle and working geometry, fill/clipping consistency,
reduced-motion behavior, terminal fallback, and safety of the generated preview.
Tests should exercise visible behavior through existing hooks, not duplicate the
renderer or introduce a new runtime export solely for tests.

Use the verified Windows `2.1.330` executable for plugin validation, marketplace
validation, and the complete Windows test suite. Run strict no-emit TypeScript
checking against matching engine declarations using an actual TypeScript compiler,
not the unrelated npm `tsc` package. Keep missing-license/icon catalog-submission
findings distinct from runtime validation failures.

The unmodified baseline is 215 passing tests, zero failures, and successful plugin
and marketplace validation. Candidate checks must run again after changes. Verify
the entire Mac subtree and its marketplace entry are unchanged, preserve the
annotated `v0.4.27` rollback tag, and inspect the final diff for accidental renames.

### Quality bar and stopping condition

Stage A requires observed native Windows rendering of the candidate and meaningful
interaction, with screenshots and no new hook/render errors. A successful stage,
load notice, browser reconstruction, or green test suite alone does not establish
this milestone. If native evidence is inaccessible, stop before claiming success,
starting Stage B, or merging.

After Stage A, require the complete matching-engine Windows test suite, both
validations, strict type-checking, invariance checks, and a fresh Stage B `judge`
PASS for specification fidelity and code quality. No paid provider probes, secret
reads, automatic warming, or automatic Desktop/gateway restarts are allowed.

Review the actual final diff and shared surfaces for integration approval. Return
to the main checkout for the approved merge/push, run checks after integration,
and stop on any failure rather than fixing forward on main. Installation
replacement is a distinct verified step; staging or restarting is not an update.

## User Stories / Scope

| Ticket | End-to-end behavior | Blocking edges | Acceptance; failure modes and mitigations |
| --- | --- | --- | --- |
| W1. Renamed Windows preview with thicker waterline | A separately named native preview of `token-weather-windows` 0.7.8 shows a more visible waterline while retaining existing band interactions. | Plan approval | Coherent folder, manifest, marketplace, mounts, and preview references; start at 4px/6px bar/tick, tune based on native Windows observation. Prevent duplicate old/new bands, keep warming disabled, and leave Mac untouched. Native evidence gates W2. |
| W2. Harden the demonstrated candidate | The observed release candidate survives the existing regression suite, strict type-checking, manifest/hook validation, and fresh judge review. | Demonstrated W1 | All Windows checks pass; Mac subtree and entry unchanged; rollback tag preserved; release docs accurate; Stage B PASS. Exact replacements and invariance checks prevent broad rename damage. |
| W3. Integrate and replace the Windows installation | The approved candidate is integrated, published, and installed under its new Windows identity without simultaneous old/new enablement. | W2 PASS and final diff approval | Integrate from main only, rerun checks, push, then replace the old Windows install. Stop on integration failure; do not restart automatically or affect Mac. |

Use the local ticket board while the existing no-public-issues-without-designated-
tracker authorization gate remains in force.

## Out of Scope

- Changes to `token-weather-mac`, its accepted geometry, engine, or installation.
- Porting `lastFullSummaryTokens`, additive-delta growth, or mid-turn full lookups.
- Renaming the repository, marketplace, `/tw-*` commands, or runtime pane/store IDs.
- Migrating persisted warming state, changing rates, or making paid probes.
- New runtime APIs, compatibility aliases, lockfile edits, or broad refactors.
- License or catalog artwork decisions, automatic restarts, and unrelated cleanup.

# Background tasks finished-subagent subtitle (Windows 0.7.9 / Mac 0.7.8)

## Problem / Objective

In the `Background tasks` pane (`tw-background`), `Running` subagent cards show a
grey (`dimColor: true`) subtitle line (`<type> · <model> · running`), whereas
finished subagent cards drop that subtitle and collapse to a single title row
identical in appearance to finished `Bash` and `Monitor` rows. Users cannot tell
at a glance which finished tasks were subagents or which model ran them, and
restarting Desktop clears in-memory `agentModels` for subagents whose model was
not explicitly passed in `input.model`. Retain the grey `<type> · <model> · <status>`
subtitle on finished subagent cards only (keeping `Bash` and `Monitor` finished
rows single-line when collapsed) across both `token-weather-windows` (`0.7.9`)
and `token-weather-mac` (`0.7.8`).

## Approach & Implementation Decisions

- **Finished subagent subtitle (`kind === 'Agent'` only) via one shared helper:**
  Extend `FinishedTask` with structured `agentType?: string` and `model?: string`
  (raw model ID) rather than pre-joining strings at each producer. Add one
  shared `agentSubtitle(agentType, model, status)` helper returning
  `[agentType || 'Subagent', fmtModelName(model), status].filter(Boolean).join(' · ')`
  (for example, `judge · Fable 5 · completed` or `Explore · Haiku 5.5 · failed`),
  and call it from both `Running` subagent cards and `pushFinished` inside
  `renderBackgroundPane` (only when `item.kind === 'Agent'`). Render via the
  existing `taskCard` seam (`Text({ size: 'footnote', dimColor: true, children: item.subtitle })`
  on Windows `2.1.330`; `Text({ dimColor: true, children: item.subtitle })` on
  Mac `2.1.295`, which rejects `Text.size`). Keep `Bash` and `Monitor` finished
  rows without `subtitle` so they remain single-line when collapsed, and leave
  nested child tasks (`recordAgentChildTask`) unchanged.
- **Non-redundant expanded `detail`:** Trim expanded `detail` on finished `Agent`
  cards to `id ${agentId}` (matching `Running` cards) so expanding reveals the
  agent ID and any nested child tasks rather than repeating `<type> · <model>`.
- **Complete model resolution without new `$.store` persistence on Windows:**
  - Empirical inspection of a real `2.1.330` session transcript confirmed that
    stored `Agent` `toolUseResult` rows retain `resolvedModel` even for
    `async_launched` background subagents (and `BuiltinToolResults['Agent']`
    declares `resolvedModel?: string` and `modelsUsed?: string[]` on both
    `completed` and `async_launched` variants). Therefore no new `$.store`
    persistence is needed on Windows, avoiding `/clear` empty-sid key bugs and
    hot-hook disk writes.
  - Read `res?.resolvedModel` / `res?.modelsUsed?.[0]` and `res?.agentType` in
    both `tool.call{tool=Agent}` and `refreshTaskHistory` (`$.session.messages()`),
    ahead of `input?.model`, using `||` (never `??`) so empty strings do not
    mask fallbacks. Check all candidate IDs (`[use.agentId, res?.agentId, res?.taskId, use.tool_use_id]`)
    against `s.agentModels` in `refreshTaskHistory`, and ensure `pushFinished`
    upgrades an incumbent `seen` entry's `model`/`agentType` if a later source
    carries richer metadata (preventing first-wins dedup loss).
  - Port `setBoundedRecord` + roster prune (60-entry cap) to `token-weather-windows`
    so in-memory `s.agentModels` stays bounded like `token-weather-mac`.
- **Design study mockup:** Update `backgroundPaneHtml()` in
  `preview/composer-design-study.html` to show a finished subagent card with its
  grey `judge · Fable 5 · completed` subtitle beside a single-line finished
  `Bash` card.
- **Cross-machine verification & integration sequencing:** Windows has `2.1.330`
  only (no `2.1.295` binary or `2.1.295` `claude-code.d.ts`). Complete and
  verify `token-weather-windows` (`0.7.9`) on Windows first, implement the
  `2.1.295`-safe `token-weather-mac` (`0.7.8`) changes + tests on a branch,
  merge Windows `0.7.9` into `main` after Windows Stage B PASS, and gate merging
  `token-weather-mac` (`0.7.8`) into `main` on Mac `2.1.295` validation, tests,
  strict `tsc`, and live Mac Desktop verification (including checking whether
  `2.1.295` retains `resolvedModel` in stored `Agent` transcript rows).

## Testing Decisions

Use the existing `claude-code/testing` element-contract mounts (`paneOf($, 'tw-background')`,
`$.session.start`, `$.session.end`, `$.tool.call`, `$.agent.spawn`, `$.turn.step`,
`$.turn.complete`) without adding new runtime exports or test seams. Update the
existing `bg-item-a-hist` expanded-detail assertion (`judge · a-hist` -> `id a-hist`)
and add focused tests covering:
- Synchronous and `async_launched` `Agent` `use.result.resolvedModel` and
  `modelsUsed[0]` attribution across reload (`$.session.messages()`), including
  when `input.model` is omitted.
- Live `tool.call{tool=Agent}` reading `res.resolvedModel` / `modelsUsed[0]` so
  first-wins dedup never hides the model before `refreshTaskHistory` runs.
- `Bash` and `Monitor` finished cards remaining single-line (no `subtitle` child)
  while finished `Agent` cards render the grey `dimColor: true` subtitle.
- `s.agentsList` non-active fallback rendering the same `Type · Model · Status`
  subtitle, and `s.agentModels` staying bounded at 60 entries.

### Quality bar and stopping condition

- **Windows (`0.7.9`):** Live Windows Desktop screenshot of `Background tasks`
  showing a finished subagent card with its grey `Type · Model · Status` subtitle
  beside a single-line finished `Bash` card, zero hook/render errors in Desktop
  logs, `2.1.330` `plugin validate ./token-weather-windows` and `.` exit 0,
  `plugin test ./token-weather-windows` all passing, strict `tsc --noEmit` exit 0,
  Browser check of `preview/composer-design-study.html` clean, and fresh Stage B
  `judge` PASS.
- **Mac (`0.7.8`):** Do not merge `token-weather-mac` changes into `main` until
  verified on Mac `2.1.295` (`plugin validate`, `plugin test`, strict `tsc`,
  live Mac Desktop check, and Stage B `judge` PASS). No paid provider probes,
  no `.env` reads, no automatic Desktop/gateway restarts.

## User Stories / Scope

| Ticket | End-to-end behavior | Blocking edges | Acceptance; failure modes and mitigations |
| --- | --- | --- | --- |
| T1. Windows finished-subagent subtitle, model resolution & design-study mockup (`token-weather-windows` `0.7.9`) | Finished subagent cards in `Background tasks` show grey `<type> · <model> · <status>` (surviving restarts and async launches via `resolvedModel`/`modelsUsed`) while `Bash`/`Monitor` rows stay single-line; `composer-design-study.html` shows the updated mockup. | Plan approval | Stage `token-weather-preview` in `dev-mods`, observe live Windows Desktop `Background tasks` pane with both a finished subagent card (grey subtitle) and a finished `Bash` card (single-line), zero log errors. Structured `FinishedTask` + single `agentSubtitle` helper + `resolvedModel` in live path prevent producer drift and first-wins dedup loss. |
| T2. Windows hardening & Stage B `judge` (`token-weather-windows` `0.7.9`) | Existing and new tests pin sync/async `resolvedModel`/`modelsUsed`, live-path dedup, `Bash`/`Monitor` single-line invariant, `s.agentsList` fallback, and bounded `s.agentModels`. | T1 Stage A | `2.1.330` `plugin validate ./token-weather-windows` and `.` exit 0, `plugin test ./token-weather-windows` all passing, strict `tsc --noEmit` exit 0, Browser check of `composer-design-study.html` clean, fresh Stage B `judge` PASS. |
| T3. Mac `2.1.295` port (`token-weather-mac` `0.7.8`) & Mac verification handoff | `token-weather-mac` implements the same finished-subagent subtitle and model resolution using only `2.1.295`-safe APIs (`Text({ dimColor: true })`, no `Text.size`, no `agent.report`, no `messages({ last })`). | T1 design settled; Mac verification runs on Mac `2.1.295` | Mac session checks whether `2.1.295` retains `resolvedModel` in stored `Agent` rows, runs `2.1.295 plugin validate`, `2.1.295 plugin test`, strict `tsc` against `2.1.295` `claude-code.d.ts`, live Mac Desktop check, and Stage B `judge` PASS before merging Mac `0.7.8` to `main`. |

Use the local ticket board while the existing no-public-issues-without-designated-
tracker authorization gate remains in force.

## Out of Scope

- Changing `Running` subagent card layout or `Bash`/`Monitor` collapsed row layout.
- Adding new runtime APIs, lockfile edits, or changing `v0.4.27`.
- Merging untested `token-weather-mac` changes into `main` from Windows.
- Paid provider probes, `.env` reads, or automatic Desktop/gateway restarts.


