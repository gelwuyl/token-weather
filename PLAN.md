# Band layout redesign — token-weather-windows & token-weather-mac `0.7.10`

## Problem / Objective

Windows Desktop `19.28495.1` now shows native environment details below the
composer and composites the host card differently: the band's Row 1 duplicates
the native footer, and the separately clipped wash and waterline paint a
stepped, two-layer edge instead of one rounded silhouette. Redesign the band so
the environment details row is optional, the two layout settings are
independent, the action controls live permanently on Row 2, and the Windows
preset paints wash + waterline as one rounded surface reaching the card's
rounded border. The pinned macOS Desktop (`2.37337.1`, engine `2.1.295`) keeps
its exact current look.

The accepted design is the interactive preview (`preview/composer-design-study.html`
on this branch, commits `a81cd66`, `503f1b7`): **Band layout** = two settings —
"Row 1 · Environment details" (`Show` / `Hide`) and "Row 2 · Layout"
(`Windows` / `macOS` / `auto`).

## Approach & Implementation Decisions

- **Settings contract (both plugins):**
  - `row1Environment: 'show' | 'hide'`, default **`'hide'`**.
  - `row2Layout: 'windows' | 'macos' | 'auto'`, default **`'auto'`** — auto
    resolves to the host platform's own look. The two value vocabularies are
    deliberately **disjoint** (`show/hide` vs `windows/macos/auto`); the old
    `EnvPref` overload (`'show'` meaning *Windows layout*) is retired so the
    two settings can never be mis-mapped.
  - **Legacy migration:** `environmentRow` stays **declared in the manifest
    (deprecated) for at least one release** — undeclared keys are not passed to
    plugins, so dropping it would kill migration. Explicit `'show'` / `'hide'`
    is honored as `row1Environment`; `'auto'` or absent maps to `'hide'`. This
    changes today's Windows behavior (`auto` showed Row 1) and must ship as an
    explicit CHANGELOG "default changed" note.
- **Persistence precedence:** userConfig = durable defaults, read once at
  register; `$.store` = live **per-session override** that wins while the
  session lasts; the Cache pane's Band layout block shows and sets the
  override (there is no runtime userConfig write API — the pane cannot push
  defaults). The per-session store key moves to a **new versioned namespace**
  (new name and payload shape); the `0.7.9` layout-key bytes (`'show'` meaning
  *Windows layout*) are ignored/cleared on read so stale values can never be
  misread as Row 1 visibility.
- **Row 1** (when shown) renders folder + branch with their copy actions only.
  The tasks counter `[ X/T | Y/T ]` and `[Cache]` render **permanently at the
  end of Row 2** (weather-right action cluster), independent of Row 1 — in both
  presets and all four setting combinations (converging on the shape the Mac
  plugin already ships when Row 1 is absent).
- **Windows preset edge — goal committed, mechanism evidence-gated:** the wash
  and the track must meet the card's rounded border as one silhouette. Layout
  `Box` cannot round corners (engine declarations: `overflow` only; `radius`
  exists only on theme box rules). Candidate mechanisms, in test order:
  1. **Host masking first** — the preview's defect was the coloured band being
     *inset* inside the card padding, not an unclipped corner; test whether
     repositioning the bleed under the host card's own rounded border lets the
     host mask the edges with no plugin clip at all.
  2. **Rounded ends in the existing track SVG** (arc end caps at the card
     radius) plus corner treatment on the wash boxes.
  3. **Full-band wash `Svg` with a pixel-accurate rounded-rect clip** — last
     resort: the track SVG is `viewBox="0 0 1000 20" preserveAspectRatio="none"`
     (corners scale elliptically; the plugin knows `bodyColumns`, not pixels).
  Gate this ticket on one live Desktop `19.28495.1` capture of the current
  bleed against the host card edge. The macOS preset keeps today's wash/track
  treatment byte-identical.
- **Cache pane Band layout block** (both plugins): two controls —
  "Row 1 · Environment details" and "Row 2 · Layout" — wired to the store
  override + render-invalidate (existing live-switch pattern). On the Mac
  engine `Select` is optional: use the existing guarded
  `Select ? Select : Button-cycle` fallback (2-state Show↔Hide; 3-state
  auto→windows→macos).
- **Width budget:** Row 1's fit math drops its action-cluster term
  (left-room/pair-name truncation recomputed — a behavior change that needs
  pinning tests); Row 2's right-side estimate adds the action cluster
  permanently (previously only when Row 1 was absent) and the flow sizer's row
  accounting follows; the dead `!env` branches are removed in both plugins.
  Narrow width (~375px) is the live-check risk case.
- **Mac variant:** identical settings surface and Cache pane block. Manifests
  may carry `options` lists (the current Mac manifest already declares one);
  the real `2.1.295` constraint is the optional `Select`, covered above.
  Rendering changes only by Row 1 losing its old action slot.
- **Versions:** both plugins ship as **`0.7.10`** (aligned per user decision;
  Mac jumps `0.7.8` → `0.7.10`). Update both plugin manifests and the
  marketplace manifest together, and reword the Mac description ("Row 2 +
  Cache layout" no longer describes a release that ships a Windows preset).

## Testing Decisions

- Extend both plugin suites around the existing band/layout seams: defaults
  (`hide` / `auto`), legacy migration mapping (including `'auto' → 'hide'`),
  stale store-key bytes never misread as Row 1 visibility, independence of the
  two settings (all four combinations set in both orders), actions permanently
  on Row 2 in every combination, Cache-pane control ↔ override sync on both
  surfaces (Select and Mac Button-cycle), and width-budget pins (Row 1
  truncation recomputed; Row 2 fit with the permanent action cluster;
  band-sizer row accounting).
- **Rewrite, do not just extend,** the existing tests that pin the old coupled
  behavior (the userConfig Row 1 show/hide assertions in both suites, plus any
  band-sizer row-count and env-row child-order assertions — sweep for both).
- Engine gates per plugin: `plugin validate`, full `plugin test`, strict
  type-check against that engine's declaration set (`2.1.330+` Windows,
  `2.1.295` Mac).
- **Acceptance evidence is a live demonstration:** Windows Desktop `19.28495.1`
  screenshots of the default (`Hide` + native footer), the `Show` variant, and
  a rounded-edge close-up showing one silhouette; the Mac user confirms the
  pinned Desktop looks unchanged. The design-study harness remains the fast
  visual check for geometry tweaks.

## User Stories / Scope

- As the Windows user on Desktop 19: no duplicate environment row by default;
  switching Row 1 to `Show` restores folder + branch with copy actions; wash +
  waterline meet the card's rounded edge as one surface.
- As the Mac user on the pinned Desktop: everything looks exactly as today by
  default; the same two settings exist and can be changed.
- As either user: the Cache pane's Band layout block controls both settings
  live and always agrees with the plugin's rendered band.

## Out of Scope

- Desktop titlebar / origin-pill customization (host-owned).
- Any change to warming, cache-tax pricing, context trajectory, footer states,
  background-task cards, or the telemetry strings.
- Engine upgrades on macOS; diagnosing the exact native cause of Desktop 19's
  two-layer edge (the rounded geometry is a design match, not a diagnosis).
- Writing defaults back from the pane (no runtime userConfig write API exists;
  the pane sets the per-session override only).
- Marketplace or README rework beyond the settings documentation.
