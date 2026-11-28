# Native Desktop development preview

The acceptance preview runs inside the **actual Desktop composer**, not in a
Browser reconstruction. It is a separate session-local development plugin;
the installed `token-weather` marketplace copy is not updated.

## Staging

`stage-native.mjs` reads the candidate hooks module and writes a new preview
plugin folder. Pass the current plugin-authoring skill's absolute session folder
plus `token-weather-preview` as its argument. It reads the candidate from
`token-weather-windows/`. It refuses an existing target
rather than silently overwriting another preview. Validate the generated plugin
with the matching engine before ending the turn that stages it.

The preview preserves the candidate's renderer, real project readings, refresh
and clipboard handlers. The generator makes only development-safety adaptations:

- Separate plugin name and `/preview-tw-…` command names avoid installed command
  ownership conflicts and isolate persistent store values.
- The warming command and the `Cache` pane's arming action both refuse to arm,
  and the paid fork call is removed as a second safeguard. No preview model
  request is sent.
- The installed status line is left alone; the preview does not write a duplicate.
- While a valid preview band exists, an AbovePromptList hook leaves out the
  old `token-weather` and renamed `token-weather-windows` bands in this session
  only (both Windows identities are suppressed while the preview row exists).
  If the preview produces no band, the installed one is retained. Other
  plugins' rows are unchanged.
- A load toast identifies the development preview, not a completed native test.

The preview manifest reads the version and `userConfig` dynamically from
`token-weather-windows/.claude-plugin/plugin.json` and records the candidate
source hash for reproducibility. None of these preview-only adaptations is made to the
release module.

## What counts as evidence

The plugin-authoring engine loads or asks to enable the staged mod at turn end.
A staged folder or successful validation is not a successful load. A successful
load notice is not proof of correct paint or clipboard delivery either.

Inspect the native composer:
- On Windows/non-macOS, Row 1 shows folder and branch `Svg` on the left with
  `[ X/T | Y/T ]` and `Cache` flushed right on one line above Row 2; on macOS
  (or `environmentRow: "hide"`), Row 1 is omitted and `Cache` sits at the end
  of Row 2 after `tok/s`.
- The `Follow forecast` waterline tint `Box` clips cleanly inside the band's
  rounded corners, and the bottom `Svg` track stretches full width with the
  white compaction tick and `Edge pulse + sweep` motion while working.
- Press folder and branch and inspect the toast and pasted clipboard text; open
  `Cache`, `Background`, and `Context and compaction` panes and verify read-only
  views and disabled warming in preview.
- Existing commands and telemetry must remain usable. Only observed outcomes
  count; record any refusal or missing behaviour. Do not start the Stage B
  judge until Stage A has a meaningful native demonstration.

Removal or refresh of the development copy is separate from an installed plugin
update. No global settings, CLI interface demo, installed copy reload, Desktop
restart, merge or push is part of this preview.
