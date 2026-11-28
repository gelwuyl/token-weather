# macOS Compatibility Brief (`Claude for Mac 2.37337.1`, Oct 13, 2026)

## Context
- **Windows Desktop (`2.1.330`, Nov 2026):** Runs `token-weather@token-weather` (`0.7.1`, `main` at `8131f35`) cleanly.
- **Claude for Mac (`2.37337.1 (ba51ab)`, Oct 13, 2026):** Intentionally kept at this version (do **not** ask the user to update Claude for Mac). When `token-weather@token-weather` (`0.7.1`) was installed from `gelwuyl/token-weather` after removing the old plugin and restarting Claude for Mac, the plugin did not show up at all (no band, no status line, no `/tw-*` commands).
- **Preserved rollback:** Branch `release/0.4` and tag `v0.4.27` (`1b1279d`) remain untouched on `origin` (`0.4.27` was built for the Oct 10–13 `2.1.293`–`2.1.295` engine era).

## Goal
Bring as many `layout=macOS` features from `0.7.1` as Claude for Mac `2.37337.1` supports — Row 2 + `Cache` button (no Row 1), waterline bar + tint, `Context and compaction` pane (12-turn trajectory chart), `Cache` pane, `/tw-keepwarm` / `/tw-cache-tax` / `/tw-cache-tax-diagnostic`, and `session <tokens>, <hit>% hit` footer — without breaking Windows `0.7.1` on `main`.

## Step 1 — Diagnose `2.37337.1` on Mac (Before Editing Code)
1. Locate the exact Claude Code engine binary bundled inside Claude for Mac (`2.37337.1`) — do not rely on an older `claude` on `PATH` — and record its `--version`.
2. Run `<mac-engine> plugin validate ./token-weather` and inspect `~/Library/Logs/Claude*/main.log` and `cli-diagnostics.jsonl` (plus `~/.claude/settings.json`, `~/.claude/plugins/installed_plugins.json`, and `~/.claude/plugins/known_marketplaces.json`) to capture the exact reason `0.7.1` failed to load or render.
3. Load the `plugin-authoring` skill on Mac so `2.37337.1` writes its exact `claude-code.d.ts`, and check which `0.7.1` features `2.37337.1` supports vs rejects:
   - Manifest: `userConfig` / `userConfig.environmentRow.options`
   - Hooks: `ui.close`, `ui.render{Pane}`, `ui.render{CommandOutput}`, `session.measure`, `command.run{compact}`, `agent.spawn`, `agent.report`, `tool.call`
   - `$` methods: `$.session.info`, `$.session.messages`, `$.agent.list`, `$.vcs.detect`, `$.ui.open`, `$.ui.close`, `$.ui.panes`, `$.ui.copy`
   - UI elements/props: `Svg` (`isInteractive`), `Select`, `Box.hover`, `Box.position: 'absolute'`, `Button.variant`, `Text.weight`
4. Check whether `2.37337.1` accepts a multi-plugin `.claude-plugin/marketplace.json` on `main` when `./token-weather` (`0.7.1`) is listed alongside a second `./token-weather-mac` plugin (or whether `2.37337.1` validates/rejects the whole marketplace if `token-weather` `0.7.1` is present, which would require a separate `mac` branch instead).

