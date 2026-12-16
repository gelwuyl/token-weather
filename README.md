# token-weather

**A forecast band above the prompt, a quiet state line beside the model picker.**

Every long-running agent session lives under atmospheric pressure. Context accumulates turn by turn, the prompt cache cools in the silence between human thoughts, and autocompaction looms at the window's edge. `token-weather` gives this invisible physics a visible, unobtrusive horizon right where you compose your next thought:

- **The AbovePrompt band** charts the live weather of your context window: an optional folder + branch row (Row 1, hidden by default), a platform-aware Row 2 silhouette (`Windows` / `macOS` / `Auto`), a permanent `[ X/T | Y/T ]` + `Cache` cluster at the row's end, a forecast-matched context waterline with live mid-turn `turn.step` fill, remaining headroom before `/autocompact`, turn cache efficiency, token generation speed, and interactive `Cache`, `Background`, and `Context & compaction` panes (with the expanded 12-turn trajectory chart and trend/pace summary).
- **The status line** anchors persistent telemetry beside the model picker: `unarmed` or `on` with absolute clock times for the next ping and window expiry, plus cumulative session cache reads and hit rate (`session <tokens>, <hit>% hit`) — or, where no connected surface can paint the band, the context facts themselves.
- **A notice** briefly supersedes the status line when a threshold is breached or an action demands attention: cold resumes, expiring caches, and unbudgeted writes.

## Install

```text
/plugin marketplace add gelwuyl/token-weather
/plugin install token-weather-windows@token-weather
```

**With the `claude` CLI:**

```bash
claude plugin marketplace add gelwuyl/token-weather
```

```bash
claude plugin install token-weather-windows@token-weather
```

**Upgrading from the old Windows identity (`0.7.7` and earlier)?** A plugin update
cannot change an installed plugin's identity. Replace the old installation rather
than running both: disable/uninstall `token-weather@token-weather`, then install
`token-weather-windows@token-weather`. Never enable both identities at once:
the second one declines the shared `/tw-*` commands with a log notice, draws no
band, and writes no status line (so the old identity could keep running instead
of `0.7.10`). Warming state does not migrate automatically — re-arm `/tw-keepwarm`
in the new plugin. The macOS plugin (`token-weather-mac`) is separate and
unaffected.

**The band needs desktop or terminal.** Where no connected surface supports it, the status line carries the window facts itself — a substitution, not an extra readout beside the band.

## Commands

| Command | What it does |
| --- | --- |
| `/tw-keepwarm` | Arms a six-hour warming window, pinging after 50 minutes of idle |
| `/tw-keepwarm 90m`, `/tw-keepwarm 2h30m`, `/tw-keepwarm 6h` | Arms a window of that length |
| `/tw-keepwarm 6h every 20m` | Starts the search at a 20-minute idle interval; the window must precede `every`. The interval then converges as pings bracket the provider TTL |
| `/tw-keepwarm always` | Six-hour window, for `cache-tax` compatibility; not unbounded, not remembered across sessions |
| `/tw-keepwarm off` | Disarms warming |
| `/tw-keepwarm status` | Reports what is armed |
| `/tw-cache-tax` | The full card: cache state, context, window, autocompact threshold, token counts, rates, price comparison, warming break-even |
| `/tw-cache-tax-diagnostic` | Read-only report of whether the host exposes pricing; prints no settings values |

- **There is no `/tw-keepwarm on`.** Run bare `/tw-keepwarm` to arm it. A displayed `on` is an operational state label, not an executable command.

### How `/tw-keepwarm` works

**Warming is an actual model request, not an HTTP header.** It is a conversation kept alive across silence. Prompt caching is provider-side: the host keeps the processed token prefix in memory, bills a fraction of the input rate to read it, and evicts it after an unadvertised idle duration. Re-sending the prefix resets that timer. A ping does not petition a server to preserve state — it *exercises* the cache, which is the singular physical event that keeps it warm.

- **Arming sends nothing.** It simply arms a quiet timer.
- **When the timer fires**, the plugin invokes the engine's fork, replaying the session's exact prefix — model, system prompt, active tools, and conversation history — capped with a single prompt:
  ```text
  Reply with the single word: warm
  ```
  The call is tool-less, routed through your session's existing authenticated path, and the trailing ping word is never cached.
