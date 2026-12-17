import type {
  BoxProps,
  ButtonProps,
  CommandSpec,
  ElementConstructor,
  EngineInterface,
  Register,
  RenderElement,
  RenderSurface,
  SelectProps,
  SessionMessage,
  SettingsReadArgs,
  SettingsSource,
  SvgProps,
  TextProps,
  UiPressArgument,
} from 'claude-code'

// token-weather — supersedes the Original Mod (cache-tax 2.1.3).
//
// Ported from the Original Mod with six deliberate changes:
//   1. the hard-coded first-party PRICES table is replaced by user-supplied rates
//   2. uncached input is its own rate, not half the cache-write rate
//   3. the guard warns only; no prompt is ever dropped
//   4. warming is never armed automatically, only by an explicit command
//   5. the status line is repainted as state changes — session start, every
//      turn, every command — instead of being written once and left to go stale
//   6. output never repeats the plugin name the host already prints

const TTL_MS = 60 * 60 * 1000
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const BIG_TOKENS = 50000
const PING_PROMPT = 'Reply with the single word: warm'
/**
 * The safety margin subtracted from a gap a ping survived, and the width at
 * which the search stops looking. One figure does both jobs because a bracket
 * narrower than the margin cannot say anything the margin does not already
 * cover: below it, the conservative answer and the precise one are the same
 * interval.
 */
const TUNE_MARGIN_MS = 2 * 60 * 1000

// Namespaced so the Custom Mod never inherits the Original Mod's window, ping
// period, or `always` flag — inheriting `always` would arm paid warming on its
// own at session start.
const KEY_DEADLINE = 'token-weather:deadline'
const KEY_EVERY = 'token-weather:every'
// The Cache pane's per-session band override lives in its own versioned
// namespace, the payload carrying `v` plus the {row1, row2} pair. The 0.7.8
// layout bytes under KEY_LEGACY_LAYOUT ('show' meant *Windows layout*, a meaning
// the split settings retire) are never read again: the key is cleared on read so
// stale values cannot be misread as Row 1 visibility.
const KEY_BAND = 'token-weather:band'
const KEY_LEGACY_LAYOUT = 'token-weather:layout'
const BAND_STORE_VERSION = 1
const KEY_GUARD = 'token-weather:guard'

const rateKeys = ['input', 'cacheRead', 'cacheWrite', 'output'] as const
type Rates = { input: number; cacheRead: number; cacheWrite: number; output: number }

// USER-SUPPLIED rates in USD per million tokens, keyed by the exact model ID the
// engine reports. Desktop does not hand its managed four rates to a plugin, so
// every cost below is only as right as this table, and is always labeled
// user-supplied. Zero is a valid rate — cacheWrite is zero here, which means a
// cold re-write is billed at nothing and break-even reports not-applicable. A
// model with no row shows an explicit unknown cost rather than borrowing
// another model's rates.
//
// These are the operator's own figures, moved between models on request. On
// 2026-10-10 the Fable row took over the numbers first given for Opus, and Opus
// took the second set. Both are stated per million tokens; if an operator quotes
// a provider's per-1K numbers instead, the whole table is 1000x out.
//
// Note on the Opus row: its cacheRead (0.005) is now below its input (0.0348),
// so reading the prompt cache costs less than sending the same context uncached.
// The cacheWrite is zero, so a cold re-write is billed at nothing and warming
// still cannot pay for itself at these rates. The card reports what the
// arithmetic says; it does not pretend the figures are typical.
//
// Add rows in this shape, then update the plugin:
//
//   'claude-opus-5-5': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
//
export const RATES: Record<string, Rates> = {
  'claude-fable-5': { input: 0.43, cacheRead: 0.03, cacheWrite: 0, output: 0.87 },
  'claude-opus-5-5': { input: 0.0348, cacheRead: 0.005, cacheWrite: 0, output: 0.1392 },
}

const RATE_SOURCE = 'user-supplied rates'

type PingRecord = { at: number; idle: number; read: number; write: number; usd: number | null; warm: boolean }
type Miss = { at: number; tokens: number; usd: number | null }
type GuardMode = 'warn'
/**
 * The two band settings, with deliberately disjoint value vocabularies: Row 1's
 * visibility is `show`/`hide` (`row1Environment`), Row 2's rendering preset is
 * `windows`/`macos`/`auto` (`row2Layout`). The old single `environmentRow` key
 * overloaded `'show'` to mean *Windows layout*; that overload is retired so a
 * value of one setting can never be mis-mapped onto the other.
 */
type Row1Pref = 'show' | 'hide'
type Row2Pref = 'windows' | 'macos' | 'auto'
/** The Cache pane's per-session override the band reads ahead of userConfig. */
type BandOverride = { row1: Row1Pref | null; row2: Row2Pref }
type AgentSnapshot = { id: string; type: string; description: string; status: string; label?: string; startTime?: number; model?: string }
type BgTask = { id: string; kind: 'Bash' | 'Monitor'; label: string; detail?: string; startedAt: number }
type InFlightTask = { id: string; kind: 'Agent' | 'Bash' | 'Monitor'; label: string; detail?: string; startedAt: number }
type WarmConfirmToken = { id: number; windowMs: number; clearGen: number }
type CycleDriver = { name: string; tokens: number }
type RecentTurnRecord = { label: string; deltaCtx: number; hitPct: string; topDriver: string; isCompaction?: boolean }
type FinishedTask = {
  id: string
  kind: 'Agent' | 'Bash' | 'Monitor'
  label: string
  detail?: string
  status: 'completed' | 'failed' | 'killed' | 'stopped'
  durationMs?: number
  /** Subagent type (`judge`, `Explore`, …) carried only by `kind: 'Agent'` rows, for the grey subtitle. */
  agentType?: string
  /** Raw model ID carried only by `kind: 'Agent'` rows, formatted by `agentSubtitle`. */
  model?: string
}

export type State = {
  sid: string
  deadline: number
  every: number
  /**
   * The two bounds the pings have put on the provider's cache TTL, which nothing
   * in the engine reports: `warmAt` is the longest idle gap a ping survived, a
   * proven floor, and `coldAt` the shortest one that failed, a proven ceiling.
   * Together they close on the TTL from both sides — walking down from a failure
   * alone would settle for the first gap that happened to work, so a 45m TTL
   * reached through a cold 50m would leave the window pinging at 25m forever.
   * Zero and null before any ping has answered.
   */
  warmAt: number
  coldAt: number | null
  lastRequestAt: number
  lastModel: string | null
  ctx: number
  /** Last positive `context.tokens` observed from `$.session.usage()`, used to detect mid-turn engine updates in `turn.step`. */
  lastLiveTokens: number
  /** Source of the current `ctx` reading and throttle state for `breakdown: 'full'` fallback when `context.tokens` is absent. */
  ctxSource: 'none' | 'live' | 'full' | 'summary'
  lastFullAt: number
  lastSummaryTokens: number
  lastFullSummaryTokens: number
  /** Context size at the end of the last completed main turn, preserved across mid-turn `turn.step` updates for compaction detection. */
  lastCompletedCtx: number
  /** True when `/compact` ran since the last completed main turn so its post-compaction rewrite is not flagged as a cold miss. */
  compactedPending: boolean
  /**
   * What the breakdown's own rows add up to, free space, compaction buffer and
   * deferred schemas aside. Kept only to be shown beside `ctx` on the card: the
   * rows are the engine's estimates of what fills the window, and this band draws
   * the engine's `context.tokens` instead, so the two disagreeing is the fact that
   * explains a band that looks wrong next to the context popover.
   */
  rowsTokens: number
  guard: GuardMode
  coldWritePending: boolean
  misses: Miss[]
  pending: { cancel: () => void } | null
  last: PingRecord | null
  stopped: string | null
  /** Cache-read tokens of the last completed main turn: what the cache actually served. */
  lastRead: number
  /**
   * The last completed main turn's whole prompt, summed over its calls: the three
   * input fields, which are disjoint slices of one prompt. `lastRead` against this
   * is the turn's hit rate — how much of what was sent the cache carried — and it
   * is a measurement, where the read rate against the input rate is only a price.
   */
  lastPrompt: number
  /**
   * Cache-read tokens summed over every main turn since the last /clear: the
   * running total, where `lastRead` is only the turn just gone. A compaction does
   * not start a new conversation, so it survives one the same way the
   * cold-write tally below does; only /clear resets it.
   */
  readSession: number
  /** Whole prompt tokens summed over every main turn since the last /clear: the denominator for cumulative session hit rate. */
  promptSession: number
  /** Uncached input, generated output, and cache-write tokens summed over observed main turns since /clear. */
  inputSession: number
  outputSession: number
  writeSession: number
  /** Completed main turns since the last /clear: what `readSession` was summed over. */
  turns: number
  /** Pre-compaction cycle tracking (resets on compaction and /clear). */
  cycleNumber: number
  cycleStartCtx: number
  cycleTurns: number
  cycleCompactionKind: 'none' | 'manual' | 'inferred'
  cycleSavedTokens: number
  cycleStartMsgCount: number
  cycleBoundaryWindow: string[]
  cycleBoundaryUnknown: boolean
  cycleDriversPartial: boolean
  lastMsgCount: number
  cycleDrivers: CycleDriver[]
  recentTurns: RecentTurnRecord[]
  paneCtxShowTurns: boolean
  paneCtxVisited: boolean
  compactCommandActive: boolean
  seenCompactOutputs: string[]
  wasWorking: boolean
  turnCompleteSeq: number
  workingStartTurnSeq: number
  /**
   * Model calls the last completed main turn made, from the engine's own step
   * index. A turn makes one model call per step, and the engine numbers a turn's
   * steps from 0, so the highest index seen is one less than the count.
   *
   * This is the fact that makes `lastRead` legible: a turn's usage is its calls
   * summed, so a long agentic turn reads the context once per call and the total
   * runs to many times the context. `150.9k cache turn` beside a 157.9k context
   * reads as a miscount until the call count that produced it is on the row too.
   */
  calls: number
  /** Steps seen in the turn now running; moved into `calls` when that turn completes. */
  steps: number
  /** Output tokens generated across all steps of the last completed main turn. */
  turnOut: number
  /** Generation duration in milliseconds summed across the model calls of the last turn. */
  turnDurationMs: number
  /** Generation speed in tokens per second for the last completed turn, or null. */
  speedToksPerSec: number | null
  /** Live accumulator of step output tokens for the turn in flight. */
  accumStepsOut: number
  /** Live accumulator of step duration in milliseconds for the turn in flight. */
  accumStepsDurationMs: number
  /** True once this mod's command names are the session's, so the footer slot is ours to write. */
  owns: boolean
  /** The window the fill is measured against: the compaction window /autocompact sets, else the model's. */
  window: number
  /** The fill as a whole percentage of `window`. */
  percent: number
  /** Where that window came from (the engine's `ContextWindowSource`), or null when only the model's is known. */
  windowSource: string | null
  /**
   * Tokens the window has left, from the breakdown's `free` row. The band does not
   * draw it — it measures nearly the same thing as `compactAt` and so read as a
   * near-duplicate — but `/tw-cache-tax` reports it, because the card is where the
   * complete set of figures belongs. Zero when the host reports no breakdown.
   */
  free: number
  /**
   * The token count auto-compaction fires at, as the engine reports it, or null
   * when it is off or unreported. Kept so `/tw-cache-tax` can show the engine's own
   * threshold rather than a guess derived from the window.
   */
  compactAt: number | null
  /** Recent readings of the context size, oldest first: the sparkline and the per-turn trend. */
  history: number[]
  /**
   * The clock as of the last event that could change what the band says. A
   * `ui.render` hook draws synchronously and `$.clock.now()` only answers a
   * promise, so the countdown reads this rather than asking again; every event
   * that repaints stamps it first.
   */
  now: number
  /** The surface this session runs on: the band is raised on `desktop` and `terminal` only. */
  surface: string
  /**
   * The project root, absolute, and its last path segment: the environment row's
   * folder, which a press copies whole. Empty where the host reports no root.
   */
  rootPath: string
  folder: string
  /**
   * The branch checked out in the session's repository, or empty outside one (or
   * when no reading succeeds). A detached Git HEAD reads `@<7-character revision>`.
   * Re-read at session start, on each completed main turn and on clear.
   */
  branch: string
  /** What a branch press copies: the branch itself, or the bare short revision when detached. */
  branchCopy: string
  /** Host OS platform from `$.session.info()`, used to hide Row 1 on macOS by default. */
  platform: string
  /** Active subagents/teammates from `$.agent.list()`. */
  agentsRunning: number
  agentsList: AgentSnapshot[]
  /** Unique subagent IDs spawned/active in the current turn (reset on next user prompt). */
  turnAgentIds: string[]
  /** Running background shells/monitors tracked best-effort since load via `tool.call` + `task-notification`. */
  bgTasks: BgTask[]
  /** Unique main-loop Bash/Monitor tool_use_ids run in the current turn (reset on next user prompt). */
  turnShellIds: string[]
  /** Unique preview server IDs started via preview_start in the current turn (decremented on same-turn preview_stop, reset on next user prompt). */
  turnPreviewIds: string[]
  /** Foreground/in-flight Agent, Bash, and Monitor calls currently executing while loaded. */
  inFlightTasks: InFlightTask[]
  /** Completed/stopped tasks observed live while loaded (preserves exact durations for Bash/Monitor). */
  liveFinishedTasks: FinishedTask[]
  /** Completed tasks reconstructed from `$.session.messages()` so Background pane survives reloads. */
  transcriptTasks: FinishedTask[]
  /** Subagent model IDs, start times, and child tool calls keyed by agentId so subagent work nests cleanly. */
  agentModels: Record<string, string>
  agentStartTimes: Record<string, number>
  agentChildTasks: Record<string, FinishedTask[]>
  /**
   * Background subagent launches awaiting their terminal task-notification, keyed
   * by agentId. Carries the card metadata (label, type, model, startedAt) captured
   * at the launch so the completion record is exact even if the roster has moved
   * on; consumed and deleted when the notification arrives.
   */
  agentLaunches: Record<string, { label: string; agentType?: string; model?: string; startedAt: number }>
  /** Interactive Background pane UI state. */
  paneBgShowFinished: boolean
  paneBgExpandedId: string | null
  paneBgVisited: boolean
  paneBgOpen: boolean
  bgTicker: { cancel: () => void } | null
  bgTickerGen: number
  bgTickCount: number
  /** Monotonic conversation generation incremented on /clear to isolate async hooks and confirmations. */
  clearGen: number
  /**
   * Monotonic warming-operation generation. Every arm takes a new one at entry, and an
   * off, a stop, a session end and a /clear each take one too, so an arm, a ping or a
   * timer that was awaiting something when that happened sees it moved and gives up
   * instead of landing a deadline, a timer or a model call after the off.
   */
  warmGen: number
  /** Interactive Cache pane state: selected warming window, reviewed token awaiting confirmation, and last output. */
  paneWarmWindowMs: number
  paneWarmReviewSeq: number
  paneWarmConfirm: WarmConfirmToken | null
  paneCacheOutput: string | null
  /**
   * The Cache pane's per-session band override: Row 1 visibility when non-null,
   * plus Row 2's preset. userConfig holds the durable choices; this wins only
   * while the session lasts, and there is no runtime write-back to userConfig.
   * Null when nothing is overridden.
   */
  bandOverride: BandOverride | null
  layoutSeq: number
  envSeq: number
  agentSeq: number
  sessionGen: number
  envLoaded: boolean
  /**
   * The one-off line pinned on the status line ahead of the readout, or null for
   * none. It carries a cache-state notice — a cold resume, a cold send, a recorded
   * cold write — rather than the continuously-updating facts, so it is read once
   * and not scrolled back to. A second notice simply replaces the first: last
   * writer wins, which is what the status line itself does.
   */
  notice: string | null
}

/** The configured rates for a model, or null when none are configured. Exact ID only. */
export function ratesFor(model: string | null): Rates | null {
  if (!model) return null
  const row = RATES[model] ?? RATES[model.toLowerCase()]
  if (!row) return null
  const ok = rateKeys.every(k => typeof row[k] === 'number' && Number.isFinite(row[k]) && row[k] >= 0)
  return ok ? row : null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

/**
 * Maps the declared settings onto the Row 1 preference. `row1Environment` is the
 * new key; the retired `environmentRow` is read only while `row1Environment` is
 * absent or sitting at its default, because the manifest must keep declaring the
 * legacy key for one release — an undeclared key is never passed to the plugin at
 * all, and an install that configured the old key has to keep its explicit Row 1
 * choice through the upgrade. The two `'hide'`s are indistinguishable at this
 * boundary, so a legacy `'show'` migrates even beside an explicit new-key
 * `'hide'`; `'auto'` — which used to hide Row 1 on macOS — resolves to the new
 * default, hidden, the one approved behavior change in this release.
 */
export function migrateRow1(row1Environment: unknown, legacyEnvironmentRow: unknown): Row1Pref {
  if (row1Environment === 'show') return 'show'
  // The legacy vocabulary was 'auto' | 'show' | 'hide'; explicit show/hide migrate.
  if (legacyEnvironmentRow === 'show' || legacyEnvironmentRow === 'hide') return legacyEnvironmentRow
  return 'hide'
}

/** A `row2Layout` value from settings, narrowed to the vocabulary; anything else is auto. */
export function parseRow2Pref(value: unknown): Row2Pref {
  return value === 'windows' || value === 'macos' ? value : 'auto'
}

/**
 * Reads a stored band override. Only a version-1 payload object is accepted;
 * anything else — a bare legacy `'show'`/`'hide'` string, a future version, a
 * mangled write — is no override at all, never a Row 1 choice.
 */
export function parseBandOverride(raw: unknown): BandOverride | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.v !== BAND_STORE_VERSION) return null
  return {
    row1: rec.row1 === 'show' || rec.row1 === 'hide' ? rec.row1 : null,
    row2: rec.row2 === 'windows' || rec.row2 === 'macos' || rec.row2 === 'auto' ? rec.row2 : 'auto',
  }
}

