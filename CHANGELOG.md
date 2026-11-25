# Changelog

All notable changes to `token-tax-weather` are documented in this file.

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