- **Survival is verified empirically, never assumed.** The reply returns the engine's verified token counts:
  - `read > 0` and `write < 10% read`: The prefix was served warm; the window remains safely armed and records the proven idle gap.
  - `read 0` and `write 0`: The provider cached nothing at all, so the window disarms immediately.
  - Cold write (`write >= 10% read`): The cache had expired; the window halves the interval and keeps searching down to the 1-minute floor, disarming only if the cache already expires at or below 1 minute.

### How the ping interval converges

**`every` defines the starting frontier, not a permanent cadence.** Each ping tests the provider's unadvertised TTL clock against a known idle duration, tightening a binary search bracket around the boundary:

| Ping attempt | Bracket established | Next scheduled ping |
| --- | --- | --- |
| 50m, cold | TTL is strictly under 50m | 25m |
| 25m, warm | TTL is at least 25m | 38m |
| 38m, warm | TTL is at least 38m | 44m |
| 44m, warm | TTL is at least 44m | 47m |
| 47m, cold | TTL is strictly under 47m | 45m |
| 45m, cold | TTL is strictly under 45m | Settles stably at 42m |

The search halts once the bracket narrows to a two-minute margin, locking into the longest proven survival gap less that buffer. This avoids the wasteful polling of naive halving (which would have stuck at 25m, sending nearly 1.8× more requests). Cadence is clamped at one minute minimum, stops immediately if the route caches nothing at all, and persists in session storage so subsequent windows resume at the learned interval.

