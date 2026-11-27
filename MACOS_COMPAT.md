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
*(To be filled in by the macOS Claude session.)*