/** Row 1 visibility: the override wins, else the (migrated) setting. No platform term — `auto` is not in this vocabulary. */
export function effectiveRow1(s: State, configured: Row1Pref): Row1Pref {
  return s.bandOverride?.row1 ?? configured
}
export function row1Visible(pref: Row1Pref): boolean {
  return pref === 'show'
}
/** Row 2's preset: the override wins, else the setting; `auto` resolves to the host platform's own look. */
export function effectiveRow2(s: State, configured: Row2Pref): Row2Pref {
  return s.bandOverride?.row2 ?? configured
}
export function resolveRow2(pref: Row2Pref, platform: string): 'windows' | 'macos' {
  if (pref === 'windows' || pref === 'macos') return pref
  return platform === 'macos' ? 'macos' : 'windows'
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * A clock time in the host's own zone — `7:00pm`, or `Tue 7:00pm` when the moment
 * falls on a different day than `now` does.
 *
 * The status line is a value the app holds between paints, so anything in it that
 * measures forward decays the moment it is set: `6h00m left`, read forty minutes
 * later, is forty minutes wrong, and wrong in the direction that overstates what
 * is left. An absolute time says the same thing at every reading. It is the one
 * form that survives being held, which is why the row uses it and the `/tw-cache-tax`
 * card — a printout read as it is written — keeps its durations.
 *
 * Null when the host cannot format a clock, which leaves the caller its duration.
 */
export function fmtClock(ms: number, now: number): string | null {
  try {
    const at = new Date(ms)
    const h = at.getHours()
    const m = at.getMinutes()
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null
    const clock = `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`
    const from = new Date(now)
    const sameDay = at.getFullYear() === from.getFullYear()
      && at.getMonth() === from.getMonth()
      && at.getDate() === from.getDate()
    return sameDay ? clock : `${DAYS[at.getDay()]} ${clock}`
  } catch {
    return null
  }
}

function fmtUsd(usd: number | null): string {
  if (usd == null) return 'n/a'
  // Sub-cent figures are normal at these rates; two decimals would read as $0.00.
  if (usd > 0 && usd < 0.01) return '$' + usd.toFixed(4)
  return '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

/**
 * A signed difference. A surcharge carries a leading `+`; a saving is wrapped in
 * parentheses — accounting's own mark for a credit, which reads as a saving
 * without a minus sign that could be mistaken for a hyphen mid-line. Zero is
 * `+$0.00`, a real answer rather than an unknown. `n/a` is the unknown: this mod
 * has no rates for the model, so it computes no figure at all.
 */
export function fmtSignedUsd(usd: number | null): string {
  if (usd == null) return 'n/a'
  return usd < 0 ? `(${fmtUsd(-usd)})` : `+${fmtUsd(usd)}`
}

/**
 * Rounding to whole thousands hid the difference the line exists to show: a 300k
 * context served from a 299k cache and a 300k one served from 141k read the same.
 * One decimal for the thousands and millions keeps the two figures apart, and the
 * trailing `.0` is dropped so an exact thousand still reads as a round number.
 */
function fmtTok(n: number): string {
  if (n >= 1e6) return trimZero((n / 1e6).toFixed(1)) + 'M'
  if (n >= 1000) return trimZero((n / 1000).toFixed(1)) + 'k'
  return String(n)
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s
}

/** ctx × the cache-write rate: what re-writing the context after expiry is billed. */
function coldUsd(s: State): number | null {
  const r = ratesFor(s.lastModel)
  return r ? s.ctx * r.cacheWrite / 1e6 : null
}

/** ctx × the cache-read rate: what a turn whose context is served from cache costs. */
function warmUsd(s: State): number | null {
  const r = ratesFor(s.lastModel)
  return r ? s.ctx * r.cacheRead / 1e6 : null
}

/** ctx × the uncached input rate: what the same context costs with no cache reuse at all. */
function uncachedUsd(s: State): number | null {
  const r = ratesFor(s.lastModel)
  return r ? s.ctx * r.input / 1e6 : null
}

/** One hypothetical context read, not the turn's summed bill or the cache's current warmth. */
function cacheEffectUsd(s: State): number | null {
  const uncached = uncachedUsd(s)
  const warm = warmUsd(s)
  return uncached == null || warm == null ? null : warm - uncached
}

/**
 * The share of the last turn's prompt tokens the cache served — a measurement of
 * what happened, where the read rate against the input rate is only a price.
 *
 * A share that is real but not quite whole reads `99%` rather than `100%`, because
 * rounding a hit rate up to whole would claim the cache carried a prompt it did
 * not. It is the mirror of the `<1%` the cost share already uses, and it is why
 * the ceiling here is 99 and not the nearest integer.
 */
export function hitPct(read: number, prompt: number): string {
  if (prompt <= 0) return ''
  const pct = (read / prompt) * 100
  return `${pct >= 100 ? 100 : Math.min(99, Math.round(pct))}%`
}

/**
 * The share a cached read saves against the same context sent uncached.
 *
 * Unlike the hit rate this is a *rate*, not a measurement, and it is worth being
 * plain about why: both prices are `context × rate / 1e6`, so the context appears
 * on both sides of the division and cancels. What is left is the two rates, the
 * same figure for every context size and every turn with a given model — only the
 * money it is worth moves with the context. Null where no rates are configured,
 * and zero or less when a read costs as much as uncached input or more.
 */
export function savedPct(warm: number | null, uncached: number | null): number | null {
  if (warm == null || uncached == null || uncached <= 0) return null
  return Math.round((1 - warm / uncached) * 100)
}

/**
 * A cost as a share of the uncached price, bare — the form the status line has
 * room for. A non-zero share that rounds away is `<1%` rather than `0%`, which
 * is the difference between a figure that is nothing and one that is merely
 * small. Empty when either end is unknown, or when the baseline is zero and a
 * share would be a division by it.
 */
export function fmtSharePct(usd: number | null, base: number | null): string {
  if (usd == null || base == null || base <= 0) return ''
  const pct = (usd / base) * 100
  return pct <= 0 ? '0%' : pct < 1 ? '<1%' : `${Math.round(pct)}%`
}

/** The same share as a clause, for the card, which has room to say what of. */
export function fmtShare(usd: number | null, base: number | null): string {
  const pct = fmtSharePct(usd, base)
  return pct ? ` = ${pct} of that` : ''
}

/**
 * The status line's cost slot, in the two shares that read fastest: how much of
 * the last turn's prompt the cache carried, and how much a carried token saves.
 *
 * It used to name the two prices, `$0.0047 of $0.07`, with the first as a share of
 * the second. That share was the *cost* ratio, and it was the wrong figure to sit
 * in a live row: both prices are `context × rate`, so the context cancels out of
 * their ratio, and what remained was the model's two rates — always 7% for one
 * model, always 14% for another, whatever the session was doing. A reading that
 * cannot move is not a reading. Both replacements do move, and both read higher
 * as cheaper, which the cost ratio did not.
 *
 * The prices themselves are not lost: `/tw-cache-tax` prints all three, each against
 * the uncached baseline, where there is room to say what a sign means.
 */
/** Formats generation speed in tokens per second, or empty string if not measured. */
export function fmtSpeed(speed: number | null): string {
  if (speed == null || speed <= 0 || !Number.isFinite(speed)) return ''
  return `${speed >= 10 ? Math.round(speed) : speed.toFixed(1)} tok/s`
}

/** Formats the turn's cache telemetry: calls / cache tokens / hit%. */
function turnCacheText(s: State): string {
  const hit = hitPct(s.lastRead, s.lastPrompt)
  return `${callCountText(s)} / cache ${fmtTok(s.lastRead)} / ${hit || '0%'}`
}

/**
 * Cumulative session cache summary for the footer: total tokens served from
 * cache since /clear paired with the cumulative session hit rate (`readSession / promptSession`).
 * Works even when no pricing rates are configured for the active model.
 */
export function sessionSlotText(readSession: number, promptSession: number, ctx: number): string | null {
  if (promptSession > 0) {
    const hit = hitPct(readSession, promptSession) || '0%'
    return `session ${fmtTok(readSession)}, ${hit} hit`
  }
  if (ctx > 0) return `session ${fmtTok(readSession)}, 0% hit`
  return null
}

/**
 * Legacy rate-discount formatter retained for unit coverage and card comparisons.
 */
export function costSlotText(sessionTokens: number, saved: number | null, effect: number | null): string {
  // No rates for the model: nothing computable, so the unknown keeps its own form.
  if (saved == null) return fmtSignedUsd(effect)
  // A read that costs as much as uncached input, or more, is not a saving, and
  // `0% saved` would have to mean both "no discount" and "a surcharge". The signed
  // money carries that distinction instead, as it always has.
  if (saved <= 0) return fmtSignedUsd(effect)
  return `${fmtTok(sessionTokens)} session, ${saved}% saved`
}

/** Everything a fork bills: the cache read, any cache write, uncached input at its own rate, and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, r: Rates): number {
  return (u.cache_read_input_tokens * r.cacheRead + u.cache_creation_input_tokens * r.cacheWrite + u.input_tokens * r.input + u.output_tokens * r.output) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const r = ratesFor(s.lastModel)
  if (!r || s.ctx <= 0 || r.cacheRead <= 0) return null
  return Math.floor(r.cacheWrite / r.cacheRead)
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && now - s.lastRequestAt >= TTL_MS
}

// One line, because the status line is one line in a slot the app fixes the
// width of. What fits is how long the cache has been gone and what sending
// anyway costs; the rates behind that figure, and what a warm turn would have
// cost instead, are in /tw-cache-tax, which has room for them.
function guardText(s: State, now: number): string {
  return `cold ${fmtDuration(now - s.lastRequestAt - TTL_MS)} · re-write ≈${fmtUsd(coldUsd(s))}`
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.sid = ''
  s.clearGen += 1
  s.warmGen += 1
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.warmAt = 0
  s.coldAt = null
  s.last = null
  s.stopped = null
  s.ctx = 0
  s.lastLiveTokens = 0
  s.ctxSource = 'none'
  s.lastFullAt = 0
  s.lastSummaryTokens = 0
  s.lastFullSummaryTokens = 0
  s.lastCompletedCtx = 0
  s.compactedPending = false
  s.rowsTokens = 0
  s.lastRequestAt = 0
  s.coldWritePending = false
  s.misses = []
  s.lastRead = 0
  s.lastPrompt = 0
  s.readSession = 0
  s.promptSession = 0
  s.inputSession = 0
  s.outputSession = 0
  s.writeSession = 0
  s.turns = 0
  s.cycleNumber = 1
  s.cycleStartCtx = 0
  s.cycleTurns = 0
  s.cycleCompactionKind = 'none'
  s.cycleSavedTokens = 0
  s.cycleStartMsgCount = 0
  s.cycleBoundaryWindow = []
  s.cycleBoundaryUnknown = false
  s.cycleDriversPartial = false
  s.lastMsgCount = 0
  s.cycleDrivers = []
  s.recentTurns = []
  s.paneCtxShowTurns = false
  s.paneCtxVisited = false
  s.compactCommandActive = false
  s.seenCompactOutputs = []
  s.wasWorking = false
  s.turnCompleteSeq = 0
  s.workingStartTurnSeq = 0
  s.calls = 0
  s.steps = 0
  s.turnOut = 0
  s.turnDurationMs = 0
  s.speedToksPerSec = null
  s.accumStepsOut = 0
  s.accumStepsDurationMs = 0
  s.percent = 0
  s.windowSource = null
  s.free = 0
  s.compactAt = null
  s.history = []
  s.notice = null
  s.agentsRunning = 0
  s.agentsList = []
  s.turnAgentIds = []
  s.bgTasks = []
  s.turnShellIds = []
  s.turnPreviewIds = []
  s.inFlightTasks = []
  s.liveFinishedTasks = []
  s.transcriptTasks = []
  s.agentModels = {}
  s.agentStartTimes = {}
  s.agentChildTasks = {}
  s.agentLaunches = {}
  s.paneBgShowFinished = true
  s.paneBgExpandedId = null
  s.paneBgVisited = false
  s.paneBgOpen = false
  s.bgTickCount = 0
  stopBgTicker(s)
  s.paneWarmReviewSeq += 1
  s.paneWarmConfirm = null
  s.paneCacheOutput = null
  s.bandOverride = null
  s.layoutSeq += 1
  s.envSeq += 1
  s.agentSeq += 1
  s.envLoaded = false
  disarm(s)
}

/** Applies a resumed session's fields to the state; returns the line to log, if any. */
export function seedFromResume(s: State, e: ResumeFields, now: number): string | null {
  if (e.source !== 'resume' && e.source !== 'fork') return null
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) {
    s.ctx = e.context_tokens
    s.lastCompletedCtx = e.context_tokens
  }
  if (typeof e.seconds_since_last_response === 'number') s.lastRequestAt = now - e.seconds_since_last_response * 1000
  if (typeof e.model === 'string') s.lastModel = e.model
  if (e.prompt_cache_likely_expired !== true || s.ctx < BIG_TOKENS) return null
  const usd = typeof e.estimated_cache_write_usd === 'number' ? fmtUsd(e.estimated_cache_write_usd) : fmtUsd(coldUsd(s))
  // Same one-line budget as the guard. The advice that used to ride along here
  // -- /clear and paste a summary if you only need the conclusions -- is in the
  // /tw-cache-tax card, which is where there is room to read it.
  return usd === 'n/a'
    ? 'cold resume · the next message re-writes the context'
    : `cold resume · first message ≈${usd}`
}

/** The card's warming slot: off, a countdown, or why it stopped. */
function warmingText(s: State, now: number): string {
  if (s.stopped) return `stopped: ${s.stopped}`
  if (!s.deadline) return 'off'
  return `${fmtDuration(s.deadline - now)} left`
}

/**
 * The same slot as the row writes it: when the armed window ends, as a clock
 * time. Falls back to the countdown where the host cannot format one, and to
 * nothing at all while no window is armed.
 */
function endsText(s: State, now: number): string | null {
  if (!s.deadline) return null
  const clock = fmtClock(s.deadline, now)
  return clock ? `ends ${clock}` : `${fmtDuration(s.deadline - now)} left`
}

/**
 * What the last ping proved about the provider's expiry clock, in the ping slot
 * it came from: a warm ping after a gap means the clock outlasts that gap, a
 * cold one means it does not. Either is worth saying, because either moved the
 * interval the window will use next.
 */
function heldText(s: State): string {
  if (!s.last) return ''
  return s.last.warm ? ` (held ${fmtDuration(s.last.idle)})` : ` (went at ${fmtDuration(s.last.idle)})`
}

/**
 * The interval to ping at next, from the bounds the pings have bracketed. The
 * midpoint of a bracket is the fastest way to close it, and a bracket already
 * down to the margin settles at the largest gap proven to work, less the margin.
 *
 * With no ceiling yet — the first ping came back warm — there is nothing to
 * search between, so the configured interval stands: it is proven, and the user
 * picked it as the long end.
 */
function retune(s: State): number {
  const lo = s.warmAt
  const hi = s.coldAt
  if (hi == null) return Math.max(MIN_PING_MS, lo || s.every)
  if (hi - lo <= TUNE_MARGIN_MS) return Math.max(MIN_PING_MS, lo - TUNE_MARGIN_MS)
  return Math.max(MIN_PING_MS, Math.floor((lo + hi) / 2))
}

/** When the next ping can come, or null while nothing is armed. */
function nextPingText(s: State, now: number): string | null {
  if (!s.deadline) return null
  if (!s.lastRequestAt) return 'ping after first turn'
  if (isCold(s, now)) return 'ping after next turn'
  const at = s.lastRequestAt + s.every
  const clock = fmtClock(at, now)
  return `${clock ? `ping at ${clock}` : `ping in ${fmtDuration(at - now)}`}${heldText(s)}`
}

// The under-composer line, in one fixed field order so the same fact always
// appears in the same place — times first, then token counts, then money:
//
//   <warming> · [ping] · <context> · [cache] · [±]
//
// warming  off | ends <clock> | stopped: <why>
// ping     present only while a window is armed
// context  no context yet | ctx <tokens> — what the cache could be holding
// cache    absent until a turn reports a cache read: how much it read this turn
// final    absent until a context exists: what the cache does to the bill for
//          this context, bare and signed. `-` is a saving — the read rate is
//          below the input rate, so being warm lowers the bill by that much (the
//          usual case); `+` is a surcharge — the read rate is above the input
//          rate, so the cache costs more than it saves. `n/a` while this mod has
//          no rates for the model in use, so a figure it cannot compute is never
//          shown as zero. The sign is left to carry the meaning on its own; the
//          wording that would explain it is what the card is for.
//
// The model itself is left out: the picker beside this line already names it, and
// `/tw-cache-tax` prints the exact ID the rates are keyed on. That model comes from
// the last turn's own usage and never from a session lookup — at session start
// the host may not yet have chosen one, and a footer must not be left waiting.
function statusText(s: State, now: number): string {
  const parts = [s.stopped ? `stopped: ${s.stopped}` : (endsText(s, now) ?? 'unarmed')]
  const ping = nextPingText(s, now)
  if (ping) parts.push(ping)
  parts.push(s.ctx > 0 ? `ctx ${fmtTok(s.ctx)}` : 'no context yet')
  if (s.calls > 0) parts.push(turnCacheText(s))
  const speed = fmtSpeed(s.speedToksPerSec)
  if (speed) parts.push(speed)
  const sess = sessionSlotText(s.readSession, s.promptSession, s.ctx)
  if (sess) parts.push(sess)
  if (s.stopped) parts.push('unarmed')
  return parts.join(' · ')
}

// $.ui.status accepts plain text. When the band is raised, the footer carries
// warming state and cumulative session totals (`session <tokens>, <hit>% hit`).
function hintText(s: State, now: number): string {
  const sess = sessionSlotText(s.readSession, s.promptSession, s.ctx)
  if (s.stopped) {
    const parts = [`stopped: ${s.stopped}`]
    if (sess) parts.push(sess)
    parts.push('unarmed')
    return parts.join(' · ')
  }
  if (s.deadline) {
    const parts = ['on']
    const ends = endsText(s, now)
    if (ends) parts.push(ends)
    const ping = nextPingText(s, now)
    if (ping) parts.push(ping)
    if (sess) parts.push(sess)
    return parts.join(' · ')
  }
  return sess ? `unarmed · ${sess}` : 'unarmed · no context yet'
}

function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
}

function stopBgTicker(s: State) {
  s.bgTickerGen += 1
  if (s.bgTicker) s.bgTicker.cancel()
  s.bgTicker = null
}

// The live elapsed clock of the Background tasks pane. It runs for as long as the
// pane is up and something is running, however long that is, and stops the moment
// the pane is closed or hidden behind another, nothing is running, or /clear lands.
function scheduleBgTick($: EngineInterface, s: State, expectedGen = s.clearGen) {
  stopBgTicker(s)
  const hasRunning = s.agentsRunning > 0 || s.bgTasks.length > 0 || s.inFlightTasks.length > 0
  if (!s.paneBgOpen || !hasRunning || s.clearGen !== expectedGen) return
  const tickerGen = s.bgTickerGen
  const sessGen = s.sessionGen
  s.bgTicker = $.clock.after(1000, async () => {
    s.bgTicker = null
    if (!s.paneBgOpen || s.clearGen !== expectedGen || s.bgTickerGen !== tickerGen || s.sessionGen !== sessGen) return
    s.bgTickCount += 1
    s.now = await $.clock.now()
    if (!s.paneBgOpen || s.clearGen !== expectedGen || s.bgTickerGen !== tickerGen || s.sessionGen !== sessGen) return
    // The host's own record of the pane: a host that cannot answer is read as "still up".
    let pane: { isShown: boolean } | undefined
    try {
      pane = (await $.ui.panes()).find(p => p.id === 'tw-background')
    } catch { pane = { isShown: true } }
    if (!s.paneBgOpen || s.clearGen !== expectedGen || s.bgTickerGen !== tickerGen || s.sessionGen !== sessGen) return
    if (!pane) { s.paneBgOpen = false; return }
    if (!pane.isShown) return
    if (s.agentsRunning > 0) await refreshAgents($, s)
    if (!s.paneBgOpen || s.clearGen !== expectedGen || s.bgTickerGen !== tickerGen || s.sessionGen !== sessGen) return
    try { $.ui.invalidate('ui.render') } catch {}
    scheduleBgTick($, s, expectedGen)
  })
}

// --- The AbovePrompt band ----------------------------------------------------
// Only one plugin can draw AbovePrompt: returning a tree stops the hook chain.

/** Recent readings kept in state for the Context & compaction trajectory chart. */
const HISTORY = 12
const SPARK = '▁▂▃▄▅▆▇█'

/**
 * The forecast, by share of the window used. The colours are literal rather than
 * theme keys on purpose: this is a ramp the person reads as a ramp, and it stays
 * the same ramp whatever the theme does to `warning` or `error`.
 */
const FORECAST = [
  { upTo: 25, icon: '☀', word: 'Clear', color: 'yellow', wash: 'rgba(208, 169, 67, 0.10)', mark: '#d0a943' },
  { upTo: 50, icon: '☁', word: 'Cloudy', color: 'cyan', wash: 'rgba(120, 188, 205, 0.10)', mark: '#78bccd' },
  { upTo: 75, icon: '☂', word: 'Showers', color: 'blue', wash: 'rgba(124, 167, 233, 0.11)', mark: '#7ca7e9' },
  { upTo: 90, icon: '☇', word: 'Storm', color: 'magenta', wash: 'rgba(213, 135, 186, 0.11)', mark: '#d587ba' },
  { upTo: Infinity, icon: '↯', word: 'Compact soon', color: 'red', wash: 'rgba(223, 142, 134, 0.12)', mark: '#df8e86' },
] as const

function forecastFor(percent: number) {
  return FORECAST.find(f => percent < f.upTo) ?? FORECAST[FORECAST.length - 1]!
}

// The band's corner rounding is the host card's own: the Windows live check
// showed a plugin-side clip cutting a smaller arc inside the card's rounded
// border (a dark wedge at the corner), so the Windows preset paints no
// plugin-side corner clip and lets the card's mask shape the silhouette.
//
// The Mac host clips this height-20 Svg at y≈11.5 (0.7.x measured geometry), so
// both presets keep the Mac's own y-constants: a 3px bar at y=8.5 with an 6px
// tick — host clip compensation is host-owned, and the Row 2 layout choice
// (`row2Layout`) only changes the silhouette, never the bar's placement.
//
// The track paints as one stretched 1000-unit viewBox source in both presets —
// the 0.7.x pinned form, byte-identical for the macOS preset (the Windows live
// check proved this form renders crisp on Desktop 19 while the no-viewBox px
// paint faded through the host clip). The preset picks the bar geometry only:
// the Windows preset is the thin ~1.5px line (the user's live-check call), the
// macOS preset keeps the pinned classic constants byte for byte. Widths are
// viewBox units (usedW keeps the 1/1000ths split exact) and the sweep travels
// px across its own width — `usedW/sweepW` sweeps cover the fill, baked in
// per render because the source is rebuilt every paint.
function waterlineTrackSvg(s: State, f: (typeof FORECAST)[number], isWorking: boolean, usedW: number, preset: 'windows' | 'macos'): { source: string; alt: string } {
  // The Windows preset's pair values are the bar's top/bottom edges (the bar
  // spans 8.5->11.5 — three units, the 3px bar at the pinned 20px box — and
  // the tick spans 6.5->13.5, two units beyond it), emitted as y/height with
  // height = bottom - top. The macOS preset keeps its pinned y/height bytes
  // (the 0.7.x classic look on engine 2.1.295) and must never change.
  const barY = preset === 'windows' ? '8.5' : '8.5'
  const barH = preset === 'windows' ? '3' : '11.5'
  const tickY = preset === 'windows' ? '6.5' : '6.5'
  const tickH = preset === 'windows' ? '7' : '13.5'
  const limitX = s.compactAt != null && s.window > 0
    ? Math.min(998, Math.max(0, Math.round(Math.min(1, Math.max(0, s.compactAt / s.window)) * 1000) - 1))
    : null
  const sweepW = Math.min(240, Math.max(40, Math.round(usedW * 0.35)))
  const style = isWorking && usedW > 0
    ? `<style>@keyframes sweep{from{transform:translateX(-${sweepW}px)}to{transform:translateX(${usedW}px)}}@keyframes pulse{0%,100%{opacity:.2}50%{opacity:.9}}.s{animation:sweep 1.65s linear infinite}.p{animation:pulse 1.8s ease-in-out infinite}@media (prefers-reduced-motion:reduce){.s,.p{animation:none;display:none}}</style><defs><clipPath id="tw-fill"><rect x="0" y="${barY}" width="${usedW}" height="${barH}"/></clipPath><linearGradient id="tw-sweep" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#ffffff" stop-opacity="0"/><stop offset="50%" stop-color="#ffffff" stop-opacity="0.55"/><stop offset="100%" stop-color="#ffffff" stop-opacity="0"/></linearGradient></defs>`
    : ''
  const fill = usedW > 0 ? `<rect x="0" y="${barY}" width="${usedW}" height="${barH}" fill="${f.mark}"/>` : ''
  const pending = isWorking && usedW > 0
    ? `<g clip-path="url(#tw-fill)"><rect class="s" x="0" y="${barY}" width="${sweepW}" height="${barH}" fill="url(#tw-sweep)"/></g><rect class="p" x="${Math.max(0, usedW - 7)}" y="${barY}" width="${Math.min(7, usedW)}" height="${barH}" fill="#ffffff"/>`
    : ''
  const tick = limitX != null ? `<rect x="${limitX}" y="${tickY}" width="2" height="${tickH}" fill="#ffffff"/>` : ''
  const alt = s.compactAt != null && s.window > 0
    ? `Context ${s.percent}%, compact at ${Math.round((s.compactAt / s.window) * 100)}%`
    : `Context ${s.percent}%`
  // The Windows preset pins the markup's own height: without it the engine's
  // sandboxed frame fell back to the markup's default-width aspect (~6px) on
  // some renders and the 1-unit bar nearly vanished. The macOS preset keeps
  // its pinned root-tag bytes.
  const rootOpen = preset === 'windows'
    ? '<svg xmlns="http://www.w3.org/2000/svg" height="20" viewBox="0 0 1000 20" preserveAspectRatio="none">'
    : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 20" preserveAspectRatio="none">'
  return {
    source: `${rootOpen}${style}<rect x="0" y="${barY}" width="1000" height="${barH}" fill="#464747"/>${fill}${pending}${tick}</svg>`,
    alt,
  }
}

// The Windows preset's wash: the tint edge must land on the same pixel as the
// track fill, so the split is drawn in the same stretched 1000-unit viewBox
// space the track fill uses (width = usedW of 1000) inside the track's own
// insets. No width attribute — an Svg box resolves to the slot only when the
// markup claims no width of its own (a "100%" attribute boxed it at an
// intrinsic default; a flex-filled Box shrank to fit across renders).
function waterlineWashSvg(f: (typeof FORECAST)[number], usedW: number): { source: string; alt: string } {
  return {
    source: `<svg xmlns="http://www.w3.org/2000/svg" height="100%" viewBox="0 0 1000 20" preserveAspectRatio="none"><rect x="0" y="0" width="${usedW}" height="20" fill="${f.wash}"/></svg>`,
    alt: '',
  }
}

function terminalTrack(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  columns: number,
  s: State,
  f: (typeof FORECAST)[number],
): RenderElement {
  const width = Math.max(10, columns - 2)
  const filled = s.window > 0 ? Math.min(width, Math.max(0, Math.round((s.ctx / s.window) * width))) : 0
  const tick = s.compactAt != null && s.window > 0
    ? Math.min(width - 1, Math.max(0, Math.round((s.compactAt / s.window) * width)))
    : -1
  const children: RenderElement[] = []
  let run = ''
  let runKind: 'fill' | 'rest' | null = null
  const flushRun = () => {
    if (!run || !runKind) return
    children.push(runKind === 'fill'
      ? Text({ color: f.color, children: run })
      : Text({ dimColor: true, children: run }))
    run = ''
    runKind = null
  }
  for (let i = 0; i < width; i++) {
    if (i === tick) {
      flushRun()
      children.push(Text({ color: 'white', bold: true, children: '│' }))
      continue
    }
    const kind = i < filled ? 'fill' : 'rest'
    if (runKind && runKind !== kind) flushRun()
    runKind = kind
    run += kind === 'fill' ? '━' : '─'
  }
  flushRun()
  return Box({ key: 'waterline-track', flexDirection: 'row', children })
}

/**
 * One bar per reading, its height the share of the window it filled — not the
 * share of the busiest reading shown, which is what token-weather scales by and
 * which makes the same bar mean a different number of tokens in every window.
 * Scaling to the window keeps a bar comparable with the percentage beside it.
 */
function sparkline(history: number[], window: number, maxBars = HISTORY): string {
  if (!window || !history.length) return ''
  return history
    .slice(-maxBars)
    .map(t => {
      const level = Math.floor((t / window) * (SPARK.length - 1))
      return SPARK[Math.min(SPARK.length - 1, Math.max(0, level))]!
    })
    .join('')
}

/**
 * How much the context moved on the last turn, or null while there is no turn to
 * compare. The arrow carries the direction and the slot's position carries the
 * "since the reading before it", so the words are left out: the band is a row of
 * figures, and every other slot names its own unit rather than its tense.
 */
/**
 * The model calls the last turn made, in the band's own words. This is the
 * denominator the cache figure beside it has always lacked: `150.9k cache turn`
 * against a 157.9k context looks like a miscount until the ~42 calls that read
 * that context are on the row with it.
 */
function callCountText(s: State): string {
  return `${s.calls} call${s.calls === 1 ? '' : 's'}`
}

function trendText(history: number[]): { text: string; delta: number } | null {
  if (history.length < 2) return null
  const delta = history[history.length - 1]! - history[history.length - 2]!
  const text = delta === 0 ? 'steady' : `${delta > 0 ? '▲ +' : '▼ '}${fmtTok(Math.abs(delta))}`
  return { text, delta }
}

/**
 * The window the fill is measured against, and the fill itself. `rawMaxTokens` is
 * what /autocompact actually fires against — the model's limit, or the smaller
 * compaction window when a setting names one — so it is the honest denominator;
 * `context.window` is only the model's and would understate the fill whenever
 * autocompact has set something smaller, which is the case that matters.
 *
 * `breakdown: 'summary'` estimates locally and sends no request. When `context.tokens`
 * is absent (e.g. right after `/compact` or on a gateway returning zero input tokens)
 * and `allowFull` is true, falls back to `breakdown: 'full'` (`count_tokens` API)
 * so the band matches Desktop's Context window popover.
 */
async function refreshWindow(
  $: EngineInterface,
  s: State,
  preferBreakdown = false,
  allowFull = false,
  expectedGen = s.clearGen,
  trackGrowth = false,
): Promise<{ liveTokens: number | null; bdTokens: number | null } | null> {
  try {
    const usage = await $.session.usage({ breakdown: 'summary' })
    if (s.clearGen !== expectedGen) return null
    const context = usage.context
    const summaryBd = context.breakdown
    const live = typeof context.tokens === 'number' && context.tokens > 0 ? context.tokens : null
    const summaryTokens = summaryBd && typeof summaryBd.totalTokens === 'number' && summaryBd.totalTokens > 0 ? summaryBd.totalTokens : null
    const staleLive = preferBreakdown && summaryTokens != null && live != null && s.ctx > 0 && summaryTokens < s.ctx && live >= s.ctx
    // Re-anchor via breakdown: 'full' when context.tokens is absent on a zero-input gateway
    // and summary either drops >50% (mid-turn compaction) or grows >=25k since the last full anchor.
    const midTurnCompactDrop = trackGrowth && live == null && s.ctxSource === 'full'
      && summaryTokens != null && (
        (s.lastSummaryTokens > 20000 && summaryTokens < 0.5 * s.lastSummaryTokens)
        || (s.lastFullSummaryTokens > 0 && summaryTokens >= s.lastFullSummaryTokens + 25000)
      )

    let breakdown = summaryBd
    let usedFull = false
    if ((live == null || staleLive) && (allowFull || midTurnCompactDrop)) {
      try {
        const fullUsage = await $.session.usage({ breakdown: 'full' })
        if (s.clearGen !== expectedGen) return null
        if (fullUsage.context.breakdown && fullUsage.context.breakdown.rawMaxTokens > 0) {
          breakdown = fullUsage.context.breakdown
          usedFull = true
        }
      } catch {}
      if (!usedFull && midTurnCompactDrop && summaryTokens != null && s.lastFullSummaryTokens > 0 && summaryTokens >= s.lastFullSummaryTokens + 25000) {
        s.lastFullSummaryTokens = summaryTokens
      }
    }
    if (s.clearGen !== expectedGen) return null
    if (live != null) s.lastLiveTokens = live

    if (breakdown && breakdown.rawMaxTokens > 0) {
      s.window = breakdown.rawMaxTokens
      s.windowSource = breakdown.autocompactSource
      const free = breakdown.categories.find(c => c.kind === 'free' || c.name === 'Free space')
      s.free = free && free.tokens > 0 ? free.tokens : 0
      s.compactAt = typeof breakdown.autoCompactThreshold === 'number' ? breakdown.autoCompactThreshold : null

      // What the rows add up to, kept only for the card: the row total is an
      // estimate, so it is never the fill this band draws.
      const rows = breakdown.categories.filter(c =>
        c.kind !== 'free' && c.kind !== 'buffer' && c.kind !== 'deferred' &&
        !c.isDeferred && c.name !== 'Free space' && c.name !== 'Autocompact buffer')
      s.rowsTokens = rows.length > 0 ? rows.reduce((sum, c) => sum + (c.tokens > 0 ? c.tokens : 0), 0) : 0
      const bdTokens = typeof breakdown.totalTokens === 'number' && breakdown.totalTokens > 0 ? breakdown.totalTokens : null
      if (usedFull && bdTokens != null) {
        s.ctx = bdTokens
        s.percent = Math.round(breakdown.percentage > 0 ? breakdown.percentage : (bdTokens / s.window) * 100)
        s.ctxSource = 'full'
        s.lastSummaryTokens = summaryTokens ?? bdTokens
        s.lastFullSummaryTokens = summaryTokens ?? bdTokens
        try {
          const fullAt = await $.clock.now()
          if (s.clearGen !== expectedGen) return null
          s.lastFullAt = fullAt
        } catch {}
      } else if (staleLive && bdTokens != null) {
        s.ctx = bdTokens
        s.percent = Math.round(breakdown.percentage > 0 ? breakdown.percentage : (bdTokens / s.window) * 100)
        s.ctxSource = 'summary'
        s.lastSummaryTokens = summaryTokens ?? bdTokens
        s.lastFullSummaryTokens = 0
      } else if (live != null) {
        s.ctx = live
        // Both figures are read against the window this band reports, so the fill and
        // the distance to autocompact below share one denominator.
        s.percent = Math.round((live / s.window) * 100)
        s.ctxSource = 'live'
        s.lastFullSummaryTokens = 0
      } else if (bdTokens != null) {
        const keepFull = !allowFull && s.ctxSource === 'full' && s.ctx > 0
          && !(s.lastSummaryTokens > 20000 && bdTokens < 0.5 * s.lastSummaryTokens)
        if (!keepFull) {
          s.ctx = bdTokens
          s.percent = Math.round(breakdown.percentage > 0 ? breakdown.percentage : (bdTokens / s.window) * 100)
          s.ctxSource = 'summary'
          s.lastSummaryTokens = bdTokens
          s.lastFullSummaryTokens = 0
        } else if (trackGrowth && s.lastSummaryTokens > 0 && bdTokens > s.lastSummaryTokens) {
          // Mid-turn on a zero-input gateway: add summary delta rather than multiplying by
          // the fixed system-prompt ratio (s.ctx / s.lastSummaryTokens), which under-counts
          // new tool/code tokens when summary overestimates the static base.
          const nextCtx = Math.max(s.ctx, s.ctx + (bdTokens - s.lastSummaryTokens))
          s.ctx = nextCtx
          s.percent = s.window > 0 ? Math.round((nextCtx / s.window) * 100) : s.percent
          s.lastSummaryTokens = bdTokens
        }
      } else if (breakdown.percentage > 0) {
        s.ctx = Math.round(s.window * (breakdown.percentage / 100))
        s.percent = Math.round(breakdown.percentage)
        s.ctxSource = 'summary'
        s.lastFullSummaryTokens = 0
      }
      return { liveTokens: live, bdTokens }
    }
    if (context.window > 0) {
      s.window = context.window
      if (typeof context.tokens === 'number' && context.tokens > 0) {
        s.ctx = context.tokens
        s.ctxSource = 'live'
      }
      s.percent = Math.round(context.percent ?? (s.ctx / context.window) * 100)
      s.windowSource = null
      s.free = 0
      s.compactAt = null
      if (live != null) s.lastLiveTokens = live
      return { liveTokens: live, bdTokens: null }
    }
    // No breakdown means no free row and no threshold; a stale pair is worse than
    // an absent one, so both are cleared rather than kept.
    s.free = 0
    s.compactAt = null
    return null
  } catch {
    return null
  }
}

