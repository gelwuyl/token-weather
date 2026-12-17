# Changelog

All notable changes to `token-weather` (formerly `token-tax-weather`) are documented in this file.

## [0.7.12] — 2026-12-17 (Windows-preset waterline bar 4px, grown downward)

### Changed
- **Windows preset waterline bar (`token-weather-windows` + the Windows preset of `token-weather-mac`):** the bar grows from 3px to 4px, downward only — `y="228.5"` is unchanged (the top edge is fixed, so the growth never eats into the band) and `height="3"` → `height="4"` (the bar now spans `228.5→232.5`; the bottom edge moves 1px toward the card's border). The compaction tick keeps its symmetric 2-unit wings around the new bar: `y="226.5"` fixed, `height="7"` → `height="8"` (spans `226.5→234.5`). The track wrap offset stays `-1` — thickness is a rect change, not a strip-position change. The macOS preset's emission is byte-identical and unchanged.

## [0.7.11] — 2026-12-17 (Waterline geometry fix — thin Windows bar and wash sweep restored)

### Fixed
- **Windows preset waterline thickness:** the bar now draws as the designed 3px line — the `8.5→11.5` top/bottom pair measured up from the frame's bottom edge — instead of a 10.5-unit slab (the pair was emitted as y/height where the design meant top/bottom). The tick spans `6.5→13.5`, two units beyond the bar. The macOS preset's paint is byte-identical and unchanged.
- **Windows preset wash sweep:** the tint now advances with the waterline fill edge exactly — the wash is a rect inside the track's own frame, at `usedW` of the same 1000-unit viewBox the fill maps. The frame is the one element the engine span-fills to the full band width every render; every sibling frame or flex box wash attempt collapsed to the engine's ~300px default box, which is why the earlier wash stopped at the band's front portion. The Windows track runs a 240px frame (the wash's vertical reach; the host card's rounded mask cuts the excess) with the bar/tick at their unchanged pixels, and the corner's ring over-reach is a fixed-width patch at the band root.
- **Waterline render stability:** the Windows-preset track pins its markup height at the frame's 240px so the engine's sandboxed frame cannot shrink the drawing across frames (a ~6px fallback render made the bar flicker between looking right and looking like a slab). The mid-turn sweep/pulse animations are unchanged.

## [0.7.10] — 2026-12-17 (Band layout redesign — independent Row 1 / Row 2 settings, both plugins)

### Added
- **Band layout block in the Cache pane (both plugins):** Two independent controls — **Row 1 · Environment details** (`Show` / `Hide`) and **Row 2 · Layout** (`Windows` / `macOS` / `Auto`) — wired to a per-session override in `$.store` (`token-weather:band:<sid>`, versioned `{v: 1, row1, row2}` payload) that wins over the manifest settings; the subtitle discloses Override vs Config resolution. Selecting `Auto` clears the Row 2 override and follows the configured default. On surfaces without `Select` (`token-weather-mac`, engine `2.1.295`) both controls fall back to Button cycles over their own vocabularies. Settings also live in the manifest as `row1Environment` and `row2Layout` on both plugins.
- **Flush + rounded band edge (`token-weather-windows` Windows preset):** The wash and waterline reach the host card's border — the tint over-reaches under the card's top/left border ring and the track runs under the bottom edge — so the host card's own rounded mask shapes the band's corners as one silhouette. The plugin paints no corner clip of its own (a live check showed it cutting inside the card's arc and leaving a wedge). The macOS preset's paint is byte-identical to 0.7.8.

### Changed
- **Default changed: the environment row is now hidden by default.** Previously `environmentRow: "auto"` (the old default) showed Row 1 on Windows/non-macOS; the new `row1Environment` default is `"hide"` and legacy `"auto"` migrates to hidden. An explicit legacy `"show"` / `"hide"` is honored as-is. **Check `row1Environment: show` if you want the old look.**
- **Row 1 is folder + branch only (both plugins):** The `[ X/T | Y/T ]` background counter and the `Cache` button move to a permanent place at the end of Row 2 (after `tok/s`), in every combination of the two settings — they no longer ride along with Row 1.
- **`environmentRow` deprecated:** kept declared one release so existing values migrate (`row1Environment` replaces it); it will be removed in a future release. Stale 0.7.8 per-session layout bytes (`token-weather:layout:*`) are cleared on read and never applied.
- **Row 2 · Layout presets:** both presets paint the waterline from one stretched 1000-unit viewBox source (the form that renders crisp on Desktop 19; the old fixed-px paint faded through the host clip). `Windows` = the thin ~1.5px bar with the flush SVG wash tint; `macOS` = the classic bar (byte-identical) with the Box split wash; `Auto` = the host platform's own look. The forecast wash tint is now **5% opacity** (was 10–12%), so the tint reads as one layer with the card.
- **Version alignment:** `token-weather-mac` jumps 0.7.8 → 0.7.10 to align with `token-weather-windows` (0.7.9 was a Windows-only release).


## [Mac 0.7.8] — 2026-11-29 (Finished-subagent grey subtitle in Background tasks, macOS)

### Changed
- **Finished-subagent grey subtitle (`token-weather-mac`):** Finished subagent cards in `Background tasks` (`tw-background`) now keep the grey (`dimColor: true`) `<type> · <model> · <status>` subtitle they had while running (e.g. `judge · Fable 5 · completed`), so subagent tasks stand out from finished `Bash` and `Monitor` rows, which stay single-line when collapsed. Added structured `agentType`/`model` to `FinishedTask` and one shared `agentSubtitle` helper used by both the `Running` cards and the `Finished` section; nested subagent child tasks are unchanged. Uses only `2.1.295`-safe props (`Text({ dimColor: true })`, no `Text.size`).
- **Live async subagent completion & 50-row Finished window:** Background `Agent` launches (`async_launched`) capture their card metadata at launch (`agentLaunches`) and record into `liveFinishedTasks` when their terminal `<task-notification>` arrives (via `prompt.submit` with a `clearGen` guard, `reconcileBgTasks` with `onlyPending` + pre-captured `bgIds`, or `TaskStop` with a no-flip-back guard), keeping finished subagents in chronological order instead of sinking behind live `Bash` rows. Raised the `Background tasks` Finished display window from 20 to 50 rows, and read `<duration_ms>` from `<task-notification>` so async subagent durations survive restarts.
- **Complete model attribution across restarts and async launches:** `tool.call{tool=Agent}` and the transcript reconstruction (`$.session.messages()`) read the stored `Agent` result's `resolvedModel` / first `modelsUsed` entry and `agentType` ahead of `input.model` (with `||` so empty strings never mask fallbacks), check all candidate launch IDs against `s.agentModels`, and upgrade a first-pushed finished card whose `model`/`agentType` a later source names. A real `2.1.295` transcript confirmed `resolvedModel` survives on `async_launched` rows, so no new `$.store` persistence is used; `s.agentModels` stays bounded via `recordAgentModel` + roster prune, preserving `agentStartTimes` `keepIds`.

## [0.7.9] — 2026-11-29 (Finished-subagent grey subtitle in Background tasks, Windows)

### Added
- **Finished-subagent grey subtitle (`token-weather-windows`):** Finished subagent cards in `Background tasks` (`tw-background`) now keep the grey (`dimColor: true`) `<type> · <model> · <status>` subtitle they had while running (e.g. `judge · Fable 5 · completed`), so subagent tasks stand out from finished `Bash` and `Monitor` rows, which stay single-line when collapsed. Added structured `agentType`/`model` to `FinishedTask` and one shared `agentSubtitle` helper used by both the `Running` cards and the `Finished` section; nested subagent child tasks are unchanged.

### Changed
- **Live async subagent completion & 50-row Finished window:** Background `Agent` launches (`async_launched`) now capture their card metadata (`label`, `agentType`, `model`, `startedAt`) at launch and record into `liveFinishedTasks` when their terminal `<task-notification>` arrives (via `prompt.submit`, `reconcileBgTasks`, or `TaskStop`), keeping finished subagents in true chronological order instead of sinking behind live `Bash` rows. Raised the `Background tasks` Finished display window from 20 to 50 rows, and read `<duration_ms>` from `<task-notification>` in `refreshTaskHistory` so async subagent durations survive restarts.
- **Complete model attribution across restarts and async launches:** `tool.call{tool=Agent}` and the transcript reconstruction (`$.session.messages()`) now read the stored `Agent` result's `resolvedModel` / first `modelsUsed` entry and `agentType` ahead of `input.model` (with `||` so empty strings never mask fallbacks), check all candidate launch IDs against `s.agentModels`, and upgrade a first-pushed finished card whose `model`/`agentType` a later source names (preventing first-wins dedup loss). `s.agentModels` is bounded via `setBoundedRecord` plus a 60-entry roster prune, matching `token-weather-mac`.
- **Non-redundant expanded detail:** Expanding a finished subagent card now reveals `id <agentId>` (matching the `Running` cards) plus any nested child tasks instead of repeating `<type> · <model>`, which moved into the grey subtitle.
- **Design study:** [preview/composer-design-study.html](preview/composer-design-study.html) shows a finished subagent card with its grey `judge · Fable 5 · completed` subtitle beside a single-line finished `Bash` card, and refreshes the running/finished sample labels.

## [Windows 0.7.8] — 2026-11-29 (Windows identity rename & `4px` waterline candidate)

### Changed
- **Windows plugin identity renamed to `token-weather-windows`:** The Windows/Linux plugin and its source folder are now `token-weather-windows` (`0.7.8`); the repository and marketplace stay `token-weather`. The old Windows marketplace entry is replaced, not aliased. `/tw-*` commands, `tw-*` pane/SVG identifiers, and internal `token-weather:*` store-key prefixes are unchanged; command descriptions and the duplicate-command log label now name `token-weather-windows`. A fresh plugin identity means no automatic migration of old persisted warming state — re-arm `/tw-keepwarm` after replacing the old install (`token-weather@token-weather` → `token-weather-windows@token-weather`, never both enabled).
- **`4px` waterline bar (Windows only, measured on Windows Desktop):** Adjusted the bottom `Svg` track (`height: 20`) from `y="8.5" height="11.5"` to `y="5.5" height="14.5"` (compaction tick `y="3.5" height="16.5"`). Windows Desktop's `2.1.330` composer clips this Svg at about `y = 9.5`, not the macOS `y = 11.5`, so `y="8.5"` had rendered as a ~`1px` sliver and the first `y="7.5"` candidate as ~`2px`; the shipped geometry renders a measured `4px` bar and `6px` tick at `2560x1440`, `scale_factor: 1.0`. Track, fill, clip-path, sweep, pulse, tint, timing, and reduced-motion behavior are unchanged; `token-weather-mac` keeps its accepted macOS `3px` geometry.
- **Preview & design study:** [preview/stage-native.mjs](preview/stage-native.mjs) reads the new source paths, uses exact identity/store substitutions (the preview keeps `token-weather-preview` / `token-weather-preview:*` without corrupting the renamed identity), and suppresses both the still-installed `token-weather` and the renamed `token-weather-windows` bands while a preview row exists. [preview/composer-design-study.html](preview/composer-design-study.html) sets the Windows preset to `4px` (`Mac` stays `3px`), adds `4px`/`5px` thickness steps, and no longer labels the track as universally `3px`.

## [0.7.7] — 2026-11-28 (True `3px` waterline bar at `1lh = 19px` clip)

### Changed
- **True `3px` waterline bar (both `token-weather` and `token-weather-mac`):** Adjusted the bottom `Svg` track (`height: 20`) from `y="9.5" height="10.5"` (`2px`) to `y="8.5" height="11.5"` (compaction tick `y="6.5" height="13.5"`) so Desktop's `1lh = 19px` outer card clip (`y = 11.5`) renders a true `3px` (`6` Retina px) visible bar (`5px` tick), and updated [preview/composer-design-study.html](preview/composer-design-study.html) (`trackThickness: 3` default).

## [0.7.6] — 2026-11-28 (True `2px` waterline bar at `1lh = 19px` clip)

### Changed
- **True `2px` waterline bar (both `token-weather` and `token-weather-mac`):** Adjusted the bottom `Svg` track (`height: 20`) from `y="10" height="10"` (`1.5px`) to `y="9.5" height="10.5"` (compaction tick `y="7.5" height="12.5"`) so Desktop's `1lh = 19px` outer card clip (`y = 11.5`) renders a true `2px` (`4` Retina px) visible bar (`4px` tick), and updated [preview/composer-design-study.html](preview/composer-design-study.html) (`trackThickness: 2` default).

## [0.7.5] — 2026-11-28 (`1.5px` waterline bar)

### Changed
- **`1.5px` waterline bar (both `token-weather` and `token-weather-mac`):** Adjusted the bottom `Svg` track (`height: 20`) from `y="10.5" height="9.5"` (`1px`) to `y="10" height="10"` (compaction tick `y="8" height="12"`) so Desktop's `1lh = 19px` outer card clip (`y = 11.5`) renders a `1.5px` visible bar (`3.5px` tick), and updated [preview/composer-design-study.html](preview/composer-design-study.html) (`trackThickness: 1.5` default, `1.5px` step added).

## [0.7.4] — 2026-11-28 (`token-weather-mac` `band-sizer.paddingBottom: 0`)

### Changed
- **Tighter macOS bottom spacing (`token-weather-mac`):** Restored `band-sizer.paddingBottom` from `0.5` back to `0` now that the `1px` waterline bar leaves clean visual separation below `[ X/T | Y/T ]` and `[Cache]`, and updated [preview/composer-design-study.html](preview/composer-design-study.html) (`DEFAULTS_MAC.sizerPaddingBottom = 0`). (`token-weather` already uses `paddingBottom: 0` and stays at `0.7.3`.)

## [0.7.3] — 2026-11-28 (`1px` waterline & mid-turn zero-input parity fix)

### Changed
- **`1px` waterline bar (both `token-weather` and `token-weather-mac`):** Adjusted the bottom `Svg` track (`height: 20`) to `y="10.5" height="9.5"` (compaction tick `y="8.5" height="11.5"`) so Desktop's `1lh = 19px` outer card clip (`y = 11.5`) leaves an exact `1px` visible bar (`3px` tick) along the bottom border.
- **Interactive design study ([preview/composer-design-study.html](preview/composer-design-study.html)):** Replaced the CSS `.track-bar` approximation with the production `<svg viewBox="0 0 1000 20">` clipped by Desktop's `1lh = 19px` outer card, added a live `Waterline thickness (px)` stepper (`0.5px`–`7.5px`, default `1px`), and compacted/reordered Section 1 with a sticky stage so `div.host-card` and all interactive controls stay visible together.

### Fixed
- **Mid-turn zero-input gateway context parity (`token-weather-mac`):** Tracked `lastFullSummaryTokens` separately from per-step `lastSummaryTokens` and switched between-anchor `keepFull` updates from multiplicative scaling (`s.ctx / s.lastSummaryTokens`) to additive delta (`s.ctx + (bdTokens - s.lastSummaryTokens)`), preventing cumulative multi-step growth (`>= 25k`) from missing `breakdown: 'full'` re-anchoring and eliminating under-reporting drift against Desktop's Context window popover.

## [0.7.2] — 2026-11-28 (`token-weather-mac` for Claude for Mac `2.37337.1`, Row 2 `[ X/T | Y/T ]`, & `2px` waterline)

### Added
- **Sibling `token-weather-mac` plugin (`2.1.295` compatibility):** Added `./token-weather-mac/` alongside `./token-weather/` in `.claude-plugin/marketplace.json` so Claude for Mac `2.37337.1` (bundled engine `2.1.295`) runs the full `0.7.x` feature set (`AbovePrompt` band, waterline + tint, `Context and compaction` 12-turn trajectory chart, `Background tasks` pane, `Cache` pane with live `Band layout` switcher, `/tw-*` commands, and cumulative session footer) without breaking Windows `2.1.330`.
- **macOS Row 2 `[ X/T | Y/T ]` + `[Cache]` & bottom clearance:** When Row 1 is omitted (`layout=macOS` or unknown root) in `token-weather-mac`, placed `[ X/T | Y/T ]` (`env-bg`) beside `[Cache]` (`band-cache`) inside `weather-actions` at the end of Row 2 after turn cache + speed telemetry, and set `band-sizer.paddingBottom: 0.5` for bottom clearance above the waterline track.

### Changed
- **`2px` waterline bar (both `token-weather` and `token-weather-mac`):** Thinned the visible waterline progress bar from `3px` to `2px` (`y="4"`, `height="16"`, compaction tick `y="2"`, `height="18"` inside `Svg height: 20`), and updated [preview/composer-design-study.html](preview/composer-design-study.html) (unified `Stage view` + interactive `#inspector`, removing obsolete `preview/context-dashboard-study.html`).

### Fixed
- **Mid-turn compaction `full` re-anchor (`token-weather-mac`):** Added `midTurnCompactDrop` in `refreshWindow` so a >50% mid-turn compaction drop on a zero-input gateway triggers a single `breakdown: 'full'` (`count_tokens`) refresh instead of falling back to raw `summary` until `turn.complete`.

## [0.7.1] — 2026-11-27 (Translucent forecast-tint background on `<to go>` headroom button)

### Changed
- **Headroom button translucent tint:** Wrapped Desktop `weather-headroom` (`plain: true`) in a keyed `Box` (`weather-headroom-wrap`) using the active forecast's translucent `f.wash` background at rest and `rgba(128, 128, 128, 0.22)` on hover (keeping `underline: true` on `terminal`), with `dimColor: true` at rest and `red` at 90%+.

## [0.7.0] — 2026-11-26 (Rename to `token-weather`)

### Changed
- **Plugin, marketplace, repository, and folder rename:** Renamed the plugin, marketplace, GitHub repository (`gelwuyl/token-weather`), and plugin directory (`token-weather/`) from `token-tax-weather` to `token-weather` (updating the host footer label to `token-weather`).
- **Slash commands, pane/SVG IDs, and store keys:** Renamed `/ttw-keepwarm`, `/ttw-cache-tax`, and `/ttw-cache-tax-diagnostic` to `/tw-keepwarm`, `/tw-cache-tax`, and `/tw-cache-tax-diagnostic`, pane/SVG IDs from `ttw-*` to `tw-*`, `$.store` keys from `token-tax-weather:*` to `token-weather:*`, and native preview staging (`preview/stage-native.mjs`) to `token-weather-preview` / `/preview-tw-*`.

## [0.6.1] — 2026-11-26 (Layout polish & live Cache Layout switcher)

### Added
- **Live `Layout` switcher in `Cache` pane:** Added a `Band layout` row with a `Layout` `Select` (`Auto` / `Windows` / `macOS`) inside `renderCachePane`, backed by per-session `$.store` (`token-tax-weather:layout:${s.sid}`) and serialized via `layoutQueue` + `$.ui.invalidate('ui.render')`. Selecting `Windows` or `macOS` overrides `options?.environmentRow` and `$.session.info().platform` immediately without restart (and triggers a `clearGen`-guarded `refreshEnv` branch read when switching to `Windows`); selecting `Auto` deletes the override to follow `userConfig.environmentRow` / `platform`.

### Changed
- **Relocated `sparkline` & `trend` into `Context and compaction` (Proposal 1):** Removed the 3-bar `sparkline` and `trend` from Row 2 (`band()`) and expanded them inside `ctx-runway-card` in `renderContextPane` as a 12-turn forecast-colored `Svg` trajectory chart (`HISTORY = 12`, dashed `compactAt` threshold line, green compaction-drop markers, and 12-bar Unicode sparkline fallback on `terminal`) paired with the colored last-turn delta, average growth rate, and estimated turns to auto-compact.
- **Row 1 right-flushed actions, `[ X/T | Y/T ]` contrast, `3px` waterline & left alignment:** Removed the redundant `+added −removed` diff metric (`env-diff-wrap`, `$.vcs.diff`, and `git diff --numstat HEAD`), flushed `[ X/T | Y/T ]` + `Cache` to the right edge of Row 1 (`justifyContent: 'space-between'`, `ENV_ROW_GAP = 10`), styled `/turnX | ` and `/turnY` inside `[ X/T | Y/T ]` (`variant: 'secondary'`) with `dimColor: true, weight: 'regular'` so live counts stand out while matching `Cache`'s pill size and shade, thinned the visible waterline progress bar from `4px` to `3px` (`y="3"`, `height="17"`, tick `y="1"`, `height="19"`), added Desktop-only `marginLeft: -1` on `folderBtn` (`Svg` present) so Row 1's `📁` aligns flush with Row 2's `☁` without shifting `terminal`, and unified `preview/band-spacing-guide.html` + `preview/composer-design-study.html` into `preview/composer-design-study.html`.

### Fixed
- **Proportional `band-sizer` `weatherRows` sizing:** Replaced raw monospace character counting against `columns - 2` and hardcoded `18` headroom with exact `headroomText.length` and a Desktop proportional-width estimator (`desktopCells`), preventing a phantom blank line below Row 2 when `▲ +13.5k` appears while still wrapping cleanly on narrow widths.

### Verification record
- `215 pass, 0 fail` on bundled `2.1.330` engine tests, strict `tsc --noEmit`, and `claude plugin validate` clean on both `token-tax-weather` and generated `token-tax-weather-preview` (pre-existing directory-only license/icon findings noted).

## [0.6.0] — 2026-11-26 (Context waterline & platform-aware composer band)

### Added
- **Platform-aware layout in one unified codebase:** Reads `$.session.info().platform` plus optional `userConfig.environmentRow` (`"auto" | "show" | "hide"`). Windows and non-macOS hosts show Row 1 above Row 2 (`band-sizer` / `band-content` `paddingX: 0`, `paddingBottom: 0`, `gap: 'xs'`); macOS omits Row 1 and places `Cache` at the end of Row 2 after `tok/s`.
- **Context waterline & live mid-turn fill:** Desktop `AbovePrompt` renders a `Follow forecast` muted background tint inside a full-bleed `waterline-bleed` wrapper (`usedW : 1000 - usedW` `flexGrow` behind `band-content`) and a bottom `Svg` track (`height: 20` at `bottom: -1` flush on the outer card border) with a white compaction tick at `compactAt / window` and feathered `Edge pulse + sweep` animation while `isWorking` is true (`terminal` keeps a `Box`/`Text` fallback). Main-loop `turn.step` updates live `ctx` and `percent` mid-turn without mutating completed-turn history or telemetry. When `$.session.usage()` omits `context.tokens`, `refreshWindow` falls back to `breakdown: 'full'` on `session.start`, `turn.complete`, and compaction sync (never on `turn.step` or ordinary prompts).
- **Row 1 expansion:** Outline branch `Svg` on Desktop (`🌿` on terminal), bold `[ X/T | Y/T ]` (live/turn subagents via `$.agent.list()` + `agent.spawn`/`Agent`, and live/turn shells/monitors/previews via foreground + background `Bash`/`Monitor`/`TaskStop`, `preview_start`/`preview_stop`, `prompt.submit` `task-notification`, and `$.session.messages` reconciliation — avoiding `session.append` which `cc-plugin-sec-default` bypasses) and `Cache` left-aligned after branch (`env-actions` `gap: 1`), and right-aligned `+added −removed` diff counts via `$.vcs.diff` (`isStatOnly: true`) with bounded `git diff --numstat HEAD` fallback (hidden when narrow or outside a repo).
- **Interactive panes (`$.ui.open`):** `Cache` (3-row `Select` layout with report, diagnostic, and unique-token two-step confirmation isolated across `/clear`, pane close, and `/ttw-keepwarm off` via `warmGen`; disabled in native preview), read-only `Background tasks` (`Running` cards with subagent model names, live 1s elapsed ticker running while shown and active, and main-loop in-flight calls plus collapsible `Finished` history reconstructed from `$.session.messages()` with nested subagent child calls and terminal async `Agent` outcomes), and read-only `Context and compaction` (Cycle-First dashboard opened from underlined `<toGo>` / `compact due`: compaction runway meter, single stacked proportional bar + legend for per-cycle text additions resetting on compaction, and 4-tile session token breakdown with collapsible recent turns). All three band buttons toggle open/close when their pane is already shown (`$.ui.panes()`).

### Changed
- **Turn-only band telemetry & cumulative session footer:** Right-aligned `<n> calls / cache <tokens> / <hit>% · <speed> tok/s` on Row 2, `<toGo> (<share>%) to go` headroom wording, and cumulative session totals paired in the footer as `unarmed · session <tokens>, <hit>% hit` (working even when model rates are unconfigured).

### Verification record
- `184 pass, 0 fail` on bundled `2.1.330` engine tests (plus generated native preview validation), strict `tsc --noEmit`, and `claude plugin validate` clean (pre-existing directory-only license/icon findings noted).
- Native Desktop `0.6.0` preview refreshed in `dev-mods` for Stage B `judge` re-audit.

## [0.5.0] — 2026-11-24 (feat/env-band milestone)

### Added
- Stacked environment row above the context-weather band (`📁 <folder> · 🌿 <branch>`), sharing one horizontal inset without narrowing the weather row.
- Click-to-copy buttons for the full project root path and full branch name (or 7-character detached Git revision without `@`), with awaited surface-routed clipboard feedback toasts.
- Environment refresh on session start, completed main turns (including while warming is armed), and `/clear`, preferring `$.vcs.detect` with read-only `.git/HEAD` (including worktree `gitdir:` indirection) and bounded `git` fallbacks.
- Isolated native Desktop development preview generator (`preview/stage-native.mjs`) with separate plugin identity, disabled warming/fork calls, and `AbovePromptList` deduplication.

### Changed
- Renamed slash commands to `/ttw-keepwarm`, `/ttw-cache-tax`, and `/ttw-cache-tax-diagnostic` without legacy aliases, skipping occupied command names and passing through unclaimed `command.run` events.

### Verification record
- `142 pass, 0 fail` on bundled `2.1.330` engine tests, strict `tsc --noEmit`, and `claude plugin validate` clean (pre-existing directory-only license/icon findings noted).
- Native Desktop primary flow (two-row layout and confirmed-copy toasts) demonstrated in user screenshots; narrow native layout, exact OS paste verification, and Stage B hardening carried forward into `0.6.0`.

## [0.4.27] — Baseline on `main` (`1b1279d`)

### Fixed
- Replaced bypassed `session.compact` and `classic.SessionStart` hooks with `turn.complete` compaction detection and `session.end` (`reason: 'clear'`) handling in Desktop 3P environments.
- Preserved context-weather band (`<icon> <word>  <ctx> / <window> (<pct>%) · <spark> · <trend> · <toGo> to go (<share>%) · <calls> / <cache> / <hit>% · <speed> tok/s`), `/keepwarm`, `/cache-tax`, and `/cache-tax-diagnostic`.