## Step 2 — Build, Verify & Push on `feat/mac-compat`
1. Record all findings under `## Mac Engine Findings` at the bottom of this file (`MACOS_COMPAT.md`).
2. **Preferred layout (if `2.37337.1` accepts multi-plugin `marketplace.json`):**
   - Leave `./token-weather/` (`0.7.1` for Windows) completely untouched.
   - Create `./token-weather-mac/` (with `layout=macOS` baked in — no Row 1, no `userConfig.options` if rejected) implementing every `layout=macOS` feature that `2.37337.1` supports, and add `token-weather-mac` to `.claude-plugin/marketplace.json` and `.gitignore` (`token-weather-mac/hooks/*.js`, `token-weather-mac/tests/*.js`).
   - *(Fallback if `2.37337.1` rejects `main`'s `marketplace.json` when `0.7.1` is listed: note that clearly in `## Mac Engine Findings` and adapt `./token-weather/` on a separate `mac` branch instead of `main`.)*
3. Verify with Mac's bundled `2.37337.1` engine:
   - `<mac-engine> plugin validate` clean
   - `<mac-engine> plugin test` all passing
   - Strict `tsc --noEmit` clean against `2.37337.1`'s `claude-code.d.ts`
   - Live demonstration in Mac Claude Desktop (via `dev-mods` preview or local install) + Stage B `judge` audit.
4. Commit and push `feat/mac-compat` to `origin` so the Windows session can review and integrate into `main`.

## Constraints
- Do **not** modify `main`, `release/0.4`, or `v0.4.27`.
- Do **not** modify `./token-weather/` (`0.7.1` Windows plugin) on `feat/mac-compat`.
- Do **not** commit secrets, `.env`, API keys, or personal data.

## Mac Engine Findings

### 1. Bundled Engine Binary & App Version
- **Claude for Mac app:** `/Applications/Claude.app` (`CFBundleShortVersionString` = `2.37337.1`, `CFBundleVersion` = `2.37337.1`, Oct 13, 2026).
- **Active bundled engine binary** (confirmed in `~/Library/Logs/Claude-3p/main.log` via `required_version:2.1.295`):
  `~/Library/Application Support/Claude-3p/claude-code/2.1.295/9d6405864fdc/claude.app/Contents/MacOS/claude`
  - `--version`: `2.1.295 (Claude Code)`
- **Other binaries on disk (not spawned by `2.37337.1`):**
  - `PATH` `claude` (`~/.local/bin/claude`): `2.1.251 (Claude Code)`
  - `~/Library/Application Support/Claude-3p/claude-code/2.1.308/a93ded4b1b47/claude.app/Contents/MacOS/claude`: `2.1.308 (Claude Code)`

### 2. Why `token-weather` `0.7.1` Failed to Load on `2.37337.1`
- **Install & config state:**
  - `~/.claude/settings.json` has `"token-weather@token-weather": true` and `extraKnownMarketplaces.token-weather` pointing to `https://github.com/gelwuyl/token-weather.git`.
  - `~/.claude/plugins/known_marketplaces.json` has `token-weather` cloned at `~/.claude/plugins/marketplaces/token-weather` (`8131f35`).
  - `~/.claude/plugins/installed_plugins.json` has `token-weather@token-weather` `0.7.1` (`8131f353409fe6e2b7a3b860acc843609970d883`) cached at `~/.claude/plugins/cache/token-weather/token-weather/0.7.1`.
  - `~/Library/Logs/Claude-3p/main.log` (`2026-11-28 02:22:18–02:22:21`) shows `CCDMarketplacePluginManagerCLI` added the marketplace and installed `token-weather@token-weather` cleanly (`exit code 0`, `Stored manifest for "token-weather@token-weather" with 6 files`), and `LocalPluginsReader` found 6 local plugins. `cli-diagnostics.jsonl` shows `load_plugin_hooks_started` / `load_plugin_hooks_completed` with no surfaced hook error.
- **Root cause (`<mac-engine> plugin validate ./token-weather` & `plugin test ./token-weather`):**
  - `2.1.295 plugin validate ./token-weather` fails at load-time hook validation:
    `modules../register.ts: token-weather: .../token-weather/hooks/register.ts, compiled line 3498 on("agent.report", async ($, e, next) => {: "agent.report" is not an event; $ is always spelled $.noun.event(...) at the call site, on is always on("<event>", hook), and next.to always next.to(e, "<tier>")`
  - `2.1.295 plugin test ./token-weather` fails to load the module with the same `HooksError` (`"agent.report" is not an event`), plus `"session.info" is not an event` in the test harness.
  - Because `2.1.295` rejects `on("agent.report", ...)` before `register()` executes, no commands (`/tw-*`), status line, or `AbovePrompt` band ever register.

### 3. `2.1.295` API & UI Compatibility Matrix (from `2.1.295` `claude-code.d.ts`, `tsc`, and `plugin test` probes)
- **Manifest:**
  - `userConfig` / `userConfig.environmentRow.options`: **Supported** (passes `2.1.295 plugin validate` and `test(..., { options: { environmentRow: 'hide' } })`).
- **Hooks:**
  - `ui.close`: **Supported**
  - `ui.render{Pane}`: **Supported** (`placement` is `'dock' | 'inline'`; `'widget'` does not exist in `2.1.295`)
  - `ui.render{CommandOutput}`: **Supported**, without `plugin: '*'` in the matcher (`RenderInput` has no `plugin` field in `2.1.295`; use `{ component: 'CommandOutput', props: { command: 'compact' } }`)
  - `session.measure`: **Supported**
  - `command.run{compact}`: **Supported**
  - `agent.spawn`: **Supported**
  - `agent.report`: **Rejected (load-fatal)** — `"agent.report" is not an event`
  - `tool.call`: **Supported**
  - *(Note: `AbovePromptList` used by `preview/stage-native.mjs` is also absent from `2.1.295` `RenderComponent`.)*
- **`$` methods & event/message shapes:**
  - `$.session.info`: **Absent / Rejected** (`"session.info" is not an event`; `SessionInfo` not exported)
  - `$.session.messages`: **Supported with narrower signature** — accepts `{ agentId?, as? }` only; passing `{ last }` or `{ after }` fails `tsc` and **rejects at runtime** in `2.1.295`. `SessionMessage` also lacks `uuid`.
  - `$.agent.list`: **Supported with narrower `AgentInfo`** — `{ id, teammateId?, description, type, status, parentId?, spawnedBy?, name? }`; lacks `model`, `label`, `startTime`.
  - `$.vcs.detect`: **Absent / Rejected** (`Property 'vcs' does not exist on type 'EngineInterface'`; `VcsDetectResult` not exported). `$.session.repo()` (`SessionRepo | null`) is available instead alongside `.git/HEAD` and `git` fallbacks.
  - `$.ui.open`, `$.ui.close`, `$.ui.panes`: **Supported**
  - `$.ui.copy`: **Supported** (`UiCopyResult.reason` is `'no-surface' | 'no-clipboard' | 'refused'`; no `'unanswered'` arm)
  - `PromptSubmitInput`: lacks `command` field in `2.1.295` (use `/^\s*\/compact(?:\s|$)/i.test(e.text)`).
- **UI elements & props:**
  - `Svg` (`isInteractive: true`): **Supported** (on `desktop`, `mobile`, `vscode`; absent on `terminal`)
  - `Select`: **Supported** (on `desktop`, `terminal`, `vscode`; absent on `mobile`)
  - `Box.hover`: **Supported**
  - `Box.position: 'absolute'`: **Supported**
  - `Button.variant` (`'primary' | 'secondary'`): **Supported**
  - `Text.weight`: **Refused at runtime** (`Text prop "weight" is not allowed`) — use `bold: true` or omit.
  - Additional `0.7.1` props **refused at runtime** by `2.1.295`:
    - `Text.size`, `Text.mono`, `Text.tabular` (`Text prop "<name>" is not allowed`)
    - `Box.gap: 'xs' | 'sm'`, `Box.paddingY: 'xs'`, `Box.marginTop: 'xs'` (`Box prop "<name>" must be a finite number within 10000`)

### 4. Multi-Plugin `.claude-plugin/marketplace.json` Check
- **Accepted:** `2.1.295 plugin validate` passes cleanly on a multi-plugin `.claude-plugin/marketplace.json` listing `./token-weather` (`0.7.1`) alongside `./token-weather-mac`.
- **Decision:** Use the **Preferred layout** — leave `./token-weather/` (`0.7.1` for Windows) untouched, create `./token-weather-mac/` with `layout=macOS` baked in (`Auto` defaults to Row 2 + `Cache`, no Row 1), and register `token-weather-mac` in `.claude-plugin/marketplace.json` and `.gitignore`.