const MSG_CAP = 4096
const BOUNDARY_WIN = 4

function msgSig(msg: SessionMessage | undefined): string | undefined {
  if (!msg) return undefined
  const toolIds = msg.toolUses?.map(u => u.tool_use_id).join(',') ?? ''
  return `${msg.role}:${msg.text.length}:${msg.text.slice(0, 48)}:${msg.text.slice(-48)}:${msg.toolUses?.length ?? 0}:${toolIds}`
}

function syncContextAfterCompact(
  $: EngineInterface,
  s: State,
  queue: { tail: Promise<void> },
  kind: 'manual' | 'auto',
  gen: number,
  preferBreakdown = false,
  publishOnChange = true,
  // An ordinary prompt only reads what the host already holds: it never pays for a
  // `breakdown: 'full'` count, and it keeps the last full reading unless the summary
  // itself shows the context shrinking.
  localOnly = false,
): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    if (s.clearGen !== gen) return false
    const prevCtx = s.ctx
    const prevWindow = s.window
    const prevCompactAt = s.compactAt
    const prevPercent = s.percent
    let now = s.now
    try { now = await $.clock.now() } catch {}
    if (s.clearGen !== gen) return false
    const allowFull = !localOnly && (kind === 'manual' || preferBreakdown || s.ctx === 0 || s.ctxSource !== 'full' || (now - s.lastFullAt >= 2000))
    const usage = await refreshWindow($, s, preferBreakdown, allowFull, gen)
    if (s.clearGen !== gen) return false
    let msgs: SessionMessage[] | undefined
    try {
      const res = await $.session.messages()
      if (s.clearGen !== gen) return false
      if (Array.isArray(res)) msgs = res
    } catch {}
    const msgCount = msgs ? msgs.length : s.lastMsgCount
    const shrankMsgs = s.lastMsgCount > 2 && msgCount < s.lastMsgCount
    const liveCleared = usage != null && usage.liveTokens == null && usage.bdTokens != null && prevCtx > 0 && s.ctx > 0 && s.ctx < prevCtx
    const halved = prevCtx > 20000 && s.ctx > 0 && s.ctx < 0.5 * prevCtx
    const isManual = kind === 'manual' || s.compactCommandActive
    const manualDrop = isManual && prevCtx > 0 && s.ctx > 0 && s.ctx < prevCtx
    const didCompact = manualDrop || halved || liveCleared || (shrankMsgs && prevCtx > 0 && s.ctx > 0 && s.ctx < prevCtx)
    if (didCompact) {
      const saved = prevCtx - s.ctx
      const resolvedKind: 'manual' | 'inferred' = isManual ? 'manual' : 'inferred'
      s.compactedPending = true
      s.cycleNumber += 1
      s.cycleStartCtx = s.ctx
      s.cycleTurns = 0
      s.cycleCompactionKind = resolvedKind
      s.cycleSavedTokens = saved
      s.cycleDrivers = []
      s.cycleDriversPartial = false
      s.recentTurns = [
        { label: 'Compact', deltaCtx: -saved, hitPct: '—', topDriver: resolvedKind === 'manual' ? 'Manual /compact' : 'Compaction', isCompaction: true },
        ...s.recentTurns,
      ].slice(0, 6)
      s.cycleStartMsgCount = 0
      s.cycleBoundaryWindow = []
      s.cycleBoundaryUnknown = !msgs
      if (msgs) {
        s.cycleStartMsgCount = msgs.length
        s.lastMsgCount = msgs.length
        s.cycleBoundaryWindow = msgs.slice(-BOUNDARY_WIN).map(m => msgSig(m) ?? '')
        s.cycleBoundaryUnknown = false
      }
      if (s.paneBgVisited) await refreshTaskHistory($, s)
      if (s.clearGen !== gen) return false
      if (publishOnChange) await publish($, s)
      return true
    }
    if (isManual && s.compactedPending && s.cycleTurns === 0 && s.cycleCompactionKind === 'inferred') {
      s.cycleCompactionKind = 'manual'
      if (s.recentTurns[0]?.isCompaction) {
        s.recentTurns = [{ ...s.recentTurns[0], topDriver: 'Manual /compact' }, ...s.recentTurns.slice(1)]
      }
      if (publishOnChange) await publish($, s)
      return false
    }
    if (msgs && s.lastMsgCount === 0) s.lastMsgCount = msgs.length
    if (publishOnChange && (s.ctx !== prevCtx || s.window !== prevWindow || s.compactAt !== prevCompactAt || s.percent !== prevPercent)) {
      await publish($, s)
    }
    return false
  }
  const nextRun = queue.tail.then(run, run)
  queue.tail = nextRun.then(() => {}, () => {})
  return nextRun
}

// Terminal cells a character takes: two for emoji and East Asian wide forms, one
// otherwise. Coarse on purpose — the display budget only has to be safe, not exact.
function cells(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  return wide ? 2 : 1
}
const widthOf = (text: string) => [...text].reduce((n, ch) => n + cells(ch), 0)

// Desktop draws a proportional UI font, so a `bodyColumns` cell is an average width:
// wide glyphs take more, thin letters and punctuation less. An estimate used only to
// size the band's flow sizer, so a slightly generous guess beats an under-count.
const DESKTOP_NARROW = new Set([' ', '.', ',', ':', ';', '/', '(', ')', '·', '!', 'i', 'l', 't', 'f', 'r', 'I'])
const DESKTOP_UPPER = new Set(['%', '+', '−', '-'])
function desktopCells(text: string): number {
  let total = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp >= 0x1f300 || (cp >= 0x2581 && cp <= 0x2588) || '☀☁☂☇↯▲▼'.includes(ch)) total += 1.5
    else if (DESKTOP_NARROW.has(ch)) total += 0.5
    else if ((ch >= 'A' && ch <= 'Z') || DESKTOP_UPPER.has(ch)) total += 0.9
    else total += 0.75
  }
  return total
}

/** The text cut to `max` cells, its last cell an ellipsis when anything was dropped. */
function clip(text: string, max: number): string {
  if (widthOf(text) <= max) return text
  let out = ''
  let used = 0
  for (const ch of text) {
    if (used + cells(ch) > Math.max(max - 1, 0)) break
    out += ch
    used += cells(ch)
  }
  return `${out}…`
}

// The environment row's width budget, in cells. The band's column insets both sides
// by one; a Button draws chrome the Browser mockup cannot measure, so each reserves a
// fixed allowance; the emoji is two cells and the two spaces after it two more.
const ENV_INSET = 0
const ENV_CHROME = 4
const ENV_SEPARATOR = '  ·  '
const ENV_LEAD = 4
const ENV_MIN_NAME = 4
const BRANCH_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#c6c1ba" stroke-width="1.4"><path d="M4 11V5m0 5c0-3 7 0 7-5"/><circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="11" cy="3.5" r="1.5"/></svg>'

function bgButton(
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  s: State,
  openPane: (id: string, press: UiPressArgument) => Promise<void>,
): RenderElement {
  const { liveX, turnX, liveY, turnY } = bgCounts(s)
  return Button({
    key: 'env-bg',
    variant: 'secondary',
    onPress: press => openPane('tw-background', press),
    children: [
      ' ',
      Text({ bold: true, children: String(liveX) }),
      Text({ dimColor: true, children: `/${turnX} | ` }),
      Text({ bold: true, children: String(liveY) }),
      Text({ dimColor: true, children: `/${turnY} ` }),
    ],
  })
}

function cacheButton(
  Button: ElementConstructor<ButtonProps>,
  openPane: (id: string, press: UiPressArgument) => Promise<void>,
): RenderElement {
  return Button({
    key: 'band-cache',
    label: 'Cache',
    variant: 'secondary',
    onPress: press => openPane('tw-cache', press),
  })
}

/**
 * Row 1 (Environment): folder + branch, each with its copy action, and nothing
 * else — the bold `[ X/T | Y/T ]` counter (live/turn subagents and shells,
 * monitors, previews) and `Cache` live permanently at the end of Row 2, in
 * every combination of the two layout settings. Null when hidden
 * (`row1Environment` `'hide'`, the default) or when the host reports no project root.
 */
function bgCounts(s: State): { liveX: number; turnX: number; liveY: number; turnY: number } {
  const inFlightAgents = s.inFlightTasks.filter(t => t.kind === 'Agent').length
  const inFlightShells = s.inFlightTasks.filter(t => t.kind === 'Bash' || t.kind === 'Monitor').length
  const liveX = Math.max(s.agentsRunning, inFlightAgents)
  const turnX = Math.max(s.turnAgentIds.length, liveX)
  const liveY = s.bgTasks.length + inFlightShells
  const turnY = Math.max(s.turnShellIds.length + s.turnPreviewIds.length, liveY)
  return { liveX, turnX, liveY, turnY }
}

function pushUnique(list: string[], id: string) {
  if (id && !list.includes(id)) list.push(id)
}

function parsePreviewStart(result: unknown): { id: string; reused: boolean } | null {
  const rec = record(result)
  if (rec && typeof rec.serverId === 'string' && rec.serverId) {
    return { id: rec.serverId, reused: rec.reused === true }
  }
  const structured = rec ? record(rec.structuredContent) : null
  if (structured && typeof structured.serverId === 'string' && structured.serverId) {
    return { id: structured.serverId, reused: structured.reused === true }
  }
  const blocks = Array.isArray(result) ? result : (rec && Array.isArray(rec.content) ? rec.content : [])
  const text = blocks
    .map(b => {
      const item = record(b)
      return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
    })
    .filter(Boolean)
    .join('\n')
  if (!text) return null
  const jsonMatch = /\{[\s\S]*?\}/.exec(text)
  if (jsonMatch) {
    try {
      const parsed = record(JSON.parse(jsonMatch[0]))
      if (parsed && typeof parsed.serverId === 'string' && parsed.serverId) {
        return { id: parsed.serverId, reused: parsed.reused === true }
      }
    } catch {}
  }
  const idMatch = /"serverId"\s*:\s*"([^"]+)"/.exec(text)
  if (!idMatch?.[1]) return null
  const reusedMatch = /"reused"\s*:\s*(true|false)/.exec(text)
  return { id: idMatch[1], reused: reusedMatch?.[1] === 'true' }
}

function envRow(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  Svg: ElementConstructor<SvgProps> | undefined,
  columns: number,
  s: State,
  showEnv: boolean,
  copy: (text: string, press: UiPressArgument, label: string) => Promise<void>,
): RenderElement | null {
  if (!showEnv || (!s.rootPath && !s.folder)) return null
  const folder = s.folder || s.rootPath
  const branch = s.branch
  const room = columns - ENV_INSET
  // The action cluster lives at Row 2's end, so Row 1's whole width budget
  // serves folder and branch; the truncation floors are unchanged.
  const leftRoom = Math.max(room, ENV_CHROME + ENV_LEAD + ENV_MIN_NAME)
  const branchLead = Svg ? 2 : ENV_LEAD
  const aloneName = Math.max(leftRoom - ENV_CHROME - ENV_LEAD, ENV_MIN_NAME)
  const pairName = leftRoom - (ENV_CHROME + ENV_LEAD) - (ENV_CHROME + branchLead) - widthOf(ENV_SEPARATOR)
  let folderShown = clip(folder, aloneName)
  let branchShown = ''
  if (branch && pairName >= widthOf(folder) + widthOf(branch)) {
    folderShown = folder
    branchShown = branch
  } else if (branch && pairName >= 2 * ENV_MIN_NAME) {
    // The folder keeps what it needs, down to the floor the branch is owed.
    const folderRoom = Math.min(widthOf(folder), pairName - ENV_MIN_NAME)
    folderShown = clip(folder, folderRoom)
    branchShown = clip(branch, pairName - folderRoom)
  }
  // On Desktop the plain Button's horizontal padding pushes the emoji right of the
  // weather row's icon; pull it back one cell so both sit flush at x = 0.
  const folderBtn = Box({
    flexShrink: 1, minWidth: 0,
    ...(Svg ? { marginLeft: -1 } : {}),
    children: [
      Button({
        key: 'env-folder', label: `📁  ${folder}`, plain: true, dimColor: true,
        onPress: press => copy(s.rootPath || s.folder, press, 'Folder path'),
        children: [Text({ dimColor: true, wrap: 'truncate-end', children: `📁  ${folderShown}` })],
      }),
    ],
  })
  const leftChildren: RenderElement[] = [folderBtn]
  if (branchShown) {
    leftChildren.push(Box({ flexShrink: 0, children: [Text({ dimColor: true, children: ENV_SEPARATOR })] }))
    if (Svg) {
      leftChildren.push(
        Box({
          flexShrink: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 1,
          children: [
            Svg({ source: BRANCH_SVG, alt: 'Branch', width: 14, height: 14 }),
            Button({
              key: 'env-branch', label: branch, plain: true, dimColor: true,
              onPress: press => copy(s.branchCopy || branch, press, 'Branch'),
              children: [Text({ dimColor: true, wrap: 'truncate-end', children: branchShown })],
            }),
          ],
        }),
      )
    } else {
      leftChildren.push(
        Box({
          flexShrink: 1, minWidth: 0,
          children: [
            Button({
              key: 'env-branch', label: `🌿  ${branch}`, plain: true, dimColor: true,
              onPress: press => copy(s.branchCopy || branch, press, 'Branch'),
              children: [Text({ dimColor: true, wrap: 'truncate-end', children: `🌿  ${branchShown}` })],
            }),
          ],
        }),
      )
    }
  }
  const leftBox = Box({ key: 'env-left', flexDirection: 'row', flexWrap: 'nowrap', flexShrink: 1, minWidth: 0, children: leftChildren })
  return Box({
    key: 'env-row',
    flexDirection: 'row',
    flexWrap: 'nowrap',
    minWidth: 0,
    children: [leftBox],
  })
}

/**
 * Width is the band's own box, not the viewport; a docked pane reduces it.
 * Only the sparkline and trend are dropped for width, never the token counts.
 *
 * The order is the window first and the history second: the forecast and the fill
 * it measures, then the room still free and the distance to the point
 * /autocompact fires, then the readings that say how the fill got here (the
 * sparkline and the trend) and what the cache served along the way. The two
 * window figures sit together because they answer one question between them —
 * how much room is left — and the two history slots follow because they are
 * derived from the readings rather than being measurements of this moment.
 */
/**
 * The Row 2 action cluster's estimated width in cells: the counter's display
 * text plus Button chrome, the one-cell gap between the two Buttons, and Cache
 * with its chrome. Row 1 no longer reserves anything for it.
 */
function actionClusterEst(s: State): number {
  const counts = bgCounts(s)
  const bgDisplay = ` ${counts.liveX}/${counts.turnX} | ${counts.liveY}/${counts.turnY} `
  return bgDisplay.length + ENV_CHROME + 1 + ('Cache'.length + ENV_CHROME)
}