**Four operational boundaries:**
- **Provider-agnostic by design.** Anthropic explicit breakpoints and automatic gateway prefix caching are both preserved identically through reuse, requiring no custom headers.
- **Warming cannot create caching upstream.** If the harness or provider does not mark the prefix as cacheable, pings record zero reads and the window halts.
- **Gateway response caches are separate.** Router-level whole-response caches (such as OpenRouter's) are orthogonal to prompt caching and unaffected by pings.
- **Warming spends model tokens.** When `cacheWrite` is zero, a cold re-write costs nothing in dollars — so warming protects interactive latency, not financial spend.

## The band

### Band layout (Windows 0.7.10 / Mac 0.7.10)

Two sibling plugins in `.claude-plugin/marketplace.json` serve Windows/Linux (`token-weather-windows` 0.7.10, engine `2.1.330+`) and Claude for Mac `2.37337.1` (`token-weather-mac`, engine `2.1.295`). The band's shape is two independent settings, settable in the manifest and live in the **Cache** pane's **Band layout** block (per-session override in `$.store`, applied immediately via `$.ui.invalidate('ui.render')` without restart):

- **Row 1 · Environment details** (`Show` / `Hide`) — the folder + branch row above the weather row. **Default `Hide`** (was shown under the old `environmentRow: "auto"` default; explicit legacy `show`/`hide` migrates as-is, `auto` becomes hidden — set `row1Environment: "show"` for the old look). On surfaces without `Select` this control is a Button cycle.
- **Row 2 · Layout** (`Windows` / `macOS` / `Auto`) — the weather row's paint preset. **Default `Auto`** = the host platform's own look. Both presets share the crisp stretched waterline; `Windows` is the thin ~1.5px bar with the flush SVG wash tint (the wash and waterline reach the host card's border and the card's own rounded mask shapes the corners), `macOS` is the classic bar with the Box wash tint (byte-identical to the pinned look). The forecast wash tint is 5% opacity. The pane's `Auto` clears the per-session override and follows the manifest setting.

With Row 1 hidden (the default), the band is one row — the background counter and `Cache` live permanently at its end in every combination:

```text
☁  Cloudy  164.1k / 362k (45%)  ·  177.9k (49.1%) to go    4 calls / cache 1.5M / 97% · 40 tok/s  0/0 | 0/0  Cache
```

With Row 1 shown, it holds folder + branch only, above the weather row:

```text
📁  observatory  ·  <branch-svg> feat/env-band
☁  Cloudy  164.1k / 362k (45%)  ·  177.9k (49.1%) to go    4 calls / cache 1.5M / 97% · 40 tok/s  0/0 | 0/0  Cache
```

On Row 1 (when shown):
- **Folder & branch (left):** The folder is the last segment of the **session's project root**, including its own worktree, not the main checkout. Pressing it copies the full root path. The branch button (with an outline branch `Svg` on Desktop or `🌿` on terminal) copies the full branch name; detached Git HEAD is shown as `@1b1279d` and copies `1b1279d` without the decorative `@`. A folder outside a repository has no branch button or separator. If the host reports no root, Row 1 is omitted.

At the end of Row 2 (always):
- **`[ X/T | Y/T ]` (background counter):** Split live/turn counters (`live` bright / `/turn` dimmed): `X` counts currently active subagents/teammates (`pending`, `running`, `waiting`) from `$.agent.list()` and `T` counts unique subagents spawned/active this turn; `Y` counts currently running shells/monitors (both foreground in-flight `Bash`/`Monitor` calls and background `Bash`/`Monitor` tasks) and `T` counts main-loop `Bash`/`Monitor` calls plus non-reused `preview_start` servers started this turn (decremented on same-turn `preview_stop`). Turn totals reset on the next user prompt while still-running background tasks remain counted (pre-load shells, Terminal panel tabs, and Workflow workers are excluded). Pressing it toggles the read-only **Background tasks** pane showing `Running` tasks (active subagents with model name, running background shells/monitors, and main-loop in-flight calls with a live elapsed ticker) plus a collapsible `Finished` history reconstructed from `$.session.messages()` (with subagent child calls nested inside their parent agent card).
- **`Cache`:** Toggles the **Cache** pane with live context/cache summary, three structured command rows (`View report`, `Run diagnostic`, and `Window` `Select` + `Review warming` with explicit two-step confirmation before arming `/tw-keepwarm`), and the **Band layout** block (the two controls above) for 1-click live layout switching without restart.

Long labels shorten to keep Row 1 on one line; their accessible names and copy payloads remain complete. Environment readings refresh at start, after a completed main turn, and on `/clear`, including while warming is armed. A host directory move appears at the next refresh. A shell-only `cd` does not change the session project root.

Copies target the surface on which the button was pressed. A brief toast confirms a successful copy, distinguishes an unconfirmed result from failure, and reports when the clipboard is unavailable. Text included in a failure toast is for reference, not a guaranteed selectable clipboard fallback. No copy is reported successful without confirmation from the engine.

See [the native Desktop development preview](preview/README.md) for the pre-deployment approach. It loads a separately named, warming-disabled copy into the actual Desktop session without updating the installed plugin. Native button sizing, host routing, and OS clipboard delivery require observation in that app; a Browser reconstruction is not acceptance evidence.

### Context weather & waterline

The composer is where intent becomes a prompt. The band sits directly above it, transforming the hidden physics of the engine into quiet peripheral awareness — so you sense the weight of the conversation and the proximity of compaction before you press Return.

```text
<forecast>  <context> / <window> (<percent>%) · [<to go> (<to-go%>) to go]    [<n> calls / cache <tokens> / <hit>%] · [<speed> tok/s]  [Cache]
```

- **Context waterline (Desktop):** A muted `Follow forecast` background tint fills the outer card proportionally to `ctx / window` (`waterline-bleed` split by `usedW : 1000 - usedW` behind `band-content`), paired with a bottom `Svg` track (`height: 20` at `bottom: -1` so its top slice sits flush on the card border) showing the measured fill, a white compaction tick at `compactAt / window`, and an `Edge pulse + sweep` animation (feathered `<linearGradient>` clipped inside the fill) active only while the model is working (`isWorking`). On `terminal`, a plain `Box`/`Text` track renders instead.
- **Live mid-turn fill:** Main-loop `turn.step` updates live `ctx` and `percent` as each model call completes, while sparkline, trend, turn cache, speed, and session totals update on `turn.complete`.
- **Interactive panes:** Pressing `<to go>` toggles the read-only **Context and compaction** pane (never runs `/compact`); pressing `[ X/T | Y/T ]` toggles **Background tasks**; pressing `Cache` toggles **Cache** (clicking an already-shown pane closes it).

**Slots with no data are omitted, never left blank; `·` separates slots and `/` separates fields within one.** Token counts use `k` or `M`, to one decimal place, trailing `.0` dropped.

**The coloured slots lead.** The forecast, the fill, and the sparkline share the forecast's hue, anchoring the visual weight on the left; the dim operational metrics follow in quiet alignment.

| Slot | Forms | Shown when | What it means |
| --- | --- | --- | --- |
| **forecast** | `☀ Clear` · `☁ Cloudy` · `☂ Showers` · `☇ Storm` · `↯ Compact soon` | Always | The atmospheric barometer: yellow (<25%), cyan (25–50%), blue (50–75%), magenta (75–90%), and red (90%+). The forecast sets the dominant color for the entire leading group |
| **fill** | `<context> / <window> (<percent>%)` | Always | The engine's empirical ground truth — the actual prompt footprint ingested by the model (live per `turn.step` mid-turn, reconciled on `turn.complete`), measured against the window ceiling. Both the fill percentage and headroom `to go` share this exact denominator |
| **sparkline** | up to three bars from `▁▂▃▄▅▆▇█` | A completed reading exists, and 56+ columns | A three-bar seismic trajectory. Scaled against the window and painted in the forecast's hue, showing whether context is cresting or stabilizing across recent turns without demanding numeric reading |
| **trend** | `▲ +<tokens>` · `▼ <tokens>` · `steady` | Two or more readings, and 72+ columns | Directional velocity of context since the last turn. The glyph carries direction; color communicates consequence: green on reduction (`▼`), yellow on growth (`▲`), urgent red when growth enters `Compact soon`, and dim for quiet equilibrium (`steady`) |
| **to go** | `<tokens> (<to-go%>) to go` · `compact due` | A context exists, and the engine reports an autocompact threshold | Clickable headroom before `/autocompact` triggers and shears history (opens the read-only `Context and compaction` pane). Uses the active forecast's translucent tint at rest and deepens on hover on Desktop (underlined on terminal); turns red in exact synchrony with the forecast ramp at 90% |
| **turn cache** | `<n> calls / cache <tokens> / <hit>%` | A turn has completed | Right-aligned mechanical efficiency of the last completed turn: roundtrip model calls, prompt tokens served warm from cache, and cache hit percentage. Never silent: cold turns report `cache 0 / 0%` with honest precision |
| **speed** | `<speed> tok/s` | Generation timing is recorded | Model generation throughput averaged across all calls of the completed turn |

**Widest to narrowest:**

```text
↯  Compact soon  326.5k / 362k (90%)  ·  ▆▇█  ·  ▲ +12k  ·  compact due    42 calls / cache 13.7M / 99% · 68 tok/s
☇  Storm  299.9k / 362k (83%)  ·  ▄▅▆  ·  ▲ +12k  ·  20.1k (5.6%) to go    42 calls / cache 12.6M / 99% · 68 tok/s
☁  Cloudy  164.1k / 362k (46%)  ·  ▂▃▄  ·  ▲ +12k  ·  155.9k (43.1%) to go    1 call / cache 164.1k / 99%
☀  Clear  60.2k / 362k (17%)  ·  259.8k (71.8%) to go    1 call / cache 0 / 0%
☁  Cloudy  164.1k / 362k (46%)    1 call / cache 0 / 0%
```

- **Context fill and headroom percentages share the window as their single denominator**, preventing misleading mental conversions across varying bases, while turn cache hit `%` measures cache reads against that turn's prompt tokens.
- **Only the sparkline and trend drop under narrow viewports.** Concrete metrics remain anchored for as long as terminal width allows.
- **The turn cache slot unifies three interdependent facts** — model calls, cache volume, and hit rate. Dividing cache volume by calls reveals the effective context carried per step.
- **`cache` reports zero rather than fading into silence.** A cold turn explicitly prints `cache 0 / 0%`, confirming the cache served nothing rather than leaving the operator to wonder if telemetry dropped.
- **Cumulative session totals live in the status line**, keeping the AbovePrompt band dedicated to the current context and last completed turn.
- **The fill is the engine's reported input side, not a synthetic sum of category estimates.** It represents the exact input tokens the model processed (uncached, cache-read, and cache-written combined). `/tw-cache-tax` prints both `context` and `rows` side by side so discrepancies in local category estimates remain transparent, while the `Context and compaction` pane shows the compaction runway, per-cycle text additions, and cumulative session token breakdown.
- **Headroom is reported solely as `to go` to compaction.** Rather than confusing users with multiple conflicting free-space numbers, `to go` measures the true operational distance from current fill to the autocompact threshold.

## The status line

**The band is live atmospheric weather; the status line is grounded operational navigation.** It sits beside the model picker, providing a single consolidated status readout that prioritizes urgent events over ongoing background state.

| The line | Drawn when | Carries |
| --- | --- | --- |
| **a notice** | an event demands immediate attention | what happened, the cost impact, and what to do — an ephemeral high-priority alert that outranks all standard telemetry |
| **the desktop and terminal form** | no notice, and a connected surface draws the band | warming state (`unarmed` / `on` / `stopped`), clock-time pings, and cumulative session cache reads + hit rate (`session <tokens>, <hit>% hit`) |
| **the VS Code and mobile form** | no notice, and no connected surface draws the band | state, ping, bare context count, turn cache, speed, and cumulative session totals — self-contained fallback telemetry |

**Only one of the three can ever draw.** On the desktop and terminal surfaces you only ever see the desktop and terminal form; the other is for a session attached to VS Code or a phone. The app clips this row and reveals the rest on hover, so the plugin writes the whole string and a long line costs nothing. It is plain text — the price carries no colour, so its form is the whole of what it can say.

### When the line repaints

**The band is redrawn by the app whenever it redraws the composer, so it is always current. The status line is not** — it is a value the app holds until something sets it again.

| Repaints at | Why then |
| --- | --- |
| session start, and again 3 seconds later | the desktop surface attaches just after the session starts, so the first paint can be dropped |
| a resumed session | a cold-resume notice has to be shown before any turn runs |
| a prompt is sent | the surface is certainly live by then, and a guard notice belongs to the prompt it warns about |
| a turn finishes | the context, the cache figure and the price have all changed |
| `/tw-keepwarm` is run, and when a window arms or stops | the state it reports is the thing that just changed |

**So the row names moments, not waits.** A countdown written into a row that does not tick decays where it sits: `6h00m left`, read forty minutes later, overstates what is left by forty minutes, and nothing on the row corrects it. A clock time says the same thing at every reading, which is why the row writes `ends 7:00pm` and `ping at 1:50pm` and stays true until the next paint. **The `/tw-cache-tax` card keeps its durations** — it is a printout, read as it is written, and there the wait is the useful figure.

**Switching to another session shows that session's own row**, painted at its own last event. Because a notice is put on this row and taken off again at the end of its turn, it is a **thing to read now** rather than a durable state: visible for at least the turn it belongs to, and a cold-write notice for the turn after it as well.

### A notice

**One-off messages about an event, not the ongoing state; a newer one replaces the older.** Each has three parts — what happened, the figure, and what to do.

| Notice | Form | Raised when | Clears |
| --- | --- | --- | --- |
| **resume** | `cold resume · first message ≈<usd>` | a resumed or forked session's prompt cache is likely expired | at the end of the turn it belongs to |
| **guard** | `cold <age> · re-write ≈<usd> · sending` | a prompt is sent after the estimated cache lifetime has elapsed | at the end of the turn it belongs to |
| **cold write** | `cold write <tokens> · <usd> · unarmed` | a turn records a large fresh cache write | at the end of the turn *after* it, since it is raised at the end of its own |

```text
cold resume · first message ≈$4.01
cold 2h00m · re-write ≈$4.01 · sending
cold write 200.5k · $4.01 · unarmed
```

**A figure the plugin cannot price reads `n/a`**, and the resume form then falls back to `cold resume · the next message re-writes the context`. A guard never blocks or drops a prompt. The rates behind each figure are in `/tw-cache-tax`.

### The desktop and terminal form, while the band is drawing

```text
<state> · [ends <clock>] · [ping] · [session <tokens>, <hit>% hit] · [unarmed when stopped]
```

| # | Slot | Forms | Shown when | What it means |
| --- | --- | --- | --- | --- |
| 1 | **state** | `unarmed` · `on` · `stopped: <reason>` | Always | `stopped` names why a window gave up **early**, which is what tells a failure from a window that simply ran out its hours — that one reads `unarmed`, as an idle window does |
| 2 | **window** | `ends <clock>` | A warming window is armed | When the window `/tw-keepwarm` armed runs out — a budget this plugin chose, not a cache lifetime a provider promised |
| 3 | **ping** | `ping at <clock>` · `(held <gap>)` · `(went at <gap>)` · `ping after first turn` · `ping after next turn` | A warming window is armed | The gap is what the last ping proved about the provider's TTL, and it moved the interval the next ping uses. The two `ping after` forms stand in for the time while there is no warm reading to count from |
| 4 | **session** | `session <tokens>, <hit>% hit` | A context exists | **Cumulative session cache reads and hit rate** (`readSession / promptSession`) across all completed turns since `/clear`, independent of whether model rates are configured |

```text
unarmed · session 41.6M, 96% hit
on · ends 7:00pm · ping at 1:50pm · session 41.6M, 96% hit
on · ends 7:00pm · ping at 2:40pm (held 50m) · session 41.6M, 96% hit
on · ends 7:00pm · ping at 2:15pm (went at 50m) · session 41.6M, 96% hit
on · ends 7:00pm · ping after first turn
stopped: ping not sent (nothing-to-fork) · session 41.6M, 96% hit · unarmed
```

**The session slot pairs cumulative reads with cumulative hit rate.** Both figures accumulate across completed turns since `/clear` (`0, 0% hit` before the first cached turn) and work even when no model rates are configured. Rate discounts and dollar comparisons live in `/tw-cache-tax` and the `Cache` pane.

### The VS Code and mobile form, while no surface raises the band

**The same facts, compactly, with the context as a bare token count** — there is no room for the window beside it. It is the desktop and terminal form plus the window and turn telemetry.

```text
<state> · [ping] · <context> · [<n> calls / cache <tokens> / <hit>%] · [<speed> tok/s] · [session <tokens>, <hit>% hit]
```

| # | Slot | Forms | Shown when | What it means |
| --- | --- | --- | --- | --- |
| 1 | **state** | `unarmed` · `ends <clock>` · `stopped: <reason>` | Always | The same facts as the other form's state slot, with no `on`: an armed window is already saying when it ends |
| 2 | **ping** | As the desktop and terminal form's | A warming window is armed | |
| 3 | **context** | `ctx <tokens>` · `no context yet` | Always | A bare count, because this row has no width for the window beside it |
| 4 | **cache** | `<n> calls / cache <tokens> / <hit>%` | A turn has completed | The band's turn cache slot, in the same words, because this row is the only surface showing it |
| 5 | **speed** | `<speed> tok/s` | Generation timing is recorded | Model generation throughput |
| 6 | **session** | `session <tokens>, <hit>% hit` | A context exists | Cumulative session cache reads and hit rate since `/clear` |

```text
unarmed · ctx 199.1k · 1 call / cache 190.4k / 99% · session 41.6M, 96% hit
ends 7:00pm · ping at 1:50pm · ctx 199.1k · 1 call / cache 190.4k / 99% · session 41.6M, 96% hit
ends 7:00pm · ping after next turn · ctx 199.1k · 1 call / cache 0 / 0% · session 41.6M, 96% hit
unarmed · no context yet
```

**The forecast, fill, sparkline, trend, and to-go are all dropped here** — this row has no width for them, and no band above it carries them either, which is why the window slots are here and not there.

## Rates and price comparison

**Providers quote rates per million tokens, but a rate is not a bill.** `/tw-cache-tax` translates raw rates into concrete dollars for the exact context currently in memory, comparing three distinct scenarios against the uncached baseline:

```text
cost        for 66.7k tokens   no cache $0.03 = 100%
                               from cache $0.0020 = 7% of that
                               re-write $0.00 = 0% of that
```

- **`no cache`** is the baseline: the entire context billed as fresh, uncached input.
- **`from cache`** is the same context read from a warm prompt cache.
- **`re-write`** is the context written to cache anew after eviction.
- **The share beside each is relative to the baseline**, so efficiency is obvious without mental arithmetic. A real but rounding share prints `<1%` rather than `0%` to keep "nearly nothing" distinct from "nothing".

**The net financial effect is `from cache` minus `no cache`:**
- **A saving is parenthesised**, `($0.03)`: reading from cache costs less than the baseline. Parentheses are accounting's native mark for a credit, avoiding ambiguity with hyphens.
- **A surcharge carries a leading `+`**, `+$0.03`: reading from cache costs more than uncached input.
- **Zero is `+$0.00`**: input and cache-read costs are equal.
- **`n/a`**: no rates are configured for the active model.

### Rate configuration and discount math

**Prices are user-supplied USD per million tokens**, defined in `token-weather-windows/hooks/register.ts`:

```ts
export const RATES: Record<string, Rates> = {
  'claude-fable-5': { input: 0.43, cacheRead: 0.03, cacheWrite: 0, output: 0.87 },
  'claude-opus-5-5': { input: 0.0348, cacheRead: 0.005, cacheWrite: 0, output: 0.1392 },
}
```

- **Keys match the engine's exact model ID**, never the UI picker's display label. Unconfigured models display `n/a` in `/tw-cache-tax` and the `Cache` pane; rates are never borrowed across models.
- **The rate discount is invariant to context size.** In `/tw-cache-tax` and the `Cache` pane, the percentage is `(input - cacheRead) ÷ input` — because token count cancels out of the fraction, the discount percentage is constant across all context sizes, while the dollar value it represents grows with every turn. Meanwhile, the status line reports cumulative session cache reads and hit rate (`session <tokens>, <hit>% hit`) regardless of whether rates are configured.
- **The break-even reality.** When a provider prices `cacheWrite` at zero, a cold re-write incurs no dollar surcharge. At those rates, paid warming cannot pay for itself in monetary savings alone; its true return is eliminating the time-to-first-token latency penalty of re-ingesting massive context windows.

## Privacy and limits

- **Local token counts and the engine's context breakdown.** When the host omits `context.tokens` (for example on zero-input gateway responses), the band falls back to `breakdown: 'full'` on session start, turn completion, and compaction sync (never mid-turn on `turn.step` or ordinary prompts).
- **Diagnostics print no settings values.**
- **No automatic warming, and no provider probe.** An explicitly armed `/tw-keepwarm` window does send model requests.
- **Prompt-cache observations do not establish an OpenRouter response-cache hit.** This plugin neither controls nor reports that separate cache's TTL or HIT/MISS.

## Development

Use the **2.1.330 engine executable** for these development commands; an older
`claude` on PATH may not implement the same hooks. These commands run development
tooling, not an interactive CLI demonstration.

```powershell
claude plugin test ./token-weather-windows
```

```powershell
claude plugin validate ./token-weather-windows
```

**Tests mount the engine's Desktop element contract and inspect and press its
drawn tree.** They do not run the native Desktop painter or OS clipboard. The
engine generates API declarations under `.claude-plugin/types/` when it loads
the plugin; they are gitignored. For an unloaded worktree, type-check using the
matching plugin-authoring declarations and the compiler options in their header
from a temporary external config. Strict no-emit checking includes unused locals.
The directory submission profile's pre-existing missing-license and missing-icon
findings are separate from hook, manifest, and TypeScript validation.

## Relation to cache-tax

**This supersedes [`cache-tax`](https://www.npmjs.com/package/cache-tax) 2.1.3.** Starting with 0.7.0, type `/tw-` to find all three `token-weather` commands (`0.5.0`–`0.6.1` used `/ttw-` under `token-tax-weather`). The old unprefixed commands are not registered as aliases. Enable only one cache plugin to avoid duplicate telemetry.
