# Stacked environment band — Approved 0.5.0 Blueprint

## Problem / Objective

Restore immediate awareness of the session's folder and Git branch above the
context-weather row, without reducing the weather row's available width or
repeating the host's permission mode or surface indicators.

Approved on 2026-11-23, with the clarification that the user uses Claude Desktop,
not the CLI interface. On 2026-11-24 the user rejected the Browser reconstruction
as acceptance evidence and approved a temporary native Desktop development
preview under a separate identity. The candidate must be seen in the actual
Desktop composer; engine verification supports, but does not replace, that
observation. The installed Windows plugin remains at 0.4.27 until separately
approved. The prior band/status split remains a constraint; this blueprint
supersedes the earlier execution plan, not its established telemetry semantics.

## Approach & Implementation Decisions

### Band composition and display contract

The existing AbovePrompt render interface remains the only band seam. A column
with one shared horizontal inset contains an environment row above the existing
weather row. The environment row is horizontal and non-wrapping; its absence
leaves the weather row with its original inset. The weather grammar, forecast,
colours, thresholds, notices, and status-line fallback remain unchanged.

The environment row contains dim, plain buttons labelled `📁  <folder>` and
`🌿  <branch>`, separated by `  ·  `. The folder is the final segment of the
session project root, not the repository's main checkout. The environment row
has its own rendering helper so it can be removed without changing weather
formatting. Missing roots omit the environment row. Missing branches omit both
the branch button and separator. Existing command ownership, survey, and
no-window gates continue to apply to the entire band.

The environment row stays one line at narrow widths. A conservative character
budget, non-wrapping row containers, and truncating Text children constrain the
button labels. Emoji consume two terminal cells in the budget. Display labels
may be shortened; accessible names and copy payloads retain the full values.
No new maxLines requirement is introduced. Native Desktop button chrome cannot
be measured by the Browser mockup and remains a runtime verification limit.

### Environment readings

Refresh at session start, main-turn completion, and clear. Read the current
session project root each time, so a host directory/worktree move is reflected
at the next refresh. A shell-only change of directory does not redefine the
project root. A detected change invalidates the band even while warming is
armed. Branch work never runs while rendering and never prevents weather or
commands from starting when a read fails.

Prefer the engine's optional version-control detection interface. A null answer
means no repository and ends detection with no fallback filesystem reads or
processes. For Git, a branch is shown verbatim; detached HEAD is shown as
`@<7-character revision>`. Another version-control system's revision is not
formatted as a Git SHA. A detection failure or an older host lacking that
interface permits a read-only HEAD fallback, including Git worktree `gitdir:`
indirection; the last fallback is bounded Git commands with successful exit
codes required. No shell interpolation, writes, network requests, or settings
changes are used. Failure clears an old branch instead of keeping stale data.

### Copy interactions

Buttons return their asynchronous handler's promise. Folder presses copy the
full project-root path; branch presses copy the full branch name, or the short
revision without the decorative `@` for detached HEAD. Route the copy to the
press's surface rather than a surface captured when the tree was drawn.

Every result gets a brief toast. Only a confirmed copy reports success;
`unanswered` reports uncertainty, other negative results report unavailability,
and exceptions use generic wording rather than echoing a host error. Negative
feedback includes the original text for reference, but is not advertised as a
selectable or working clipboard fallback on Desktop.

### Packaging and compatibility

Both plugin versions become 0.5.0. The worktree ignore is declared before any
commit. Preserve existing terminal and bandless-surface behaviour and tests;
new visual and interaction acceptance targets Desktop only. Do not add a
terminal demo, older-host certification project, state migration, new settings,
or public API. Optional newer interfaces and existing compatible primitives
avoid needless breakage without claiming native tests on older hosts.

### Slash command names

The 0.5.0 candidate registers `/ttw-keepwarm`, `/ttw-cache-tax`, and
`/ttw-cache-tax-diagnostic` instead of the unprefixed names. Argument handling,
warming, reports, and store keys stay unchanged. No legacy aliases are added.
The mod skips occupied names and does not answer calls for names it did not
claim. The session-local native development preview keeps a distinct
`/preview-ttw-` namespace and does not arm warming.

## Testing Decisions

Keep the highest existing test seam: the engine event fixtures and the engine's
Desktop surface mount. Add call-recording answers beneath the plugin for root,
version-control detection, filesystem reads, processes, clipboard, and toast.
Assertions inspect the drawn Box hierarchy and keyed Buttons, then press those
Buttons. Text-only concatenation is retained for weather assertions, not used
as evidence for the environment row. Invalid trees must fail loudly; a valid
empty pass is the only case treated as an absent band. This introduces test
helpers, not a new production seam.