function band(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  Svg: ElementConstructor<SvgProps> | undefined,
  props: { bodyColumns: number; isWorking?: boolean },
  s: State,
  showEnv: boolean,
  row2Preset: 'windows' | 'macos',
  copy: (text: string, press: UiPressArgument, label: string) => Promise<void>,
  openPane: (id: string, press: UiPressArgument) => Promise<void>,
) {
  const columns = props.bodyColumns || 80
  const f = forecastFor(s.percent)
  // The table's constructors take children among the props and hand back an
  // element with them beside `props`, which is the shape the engine draws.
  const t = (textProps: TextProps, text: string) => Text({ ...textProps, children: text })
  const dim = (text: string) => t({ dimColor: true }, text)
  const parts: RenderElement[] = [
    t({ color: f.color, bold: true }, `${f.icon}  ${f.word}`),
    t({ color: f.color }, `  ${fmtTok(s.ctx)} / ${fmtTok(s.window)} (${s.percent}%)`),
  ]
  let headroomText = ''
  if (s.compactAt != null && s.ctx > 0) {
    const toGo = s.compactAt - s.ctx
    const share = s.window > 0 ? ` (${((toGo / s.window) * 100).toFixed(1)}%)` : ''
    headroomText = toGo > 0 ? `${fmtTok(toGo)}${share} to go` : 'compact due'
  }
  if (headroomText) {
    const text = headroomText
    const headroomBtn = Button({
      key: 'weather-headroom',
      label: text,
      plain: true,
      dimColor: f.color !== 'red',
      onPress: press => openPane('tw-context', press),
      children: [
        f.color === 'red'
          ? t({ color: 'red', ...(Svg ? {} : { underline: true }) }, text)
          : t({ dimColor: true, ...(Svg ? {} : { underline: true }) }, text),
      ],
    })
    parts.push(
      dim('  ·  '),
      Svg
        ? Box({
            key: 'weather-headroom-wrap',
            backgroundColor: f.wash,
            hover: { backgroundColor: 'rgba(128, 128, 128, 0.22)' },
            children: [headroomBtn],
          })
        : headroomBtn,
    )
  }
  const weatherLeft = Box({ key: 'weather-left', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', children: parts })
  const env = envRow(Box, Text, Button, Svg, columns, s, showEnv, copy)
  // Right-aligned turn telemetry (calls / cache tokens / hit% · speed tok/s)
  // followed by the action cluster: the `[ X/T | Y/T ]` counter and `Cache` sit
  // permanently at the end of Row 2, whatever Row 1 shows.
  const rightParts: RenderElement[] = []
  if (s.calls > 0) rightParts.push(dim(turnCacheText(s)))
  const speed = fmtSpeed(s.speedToksPerSec)
  if (speed) {
    if (rightParts.length) rightParts.push(dim(' · '))
    rightParts.push(dim(speed))
  }
  if (rightParts.length) rightParts.push(dim('  '))
  rightParts.push(bgButton(Text, Button, s, openPane), dim(' '), cacheButton(Button, openPane))
  const weather = rightParts.length
    ? Box({
        key: 'weather-row',
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        alignItems: 'center',
        columnGap: 2,
        children: [
          weatherLeft,
          Box({
            key: 'weather-right',
            flexDirection: 'row',
            flexWrap: 'wrap',
            flexGrow: 1,
            justifyContent: 'flex-end',
            alignItems: 'center',
            children: rightParts,
          }),
        ],
      })
    : Box({ key: 'weather-row', flexDirection: 'row', children: [weatherLeft] })
  const ratio = s.window > 0 ? Math.min(1, Math.max(0, s.ctx / s.window)) : 0
  const usedW = Math.round(ratio * 1000)
  if (Svg) {
    const track = waterlineTrackSvg(s, f, Boolean(props.isWorking), usedW, row2Preset)
    const leftEst = desktopCells(`${f.icon}  ${f.word}  ${fmtTok(s.ctx)} / ${fmtTok(s.window)} (${s.percent}%)`)
      + desktopCells(headroomText ? '  ·  ' + headroomText : '')
      + (headroomText ? 1 : 0)
    // The action cluster rides on Row 2 permanently, so its width is always part
    // of the right-side estimate and the flow sizer reserves a row whenever the
    // whole Row 2 no longer fits on one line.
    const rightEst = desktopCells(s.calls > 0 ? turnCacheText(s) : '')
      + desktopCells(speed ? (s.calls > 0 ? ' · ' : '') + speed : '')
      + actionClusterEst(s)
    const gapCells = 2
    const weatherRows = leftEst > columns
      ? Math.min(3, Math.ceil(leftEst / Math.max(20, columns)) + 1)
      : leftEst + gapCells + rightEst > columns
        ? 2
        : 1
    // Keep a flow sizer first, then the full-bleed tint and bottom track, and
    // place band-content last as an absolute layer so buttons always sit above
    // the bleed overlay for both paint and pointer hit-testing.
    const rootChildren: RenderElement[] = [
      Box({
        key: 'band-sizer',
        flexDirection: 'column',
        paddingX: 0,
        paddingBottom: 0,
        gap: 0,
        children: [
          ...(env ? [Text({ children: ' ' })] : []),
          ...Array.from({ length: weatherRows }, () => Text({ children: ' ' })),
        ],
      }),
    ]
    if (usedW > 0) {
      if (row2Preset === 'windows') {
        // The Windows preset's wash: the split lives in a stretched Svg at the
        // track's own insets (left/right/bottom -1) so the tint edge lands on
        // the same pixel as the track fill — both the full-band Svg tint with
        // a "100%" width attribute and a flex-filled Box stopped at the band's
        // front portion across renders (the engine boxes those at a shrink-to
        // -fit width). The top over-reach (-6) rides the bleed box and a fixed
        // corner strip covers the left ring (always inside the tint region for
        // any usedW > 0). The tint must extend under the card's top/left
        // border ring — the -1 insets stop short there and left a dark wedge
        // at the corner — and the host card's own rounded mask cuts the excess.
        const wash = waterlineWashSvg(f, usedW)
        rootChildren.push(Box({
          key: 'waterline-bleed',
          position: 'absolute',
          top: -6,
          bottom: -1,
          left: -1,
          right: -1,
          children: [Svg({ source: wash.source, alt: wash.alt })],
        }))
        rootChildren.push(Box({
          key: 'waterline-corner',
          position: 'absolute',
          top: -6,
          bottom: -1,
          left: -6,
          width: 5,
          backgroundColor: f.wash,
          children: [],
        }))
      } else {
        // The macOS preset keeps the Box split paint: exact 1/1000ths
        // (`usedW : 1000 - usedW`) so the wash edge and track fill align to
        // the exact same pixel. Pinned look — do not restyle.
        const bleedChildren: RenderElement[] = [
          Box({
            key: 'waterline-tint',
            flexGrow: usedW,
            backgroundColor: f.wash,
            children: [],
          }),
        ]
        if (usedW < 1000) {
          bleedChildren.push(Box({
            key: 'waterline-rest',
            flexGrow: 1000 - usedW,
            children: [],
          }))
        }
        rootChildren.push(Box({
          key: 'waterline-bleed',
          position: 'absolute',
          top: -1,
          bottom: -1,
          left: -1,
          right: -1,
          flexDirection: 'row',
          alignItems: 'stretch',
          children: bleedChildren,
        }))
      }
    }
    rootChildren.push(
      Box({
        key: 'waterline-track-wrap',
        position: 'absolute',
        bottom: -1,
        left: -1,
        right: -1,
        flexDirection: 'column',
        children: [Svg({ source: track.source, alt: track.alt, height: 20, isInteractive: true })],
      }),
      Box({
        key: 'band-content',
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        flexDirection: 'column',
        paddingX: 0,
        gap: 0,
        children: env ? [env, weather] : [weather],
      }),
    )
    return Box({
      key: 'band-root',
      flexDirection: 'column',
      position: 'relative',
      children: rootChildren,
    })
  }
  const children: RenderElement[] = []
  if (env) children.push(env)
  children.push(weather, terminalTrack(Box, Text, columns, s, f))
  return Box({
    key: 'band-root',
    flexDirection: 'column',
    paddingX: 1,
    children,
  })
}

// Status text is shared across connected surfaces. Use the fallback only when
// none supports the band; a notice temporarily replaces either status form.
//
// Which surface this is cannot be read from the one captured at session start: a
// desktop client can attach a moment after that event, when `e.surface` was still
// null and the captured value became `''`, and the band it raises is up now. So
// the decision is made from the live roster each time the line is painted.
const BAND_SURFACES = new Set(['desktop', 'terminal'])

/**
 * The surfaces the session draws on right now, so the band's reach is read fresh
 * rather than from the one frozen at session start: a client can attach after
 * that, when `e.surface` was still null. Null means the ask failed; the engine's
 * `surfaces()` is documented never to reject, but a host that answers nothing is
 * told apart from an empty roster so a caller can fall back rather than mistake
 * silence for "nothing draws".
 */
async function liveSurfaces($: EngineInterface): Promise<readonly RenderSurface[] | null> {
  try {
    return await $.session.surfaces()
  } catch {
    return null
  }
}

// The one place that writes the status line, so a notice and the readout never
// race each other for it. Painted only while this mod owns the session's command
// names — the slot holds one entry per plugin. A live notice outranks everything
// and shows on every surface, the band's included: it is a one-off thing to read
// now, not the facts the band keeps current, so it is worth saying even where the
// band is up.
async function publish($: EngineInterface, s: State) {
  s.now = await $.clock.now()
  if (!s.owns) return
  // A notice outranks the readout on the line, and every path below still has to
  // reach the invalidate at the end: the band is a tree the engine caches, and a
  // paint that returned early here would leave the band showing the turn before
  // while the line announced the notice.
  let text: string
  if (s.notice) {
    text = s.notice
  } else {
    // A client can attach after session.start, so ask the live roster on every paint.
    const live = await liveSurfaces($)
    const raised = live ? live.some(surface => BAND_SURFACES.has(surface)) : BAND_SURFACES.has(s.surface)
    text = raised ? hintText(s, s.now) : statusText(s, s.now)
  }
  $.ui.status(text)
  try {
    $.ui.invalidate('ui.render')
  } catch {}
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The guard mode stays global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

function layoutKey(sid: string): string {
  return `${KEY_LEGACY_LAYOUT}:${sid}`
}

function bandKey(sid: string): string {
  return `${KEY_BAND}:${sid}`
}

/** Clears this session's own dead window. Other sessions' keys are never touched. */
async function prune($: EngineInterface, s: State, now: number) {
  for (const key of [deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (deadline === undefined) continue
    if (typeof deadline === 'number' && deadline > now) continue
    await $.store.delete(key)
    await $.store.delete(everyKey(s))
  }
}

async function stop($: EngineInterface, s: State, why: string | null) {
  // Revoke first, synchronously: an arm or ping awaiting something right now must
  // see this off the moment it resumes, whatever it was about to write.
  s.warmGen += 1
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  disarm(s)
  await $.store.delete(deadlineKey(s))
  await $.store.delete(everyKey(s))
  await publish($, s)
}

/**
 * Leaves the store agreeing with memory after an arm that was revoked while one of
 * its writes was in flight: that write can land after the off's delete, so the
 * persisted window is put back to what the session really holds. Keys are the
 * ones the arm started under, so a /clear that moved the session id cannot leave
 * the old session's window behind.
 */
async function reconcileWarmStore($: EngineInterface, s: State, sid: string, clearGen: number) {
  if (s.sid === sid && s.clearGen === clearGen && s.deadline) {
    await $.store.set(deadlineKey(s), s.deadline)
    if (s.every === PING_AFTER_MS) await $.store.delete(everyKey(s))
    else await $.store.set(everyKey(s), s.every)
    return
  }
  await $.store.delete(`${KEY_DEADLINE}:${sid}`)
  await $.store.delete(`${KEY_EVERY}:${sid}`)
}

async function arm($: EngineInterface, s: State, expectedGen = s.clearGen, wg = s.warmGen) {
  disarm(s)
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) return
  const now = await $.clock.now()
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) return
  if (now >= s.deadline) return stop($, s, null)
  // Two arms can be awaiting the clock together; the later one must not orphan the
  // timer the earlier one just set.
  disarm(s)
  // A cold window still needs expiry cleanup, but must not send a model request.
  if (s.lastRequestAt && !isCold(s, now)) {
    const delay = Math.min(s.deadline - now, Math.max(1000, s.lastRequestAt + s.every - now))
    s.pending = $.clock.after(delay, () => { void ping($, s, expectedGen, wg) })
  } else {
    s.pending = $.clock.after(s.deadline - now, () => { void arm($, s, expectedGen, wg) })
  }
  await publish($, s)
}

async function ping($: EngineInterface, s: State, expectedGen = s.clearGen, wg = s.warmGen) {
  s.pending = null
  const sid = s.sid
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) return
  const now = await $.clock.now()
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) return
  if (now >= s.deadline) return arm($, s, expectedGen, wg)
  // A turn in the meantime re-armed the timer; this callback is stale.
  if (now - s.lastRequestAt < s.every - 1000) return
  if (isCold(s, now)) return arm($, s, expectedGen, wg)
  let reply
  try {
    reply = await $.model.fork({ prompt: PING_PROMPT })
  } catch (err) {
    if (s.clearGen !== expectedGen || s.warmGen !== wg) return
    return stop($, s, `ping failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) return
  // This build's fork never answers null: the union is an answer, or a reason.
  if (!reply) return stop($, s, 'ping not sent')
  if (!reply.isAnswered) return stop($, s, `ping not sent (${reply.reason})`)
  const u = reply.usage
  const r = ratesFor(s.lastModel)
  // A warm ping reads the prefix and writes only its own message; a write of a tenth of the read or more means the prefix broke.
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  const usd = r ? pingUsd(u, r) : null
  // How long the cache had been left alone before this ping. The outcome turns
  // that gap into a fact about the provider's expiry clock, which the engine does
  // not expose: a warm ping proves the clock outlasts the gap, a cold one proves
  // it does not. Either way the bound comes from a request the window was going
  // to send anyway, so learning it costs nothing extra.
  const idle = now - s.lastRequestAt
  s.last = { at: now, idle, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, usd, warm }
  if (warm) {
    s.warmAt = Math.max(s.warmAt, idle)
  } else if (u.cache_creation_input_tokens <= 0) {
    // Not a cold cache — no cache. The reply neither read an entry nor wrote one,
    // so this provider is not caching the prefix at all: there is no expiry to
    // search for, and leaving the window armed would ping on a clock that no
    // longer advances, once a second, for the rest of it.
    return stop($, s, `ping read 0, wrote 0 (${fmtUsd(usd)}): the provider cached nothing, so there is no expiry to tune around`)
  } else {
    s.coldAt = s.coldAt == null ? idle : Math.min(s.coldAt, idle)
    // A cache that goes cold inside the shortest interval the window allows is
    // not a short TTL to search around; the search has run out of room.
    if (s.coldAt <= MIN_PING_MS) {
      return stop($, s, `ping read ${fmtTok(u.cache_read_input_tokens)}, wrote ${fmtTok(u.cache_creation_input_tokens)} (${fmtUsd(usd)}): the cache was gone after ${fmtDuration(idle)} idle, and ${fmtDuration(MIN_PING_MS)} is the shortest interval, so there is nothing here to keep warm`)
    }
  }
  s.every = retune(s)
  await $.store.set(everyKey(s), s.every)
  if (!s.deadline || s.clearGen !== expectedGen || s.warmGen !== wg) {
    // An off that arrived during the write has already deleted the key: put it right.
    if (s.warmGen !== wg || s.clearGen !== expectedGen) await reconcileWarmStore($, s, sid, expectedGen)
    return
  }
  // The fork re-sent the prefix, so a cold ping leaves the cache written afresh.
  s.lastRequestAt = now
  await arm($, s, expectedGen, wg)
}

/** The reply to an arming command; on a cold cache it says when the first ping can come. */
function armedText(s: State, now: number, windowMs: number): string {
  if (isCold(s, now)) return `keepwarm on for ${fmtDuration(windowMs)}. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn`
  return `keepwarm on for ${fmtDuration(windowMs)}, a ping ${fmtDuration(s.every)} after each idle stretch keeps the cache read, not re-written`
}

async function startWindow(
  $: EngineInterface,
  s: State,
  windowMs: number,
  every: number,
  expectedGen = s.clearGen,
  expectedWarmGen = s.warmGen,
): Promise<boolean> {
  // This arm owns the newest warming generation until something else takes one: an
  // off, a stop, a session end, a /clear, or a later arm. Every await below is
  // followed by a check, so the older of two arms, or an arm an off overtook, can
  // set no deadline, timer or ping after the newer word.
  if (s.clearGen !== expectedGen || s.warmGen !== expectedWarmGen) return false
  const wg = ++s.warmGen
  const sid = s.sid
  const live = () => s.clearGen === expectedGen && s.warmGen === wg
  const now = await $.clock.now()
  if (!live()) return false
  if (every !== PING_AFTER_MS) {
    // An interval the user names replaces whatever the pings had bracketed: the
    // command is the newer word on how often to ping.
    s.warmAt = 0
    s.coldAt = null
    s.every = every
  } else {
    // The default defers to the bracket, so a window re-armed in the same session
    // resumes at the interval the last one learned instead of starting the search
    // over. The learned interval is written below, so it outlives the session too.
    s.every = retune(s)
  }
  if (s.every === PING_AFTER_MS) await $.store.delete(everyKey(s))
  else await $.store.set(everyKey(s), s.every)
  if (!live()) { await reconcileWarmStore($, s, sid, expectedGen); return false }
  s.deadline = now + windowMs
  s.stopped = null
  await $.store.set(deadlineKey(s), s.deadline)
  if (!live()) { await reconcileWarmStore($, s, sid, expectedGen); return false }
  await arm($, s, expectedGen, wg)
  return live()
}

/**
 * Where the window the band measures against came from, said plainly. `settings`
 * and `env` are a person's own `/autocompact` value; `model-default` is the
 * model's own limit; `unknown-model` means the engine could not settle one and
 * the percentage should be read as a guess, which is worth knowing when a
 * gateway serves a model ID the engine does not recognise.
 */
function windowNote(s: State): string {
  switch (s.windowSource) {
    case 'settings': return ', set by /autocompact'
    case 'env': return ', set by the environment'
    case 'clientdata': return ', set by the client'
    case 'experiment': return ', set by an experiment'
    case 'model-default': return ", the model's own window"
    case 'auto': return ', settled automatically'
    case 'unknown-model': return ', the model is unknown to the engine, so this is a guess'
    default: return ', no compaction window reported, so the model window is used'
  }
}

function card(s: State, now: number, surfaces: readonly RenderSurface[] | null): string {
  const lines: string[] = []
  const r = ratesFor(s.lastModel)
  lines.push(`${s.lastModel ?? 'model not seen yet'}`)
  if (!s.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(s, now)) lines.push(`state       COLD, last request ${fmtDuration(now - s.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(s.lastRequestAt + TTL_MS - now)} left`)
  lines.push(`context     ${s.ctx.toLocaleString('en-US')} tokens, the most the cache can be holding`)
  lines.push(`window      ${s.window ? `${fmtTok(s.window)} (${s.percent}% used)` : 'not reported yet'}${windowNote(s)}`)
  // The two readings side by side, because the band draws the first and the engine's
  // context popover draws something the second resembles: the row total is the
  // breakdown's own estimate of what fills the window, and the band uses the engine's
  // reported figure instead. Printing both is what tells a wrong-looking fill from a
  // band that is right and a row estimate that is not.
  if (s.rowsTokens > 0 && s.window > 0) {
    lines.push(`rows        ${s.rowsTokens.toLocaleString('en-US')} tokens by the breakdown's own rows ` +
      `(${((s.rowsTokens / s.window) * 100).toFixed(1)}%) — an estimate, not the fill the band draws`)
  }
  // The band leaves this one out because it tracks `compact` too closely; the card
  // is where the complete set of figures belongs.
  if (s.free > 0 && s.window > 0) {
    lines.push(`free        ${s.free.toLocaleString('en-US')} tokens left in the window (${((s.free / s.window) * 100).toFixed(1)}%)`)
  }
  if (s.compactAt != null && s.window > 0) {
    // The engine's own threshold, so the fill can be read against the point where
    // /autocompact actually fires rather than against the window.
    const left = s.compactAt - s.ctx
    lines.push(`compact     auto-compaction at ${s.compactAt.toLocaleString('en-US')} tokens ` +
      `(${Math.round((s.compactAt / s.window) * 100)}% of the window), ${left > 0 ? `${fmtTok(left)} to go` : 'already past it'}`)
  }
  // Both surfaces, so the next session can see what the start value actually was
  // against what the session draws on now — the pair that decides the status line.
  const live = surfaces == null ? 'unavailable' : surfaces.length ? surfaces.join(', ') : '(none)'
  lines.push(`surfaces    captured ${s.surface || '(none)'} · live ${live}`)
  // What the cache read this turn, not a size it holds: a turn's usage is its
  // model calls summed, so a long agentic turn reads the context once per call
  // and the total can run to many times the context it was reading.
  const overCalls = s.calls > 0 ? ` over ${callCountText(s)}` : ''
  if (s.lastRead > 0) {
    const total = `${s.lastRead.toLocaleString('en-US')} tokens served from cache this turn${overCalls}`
    // The share of the turn's own prompt, which the status line carries bare: here
    // there is room to say what it is a share of.
    const hit = hitPct(s.lastRead, s.lastPrompt)
    const ofPrompt = hit ? ` — ${hit} of the turn's prompt` : ''
    // The multiple is worth naming only when the call count explains it: a read
    // many times the context takes many calls, and printing it beside a count of
    // one would be two figures on one line contradicting each other.
    const multiple = s.ctx > 0 && s.calls > 1 ? Math.round(s.lastRead / s.ctx) : 0
    lines.push(multiple >= 2
      ? `cache       ${total}${ofPrompt}, ≈${multiple} × the ${fmtTok(s.ctx)} context — one read per model call`
      : `cache       ${total}${ofPrompt}`)
  } else if (s.lastRequestAt) {
    lines.push(`cache       none served from cache${overCalls} — the last turn reported nothing`)
  }
  if (s.speedToksPerSec != null && s.speedToksPerSec > 0) {
    lines.push(`speed       ${fmtSpeed(s.speedToksPerSec)} generation throughput (${s.turnOut.toLocaleString('en-US')} tokens across ${s.turnDurationMs}ms)`)
  }
  // The running total and what it was summed over, so the figure on the band is
  // one command away from being checkable rather than taken on trust.
  if (s.turns > 0) {
    const hit = hitPct(s.readSession, s.promptSession)
    lines.push(`usage       ${s.readSession.toLocaleString('en-US')} tokens served from cache over ${s.turns} turn${s.turns === 1 ? '' : 's'} since /clear${hit ? ` (${hit} hit)` : ''}`)
  }
  if (r) {
    // The three figures for one read of the context in hand, each as a share of
    // the uncached price. Providers publish rates per million tokens, but a
    // person reads a bill for the context they actually have, so the comparison
    // is shown as costs and the rates stay in /tw-cache-tax-diagnostic, which is
    // the command whose subject they are.
    const uncached = uncachedUsd(s)
    const warm = warmUsd(s)
    const cold = coldUsd(s)
    const head = `for ${fmtTok(s.ctx)} tokens`
    const pad = ' '.repeat(13 + head.length + 3)
    lines.push(`cost        ${head}   no cache ${fmtUsd(uncached)} = 100%`)
    lines.push(`${pad}from cache ${fmtUsd(warm)}${fmtShare(warm, uncached)}`)
    lines.push(`${pad}re-write ${fmtUsd(cold)}${fmtShare(cold, uncached)}`)
    const effect = cacheEffectUsd(s)
    lines.push(`cache effect  ${fmtSignedUsd(effect)} for this context at ${RATE_SOURCE}: "from cache" minus "no cache". A saving is parenthesised — the read rate is below the input rate, so being warm lowers the bill by that much. A surcharge takes a leading + — the read rate is above the input rate, so the cache costs more than it saves`)
  } else {
    lines.push(`cost        none configured for this model, so no cost can be shown (n/a)`)
  }
  // The line the shortened notices gave up. Said here, where there is room, and
  // only when it applies.
  if (isCold(s, now)) lines.push('cold note   the next message re-writes the context at the write rate. /tw-keepwarm holds it; /clear and paste a summary if you only need the conclusions.')
  const armed = s.deadline ? `on, ${warmingText(s, now)}` : 'off (/tw-keepwarm to arm it for 6h00m)'
  lines.push(`keepwarm    ${s.stopped ? `stopped, ${s.stopped}` : armed}`)
  if (s.last) {
    // The outcome is a fact about the provider's expiry clock, which nothing in
    // the engine reports: a warm ping proves the clock outlasts the idle gap it
    // followed, a cold one proves it does not.
    const bound = s.last.warm
      ? `warm after ${fmtDuration(s.last.idle)} idle, so the provider's TTL is at least that`
      : `the cache was gone after ${fmtDuration(s.last.idle)} idle, so the provider's TTL is under that`
    lines.push(`last ping   read ${fmtTok(s.last.read)} from cache, wrote ${fmtTok(s.last.write)}, ${fmtUsd(s.last.usd)} (${bound})`)
  }
  const pings = breakEvenPings(s)
  if (pings != null && pings > 0) lines.push(`break-even  up to ${pings} pings at the read rate cost one cold write, about ${fmtDuration(pings * s.every)} of idle at one ping per ${fmtDuration(s.every)}`)
  else if (r && r.cacheWrite <= 0) lines.push('break-even  warming cannot pay for itself at these rates: a cold re-write is billed at nothing, so every ping is a net cost')
  else if (r) lines.push('break-even  not applicable: a zero cache-read rate, or no context yet')
  lines.push(`guard       warn only, always. This mod never drops a prompt.`)
  const paid = s.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(`session     ${s.misses.length} cold write${s.misses.length === 1 ? '' : 's'} paid, ${fmtUsd(paid)}`)
  return lines.join('\n')
}

export function freshState(): State {
  return {
    sid: '', deadline: 0, every: PING_AFTER_MS, warmAt: 0, coldAt: null, lastRequestAt: 0, lastModel: null, ctx: 0, lastLiveTokens: 0, ctxSource: 'none', lastFullAt: 0, lastSummaryTokens: 0, lastFullSummaryTokens: 0, lastCompletedCtx: 0, compactedPending: false, rowsTokens: 0,
    guard: 'warn', coldWritePending: false, misses: [], pending: null, last: null, stopped: null, lastRead: 0, lastPrompt: 0,
    readSession: 0, promptSession: 0, inputSession: 0, outputSession: 0, writeSession: 0, turns: 0, calls: 0, steps: 0,
    cycleNumber: 1, cycleStartCtx: 0, cycleTurns: 0, cycleCompactionKind: 'none', cycleSavedTokens: 0,
    cycleStartMsgCount: 0, cycleBoundaryWindow: [], cycleBoundaryUnknown: false, cycleDriversPartial: false, lastMsgCount: 0, cycleDrivers: [], recentTurns: [], paneCtxShowTurns: false, paneCtxVisited: false,
    compactCommandActive: false, seenCompactOutputs: [], wasWorking: false, turnCompleteSeq: 0, workingStartTurnSeq: 0,
    turnOut: 0, turnDurationMs: 0, speedToksPerSec: null, accumStepsOut: 0, accumStepsDurationMs: 0,
    owns: false,
    window: 0, percent: 0, windowSource: null, free: 0, compactAt: null,
    history: [], now: 0, surface: '', notice: null,
    rootPath: '', folder: '', branch: '', branchCopy: '',
    platform: 'macos', agentsRunning: 0, agentsList: [], turnAgentIds: [], bgTasks: [], turnShellIds: [], turnPreviewIds: [], inFlightTasks: [],
    liveFinishedTasks: [], transcriptTasks: [], agentModels: {}, agentStartTimes: {}, agentChildTasks: {}, agentLaunches: {},
    paneBgShowFinished: true, paneBgExpandedId: null, paneBgVisited: false,
    paneBgOpen: false, bgTicker: null, bgTickerGen: 0, bgTickCount: 0, clearGen: 0, warmGen: 0,
    paneWarmWindowMs: DEFAULT_WINDOW_MS, paneWarmReviewSeq: 0, paneWarmConfirm: null, paneCacheOutput: null,
    bandOverride: null, layoutSeq: 0, envSeq: 0, agentSeq: 0, sessionGen: 0, envLoaded: false,
  }
}

// --- Environment readings ----------------------------------------------------
// The folder and branch behind the band's environment row. Read only at session
// start, on a completed main turn and on clear, never while rendering, and a
// failed reading clears what it would have set rather than keeping a stale value.
// Read-only throughout: no shell, no writes, no network, no settings.

type EnvBranch = { label: string; copy: string }

const FULL_REV = /^[0-9a-f]{7,64}$/i
const GIT_COMMAND_MS = 5000

function namedBranch(name: string): EnvBranch | undefined {
  const n = name.trim()
  return n && n.length <= 255 && !/[\r\n]/.test(n) ? { label: n, copy: n } : undefined
}

function detachedRev(rev: string): EnvBranch | undefined {
  const r = rev.trim()
  return FULL_REV.test(r) ? { label: `@${r.slice(0, 7)}`, copy: r.slice(0, 7) } : undefined
}

/** The last path segment of a project root, accepting Windows or POSIX separators. */
function folderOf(root: string): string {
  const segments = root.split(/[\\/]+/).filter(Boolean)
  const last = segments.at(-1) ?? root
  return segments.length === 1 && /^[A-Za-z]:$/.test(last) ? `${last}\\` : last
}

/** `rel` under `base`, with `.` and `..` resolved and base's separator style kept. */
function joinPath(base: string, rel: string): string {
  const windows = base.includes('\\') && !base.includes('/')
  const lead = base.startsWith('\\\\') ? '\\\\' : /^[\\/]/.test(base) ? '/' : ''
  const parts = base.split(/[\\/]+/).filter(Boolean)
  for (const part of rel.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return lead + parts.join(windows ? '\\' : '/')
}

/** HEAD read from the files, following a worktree's `.git` file to its own git directory. */
async function branchFromHead($: EngineInterface, root: string): Promise<EnvBranch | undefined> {
  try {
    const dot = joinPath(root, '.git')
    let head: string
    try {
      head = await $.fs.read(joinPath(dot, 'HEAD'))
    } catch {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await $.fs.read(dot))?.[1]
      if (!pointer) return undefined
      const dir = /^([A-Za-z]:[\\/]|[\\/])/.test(pointer) ? pointer : joinPath(root, pointer)
      head = await $.fs.read(joinPath(dir, 'HEAD'))
    }
    if (head.length > 1024) return undefined
    const line = head.trim()
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(line)?.[1]
    return ref ? namedBranch(ref) : detachedRev(line)
  } catch {
    return undefined
  }
}

/** The last resort: two bounded Git commands, each trusted only on a clean exit. */
async function branchFromGit($: EngineInterface, root: string): Promise<EnvBranch | undefined> {
  const git = async (argv: string[]) => {
    const r = await $.process.run(argv, { cwd: root, timeoutMs: GIT_COMMAND_MS })
    return r.exitCode === 0 && !r.isStdoutTruncated && !r.isStderrTruncated ? r.stdout : undefined
  }
  try {
    const name = await git(['git', 'symbolic-ref', '--short', '-q', 'HEAD'])
    if (name !== undefined) {
      const branch = namedBranch(name)
      if (branch) return branch
    }
    const rev = await git(['git', 'rev-parse', '--short=7', 'HEAD'])
    return rev === undefined ? undefined : detachedRev(rev)
  } catch {
    return undefined
  }
}

async function readBranch($: EngineInterface, root: string): Promise<EnvBranch | undefined> {
  try {
    // Null is the host's authoritative answer that no repository is here: nothing else is asked.
    // When non-null, read the branch from `root` ($.session.root()), never repo.root, so linked
    // worktrees display their own checked-out branch rather than the main working tree's.
    const repo = await $.session.repo()
    if (repo === null) return undefined
  } catch { /* fall back to the files */ }
  const headBranch = await branchFromHead($, root)
  if (headBranch) return headBranch
  return branchFromGit($, root)
}

/**
 * Re-reads the session's project root and branch into the state.
 * `startCwd` is the session-start directory, used only when the root cannot be
 * read at start; a root the host reports as empty is a session with none. Never rejects.
 */
async function refreshEnv($: EngineInterface, s: State, startCwd = '') {
  // Every read below can outlive a /clear or a newer refresh; a stale answer must
  // not land on the reset or newer state, so generation and sequence are checked
  // after each await, before any commit.
  const gen = s.clearGen
  const seq = ++s.envSeq
  try {
    let root: string
    try { root = await $.session.root() } catch { root = startCwd }
    if (s.clearGen !== gen || s.envSeq !== seq) return
    if (!root) {
      s.rootPath = s.folder = s.branch = s.branchCopy = ''
      s.envLoaded = true
      return
    }
    const nextFolder = folderOf(root)
    if (root !== s.rootPath) {
      s.rootPath = root
      s.folder = nextFolder
      s.branch = ''
      s.branchCopy = ''
    }
    const branch = await readBranch($, root)
    if (s.clearGen !== gen || s.envSeq !== seq) return
    s.rootPath = root
    s.folder = nextFolder
    s.branch = branch?.label ?? ''
    s.branchCopy = branch?.copy ?? ''
    s.envLoaded = true
  } catch {
    if (s.clearGen !== gen || s.envSeq !== seq) return
    s.branch = s.branchCopy = ''
    s.envLoaded = false
  }
}

const ACTIVE_AGENT_STATUSES = new Set(['pending', 'running', 'waiting'])

function fmtElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return '<1s'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? ''
}

function fmtModelName(model: string | undefined): string {
  if (!model) return ''
  const trimmed = model.trim()
  if (!trimmed) return ''
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*?)(?:-\d{8})?$/i.exec(trimmed)
  if (!m) return trimmed
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase()
  const ver = m[2]!.replace(/-/g, '.')
  return `${family} ${ver}`
}

/**
 * The grey subtitle a subagent card carries, on `Running` and finished alike:
 * `<type> · <model> · <status>`, e.g. `judge · Fable 5 · completed`. An unknown
 * type still reads as a subagent — that is the one thing a `kind: 'Agent'` row
 * always is — and an unknown model simply drops out, so the line never shows a
 * placeholder where a fact could still arrive.
 */
function agentSubtitle(agentType: string | undefined, model: string | undefined, status: string): string {
  return [agentType || 'Subagent', fmtModelName(model), status].filter(Boolean).join(' · ')
}

function recordLiveFinished(s: State, task: FinishedTask) {
  s.liveFinishedTasks = [...s.liveFinishedTasks.filter(t => t.id !== task.id), task].slice(-60)
}

function recordAgentChildTask(s: State, agentId: string, task: FinishedTask) {
  const prev = s.agentChildTasks[agentId] ?? []
  s.agentChildTasks[agentId] = [...prev.filter(t => t.id !== task.id), task].slice(-20)
  const keys = Object.keys(s.agentChildTasks)
  if (keys.length > 30) {
    for (const k of keys.slice(0, keys.length - 30)) delete s.agentChildTasks[k]
  }
}

function setBoundedRecord<T>(map: Record<string, T>, key: string, value: T, max = 60, keepIds?: Set<string>) {
  if (Object.prototype.hasOwnProperty.call(map, key)) delete map[key]
  map[key] = value
  const keys = Object.keys(map)
  if (keys.length > max) {
    let excess = keys.length - max
    for (const k of keys) {
      if (excess <= 0) break
      if (k !== key && !keepIds?.has(k)) {
        delete map[k]
        excess -= 1
      }
    }
  }
}

function recordAgentModel(s: State, id: string, model: string, keepIds?: Set<string>) {
  const keep = keepIds ?? new Set(s.agentsList.map(a => a.id))
  setBoundedRecord(s.agentModels, id, model, 60, keep)
}

/**
 * Resolves a subagent's type and raw model ID in trust order: the result's own
 * record (`resolvedModel` / first `modelsUsed` entry, which survive restarts
 * even for async launches), then what this session learned (`knownModel`), then
 * what the call asked for (`input`). Uses `||`, never `??`, so empty strings
 * never mask fallbacks.
 */
function resolvedAgentMeta(
  res: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
  knownModel: string | undefined,
): { agentType?: string; model?: string } {
  const resAgentType = typeof res?.agentType === 'string' ? res.agentType.trim() : ''
  const subType = typeof input?.subagent_type === 'string' ? input.subagent_type.trim() : ''
  const resModel = typeof res?.resolvedModel === 'string' ? res.resolvedModel.trim() : ''
  const resModels = Array.isArray(res?.modelsUsed) ? res.modelsUsed : undefined
  const firstUsed = typeof resModels?.[0] === 'string' ? resModels[0].trim() : ''
  const rawModel = resModel || firstUsed || (knownModel ?? '')
    || (typeof input?.model === 'string' ? input.model.trim() : '')
  return {
    agentType: resAgentType || subType || undefined,
    model: rawModel || undefined,
  }
}