Good tests describe visible behaviours and side-effect boundaries: folder plus
branch on one row above weather; folder-only and unknown-root omission; short
Git revision on detached HEAD; full copy text despite truncation; all copy
results; refreshed branch/root on a completed main turn and clear; armed
warming refresh; root separators and trailing slashes; worktree indirection;
no fallback after an authoritative no-repository answer; and no failed process
output used as a branch. Preserve the 112 existing telemetry and safety tests.
Add the current isCollapsed render prop to fixtures.

Use the bundled 2.1.330 engine for plugin test and validate. Using its executable
as development tooling is not a live CLI interface test. Acceptance requires all
tests passing, no hook or manifest validation failures, no TypeScript warnings,
and a strict no-emit type-check against this build's declarations (including
unused-local checking). Declarations and temporary compiler config remain
unpublished build artifacts. Pre-existing directory-profile license/icon
findings are outside this feature and must remain explicitly reported.

The native preview uses a session-local development plugin and the candidate's
actual renderer and real project readings, not a Browser reconstruction. Give it
a separate plugin and command identity to coexist with the installed 0.4.27
copy without changing settings or taking its commands. The preview must not
arm warming or make paid model calls. Stage it in the current plugin-authoring
session folder and validate before reporting it ready to load. Loading happens
at turn end under the engine's own enablement gate. Verify the load notice and
the actual Desktop band, inspect native screenshots at wide and narrow pane
sizes, and press the folder/branch controls. A validation pass, staged files, or
an enablement notice alone does not prove successful native paint or clipboard.
Keep any unobserved native behaviour explicitly unverified. The rejected Browser
prototype is not an acceptance deliverable.

### Quality bar and stopping condition

Stage A ends with an interactive native Desktop demonstration of the stacked
row; tests and the rejected Browser prototype do not replace that demonstration. Then a fresh judge audits
the implementation and preview against this blueprint, and actionable gaps are
fixed and rechecked. Stop with a committed, verified feature branch and preview
for user review, or with a concrete blocker. Do not equate that checkpoint with
native Desktop runtime approval, deployment, or integration. Main and
origin/main stay at 1b1279d; Windows installed plugin stays at 0.4.27. No paid
model calls, reload of the installed plugin, restart, merge, rebase, or push.

## User Stories / Scope

| Ticket | End-to-end behaviour | Blocking edges | Acceptance; failure modes and mitigations |
| --- | --- | --- | --- |
| 1. Establish verifiable environment-band packaging | The 0.5.0 candidate is identifiable and the existing engine seam can expose both valid environment trees and failures. | Approval | Matching versions, worktree ignored, isCollapsed fixture fixed, call-recording fixtures, invalid trees not swallowed, existing tests green. Stage only named files; generated outputs stay ignored. |
| 2. Show the stacked environment row | A Desktop user sees folder and branch on one line above unchanged weather, including narrow panes. | 1 | Separate horizontal children in the column, single inset, keyed dim buttons, deterministic truncation, clean omission and existing gates. Avoid unsupported props; verify Desktop mount. |
| 3. Keep the environment truthful | A Desktop user sees the current project folder and branch or detached revision after a turn or clear. | 1 | Primary detection, authoritative null, HEAD/worktree/process fallbacks, successful exit checks, root and branch changes with warming armed, failed reads clear stale values. No reads or processes during render. |
| 4. Copy the complete environment value | A Desktop user pressing a shortened folder/branch gets the complete copy payload and honest result feedback. | 2 | Promise-returning handlers, press surface, complete path/branch/revision payloads, success, uncertainty, unavailable and exception feedback tested. Do not claim unconfirmed Desktop clipboard success. |
| 5. Demonstrate and harden the Desktop candidate | The user can review the running native Desktop band before deciding on installation. | 2, 3, 4 | Session-local development identity, actual composer paint and presses observed, native screenshots, no hook refusal, docs matching behaviour, all verification gates and fresh judge pass. Unobserved native behaviours stay explicitly unverified. |

## Out of Scope

Changing main or origin/main; syncing or updating the Windows installation;
enabling development mods outside the approved session preview; terminal/CLI
visual demos; claiming a browser is the
native Desktop renderer; paid warming/probes; changing telemetry, rates, cache
accounting or permissions; settings/lockfiles/migrations; a plugin-directory
submission or licensing decision; integration, pushing, or a pull request before
integration approval.