async function refreshAgents($: EngineInterface, s: State): Promise<boolean> {
  const gen = s.clearGen
  const seq = ++s.agentSeq
  try {
    const list = await $.agent.list()
    // A /clear or newer refresh while the roster was in flight: discard stale results.
    if (s.clearGen !== gen || s.agentSeq !== seq) return false
    let now = s.now
    if (list.some(a => ACTIVE_AGENT_STATUSES.has(a.status) && s.agentStartTimes[a.id] === undefined)) {
      try {
        const t = await $.clock.now()
        if (s.clearGen !== gen || s.agentSeq !== seq) return false
        now = t
        s.now = t
      } catch {
        if (s.clearGen !== gen || s.agentSeq !== seq) return false
      }
    }
    const rosterIds = new Set(list.map(a => a.id))
    const nextList: AgentSnapshot[] = list.map(a => {
      if (ACTIVE_AGENT_STATUSES.has(a.status) && s.agentStartTimes[a.id] === undefined && now > 0) {
        setBoundedRecord(s.agentStartTimes, a.id, now, 60, rosterIds)
      }
      // `2.1.295`'s AgentInfo carries no model; the session's own readings are the source.
      const knownModel = s.agentModels[a.id]
      if (knownModel) recordAgentModel(s, a.id, knownModel, rosterIds)
      return {
        id: a.id,
        type: a.type,
        description: a.description,
        status: a.status,
        label: a.name,
        startTime: s.agentStartTimes[a.id],
        model: s.agentModels[a.id],
      }
    })
    // Keep departed-agent metadata bounded to active/roster entries plus at most 60 recent IDs.
    const startKeys = Object.keys(s.agentStartTimes)
    if (startKeys.length > 60) {
      let excess = startKeys.length - 60
      for (const k of startKeys) {
        if (excess <= 0) break
        if (!rosterIds.has(k)) { delete s.agentStartTimes[k]; excess -= 1 }
      }
    }
    const modelKeys = Object.keys(s.agentModels)
    if (modelKeys.length > 60) {
      let excess = modelKeys.length - 60
      for (const k of modelKeys) {
        if (excess <= 0) break
        if (!rosterIds.has(k)) { delete s.agentModels[k]; excess -= 1 }
      }
    }
    const nextRunning = nextList.filter(a => ACTIVE_AGENT_STATUSES.has(a.status)).length
    for (const a of nextList) {
      if (ACTIVE_AGENT_STATUSES.has(a.status)) pushUnique(s.turnAgentIds, a.id)
    }
    const changed = nextRunning !== s.agentsRunning || nextList.length !== s.agentsList.length
    s.agentsList = nextList
    s.agentsRunning = nextRunning
    return changed
  } catch {
    return false
  }
}

const TASK_NOTIFICATION_ENVELOPE = /^\s*(?:<task-notification>[\s\S]*?<\/task-notification>\s*)+$/
const TASK_NOTIFICATION_BLOCK = /<task-notification>([\s\S]*?)<\/task-notification>/g
const TERMINAL_TASK_STATUS = /<status>\s*(completed|failed|killed|stopped)\s*<\/status>/i

type TaskNotificationInfo = {
  id: string
  status: 'completed' | 'failed' | 'killed' | 'stopped'
  summary?: string
  durationMs?: number
}

function extractTaskNotifications(text: string, requireEnvelope = false): TaskNotificationInfo[] {
  if (requireEnvelope && !TASK_NOTIFICATION_ENVELOPE.test(text)) return []
  const out: TaskNotificationInfo[] = []
  for (const block of text.matchAll(TASK_NOTIFICATION_BLOCK)) {
    const body = block[1] ?? ''
    const statusMatch = TERMINAL_TASK_STATUS.exec(body)
    if (requireEnvelope && !statusMatch) continue
    const status = (statusMatch?.[1]?.toLowerCase() ?? 'completed') as TaskNotificationInfo['status']
    const summary = /<summary>([\s\S]*?)<\/summary>/i.exec(body)?.[1]?.trim()
    const durationRaw = /<duration_ms>\s*(\d+)\s*<\/duration_ms>/i.exec(body)?.[1]
    const durationMs = durationRaw ? Number(durationRaw) : undefined
    for (const m of body.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
      if (m[1]) out.push({ id: m[1].trim(), status, summary, durationMs })
    }
  }
  return out
}

// A finished background subagent's only completion signal is its terminal
// task-notification, so its card is recorded here — at the notification, in
// chronological order with the shells around it — rather than left to the
// transcript reconstruction that renders below every live row.
const AGENT_SUMMARY_NAME = /^(?:Agent|Remote task)\s+"([\s\S]*?)"(?:\s|$)/

function finishAgentLaunches(
  s: State,
  notifications: TaskNotificationInfo[],
  now: number,
  opts: { onlyPending?: boolean; excludeIds?: Set<string> } = {},
): boolean {
  if (!notifications.length) return false
  const roster = new Map(s.agentsList.map(a => [a.id, a]))
  const bgIds = opts.excludeIds ?? new Set(s.bgTasks.map(t => t.id))
  const liveById = new Map(s.liveFinishedTasks.map(t => [t.id, t]))
  let changed = false
  for (const n of notifications) {
    // A background shell's notification belongs to finishBgTasks; only ids this
    // session knows as agents (or whose summary names an Agent) become subagent cards.
    if (bgIds.has(n.id)) continue
    const a = roster.get(n.id)
    const launch = s.agentLaunches[n.id]
    const existing = liveById.get(n.id)
    // Reconcile scans historical messages on turn.complete; skip agents already
    // recorded live unless a new launch is still pending, so stale roster entries
    // or old notifications never bump finished subagents back to the top.
    if (opts.onlyPending && existing && !launch) continue
    // A TaskStop-stopped or killed agent must not flip back to completed if a
    // late terminal notification arrives without a fresh launch.
    if (existing && !launch && (existing.status === 'stopped' || existing.status === 'killed') && n.status === 'completed') continue
    const isAgentSummary = typeof n.summary === 'string' && AGENT_SUMMARY_NAME.test(n.summary)
    if (!a && !launch && s.agentModels[n.id] === undefined && !isAgentSummary) continue
    const quoted = typeof n.summary === 'string' ? AGENT_SUMMARY_NAME.exec(n.summary)?.[1]?.trim() : undefined
    const label = launch?.label || a?.description || a?.label || existing?.label || quoted || n.summary || n.id
    const agentType = launch?.agentType || a?.type || existing?.agentType || undefined
    const model = s.agentModels[n.id] || launch?.model || a?.model || existing?.model || undefined
    recordLiveFinished(s, {
      id: n.id,
      kind: 'Agent',
      label,
      agentType,
      model,
      detail: `id ${n.id}`,
      status: n.status,
      durationMs: n.durationMs ?? (launch ? Math.max(0, now - launch.startedAt) : existing?.durationMs),
    })
    if (launch) delete s.agentLaunches[n.id]
    changed = true
  }
  return changed
}

function finishBgTasks(s: State, notifications: TaskNotificationInfo[], now: number): boolean {
  if (!notifications.length || !s.bgTasks.length) return false
  const byId = new Map(notifications.map(n => [n.id, n]))
  const remaining: BgTask[] = []
  let changed = false
  for (const t of s.bgTasks) {
    const hit = byId.get(t.id)
    if (!hit) {
      remaining.push(t)
      continue
    }
    changed = true
    recordLiveFinished(s, {
      id: t.id,
      kind: t.kind,
      label: t.label,
      detail: hit.summary || t.detail || t.id,
      status: hit.status,
      durationMs: Math.max(0, now - t.startedAt),
    })
  }
  if (changed) s.bgTasks = remaining
  return changed
}

async function reconcileBgTasks($: EngineInterface, s: State): Promise<boolean> {
  const hasActiveAgent = s.agentsList.some(a => ACTIVE_AGENT_STATUSES.has(a.status))
  if (!s.bgTasks.length && !Object.keys(s.agentLaunches).length && !hasActiveAgent) return false
  const gen = s.clearGen
  try {
    const msgs = await $.session.messages()
    if (s.clearGen !== gen || !Array.isArray(msgs)) return false
    const notes: TaskNotificationInfo[] = []
    for (const msg of msgs.slice(-20)) {
      if (msg.role !== 'user' || !msg.text) continue
      notes.push(...extractTaskNotifications(msg.text, true))
    }
    if (!notes.length) return false
    const now = await $.clock.now()
    if (s.clearGen !== gen) return false
    const bgIds = new Set(s.bgTasks.map(t => t.id))
    const bg = finishBgTasks(s, notes, now)
    const ag = finishAgentLaunches(s, notes, now, { onlyPending: true, excludeIds: bgIds })
    return bg || ag
  } catch {
    return false
  }
}

async function refreshTaskHistory($: EngineInterface, s: State): Promise<void> {
  const gen = s.clearGen
  try {
    const allMsgs = await $.session.messages()
    if (s.clearGen !== gen || !Array.isArray(allMsgs)) return
    const msgs = allMsgs.slice(-200)
    const notifMap = new Map<string, TaskNotificationInfo>()
    for (const msg of msgs) {
      if (msg.role !== 'user' || !msg.text) continue
      for (const n of extractTaskNotifications(msg.text, true)) notifMap.set(n.id, n)
    }
    const runningBgIds = new Set(s.bgTasks.map(t => t.id))
    const activeAgentIds = new Set(s.agentsList.filter(a => ACTIVE_AGENT_STATUSES.has(a.status)).map(a => a.id))
    const liveById = new Map(s.liveFinishedTasks.map(t => [t.id, t]))
    const parsed: FinishedTask[] = []
    for (const msg of msgs) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.toolUses)) continue
      for (const use of msg.toolUses) {
        if (use.tool !== 'Agent' && use.tool !== 'Bash' && use.tool !== 'Monitor') continue
        if (use.result === undefined && use.text === undefined) continue
        const input = record(use.input)
        const res = record(use.result)
        if (use.tool === 'Agent') {
          // An async launch's own result only says it started: its ending is the
          // terminal task notification, found under whichever id names the agent.
          // The id a launch is known by: the record's, then the result's.
          const isLaunch = res?.status === 'async_launched' || res?.status === 'remote_launched'
          const ids = [use.agentId, res?.agentId, res?.taskId, use.tool_use_id]
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
          const id = ids[0] ?? use.tool_use_id
          if (ids.some(i => activeAgentIds.has(i))) continue
          const agentNote = isLaunch ? ids.map(i => notifMap.get(i)).find(Boolean) : undefined
          // A launch nothing has reported on has an unknown outcome: not Done, not listed.
          if (isLaunch && !agentNote && !use.isError) continue
          const desc = typeof input?.description === 'string' ? input.description.trim() : ''
          const subType = typeof input?.subagent_type === 'string' ? input.subagent_type.trim() : ''
          const known = ids.map(i => s.agentModels[i]).find(Boolean)
          const meta = resolvedAgentMeta(res, input, known)
          const live = liveById.get(id) ?? liveById.get(use.tool_use_id)
          parsed.push({
            id,
            kind: 'Agent',
            label: desc || subType || 'Subagent',
            agentType: meta.agentType,
            model: meta.model,
            // The grey subtitle carries `<type> · <model>`; expanding shows the
            // agent ID (matching the Running cards) and any nested child tasks.
            detail: `id ${id}`,
            status: agentNote?.status ?? (use.isError ? 'failed' : 'completed'),
            durationMs: typeof agentNote?.durationMs === 'number'
              ? agentNote.durationMs
              : typeof use.durationMs === 'number'
                ? use.durationMs
                : live?.durationMs,
          })
          continue
        }
        const bgId = use.tool === 'Bash'
          ? (typeof res?.backgroundTaskId === 'string' ? res.backgroundTaskId : '')
          : (typeof res?.taskId === 'string' ? res.taskId : '')
        if (bgId && runningBgIds.has(bgId)) continue
        const notif = bgId ? notifMap.get(bgId) : undefined
        // Pre-load background launches without a terminal notification have an unknown outcome; never label them Done.
        if (bgId && !notif && !use.isError) continue
        const id = bgId || use.tool_use_id
        const cmd = typeof input?.command === 'string' ? firstLine(input.command) : ''
        const desc = typeof input?.description === 'string' ? input.description.trim() : ''
        const label = desc || cmd || (use.tool === 'Bash' ? 'Shell' : 'Monitor')
        const live = liveById.get(id) ?? liveById.get(use.tool_use_id)
        parsed.push({
          id,
          kind: use.tool,
          label,
          detail: notif?.summary || (cmd && cmd !== label ? cmd : bgId || undefined),
          status: notif?.status ?? (use.isError ? 'failed' : 'completed'),
          durationMs: live?.durationMs,
        })
      }
    }
    s.transcriptTasks = parsed.reverse().slice(0, 50)
    if (s.lastMsgCount === 0) s.lastMsgCount = allMsgs.length
  } catch {}
}

function textSizeOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value == null) return 0
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

function driverBucket(tool: string): string {
  if (tool === 'Bash') return 'Bash outputs'
  if (tool === 'Read') return 'Read files'
  if (tool === 'Agent') return 'Agent reports'
  if (tool === 'Grep' || tool === 'Glob' || tool === 'WebFetch' || tool === 'WebSearch') return 'Search & web'
  return 'Other tool outputs'
}

const DRIVER_ORDER = [
  'Read files',
  'Bash outputs',
  'Search & web',
  'Agent reports',
  'Messages (chat)',
  'Other tool outputs',
] as const

const DRIVER_COLORS: Record<string, { hex: string; term: 'blue' | 'yellow' | 'cyan' | 'magenta' | 'green' }> = {
  'Read files': { hex: '#3987e5', term: 'blue' },
  'Bash outputs': { hex: '#d95926', term: 'yellow' },
  'Search & web': { hex: '#199e70', term: 'cyan' },
  'Agent reports': { hex: '#c98500', term: 'yellow' },
  'Messages (chat)': { hex: '#d55181', term: 'magenta' },
  'Other tool outputs': { hex: '#0ca30c', term: 'green' },
}

function segmentWidths(tokens: readonly number[], avail: number, minW = 6): number[] {
  if (tokens.length === 0) return []
  if (tokens.length === 1) return [avail]
  const total = Math.max(tokens.reduce((a, b) => a + b, 0), 1)
  const widths = tokens.map(t => Math.max(minW, Math.round((t / total) * avail)))
  let diff = avail - widths.reduce((a, b) => a + b, 0)
  if (diff !== 0) {
    let maxIdx = 0
    for (let i = 1; i < widths.length; i++) {
      if (widths[i]! > widths[maxIdx]!) maxIdx = i
    }
    widths[maxIdx] = Math.max(minW, widths[maxIdx]! + diff)
  }
  return widths
}

function computeDrivers(slice: readonly SessionMessage[]): CycleDriver[] {
  const totals = new Map<string, number>()
  const add = (name: string, chars: number) => {
    if (chars <= 0) return
    totals.set(name, (totals.get(name) ?? 0) + chars)
  }
  for (const msg of slice) {
    if (typeof msg.text === 'string' && msg.text) add('Messages (chat)', msg.text.length)
    if (msg.role === 'assistant' && Array.isArray(msg.toolUses)) {
      for (const use of msg.toolUses) {
        const chars = textSizeOf(use.text) + textSizeOf(use.result) + textSizeOf(use.input)
        add(driverBucket(use.tool), chars)
      }
    }
  }
  return DRIVER_ORDER
    .map(name => ({ name, tokens: Math.round((totals.get(name) ?? 0) / 4) }))
    .filter(d => d.tokens > 0)
}

async function refreshCycleDrivers(
  $: EngineInterface,
  s: State,
  expectedGen = s.clearGen,
  inTurnComplete = false,
): Promise<{
  msgCount: number
  shrank: boolean
  topDriver: string
  lastTurnDrivers: CycleDriver[]
  lastTurnCount: number
  lastTurnStart: number
  beforeLastTurnWindow: string[]
  saturated: boolean
}> {
  try {
    const msgs = await $.session.messages()
    if (s.clearGen !== expectedGen || !Array.isArray(msgs)) {
      return { msgCount: s.lastMsgCount, shrank: false, topDriver: 'Messages', lastTurnDrivers: [], lastTurnCount: 0, lastTurnStart: 0, beforeLastTurnWindow: [], saturated: false }
    }
    const saturated = msgs.length >= MSG_CAP
    const shrank = s.lastMsgCount > 2 && msgs.length < s.lastMsgCount
    let lastTurnStart = msgs.length
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i]!
      lastTurnStart = i
      if (msg.role === 'user' && msg.text && !msg.text.startsWith('<task-notification>')) break
    }
    const lastTurnSlice = msgs.slice(lastTurnStart)
    const beforeLastTurnWindow = lastTurnStart > 0
      ? msgs.slice(Math.max(0, lastTurnStart - BOUNDARY_WIN), lastTurnStart).map(m => msgSig(m) ?? '')
      : []
    // Estimate the top driver of the most recent turn in the cycle.
    const turnTools = new Map<string, number>()
    for (let i = lastTurnStart; i < msgs.length; i++) {
      const msg = msgs[i]!
      if (msg.role === 'assistant' && Array.isArray(msg.toolUses)) {
        for (const use of msg.toolUses) {
          const chars = textSizeOf(use.text) + textSizeOf(use.result)
          if (chars > 0) turnTools.set(use.tool, (turnTools.get(use.tool) ?? 0) + chars)
        }
      }
    }
    let topDriver = 'Messages'
    let topChars = 0
    for (const [tool, chars] of turnTools) {
      if (chars > topChars) {
        topChars = chars
        topDriver = `${tool} (${fmtTok(Math.max(1, Math.round(chars / 4)))})`
      }
    }
    const msgCount = msgs.length
    s.lastMsgCount = msgs.length

    // Immediately after compaction (0 turns in the new cycle), never attribute pre-compaction messages.
    if (s.cycleNumber > 1 && s.cycleTurns === 0 && !inTurnComplete) {
      s.cycleDrivers = []
      s.cycleDriversPartial = false
      return {
        msgCount,
        shrank,
        topDriver,
        lastTurnDrivers: computeDrivers(lastTurnSlice),
        lastTurnCount: lastTurnSlice.length,
        lastTurnStart,
        beforeLastTurnWindow,
        saturated,
      }
    }

    let slice: readonly SessionMessage[]
    if (shrank) {
      s.cycleStartMsgCount = Math.min(1, msgs.length)
      s.cycleBoundaryWindow = s.cycleStartMsgCount > 0
        ? msgs.slice(Math.max(0, s.cycleStartMsgCount - BOUNDARY_WIN), s.cycleStartMsgCount).map(m => msgSig(m) ?? '')
        : []
      s.cycleBoundaryUnknown = false
      s.cycleDriversPartial = saturated
      slice = msgs.slice(s.cycleStartMsgCount)
    } else if (s.cycleBoundaryUnknown) {
      s.cycleStartMsgCount = lastTurnStart
      s.cycleDriversPartial = true
      slice = lastTurnSlice
    } else if (s.cycleBoundaryWindow.length > 0) {
      const win = s.cycleBoundaryWindow
      const k = win.length
      let matchCount = 0
      let matchEndIdx = -1
      for (let endIdx = k - 1; endIdx < msgs.length; endIdx++) {
        let ok = true
        for (let j = 0; j < k; j++) {
          if (msgSig(msgs[endIdx - k + 1 + j]) !== win[j]) {
            ok = false
            break
          }
        }
        if (ok) {
          matchCount += 1
          matchEndIdx = endIdx
          if (matchCount > 1) break
        }
      }
      if (matchCount === 1) {
        s.cycleStartMsgCount = matchEndIdx + 1
        s.cycleDriversPartial = false
        slice = msgs.slice(matchEndIdx + 1)
      } else {
        // Boundary slid out of the 4,096-entry window, was rewritten out-of-band, or is ambiguous.
        s.cycleStartMsgCount = lastTurnStart
        s.cycleBoundaryWindow = []
        s.cycleBoundaryUnknown = true
        s.cycleDriversPartial = true
        slice = lastTurnSlice
      }
    } else if (saturated) {
      s.cycleStartMsgCount = lastTurnStart
      s.cycleDriversPartial = true
      slice = lastTurnSlice
    } else {
      slice = msgs.slice(s.cycleStartMsgCount)
    }
    s.cycleDrivers = computeDrivers(slice)
    return {
      msgCount,
      shrank,
      topDriver,
      lastTurnDrivers: computeDrivers(lastTurnSlice),
      lastTurnCount: lastTurnSlice.length,
      lastTurnStart,
      beforeLastTurnWindow,
      saturated,
    }
  } catch {
    return { msgCount: s.lastMsgCount, shrank: false, topDriver: 'Messages', lastTurnDrivers: [], lastTurnCount: 0, lastTurnStart: 0, beforeLastTurnWindow: [], saturated: false }
  }
}

// --- Host pricing provenance -------------------------------------------------
// Desktop does not expose its managed four rates to a plugin. This section
// reports what the settings interface actually shows, so the absence of
// accepted pricing is visible rather than guessed at. It never becomes the
// source of a cost: costs come from the user-supplied RATES table above.

type Pricing = { rates: Rates; multiplier: number }
type Snapshot = { available: boolean; present: boolean; exact: boolean; pricing?: Pricing }
type Diagnostic = {
  model: string
  state: 'accepted pricing available' | 'candidate/unconfirmed' | 'pricing unavailable'
  reason: string
  pricing?: Pricing
  sources: string[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10000
}

function validMultiplier(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10
}

// Select pricing fields immediately. Never retain, print, or persist settings.
async function snapshot($: EngineInterface, model: string, args?: SettingsReadArgs): Promise<Snapshot> {
  try {
    const { modelPricing } = await $.settings.read(args)
    const config = record(modelPricing)
    const overrides = record(config?.overrides)
    const exact = overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, model)
    const row = exact ? record(overrides?.[model]) : undefined
    const multiplier = config?.multiplier === undefined ? 1 : config.multiplier
    let pricing: Pricing | undefined
    if (row && rateKeys.every(key => validRate(row[key])) && validMultiplier(multiplier)) {
      pricing = {
        rates: { input: row.input as number, output: row.output as number,
          cacheRead: row.cacheRead as number, cacheWrite: row.cacheWrite as number },
        multiplier,
      }
    }
    return { available: true, present: modelPricing !== undefined, exact, pricing }
  } catch {
    // A host exception can contain settings or credentials; do not echo it.
    return { available: false, present: false, exact: false }
  }
}

function samePricing(a: Pricing | undefined, b: Pricing): boolean {
  return a !== undefined && a.multiplier === b.multiplier &&
    rateKeys.every(key => a.rates[key] === b.rates[key])
}

async function diagnose($: EngineInterface): Promise<Diagnostic> {
  let model: string
  try {
    model = await $.session.model()
    if (!model) throw new Error('no model')
  } catch {
    return { model: '(unavailable)', state: 'pricing unavailable',
      reason: 'Active model is not exposed by the host.', sources: [] }
  }

  const policy = await snapshot($, model, { source: 'policy' })
  const ordinary: Array<{ source: SettingsSource; snapshot: Snapshot }> = []
  for (const source of ['user', 'project', 'local', 'flag'] as const) {
    ordinary.push({ source, snapshot: await snapshot($, model, { source }) })
  }
  const merged = await snapshot($, model)
  const sources = [
    `policy: ${!policy.available ? 'unavailable' : !policy.present ? 'absent' :
      policy.exact ? 'exact override present' : 'no exact override'}`,
    ...ordinary.map(({ source, snapshot: s }) =>
      `${source}: ${!s.available ? 'unavailable' : s.present ? 'modelPricing present (ignored by host pricing)' : 'absent'}`),
    `merged: ${!merged.available ? 'unavailable' : merged.present ? 'modelPricing present (not proof of acceptance)' : 'absent'}`,
  ]
  const base = { model, sources }
  if (policy.pricing) {
    return { ...base, state: 'accepted pricing available', pricing: policy.pricing,
      reason: 'Managed policy exact model override; documented accepted pricing source. Multiplier defaults to 1 only when absent.' }
  }
  if (policy.exact) {
    return { ...base, state: 'pricing unavailable',
      reason: 'Managed exact override is invalid: four finite rates in 0..10000 and, when supplied, a finite multiplier >0 and <=10 are required. No fallback guessed.' }
  }
  if (merged.pricing) {
    const ignored = ordinary.filter(({ snapshot: s }) => samePricing(s.pricing, merged.pricing!))
    if (policy.available && ignored.length > 0) {
      return { ...base, state: 'pricing unavailable',
        reason: `Merged exact row matches ignored ${ignored.map(s => s.source).join('/')} settings; it is not accepted pricing. SDK fallback is not exposed by this settings interface.` }
    }
    return { ...base, state: 'candidate/unconfirmed', pricing: merged.pricing,
      reason: 'Merged exact row has no verified accepted provenance. Do not use for costs; managed source or host SDK fallback acceptance cannot be established.' }
  }
  return { ...base, state: 'pricing unavailable',
    reason: !policy.available ? 'Managed pricing snapshot unavailable; host SDK fallback is not exposed.' :
      'No valid managed exact override. Ordinary sources are ignored; host SDK fallback may not appear in settings. Canonical matching is unimplemented.' }
}

function display(d: Diagnostic, model: string): string {
  const r = ratesFor(model)
  const lines = ['Pricing diagnostic (read-only)', `Active model: ${d.model}`,
    r ? `Cost rates this mod uses: ${RATE_SOURCE} (USD / million tokens)`
      : `Cost rates this mod uses: none configured for this model — costs show as n/a. Add a row to RATES in hooks/register.ts.`]
  if (r) {
    lines.push(`  input=${r.input}; output=${r.output}; cacheRead=${r.cacheRead}; cacheWrite=${r.cacheWrite}`)
  }
  lines.push(`Desktop-managed pricing: ${d.state}`, `Provenance / reason: ${d.reason}`)
  if (d.pricing) {
    const { rates, multiplier } = d.pricing
    lines.push(`Host-selected rates (USD / million tokens, before multiplier${d.state === 'candidate/unconfirmed' ? '; UNCONFIRMED' : ''}):`,
      `  input=${rates.input}; output=${rates.output}; cacheRead=${rates.cacheRead}; cacheWrite=${rates.cacheWrite}`,
      `Multiplier: ${multiplier}`)
  }
  lines.push('Source snapshots (pricing fields only):', ...d.sources.map(source => `  ${source}`),
    'Matching: exact model ID only; canonical matching is unimplemented.',
    'Behavior: nothing here warms or sends on its own — a model call happens only while a /tw-keepwarm window is armed. No prompt is ever dropped, and no settings are written.',
    'Prompt Cache / Response Cache observations: not exposed to a plugin by this engine build; the gateway-side response-cache controls are a separate ticket.')
  return lines.join('\n')
}

async function refresh($: EngineInterface, s: State): Promise<string> {
  const d = await diagnose($)
  await publish($, s)
  return display(d, d.model)
}

async function armFromPane($: EngineInterface, s: State, windowMs: number, clearGen: number): Promise<string> {
  const wg = s.warmGen
  const now = await $.clock.now()
  if (s.clearGen !== clearGen) return 'Canceled by /clear. Warming was not armed.'
  if (s.warmGen !== wg) return 'Warming was turned off before it started.'
  const armed = await startWindow($, s, windowMs, PING_AFTER_MS, clearGen, wg)
  return armed ? armedText(s, now, windowMs)
    : s.clearGen !== clearGen ? 'Canceled by /clear. Warming was not armed.'
    : 'Warming was turned off before it started.'
}

function renderContextPane(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  Svg: ElementConstructor<SvgProps> | undefined,
  isDesktop: boolean,
  _placement: 'dock' | 'inline' | 'widget' | 'full',
  s: State,
  actions: {
    toggleTurns: () => void
    close: () => Promise<void>
  },
): RenderElement {
  const f = forecastFor(s.percent)
  const left = s.compactAt != null ? s.compactAt - s.ctx : null
  const leftText = left == null
    ? 'Threshold not reported'
    : left > 0
      ? `${fmtTok(left)} (${((left / s.window) * 100).toFixed(1)}%) to auto-compact`
      : `Past threshold by ${fmtTok(-left)}`
  const ratio = s.window > 0 ? Math.min(1, Math.max(0, s.ctx / s.window)) : 0
  const fillW = Math.round(ratio * 1000)
  const tickX = s.compactAt != null && s.window > 0
    ? Math.min(996, Math.max(2, Math.round(Math.min(1, Math.max(0, s.compactAt / s.window)) * 1000)))
    : null
  const meterColor = left != null && left <= 0 ? '#ef7b75' : f.mark
  const runwayMeter = Svg
    ? Svg({
      source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 12" preserveAspectRatio="none"><rect x="0" y="2" width="1000" height="8" rx="4" fill="rgba(128,128,128,0.25)"/>${fillW > 0 ? `<rect x="0" y="2" width="${fillW}" height="8" rx="4" fill="${meterColor}"/>` : ''}${tickX != null ? `<rect x="${tickX}" y="0" width="3" height="12" fill="#ffffff"/>` : ''}</svg>`,
      alt: `Context ${s.percent}%`,
      height: 10,
    })
    : terminalTrack(Box, Text, 44, s, f)
  const cycleAdded = s.cycleTurns > 0 && s.ctx >= s.cycleStartCtx ? s.ctx - s.cycleStartCtx : 0
  const cycleOrigin = s.cycleCompactionKind === 'manual'
    ? `manual /compact${s.cycleSavedTokens > 0 ? ` (-${fmtTok(s.cycleSavedTokens)})` : ''}`
    : s.cycleCompactionKind === 'inferred'
      ? `inferred compaction${s.cycleSavedTokens > 0 ? ` (-${fmtTok(s.cycleSavedTokens)})` : ''}`
      : 'since load'
  const cycleDeltaText = s.cycleTurns > 0
    ? `+${fmtTok(cycleAdded)} over ${s.cycleTurns} turn${s.cycleTurns === 1 ? '' : 's'}`
    : '0 turns in new cycle'
  const cardBg = isDesktop ? 'rgba(128, 128, 128, 0.10)' : undefined
  const divider = (key: string): RenderElement | null => Svg
    ? Box({
      key,
      flexDirection: 'column',
      width: '100%',
      children: [
        Svg({
          source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1" preserveAspectRatio="none"><line x1="0" y1="0.5" x2="1000" y2="0.5" stroke="rgba(128,128,128,0.28)" stroke-width="1"/></svg>',
          alt: 'divider',
          height: 1,
        }),
      ],
    })
    : null

  const trajectoryEl = (() => {
    if (s.history.length === 0 || s.window <= 0) return null
    const lastDelta = trendText(s.history)
    let startIdx = 0
    for (let i = 1; i < s.history.length; i++) {
      if (s.history[i]! < s.history[i - 1]!) startIdx = i
    }
    const span = s.history.length - 1 - startIdx
    const avgGrowth = span > 0
      ? Math.round((s.history[s.history.length - 1]! - s.history[startIdx]!) / span)
      : (lastDelta?.delta ?? 0)
    const turnsLeft = left != null && left > 0 && avgGrowth > 0
      ? Math.max(1, Math.ceil(left / avgGrowth))
      : null
    const paceText = turnsLeft != null
      ? `~${turnsLeft} turn${turnsLeft === 1 ? '' : 's'} to compact`
      : left != null && left <= 0
        ? 'compact due'
        : 'steady'
    const avgText = avgGrowth > 0
      ? `avg +${fmtTok(avgGrowth)}/turn`
      : avgGrowth < 0
        ? `avg -${fmtTok(-avgGrowth)}/turn`
        : 'avg 0/turn'
    const trendColor = !lastDelta || lastDelta.delta === 0
      ? undefined
      : lastDelta.delta < 0
        ? (isDesktop ? '#ace0b6' : 'green')
        : s.percent >= 90
          ? (isDesktop ? '#f4a8b0' : 'red')
          : (isDesktop ? '#edca8d' : 'yellow')
    const chart = Svg
      ? (() => {
        const slots = HISTORY
        const slotW = 1000 / slots
        const pad = 10
        const barW = Math.round(slotW - pad)
        const compactY = s.compactAt != null && s.window > 0
          ? Math.max(2, Math.min(32, Math.round((1 - s.compactAt / s.window) * 34)))
          : null
        const emptySlots = Array.from({ length: Math.max(0, slots - s.history.length) }, (_, i) => {
          const x = Math.round(i * slotW + pad / 2)
          return `<rect x="${x}" y="31" width="${barW}" height="3" rx="1" fill="rgba(128,128,128,0.22)"/>`
        }).join('')
        const bars = s.history.map((val, idx) => {
          const slotIdx = slots - s.history.length + idx
          const x = Math.round(slotIdx * slotW + pad / 2)
          const pct = Math.round((val / s.window) * 100)
          const fBar = forecastFor(pct)
          const h = Math.max(3, Math.round(Math.min(1, Math.max(0, val / s.window)) * 30))
          const y = 34 - h
          const opacity = idx === s.history.length - 1 ? '1' : '0.82'
          const isDrop = idx > 0 && val < s.history[idx - 1]!
          const marker = isDrop ? `<circle cx="${Math.round(x + barW / 2)}" cy="${Math.max(4, y - 4)}" r="3" fill="#ace0b6"/>` : ''
          return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="2" fill="${fBar.mark}" opacity="${opacity}"/>${marker}`
        }).join('')
        const thresholdLine = compactY != null
          ? `<line x1="0" y1="${compactY}" x2="1000" y2="${compactY}" stroke="rgba(255,255,255,0.45)" stroke-width="1.5" stroke-dasharray="6 5"/>`
          : ''
        return Svg({
          source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 34" preserveAspectRatio="none">${thresholdLine}${emptySlots}${bars}</svg>`,
          alt: `Context trajectory across ${s.history.length} turns${lastDelta ? `, ${lastDelta.text}` : ''}`,
          height: 34,
        })
      })()
      : Text({ color: f.color, children: sparkline(s.history, s.window, HISTORY) })
    const trajDiv = divider('ctx-traj-div')
    return Box({
      key: 'ctx-traj',
      flexDirection: 'column',
      gap: 1,
      children: [
        ...(trajDiv ? [trajDiv] : []),
        Box({
          key: 'ctx-traj-head',
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 1,
          children: [
            Text({ dimColor: true, children: `Trajectory (${s.history.length}/${HISTORY} turns)` }),
            lastDelta
              ? Box({
                flexDirection: 'row',
                gap: 1,
                children: [
                  Text({
                    ...(trendColor ? { color: trendColor } : { dimColor: true }),
                    children: lastDelta.text,
                  }),
                  Text({ dimColor: true, children: `· ${avgText} · ${paceText}` }),
                ],
              })
              : Text({ dimColor: true, children: '1 turn recorded' }),
          ],
        }),
        chart,
      ],
    })
  })()

  const children: RenderElement[] = [
    Box({
      key: 'ctx-runway-card',
      flexDirection: 'column',
      backgroundColor: cardBg,
      paddingX: 1,
      paddingY: 0,
      gap: 1,
      children: [
        Box({
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 1,
          children: [
            Text({ bold: true, children: `${fmtTok(s.ctx)} / ${fmtTok(s.window)} (${s.percent}%)` }),
            Text({
              color: left != null && left <= 0 ? 'red' : undefined,
              dimColor: left == null || left > 0,
              children: leftText,
            }),
          ],
        }),
        runwayMeter,
        Box({
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          gap: 1,
          children: [
            Text({ dimColor: true, children: `Cycle #${s.cycleNumber} · ${cycleOrigin}` }),
            Text({ dimColor: true, children: cycleDeltaText }),
          ],
        }),
        Text({
          dimColor: true,
          children: `Window: ${windowNote(s).replace(/^,\s*/, '')}${s.compactAt != null ? ` · auto-compact at ${s.compactAt.toLocaleString('en-US')}` : ''}`,
        }),
        ...(trajectoryEl ? [trajectoryEl] : []),
      ],
    }),
    Box({
      key: 'ctx-drivers-section',
      flexDirection: 'column',
      gap: 1,
      children: [
        Box({
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 1,
          children: [
            Text({ bold: true, children: 'Largest text additions this cycle' }),
            Text({
              dimColor: true,
              children: s.cycleDrivers.length > 0
                ? `${s.cycleDriversPartial ? 'Partial (last turn+) ' : 'Total '}+${fmtTok(s.cycleDrivers.reduce((sum, d) => sum + d.tokens, 0))} · resets on compact`
                : 'Estimated · resets on compact',
            }),
          ],
        }),
        ...(s.cycleDrivers.length === 0
          ? [
            Text({
              dimColor: true,
              children: s.cycleNumber > 1 && s.cycleTurns === 0
                ? 'Counter reset after compaction. Additions will populate as turns run in this cycle.'
                : 'No recorded text additions in this cycle yet.',
            }),
          ]
          : (() => {
            const totalTok = Math.max(s.cycleDrivers.reduce((sum, d) => sum + d.tokens, 0), 1)
            const gap = 4
            const avail = 1000 - Math.max(0, s.cycleDrivers.length - 1) * gap
            const widths = segmentWidths(s.cycleDrivers.map(d => d.tokens), avail)
            let cursor = 0
            const rects = s.cycleDrivers.map((item, idx) => {
              const w = widths[idx]!
              const x = cursor
              cursor += w + gap
              const color = DRIVER_COLORS[item.name]?.hex ?? '#3987e5'
              return `<rect x="${x}" y="0" width="${w}" height="8" fill="${color}"/>`
            }).join('')
            const stackedBar = Svg
              ? Svg({
                source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 8" preserveAspectRatio="none"><defs><clipPath id="tw-cycle-clip"><rect x="0" y="0" width="1000" height="8" rx="4"/></clipPath></defs><rect x="0" y="0" width="1000" height="8" rx="4" fill="rgba(128,128,128,0.18)"/><g clip-path="url(#tw-cycle-clip)">${rects}</g></svg>`,
                alt: s.cycleDrivers.map(d => `${d.name} ${Math.round((d.tokens / totalTok) * 100)}%`).join(', '),
                height: 8,
              })
              : Box({
                key: 'ctx-drivers-term-bar',
                flexDirection: 'row',
                children: s.cycleDrivers.map(item => {
                  const cells = Math.max(1, Math.round((item.tokens / totalTok) * 36))
                  const termColor = DRIVER_COLORS[item.name]?.term ?? 'blue'
                  return Text({ color: termColor, children: '█'.repeat(cells) })
                }),
              })
            const legendRows = s.cycleDrivers
              .map((item, idx) => {
                const share = ((item.tokens / totalTok) * 100).toFixed(1)
                const palette = DRIVER_COLORS[item.name] ?? { hex: '#3987e5', term: 'blue' as const }
                const swatch = Svg
                  ? Svg({
                    source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="0" y="0" width="10" height="10" rx="2" fill="${palette.hex}"/></svg>`,
                    alt: item.name,
                    width: 10,
                    height: 10,
                  })
                  : Text({ color: palette.term, children: '■' })
                return Box({
                  key: `ctx-driver-${idx}`,
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 1,
                  children: [
                    Box({
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 1,
                      children: [
                        swatch,
                        Text({ children: item.name }),
                      ],
                    }),
                    Text({ dimColor: true, children: `+${fmtTok(item.tokens)} (${share}%)` }),
                  ],
                })
              })
            return [stackedBar, ...legendRows]
          })()),
      ],
    }),
  ]

  const div = divider('ctx-div-1')
  if (div) children.push(div)

  const sessionHit = hitPct(s.readSession, s.promptSession) || '0%'
  const statTile = (key: string, label: string, value: string, sub: string): RenderElement => Box({
    key,
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 12,
    backgroundColor: cardBg,
    paddingX: 1,
    paddingY: 0,
    children: [
      Text({ dimColor: true, children: label }),
      Text({ bold: true, children: value }),
      Text({ dimColor: true, children: sub }),
    ],
  })

  const sessionChildren: RenderElement[] = [
    Box({
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 1,
      children: [
        Text({ bold: true, children: 'Session token breakdown' }),
        Text({ dimColor: true, children: `${s.turns} observed main turn${s.turns === 1 ? '' : 's'}` }),
      ],
    }),
    Box({
      key: 'ctx-session-tiles',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 1,
      children: [
        statTile('ctx-tile-in', 'Input', fmtTok(s.inputSession), 'uncached'),
        statTile('ctx-tile-out', 'Output', fmtTok(s.outputSession), 'generated'),
        statTile('ctx-tile-read', 'Cache read', fmtTok(s.readSession), `${sessionHit} hit`),
        statTile('ctx-tile-write', 'Cache write', fmtTok(s.writeSession), 'written'),
      ],
    }),
    Text({
      dimColor: true,
      children: 'Since observation began. Survives compaction; resets on /clear. Subagent and compactor usage excluded.',
    }),
  ]

  if (s.recentTurns.length > 0) {
    sessionChildren.push(
      Button({
        key: 'ctx-toggle-turns',
        label: `Recent turns (${s.recentTurns.length})`,
        plain: true,
        onPress: actions.toggleTurns,
        children: [
          Text({
            dimColor: true,
            children: `${s.paneCtxShowTurns ? '▾' : '▸'} Recent turns (${s.recentTurns.length}) · ${sessionHit} session hit`,
          }),
        ],
      }),
    )
    if (s.paneCtxShowTurns) {
      for (let i = 0; i < s.recentTurns.length; i++) {
        const t = s.recentTurns[i]!
        const deltaStr = t.deltaCtx >= 0 ? `+${fmtTok(t.deltaCtx)}` : `-${fmtTok(-t.deltaCtx)}`
        sessionChildren.push(
          Box({
            key: `ctx-turn-${i}`,
            flexDirection: 'row',
            justifyContent: 'space-between',
            backgroundColor: cardBg,
            paddingX: 1,
            paddingY: 0,
            gap: 1,
            children: [
              Text({ children: `${t.label} · ${deltaStr}` }),
              Text({ dimColor: true, children: `${t.hitPct} · ${t.topDriver}` }),
            ],
          }),
        )
      }
    }
  }

  children.push(
    Box({ key: 'ctx-session-section', flexDirection: 'column', gap: 1, children: sessionChildren }),
    Text({ dimColor: true, children: 'Read-only view; opening this pane never runs /compact.' }),
    Box({
      flexDirection: 'row',
      marginTop: 1,
      children: [Button({ key: 'ctx-close', role: 'dismiss', label: 'Close', onPress: actions.close })],
    }),
  )
  return Box({ key: 'pane-context', flexDirection: 'column', paddingX: 1, paddingY: 1, gap: 1, children })
}

function renderBackgroundPane(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  isDesktop: boolean,
  _placement: 'dock' | 'inline' | 'widget' | 'full',
  s: State,
  actions: {
    toggleFinished: () => void
    toggleItem: (id: string) => void
    close: () => Promise<void>
  },
): RenderElement {
  type BgCardItem = {
    id: string
    kind: string
    label: string
    subtitle?: string
    agentType?: string
    model?: string
    detail?: string
    children?: FinishedTask[]
    status: 'running' | 'completed' | 'failed' | 'killed' | 'stopped'
    right: string
  }
  const running: BgCardItem[] = []
  for (const a of s.agentsList) {
    if (!ACTIVE_AGENT_STATUSES.has(a.status)) continue
    const elapsed = a.startTime ? fmtElapsed(Math.max(0, s.now - a.startTime)) : ''
    const subtitle = agentSubtitle(a.type, a.model || s.agentModels[a.id], a.status)
    const progress = a.label && a.label !== a.description ? a.label : ''
    running.push({
      id: a.id,
      kind: a.type || 'Agent',
      label: a.description || a.label || a.id,
      subtitle,
      detail: [progress, `id ${a.id}`].filter(Boolean).join(' · '),
      children: s.agentChildTasks[a.id],
      status: 'running',
      right: elapsed || a.status,
    })
  }
  for (const t of s.bgTasks) {
    const elapsed = fmtElapsed(Math.max(0, s.now - t.startedAt))
    running.push({
      id: t.id,
      kind: t.kind,
      label: t.label,
      detail: t.detail ? `${t.kind} · ${t.detail} · id ${t.id}` : `${t.kind} · id ${t.id}`,
      status: 'running',
      right: elapsed || 'running',
    })
  }
  const activeAgentLabels = new Set(running.filter(r => r.kind !== 'Bash' && r.kind !== 'Monitor').map(r => r.label))
  for (const t of s.inFlightTasks) {
    if (t.kind === 'Agent' && activeAgentLabels.has(t.label)) continue
    const elapsed = fmtElapsed(Math.max(0, s.now - t.startedAt))
    running.push({
      id: t.id,
      kind: t.kind,
      label: t.label,
      detail: t.detail ? `${t.kind} · ${t.detail}` : `${t.kind} · running`,
      status: 'running',
      right: elapsed || 'running',
    })
  }
  const finished: BgCardItem[] = []
  const seen = new Set<string>(running.map(r => r.id))
  const pushFinished = (item: FinishedTask) => {
    if (seen.has(item.id)) {
      // First-wins dedup must not lose metadata: a later source (the transcript's
      // `resolvedModel`, or the live roster) can name the subagent type or model a
      // card first pushed without, so upgrade the incumbent in place.
      const existing = finished.find(f => f.id === item.id)
      if (existing && item.kind === 'Agent'
        && ((item.agentType && !existing.agentType) || (item.model && !existing.model))) {
        const agentType = item.agentType || existing.agentType
        const model = item.model || existing.model
        existing.agentType = agentType
        existing.model = model
        existing.subtitle = agentSubtitle(agentType, model, existing.status)
      }
      return
    }
    seen.add(item.id)
    const right = item.status === 'failed'
      ? 'Failed'
      : item.status === 'killed' || item.status === 'stopped'
        ? (item.durationMs != null ? `${item.status} · ${fmtElapsed(item.durationMs)}` : item.status)
        : (item.durationMs != null ? fmtElapsed(item.durationMs) : 'Done')
    finished.push({
      id: item.id,
      kind: item.kind,
      label: item.label,
      // Subagent cards keep the grey `<type> · <model> · <status>` subtitle they
      // had while running; shells and monitors stay single-line when collapsed.
      subtitle: item.kind === 'Agent' ? agentSubtitle(item.agentType, item.model, item.status) : undefined,
      agentType: item.kind === 'Agent' ? item.agentType : undefined,
      model: item.kind === 'Agent' ? item.model : undefined,
      detail: item.detail,
      children: item.kind === 'Agent' ? s.agentChildTasks[item.id] : undefined,
      status: item.status,
      right,
    })
  }
  for (const t of [...s.liveFinishedTasks].reverse()) pushFinished(t)
  for (const t of s.transcriptTasks) pushFinished(t)
  for (const a of s.agentsList) {
    if (ACTIVE_AGENT_STATUSES.has(a.status)) continue
    pushFinished({
      id: a.id,
      kind: 'Agent',
      label: a.description || a.label || a.id,
      agentType: a.type || undefined,
      model: a.model || s.agentModels[a.id] || undefined,
      detail: `id ${a.id}`,
      status: a.status === 'failed' ? 'failed' : a.status === 'killed' ? 'killed' : 'completed',
    })
  }
  const taskCard = (item: BgCardItem): RenderElement => {
    const expanded = s.paneBgExpandedId === item.id
    const cardChildren: RenderElement[] = [
      Box({
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 1,
        children: [
          Box({
            flexShrink: 1,
            minWidth: 0,
            children: [
              Button({
                key: `bg-item-${item.id}`,
                label: item.label,
                plain: true,
                onPress: () => actions.toggleItem(item.id),
                children: [Text({ wrap: 'truncate-end', children: `${expanded ? '▾' : '▸'} ${item.label}` })],
              }),
            ],
          }),
          Box({
            flexShrink: 0,
            children: [
              Text({
                color: item.status === 'failed' ? 'red' : item.status === 'running' ? 'green' : undefined,
                dimColor: item.status !== 'failed' && item.status !== 'running',
                children: item.right,
              }),
            ],
          }),
        ],
      }),
    ]
    if (item.subtitle) {
      cardChildren.push(Text({ dimColor: true, children: item.subtitle }))
    }
    if (expanded) {
      cardChildren.push(
        Text({
          dimColor: true,
          children: item.detail || `${item.kind} · ${item.status}`,
        }),
      )
      if (item.children && item.children.length > 0) {
        for (const child of item.children.slice(-5).reverse()) {
          const childRight = child.status === 'failed' ? 'Failed' : child.durationMs != null ? fmtElapsed(child.durationMs) : 'Done'
          cardChildren.push(
            Text({
              dimColor: true,
              children: `  ↳ ${child.label} · ${childRight}`,
            }),
          )
        }
      }
    }
    return Box({
      key: `bg-card-${item.id}`,
      flexDirection: 'column',
      backgroundColor: isDesktop ? 'rgba(128, 128, 128, 0.10)' : undefined,
      paddingX: 1,
      paddingY: 0,
      children: cardChildren,
    })
  }
  const children: RenderElement[] = []
  if (running.length > 0) {
    children.push(Text({ bold: true, dimColor: true, children: `Running ${running.length}` }))
    for (const item of running.slice(0, 12)) children.push(taskCard(item))
    if (running.length > 12) {
      children.push(Text({ dimColor: true, children: `Showing 12 of ${running.length} running tasks.` }))
    }
  }
  if (finished.length > 0) {
    children.push(
      Button({
        key: 'bg-toggle-finished',
        label: `Finished ${finished.length}`,
        plain: true,
        onPress: actions.toggleFinished,
        children: [
          Text({
            bold: true,
            dimColor: true,
            children: `${s.paneBgShowFinished ? '▾' : '▸'} Finished ${finished.length}`,
          }),
        ],
      }),
    )
    if (s.paneBgShowFinished) {
      // A 50-row window keeps recently-finished subagents reachable even in a
      // shell-heavy session (the 20-row window buried them past the fold).
      for (const item of finished.slice(0, 50)) children.push(taskCard(item))
      if (finished.length > 50) {
        children.push(Text({ dimColor: true, children: `Showing 50 of ${finished.length} finished tasks.` }))
      }
    }
  }
  if (running.length === 0 && finished.length === 0) {
    children.push(Text({ dimColor: true, children: 'No agents, shells, or monitors recorded in this session yet.' }))
  }
  children.push(
    Text({
      dimColor: true,
      children: 'Main-loop tasks since compaction/load · Pre-load shells, Terminal tabs, and Workflow workers excluded.',
    }),
    Box({
      flexDirection: 'row',
      marginTop: 1,
      children: [Button({ key: 'bg-close', role: 'dismiss', label: 'Close', onPress: actions.close })],
    }),
  )
  return Box({ key: 'pane-background', flexDirection: 'column', paddingX: 1, paddingY: 1, gap: 1, children })
}

function renderCachePane(
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  Button: ElementConstructor<ButtonProps>,
  Select: ElementConstructor<SelectProps> | undefined,
  Svg: ElementConstructor<SvgProps> | undefined,
  _placement: 'dock' | 'inline' | 'widget' | 'full',
  s: State,
  actions: {
    row1Pref: Row1Pref
    row2Pref: Row2Pref
    selectRow1: (pref: Row1Pref) => Promise<void>
    selectRow2: (pref: Row2Pref) => Promise<void>
    report: () => Promise<void>
    diagnostic: () => Promise<void>
    selectWindow: (ms: number) => void
    reviewWarm: () => void
    confirmWarm: (token: WarmConfirmToken | null) => Promise<void>
    cancelWarm: () => void
    stopWarm: () => Promise<void>
    close: () => Promise<void>
  },
): RenderElement {
  const sess = sessionSlotText(s.readSession, s.promptSession, s.ctx) ?? 'no context yet'
  const warmLabel = s.deadline ? `on (${warmingText(s, s.now)})` : s.stopped ? `stopped: ${s.stopped}` : 'unarmed'
  const speed = fmtSpeed(s.speedToksPerSec)
  const turnSummary = s.calls > 0 ? `${turnCacheText(s)}${speed ? ` · ${speed}` : ''}` : 'no completed turn yet'
  const ctxSummary = s.window > 0
    ? `Context: ${fmtTok(s.ctx)} / ${fmtTok(s.window)} (${s.percent}%) · ${turnSummary}`
    : `Context: no window yet · ${turnSummary}`
  const divider = (key: string): RenderElement | null => Svg
    ? Box({
      key,
      flexDirection: 'column',
      width: '100%',
      children: [
        Svg({
          source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1" preserveAspectRatio="none"><line x1="0" y1="0.5" x2="1000" y2="0.5" stroke="rgba(128,128,128,0.28)" stroke-width="1"/></svg>',
          alt: 'divider',
          height: 1,
        }),
      ],
    })
    : null
  const actionRow = (key: string, title: string, command: string, right: RenderElement[], footnote = false): RenderElement => Box({
    key,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingY: 0,
    gap: 1,
    children: [
      Box({
        flexDirection: 'column',
        children: [
          Text({ bold: true, children: title }),
          footnote
            ? Text({ dimColor: true, children: command })
            : Text({ color: 'suggestion', children: command }),
        ],
      }),
      Box({
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 1,
        children: right,
      }),
    ],
  })
  // The two-control Band layout block (the accepted preview shape): each control
  // speaks only its own row's vocabulary. Row 1's Hide/Show always writes an
  // explicit per-session override — the pane never produces row1: null. Row 2's
  // Auto means *no override*: it drops row2 from the payload so the durable
  // userConfig rules again. The dim footnote lines name each row's effective
  // state and which source — Override, Config, Auto — it resolved from.
  const row2Name = (p: 'windows' | 'macos') => (p === 'windows' ? 'Windows' : 'macOS')
  const row1Eff = effectiveRow1(s, actions.row1Pref)
  const row2Override = s.bandOverride?.row2 ?? null
  const row1Line = s.bandOverride?.row1 != null
    ? `Row 1: Override ${row1Eff === 'show' ? 'Show' : 'Hide'}`
    : `Row 1: ${row1Eff === 'show' ? 'Show' : 'Hide'} (config)`
  // A riding-along `row2: 'auto'` is the no-override neutral, not an override —
  // only windows/macos name one.
  const row2Line = row2Override === 'windows' || row2Override === 'macos'
    ? `Override: ${row2Name(resolveRow2(row2Override, s.platform))} layout`
    : actions.row2Pref !== 'auto'
      ? `Config: ${row2Name(actions.row2Pref)} layout`
      : s.platform === 'macos'
        ? 'Auto · macOS'
        : `Auto · ${s.platform || 'platform unknown'} -> Windows`
  const bandControlRow = (key: string, name: string, control: RenderElement): RenderElement => Box({
    key,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 1,
    children: [Text({ children: name }), control],
  })
  // Engine 2.1.295 makes Select optional, so each control carries the plugin's
  // standard guarded fallback: a Select when the surface provides one, else a
  // Button that cycles the row's own vocabulary (Row 1: Show↔Hide; Row 2:
  // Auto→Windows→macOS→Auto).
  const row1Value = row1Eff
  const row2Value = s.bandOverride?.row2 ?? 'auto'
  const row1Control = Select
    ? Select({
      key: 'cache-row1-select',
      label: 'Row 1',
      options: [
        { value: 'hide', label: 'Hide' },
        { value: 'show', label: 'Show' },
      ],
      value: row1Value,
      onSelect: value => actions.selectRow1(value === 'show' ? 'show' : 'hide'),
    })
    : Button({
      key: 'cache-row1-cycle',
      label: `Row 1: ${row1Value === 'show' ? 'Show' : 'Hide'}`,
      onPress: () => actions.selectRow1(row1Value === 'show' ? 'hide' : 'show'),
    })
  const row2Control = Select
    ? Select({
      key: 'cache-row2-select',
      label: 'Row 2',
      options: [
        { value: 'auto', label: 'Auto' },
        { value: 'windows', label: 'Windows' },
        { value: 'macos', label: 'macOS' },
      ],
      value: row2Value,
      onSelect: value => actions.selectRow2(value === 'windows' || value === 'macos' ? value : 'auto'),
    })
    : Button({
      key: 'cache-row2-cycle',
      label: `Row 2: ${row2Value === 'auto' ? 'Auto' : row2Name(row2Value)}`,
      onPress: () => actions.selectRow2(row2Value === 'auto' ? 'windows' : row2Value === 'windows' ? 'macos' : 'auto'),
    })
  const bandLayoutBlock = Box({
    key: 'cache-row-layout',
    flexDirection: 'column',
    paddingY: 0,
    gap: 1,
    children: [
      Box({
        key: 'cache-band-head',
        flexDirection: 'column',
        children: [
          Text({ bold: true, children: 'Band layout' }),
          Text({ dimColor: true, children: row1Line }),
          Text({ dimColor: true, children: row2Line }),
        ],
      }),
      bandControlRow('cache-row1-row', 'Row 1 · Environment details', row1Control),
      bandControlRow('cache-row2-row', 'Row 2 · Layout', row2Control),
    ],
  })
  const winValue = s.paneWarmWindowMs === 90 * 60 * 1000 ? '90m' : '6h'
  const rows: RenderElement[] = [
    actionRow('cache-row-report', 'View cache report', '/tw-cache-tax', [
      Button({ key: 'cache-report', label: 'View report', onPress: actions.report }),
    ]),
    divider('cache-div-1'),
    actionRow('cache-row-diag', 'Check pricing sources', '/tw-cache-tax-diagnostic', [
      Button({ key: 'cache-diag', label: 'Run diagnostic', onPress: actions.diagnostic }),
    ]),
    divider('cache-div-2'),
    actionRow('cache-row-warm', 'Keep the cache warm', '/tw-keepwarm', [
      Select
        ? Select({
          key: 'cache-win-select',
          label: 'Window',
          options: [
            { value: '90m', label: '90m' },
            { value: '6h', label: '6h' },
          ],
          value: winValue,
          onSelect: value => actions.selectWindow(value === '90m' ? 90 * 60 * 1000 : DEFAULT_WINDOW_MS),
        })
        : Button({
          key: 'cache-win-cycle',
          label: `Window: ${winValue}`,
          onPress: () => actions.selectWindow(winValue === '90m' ? DEFAULT_WINDOW_MS : 90 * 60 * 1000),
        }),
      Button({ key: 'cache-warm-review', label: 'Review warming', onPress: actions.reviewWarm }),
      ...(s.deadline ? [Button({ key: 'cache-warm-off', label: 'Turn off warming', onPress: actions.stopWarm })] : []),
    ]),
    divider('cache-div-3'),
    bandLayoutBlock,
    divider('cache-div-4'),
  ].filter((el): el is RenderElement => el !== null)
  const children: RenderElement[] = [
    Text({ dimColor: true, children: 'Read the current cache report or check its pricing sources. Opening Cache does not arm warming.' }),
    Box({
      key: 'cache-summary',
      flexDirection: 'column',
      children: [
        Text({ children: ctxSummary }),
        Text({ dimColor: true, children: `Warming: ${warmLabel} · ${sess}` }),
      ],
    }),
    Box({
      key: 'cache-rows',
      flexDirection: 'column',
      gap: Svg ? 0 : 1,
      children: rows,
    }),
  ]
  const confirmToken = s.paneWarmConfirm
  const showConfirm = confirmToken != null && confirmToken.windowMs === s.paneWarmWindowMs && confirmToken.clearGen === s.clearGen
  if (showConfirm) {
    children.push(
      Box({
        key: 'cache-confirm-row',
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 1,
        children: [
          Text({ color: 'yellow', children: `/tw-keepwarm ${fmtDuration(confirmToken.windowMs)} can send billable idle pings.` }),
          Button({ key: 'cache-warm-confirm', variant: 'primary', label: 'Confirm arm', onPress: () => actions.confirmWarm(confirmToken) }),
          Button({ key: 'cache-warm-cancel', label: 'Cancel', onPress: actions.cancelWarm }),
        ],
      }),
    )
  }
  if (s.paneCacheOutput) {
    children.push(
      Box({
        key: 'cache-output',
        flexDirection: 'column',
        children: s.paneCacheOutput.split('\n').map(line => Text({ children: line || ' ' })),
      }),
    )
  }
  children.push(
    Box({
      flexDirection: 'row',
      marginTop: 1,
      children: [Button({ key: 'cache-close', role: 'dismiss', label: 'Close', onPress: actions.close })],
    }),
  )
  return Box({ key: 'pane-cache', flexDirection: 'column', paddingX: 1, paddingY: 1, gap: 1, children })
}

export const register: Register = (on, options) => {
  const s = freshState()
  const claimed = new Set<string>()
  // Two independent settings with disjoint vocabularies, read once at register:
  // Row 1 visibility (`row1Environment`, with the retired `environmentRow` read
  // for migration) and Row 2's preset (`row2Layout`, `auto` resolving to the
  // host platform's own look).
  const opts = options as { row1Environment?: unknown; row2Layout?: unknown; environmentRow?: unknown } | undefined
  const row1Env = migrateRow1(opts?.row1Environment, opts?.environmentRow)
  const row2Pref = parseRow2Pref(opts?.row2Layout)
  const syncQueue = { tail: Promise.resolve() }
  const layoutQueue = { tail: Promise.resolve() }
  on('session.start', async ($, e, next) => {
    s.sessionGen += 1
    const r = await next(e)
    const startGen = s.clearGen
    const startLayoutSeq = s.layoutSeq
    let startSid = ''
    try { startSid = await $.session.id() } catch {}
    if (s.clearGen === startGen) {
      s.sid = startSid
      // Keep the captured surface as a fallback if the live roster cannot be read.
      s.surface = e.surface ?? ''
      s.platform = 'macos'
    }
    const now = await $.clock.now()
    let savedBand: unknown
    if (startSid && s.clearGen === startGen && s.sid === startSid) {
      try { savedBand = await $.store.get(bandKey(startSid)) } catch {}
      // The 0.7.8 layout bytes ('show' meaning Windows layout) are dead under the
      // split settings: cleared on read, never interpreted as Row 1 visibility.
      try {
        if (await $.store.get(layoutKey(startSid)) !== undefined) {
          await $.store.delete(layoutKey(startSid))
        }
      } catch {}
    }
    if (s.clearGen === startGen && s.sid === startSid) {
      if (s.layoutSeq === startLayoutSeq) {
        s.bandOverride = parseBandOverride(savedBand)
      }
      if (row1Visible(effectiveRow1(s, row1Env))) {
        await refreshEnv($, s, e.cwd)
      } else {
        s.envLoaded = false
      }
    }
    if (s.clearGen === startGen && s.sid === startSid) {
      await refreshAgents($, s)
      await refreshTaskHistory($, s)
      await prune($, s, now)
      const saved = await $.store.get(deadlineKey(s))
      const savedEvery = await $.store.get(everyKey(s))
      const savedGuard = await $.store.get(KEY_GUARD)
      if (s.clearGen === startGen && s.sid === startSid) {
        s.deadline = typeof saved === 'number' && saved > now ? saved : 0
        s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS ? savedEvery : PING_AFTER_MS
        s.guard = savedGuard === 'warn' ? 'warn' : 'warn'
      }
      const usage = await $.session.usage()
      if (s.clearGen === startGen && s.sid === startSid && usage.context.tokens) {
        s.ctx = usage.context.tokens
        s.lastLiveTokens = usage.context.tokens
        s.lastCompletedCtx = usage.context.tokens
      }
    }
    const taken = new Set((await $.command.list()).map(c => c.name))
    claimed.clear()
    const specs: CommandSpec[] = [
      { name: 'tw-keepwarm',
        description: 'Keep the prompt cache warm: bare for 6h, a window such as 90m, always, off, or status (token-weather)',
        argumentHint: '[6h | always | off | status]', immediate: true },
      { name: 'tw-cache-tax',
        description: 'Prompt cache state, cold price and this session\'s cold writes (token-weather)',
        argumentHint: '[status]', immediate: true },
      { name: 'tw-cache-tax-diagnostic',
        description: 'Read-only pricing provenance diagnostic; no inference or warming.', immediate: true },
    ]
    for (const spec of specs) {
      if (taken.has(spec.name)) {
        $.ui.log(`/token-weather: /${spec.name} is already registered, so this mod did not claim it.`)
        continue
      }
      await $.command.register(spec)
      claimed.add(spec.name)
    }
    s.owns = claimed.has('tw-keepwarm') || claimed.has('tw-cache-tax')
    if (s.clearGen !== startGen || s.sid !== startSid) return r
    // The window /autocompact measures against, so the band's percentage is the
    // one compaction will actually fire on rather than the model's raw limit.
    await refreshWindow($, s, false, true, startGen)
    if (s.clearGen !== startGen || s.sid !== startSid) return r
    if (s.ctx > 0 && s.lastCompletedCtx === 0) s.lastCompletedCtx = s.ctx
    if (s.ctx > 0 && s.cycleTurns === 0 && s.cycleStartCtx === 0) s.cycleStartCtx = s.ctx
    await publish($, s)
    // The Desktop surface attaches a moment after this event, so the paint above
    // can be dropped; paint once more shortly after, and after that the prompts,
    // turns and commands keep the line current.
    $.clock.after(3000, () => { void publish($, s) })
    return r
  })

  // The band above the prompt. One instance and one plugin: a hook that returns a
  // tree answers the site and the chain stops beneath it, so a second plugin
  // hooked here never draws. A survey holds the band while it is up, and nothing
  // is drawn at all until this mod owns the session's command names — otherwise
  // this band and the Original Mod's status line would both speak for one session.
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    if (!s.owns || e.props.hasSurvey || !s.window) return next(e)
    const working = Boolean(e.props.isWorking)
    if (working && !s.wasWorking) {
      s.wasWorking = true
      s.workingStartTurnSeq = s.turnCompleteSeq
    } else if (!working && s.wasWorking) {
      s.wasWorking = false
      if (s.turnCompleteSeq === s.workingStartTurnSeq) {
        const gen = s.clearGen
        const seq = s.turnCompleteSeq
        $.clock.after(50, () => {
          if (s.clearGen !== gen || s.turnCompleteSeq !== seq) return
          void syncContextAfterCompact($, s, syncQueue, 'auto', gen, true)
        })
      }
    }
    const ui = $.ui.resolve(e)
    const Svg = e.surface === 'desktop' && 'Svg' in ui ? ui.Svg : undefined
    const copy = async (text: string, press: UiPressArgument, label: string) => {
      let message: string
      try {
        const result = await $.ui.copy({ text, surface: press.surface })
        message = result.isCopied ? `${label} copied`
          : result.reason === 'refused' ? `Copy was refused. ${label}: ${text}`
          : result.reason === 'no-surface' ? `Copy unavailable on this surface. ${label}: ${text}`
          : `Clipboard unavailable. ${label}: ${text}`
      } catch {
        message = `Could not copy ${label.toLowerCase()}. ${text}`
      }
      $.ui.toast(message, { timeoutMs: 4000 })
    }
    const openPane = async (id: string, _press: UiPressArgument) => {
      const title = id === 'tw-cache' ? 'Cache'
        : id === 'tw-background' ? 'Background tasks'
        : 'Context and compaction'
      const gen = s.clearGen
      const sessGen = s.sessionGen
      const stale = () => s.clearGen !== gen || s.sessionGen !== sessGen
      try {
        let isShown = false
        try {
          const panes = await $.ui.panes()
          if (stale()) return
          isShown = panes.some(p => p.id === id && p.isShown)
        } catch {}
        if (stale()) return
        if (isShown) {
          if (id === 'tw-background') {
            s.paneBgOpen = false
            stopBgTicker(s)
          }
          if (id === 'tw-cache') {
            s.paneWarmReviewSeq += 1
            s.paneWarmConfirm = null
          }
          await $.ui.close({ id })
          return
        }
        const now = await $.clock.now()
        if (stale()) return
        s.now = now
        if (id === 'tw-cache') {
          s.paneWarmReviewSeq += 1
          s.paneWarmConfirm = null
          s.paneCacheOutput = null
          await syncContextAfterCompact($, s, syncQueue, 'auto', gen, false)
          if (stale()) return
        }
        if (id === 'tw-context') {
          s.paneCtxVisited = true
          await syncContextAfterCompact($, s, syncQueue, 'auto', gen, false)
          await refreshCycleDrivers($, s, gen)
          if (stale()) return
        }
        if (id === 'tw-background') {
          s.paneBgVisited = true
          s.paneBgOpen = true
          s.bgTickCount = 0
          s.paneBgExpandedId = null
          await reconcileBgTasks($, s)
          if (stale()) return
          await refreshAgents($, s)
          if (stale()) return
          await refreshTaskHistory($, s)
          if (stale()) return
          scheduleBgTick($, s, gen)
        }
        await $.ui.open({ id, title, focus: true })
      } catch {}
    }
    return band(ui.Box, ui.Text, ui.Button, Svg, e.props, s, row1Visible(effectiveRow1(s, row1Env)), resolveRow2(effectiveRow2(s, row2Pref), s.platform), copy, openPane)
  })

  on('ui.close', { id: 'tw-background' }, ($, e, next) => {
    s.paneBgOpen = false
    stopBgTicker(s)
    return next(e)
  }).catch(($, e, next) => next(e))

  // Every way the Cache pane closes (the band toggle, its own Close, the host)
  // raises this, and a review pending in it dies with the pane: a Confirm closure
  // kept from before cannot arm after it.
  on('ui.close', { id: 'tw-cache' }, ($, e, next) => {
    s.paneWarmReviewSeq += 1
    s.paneWarmConfirm = null
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: 'tw-context' }, ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const Svg = e.surface === 'desktop' && 'Svg' in ui ? ui.Svg : undefined
    const isDesktop = e.surface === 'desktop' && 'Svg' in ui
    return renderContextPane(Box, Text, Button, Svg, isDesktop, e.props.placement, s, {
      toggleTurns: () => {
        s.paneCtxShowTurns = !s.paneCtxShowTurns
        try { $.ui.invalidate('ui.render') } catch {}
      },
      close: () => $.ui.close({ id: 'tw-context' }),
    })
  })

  on('ui.render', { component: 'Pane', requestId: 'tw-background' }, ($, e) => {
    if (s.paneBgOpen && !s.bgTicker) scheduleBgTick($, s, s.clearGen)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const isDesktop = e.surface === 'desktop' && 'Svg' in ui
    return renderBackgroundPane(Box, Text, Button, isDesktop, e.props.placement, s, {
      toggleFinished: () => {
        s.paneBgShowFinished = !s.paneBgShowFinished
        try { $.ui.invalidate('ui.render') } catch {}
      },
      toggleItem: id => {
        s.paneBgExpandedId = s.paneBgExpandedId === id ? null : id
        try { $.ui.invalidate('ui.render') } catch {}
      },
      close: () => {
        s.paneBgOpen = false
        stopBgTicker(s)
        return $.ui.close({ id: 'tw-background' })
      },
    })
  })

  on('ui.render', { component: 'Pane', requestId: 'tw-cache' }, ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const Select = e.surface !== 'mobile' && 'Select' in ui && typeof ui.Select === 'function' ? ui.Select : undefined
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    // The shared tail of both Band layout controls: the override and repaint land
    // immediately, while persistence runs one store write at a time in selection
    // order, requires a confirmed nonempty SID, and only cleans up keys this
    // write actually landed. Each write carries the whole {v, row1, row2} payload
    // snapshotted at selection, so a row2 change transports the standing row1
    // override and vice versa — the two controls can never clobber each other —
    // and the retired layout key is never written.
    const persistBand = (gen: number, seq: number, capturedSid: string, nextOverride: BandOverride) =>
      async (): Promise<void> => {
        let targetSid = capturedSid || s.sid
        if (!targetSid) {
          try { targetSid = await $.session.id() } catch {}
          if (s.clearGen !== gen) return
        }
        if (!targetSid) return
        const key = bandKey(targetSid)
        if (s.clearGen !== gen || s.layoutSeq !== seq) return
        let wrote = false
        try {
          if (nextOverride.row1 === null && nextOverride.row2 === 'auto') {
            await $.store.delete(key)
          } else {
            await $.store.set(key, { v: BAND_STORE_VERSION, row1: nextOverride.row1, row2: nextOverride.row2 })
            wrote = true
          }
        } catch {
          return
        }
        if (s.clearGen !== gen) {
          if (wrote) {
            try { await $.store.delete(key) } catch {}
          }
          return
        }
      }
    // The shared Row 1 visibility tail: a now-hidden Row 1 invalidates any env
    // read in flight (bumping envSeq so a stale answer cannot land on the band)
    // and a shown one refreshes the environment under the same clearGen guard
    // before repainting.
    const bandEnvTransition = (gen: number, wasShown: boolean) => {
      const nowShown = row1Visible(effectiveRow1(s, row1Env))
      if (!nowShown) {
        s.envSeq += 1
        s.envLoaded = false
      }
      try { $.ui.invalidate('ui.render') } catch {}
      return nowShown && (!wasShown || !s.envLoaded)
        ? (async () => {
            await refreshEnv($, s, '')
            if (s.clearGen !== gen || !row1Visible(effectiveRow1(s, row1Env))) return
            try { $.ui.invalidate('ui.render') } catch {}
          })()
        : Promise.resolve()
    }
    return renderCachePane(Box, Text, Button, Select, Svg, e.props.placement, s, {
      row1Pref: row1Env,
      row2Pref,
      selectRow1: async pref => {
        const gen = s.clearGen
        const seq = ++s.layoutSeq
        const capturedSid = s.sid
        const wasShown = row1Visible(effectiveRow1(s, row1Env))
        // The control speaks the Row 1 vocabulary only and always writes an
        // explicit override (the pane never produces row1: null); Row 2's slot
        // rides along from the standing override, never clobbered.
        const nextOverride: BandOverride = {
          row1: pref,
          row2: s.bandOverride?.row2 ?? 'auto',
        }
        s.bandOverride = nextOverride
        const envPromise = bandEnvTransition(gen, wasShown)
        const persist = persistBand(gen, seq, capturedSid, nextOverride)
        const persisted = layoutQueue.tail.then(persist, persist)
        layoutQueue.tail = persisted
        await Promise.all([persisted, envPromise])
      },
      selectRow2: async pref => {
        const gen = s.clearGen
        const seq = ++s.layoutSeq
        const capturedSid = s.sid
        const wasShown = row1Visible(effectiveRow1(s, row1Env))
        // The control speaks the Row 2 vocabulary only ('auto' clears the
        // override); Row 1's slot rides along from the standing override, never
        // clobbered.
        const nextOverride: BandOverride = {
          row1: s.bandOverride?.row1 ?? null,
          row2: pref === 'windows' || pref === 'macos' ? pref : 'auto',
        }
        s.bandOverride = nextOverride.row1 === null && nextOverride.row2 === 'auto' ? null : nextOverride
        const envPromise = bandEnvTransition(gen, wasShown)
        const persist = persistBand(gen, seq, capturedSid, nextOverride)
        const persisted = layoutQueue.tail.then(persist, persist)
        layoutQueue.tail = persisted
        await Promise.all([persisted, envPromise])
      },
      report: async () => {
        const gen = s.clearGen
        const now = await $.clock.now()
        if (s.clearGen !== gen) return
        s.now = now
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        s.paneCacheOutput = card(s, now, await liveSurfaces($))
        try { $.ui.invalidate('ui.render') } catch {}
      },
      diagnostic: async () => {
        const gen = s.clearGen
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        const out = await refresh($, s)
        if (s.clearGen !== gen) return
        s.paneCacheOutput = out
        try { $.ui.invalidate('ui.render') } catch {}
      },
      selectWindow: ms => {
        s.paneWarmWindowMs = ms
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        try { $.ui.invalidate('ui.render') } catch {}
      },
      reviewWarm: () => {
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = { id: s.paneWarmReviewSeq, windowMs: s.paneWarmWindowMs, clearGen: s.clearGen }
        s.paneCacheOutput = ''
        try { $.ui.invalidate('ui.render') } catch {}
      },
      confirmWarm: async token => {
        const active = s.paneWarmConfirm
        if (
          token == null ||
          active == null ||
          token.id !== active.id ||
          token.windowMs !== active.windowMs ||
          token.clearGen !== active.clearGen ||
          token.clearGen !== s.clearGen ||
          token.windowMs !== s.paneWarmWindowMs
        ) {
          s.paneCacheOutput = 'Confirmation expired or canceled. Review warming again before arming.'
          try { $.ui.invalidate('ui.render') } catch {}
          return
        }
        s.paneWarmConfirm = null
        s.paneCacheOutput = await armFromPane($, s, token.windowMs, token.clearGen)
        try { $.ui.invalidate('ui.render') } catch {}
      },
      cancelWarm: () => {
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        s.paneCacheOutput = 'Canceled. Warming was not armed.'
        try { $.ui.invalidate('ui.render') } catch {}
      },
      stopWarm: async () => {
        const gen = s.clearGen
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        await stop($, s, null)
        if (s.clearGen !== gen) return
        s.paneCacheOutput = 'keepwarm is off'
        try { $.ui.invalidate('ui.render') } catch {}
      },
      close: () => {
        s.paneWarmReviewSeq += 1
        s.paneWarmConfirm = null
        return $.ui.close({ id: 'tw-cache' })
      },
    })
  })

  // When a /clear runs, session.end fires with reason 'clear'. Reset the session's
  // counters, disarm warming, and immediately publish so the line reflects the clean slate.
  on('session.end', async ($, e, next) => {
    // Whatever the reason, this session's warming and live ticker are over: revoke any
    // arm awaiting a write, pending pane opens, and any scheduled Background ticker.
    s.sessionGen += 1
    s.warmGen += 1
    s.deadline = 0
    disarm(s)
    s.paneBgOpen = false
    stopBgTicker(s)
    const r = await next(e)
    if (e.reason === 'clear') {
      const prevSid = s.sid
      resetForClear(s)
      if (prevSid) {
        try { await $.store.delete(`${KEY_DEADLINE}:${prevSid}`) } catch {}
        try { await $.store.delete(`${KEY_EVERY}:${prevSid}`) } catch {}
        try { await $.store.delete(bandKey(prevSid)) } catch {}
        try { await $.store.delete(layoutKey(prevSid)) } catch {}
      }
      const clearGen = s.clearGen
      let nextSid = ''
      try { nextSid = await $.session.id() } catch {}
      if (s.clearGen === clearGen) {
        s.sid = nextSid
        if (row1Visible(effectiveRow1(s, row1Env))) {
          await refreshEnv($, s, '')
        } else {
          s.envLoaded = false
        }
        await refreshAgents($, s)
        await publish($, s)
      }
    }
    return r
  })

  on('command.run', { command: 'tw-keepwarm' }, async ($, e, next) => {
    if (!claimed.has(e.command)) return next(e)
    const gen = s.clearGen
    const wg = s.warmGen
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (words[0] === 'off') {
      await stop($, s, null)
      return { text: 'keepwarm is off' }
    }
    const now = await $.clock.now()
    if (s.clearGen !== gen) return { text: 'keepwarm canceled by /clear' }
    const canceled = () => s.clearGen !== gen ? 'keepwarm canceled by /clear' : 'keepwarm was turned off before it started'
    if (words[0] === 'always') {
      if (s.warmGen !== wg) return { text: canceled() }
      // Kept for parity with the Original Mod, but nothing arms itself here:
      // `always` only pre-arms this session, it is not remembered across them.
      const armed = await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS, gen, wg)
      return { text: armed ? `keepwarm on for ${fmtDuration(DEFAULT_WINDOW_MS)} this session. This mod never re-arms itself at session start, so run /tw-keepwarm again in a new session.` : canceled() }
    }
    if (!words.length) {
      if (s.warmGen !== wg) return { text: canceled() }
      const armed = await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS, gen, wg)
      return { text: armed ? armedText(s, now, DEFAULT_WINDOW_MS) : canceled() }
    }
    if (words[0] !== 'status') {
      const window = parseDuration(words[0] ?? '')
      if (window == null) return { text: 'keepwarm takes a window such as 6h or 90m, or always, off, or status' }
      let every = PING_AFTER_MS
      if (words[1] === 'every') {
        const period = parseDuration(words[2] ?? '')
        if (period == null || period < MIN_PING_MS) return { text: 'every takes a period of at least 1m' }
        every = period
      }
      if (s.warmGen !== wg) return { text: canceled() }
      const armed = await startWindow($, s, window, every, gen, wg)
      return { text: armed ? armedText(s, now, window) : canceled() }
    }
    return { text: s.deadline || s.stopped ? statusText(s, now) : 'keepwarm is off' }
  })

  on('command.run', { command: 'tw-cache-tax' }, async ($, e, next) => {
    if (!claimed.has(e.command)) return next(e)
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'guard') {
      return { text: 'guard is warn only. This mod shows the cold price and sends your prompt anyway; it never drops one.' }
    }
    return { text: card(s, now, await liveSurfaces($)) }
  })

  on('command.run', { command: 'tw-cache-tax-diagnostic' }, async ($, e, next) => {
    if (!claimed.has(e.command)) return next(e)
    return { text: await refresh($, s) }
  })

  on('ui.render', { component: 'CommandOutput', props: { command: 'compact' } }, ($, e, next) => {
    const gen = s.clearGen
    if (!e.props.isErrored && !s.seenCompactOutputs.includes(e.requestId)) {
      s.seenCompactOutputs = [...s.seenCompactOutputs.slice(-19), e.requestId]
      $.clock.after(0, () => {
        if (s.clearGen !== gen) return
        void syncContextAfterCompact($, s, syncQueue, 'manual', gen, true)
      })
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    try {
      if (!e.changed.includes('context') && !e.changed.includes('cost')) return r
      const measuredTokens = typeof e.context.tokens === 'number' && e.context.tokens > 0 ? e.context.tokens : null
      if (measuredTokens != null && measuredTokens === s.ctx) return r
      await syncContextAfterCompact($, s, syncQueue, s.compactCommandActive ? 'manual' : 'auto', gen, measuredTokens == null)
    } catch {}
    return r
  })

  on('command.run', { command: 'compact' }, async ($, e, next) => {
    const gen = s.clearGen
    s.compactCommandActive = true
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } finally {
      if (s.clearGen === gen) s.compactCommandActive = false
    }
    if (s.clearGen !== gen) return r
    try {
      const compacted = await syncContextAfterCompact($, s, syncQueue, 'manual', gen, true)
      if (!compacted && s.clearGen === gen) {
        const baselineCtx = s.ctx
        const turnsAtRun = s.turns
        const recheck = () => {
          if (s.clearGen !== gen || s.turns !== turnsAtRun || s.ctx < baselineCtx) return
          void syncContextAfterCompact($, s, syncQueue, 'manual', gen, true)
        }
        $.clock.after(400, recheck)
        $.clock.after(1500, recheck)
      }
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    const gen = s.clearGen
    if (e.origin.kind === 'task-notification' && typeof e.text === 'string') {
      const notes = extractTaskNotifications(e.text)
      if (notes.length) {
        const now = await $.clock.now()
        if (s.clearGen !== gen) return next(e)
        const bgIds = new Set(s.bgTasks.map(t => t.id))
        finishBgTasks(s, notes, now)
        finishAgentLaunches(s, notes, now, { excludeIds: bgIds })
        try { $.ui.invalidate('ui.render') } catch {}
      }
      await refreshAgents($, s)
      if (s.clearGen !== gen) return next(e)
    }
    const isCompactCmd = typeof e.text === 'string' && /^\s*\/compact(?:\s|$)/i.test(e.text)
    if (isCompactCmd) {
      s.compactCommandActive = true
      let r: Awaited<ReturnType<typeof next>>
      try {
        r = await next(e)
      } finally {
        if (s.clearGen === gen) s.compactCommandActive = false
      }
      if (s.clearGen !== gen) return r
      try {
        const compacted = await syncContextAfterCompact($, s, syncQueue, 'manual', gen, true)
        if (!compacted && s.clearGen === gen) {
          const baselineCtx = s.ctx
          const turnsAtRun = s.turns
          const recheck = () => {
            if (s.clearGen !== gen || s.turns !== turnsAtRun || s.ctx < baselineCtx) return
            void syncContextAfterCompact($, s, syncQueue, 'manual', gen, true)
          }
          $.clock.after(400, recheck)
          $.clock.after(1500, recheck)
        }
      } catch {}
      return r
    }
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    if (e.origin.kind !== 'task-notification') {
      s.turnAgentIds = []
      s.turnShellIds = []
      s.turnPreviewIds = []
      try { $.ui.invalidate('ui.render') } catch {}
    }
    await syncContextAfterCompact($, s, syncQueue, 'auto', gen, false, false, true)
    if (s.clearGen !== gen) return next(e)
    const now = await $.clock.now()
    if (s.clearGen !== gen) return next(e)
    if (isCold(s, now) && s.ctx >= BIG_TOKENS) {
      // Warn only: the prompt always goes through, whatever the guard says. The
      // warning is a notice on the status line, not a transcript line, and it
      // stays up while the turn it belongs to runs.
      s.notice = `${guardText(s, now)} · sending`
      s.coldWritePending = true
    }
    // The surface may still have been attaching when session start painted, so
    // repaint here: by the first prompt the slot is certainly live.
    await publish($, s)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const gen = s.clearGen
    if (!e.agentId) {
      const prevLive = s.lastLiveTokens
      const stepStart = await $.clock.now()
      if (s.clearGen !== gen) return yield* next(e)
      s.lastRequestAt = stepStart
      // The engine numbers a turn's steps from 0, so the highest index seen is one
      // less than the calls the turn has made.
      s.steps = Math.max(s.steps, e.index + 1)
      const res = yield* next(e)
      if (s.clearGen !== gen) return res
      const stepEnd = await $.clock.now()
      if (s.clearGen !== gen) return res
      s.now = stepEnd
      const stepDuration = Math.max(1, stepEnd - stepStart)
      const outTokens = res?.usage?.output_tokens ?? 0
      s.accumStepsOut += outTokens
      s.accumStepsDurationMs += stepDuration
      if (res?.usage) {
        const stepCtx = res.usage.input_tokens + res.usage.cache_read_input_tokens + res.usage.cache_creation_input_tokens
        let liveNum: number | null = null
        try {
          const live = (await $.session.usage()).context.tokens
          if (s.clearGen !== gen) return res
          if (typeof live === 'number' && live > 0) liveNum = live
        } catch {}
        const multiResponseStep = Boolean(res.serverToolUses && res.serverToolUses.length > 0)
          || (liveNum != null && liveNum > 20000 && stepCtx >= 1.8 * liveNum)
        if (liveNum != null && liveNum !== prevLive) {
          s.lastLiveTokens = liveNum
          s.ctx = liveNum
          s.percent = s.window > 0 ? Math.round((liveNum / s.window) * 100) : 0
        } else if (stepCtx > 0 && !multiResponseStep) {
          s.ctx = stepCtx
          s.percent = s.window > 0 ? Math.round((stepCtx / s.window) * 100) : 0
        } else {
          await refreshWindow($, s, false, false, gen, true)
          if (s.clearGen !== gen) return res
        }
        if (res.usage.model) s.lastModel = res.usage.model
        try { $.ui.invalidate('ui.render') } catch {}
      }
      return res
    }
    const res = yield* next(e)
    if (s.clearGen === gen && e.agentId && res?.usage?.model) {
      recordAgentModel(s, e.agentId, res.usage.model)
    }
    return res
  })

  on('turn.complete', async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    if (e.agentId) {
      if (e.usage?.model) recordAgentModel(s, e.agentId, e.usage.model)
      return r
    }
    s.turnCompleteSeq += 1
    const now = await $.clock.now()
    if (s.clearGen !== gen) return r
    // A sleeping host may deliver this turn before the expired window's timer.
    if (s.deadline && now >= s.deadline) await stop($, s, null)
    if (s.clearGen !== gen) return r
    // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
    if (now - s.lastRequestAt > e.durationMs) s.lastRequestAt = now
    const u = e.usage
    // The notice this turn raises, if any. It is set after the clear below, so a
    // cold write — a call to action — outlives its own turn by one, unlike the
    // notice from the prompt or the resume it supersedes.
    let notice: string | null = null
    if (u) {
      // Commit call count and generation speed only alongside measured turn usage so
      // a usage-less completion never pairs new calls with the previous turn's cache.
      s.calls = Math.max(1, s.steps)
      if (s.accumStepsDurationMs > 0 && s.accumStepsOut > 0) {
        s.turnOut = s.accumStepsOut
        s.turnDurationMs = s.accumStepsDurationMs
        s.speedToksPerSec = Math.round((s.turnOut / (s.turnDurationMs / 1000)) * 10) / 10
      } else {
        s.turnOut = 0
        s.turnDurationMs = 0
        s.speedToksPerSec = null
      }
      if (u.model) s.lastModel = u.model
      const prev = s.lastCompletedCtx
      // A turn's usage is its responses summed, so a ten-step turn reports ten
      // reads of the context. The live window is the engine's figure; the sum
      // is only the fallback for a host that reports no tokens.
      const write = u.cache_creation_input_tokens
      const turnPrompt = u.input_tokens + u.cache_read_input_tokens + write
      // ONE authoritative occupancy reading, taken before anything is derived from
      // it — the compaction inference, the cycle delta, the history point, the cold
      // write exemption. The turn's summed usage is never occupancy: it is only
      // cache telemetry. With no live tokens the engine's own full reading answers;
      // only a one-call turn, whose sum is a single prompt, may stand in when even
      // that is not there.
      const live = (await $.session.usage()).context.tokens
      if (s.clearGen !== gen) return r
      if (typeof live === 'number' && live > 0) {
        s.lastLiveTokens = live
        s.ctx = live
        s.ctxSource = 'live'
      } else {
        const reading = await refreshWindow($, s, false, true, gen)
        if (s.clearGen !== gen) return r
        const got = reading != null && (reading.liveTokens != null || reading.bdTokens != null)
        if (!got && s.calls <= 1 && turnPrompt > 0) {
          s.ctx = turnPrompt
          s.ctxSource = 'live'
        }
      }
      // A compaction between turns is the one thing that shrinks the context
      // by half or more — a completed turn only ever grows it. Detected here
      // rather than on the compact event itself, because the desktop's
      // first-party security plugin may send that event on past this plugin's
      // tier, while this hook is the one every surface already paints through.
      const msgInfo = await refreshCycleDrivers($, s, gen, true)
      if (s.clearGen !== gen) return r
      const wasManualCompact = s.compactedPending
      const inferredCompact = !wasManualCompact && ((prev > 20000 && s.ctx > 0 && s.ctx < 0.5 * prev) || (msgInfo.shrank && prev > 0 && s.ctx < prev))
      const compacted = wasManualCompact || inferredCompact
      s.compactedPending = false
      // What the cache actually served this turn — the honest "warmed" figure,
      // as against the context size, which is only what it could be holding. The
      // running total is accumulated here rather than derived from the history,
      // which keeps only the last twelve readings and would undercount a long
      // session.
      s.lastRead = u.cache_read_input_tokens
      // The turn's whole prompt: the three input fields are disjoint slices of one
      // prompt, so their sum is what the cache was offered. Read against it, the
      // served tokens are the turn's hit rate.
      s.lastPrompt = turnPrompt
      s.readSession += u.cache_read_input_tokens
      s.promptSession += turnPrompt
      s.inputSession += u.input_tokens
      s.outputSession += u.output_tokens
      s.writeSession += write
      s.turns += 1
      if (inferredCompact) {
        const saved = Math.max(0, prev - s.ctx)
        s.cycleNumber += 1
        s.cycleStartCtx = s.ctx
        s.cycleTurns = 1
        s.cycleCompactionKind = 'inferred'
        s.cycleSavedTokens = saved
        if (!msgInfo.shrank) {
          s.cycleDrivers = msgInfo.lastTurnDrivers
          s.cycleBoundaryWindow = msgInfo.beforeLastTurnWindow
          s.cycleBoundaryUnknown = msgInfo.lastTurnStart === 0 || msgInfo.beforeLastTurnWindow.length === 0
          s.cycleDriversPartial = msgInfo.saturated || s.cycleBoundaryUnknown
          s.cycleStartMsgCount = msgInfo.lastTurnStart
        }
        s.recentTurns = [
          { label: `T${s.turns}`, deltaCtx: 0, hitPct: hitPct(u.cache_read_input_tokens, turnPrompt) || '0%', topDriver: msgInfo.topDriver },
          { label: 'Compact', deltaCtx: -saved, hitPct: '—', topDriver: 'Inferred drop', isCompaction: true },
          ...s.recentTurns,
        ].slice(0, 6)
      } else {
        if (s.cycleStartCtx === 0 && s.cycleTurns === 0 && prev > 0) s.cycleStartCtx = prev
        const turnBase = wasManualCompact ? s.cycleStartCtx : prev
        const deltaCtx = turnBase > 0 ? s.ctx - turnBase : s.ctx
        s.cycleTurns += 1
        s.recentTurns = [
          { label: `T${s.turns}`, deltaCtx, hitPct: hitPct(u.cache_read_input_tokens, turnPrompt) || '0%', topDriver: msgInfo.topDriver },
          ...s.recentTurns,
        ].slice(0, 6)
      }
      // A compaction's first turn rewrites the whole new context by design:
      // that write is neither a miss to record nor a warning to raise.
      const full = prev > 20000 && write >= 0.5 * prev
      if (!compacted && (full || s.coldWritePending) && write > 0) {
        const rates = ratesFor(s.lastModel)
        const usd = rates ? write * rates.cacheWrite / 1e6 : null
        s.misses.push({ at: now, tokens: write, usd })
        // No warming is armed here: a cold write is recorded and reported, never
        // answered with spending. /tw-keepwarm is the only thing that arms a window.
        notice = `cold write ${fmtTok(write)}${usd == null ? '' : ` · ${fmtUsd(usd)}`} · unarmed`
      }
    }
    s.steps = 0
    s.accumStepsOut = 0
    s.accumStepsDurationMs = 0
    s.coldWritePending = false
    s.stopped = null
    // A notice is a one-shot too: it stays up while the turn it belongs to runs,
    // and the ordinary readout returns once that turn is over. Cleared here, at the
    // end of the turn, before the paints below; the cold write this turn raised is
    // the one thing set after the clear, so it stays until the next turn.
    s.notice = null
    if (notice) s.notice = notice
    // The window, threshold and free space are refreshed here, but the occupancy the
    // turn's figures were derived from is pinned: a second reading must not move
    // the runway out from under the delta and history point already drawn from it.
    const pinnedCtx = s.ctx
    const pinnedSource = s.ctxSource
    await refreshWindow($, s, false, !u, gen)
    if (s.clearGen !== gen) return r
    if (u && s.ctx !== pinnedCtx) {
      s.ctx = pinnedCtx
      s.ctxSource = pinnedSource
      if (s.window > 0) s.percent = Math.round((pinnedCtx / s.window) * 100)
    }
    s.lastCompletedCtx = s.ctx
    // The band's history: one reading per completed turn, oldest first.
    if (u) {
      s.history.push(s.ctx)
      if (s.history.length > HISTORY) s.history = s.history.slice(-HISTORY)
    }
    // Before arm(): its paint, armed or not, is what redraws the band with the new values.
    if (row1Visible(effectiveRow1(s, row1Env))) {
      await refreshEnv($, s, '')
    } else {
      s.envLoaded = false
    }
    if (s.clearGen !== gen) return r
    await reconcileBgTasks($, s)
    await refreshAgents($, s)
    if (s.paneBgVisited) await refreshTaskHistory($, s)
    if (s.clearGen !== gen) return r
    scheduleBgTick($, s, gen)
    await arm($, s, gen)
    if (!s.deadline && s.clearGen === gen) await publish($, s)
    return r
  })

  on('agent.spawn', async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    try {
      if ('agentId' in r && typeof r.agentId === 'string' && r.agentId) {
        pushUnique(s.turnAgentIds, r.agentId)
        if (s.agentStartTimes[r.agentId] === undefined) {
          try {
            const t = await $.clock.now()
            if (s.clearGen === gen) setBoundedRecord(s.agentStartTimes, r.agentId, t)
          } catch {}
        }
        if ('model' in r && typeof r.model === 'string' && r.model) {
          recordAgentModel(s, r.agentId, r.model)
        }
      }
      if (await refreshAgents($, s) && s.clearGen === gen) {
        scheduleBgTick($, s, gen)
      }
      if (s.clearGen === gen) $.ui.invalidate('ui.render')
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const gen = s.clearGen
    const startedAt = await $.clock.now()
    if (s.clearGen !== gen) return next(e)
    const parentAgentId = typeof e.agentId === 'string' && e.agentId ? e.agentId : ''
    const input = record(e)
    const desc = typeof input?.description === 'string' ? input.description.trim() : ''
    const subType = typeof input?.subagent_type === 'string' ? input.subagent_type.trim() : ''
    const label = desc || subType || 'Subagent'
    if (!parentAgentId) {
      s.inFlightTasks = [...s.inFlightTasks.filter(t => t.id !== e.tool_use_id), {
        id: e.tool_use_id, kind: 'Agent', label, detail: subType || undefined, startedAt,
      }]
      if (s.paneBgOpen) scheduleBgTick($, s, gen)
      try { $.ui.invalidate('ui.render') } catch {}
    }
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } finally {
      if (!parentAgentId && s.clearGen === gen) s.inFlightTasks = s.inFlightTasks.filter(t => t.id !== e.tool_use_id)
    }
    if (s.clearGen !== gen) return r
    try {
      const endedAt = await $.clock.now()
      if (s.clearGen !== gen) return r
      if (!('deny' in r && r.deny !== undefined)) {
        const res = record(r.result)
        const isBg = input?.run_in_background === true || res?.status === 'async_launched' || res?.status === 'remote_launched'
        const agentId = typeof res?.agentId === 'string' ? res.agentId : ''
        if (agentId) {
          pushUnique(s.turnAgentIds, agentId)
          if (s.agentStartTimes[agentId] === undefined) s.agentStartTimes[agentId] = startedAt
        }
        else if (!parentAgentId && s.agentsList.length === 0) pushUnique(s.turnAgentIds, e.tool_use_id)
        const meta = resolvedAgentMeta(res, input, agentId ? s.agentModels[agentId] : undefined)
        if (agentId && meta.model) recordAgentModel(s, agentId, meta.model)
        if (isBg && agentId) {
          // Remember the card metadata now: the terminal task-notification is
          // this launch's only completion signal, and by then the roster may no
          // longer name it.
          setBoundedRecord(s.agentLaunches, agentId, {
            label,
            agentType: meta.agentType,
            model: meta.model,
            startedAt,
          })
        }
        if (!isBg) {
          const durationMs = typeof res?.totalDurationMs === 'number' ? res.totalDurationMs : Math.max(0, endedAt - startedAt)
          const finished: FinishedTask = {
            id: agentId || e.tool_use_id,
            kind: 'Agent',
            label,
            agentType: meta.agentType,
            model: meta.model,
            detail: agentId ? `id ${agentId}` : undefined,
            status: 'isError' in r && r.isError ? 'failed' : 'completed',
            durationMs,
          }
          if (parentAgentId) recordAgentChildTask(s, parentAgentId, finished)
          else recordLiveFinished(s, finished)
        }
      }
      if (await refreshAgents($, s) && s.clearGen === gen) {
        scheduleBgTick($, s, gen)
      }
      if (s.clearGen === gen) $.ui.invalidate('ui.render')
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const gen = s.clearGen
    const startedAt = await $.clock.now()
    if (s.clearGen !== gen) return next(e)
    const parentAgentId = typeof e.agentId === 'string' && e.agentId ? e.agentId : ''
    const input = record(e)
    const cmd = typeof input?.command === 'string' ? firstLine(input.command) : ''
    const desc = typeof input?.description === 'string' ? input.description.trim() : ''
    const label = desc || cmd || 'Shell'
    const detail = cmd && cmd !== label ? cmd : undefined
    if (!parentAgentId) {
      s.inFlightTasks = [...s.inFlightTasks.filter(t => t.id !== e.tool_use_id), {
        id: e.tool_use_id, kind: 'Bash', label, detail, startedAt,
      }]
      pushUnique(s.turnShellIds, e.tool_use_id)
      if (s.paneBgOpen) scheduleBgTick($, s, gen)
      try { $.ui.invalidate('ui.render') } catch {}
    }
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } finally {
      if (!parentAgentId && s.clearGen === gen) s.inFlightTasks = s.inFlightTasks.filter(t => t.id !== e.tool_use_id)
    }
    if (s.clearGen !== gen) return r
    try {
      if ('deny' in r && r.deny !== undefined) {
        if (!parentAgentId) {
          s.turnShellIds = s.turnShellIds.filter(id => id !== e.tool_use_id)
          scheduleBgTick($, s, gen)
          $.ui.invalidate('ui.render')
        }
        return r
      }
      const endedAt = await $.clock.now()
      if (s.clearGen !== gen) return r
      const res = record(r.result)
      const id = !('isError' in r && r.isError) && typeof res?.backgroundTaskId === 'string' ? res.backgroundTaskId : ''
      if (parentAgentId) {
        recordAgentChildTask(s, parentAgentId, {
          id: id || e.tool_use_id,
          kind: 'Bash',
          label,
          detail,
          status: 'isError' in r && r.isError ? 'failed' : 'completed',
          durationMs: Math.max(0, endedAt - startedAt),
        })
        if (s.paneBgOpen) $.ui.invalidate('ui.render')
        return r
      }
      if (id) {
        if (!s.bgTasks.some(t => t.id === id)) {
          s.bgTasks.push({ id, kind: 'Bash', label, detail, startedAt })
        }
      } else {
        recordLiveFinished(s, {
          id: e.tool_use_id,
          kind: 'Bash',
          label,
          detail,
          status: 'isError' in r && r.isError ? 'failed' : 'completed',
          durationMs: Math.max(0, endedAt - startedAt),
        })
      }
      scheduleBgTick($, s, gen)
      $.ui.invalidate('ui.render')
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    const gen = s.clearGen
    const startedAt = await $.clock.now()
    if (s.clearGen !== gen) return next(e)
    const parentAgentId = typeof e.agentId === 'string' && e.agentId ? e.agentId : ''
    const input = record(e)
    const cmd = typeof input?.command === 'string' ? firstLine(input.command) : ''
    const desc = typeof input?.description === 'string' ? input.description.trim() : ''
    const label = desc || cmd || 'Monitor'
    const detail = cmd && cmd !== label ? cmd : undefined
    if (!parentAgentId) {
      s.inFlightTasks = [...s.inFlightTasks.filter(t => t.id !== e.tool_use_id), {
        id: e.tool_use_id, kind: 'Monitor', label, detail, startedAt,
      }]
      pushUnique(s.turnShellIds, e.tool_use_id)
      if (s.paneBgOpen) scheduleBgTick($, s, gen)
      try { $.ui.invalidate('ui.render') } catch {}
    }
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } finally {
      if (!parentAgentId && s.clearGen === gen) s.inFlightTasks = s.inFlightTasks.filter(t => t.id !== e.tool_use_id)
    }
    if (s.clearGen !== gen) return r
    try {
      if ('deny' in r && r.deny !== undefined) {
        if (!parentAgentId) {
          s.turnShellIds = s.turnShellIds.filter(id => id !== e.tool_use_id)
          scheduleBgTick($, s, gen)
          $.ui.invalidate('ui.render')
        }
        return r
      }
      const endedAt = await $.clock.now()
      if (s.clearGen !== gen) return r
      const res = record(r.result)
      const id = !('isError' in r && r.isError) && typeof res?.taskId === 'string' ? res.taskId : ''
      if (parentAgentId) {
        recordAgentChildTask(s, parentAgentId, {
          id: id || e.tool_use_id,
          kind: 'Monitor',
          label,
          detail,
          status: 'isError' in r && r.isError ? 'failed' : 'completed',
          durationMs: Math.max(0, endedAt - startedAt),
        })
        if (s.paneBgOpen) $.ui.invalidate('ui.render')
        return r
      }
      if (id) {
        if (!s.bgTasks.some(t => t.id === id)) {
          s.bgTasks.push({ id, kind: 'Monitor', label, detail, startedAt })
        }
      } else {
        recordLiveFinished(s, {
          id: e.tool_use_id,
          kind: 'Monitor',
          label,
          detail,
          status: 'isError' in r && r.isError ? 'failed' : 'completed',
          durationMs: Math.max(0, endedAt - startedAt),
        })
      }
      scheduleBgTick($, s, gen)
      $.ui.invalidate('ui.render')
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__Claude_Browser__preview_start' }, async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    try {
      if ('deny' in r && r.deny !== undefined) return r
      if ('isError' in r && r.isError) return r
      const resRec = record(r.result)
      if (resRec?.isError === true) return r
      const started = parsePreviewStart(r.result)
      if (started && !started.reused) {
        pushUnique(s.turnPreviewIds, started.id)
        $.ui.invalidate('ui.render')
      }
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__Claude_Browser__preview_stop' }, async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    try {
      if ('deny' in r && r.deny !== undefined) return r
      if ('isError' in r && r.isError) return r
      const resRec = record(r.result)
      if (resRec?.isError === true) return r
      const input = record(e)
      const sid = typeof input?.serverId === 'string' ? input.serverId : ''
      if (sid && s.turnPreviewIds.includes(sid)) {
        s.turnPreviewIds = s.turnPreviewIds.filter(id => id !== sid)
        $.ui.invalidate('ui.render')
      }
    } catch {}
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const gen = s.clearGen
    const r = await next(e)
    if (s.clearGen !== gen) return r
    try {
      if ('deny' in r && r.deny !== undefined) return r
      if ('isError' in r && r.isError) return r
      const res = record(r.result)
      if (!res) return r
      const input = record(e)
      const id = typeof res.task_id === 'string' ? res.task_id
        : typeof input?.task_id === 'string' ? input.task_id : ''
      if (id) {
        const now = await $.clock.now()
        if (s.clearGen !== gen) return r
        const bgIds = new Set(s.bgTasks.map(t => t.id))
        const bgStopped = finishBgTasks(s, [{ id, status: 'stopped' }], now)
        const agStopped = finishAgentLaunches(s, [{ id, status: 'stopped' }], now, { excludeIds: bgIds })
        if (bgStopped || agStopped) {
          scheduleBgTick($, s, gen)
          $.ui.invalidate('ui.render')
        }
      }
    } catch {}
    return r
  }).catch(($, e, next) => next(e))
}
