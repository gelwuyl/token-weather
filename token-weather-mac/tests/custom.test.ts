import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type {
  AgentInfo, CommandRunInput, CommandSpec, ContextCategory, ModelForkResult, On, PromptSubmitInput, RenderSurface,
  ContextWindowSource, ProcessRunInit, ProcessRunResult, SessionContextUsage, SessionMessage, SessionRepo, SessionStartInput, Settings, SettingsSource,
  TurnCompleteInput, TurnStepServerToolUse, TurnUsage, UiCopyResult,
} from 'claude-code'

import { RATES, costSlotText, fmtClock, fmtShare, fmtSignedUsd, fmtSpeed, hitPct, ratesFor, register, savedPct, sessionSlotText } from '../hooks/register'

tier('user')

const MIN = 60 * 1000
const HOUR = 60 * MIN
// The clock starts at a named local wall-clock — 1:00pm on 12 October 2026 — so
// the row's clock times, which the tests assert exactly, are the same in every
// zone: both the fixture's start and the mod's formatter read the host's local
// time, and a bare epoch would put a different clock in each.
const START = new Date(2026, 9, 12, 13, 0, 0).getTime()
const MODEL = 'claude-fable-5'
// A model with no RATES row: the explicit unknown-cost path.
const UNCONFIGURED = 'claude-no-such-model'
const WARM_PROMPT = 'Reply with the single word: warm'
// The namespace the Custom Mod owns; the Original Mod's bare keys must be ignored.
const DEADLINE_KEY = 'token-weather:deadline:S1'
// The idle footer: what the status line shows while nothing is armed. Before
// the first turn the engine has told this mod no context, and the line says so.
const NO_MODEL_FOOTER = 'unarmed · no context yet'
const IDLE_FOOTER = 'unarmed · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit'
// The line where the band is raised: the band carries the readout, so this slot
// carries the warming state and cumulative session cache totals.
const HINT_FOOTER = 'unarmed · session 200k, 99% hit'
const NO_CONTEXT_HINT_FOOTER = 'unarmed · no context yet'

// The band above the prompt is raised on `desktop` and `terminal` only, so the
// shared session is a `vscode` one: the status line is the fallback there, and
// the footer assertions below are about the status line. The band has its own
// session, and its own describe block.
const session: SessionStartInput = { surface: 'vscode', isInteractive: true, cwd: '/work' }
const bandSession: SessionStartInput = { surface: 'desktop', isInteractive: true, cwd: '/work' }

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 500, model: MODEL, ...over,
})

type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't' + ++turns, reason: 'answer', usage: usage(), ...over,
})

const run = (command: string, args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})

const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })

// A fired timer starts an async ping; drain microtasks so it settles before asserting.
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

// The model calls a turn makes, driven the way the engine's own loop drives them:
// one `turn.step` per call, its `index` the position in the turn from 0. The mod
// counts these, so a test that wants a multi-call turn has to make one — a turn
// that reports no step still made one call, which is the floor the mod applies.
const callStep = async ($: Engine, index: number, agentId?: string) => {
  for await (const _ of $.turn.step({ turnId: 't1', index, model: MODEL, messageCount: 1, ...(agentId ? { agentId } : {}) })) {
    // The step's chunks are the model's reply arriving; nothing here reads them.
  }
}

// 'unanswered' is this build's `nothing-to-fork` arm: the union has no null arm.
type ForkAnswer = 'unanswered' | { read: number; write: number; out?: number; input?: number }

// Plugin calls resolve fixture paths on the host; POSIX fixture roots acquire a
// drive and backslashes on Windows before reaching the test hooks, and Windows
// fixture paths acquire the POSIX cwd prefix on macOS.
const fixturePath = (path: string) =>
  path.replace(/^.*?(?=[A-Za-z]:[\\/])/, '').replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '')

// The world beneath the mod: its store, the engine's answers, and a fork that
// replies from a script so each test decides what the cache looked like.
function world(on: On, opts: {
  store?: Map<string, unknown>
  commands?: string[]
  live?: { tokens?: number }
  sid?: string | (() => string | Promise<string>)
  model?: string
  forks?: ForkAnswer[]
  settings?: Partial<Record<SettingsSource | 'merged', Settings>>
  /** The model's window, the plain `$.session.usage()` answer. */
  window?: number
  /** When set, `{ breakdown }` answers a compaction window of this size. */
  rawMax?: number
  /** When set, the breakdown reports these categories directly. */
  categories?: ContextCategory[]
  /** When set, the breakdown reports this total token count independently of context.tokens. */
  breakdownTotalTokens?: number | (() => number)
  /** Optional override for `breakdown: 'full'` totalTokens (or Error to simulate failure). */
  fullBreakdownTotalTokens?: number | (() => number) | Error
  /** When set, the breakdown carries a `free` row of this many tokens. */
  free?: number
  autocompactSource?: string
  /**
   * What the live `$.session.surfaces()` reports. Left out, it mirrors the one
   * surface `$.session.start` was handed, as the engine documents: the start
   * event's `e.surface` is `$.session.surfaces()[0]`. Give it to model a client
   * attaching after start — the roster the band's reach is read from.
   */
  /** Output tokens returned on each simulated turn.step call, if any. */
  stepOutputTokens?: number
  /** Full usage returned on each simulated turn.step call, if any. */
  stepUsage?: Partial<TurnUsage> | ((index: number) => Partial<TurnUsage> | null)
  /** Server tool uses returned on each simulated turn.step call, if any. */
  stepServerToolUses?: readonly TurnStepServerToolUse[] | ((index: number) => readonly TurnStepServerToolUse[] | undefined)
  surfaces?: readonly RenderSurface[]
  /**
   * The environment beneath the band, each answer call-recorded (see the returned
   * `roots`, `repos`, `reads`, `runs`, `copies`, `toasts`). An `Error` makes that
   * call reject, as the host's would; a left-out answer is the quiet default.
   *
   * `root`: what `$.session.root()` reports; default '/work', '' for none.
   */
  root?: string | Error | (() => string)
  /** `$.session.repo()` answer; default null, the authoritative "no repository here". */
  repo?: SessionRepo | null | Error | (() => SessionRepo | null | Promise<SessionRepo | null>)
  /** `$.fs.read` answers by path; a path left out rejects as a missing file would. */
  files?: Record<string, string | Error>
  /**
   * `$.process.run` answer per call; default exit 128 with nothing on stdout, the
   * shape `git` answers outside a repository. A returned object is filled out.
   */
  run?: (argv: readonly string[], init?: ProcessRunInit) => Partial<ProcessRunResult> | Error
  /** `$.ui.copy` answer; default a confirmed copy. */
  copy?: UiCopyResult | Error
  /** `$.agent.list()` answer; default `[]`. */
  agents?: AgentInfo[] | (() => AgentInfo[] | Promise<AgentInfo[]>)
  /** `$.session.messages()` answer; default `[]`. */
  messages?: SessionMessage[] | (() => SessionMessage[] | Promise<SessionMessage[]>)
  /** Records raw args passed to `$.session.messages(...)` to verify no unsupported options are sent. */
  messageArgs?: Array<unknown>
  /** Awaited before each `store.get` answers, so a test can hold startup reads across `/clear`. */
  beforeStoreGet?: (key: string) => Promise<void> | void
  /** Awaited before each `store.set` lands, so a test can hold one write while others run. */
  beforeStoreSet?: (key: string, value: unknown) => Promise<void> | void
} = {}) {
  const store = opts.store
  const sets: string[] = []
  const deletes: string[] = []
  if (store) {
    on('store.get', async ($, e) => { await opts.beforeStoreGet?.(e.key); return { value: store.get(e.key) } })
    on('store.set', async ($, e) => { await opts.beforeStoreSet?.(e.key, e.value); sets.push(e.key); store.set(e.key, e.value); return { value: undefined } })
    on('store.delete', ($, e) => { deletes.push(e.key); store.delete(e.key); return { value: undefined } })
    on('store.keys', () => ({ value: [...store.keys()] }))
  } else {
    mock.store(on, {})
  }
  const forks: string[] = []
  const status: Array<string | undefined> = []
  const invalidations: string[] = []
  const logs: string[] = []
  const entered: string[] = []
  const commands: CommandSpec[] = []
  const forkScript = opts.forks ?? []
  let startSurface: RenderSurface | null = null
  on('session.start', ($, e) => { startSurface = e.surface; return { cwd: e.cwd } })
  on('session.surfaces', () => ({ value: opts.surfaces ?? (startSurface ? [startSurface] : []) }))
  on('session.id', async () => ({ value: typeof opts.sid === 'function' ? await opts.sid() : (opts.sid ?? 'S1') }))
  on('session.model', () => ({ value: opts.model ?? MODEL }))
  const window = opts.window ?? 1000000
  const usageArgs: Array<{ breakdown?: string } | undefined> = []
  on('session.usage', ($, e) => {
    usageArgs.push(e)
    const tokens = opts.live?.tokens
    const context: SessionContextUsage = { window, tokens }
    // Only a call that asked for the breakdown is answered with one — that is what
    // makes the mod's own choice of `summary` visible to a test.
    if (e?.breakdown && opts.rawMax) {
      const rawBd = e.breakdown === 'full' && opts.fullBreakdownTotalTokens !== undefined
        ? opts.fullBreakdownTotalTokens
        : opts.breakdownTotalTokens
      if (rawBd instanceof Error) throw rawBd
      const bdTotal = typeof rawBd === 'function' ? rawBd() : rawBd
      context.breakdown = {
        gridRows: [],
        model: opts.model ?? MODEL,
        memoryFiles: [],
        mcpTools: [],
        agents: [],
        rawMaxTokens: opts.rawMax,
        maxTokens: opts.rawMax,
        autocompactSource: (opts.autocompactSource ?? 'settings') as ContextWindowSource,
        autoCompactThreshold: opts.rawMax - 20000,
        isAutoCompactEnabled: true,
        percentage: bdTotal ? (bdTotal / opts.rawMax) * 100 : (tokens ? (tokens / opts.rawMax) * 100 : 0),
        totalTokens: bdTotal ?? tokens ?? 0,
        categories: opts.categories ?? (opts.free == null ? [] : [{
          name: 'Free space', tokens: opts.free, color: 'inactive', isDeferred: false, kind: 'free' as const,
        }]),
        apiUsage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }
    }
    return { value: { startedAt: START, context, rateLimits: [] } }
  })
  on('settings.read', ($, e) => ({ value: opts.settings?.[e.source ?? 'merged'] ?? {} }))
  on('command.register', ($, e) => { commands.push(e); return { value: { command: e.name } } })
  on('command.list', () => ({ value: (opts.commands ?? []).map(name => ({ name, description: '', source: 'plugin' as const })) }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  // `turn.step` streams, so the bottom of its chain is a generator returning the
  // step's result. The mod counts the steps and reads nothing else here, so this
  // answers with an empty response of the shape the engine declares.
  on('turn.step', async function* ($, e) {
    const custom = typeof opts.stepUsage === 'function' ? opts.stepUsage(e.index) : opts.stepUsage
    const serverToolUses = typeof opts.stepServerToolUses === 'function' ? opts.stepServerToolUses(e.index) : opts.stepServerToolUses
    if (custom === null) {
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], ...(serverToolUses ? { serverToolUses } : {}), stopReason: 'end_turn' as const, usage: null }
    }
    if (custom) {
      return {
        turnId: e.turnId, index: e.index, answer: '', toolUses: [], ...(serverToolUses ? { serverToolUses } : {}), stopReason: 'end_turn' as const,
        usage: { model: MODEL, input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...custom },
      }
    }
    const out = opts.stepOutputTokens ?? 0
    const usage = out > 0 ? { model: MODEL, input_tokens: 2, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } : null
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], ...(serverToolUses ? { serverToolUses } : {}), stopReason: 'end_turn' as const, usage }
  })
  on('prompt.submit', ($, e) => { entered.push(e.text); return { text: e.text } })
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
  // The band is a tree the engine caches until a plugin invalidates it, so a paint
  // the person cannot see refreshed is a paint that never called this.
  on('ui.invalidate', ($, e, next) => { invalidations.push(e.event); return next(e) })
  // The band's element table, as a surface would hand it back: plain objects, so a
  // test can read a tree's colours and children without a painter.
  // Nothing mocks `ui.resolve` or `ui.render`: `$.ui.mount` supplies the surface's
  // own element table, which validates every tree the plugins return. A table
  // stubbed by hand would accept props the real one refuses.
  on('model.fork', ($, e) => {
    forks.push(e.prompt)
    const a = forkScript.shift()
    if (a === undefined || a === 'unanswered') return { value: { isAnswered: false, reason: 'nothing-to-fork' } as ModelForkResult }
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: a.input ?? 2, output_tokens: a.out ?? 1, cache_read_input_tokens: a.read, cache_creation_input_tokens: a.write } }
    return { value }
  })
  // The environment row's inputs. Every call is recorded so a test can say what the
  // mod asked, in order, and each answer is scripted per test above.
  const roots: number[] = []
  const repos: number[] = []
  const reads: string[] = []
  const runs: Array<{ argv: readonly string[]; cwd?: string }> = []
  const copies: Array<{ text: string; surface?: RenderSurface }> = []
  const toasts: Array<{ text: string; timeoutMs?: number }> = []
  const openedPanes: Array<{ id: string; title?: string }> = []
  const closedPanes: string[] = []
  on('session.root', () => {
    roots.push(roots.length)
    if (opts.root instanceof Error) throw opts.root
    return { value: typeof opts.root === 'function' ? opts.root() : (opts.root ?? '/work') }
  })
  on('session.repo', async () => {
    repos.push(repos.length)
    if (opts.repo instanceof Error) throw opts.repo
    const value = typeof opts.repo === 'function' ? await opts.repo() : (opts.repo ?? null)
    return { value }
  })
  on('agent.list', async () => ({ value: (typeof opts.agents === 'function' ? await opts.agents() : opts.agents) ?? [] }))
  on('session.messages', async ($, e) => {
    opts.messageArgs?.push(e)
    const list = (typeof opts.messages === 'function' ? await opts.messages() : opts.messages) ?? []
    return { value: list.slice(-4096) }
  })
  const activePanes: Array<{ id: string; title: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }> = []
  on('ui.open', ($, e) => {
    openedPanes.push({ id: e.id, title: e.title })
    for (const p of activePanes) { p.isShown = false; p.isFocused = false }
    const existing = activePanes.find(p => p.id === e.id)
    if (existing) {
      existing.title = e.title ?? existing.title
      existing.isShown = true
      existing.isFocused = Boolean(e.focus)
    } else {
      activePanes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: Boolean(e.focus), isPlaced: true })
    }
    return { value: { isPlaced: true } }
  })
  on('ui.close', ($, e) => {
    closedPanes.push(e.id)
    const idx = activePanes.findIndex(p => p.id === e.id)
    if (idx >= 0) {
      const wasShown = activePanes[idx]!.isShown
      activePanes.splice(idx, 1)
      if (wasShown && activePanes.length > 0) activePanes[activePanes.length - 1]!.isShown = true
    }
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: activePanes.map(p => ({ ...p })) }))
  on('fs.read', ($, e) => {
    reads.push(e.path)
    const file = opts.files?.[e.path] ?? Object.entries(opts.files ?? {})
      .find(([path]) => fixturePath(path) === fixturePath(e.path))?.[1]
    if (file instanceof Error) throw file
    if (file === undefined) throw new Error(`ENOENT: no such file or directory, open '${e.path}'`)
    return { value: file }
  })
  on('process.run', ($, e) => {
    runs.push({ argv: e.argv, cwd: e.init?.cwd })
    const answer = opts.run ? opts.run(e.argv, e.init) : { exitCode: 128, stderr: 'fatal: not a git repository' }
    if (answer instanceof Error) throw answer
    const value: ProcessRunResult = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...answer }
    return { value }
  })
  on('ui.copy', ($, e) => {
    copies.push({ text: e.text, surface: e.surface })
    if (opts.copy instanceof Error) throw opts.copy
    return { value: opts.copy ?? { isCopied: true } }
  })
  const showPane = (id: string) => {
    for (const p of activePanes) { p.isShown = p.id === id; p.isFocused = p.id === id }
  }
  on('ui.toast', ($, e) => { toasts.push({ text: e.text, timeoutMs: e.timeoutMs }); return { value: undefined } })
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => $.ui.resolve(e).Box({ children: [] }))
  on('ui.render', { component: 'CommandOutput' }, ($, e) => $.ui.resolve(e).Box({ children: [] }))
  return { store, sets, deletes, forks, status, logs, entered, commands, usageArgs, invalidations, roots, repos, reads, runs, copies, toasts, openedPanes, closedPanes, showPane }
}

// What one `AbovePrompt` band would draw, as the surface would draw it. The
// mount supplies the real element table, so an invalid tree is refused here
// rather than passing a stub: a refused tree rejects, it is never an empty band.
// Null means the hook passed and drew nothing, the one valid empty case.
//
// `text` and `colors` read the Text elements of the weather row only (the last row
// of the band's column): the weather assertions. The environment row is read
// structurally, never from that text: `buttons` are the keyed Buttons in document
// order (a Button's value is its `label`, which the Text query cannot see), `tree`
// is the drawn Box hierarchy, and `press` presses a Button by key as a person on
// this surface does, resolving once its handler settled.
type DrawnNode = { type: string; props?: Record<string, unknown>; hover?: Record<string, unknown>; children?: unknown[] }
const isNode = (value: unknown): value is DrawnNode =>
  typeof value === 'object' && value !== null && typeof (value as DrawnNode).type === 'string'
const textElements = (node: unknown): DrawnNode[] => {
  if (!isNode(node)) return []
  if (node.type === 'Text') return [node]
  return (node.children ?? []).flatMap(textElements)
}
const rightTelemetryElements = (node: unknown): DrawnNode[] => {
  if (!isNode(node)) return []
  if (node.props?.key === 'weather-actions') return []
  if (node.type === 'Text') return [node]
  return (node.children ?? []).flatMap(rightTelemetryElements)
}
const shownText = (node: DrawnNode) => (node.children ?? []).filter(c => typeof c === 'string').join('')
const findByKey = (node: unknown, key: string): DrawnNode | undefined => {
  if (!isNode(node)) return undefined
  if (node.props?.key === key) return node
  for (const child of node.children ?? []) {
    const found = findByKey(child, key)
    if (found) return found
  }
  return undefined
}
let nextBandId = 0
async function bandOf($: Engine, over: { surface?: RenderSurface; hasSurvey?: boolean; isCollapsed?: boolean; isWorking?: boolean; columns?: number } = {}) {
  const surface = over.surface ?? 'desktop'
  const ui = await $.ui.mount({
    plugin: 'token-weather-mac',
    surface,
    component: 'AbovePrompt',
    requestId: `band-${++nextBandId}`,
    props: {
      hasSurvey: over.hasSurvey ?? false,
      isCollapsed: over.isCollapsed ?? false,
      isWorking: over.isWorking ?? false,
      bodyColumns: over.columns ?? 120,
      maxRows: 10,
      scroll: { bodyRows: 10, offset: 0 },
      view: {},
    },
  })
  const drawnText = await ui.findAll({ type: 'Text' })
  const buttons = (await ui.findAll({ type: 'Button' })).map(button => ({
    key: button.key,
    label: button.text,
    props: button.props,
  }))
  const svgs = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props)
  if (!drawnText.length && !buttons.length && !svgs.length) return null
  const tree = await ui.drawn()
  const rows = isNode(tree) ? tree.children ?? [] : []
  const weatherRow = findByKey(tree, 'weather-row') ?? rows.at(-1)
  const leftNode = findByKey(weatherRow, 'weather-left')
  const rightNode = findByKey(weatherRow, 'weather-right')
  const leftText = textElements(leftNode ?? weatherRow).map(shownText).join('')
  const rightText = rightNode ? rightTelemetryElements(rightNode).map(shownText).join('').trimEnd() : ''
  const parts = textElements(weatherRow)
  return {
    text: rightText ? `${leftText}  ${rightText}` : leftText,
    weatherLeft: leftText,
    weatherRight: rightText,
    colors: parts
      .filter(part => part.props?.color)
      .map(part => ({ text: shownText(part), color: String(part.props?.color) })),
    buttons,
    svgs,
    tree,
    press: (key: string) => ui.press({ key }),
  }
}

describe('guard', () => {
  test('a cold turn warns without dropping the prompt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    const result = await $.prompt.submit(prompt('hi'))
    expect(result.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    // The warning is a status-line notice now, not a transcript line, and it is
    // written to fit the one line the app gives that slot.
    const warning = w.status.at(-1) ?? ''
    expect(warning).toMatch(/^cold \d+.* · re-write ≈\$/)
    expect(warning).toMatch(/ · sending$/)
    expect(warning.length).toBeLessThanOrEqual(NOTICE_MAX)
    expect(w.logs.join('\n')).not.toMatch(/re-write ≈/)
  })
})

describe('warming', () => {
  test('a cold write never arms warming or a deadline', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { store: new Map(), live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 60000 }) }))
    expect(w.forks).toEqual([])
    expect(w.sets.filter(k => k.includes('deadline'))).toEqual([])
    await clock.advance(12 * HOUR)
    await flush()
    expect(w.forks).toEqual([])
  })

  test('session start paints the footer only when this mod owns the session', async ($, on) => {
    mock.clock(on, { now: START })
    const mine = world(on, {})
    await $.session.start(session)
    expect(mine.status).toEqual([NO_MODEL_FOOTER])
  })

  test('session start paints nothing when neither primary command can be claimed', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { commands: ['tw-keepwarm', 'tw-cache-tax'] })
    await $.session.start(session)
    expect(w.status).toEqual([])
  })

  test('occupied commands neither paint telemetry nor arm warming', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const occupied = ['tw-keepwarm', 'tw-cache-tax', 'tw-cache-tax-diagnostic']
    const w = world(on, { commands: occupied })
    on('command.run', ($, e) => ({ text: `Handled by the owner of ${e.command}` }))
    await $.session.start(session)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn())
    for (const command of occupied) {
      const result = await $.command.run(run(command, command === 'tw-keepwarm' ? '6h' : ''))
      expect(result.text).toBe(`Handled by the owner of ${command}`)
    }
    await clock.advance(2 * HOUR)
    expect(w.status).toEqual([])
    expect(w.commands).toEqual([])
    expect(w.sets).not.toContain(DEADLINE_KEY)
    expect(w.forks).toEqual([])
  })

  test('a prompt repaints the footer, so a paint lost at session start comes back', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.prompt.submit(prompt('hi'))
    // Session start, then the prompt: the surface is certainly attached by then.
    expect(w.status).toEqual([NO_MODEL_FOOTER, NO_MODEL_FOOTER])
  })

  test('the turn repaints the footer with the context size the engine reports', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(IDLE_FOOTER)
  })

  test('a model with no rates still reports cumulative session hit rate without borrowing another model\'s rates', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { model: UNCONFIGURED })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: UNCONFIGURED }) }))
    expect(w.status.at(-1)).toBe('unarmed · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit')
    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).toMatch(/cost        none configured for this model, so no cost can be shown \(n\/a\)/)
  })

  test('a configured model carries no unpriced flag', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).not.toMatch(/unpriced/)
  })

  test('a stop notice lasts until the turn after it, then the idle line returns', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: ['unanswered'] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    expect(w.status.at(-1)).toMatch(/^stopped: /)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('unarmed · ctx 200.5k · 1 call / cache 200k / 99% · session 400k, 99% hit')
  })

  test('an armed window names when it ends and when the next ping comes, not how long either waits', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('ends 7:00pm · ping at 1:50pm · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit')
  })

  test('an armed window still reports cumulative session hit rate when it has no rates for the model', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { model: UNCONFIGURED })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: UNCONFIGURED }) }))
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('ends 7:00pm · ping at 1:50pm · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit')
  })

  test('the fields keep their order whatever the state', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    // times first, then tokens, then cumulative session — the same order in every state.
    expect(w.status.at(-1)).toBe('unarmed · no context yet')
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(IDLE_FOOTER)
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('ends 7:00pm · ping at 1:50pm · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit')
    await clock.advance(60 * MIN)
    await $.command.run(run('tw-keepwarm', 'off'))
    expect(w.status.at(-1)).toBe(IDLE_FOOTER)
  })

  test('token figures keep a decimal, so the context and the served read stay distinct', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 299912 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 141912 }) }))
    // Whole-thousands rounding would print both of these as 300k and 142k and
    // make the cache read look like half the context by coincidence of rounding.
    expect(w.status.at(-1)).toBe('unarmed · ctx 299.9k · 1 call / cache 141.9k / 99% · session 141.9k, 99% hit')
  })

  test("the Original Mod's settings keys arm nothing", async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([
      ['always', true],
      ['deadline', START + 6 * HOUR],
      ['every', 5 * MIN],
      ['guard', 'warn'],
    ])
    const w = world(on, { store })
    await $.session.start(session)
    expect(w.forks).toEqual([])
    expect(w.sets.filter(k => k.includes('deadline'))).toEqual([])
    // The pricing label is informational; no warming status may be painted.
    expect(w.status.join('|')).not.toMatch(/tw-keepwarm/)
    await clock.advance(12 * HOUR)
    await flush()
    expect(w.forks).toEqual([])
  })
})

describe('command registration', () => {
  test('registers only the three prefixed names even when legacy names are taken', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { commands: ['keepwarm', 'cache-tax', 'cache-tax-diagnostic'] })
    await $.session.start(session)
    expect(w.commands.map(c => c.name)).toEqual(['tw-keepwarm', 'tw-cache-tax', 'tw-cache-tax-diagnostic'])
  })

  test('a taken keepwarm name is skipped with an explanation', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { commands: ['tw-keepwarm'] })
    await $.session.start(session)
    expect(w.commands.map(c => c.name)).toEqual(['tw-cache-tax', 'tw-cache-tax-diagnostic'])
    expect(w.logs.join('\n')).toMatch(/\/tw-keepwarm is already registered/)
  })
})

describe('/tw-keepwarm', () => {
  test('bare arms a six-hour window', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { store })
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', ''))
    expect(result.text).toMatch(/^keepwarm on for 6h00m, a ping 50m after each idle stretch/)
    expect(store.has(DEADLINE_KEY)).toBe(true)
  })

  test('90m arms ninety minutes', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', '90m'))
    expect(result.text).toMatch(/on for 1h30m/)
  })

  test('2h30m arms a combined two-and-a-half-hour window', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', '2h30m'))
    expect(result.text).toMatch(/keepwarm on for 2h30m/)
  })

  test('a malformed window is rejected', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', 'soon'))
    expect(result.text).toBe('keepwarm takes a window such as 6h or 90m, or always, off, or status')
  })

  test('a two-minute period is accepted', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', '6h every 2m'))
    expect(result.text).toMatch(/a ping 2m after each idle stretch/)
  })

  test('a thirty-second period is rejected', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', '6h every 30s'))
    expect(result.text).toBe('every takes a period of at least 1m')
  })

  test('off clears the window', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { store })
    await $.session.start(session)
    await $.command.run(run('tw-keepwarm', ''))
    expect(store.has(DEADLINE_KEY)).toBe(true)
    const result = await $.command.run(run('tw-keepwarm', 'off'))
    expect(result.text).toBe('keepwarm is off')
    expect(store.has(DEADLINE_KEY)).toBe(false)
  })

  test('status reports off when nothing is armed', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {})
    await $.session.start(session)
    const result = await $.command.run(run('tw-keepwarm', 'status'))
    expect(result.text).toBe('keepwarm is off')
  })
})

describe('pinging', () => {
  test('an armed window pings with the warm prompt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: [{ read: 200000, write: 0 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    expect(w.forks).toEqual([WARM_PROMPT])
  })

  // The engine reports no cache TTL, so the only evidence of the provider's
  // expiry clock is what a ping it was sending anyway came back with: warm
  // proves the clock outlasts the idle gap, cold proves it does not.
  test('a warm ping records the idle gap, which bounds the provider TTL from below', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, { forks: [{ read: 200000, write: 0 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).toMatch(/last ping   read 200k from cache, wrote 0, \$0\.0060 \(warm after 50m idle, so the provider's TTL is at least that\)/)
  })

  test('a cold ping halves the interval and carries on, rather than ending the window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: [{ read: 0, write: 102800 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    // The ceiling is now 50m and the floor is still nothing, so the midpoint is
    // half of it — and the window is still armed, because the rewrite the ping
    // just paid for has already been paid.
    expect(w.status.at(-1)).toBe('ends 7:00pm · ping at 2:15pm (went at 50m) · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit')
    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).toMatch(/last ping   read 0 from cache, wrote 102\.8k, \$0\.0000 \(the cache was gone after 50m idle, so the provider's TTL is under that\)/)
  })

  // The search closes on the TTL from both sides. Halving alone would stop at the
  // first gap that happened to work, so a TTL of 45m reached through a cold 50m
  // would leave the window pinging at 25m for as long as it was armed.
  test('a warm ping after a cold one bisects upward, not back down', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, {
      forks: [{ read: 0, write: 102800 }, { read: 200000, write: 0 }],
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    expect(w.status.at(-1)).toContain('ping at 2:15pm (went at 50m)')
    // Warm at 25m: the floor moves to 25m while the ceiling stays at 50m, so the
    // next probe is the midpoint of the two, not a second halving to 12m.
    await clock.advance(25 * MIN + 1)
    await flush()
    expect(w.forks).toEqual([WARM_PROMPT, WARM_PROMPT])
    // The midpoint of 25m and 50m is 37.5m from the ping that just ran at 2:15pm.
    expect(w.status.at(-1)).toContain('ping at 2:52pm (held 25m)')
  })

  test('a provider that caches nothing stops the window rather than pinging on', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: [{ read: 0, write: 0 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    // Neither read nor written: this is not a cold cache but an absent one, so
    // there is no TTL to search for.
    expect(w.status.at(-1)).toMatch(/^stopped: ping read 0, wrote 0 \(\$0\.0000\): the provider cached nothing, so there is no expiry to tune around/)
  })

  test('an interval already at the floor stops rather than pinging at it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: [{ read: 0, write: 102800 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h every 1m'))
    await clock.advance(MIN + 1)
    await flush()
    expect(w.status.at(-1)).toMatch(/^stopped: ping read 0, wrote 102\.8k \(\$0\.0000\): the cache was gone after 1m idle, and 1m is the shortest interval, so there is nothing here to keep warm/)
  })

  test('a warm ping says on the line what its gap proved about the provider TTL', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: [{ read: 200000, write: 0 }] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    // Before any ping has run there is nothing proved, so the slot is only a time.
    expect(w.status.at(-1)).toContain('ping at 1:50pm ·')
    expect(w.status.at(-1)).not.toContain('held')
    await clock.advance(50 * MIN + 1)
    await flush()
    expect(w.status.at(-1)).toContain('ping at 2:40pm (held 50m)')
  })

  test('an unanswered fork stops the window with a reason', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { forks: ['unanswered'] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(50 * MIN + 1)
    await flush()
    expect(w.status.at(-1)).toBe('stopped: ping not sent (nothing-to-fork) · ctx 200.5k · 1 call / cache 200k / 99% · session 200k, 99% hit · unarmed')
  })
})

// The cost slot carries two shares, and they are different kinds of figure. The
// hit rate measures the turn that just ran. The saving is a *rate*: both prices
// are `context × rate`, so the context divides out of their ratio and what is left
// is the model's two rates — the same figure at every context size. The slot used
// to carry that ratio as a cost (7%, lower is better), which could not move at all.
describe('the cost slot', () => {
  test('the saving is the same at every context size, because the context cancels', () => {
    // Doubling both prices is what doubling the context does to them.
    expect(savedPct(0.0020, 0.03)).toBe(93)
    expect(savedPct(0.0040, 0.06)).toBe(93)
    // Opus has its own pair of rates, so its own constant.
    expect(savedPct(0.005, 0.0348)).toBe(86)
  })

  test('a saving is null when nothing can be computed from it', () => {
    expect(savedPct(null, 0.03)).toBe(null)
    expect(savedPct(0.0020, null)).toBe(null)
    // A zero baseline has no share to take, as the cost share already holds.
    expect(savedPct(0.0020, 0)).toBe(null)
  })

  test('a hit rate that is real but not whole reads 99%, never 100%', () => {
    // 200k of a 200.5k prompt is 99.75%: rounding to whole would claim the cache
    // carried a prompt it did not, which is the mirror of the `<1%` rule.
    expect(hitPct(200000, 200502)).toBe('99%')
    expect(hitPct(100, 100)).toBe('100%')
    // Nothing measured yet: no share to state.
    expect(hitPct(0, 0)).toBe('')
  })

  test('a surcharge keeps its signed money, because a percentage could not say it', () => {
    // A model whose read rate is above its input rate: `-14% saved` would be a
    // saving with a minus sign, and `0% saved` would mean two different things.
    expect(costSlotText(0, -14, 0.03)).toBe('+$0.03')
    // Zero is likewise a real answer rather than a rate.
    expect(costSlotText(0, 0, 0)).toBe('+$0.00')
  })

  test('the slot pairs the session total and rate discount, and falls back cleanly', () => {
    expect(costSlotText(41600000, 93, -0.08)).toBe('41.6M session, 93% saved')
    // Always visible even before any cache hits.
    expect(costSlotText(0, 93, -0.08)).toBe('0 session, 93% saved')
    // No rates at all: the unknown keeps its own form, as it always has.
    expect(costSlotText(0, null, null)).toBe('n/a')
  })

  test('sessionSlotText pairs cumulative session reads and hit rate', () => {
    expect(sessionSlotText(4690000, 4885000, 428900)).toBe('session 4.7M, 96% hit')
    expect(sessionSlotText(0, 50000, 50000)).toBe('session 0, 0% hit')
    expect(sessionSlotText(0, 0, 50000)).toBe('session 0, 0% hit')
    expect(sessionSlotText(0, 0, 0)).toBe(null)
  })

  test('fmtSpeed formats generation throughput cleanly', () => {
    expect(fmtSpeed(68.2)).toBe('68 tok/s')
    expect(fmtSpeed(8.4)).toBe('8.4 tok/s')
    expect(fmtSpeed(0)).toBe('')
    expect(fmtSpeed(null)).toBe('')
  })
})

// The status line is a value the app holds until something sets it again, so
// anything in it that measures forward decays as it is held: `6h00m left`, read
// forty minutes after it was written, overstates what is left by forty minutes,
// and nothing on the row corrects it. The row therefore names the moments
// themselves, which say the same thing at every reading.
describe('the clock the row names', () => {
  test('fmtClock reads the host zone on the twelve-hour clock', () => {
    // Both the instant and its formatting are built from local components, so the
    // expectation holds in any zone rather than only where the author sat.
    const now = new Date(2026, 9, 12, 13, 0, 0).getTime()
    expect(fmtClock(new Date(2026, 9, 12, 19, 0, 0).getTime(), now)).toBe('7:00pm')
    expect(fmtClock(new Date(2026, 9, 12, 13, 5, 0).getTime(), now)).toBe('1:05pm')
    // Midnight and noon are the two hours a bare `h % 12` would print as `0`.
    expect(fmtClock(new Date(2026, 9, 12, 0, 30, 0).getTime(), now)).toBe('12:30am')
    expect(fmtClock(new Date(2026, 9, 12, 12, 0, 0).getTime(), now)).toBe('12:00pm')
  })

  test('a moment on another day carries its weekday, so the row cannot be read as today', () => {
    // 12 October 2026 is a Monday; 13 October is the Tuesday after it.
    expect(fmtClock(new Date(2026, 9, 13, 1, 0, 0).getTime(), new Date(2026, 9, 12, 13, 0, 0).getTime())).toBe('Tue 1:00am')
  })

  test('a held row is not rewritten as time passes, and does not need to be', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    const painted = w.status.at(-1)
    // Ten minutes of idle with the ping still forty minutes out: nothing repaints.
    await clock.advance(10 * MIN)
    await flush()
    expect(w.status.at(-1)).toBe(painted)
    // And the figures held across that gap are still the true ones — the whole
    // reason the row names a moment rather than a wait.
    expect(painted).toContain('ends 7:00pm · ping at 1:50pm')
  })

  test('a turn moves the ping with it, and leaves the window where it was', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toContain('ping at 1:50pm')
    // A turn at 1:20pm re-arms the ping from itself, fifty minutes on.
    await clock.advance(20 * MIN)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toContain('ping at 2:10pm')
    // The window's own end does not move: a turn does not extend the budget.
    expect(w.status.at(-1)).toContain('ends 7:00pm')
  })

  test('a window that ends on another day says which day', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {})
    await $.session.start(session)
    await $.turn.complete(turn())
    // Armed at 1:00pm for twelve hours, so it ends at 1:00am the next morning.
    await $.command.run(run('tw-keepwarm', '12h'))
    expect(w.status.at(-1)).toContain('ends Tue 1:00am')
  })
})

describe('user-supplied rates', () => {
  test('ratesFor is null for an unconfigured model', () => {
    expect(ratesFor(UNCONFIGURED)).toBe(null)
  })

  test('ratesFor returns the configured four rates for a configured model', () => {
    expect(ratesFor(MODEL)).toEqual(RATES[MODEL])
  })

  test('/tw-cache-tax on a configured model shows all four rates, labeled user-supplied', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { model: MODEL })
    await $.session.start(session)
    await $.turn.complete(turn())
    const result = await $.command.run(run('tw-cache-tax', ''))
    // The comparison is shown as costs for the context in hand, each against the
    // uncached price, so no per-million rate appears in the card at all.
    expect(result.text).toMatch(/cost        for 200\.5k tokens   no cache \$0\.09 = 100%/)
    expect(result.text).toMatch(/from cache \$0\.0060 = 7% of that/)
    expect(result.text).toMatch(/re-write \$0\.00 = 0% of that/)
    expect(result.text).not.toMatch(/USD\/MTok/)
    expect(result.text).not.toMatch(/unit prices/)
    // Fable's read rate is far below its input rate, so the cache is a saving
    // and the card must say so with a negative figure, not a positive one.
    // A saving renders in parentheses, so the card must not print a bare minus.
    expect(result.text).toMatch(/cache effect  \(\$0\.08\) for this context/)
    expect(result.text).not.toMatch(/cache effect  -/)
    expect(result.text).not.toMatch(/cache effect  \+/)
    expect(result.text).not.toMatch(/none configured/)
    // A zero cache-write rate means warming can never pay for itself.
    expect(result.text).toMatch(/warming cannot pay for itself at these rates/)
  })

  test('the Opus row carries its own four rates, not the Fable ones', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { model: 'claude-opus-5-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    const result = await $.command.run(run('tw-cache-tax', ''))
    expect(result.text).toMatch(/cost        for 200\.5k tokens   no cache \$0\.0070 = 100%/)
    // The Opus read rate is about a seventh of its input rate, which the share
    // makes plain: the cache is a saving here, and the figure says so without a
    // rate table being read.
    expect(result.text).toMatch(/from cache \$0\.0010 = 14% of that/)
    // Its write rate is still zero, so a cold re-write is billed at nothing and
    // warming is a net cost — the card must not imply otherwise.
    expect(result.text).toMatch(/warming cannot pay for itself at these rates/)
    expect(result.text).not.toMatch(/0\.43/)
    expect(result.text).not.toMatch(/USD\/MTok/)
  })

  test('/tw-cache-tax on an unconfigured model shows no cost line', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { model: UNCONFIGURED })
    await $.session.start(session)
    // The turn's own usage carries the model, so it must be the unconfigured one.
    await $.turn.complete(turn({ usage: usage({ model: UNCONFIGURED }) }))
    const result = await $.command.run(run('tw-cache-tax', ''))
    expect(result.text).toMatch(/cost        none configured for this model/)
    expect(result.text).not.toMatch(/cache effect/)
  })

  test('unconfigured costs are n/a, never NaN or Infinity', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { model: UNCONFIGURED, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: UNCONFIGURED }) }))
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    const warning = w.status.at(-1) ?? ''
    expect(warning).toMatch(/n\/a/)
    expect(warning).not.toMatch(/NaN|Infinity/)
    const card = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(card).not.toMatch(/NaN|Infinity/)
  })

  test('command output never leaks another settings value', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { model: MODEL, settings: {
      policy: { modelPricing: { multiplier: 1, overrides: {} }, env: { SYNTHETIC_SECRET: 'never-display-this' } },
    } })
    await $.session.start(session)
    const result = await $.command.run(run('tw-cache-tax-diagnostic', ''))
    expect(result.text).not.toMatch(/never-display-this|SYNTHETIC_SECRET/)
  })
})

describe('the band above the prompt', () => {
  test('measures against the autocompact window, not the model\'s', async ($, on) => {
    mock.clock(on, { now: START })
    // A 1M model window, but /autocompact holds this session at 362k. Measuring
    // against the model's window would report 20% where the truth is 55%.
    world(on, { live: { tokens: 200000 }, window: 1000000, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).toContain('200k / 362k (55%)')
    expect(band?.text).not.toContain('1000k')
  })

  test('the breakdown totalTokens populates context when plain usage reports no tokens', async ($, on) => {
    mock.clock(on, { now: START })
    // In live Desktop, plain $.session.usage() often leaves context.tokens undefined,
    // but the breakdown summary provides totalTokens. The band must not display 0.
    world(on, { rawMax: 512000, breakdownTotalTokens: 737280 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).toContain('737.3k / 512k (144%)')
    expect(band?.text).toContain('compact due')
  })

  // The rows the breakdown lists are its own local estimates. The engine's reported
  // input side is the prompt the model actually answered over, and the figure its own
  // context popover shows, so the band draws that one and the rows are only a fallback.
  const liveRows = [
    { name: 'Messages', tokens: 190700, color: 'blue', isDeferred: false, kind: 'used' as const },
    { name: 'MCP tools', tokens: 6400, color: 'orange', isDeferred: false, kind: 'used' as const },
    { name: 'System tools', tokens: 4800, color: 'grey', isDeferred: false, kind: 'used' as const },
    { name: 'Skills', tokens: 4500, color: 'green', isDeferred: false, kind: 'used' as const },
    { name: 'Memory files', tokens: 3900, color: 'yellow', isDeferred: false, kind: 'used' as const },
    { name: 'System prompt', tokens: 3300, color: 'grey', isDeferred: false, kind: 'used' as const },
    { name: 'Custom agents', tokens: 722, color: 'grey', isDeferred: false, kind: 'used' as const },
    { name: 'MCP server instructions', tokens: 305, color: 'grey', isDeferred: false, kind: 'used' as const },
    { name: 'Autocompact buffer', tokens: 33000, color: 'grey', isDeferred: false, kind: 'buffer' as const },
    { name: 'Free space', tokens: 264400, color: 'inactive', isDeferred: false, kind: 'free' as const },
    { name: 'MCP tools (deferred)', tokens: 19100, color: 'grey', isDeferred: true, kind: 'deferred' as const },
    { name: 'System tools (deferred)', tokens: 1500, color: 'grey', isDeferred: true, kind: 'deferred' as const },
  ]

  test('the engine\'s reported context wins over the breakdown\'s own rows', async ($, on) => {
    mock.clock(on, { now: START })
    // The live session's own figures: the engine reports 282.8k answering over a 512k
    // window while its rows add up to 214.6k. The band must draw the engine's number,
    // because that is what the context popover shows; summing rows put it 68.2k low.
    world(on, { live: { tokens: 282800 }, rawMax: 512000, categories: liveRows, breakdownTotalTokens: 214610 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).toContain('282.8k / 512k (55%)')
    // The threshold is 512k - 20k = 492k in this fixture, so 492k - 282.8k = 209.2k.
    expect(band?.text).toContain('209.2k (40.9%) to go')
  })

  test('the breakdown stands in for the fill only when the engine reports no context tokens', async ($, on) => {
    mock.clock(on, { now: START })
    // A band that showed 0 before the first response of a compacted window: the engine
    // reports no `context.tokens` yet, so the breakdown's own total is the only figure.
    world(on, { rawMax: 512000, categories: liveRows, breakdownTotalTokens: 214610 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).toContain('214.6k / 512k (42%)')
  })

  test('the card prints the row estimate beside the figure the band draws', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 282800 }, rawMax: 512000, categories: liveRows, breakdownTotalTokens: 214610 })
    await $.session.start(session)
    await $.turn.complete(turn())
    const card = (await $.command.run(run('tw-cache-tax', ''))).text ?? ''
    // 190.7k + 6.4k + 4.8k + 4.5k + 3.9k + 3.3k + 722 + 305 = 214,627 by the rows.
    expect(card).toContain('rows        214,627 tokens by the breakdown\'s own rows (41.9%)')
    expect(card).toContain('context     282,800 tokens')
  })

  test('the breakdown is asked for the free way, never the full one', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // `full` sends one token-count request per tool and per memory file; `summary`
    // sends none. The mod must never ask for `full`.
    expect(w.usageArgs.length).toBeGreaterThan(0)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toEqual([])
  })

  test('falls back to the model window when the host offers no breakdown', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, window: 1000000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).toContain('200k / 1M (20%)')
  })

  test('a saving reports cumulative session hit rate on status, not money on the band', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 299912 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 141912 }) }))
    // The band carries the window/tokens readout with no money; status line carries cumulative session totals.
    const band = await bandOf($)
    expect(band?.text).not.toContain('($0.12)')
    expect(band?.text).not.toMatch(/[-+]\$/)
    expect(w.status.at(-1)).toBe('unarmed · session 141.9k, 99% hit')
  })

  // No row in the table has a read rate above its input rate any more, so the
  // surcharge shape is reached through the formatter's own test rather than
  // through a model. This one holds the cumulative session slot on the second model.
  test('the second model reports cumulative session hit rate on status, and no money on the band', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { model: 'claude-opus-5-5', live: { tokens: 299912 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    const band = await bandOf($)
    expect(band?.text).not.toContain('$0.0015')
    expect(band?.text).not.toMatch(/[-+]\$/)
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')
  })

  test('a survey holds the band, and the hook yields to it', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(await bandOf($, { hasSurvey: true })).toBe(null)
  })

  test('the band is not drawn when both primary command names are occupied', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000, commands: ['tw-keepwarm', 'tw-cache-tax'] })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(await bandOf($)).toBe(null)
  })

  test('where the band is raised the line carries the state and the hints, not the readout', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // The band says the readout in colour, so this slot says the rest: whether
    // warming is on, and what to run. Saying the readout again would be noise.
    expect(w.status.at(-1)).toBe(HINT_FOOTER)
    expect(w.status.at(-1) ?? '').not.toMatch(/ctx /)
  })

  test('no band is drawn before there is a window to measure against', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { window: 0 })
    await $.session.start(bandSession)
    expect(await bandOf($)).toBe(null)
  })

  // The seam's own readiness: an invalid tree must fail the test loudly, and only
  // a valid empty pass reads as an absent band.
  test('a tree the surface refuses fails the mount instead of reading as an absent band', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await expect(bandOf($, { surface: 'no-such-surface' as RenderSurface })).rejects.toThrow()
  })

  test('the environment row is read as keyed Buttons, and a press reaches the copy answer', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 }, rawMax: 362000,
      root: '/home/dev/proj',
      repo: { root: '/home/dev/proj', remote: null, internal: false, name: null },
      files: { '/home/dev/proj/.git/HEAD': 'ref: refs/heads/feat/x\n' },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    // Text-only reading cannot see a Button's label; the structural query can.
    // Row 1 is folder + branch only; the counter and Cache sit at Row 2's end.
    expect(band?.buttons.map(b => b.key)).toEqual(['env-folder', 'env-branch', 'weather-headroom', 'env-bg', 'band-cache'])
    expect(band?.buttons.slice(0, 2).map(b => b.label)).toEqual([expect.stringContaining('proj'), 'feat/x'])
    expect(w.roots.length).toBeGreaterThan(0)
    expect(w.repos.length).toBeGreaterThan(0)
    expect(w.reads.map(fixturePath)).toContain('/home/dev/proj/.git/HEAD')
    expect(w.runs).toEqual([])
    await band?.press('env-folder')
    expect(w.copies).toEqual([{ text: '/home/dev/proj', surface: 'desktop' }])
  })

  const FOLDER_PATH = '/home/dev/a-very-long-project-folder'
  const LONG_BRANCH = 'feature/some-long-branch-name'
  const envRowOf = (band: Awaited<ReturnType<typeof bandOf>>) => findByKey(band?.tree, 'env-row')
  const envLeftOf = (band: Awaited<ReturnType<typeof bandOf>>) => findByKey(band?.tree, 'env-left')
  // A Button's `label` prop is its accessible name; what it shows is its Text child.
  const envButtons = (band: Awaited<ReturnType<typeof bandOf>>) =>
    band?.buttons
      .filter(b => b.key === 'env-folder' || b.key === 'env-branch')
      .map(b => ({ key: b.key, label: String(b.props.label) })) ?? []
  const envShown = (band: Awaited<ReturnType<typeof bandOf>>) =>
    textElements(envLeftOf(band)).map(shownText)
  const gitRepo = (root: string): SessionRepo => ({ root, remote: null, internal: false, name: null })
  const wideWorld = (on: On, branch: string | null = LONG_BRANCH) =>
    world(on, {
      live: { tokens: 200000 },
      rawMax: 362000,
      root: FOLDER_PATH,
      repo: branch === null ? null : gitRepo(FOLDER_PATH),
      files: branch === null ? {} : { [`${FOLDER_PATH}/.git/HEAD`]: `ref: refs/heads/${branch}\n` },
    })

  test('folder and branch share one non-wrapping row above the weather row, under one inset', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {
      live: { tokens: 200000 },
      rawMax: 362000,
      root: '/home/dev/proj',
      repo: gitRepo('/home/dev/proj'),
      files: { '/home/dev/proj/.git/HEAD': 'ref: refs/heads/feat/x\n' },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    // Anchor on the band-root node: the drawn root can carry an extra host
    // wrapper layer depending on the engine build.
    expect(findByKey(band?.tree, 'band-root')).toMatchObject({
      type: 'Box',
      props: { key: 'band-root', flexDirection: 'column', position: 'relative' },
      children: [
        {
          type: 'Box',
          props: { key: 'band-sizer', flexDirection: 'column', paddingX: 0, paddingBottom: 0, gap: 0 },
        },
        {
          type: 'Box',
          props: { key: 'waterline-bleed', position: 'absolute', top: -1, bottom: -1, left: -1, right: -1, flexDirection: 'row', alignItems: 'stretch' },
          children: [
            {
              type: 'Box',
              props: { key: 'waterline-tint', flexGrow: 552, backgroundColor: 'rgba(124, 167, 233, 0.11)' },
            },
            {
              type: 'Box',
              props: { key: 'waterline-rest', flexGrow: 448 },
            },
          ],
        },
        {
          type: 'Box',
          props: { key: 'waterline-track-wrap', position: 'absolute', bottom: -1, left: -1, right: -1, flexDirection: 'column' },
          children: [{ type: 'Svg', props: { height: 20, isInteractive: true } }],
        },
        {
          type: 'Box',
          props: { key: 'band-content', position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'column', paddingX: 0, gap: 0 },
          children: [
            {
              type: 'Box',
              props: { key: 'env-row', flexDirection: 'row', flexWrap: 'nowrap', minWidth: 0 },
              children: [
                {
                  type: 'Box',
                  props: { key: 'env-left', flexDirection: 'row', flexWrap: 'nowrap', flexShrink: 1, minWidth: 0 },
                  children: [
                    {
                      type: 'Box',
                      props: { flexShrink: 1, minWidth: 0, marginLeft: -1 },
                      children: [{
                        type: 'Button',
                        props: { key: 'env-folder', label: '📁  proj', plain: true, dimColor: true },
                        children: [{ type: 'Text', props: { dimColor: true, wrap: 'truncate-end' }, children: ['📁  proj'] }],
                      }],
                    },
                    { type: 'Box', props: { flexShrink: 0 }, children: [{ type: 'Text', props: { dimColor: true }, children: ['  ·  '] }] },
                    {
                      type: 'Box',
                      props: { flexShrink: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 1 },
                      children: [
                        { type: 'Svg', props: { alt: 'Branch', width: 14, height: 14 } },
                        {
                          type: 'Button',
                          props: { key: 'env-branch', label: 'feat/x', plain: true, dimColor: true },
                          children: [{ type: 'Text', props: { dimColor: true, wrap: 'truncate-end' }, children: ['feat/x'] }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            { type: 'Box', props: { key: 'weather-row', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 2 } },
          ],
        },
      ],
    })
    // The weather row pads nothing of its own: the column's inset is the only one.
    const contentNode = findByKey(band?.tree, 'band-content')
    const rows = isNode(contentNode) ? contentNode.children ?? [] : []
    expect(rows).toHaveLength(2)
    expect(isNode(rows[1]) ? rows[1].props : null).toEqual({
      key: 'weather-row', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', columnGap: 2,
    })
    // Weather grammar is untouched, and no row asks for a line limit.
    expect(band?.weatherLeft).toBe('☂  Showers  200k / 362k (55%)  ·  142k (39.2%) to go')
    expect(band?.weatherRight).toBe('1 call / cache 200k / 99%  0/0 | 0/0')
    expect(band?.text).not.toMatch(/proj|feat/)
    expect(JSON.stringify(band?.tree)).not.toContain('maxLines')
  })

  test('with no repository the folder stands alone: no branch button and no separator', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    wideWorld(on, null)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(envButtons(band)).toEqual([{ key: 'env-folder', label: '📁  a-very-long-project-folder' }])
    expect(envShown(band)).toEqual(['📁  a-very-long-project-folder'])
  })

  test('an unknown root omits the environment row and moves [ X/T | Y/T ] and Cache to the weather row', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000, root: '' })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(envRowOf(band)).toBeUndefined()
    expect(band?.buttons.map(b => b.key)).toEqual(['weather-headroom', 'env-bg', 'band-cache'])
    // Anchor on the band-root node: the drawn root can carry an extra host
    // wrapper layer depending on the engine build.
    const root = findByKey(band?.tree, 'band-root')
    expect(root).toMatchObject({
      type: 'Box',
      props: { key: 'band-root', flexDirection: 'column', position: 'relative' },
      children: [
        {
          type: 'Box',
          props: { key: 'band-sizer', flexDirection: 'column', paddingX: 0, paddingBottom: 0, gap: 0 },
        },
        {
          type: 'Box',
          props: { key: 'waterline-bleed', position: 'absolute', top: -1, bottom: -1, left: -1, right: -1, flexDirection: 'row', alignItems: 'stretch' },
          children: [
            { type: 'Box', props: { key: 'waterline-tint', flexGrow: 552 } },
            { type: 'Box', props: { key: 'waterline-rest', flexGrow: 448 } },
          ],
        },
        {
          type: 'Box',
          props: { key: 'waterline-track-wrap', position: 'absolute', bottom: -1, left: -1, right: -1, flexDirection: 'column' },
          children: [{ type: 'Svg', props: { height: 20, isInteractive: true } }],
        },
        {
          type: 'Box',
          props: { key: 'band-content', position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'column', paddingX: 0, gap: 0 },
          children: [{ type: 'Box', props: { key: 'weather-row', flexDirection: 'row' } }],
        },
      ],
    })
    expect(isNode(root) ? root.children : null).toHaveLength(4)
    expect(band?.text).toContain('☂  Showers  200k / 362k (55%)')
  })

  test('a narrow pane shortens the display labels, never the accessible names or copy payloads', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = wideWorld(on)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // 68 columns leave room for shortened folder + branch beside Background 0|0 and Cache.
    const band = await bandOf($, { columns: 68 })
    expect(envShown(band).join('')).toContain('…')
    expect(envButtons(band)).toEqual([
      { key: 'env-folder', label: '📁  a-very-long-project-folder' },
      { key: 'env-branch', label: LONG_BRANCH },
    ])
    await band?.press('env-folder')
    await band?.press('env-branch')
    expect(w.copies.map(c => c.text)).toEqual([FOLDER_PATH, LONG_BRANCH])
  })

  test('at the smallest width that fits both names on Row 1, folder and branch each keep four cells', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    wideWorld(on)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // Row 1's whole width serves the names now: at 27 columns pairName is 8,
    // exactly the two 4-cell floors (ENV_MIN_NAME).
    const edge = await bandOf($, { columns: 27 })
    expect(envShown(edge)).toEqual(['📁  a-v…', '  ·  ', 'fea…'])
    // The action cluster is not on Row 1 at any width.
    expect(findByKey(edge?.tree, 'env-actions')).toBeUndefined()
  })

  test('a branch that cannot keep four cells beside the folder is dropped whole', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    wideWorld(on)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // Below 27 columns pairName falls under 2 * ENV_MIN_NAME, so the branch is
    // dropped and the folder keeps the truncated-alone width.
    const under = await bandOf($, { columns: 26 })
    expect(envShown(under)).toEqual(['📁  a-very-long-proje…'])
    expect(envButtons(under).map(b => b.key)).toEqual(['env-folder'])
  })

  test('at a narrow width the folder keeps priority on one row and never wraps', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    wideWorld(on)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // The folder takes what it needs down to the branch's floor (ENV_MIN_NAME).
    const narrow = await bandOf($, { columns: 30 })
    expect(envShown(narrow)).toEqual(['📁  a-very…', '  ·  ', 'fea…'])
    expect(envRowOf(narrow)).toMatchObject({ type: 'Box', props: { flexDirection: 'row', flexWrap: 'nowrap' } })
    expect(envButtons(narrow).map(b => b.key)).toEqual(['env-folder', 'env-branch'])
  })

  test('the folder name keeps four cells however small the pane reports', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    wideWorld(on)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const tiny = await bandOf($, { columns: 8 })
    expect(envShown(tiny)).toEqual(['📁  a-v…'])
    expect(envButtons(tiny).map(b => b.key)).toEqual(['env-folder'])
  })

  test('a detached Git head displays a short revision', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const full = 'abcdef0123456789abcdef0123456789abcdef01'
    world(on, { live: { tokens: 200000 }, rawMax: 362000, repo: gitRepo('/work'), files: { '/work/.git/HEAD': `${full}\n` } })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  work', '@abcdef0'])
  })

  test('an authoritative no-repository answer never reads Git files or runs Git', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000, repo: null })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($))).toEqual([{ key: 'env-folder', label: '📁  work' }])
    expect(w.repos).toHaveLength(2)
    expect(w.reads).toEqual([])
    expect(w.runs).toEqual([])
  })

  test('a Git HEAD ref supplies a branch when primary repo detection is unavailable', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 }, rawMax: 362000, repo: new Error('not available'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/feature/from-head\n' },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($))).toEqual([
      { key: 'env-folder', label: '📁  work' },
      { key: 'env-branch', label: 'feature/from-head' },
    ])
    expect(w.reads.map(fixturePath)).toContain('/work/.git/HEAD')
    expect(w.runs).toEqual([])
  })

  test('a linked worktree reads its own branch from $.session.root(), not SessionRepo.root main checkout', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 }, rawMax: 362000,
      repo: gitRepo('/repo'),
      root: '/repo/.claude/worktrees/feat-mac',
      files: {
        '/repo/.git/HEAD': 'ref: refs/heads/main\n',
        '/repo/.claude/worktrees/feat-mac/.git': 'gitdir: ../../../.git/worktrees/feat-mac\n',
        '/repo/.git/worktrees/feat-mac/HEAD': 'ref: refs/heads/feat/mac-compat\n',
      },
    })
    await $.session.start({ ...bandSession, cwd: '/repo/.claude/worktrees/feat-mac' })
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  feat-mac', 'feat/mac-compat'])
    expect(w.reads.map(fixturePath)).toContain('/repo/.git/worktrees/feat-mac/HEAD')
    expect(w.reads.map(fixturePath)).not.toContain('/repo/.git/HEAD')
    expect(w.runs).toEqual([])
  })

  test('never runs git when .git/HEAD supplies branch', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: gitRepo('/work'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
      run: () => ({ exitCode: 1, stdout: '' }),
    })
    await $.session.start(bandSession)
    const band = await bandOf($, { columns: 120 })
    expect(envButtons(band).map(b => b.label)).toEqual(['📁  work', 'main'])
    expect(w.runs).toEqual([])
    expect(findByKey(band?.tree, 'env-diff')).toBeUndefined()
  })

  test('bounded Git commands require successful, untruncated output', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const success = world(on, {
      live: { tokens: 200000 }, rawMax: 362000, repo: gitRepo('/work'),
      run: argv => argv[1] === 'symbolic-ref' ? { exitCode: 0, stdout: 'feature/from-git\n' } : { exitCode: 1, stdout: 'stale' },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  work', 'feature/from-git'])
    expect(success.runs[0]).toMatchObject({ argv: ['git', 'symbolic-ref', '--short', '-q', 'HEAD'], cwd: '/work' })
  })

  test('failed Git commands cannot supply stale output as a branch', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const failed = world(on, {
      live: { tokens: 200000 }, rawMax: 362000, repo: gitRepo('/work'),
      run: () => ({ exitCode: 1, stdout: 'stale-branch' }),
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($))).toEqual([{ key: 'env-folder', label: '📁  work' }])
    expect(failed.runs).toHaveLength(4)
    expect(failed.runs.every(r => r.argv[0] === 'git' && r.cwd === '/work')).toBe(true)
  })

  test('a changing root and branch refresh on session start, armed main turns, and clear', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const env: { root: string; repo: SessionRepo; files: Record<string, string>; live: { tokens: number }; rawMax: number } = {
      root: '/first/alpha',
      repo: gitRepo('/first/alpha'),
      files: {
        '/first/alpha/.git/HEAD': 'ref: refs/heads/one\n',
        '/second/beta/.git/HEAD': 'ref: refs/heads/two\n',
        '/cleared/gamma/.git/HEAD': 'ref: refs/heads/three\n',
      },
      live: { tokens: 200000 },
      rawMax: 362000,
    }
    const w = world(on, env)
    // Use the mutable environment answers on each lifecycle event.
    await $.session.start({ ...bandSession, cwd: '/first/alpha' })
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  alpha', 'one'])
    await $.command.run(run('tw-keepwarm', '6h'))
    const beforeTurn = w.invalidations.length
    env.root = '/second/beta'
    env.repo = gitRepo('/second/beta')
    await $.turn.complete(turn())
    expect(w.invalidations.length).toBeGreaterThan(beforeTurn)
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  beta', 'two'])

    env.root = '/cleared/gamma'
    env.repo = gitRepo('/cleared/gamma')
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  gamma', 'three'])
  })

  test('failed roots use cwd only at start, and later failed reads clear stale branch without losing weather', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const files: Record<string, string | Error> = { '/fallback/start/.git/HEAD': 'ref: refs/heads/initial\n' }
    const opts: { root: string | Error; repo: SessionRepo | Error; files: Record<string, string | Error>; live: { tokens: number }; rawMax: number } = {
      root: new Error('root unavailable'),
      repo: gitRepo('/fallback/start'),
      files,
      live: { tokens: 200000 },
      rawMax: 362000,
    }
    const w = world(on, opts)
    await $.session.start({ ...bandSession, cwd: '/fallback/start' })
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  start', 'initial'])

    opts.root = '/fallback/start'
    opts.repo = new Error('detection unavailable')
    files['/fallback/start/.git/HEAD'] = new Error('ENOENT')
    await $.turn.complete(turn())
    const afterFailure = await bandOf($)
    expect(envButtons(afterFailure)).toEqual([{ key: 'env-folder', label: '📁  start' }])
    expect(afterFailure?.text).toContain('☂  Showers  200k / 362k (55%)')
    expect(w.runs.every(r => r.argv[0] === 'git')).toBe(true)
  })

  test('a Windows trailing separator displays the last folder and a drive root displays its drive', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const env: { root: string; repo: SessionRepo; files: Record<string, string>; live: { tokens: number }; rawMax: number } = {
      root: 'C:\\work\\project\\',
      repo: gitRepo('C:\\work\\project\\'),
      files: {
        'C:\\work\\project\\.git\\HEAD': 'ref: refs/heads/feature/win\n',
        'C:\\.git\\HEAD': 'ref: refs/heads/feature/drive\n',
      },
      live: { tokens: 200000 },
      rawMax: 362000,
    }
    world(on, env)
    await $.session.start({ ...bandSession, cwd: 'C:\\work\\project\\' })
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  project', 'feature/win'])
    env.root = 'C:\\'
    env.repo = gitRepo('C:\\')
    await $.turn.complete(turn())
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  C:\\', 'feature/drive'])
  })

  test('the repository answer is call-recorded and scripted', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const copy: SessionRepo = { root: '/work', remote: null, internal: false, name: null }
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000, repo: copy, files: { '/work/.git/HEAD': 'ref: refs/heads/scripted\n' } })
    await $.session.start(bandSession)
    expect(w.repos).toHaveLength(1)
    expect(envButtons(await bandOf($)).map(b => b.label)).toEqual(['📁  work', 'scripted'])
  })

  test('the default environment answers no repository, authoritatively', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    expect(w.repos).toHaveLength(1)
    expect(envButtons(await bandOf($))).toEqual([{ key: 'env-folder', label: '📁  work' }])
  })

  test('shortened controls copy complete values and confirm both presses', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const root = 'C:\\work\\a-very-long-project-folder'
    const branch = 'feature/a-very-long-branch-name'
    const w = world(on, {
      root,
      repo: gitRepo(root),
      files: { [`${root}\\.git\\HEAD`]: `ref: refs/heads/${branch}\n` },
      rawMax: 362000,
    })
    await $.session.start({ ...bandSession, cwd: root })
    const band = await bandOf($, { columns: 68 })
    expect(envShown(band).join('')).toContain('…')
    await band?.press('env-folder')
    await band?.press('env-branch')
    expect(w.copies).toEqual([{ text: root, surface: 'desktop' }, { text: branch, surface: 'desktop' }])
    expect(w.toasts.map(t => t.text)).toEqual(['Folder path copied', 'Branch copied'])
  })

  test('a detached revision copies without @ while a real @-prefixed branch retains it', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const files: Record<string, string> = { '/work/.git/HEAD': 'abcdef0123456789abcdef0123456789abcdef01\n' }
    const env = { root: '/work', rawMax: 362000, repo: gitRepo('/work'), files }
    const w = world(on, env)
    await $.session.start(bandSession)
    await (await bandOf($))?.press('env-branch')
    files['/work/.git/HEAD'] = 'ref: refs/heads/@topic\n'
    await $.turn.complete(turn())
    await (await bandOf($))?.press('env-branch')
    expect(w.copies.map(c => c.text)).toEqual(['abcdef0', '@topic'])
  })

  const cases: Array<{ name: string; copy: UiCopyResult | Error; message: string }> = [
    { name: 'confirmed', copy: { isCopied: true }, message: 'Folder path copied' },
    { name: 'clipboard unavailable', copy: { isCopied: false, reason: 'no-clipboard' }, message: 'Clipboard unavailable. Folder path: /work' },
    { name: 'surface unavailable', copy: { isCopied: false, reason: 'no-surface' }, message: 'Copy unavailable on this surface. Folder path: /work' },
    { name: 'refused', copy: { isCopied: false, reason: 'refused' }, message: 'Copy was refused. Folder path: /work' },
    { name: 'exception', copy: new Error('private-host-error'), message: 'Could not copy folder path. /work' },
  ]
  for (const c of cases) {
    test(`a ${c.name} copy receives accurate feedback`, { options: { environmentRow: 'show' } }, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, { rawMax: 362000, copy: c.copy })
      await $.session.start(bandSession)
      await (await bandOf($))?.press('env-folder')
      expect(w.copies).toEqual([{ text: '/work', surface: 'desktop' }])
      expect(w.toasts).toEqual([{ text: c.message, timeoutMs: 4000 }])
      expect(w.toasts.map(t => t.text).join('')).not.toContain('private-host-error')
    })
  }
})

// The surface that decides the status line is asked fresh each paint, not read
// from the one frozen at session start: a client can attach after that event,
// when `e.surface` was still null. The captured value is still reported, so the
// card's own line keeps the pair distinct.
describe('the live surface roster decides the status line', () => {
  test('a live desktop surface takes the readout off the line even when the captured surface is empty', async ($, on) => {
    mock.clock(on, { now: START })
    // A client attached after start: the start event saw no surface, the roster now says desktop.
    const w = world(on, { live: { tokens: 200000 }, surfaces: ['desktop'] })
    await $.session.start({ ...session, surface: null })
    await $.turn.complete(turn())
    // The captured value is `''`, which raises no band. The live roster is what
    // decides, so the readout must not be here — and the hint line must be.
    expect(w.status.at(-1)).toBe(HINT_FOOTER)
    expect(w.status.at(-1) ?? '').not.toMatch(/ctx /)
  })

  test('a live vscode surface draws the readout', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { surfaces: ['vscode'] })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(IDLE_FOOTER)
  })

  test('a session drawing on several surfaces at once takes the readout off the line', async ($, on) => {
    mock.clock(on, { now: START })
    // A terminal and a phone: the band is up on the terminal, so the readout stays off the line.
    const w = world(on, { live: { tokens: 200000 }, surfaces: ['terminal', 'vscode'] })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(HINT_FOOTER)
    expect(w.status.at(-1) ?? '').not.toMatch(/ctx /)
  })
})

// A turn's usage is its model calls summed, so the cache read is a quantity read
// this turn, never a size the cache holds — and the call count is the fact that
// makes a figure larger than the context legible rather than a miscount.
describe('the cache read is a per-turn quantity, not a size held', () => {
  test("the readout names the calls the read came over, never a cache size", async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/· 1 call \/ cache 200k \/ 99% ·/)
    expect(w.status.join('\n')).not.toMatch(/cached/)
  })

  test('a long agentic turn reports the calls it made, so its read reads as a total', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 155200 }, rawMax: 362000 })
    await $.session.start(bandSession)
    // Fourteen model calls, each re-reading the same 155.2k context from cache.
    for (let i = 0; i < 14; i++) await callStep($, i)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 2200000 }) }))
    const band = await bandOf($)
    // The count is what stops `2.2M` reading as a miscount beside a 155.2k context.
    expect(band?.weatherRight).toContain('14 calls / cache 2.2M / 99%')
    const text = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(text).toMatch(/cache       2,200,000 tokens served from cache this turn over 14 calls — 99% of the turn's prompt, ≈14 × the 155\.2k context/)
    // The old line claimed a share of context and capped it at 100%; that claim is gone.
    expect(text).not.toMatch(/% of context/)
  })

  test('a turn that reported no step is still one call, never zero', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toContain('1 call / ')
    // The floor is one: a zero here would read as a turn that cost nothing.
    expect(w.status.at(-1)).not.toContain('0 calls')
  })

  test('a single-call turn says the read plainly, with no noisy ≈1 ×', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const text = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(text).toMatch(/cache       200,000 tokens served from cache this turn over 1 call — 99% of the turn's prompt\n/)
    // A multiple is only named when the call count explains it; one call cannot.
    expect(text).not.toMatch(/≈1 ×/)
    expect(text).not.toMatch(/≈/)
  })
})

describe('the card reports both surfaces', () => {
  test('the surfaces line names the captured surface and the live roster', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, surfaces: ['desktop', 'vscode'] })
    await $.session.start(session)
    const text = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(text).toMatch(/surfaces    captured vscode · live desktop, vscode/)
  })

  test('the surfaces line reads sensibly when both are empty', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, surfaces: [] })
    await $.session.start({ ...session, surface: null })
    const text = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(text).toMatch(/surfaces    captured \(none\) · live \(none\)/)
  })
})

// The status line shares one row with the model picker, and the app clips what
// does not fit. So a notice is written to a budget rather than to a sentence,
// and this is that budget: the longest notice the mod is allowed to raise.
const NOTICE_MAX = 44

describe('status-line notices', () => {
  test('a cold prompt warns with a notice that pins on the band surface, and the turn clears it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    // The band surface normally leaves the status line empty, but a notice is not
    // the readout: it is pinned wherever it is set, the band's own surface included.
    expect(w.status.at(-1)).toMatch(/^cold \d+.* · re-write ≈\$/)
    expect(w.status.at(-1)).toMatch(/ · sending$/)
    expect((w.status.at(-1) ?? '').length).toBeLessThanOrEqual(NOTICE_MAX)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 0 }) }))
    // No cold write this turn, so the notice is cleared and the line is the hint
    // line again — which is what the band surface shows when no notice is up.
    // Two turns in this session accumulated 400k cached tokens.
    expect(w.status.at(-1)).toBe('unarmed · session 400k, 99% hit')
  })

  test('a notice outranks the fallback on a surface the band never reaches', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    // With no notice the readout is the fallback facts.
    expect(w.status.at(-1) ?? '').toMatch(/^unarmed · /)
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    // A live notice takes precedence over them.
    expect(w.status.at(-1)).toMatch(/^cold \d+.* · re-write ≈\$/)
    expect(w.status.at(-1) ?? '').not.toMatch(/^unarmed · /)
  })

  test('a cold write is a status notice that survives its turn and is cleared by the next', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { store: new Map(), live: { tokens: 100000 } })
    await $.session.start(session)
    // A full rewrite this turn: 60k written against a 100k context.
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 60000 }) }))
    expect(w.status.at(-1)).toMatch(/^cold write 60k · /)
    expect((w.status.at(-1) ?? '').length).toBeLessThanOrEqual(NOTICE_MAX)
    // The transcript no longer carries it.
    expect(w.logs.join('\n')).not.toMatch(/cold write/)
    // It outlives its own turn; the next ordinary turn clears it and the readout returns.
    await $.turn.complete(turn())
    expect(w.status.at(-1) ?? '').toMatch(/^unarmed · /)
  })

  test('a cold prompt that writes zero tokens raises no cold write notice', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { store: new Map(), live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    clock.advance(6 * 60 * 1000)
    await $.prompt.submit(prompt('hello'))
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 0 }) }))
    expect(w.status.at(-1) ?? '').not.toMatch(/cold write/)
    expect(w.status.at(-1) ?? '').toMatch(/^unarmed · /)
  })

  test('a turn that halves the context is a compaction, so its rewrite is not a miss', async ($, on) => {
    mock.clock(on, { now: START })
    // The fixture reads `live.tokens` on every call, so halving it between turns
    // models a compaction the way the engine reports one: the context shrank
    // between two completed turns, which nothing but a compaction does.
    // Detection rides this turn rather than the compact event, which the
    // desktop's security plugin may send on past this plugin's tier.
    const live = { tokens: 100000 }
    const w = world(on, { store: new Map(), live })
    await $.session.start(session)
    // A full rewrite against a full context is a genuine miss, and is said.
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 60000 }) }))
    expect(w.status.at(-1)).toMatch(/^cold write 60k · /)
    // The context halves between turns: compaction. The whole new context is
    // rewritten by design, so that write is neither recorded nor warned about,
    // and the notice from the turn before is cleared.
    live.tokens = 30000
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 30000 }) }))
    expect(w.status.at(-1) ?? '').not.toMatch(/cold write/)
    expect(w.status.at(-1) ?? '').toMatch(/^unarmed · /)
  })

  test('a notice-bearing paint still invalidates the band, so the row the line describes is redrawn', async ($, on) => {
    mock.clock(on, { now: START })
    // A cold write is raised at the end of its own turn and survives the next, and a
    // career prompt ahead of a cold turn raises the guard notice. Both paint the line
    // through the notice branch, and both must still ask for the band to be redrawn:
    // the band is cached by the engine, so returning early left it showing the turn
    // before while the line announced something else.
    const w = world(on, { store: new Map(), live: { tokens: 100000 } })
    await $.session.start(session)
    // Session start paints the ordinary readout, so the count from here is what the
    // notice-bearing paint below has to move on its own.
    const afterStart = w.invalidations.length
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 60000 }) }))
    expect(w.status.at(-1)).toMatch(/^cold write 60k · /)
    expect(w.invalidations.length).toBeGreaterThan(afterStart)
    expect(w.invalidations.at(-1)).toBe('ui.render')
    // The turn after it clears the notice and paints the readout, and must invalidate too.
    const atNotice = w.invalidations.length
    await $.turn.complete(turn())
    expect(w.status.at(-1) ?? '').toMatch(/^unarmed · /)
    expect(w.invalidations.length).toBeGreaterThan(atNotice)
  })

  test('the command-name clash stays a transcript line, never a status notice', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { commands: ['tw-keepwarm'] })
    await $.session.start(session)
    // The setup diagnostic is read back later, so it keeps to the transcript.
    expect(w.logs.join('\n')).toMatch(/\/tw-keepwarm is already registered/)
    expect(w.status.join('\n')).not.toMatch(/already registered/)
  })
})

// Where the band is raised the readout is already on screen in colour, so this
// slot is free. It carries what the band does not: whether warming is on, and
// the command worth running. The overflow past the slot's width is the surface's
// to reveal on hover, so the line is written whole rather than trimmed.
describe('the line the band frees', () => {
  test('nothing armed offers to start a window', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(HINT_FOOTER)
  })

  test('an armed window names the state, the ping, and cumulative session totals', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('on · ends 7:00pm · ping at 1:50pm · session 200k, 99% hit')
  })

  test('a window that stopped says why, and marks the footer unarmed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await $.command.run(run('tw-keepwarm', '6h'))
    await clock.advance(51 * MIN)
    await flush()
    expect(w.status.at(-1)).toBe(
      'stopped: ping not sent (nothing-to-fork) · session 200k, 99% hit · unarmed',
    )
  })

  test('a notice still outranks the line', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.status.at(-1)).toMatch(/^cold \d+.* · re-write ≈\$/)
  })
})

// The cache-turn slot is the turn just gone; the session total is what the cache
// has served since /clear. Both are shown, because they answer different
// questions: what this turn cost, and what the cache has been worth overall.
describe('the session read total', () => {
  test('accumulates over turns and names the turn count on the card', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.turn.complete(turn())
    const card = await $.command.run(run('tw-cache-tax', ''))
    // Two turns of the fixture's 200k read each.
    expect(card.text).toMatch(/usage       400,000 tokens served from cache over 2 turns since \/clear/)
  })

  test('one turn is reported as one turn, not one turns', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).toMatch(/over 1 turn since \/clear/)
  })

  test('the band carries the running total beside the turn it continues', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.weatherRight).toContain('1 call / cache 200k / 99%')
    expect(band?.text).not.toContain('session')
  })

  test('cumulative session hit rate tracks readSession / promptSession across turns and resets on /clear', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    // Turn 1: cold write (0 read, 100k write -> 0% hit)
    await $.turn.complete(turn({ usage: usage({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000 }) }))
    // Turn 2: warm read (100k read, 0 write -> cumulative 100k / 200k = 50% hit)
    await $.turn.complete(turn({ usage: usage({ input_tokens: 0, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 }) }))
    const band = await bandOf($)
    expect(band?.weatherRight).toBe('1 call / cache 100k / 100%  0/0 | 0/0')
    expect(w.status.at(-1)).toBe('unarmed · session 100k, 50% hit')
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    expect(w.status.at(-1)).toBe('unarmed · no context yet')
  })

  test('the band shows no session slot before a turn has reported one', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    const band = await bandOf($)
    expect(band?.text ?? '').not.toContain('this session')
    expect(band?.text ?? '').not.toContain('usage')
  })

  test('/clear starts the tally over, because it starts the conversation over', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).not.toMatch(/usage/)
    expect(card.text).not.toMatch(/session read/)
  })
})

describe('approved band and status split', () => {
  test('exact approved split and field order across band and status line', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await $.turn.complete(turn())
    // 1. Band: left weather + right turn telemetry
    const band = await bandOf($, { columns: 120 })
    // The fixture's threshold stands in for the engine's: `rawMax` less 20000, so
    // 362k less 20k against a 200k context leaves 142k to go.
    expect(band?.weatherLeft).toBe('☂  Showers  200k / 362k (55%)  ·  142k (39.2%) to go')
    expect(band?.weatherRight).toBe('1 call / cache 200k / 99%  0/0 | 0/0')
    // No warming state, ping, money, sparkline, trend, or hints in band
    expect(band?.text).not.toMatch(/tw-keepwarm|ping|left|\$|\/tw-keepwarm|\/tw-cache-tax|steady|[▁▂▃▄▅▆▇█]/)

    // 2. Status unarmed: unarmed · session <tokens>, <hit>% hit
    expect(w.status.at(-1)).toBe('unarmed · session 400k, 99% hit')

    // 3. Status armed: on · ends <clock> · [ping] · session <tokens>, <hit>% hit
    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('on · ends 7:00pm · ping at 1:50pm · session 400k, 99% hit')
    // Separate state and time with middot not comma
    expect(w.status.at(-1)).not.toContain('keepwarm on,')
  })

  // The fixture reads `opts.live.tokens` on every call, so a test can move the
  // context between turns and give the Context & compaction trajectory something to compare.
  test('a rise names the move in Context and compaction, not on Row 2', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    world(on, { live, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    live.tokens = 255100
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).not.toContain('▲ +55.1k')
    const pane = await paneOf($, 'tw-context')
    const traj = findByKey(pane.tree, 'ctx-traj')
    expect(pane.text).toContain('▲ +55.1k')
    expect(pane.text).toContain('avg +55.1k/turn')
    expect(textElements(traj).map(el => ({ text: shownText(el), color: el.props?.color }))).toContainEqual({ text: '▲ +55.1k', color: '#edca8d' })
    await pane.unmount()
  })

  test('a fall names the move in Context and compaction with green compaction marker', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 255100 }
    world(on, { live, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    live.tokens = 200000
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).not.toContain('▼ 55.1k')
    const pane = await paneOf($, 'tw-context')
    const traj = findByKey(pane.tree, 'ctx-traj')
    expect(pane.text).toContain('▼ 55.1k')
    expect(textElements(traj).map(el => ({ text: shownText(el), color: el.props?.color }))).toContainEqual({ text: '▼ 55.1k', color: '#ace0b6' })
    expect(JSON.stringify(traj)).toContain('<circle ')
    await pane.unmount()
  })

  test('a rise in a compact-soon window turns red in Context and compaction', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 330000 }
    world(on, { live, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    live.tokens = 335000
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).not.toContain('▲ +5k')
    const pane = await paneOf($, 'tw-context')
    const traj = findByKey(pane.tree, 'ctx-traj')
    expect(pane.text).toContain('▲ +5k')
    expect(textElements(traj).map(el => ({ text: shownText(el), color: el.props?.color }))).toContainEqual({ text: '▲ +5k', color: '#f4a8b0' })
    await pane.unmount()
  })

  test('a turn with no move is steady and carries no colour in Context and compaction', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    world(on, { live, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // Same context next turn -> steady
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).not.toContain('steady')
    const pane = await paneOf($, 'tw-context')
    const traj = findByKey(pane.tree, 'ctx-traj')
    expect(pane.text).toContain('steady')
    expect(textElements(traj).filter(el => el.props?.color).map(shownText)).not.toContain('steady')
    await pane.unmount()
  })

  test('the trajectory chart expands up to 12 turns in Context and compaction (and 12 Unicode bars on terminal)', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 100000 }
    world(on, { live, rawMax: 362000 })
    await $.session.start(bandSession)
    // Run 14 turns -> capped at HISTORY = 12 in Context & compaction, omitted from Row 2.
    for (let i = 1; i <= 14; i++) {
      live.tokens = 100000 + i * 15000
      await $.turn.complete(turn())
    }
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).not.toMatch(/[▁▂▃▄▅▆▇█]/)

    const desktopPane = await paneOf($, 'tw-context', { surface: 'desktop' })
    expect(desktopPane.text).toContain('Trajectory (12/12 turns)')
    expect(desktopPane.text).toContain('▲ +15k')
    expect(desktopPane.text).toContain('avg +15k/turn')
    expect(JSON.stringify(findByKey(desktopPane.tree, 'ctx-traj'))).toContain('viewBox=\\"0 0 1000 34\\"')
    await desktopPane.unmount()

    const termPane = await paneOf($, 'tw-context', { surface: 'terminal' })
    const termTraj = findByKey(termPane.tree, 'ctx-traj')
    expect(textElements(termTraj).map(shownText).some(t => /^[▁▂▃▄▅▆▇█]{12}$/.test(t))).toBe(true)
    expect(textElements(termTraj).map(el => ({ text: shownText(el), color: el.props?.color }))).toContainEqual({ text: '▲ +15k', color: 'yellow' })
    await termPane.unmount()
  })

  test('the band carries the distance to autocompact but not the free space', async ($, on) => {
    mock.clock(on, { now: START })
    // The breakdown reports a free row, and the band still leaves it out: free
    // space and the distance to autocompact always track each other, so drawing
    // both read as a near-duplicate. The card reports it instead.
    world(on, { live: { tokens: 200000 }, rawMax: 362000, free: 136600 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    // The distance follows the history, so the fill is no longer beside it.
    expect(band?.text).toContain('142k (39.2%) to go')
    expect(band?.text).not.toContain('136.6k')
    const card = (await $.command.run(run('tw-cache-tax', ''))).text
    expect(card).toMatch(/free        136,600 tokens left in the window \(37\.7%\)/)
  })

  test('the distance to autocompact takes the alarm colour only once the window is red', async ($, on) => {
    mock.clock(on, { now: START })
    // 330k of a 362k window is 91%: past the ramp's red step, and still short of
    // the fixture's threshold at rawMax less 20000, so there is a distance to draw.
    world(on, { live: { tokens: 330000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).toContain('12k (3.3%) to go')
    // The slot turns red at the moment the forecast does — one ramp, one threshold,
    // rather than a token count of its own that would suit only one window size.
    expect(band?.colors).toContainEqual({ text: '12k (3.3%) to go', color: 'red' })
  })

  test('the distance to autocompact stays dim while there is room', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).toContain('142k (39.2%) to go')
    // Dim carries no colour prop, which is what `colors` is filtered on: roomy is
    // a fact, not an alarm.
    expect(band?.colors.map(c => c.text)).not.toContain('  ·  142k (39.2%) to go')
  })

  test('a context past the autocompact threshold says so rather than counting up', async ($, on) => {
    mock.clock(on, { now: START })
    // Past the fixture's threshold (rawMax less 20000), which is what /autocompact
    // fires at, so there is no distance left to report.
    world(on, { live: { tokens: 350000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($, { columns: 120 })
    expect(band?.text).toContain('compact due')
    expect(band?.text).not.toMatch(/to go/)
  })

  test('unknown effect still reports cumulative session hit rate on status and keeps money off the band', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { model: UNCONFIGURED, live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ model: UNCONFIGURED }) }))
    const band = await bandOf($)
    expect(band?.text).not.toContain('n/a')
    expect(band?.text).not.toMatch(/[-+]\$/)
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')

    await $.command.run(run('tw-keepwarm', '6h'))
    expect(w.status.at(-1)).toBe('on · ends 7:00pm · ping at 1:50pm · session 200k, 99% hit')
  })

  // A zero effect cannot be reached through the engine fixtures: it needs a model
  // whose read and input rates are equal, and the rates table is module-private
  // state that a test cannot write — the exported `RATES` is a different instance
  // from the one the loaded plugin reads. So the formatter is tested directly,
  // which is where the three shapes are actually decided.
  test('the signed effect marks a saving with parentheses, a surcharge with +, and zero with +$0.00', () => {
    expect(fmtSignedUsd(-0.12)).toBe('($0.12)')
    expect(fmtSignedUsd(-0.0013)).toBe('($0.0013)')
    expect(fmtSignedUsd(0.0013)).toBe('+$0.0013')
    // Zero is a real answer, not an unknown, and it never takes parentheses.
    expect(fmtSignedUsd(0)).toBe('+$0.00')
    expect(fmtSignedUsd(null)).toBe('n/a')
  })

  test('a cost is shown as a share of the uncached price, and a small one is not rounded to nothing', () => {
    expect(fmtShare(0.006, 0.086)).toBe(' = 7% of that')
    expect(fmtShare(0.001, 0.00014)).toBe(' = 714% of that')
    // Zero is zero, and says so rather than taking the below-one form.
    expect(fmtShare(0, 0.09)).toBe(' = 0% of that')
    // A share that is real but rounds away keeps its distinction from zero.
    expect(fmtShare(0.0001, 0.09)).toBe(' = <1% of that')
    expect(fmtShare(0.0008, 0.09)).toBe(' = <1% of that')
    // Exactly one per cent is a whole per cent, not a below-one one.
    expect(fmtShare(0.0009, 0.09)).toBe(' = 1% of that')
    // Unknown at either end, and a baseline a share cannot be taken of.
    expect(fmtShare(null, 0.09)).toBe('')
    expect(fmtShare(0.006, null)).toBe('')
    expect(fmtShare(0.006, 0)).toBe('')
  })

  test('no signed money reaches the band', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const band = await bandOf($)
    expect(band?.text).not.toMatch(/\(?\$\d/)
    expect(band?.text).not.toMatch(/n\/a/)
    expect(w.status.at(-1)).toBe(HINT_FOOTER)
  })

  test('no-context case omits effect from status and cache/usage labels from band', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { rawMax: 362000 })
    await $.session.start(bandSession)
    const band = await bandOf($)
    expect(band?.text).toBe('☀  Clear  0 / 362k (0%)  0/0 | 0/0')
    expect(band?.text).not.toContain('cache')
    expect(band?.text).not.toContain('usage')
    expect(band?.text).not.toMatch(/tw-keepwarm|ping|left|\$|\/tw-keepwarm|\/tw-cache-tax/)
    // Effect is omitted when ctx is 0
    expect(w.status.at(-1)).toBe(NO_CONTEXT_HINT_FOOTER)
  })

  test('a turn that served nothing reports the zero rather than going silent', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start(bandSession)
    // A cold turn: the calls happened, and none of them found a cache.
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0 }) }))
    const band = await bandOf($)
    // The zero is a reading, not an absence: the turn made calls and the cache
    // served none of them, which is exactly the thing worth knowing.
    expect(band?.weatherRight).toContain('1 call / cache 0 / 0%')
    // The session total is on the status line, not the band.
    expect(band?.text).not.toContain('session')

    const card = await $.command.run(run('tw-cache-tax', ''))
    expect(card.text).toMatch(/cache       none served from cache over 1 call — the last turn reported nothing/)
  })
})

describe('waterline and mid-turn step updates (T7)', () => {
  test('main-loop turn.step advances live context fill and invalidates without mutating history or completed-turn telemetry', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      stepUsage: index => ({
        input_tokens: 100,
        cache_read_input_tokens: 200000 + (index + 1) * 50000,
        cache_creation_input_tokens: 0,
        output_tokens: 40,
      }),
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000 }) }))
    const beforeStep = w.invalidations.length

    // Step 0 reports 250.1k prompt tokens -> live fill moves from 200k (39%) to 250.1k (49%),
    // while completed-turn telemetry stays on the last completed turn.
    await callStep($, 0)
    expect(w.invalidations.length).toBeGreaterThan(beforeStep)
    const mid = await bandOf($, { isWorking: true })
    expect(mid?.weatherLeft).toBe('☁  Cloudy  250.1k / 512k (49%)  ·  241.9k (47.2%) to go')
    expect(mid?.weatherRight).toBe('1 call / cache 200k / 99%  0/0 | 0/0')

    // Subagent turn.step must not overwrite the main context bar.
    await callStep($, 0, 'subagent-1')
    const afterSub = await bandOf($, { isWorking: true })
    expect(afterSub?.weatherLeft).toContain('250.1k / 512k (49%)')
  })

  test('mid-turn turn.step preserves lastCompletedCtx compaction exemption on turn.complete', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    const w = world(on, {
      live,
      rawMax: 512000,
      stepUsage: () => ({
        input_tokens: 100,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 50000,
        output_tokens: 40,
      }),
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000 }) }))

    // Compaction shrinks context from 200k to 50k before/during the next turn's step.
    live.tokens = 50000
    await callStep($, 0)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 50000 }) }))
    expect(w.status.at(-1)).not.toContain('cold write')
    const card = (await $.command.run(run('tw-cache-tax', ''))).text ?? ''
    expect(card).toContain('0 cold writes paid')
  })

  test('desktop waterline renders forecast-matched tint, compaction tick, and pending pulse+sweep only while working', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 428900 }, rawMax: 512000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())

    const idle = await bandOf($, { isWorking: false })
    // Auto on a macOS host resolves to the macOS preset: the pinned Box-split
    // wash (tint edge at the fill edge via the 1/1000ths flex split) beside
    // the shared stretched-viewBox track. The Windows preset's wrap-spanning
    // wash Svg is covered by the Row 2 swap test below.
    const bleed = findByKey(idle?.tree, 'waterline-bleed')
    expect(bleed?.props).toMatchObject({ position: 'absolute', top: -1, bottom: -1, left: -1, right: -1, flexDirection: 'row', alignItems: 'stretch' })
    const tint = findByKey(idle?.tree, 'waterline-tint')
    expect(tint?.props).toMatchObject({ flexGrow: 838, backgroundColor: 'rgba(213, 135, 186, 0.11)' })
    const rest = findByKey(idle?.tree, 'waterline-rest')
    expect(rest?.props).toMatchObject({ flexGrow: 162 })
    const content = findByKey(idle?.tree, 'band-content')
    expect(content?.props).toMatchObject({ position: 'absolute', top: 0, left: 0, right: 0 })
    expect(idle?.svgs).toHaveLength(1)
    const idleSvg = String(idle?.svgs[0]?.source ?? '')
    expect(idleSvg).toContain('fill="#d587ba"')
    expect(idleSvg).toContain('fill="#ffffff"')
    expect(idleSvg).not.toContain('@keyframes')

    const working = await bandOf($, { isWorking: true })
    const workingSvg = String(working?.svgs[0]?.source ?? '')
    expect(workingSvg).toContain('@keyframes sweep')
    expect(workingSvg).toContain('@keyframes pulse')
    expect(workingSvg).toContain('<linearGradient id="tw-sweep"')
    expect(workingSvg).toContain('<g clip-path="url(#tw-fill)"><rect class="s"')
    expect(workingSvg).toContain('fill="url(#tw-sweep)"')
  })

  test('the macOS preset renders the pinned legacy waterline byte for byte', { options: { row2Layout: 'macos' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 428900 }, rawMax: 512000 })
    await $.session.start(bandSession)
    await $.turn.complete(turn())

    const band = await bandOf($, { isWorking: false })
    const track = String(band?.svgs.find(s => String(s.alt).startsWith('Context '))?.source ?? '')
    // The pinned Mac look, exactly the strings shipped in 0.7.8: the stretched
    // 1000-unit viewBox, px widths, the 3px bar at y=8.5, the tick one px-unit
    // shy of the threshold. Nothing here may change when the Windows preset
    // gains its rounded silhouette.
    expect(track).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 20" preserveAspectRatio="none"><rect x="0" y="8.5" width="1000" height="11.5" fill="#464747"/><rect x="0" y="8.5" width="838" height="11.5" fill="#d587ba"/><rect x="960" y="6.5" width="2" height="13.5" fill="#ffffff"/></svg>')
    // Its wash is the Box split at the same 1/1000ths, not an Svg.
    const bleed = findByKey(band?.tree, 'waterline-bleed')
    expect(bleed?.props).toMatchObject({ position: 'absolute', top: -1, bottom: -1, left: -1, right: -1, flexDirection: 'row', alignItems: 'stretch' })
    expect(findByKey(bleed, 'waterline-tint')?.props).toMatchObject({ flexGrow: 838, backgroundColor: 'rgba(213, 135, 186, 0.11)' })
    expect(findByKey(bleed, 'waterline-rest')?.props).toMatchObject({ flexGrow: 162 })
  })

  test('terminal surface falls back to Box/Text waterline without Svg or hex background washes', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { live: { tokens: 200000 }, rawMax: 362000 })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.complete(turn())

    const term = await bandOf($, { surface: 'terminal', columns: 80 })
    expect(term?.svgs).toEqual([])
    expect(findByKey(term?.tree, 'waterline-wash-wrap')).toBeUndefined()
    expect(findByKey(term?.tree, 'waterline-tint')).toBeUndefined()
    const track = findByKey(term?.tree, 'waterline-track')
    expect(track).toBeDefined()
    expect(textElements(track).map(shownText).join('')).toContain('│')
  })
})

describe('Row 1 expansion and platform-aware layout (T8)', () => {
  const gitRepo = (root: string): SessionRepo => ({ root, remote: null, internal: false, name: null })

  test("Desktop Row 1 keeps folder + branch with the branch Svg while [ X/T | Y/T ] and Cache sit at Row 2's end", { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const agent = (id: string, type: string, description: string, status: AgentInfo['status']): AgentInfo => ({
      id, type, description, status, name: description, kind: 'local_agent',
      taskStatus: status === 'completed' ? 'completed' : 'running',
      label: description, startTime: START, cwd: '/home/dev/proj', tokenCount: 0, tokenSamples: [], hasRow: true,
    })
    const agents: AgentInfo[] = [
      agent('a1', 'Explore', 'Scan repo', 'running'),
      agent('a2', 'builder', 'Build slice', 'waiting'),
      agent('a3', 'advisor', 'Review plan', 'completed'),
      agent('a4', 'peer', 'Idle teammate', 'idle'),
    ]
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/home/dev/proj',
      repo: gitRepo('/home/dev/proj'),
      files: { '/home/dev/proj/.git/HEAD': 'ref: refs/heads/feat/x\n' },
      agents,
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())

    const wide = await bandOf($, { columns: 120 })
    expect(w.runs).toEqual([])
    expect(wide?.svgs).toHaveLength(2)
    expect(wide?.svgs.map(s => s.alt)).toContain('Branch')
    expect(findByKey(wide?.tree, 'env-diff')).toBeUndefined()
    expect(findByKey(wide?.tree, 'env-diff-wrap')).toBeUndefined()
    // Row 1 is folder + branch only: no action cluster of its own.
    expect(findByKey(wide?.tree, 'env-row')).toMatchObject({
      type: 'Box',
      props: { key: 'env-row', flexDirection: 'row', flexWrap: 'nowrap', minWidth: 0 },
    })
    expect(findByKey(wide?.tree, 'env-actions')).toBeUndefined()
    const bgBtn = wide?.buttons.find(b => b.key === 'env-bg')
    expect(bgBtn?.label).toBe(' 2/2 | 0/0 ')
    expect(bgBtn?.props).toMatchObject({ variant: 'secondary' })
    expect(bgBtn?.props?.plain).toBeUndefined()
    expect(findByKey(wide?.tree, 'env-bg-pill')).toBeUndefined()
    const bgNode = findByKey(wide?.tree, 'env-bg')
    expect(textElements(bgNode).map(shownText).join('')).toBe('2/2 | 0/0 ')
    expect(textElements(bgNode).map(el => ({
      text: shownText(el),
      bold: el.props?.bold,
      dimColor: el.props?.dimColor,
    }))).toEqual([
      { text: '2', bold: true, dimColor: undefined },
      { text: '/2 | ', bold: undefined, dimColor: true },
      { text: '0', bold: true, dimColor: undefined },
      { text: '/0 ', bold: undefined, dimColor: true },
    ])
    // The macOS preset keeps the pinned stretched-viewBox track with the Mac
    // host's y-constants.
    expect(wide?.svgs.find(s => String(s.alt).startsWith('Context '))?.source).toContain('y="8.5" width="1000" height="11.5"')
    expect(wide?.svgs.find(s => String(s.alt).startsWith('Context '))?.source).toContain('y="6.5" width="2" height="13.5"')
    const cacheBtn = wide?.buttons.find(b => b.key === 'band-cache')
    expect(cacheBtn?.props).toMatchObject({ variant: 'secondary' })
    expect(cacheBtn?.props?.plain).toBeUndefined()
    // The action cluster lives at the end of Row 2, after the turn telemetry.
    const rightNode = findByKey(wide?.tree, 'weather-right')
    expect(findByKey(rightNode, 'env-bg')).toBeDefined()
    expect(rightNode?.children?.at(-1)).toMatchObject({ type: 'Button', props: { key: 'band-cache', label: 'Cache' } })

    // Narrow width: Row 1 keeps folder + branch; the cluster stays on Row 2.
    const narrow = await bandOf($, { columns: 62 })
    expect(findByKey(narrow?.tree, 'env-diff')).toBeUndefined()
    expect(findByKey(narrow?.tree, 'env-actions')).toBeUndefined()
    expect(findByKey(narrow?.tree, 'env-left')).toBeDefined()
    const narrowRight = findByKey(narrow?.tree, 'weather-right')
    expect(findByKey(narrowRight, 'env-bg')).toBeDefined()
    expect(narrowRight?.children?.at(-1)).toMatchObject({ type: 'Button', props: { key: 'band-cache' } })
    expect(narrow?.buttons.map(b => b.key)).toEqual(['env-folder', 'env-branch', 'weather-headroom', 'env-bg', 'band-cache'])
  })

  test('terminal surface uses bright/dim contrast on [ X/T | Y/T ]', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: gitRepo('/work'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
    })
    await $.session.start({ ...bandSession, surface: 'terminal' })
    const band = await bandOf($, { surface: 'terminal', columns: 120 })
    expect(w.runs).toEqual([])
    expect(findByKey(band?.tree, 'env-diff')).toBeUndefined()
    const bgNode = findByKey(band?.tree, 'env-bg')
    expect(textElements(bgNode).map(el => ({
      text: shownText(el),
      bold: el.props?.bold,
      dimColor: el.props?.dimColor,
    }))).toEqual([
      { text: '0', bold: true, dimColor: undefined },
      { text: '/0 | ', bold: undefined, dimColor: true },
      { text: '0', bold: true, dimColor: undefined },
      { text: '/0 ', bold: undefined, dimColor: true },
    ])
  })

  test('tracks background shells and monitors via tool.call and task-notification, and resets on /clear', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    on('tool.call', { tool: 'Bash' }, ($, e) => {
      const cmd = String((e as { command?: string }).command ?? '')
      if (cmd.includes('watch')) return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bash-1' } }
      return { result: { stdout: 'ok', stderr: '', interrupted: false } }
    })
    on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'mon-1', timeoutMs: 60000 } }))
    // TaskStop denial or error must NOT remove a running task.
    on('tool.call', { tool: 'TaskStop' }, ($, e) => {
      const id = String((e as { task_id?: string }).task_id ?? '')
      if (id === 'bash-1') return { deny: 'permission denied' }
      return { result: { message: 'stopped', task_id: id, task_type: 'shell' } }
    })
    const messages: SessionMessage[] = []
    const messageArgs: unknown[] = []
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: gitRepo('/work'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
      messages,
      messageArgs,
    })
    await $.session.start(bandSession)
    await $.tool.call({ tool: 'Bash', command: 'npm run watch', description: 'Watch tests' })
    await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log', description: 'Tail log', timeout_ms: 60000 })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 2/2 ')

    // Denied TaskStop leaves bash-1 running; allowed TaskStop removes mon-1.
    await $.tool.call({ tool: 'TaskStop', task_id: 'bash-1' })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 2/2 ')
    await $.tool.call({ tool: 'TaskStop', task_id: 'mon-1' })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 1/2 ')

    // Quoted <task-notification> XML inside user prose must NOT remove bash-1.
    messages.push({
      role: 'user',
      text: 'Here is an example: <task-notification><task-id>bash-1</task-id><status>completed</status></task-notification>',
      toolUses: [],
    })
    await $.turn.complete(turn())
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 1/2 ')

    // task-notification via prompt.submit removes bash-1 without hooking session.append or resetting turn totals.
    await $.prompt.submit({
      text: '<task-notification><task-id>bash-1</task-id><status>completed</status></task-notification>',
      wait: false,
      origin: { kind: 'task-notification' },
    })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 0/2 ')
    expect(w.invalidations.length).toBeGreaterThan(0)

    // Re-add and verify turn.complete reconciles well-formed task-notification rows via $.session.messages().
    await $.tool.call({ tool: 'Bash', command: 'npm run watch', description: 'Watch tests' })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 1/3 ')
    messages.push({
      role: 'user',
      text: '<task-notification><task-id>bash-1</task-id><status>completed</status></task-notification>',
      toolUses: [],
    })
    await $.turn.complete(turn())
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 0/3 ')
    expect(messageArgs.every(a => a === undefined || (typeof a === 'object' && a !== null && Object.keys(a).length === 0))).toBe(true)

    // Re-add and verify /clear resets tracked background tasks and turn totals.
    messages.length = 0
    await $.tool.call({ tool: 'Bash', command: 'npm run watch', description: 'Watch tests' })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 1/4 ')
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 0/0 ')
  })

  test('terminal surface keeps leaf branch icon without Svg', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: gitRepo('/work'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/feat/term\n' },
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    const term = await bandOf($, { surface: 'terminal', columns: 100 })
    expect(term?.svgs).toEqual([])
    expect(term?.buttons.find(b => b.key === 'env-branch')?.label).toBe('🌿  feat/term')
  })

  // The Box that wraps the `env-folder` Button: first child of `env-left`.
  const folderBoxProps = (tree: unknown) => {
    const left = findByKey(tree, 'env-left')
    const first = isNode(left) ? left.children?.[0] : undefined
    return isNode(first) ? first.props : undefined
  }

  test('Desktop pulls the folder emoji left one cell to align with the weather icon; terminal leaves it alone', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: gitRepo('/work'),
      files: { '/work/.git/HEAD': 'ref: refs/heads/feat/x\n' },
    })
    await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
    const desktop = await bandOf($, { surface: 'desktop', columns: 100 })
    expect(folderBoxProps(desktop?.tree)).toEqual({ flexShrink: 1, minWidth: 0, marginLeft: -1 })
    const terminal = await bandOf($, { surface: 'terminal', columns: 100 })
    expect(folderBoxProps(terminal?.tree)).toEqual({ flexShrink: 1, minWidth: 0 })
    expect(folderBoxProps(terminal?.tree)).not.toHaveProperty('marginLeft')
  })

  describe('band-sizer weather rows follow a proportional Desktop font estimate', () => {
    const sizerRows = (band: Awaited<ReturnType<typeof bandOf>>) => {
      const sizer = findByKey(band?.tree, 'band-sizer')
      return isNode(sizer) ? sizer.children?.length ?? 0 : -1
    }
    // Context 200k -> 213.5k on a 362k window: Row 2 carries headroom and `tok/s`.
    const risen = async ($: Engine, on: On) => {
      mock.clock(on, { now: START })
      const live = { tokens: 200000 }
      world(on, { live, rawMax: 362000, root: '/work', stepOutputTokens: 40 })
      await $.session.start(bandSession)
      await callStep($, 0)
      await $.turn.complete(turn())
      live.tokens = 213500
      await callStep($, 0)
      await $.turn.complete(turn())
    }

    test('keeps Row 2 on one sizer line when headroom + tok/s + the action cluster fit in Desktop proportional text, and wraps when narrow', { options: { row1Environment: 'show' } }, async ($, on) => {
      await risen($, on)
      const wide = await bandOf($, { columns: 96 })
      expect(wide?.weatherLeft).not.toContain('▲ +13.5k')
      expect(wide?.weatherLeft).toContain('128.5k (35.5%) to go')
      expect(wide?.weatherRight).toContain('tok/s')
      expect(sizerRows(wide)).toBe(2)

      // At 64 columns left + right exceeds 64 so telemetry wraps onto a 2nd weather line.
      expect(sizerRows(await bandOf($, { columns: 64 }))).toBe(3)

      // At 30 columns leftEst exceeds 30 so left wraps + right wraps.
      const veryNarrow = await bandOf($, { columns: 30 })
      expect(sizerRows(veryNarrow)).toBe(4)
    })

    test('macOS Row 2 with [ X/T | Y/T ] and Cache buttons stays on one sizer line at 96 columns and wraps at 72', async ($, on) => {
      await risen($, on)
      expect(sizerRows(await bandOf($, { columns: 96 }))).toBe(1)
      expect(sizerRows(await bandOf($, { columns: 72 }))).toBe(2)
    })
  })

  test('defaults: Row 1 hidden, Row 2 auto (macOS look), [ X/T | Y/T ] and Cache at the end of Row 2 after tok/s', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      stepOutputTokens: 40,
      root: '/Users/dev/proj',
      repo: gitRepo('/Users/dev/proj'),
      files: { '/Users/dev/proj/.git/HEAD': 'ref: refs/heads/feat/mac\n' },
    })
    await $.session.start(bandSession)
    // Even before the first turn completes, [ X/T | Y/T ] and Cache are accessible on Row 2.
    const initial = await bandOf($, { columns: 120 })
    expect(findByKey(initial?.tree, 'env-row')).toBeUndefined()
    expect(initial?.buttons.map(b => b.key)).toEqual(['weather-headroom', 'env-bg', 'band-cache'])

    await callStep($, 0)
    await $.turn.complete(turn())
    const afterTurn = await bandOf($, { columns: 120 })
    expect(findByKey(afterTurn?.tree, 'env-row')).toBeUndefined()
    expect(afterTurn?.buttons.map(b => b.key)).toEqual(['weather-headroom', 'env-bg', 'band-cache'])
    const rightNode = findByKey(afterTurn?.tree, 'weather-right')
    expect(rightNode?.props).toMatchObject({ flexWrap: 'wrap', flexGrow: 1, justifyContent: 'flex-end' })
    expect(afterTurn?.weatherRight).toContain('tok/s')
    // The action cluster sits flat at weather-right's end: counter, one-cell
    // gap, then Cache last.
    expect(findByKey(rightNode, 'env-bg')).toBeDefined()
    expect(rightNode?.children?.at(-3)).toMatchObject({ type: 'Button', props: { key: 'env-bg', variant: 'secondary' } })
    expect(rightNode?.children?.at(-2)).toMatchObject({ type: 'Text', props: { dimColor: true }, children: [' '] })
    expect(rightNode?.children?.at(-1)).toMatchObject({ type: 'Button', props: { key: 'band-cache', label: 'Cache', variant: 'secondary' } })

    // Pressing [ X/T | Y/T ] on macOS Row 2 opens the Background pane.
    await afterTurn?.press('env-bg')
    expect(w.openedPanes).toEqual([{ id: 'tw-background', title: 'Background tasks' }])
  })

  test('row1Environment show enables Row 1 on macOS', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/Users/dev/proj',
      repo: gitRepo('/Users/dev/proj'),
      files: { '/Users/dev/proj/.git/HEAD': 'ref: refs/heads/feat/mac\n' },
    })
    await $.session.start(bandSession)
    const band = await bandOf($, { columns: 120 })
    expect(findByKey(band?.tree, 'env-row')).toBeDefined()
    expect(band?.buttons.map(b => b.key)).toEqual(['env-folder', 'env-branch', 'weather-headroom', 'env-bg', 'band-cache'])
  })

  test('row1Environment hide omits Row 1', { options: { row1Environment: 'hide' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/Users/dev/proj',
      repo: gitRepo('/Users/dev/proj'),
      files: { '/Users/dev/proj/.git/HEAD': 'ref: refs/heads/feat/mac\n' },
    })
    await $.session.start(bandSession)
    const band = await bandOf($, { columns: 120 })
    expect(findByKey(band?.tree, 'env-row')).toBeUndefined()
    expect(band?.buttons.map(b => b.key)).toEqual(['weather-headroom', 'env-bg', 'band-cache'])
  })
})

async function paneOf(
  $: Engine,
  id: 'tw-context' | 'tw-background' | 'tw-cache',
  over: { surface?: 'desktop' | 'terminal' | 'vscode'; placement?: 'dock' | 'inline'; columns?: number } = {},
) {
  const ui = await $.ui.mount({
    plugin: 'token-weather-mac',
    surface: over.surface ?? 'desktop',
    component: 'Pane',
    requestId: id,
    props: {
      title: id,
      isFocused: true,
      bodyColumns: over.columns ?? 80,
      placement: over.placement ?? 'dock',
      scroll: { bodyRows: 24, offset: 0 },
      view: {},
    },
  })
  const read = async () => {
    const tree = await ui.drawn()
    const buttons = (await ui.findAll({ type: 'Button' })).map(b => ({ key: b.key, label: b.text, props: b.props }))
    return {
      text: textElements(tree).map(shownText).join('\n'),
      buttons,
      tree,
    }
  }
  const initial = await read()
  return {
    ...initial,
    read,
    press: (key: string) => ui.press({ key }),
    select: (key: string, value: string) => ui.select({ key, value }),
    unmount: () => ui.unmount(),
  }
}

describe('interactive panes (T9)', () => {
  test('clicking headroom opens read-only Context and compaction Cycle-First dashboard without running /compact', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 400000 }
    let bdTokens = 400000
    const messages: SessionMessage[] = [
      { role: 'user', text: 'Run the test suite and inspect register.ts', toolUses: [] },
      {
        role: 'assistant',
        text: 'Checking tests and source.',
        toolUses: [
          { tool_use_id: 'b1', tool: 'Bash', input: { command: 'claude plugin test' }, result: { stdout: 'x'.repeat(16000) } },
          { tool_use_id: 'r1', tool: 'Read', input: { file_path: 'register.ts' }, result: 'y'.repeat(8000) },
        ],
      },
    ]
    const w = world(on, { live, rawMax: 512000, free: 63100, breakdownTotalTokens: () => bdTokens, messages })
    on('command.run', { command: 'compact' }, () => {
      bdTokens = 222900
      live.tokens = 222900
      messages.splice(0, messages.length, { role: 'user', text: 'Compacted summary', toolUses: [] })
      return { text: 'Compacted session' }
    })
    await $.session.start(bandSession)
    live.tokens = 428900
    bdTokens = 428900
    await $.turn.complete(turn({ usage: usage({ input_tokens: 1200, output_tokens: 3400, cache_read_input_tokens: 400000, cache_creation_input_tokens: 24300 }) }))

    const band = await bandOf($)
    await band?.press('weather-headroom')
    expect(w.openedPanes).toEqual([{ id: 'tw-context', title: 'Context and compaction' }])

    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('428.9k / 512k (84%)')
    expect(pane.text).toContain('63.1k (12.3%) to auto-compact')
    expect(pane.text).toContain('Cycle #1 · since load')
    expect(pane.text).toContain('+28.9k over 1 turn')
    expect(pane.text).toContain('Largest text additions this cycle')
    expect(pane.text).toContain('Total +')
    expect(pane.text).toContain('Bash outputs')
    expect(pane.text).toContain('Read files')
    expect(pane.text).toContain('Session token breakdown')
    expect(pane.text).toContain('1.2k')
    expect(pane.text).toContain('3.4k')
    expect(pane.text).toContain('400k')
    expect(pane.text).toContain('24.3k')
    expect(pane.text).not.toContain('Context window composition')
    expect(pane.text).toContain('never runs /compact')
    // Single stacked proportional bar renders one segmented Svg plus legend rows in left-to-right bar order.
    const treeJson = JSON.stringify(pane.tree)
    expect(treeJson).toContain('tw-cycle-clip')
    expect(treeJson).toContain('#3987e5')
    expect(treeJson).toContain('#d95926')
    expect(treeJson.indexOf('#3987e5')).toBeLessThan(treeJson.indexOf('#d95926'))
    expect(pane.text.indexOf('Read files')).toBeLessThan(pane.text.indexOf('Bash outputs'))
    expect(pane.text).toMatch(/Read files\n\+2k \(\d+\.\d%\)/)
    expect(pane.text).toMatch(/Bash outputs\n\+4k \(\d+\.\d%\)/)

    // Expanding Recent turns reveals per-turn delta, cache hit, and top driver.
    await pane.press('ctx-toggle-turns')
    expect((await pane.read()).text).toContain('T1 · +28.9k')
    expect((await pane.read()).text).toContain('Bash (4k)')

    // Manual /compact resets the cycle counter and drivers while preserving session token totals.
    await $.command.run(run('compact', ''))
    const afterCompact = await pane.read()
    expect(afterCompact.text).toContain('222.9k / 512k (44%)')
    expect(afterCompact.text).toContain('Cycle #2 · manual /compact (-206k)')
    expect(afterCompact.text).toContain('0 turns in new cycle')
    expect(afterCompact.text).toContain('Counter reset after compaction')
    expect(afterCompact.text).toContain('400k')

    await pane.press('ctx-close')
    expect(w.closedPanes).toEqual(['tw-context'])
    await pane.unmount()

    // Terminal surface renders cleanly without Svg.
    const termPane = await paneOf($, 'tw-context', { surface: 'terminal' })
    expect(termPane.text).toContain('222.9k / 512k (44%)')
    expect(termPane.text).toContain('Session token breakdown')
    await termPane.unmount()

    // Inline placement renders cleanly without Svg.
    const inlinePane = await paneOf($, 'tw-context', { placement: 'inline' })
    expect(inlinePane.text).toContain('222.9k / 512k (44%)')
    await inlinePane.unmount()

    // /clear resets both cycle and session token totals.
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    const cleared = await paneOf($, 'tw-context')
    expect(cleared.text).toContain('Cycle #1 · since load')
    expect(cleared.text).toContain('0 observed main turns')
    await cleared.unmount()
  })

  test('clicking Background x|y opens like-for-like Background tasks pane with Running and collapsible Finished transcript history', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bash-9' } }))
    const agents: AgentInfo[] = [
      ...Array.from({ length: 49 }, (_, i) => ({
        id: `done-${i}`, type: 'Explore', description: `Done ${i}`, status: 'completed' as const, name: `Done ${i}`,
        kind: 'local_agent' as const, taskStatus: 'completed' as const, label: `Done ${i}`, startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true,
      })),
      {
        id: 'a1', type: 'judge', description: 'Inspect hooks', status: 'running', name: 'Inspect hooks',
        kind: 'local_agent' as const, taskStatus: 'running' as const, label: 'Inspect hooks', startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true,
      },
    ]
    const messages: SessionMessage[] = [
      {
        role: 'assistant',
        text: '',
        toolUses: [
          {
            tool_use_id: 'tu-agent-1',
            tool: 'Agent',
            input: { description: 'Stage B judge audit against PLAN.md', subagent_type: 'judge' },
            result: { text: 'ok' },
            agentId: 'a-hist',
            durationMs: 311000,
          },
          {
            tool_use_id: 'tu-bash-1',
            tool: 'Bash',
            input: { command: 'npm test', description: 'Run plugin tests' },
            result: 'failed',
            isError: true,
          },
          {
            tool_use_id: 'tu-preload-bg',
            tool: 'Bash',
            input: { command: 'npm run watch', description: 'Pre-load watcher' },
            result: { backgroundTaskId: 'preload-1' },
          },
        ],
      },
    ]
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: { root: '/work', remote: null, internal: false, name: null },
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
      agents,
      messages,
    })
    await $.session.start(bandSession)
    await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Dev server' })

    const band = await bandOf($)
    await band?.press('env-bg')
    expect(w.openedPanes).toEqual([{ id: 'tw-background', title: 'Background tasks' }])

    const pane = await paneOf($, 'tw-background')
    expect(pane.text).toContain('Running 2')
    expect(pane.text).toContain('Inspect hooks')
    expect(pane.text).toContain('judge · running')
    expect(pane.text).toContain('Dev server')
    expect(pane.text).toContain('▾ Finished 51')
    expect(pane.text).toContain('Stage B judge audit against PLAN.md')
    expect(pane.text).toContain('5m 11s')
    expect(pane.text).toContain('Run plugin tests')
    expect(pane.text).toContain('Failed')
    expect(pane.text).not.toContain('Pre-load watcher')
    expect(pane.text).toContain('Showing 50 of 51 finished tasks.')
    expect(pane.text).toContain('Pre-load shells, Terminal tabs, and Workflow workers excluded')

    // Clicking a task card expands its detail; clicking Finished toggles collapse.
    // The grey `judge · completed` subtitle is visible while collapsed, so
    // expanding reveals the agent ID rather than repeating `<type> · <model>`.
    await pane.press('bg-item-a-hist')
    expect((await pane.read()).text).toContain('id a-hist')
    await pane.press('bg-toggle-finished')
    const collapsed = (await pane.read()).text
    expect(collapsed).toContain('▸ Finished 51')
    expect(collapsed).not.toContain('Stage B judge audit against PLAN.md')

    await pane.press('bg-close')
    expect(w.closedPanes).toEqual(['tw-background'])
    await pane.unmount()
  })

  test('Background tasks pane shows in-flight foreground Bash calls under Running, ticks elapsed time live, nests subagent calls, and isolates /clear', { options: { environmentRow: 'show' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let releaseBash!: () => void
    let releasePreClear!: () => void
    on('tool.call', { tool: 'Bash' }, async ($, e) => {
      const cmd = String((e as { command?: string }).command ?? '')
      if (cmd.includes('subagent-cmd')) return { result: { stdout: 'ok', stderr: '', interrupted: false } }
      if (cmd.includes('sleep 10')) {
        await new Promise<void>(resolve => { releasePreClear = resolve })
        return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'stale-bg' } }
      }
      await new Promise<void>(resolve => { releaseBash = resolve })
      return { result: { stdout: 'ok', stderr: '', interrupted: false } }
    })
    const agents: AgentInfo[] = [
      {
        id: 'a1', type: 'judge', description: 'Audit code', status: 'running', name: 'Audit code',
        kind: 'local_agent' as const, taskStatus: 'running' as const, label: 'Audit code', startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true,
      },
    ]
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: { root: '/work', remote: null, internal: false, name: null },
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
      agents,
    })
    await $.session.start(bandSession)

    // Subagent Bash call nests under the subagent instead of polluting top-level Finished.
    await $.tool.call({ tool: 'Bash', command: 'subagent-cmd', description: 'Subagent check', agentId: 'a1' } as any)

    const pendingCall = $.tool.call({ tool: 'Bash', command: 'claude plugin test', description: 'Run plugin tests' })
    await Promise.resolve()
    await clock.advance(6000)

    const band = await bandOf($)
    await band?.press('env-bg')
    const pane = await paneOf($, 'tw-background')
    expect(pane.text).toContain('Running 2')
    expect(pane.text).toContain('Run plugin tests')
    expect(pane.text).toContain('6s')
    expect(pane.text).not.toContain('Subagent check')

    // Expanding the subagent reveals its nested child task.
    await pane.press('bg-item-a1')
    expect((await pane.read()).text).toContain('Subagent check')

    // Live ticker advances elapsed time while the pane stays open.
    await clock.advance(3000)
    await flush()
    expect((await pane.read()).text).toContain('9s')

    releaseBash()
    await pendingCall
    const after = await pane.read()
    expect(after.text).toContain('Running 1')
    expect(after.text).toContain('▾ Finished 1')
    expect(after.text).toContain('Run plugin tests')
    await pane.press('bg-close')
    await pane.unmount()

    // Delayed pre-clear Bash completion must NOT repopulate post-/clear state.
    const preClearCall = $.tool.call({ tool: 'Bash', command: 'sleep 10', description: 'Pre-clear bg' })
    await Promise.resolve()
    agents.length = 0
    await $.session.end({ reason: 'clear', sessionId: 'S2', resume: {} as any })
    releasePreClear()
    await preClearCall
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label).toBe(' 0/0 | 0/0 ')
  })

  test('zero-input turn.step preserves live context via refreshWindow instead of wiping fill to zero, and usage-less turn.complete preserves last measured cache snapshot', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 20000 }
    const w = world(on, {
      live,
      rawMax: 100000,
      stepUsage: index => index === 0
        ? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: MODEL }
        : { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: MODEL },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ input_tokens: 100, cache_read_input_tokens: 9900, cache_creation_input_tokens: 0 }) }))
    expect((await bandOf($))?.weatherRight).toBe('1 call / cache 9.9k / 99%  0/0 | 0/0')

    // Zero-input step must NOT wipe live context to 0; it refreshes from $.session.usage() instead.
    live.tokens = 25000
    await callStep($, 0)
    expect((await bandOf($))?.weatherLeft).toContain('25k / 100k (25%)')
    expect((await bandOf($))?.weatherLeft).not.toContain('0 / 100k')

    // Usage-less turn.complete after 2 steps must NOT mix 2 calls with previous turn's cache 9.9k.
    await callStep($, 1)
    await $.turn.complete(turn({ usage: undefined }))
    expect((await bandOf($))?.weatherRight).toBe('1 call / cache 9.9k / 99%  0/0 | 0/0')
    expect(w.status.at(-1)).toContain('session 9.9k, 99% hit')
  })

  test('Cache pane shows live summary on open, runs report/diagnostic, and rejects stale or canceled warming confirmations', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: '/work',
      repo: { root: '/work', remote: null, internal: false, name: null },
      files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())

    const band = await bandOf($)
    await band?.press('band-cache')
    expect(w.openedPanes).toEqual([{ id: 'tw-cache', title: 'Cache' }])
    expect(w.forks).toEqual([])
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')

    // Live context and last-turn cache summary appear immediately on open, with 3 structured rows.
    const pane = await paneOf($, 'tw-cache')
    expect(pane.text).toContain('Context: 200k / 512k (39%) · 1 call / cache 200k / 99%')
    expect(pane.text).toContain('View cache report')
    expect(pane.text).toContain('/tw-cache-tax')
    expect(pane.text).toContain('Check pricing sources')
    expect(pane.text).toContain('/tw-cache-tax-diagnostic')
    expect(pane.text).toContain('Keep the cache warm')
    expect(pane.text).toContain('/tw-keepwarm')

    await pane.press('cache-report')
    expect((await pane.read()).text).toContain('200,000 tokens served from cache this turn')

    await pane.press('cache-diag')
    expect((await pane.read()).text).toContain('Pricing diagnostic (read-only)')
    expect(w.forks).toEqual([])

    // Review warming -> Cancel removes confirm button and leaves warming unarmed.
    await pane.select('cache-win-select', '90m')
    await pane.press('cache-warm-review')
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')
    await pane.press('cache-warm-cancel')
    expect((await pane.read()).buttons.map(b => b.key)).not.toContain('cache-warm-confirm')
    expect((await pane.read()).text).toContain('Canceled. Warming was not armed.')
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')

    // Changing duration after review also revokes the pending confirmation.
    await pane.press('cache-warm-review')
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')
    await pane.select('cache-win-select', '6h')
    expect((await pane.read()).buttons.map(b => b.key)).not.toContain('cache-warm-confirm')
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')

    // Closing after review revokes confirmation on reopen.
    await pane.press('cache-warm-review')
    await pane.press('cache-close')
    await pane.unmount()
    await band?.press('band-cache')
    const afterClose = await paneOf($, 'tw-cache')
    expect(afterClose.buttons.map(b => b.key)).not.toContain('cache-warm-confirm')

    // Review warming -> Confirm arm arms the selected 90m window, then Turn off disarms.
    await afterClose.select('cache-win-select', '90m')
    await afterClose.press('cache-warm-review')
    await afterClose.press('cache-warm-confirm')
    expect(w.status.at(-1)).toBe('on · ends 2:30pm · ping at 1:50pm · session 200k, 99% hit')

    await afterClose.press('cache-warm-off')
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')
    await afterClose.press('cache-close')
    await afterClose.unmount()

    const inlinePane = await paneOf($, 'tw-cache', { placement: 'inline' })
    expect(inlinePane.text).toContain('Warming: unarmed · session 200k, 99% hit')
    await inlinePane.unmount()

    // Reopening Cache clears stale output and confirmation state.
    await band?.press('band-cache')
    const reopened = await paneOf($, 'tw-cache')
    expect(reopened.text).not.toContain('keepwarm is off')
    await reopened.press('cache-close')
    await reopened.unmount()

    // Terminal surface renders the same 3-row Cache pane without Svg.
    const termPane = await paneOf($, 'tw-cache', { surface: 'terminal' })
    expect(termPane.text).toContain('View cache report')
    expect(termPane.text).toContain('Keep the cache warm')
    await termPane.unmount()
  })

  test('confirmWarm rejects retained stale, canceled, duration-changed, and repeated closures', async () => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    const onMock = ((event: string, matcherOrFn: any, maybeFn?: any) => {
      const fn = typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn
      const matcher = typeof matcherOrFn === 'function' ? undefined : matcherOrFn
      hooks.push({ event, matcher, fn })
      return { catch: () => {} }
    }) as unknown as On
    register(onMock, {})

    const storeWrites: string[] = []
    const fakeUi = {
      Box: (props: any) => ({ type: 'Box', props, children: props.children ?? [] }),
      Text: (props: any) => ({ type: 'Text', props, children: props.children ?? [] }),
      Button: (props: any) => ({ type: 'Button', props, children: props.children ?? [] }),
      Select: (props: any) => ({ type: 'Select', props, children: props.children ?? [] }),
      Svg: (props: any) => ({ type: 'Svg', props, children: props.children ?? [] }),
    }
    const fake$ = {
      clock: { now: async () => START, after: () => ({ cancel: () => {} }) },
      store: {
        get: async () => undefined,
        set: async (k: string) => { storeWrites.push(k) },
        delete: async () => {},
      },
      ui: {
        resolve: () => fakeUi,
        status: () => {},
        invalidate: () => {},
        close: async () => {},
      },
    }
    const cacheHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')
    expect(cacheHook).toBeDefined()
    const renderCache = () => cacheHook!.fn(fake$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    const findEl = (node: any, type: string, key: string): any => {
      if (!node || typeof node !== 'object') return undefined
      if (node.type === type && node.props?.key === key) return node
      for (const c of Array.isArray(node.children) ? node.children : []) {
        const hit = findEl(c, type, key)
        if (hit) return hit
      }
      return undefined
    }

    // 1. Capture confirm closure, cancel, then invoke retained closure -> must NOT arm.
    await findEl(renderCache(), 'Button', 'cache-warm-review').props.onPress()
    const staleAfterCancel = findEl(renderCache(), 'Button', 'cache-warm-confirm').props.onPress
    await findEl(renderCache(), 'Button', 'cache-warm-cancel').props.onPress()
    await staleAfterCancel()
    expect(storeWrites).toEqual([])
    expect(JSON.stringify(renderCache())).toContain('Confirmation expired or canceled.')

    // 2. Capture confirm closure, change duration, then invoke retained closure -> must NOT arm.
    await findEl(renderCache(), 'Button', 'cache-warm-review').props.onPress()
    const staleAfterDuration = findEl(renderCache(), 'Button', 'cache-warm-confirm').props.onPress
    await findEl(renderCache(), 'Select', 'cache-win-select').props.onSelect('90m')
    await staleAfterDuration()
    expect(storeWrites).toEqual([])

    // 3. Capture confirm closure, close pane, then invoke retained closure -> must NOT arm.
    await findEl(renderCache(), 'Button', 'cache-warm-review').props.onPress()
    const staleAfterClose = findEl(renderCache(), 'Button', 'cache-warm-confirm').props.onPress
    await findEl(renderCache(), 'Button', 'cache-close').props.onPress()
    await staleAfterClose()
    expect(storeWrites).toEqual([])

    // 4. Retained confirm from canceled review must NOT consume or arm a later same-duration review.
    await findEl(renderCache(), 'Button', 'cache-warm-review').props.onPress()
    const staleBeforeSecondReview = findEl(renderCache(), 'Button', 'cache-warm-confirm').props.onPress
    await findEl(renderCache(), 'Button', 'cache-warm-cancel').props.onPress()
    await findEl(renderCache(), 'Button', 'cache-warm-review').props.onPress()
    await staleBeforeSecondReview()
    expect(storeWrites).toEqual([])
    // The replacement review's own confirm button still works cleanly.
    const replacementConfirm = findEl(renderCache(), 'Button', 'cache-warm-confirm').props.onPress
    await replacementConfirm()
    expect(storeWrites.length).toBeGreaterThan(0)
    const writesAfterFirst = storeWrites.length
    await replacementConfirm()
    expect(storeWrites.length).toBe(writesAfterFirst)

    // 5. /clear during async clock lookup aborts armFromPane without writing deadline for new session.
    let releaseClock!: () => void
    let blockFirstClock = true
    let sid = 'S1'
    const asyncHooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      const fn = typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn
      const matcher = typeof matcherOrFn === 'function' ? undefined : matcherOrFn
      asyncHooks.push({ event, matcher, fn })
      return { catch: () => {} }
    }) as unknown as On, {})
    const asyncWrites: Array<{ key: string; value: unknown }> = []
    const async$ = {
      clock: {
        now: () => {
          if (blockFirstClock) {
            blockFirstClock = false
            return new Promise<number>(resolve => { releaseClock = () => resolve(START) })
          }
          return Promise.resolve(START)
        },
        after: () => ({ cancel: () => {} }),
      },
      session: { id: async () => sid, root: async () => '', surfaces: async () => ['desktop'] },
      agent: { list: async () => [] },
      store: {
        get: async () => undefined,
        set: async (k: string, v: unknown) => { asyncWrites.push({ key: k, value: v }) },
        delete: async () => {},
      },
      ui: { resolve: () => fakeUi, status: () => {}, invalidate: () => {}, close: async () => {} },
    }
    const asyncCacheHook = asyncHooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')!
    const asyncClearHook = asyncHooks.find(h => h.event === 'session.end')!
    const renderAsyncCache = () => asyncCacheHook.fn(async$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    await findEl(renderAsyncCache(), 'Button', 'cache-warm-review').props.onPress()
    const pendingConfirm = findEl(renderAsyncCache(), 'Button', 'cache-warm-confirm').props.onPress()
    sid = 'S2'
    await asyncClearHook.fn(async$, { reason: 'clear' }, async () => ({}))
    releaseClock()
    await pendingConfirm
    expect(asyncWrites).toEqual([])

    // 6. Changing duration during async clock lookup after valid 6h confirm still arms reviewed 6h, never unreviewed 90m.
    blockFirstClock = true
    await findEl(renderAsyncCache(), 'Button', 'cache-warm-review').props.onPress()
    const pending6hConfirm = findEl(renderAsyncCache(), 'Button', 'cache-warm-confirm').props.onPress()
    await findEl(renderAsyncCache(), 'Select', 'cache-win-select').props.onSelect('90m')
    releaseClock()
    await pending6hConfirm
    expect(asyncWrites).toEqual([{ key: 'token-weather:deadline:S2', value: START + 6 * HOUR }])
  })

  test('headroom button uses translucent forecast tint on desktop and underline on terminal, /compact refreshes context immediately, and prompt.submit catches out-of-band compaction', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 503500 }
    let bdTokens = 503500
    const w = world(on, { live, rawMax: 512000, breakdownTotalTokens: () => bdTokens })
    on('command.run', { command: 'compact' }, () => {
      // Simulate /compact shrinking context by ~25% (503.5k -> 376.5k) while live.tokens is still stale.
      bdTokens = 376500
      return { text: 'Compacted session' }
    })

    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 503500, cache_creation_input_tokens: 0 }) }))
    const before = await bandOf($)
    const headroomWrap = findByKey(before?.tree, 'weather-headroom-wrap')
    expect(headroomWrap?.props).toMatchObject({ backgroundColor: 'rgba(223, 142, 134, 0.12)' })
    expect(headroomWrap?.hover).toMatchObject({ backgroundColor: 'rgba(128, 128, 128, 0.22)' })
    expect(headroomWrap?.children).toHaveLength(1)
    const headroomNode = findByKey(headroomWrap, 'weather-headroom')
    expect(headroomNode?.props).toMatchObject({ plain: true })
    expect(headroomNode?.children?.[0]).toMatchObject({ type: 'Text', props: { color: 'red' } })
    expect(before?.text).toContain('503.5k / 512k (98%)')

    const termBefore = await bandOf($, { surface: 'terminal' })
    expect(findByKey(termBefore?.tree, 'weather-headroom-wrap')).toBeUndefined()
    expect(findByKey(termBefore?.tree, 'weather-headroom')?.children?.[0]).toMatchObject({ type: 'Text', props: { underline: true } })

    // /compact updates the band immediately from breakdown.totalTokens even before the next turn.
    await $.command.run(run('compact', ''))
    const afterCompact = await bandOf($)
    const compactWrap = findByKey(afterCompact?.tree, 'weather-headroom-wrap')
    expect(compactWrap?.props).toMatchObject({ backgroundColor: 'rgba(124, 167, 233, 0.11)' })
    expect(compactWrap?.hover).toMatchObject({ backgroundColor: 'rgba(128, 128, 128, 0.22)' })
    expect(compactWrap?.children).toHaveLength(1)
    const compactHeadroom = findByKey(compactWrap, 'weather-headroom')
    expect(compactHeadroom?.props).toMatchObject({ plain: true, dimColor: true })
    expect(compactHeadroom?.children?.[0]).toMatchObject({ type: 'Text', props: { dimColor: true } })
    expect(afterCompact?.text).toContain('376.5k / 512k (74%)')
    expect(afterCompact?.text).toContain('115.5k (22.6%) to go')

    // Post-compaction rewrite on the next turn is exempted even though compaction shrank <50%.
    live.tokens = 376500
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 376500 }) }))
    expect(w.status.at(-1) ?? '').not.toMatch(/cold write/)

    // Out-of-band compaction (live.tokens cleared, breakdown dropped) refreshes on prompt.submit before turn.step returns.
    live.tokens = undefined
    bdTokens = 222900
    await $.prompt.submit(prompt('continue'))
    const onPrompt = await bandOf($)
    expect(onPrompt?.text).toContain('222.9k / 512k (44%)')
  })

  test('session.measure, CommandOutput, prompt.submit /compact, delayed command.run, and openPane sync band and cycle without double-counting', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 502700 }
    let bdTokens = 502700
    const messages: SessionMessage[] = [
      { role: 'user', text: 'Inspect codebase', toolUses: [] },
      {
        role: 'assistant',
        text: 'Reading files.',
        toolUses: [
          { tool_use_id: 'r1', tool: 'Read', input: { file_path: 'register.ts' }, result: 'x'.repeat(40000) },
        ],
      },
    ]
    const w = world(on, { live, rawMax: 512000, breakdownTotalTokens: () => bdTokens, messages })
    on('command.run', { command: 'compact' }, () => ({ text: 'Compacted session' }))
    await $.session.start(bandSession)
    expect((await bandOf($))?.text).toContain('502.7k / 512k (98%)')

    // 1. session.measure catches compaction even when command.run never fired and transcript kept pre-compact rows.
    live.tokens = undefined
    bdTokens = 82200
    await $.session.measure({ context: { window: 1000000 }, rateLimits: [], changed: ['context', 'cost'] })
    const afterMeasure = await bandOf($)
    expect(afterMeasure?.text).toContain('82.2k / 512k (16%)')
    expect(afterMeasure?.text).toContain('409.8k (80.0%) to go')

    // CommandOutput for compact upgrades the cycle label to manual without double-incrementing Cycle #2.
    const cmdOut = await $.ui.mount({
      plugin: 'token-weather-mac',
      surface: 'desktop',
      component: 'CommandOutput',
      requestId: 'cmd-compact-1',
      props: { command: 'compact', args: '', text: 'Compacted session', isErrored: false },
    })
    await clock.advance(10)
    await flush()
    await cmdOut.unmount()

    await (await bandOf($))?.press('weather-headroom')
    const paneAfterMeasure = await paneOf($, 'tw-context')
    expect(paneAfterMeasure.text).toContain('82.2k / 512k (16%)')
    expect(paneAfterMeasure.text).toContain('Cycle #2 · manual /compact (-420.5k)')
    expect(paneAfterMeasure.text).toContain('Counter reset after compaction')
    await paneAfterMeasure.press('ctx-close')
    await paneAfterMeasure.unmount()

    // 2. Clicking headroom after an unannounced out-of-band compaction syncs BOTH the pane and the band.
    live.tokens = 400000
    bdTokens = 400000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 400000, cache_creation_input_tokens: 0 }) }))
    live.tokens = undefined
    bdTokens = 150000
    await (await bandOf($))?.press('weather-headroom')
    const syncedBand = await bandOf($)
    expect(syncedBand?.text).toContain('150k / 512k (29%)')
    const syncedPane = await paneOf($, 'tw-context')
    expect(syncedPane.text).toContain('150k / 512k (29%)')
    expect(syncedPane.text).toContain('Cycle #3')
    await syncedPane.press('ctx-close')
    await syncedPane.unmount()

    // 3. Delayed command.run compact (usage updates 400ms after next(e) resolves) catches up via recheck timer.
    await $.command.run(run('compact', ''))
    bdTokens = 90000
    await clock.advance(400)
    await flush()
    expect((await bandOf($))?.text).toContain('90k / 512k (18%)')

    // 4. prompt.submit with /compact text refreshes after next(e) resolves (even without CommandOutput).
    bdTokens = 60000
    await $.prompt.submit(prompt('/compact'))
    expect((await bandOf($))?.text).toContain('60k / 512k (12%)')

    // 5. AbovePrompt isWorking true -> false without turn.complete triggers 50ms sync.
    bdTokens = 45000
    await bandOf($, { isWorking: true })
    await bandOf($, { isWorking: false })
    await clock.advance(50)
    await flush()
    expect((await bandOf($))?.text).toContain('45k / 512k (9%)')
    expect(w.invalidations.length).toBeGreaterThan(0)
  })

  test('cycle attribution falls back to explicitly partial last-turn attribution when 4096-entry window saturates or boundary shifts', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    const messages: SessionMessage[] = Array.from({ length: 4096 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      text: i === 4094 ? 'Latest prompt' : `Old message ${i}`,
      toolUses: i === 4095
        ? [{ tool_use_id: 'r-last', tool: 'Read', input: { file_path: 'a.ts' }, result: 'x'.repeat(8000) }]
        : [],
    }))
    world(on, { live, rawMax: 512000, messages })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 }) }))

    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('Partial (last turn+)')
    expect(pane.text).toContain('Read files')
    expect(pane.text).not.toContain('Total +')
    await pane.unmount()
  })

  test('cycle attribution falls back to explicitly partial last-turn attribution when boundary fingerprint shifts without count drop', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    const messages: SessionMessage[] = [
      { role: 'user', text: 'Pre-compact prompt', toolUses: [] },
      { role: 'assistant', text: 'Pre-compact reply', toolUses: [{ tool_use_id: 'old-1', tool: 'Bash', input: { command: 'ls' }, result: 'x'.repeat(12000) }] },
    ]
    world(on, { live, rawMax: 512000, messages })
    on('command.run', { command: 'compact' }, () => ({ text: 'Compacted' }))
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 400000, cache_creation_input_tokens: 0 }) }))

    live.tokens = 120000
    await $.command.run(run('compact', ''))

    // Simulate an out-of-band transcript rewrite that keeps length >= cycleStartMsgCount (2)
    // while replacing the boundary message at index 1 and adding a new turn.
    messages[1] = { role: 'assistant', text: 'Rewritten summary', toolUses: [] }
    messages.push(
      { role: 'user', text: 'Post-compact prompt', toolUses: [] },
      { role: 'assistant', text: 'Reading', toolUses: [{ tool_use_id: 'new-1', tool: 'Read', input: { file_path: 'a.ts' }, result: 'y'.repeat(4000) }] },
    )
    live.tokens = 130000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 130000, cache_creation_input_tokens: 0 }) }))

    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('Partial (last turn+)')
    expect(pane.text).toContain('Read files')
    expect(pane.text).not.toContain('Bash outputs')
    await pane.unmount()
  })

  test('band buttons toggle open/close on second click and turn.step prefers updated live context.tokens over inflated step usage', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 173200 }
    const w = world(on, {
      live,
      rawMax: 512000,
      stepUsage: () => ({
        input_tokens: 100,
        cache_read_input_tokens: 230500,
        cache_creation_input_tokens: 0,
        output_tokens: 40,
      }),
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 173200, cache_creation_input_tokens: 0 }) }))

    // First click opens each pane; second click while shown closes it; clicking a hidden tab brings it to front.
    const band = await bandOf($)
    await band?.press('weather-headroom')
    expect(w.openedPanes.at(-1)?.id).toBe('tw-context')
    await band?.press('weather-headroom')
    expect(w.closedPanes.at(-1)).toBe('tw-context')

    await band?.press('env-bg')
    expect(w.openedPanes.at(-1)?.id).toBe('tw-background')
    await band?.press('band-cache')
    expect(w.openedPanes.at(-1)?.id).toBe('tw-cache')
    // Background is now a hidden tab behind Cache -> clicking Background brings it to front instead of closing it.
    await band?.press('env-bg')
    expect(w.openedPanes.at(-1)?.id).toBe('tw-background')
    // Clicking Background again while shown closes it.
    await band?.press('env-bg')
    expect(w.closedPanes.at(-1)).toBe('tw-background')
    // Cache is now shown again -> clicking Cache closes it.
    await band?.press('band-cache')
    expect(w.closedPanes.at(-1)).toBe('tw-cache')

    // When $.session.usage().context.tokens updates mid-turn, turn.step uses it instead of inflated stepCtx.
    live.tokens = 180000
    await callStep($, 0)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('180k / 512k (35%)')
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).not.toContain('230.6k')
  })

  test('turn.step ignores multi-response serverToolUses sums and preferBreakdown keeps fresh live tokens after compact', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 173200 }
    let bdTokens = 173200
    let serverTools: readonly TurnStepServerToolUse[] | undefined = [{ id: 'st1', name: 'web_search', input: { query: 'test' }, startedAt: START, endedAt: START + 100 }]
    world(on, {
      live,
      rawMax: 512000,
      breakdownTotalTokens: () => bdTokens,
      stepUsage: () => ({
        input_tokens: 100,
        cache_read_input_tokens: 346300,
        cache_creation_input_tokens: 0,
        output_tokens: 40,
      }),
      stepServerToolUses: () => serverTools,
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 173200, cache_creation_input_tokens: 0 }) }))

    // Multi-response step (serverToolUses present, live unchanged) must not jump band to 2x summed usage.
    await callStep($, 0)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('173.2k / 512k (34%)')
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).not.toContain('346.4k')

    // Even without serverToolUses, a >=1.8x jump while live.tokens is unchanged is treated as a multi-response sum.
    serverTools = undefined
    await callStep($, 1)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('173.2k / 512k (34%)')

    // When live.tokens already dropped after compaction, preferBreakdown must not overwrite exact live with summary estimate.
    live.tokens = 64800
    bdTokens = 86900
    await $.session.measure({
      context: { tokens: 64800, window: 512000, percent: 13 },
      rateLimits: [],
      changed: ['context'],
    })
    expect((await bandOf($))?.weatherLeft).toContain('64.8k / 512k (13%)')
    expect((await bandOf($))?.weatherLeft).not.toContain('86.9k')
  })

  test('falls back to breakdown full when context.tokens is absent, preserves full across zero-input turn.step, and falls back to summary on error', async ($, on) => {
    mock.clock(on, { now: START })
    let summaryTokens = 288200
    let fullTokens: number | Error = 213500
    const w = world(on, {
      live: {},
      rawMax: 512000,
      breakdownTotalTokens: () => summaryTokens,
      fullBreakdownTotalTokens: () => {
        if (fullTokens instanceof Error) throw fullTokens
        return fullTokens
      },
      stepUsage: () => ({
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 120,
      }),
    })
    await $.session.start(bandSession)
    expect((await bandOf($))?.weatherLeft).toContain('213.5k / 512k (42%)')
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(1)

    // Zero-input turn.step must NOT call breakdown: 'full' and must NOT overwrite 213.5k with summary's 288.2k.
    const fullCallsBeforeStep = w.usageArgs.filter(a => a?.breakdown === 'full').length
    await callStep($, 0)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsBeforeStep)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('213.5k / 512k (42%)')
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).not.toContain('288.2k')

    // When summary grows mid-turn on a zero-input gateway (<25k since last full), turn.step advances by summary delta without calling full.
    summaryTokens = 294000
    await callStep($, 1)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsBeforeStep)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('219.3k / 512k (43%)')
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).not.toContain('294k')

    // Zero-input turn.complete refreshes via breakdown: 'full' once and records accurate deltaCtx in Recent turns.
    fullTokens = 218000
    await $.turn.complete(turn({ usage: usage({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 120 }) }))
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsBeforeStep + 1)
    expect((await bandOf($))?.weatherLeft).toContain('218k / 512k (43%)')
    const pane = await paneOf($, 'tw-context')
    await pane.press('ctx-toggle-turns')
    expect((await pane.read()).text).toContain('T1 · +4.5k')
    await pane.unmount()

    // If breakdown: 'full' fails, falls back cleanly to summary without throwing.
    fullTokens = new Error('count_tokens unavailable')
    summaryTokens = 295000
    await $.turn.complete(turn({ usage: usage({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 }) }))
    expect((await bandOf($))?.weatherLeft).toContain('295k / 512k (58%)')
  })

  test('mid-turn compaction on a zero-input gateway re-anchors once via breakdown full instead of jumping to raw summary', async ($, on) => {
    mock.clock(on, { now: START })
    let summaryTokens = 520000
    let fullTokens: number | Error = 405700
    const w = world(on, {
      live: {},
      rawMax: 512000,
      breakdownTotalTokens: () => summaryTokens,
      fullBreakdownTotalTokens: () => {
        if (fullTokens instanceof Error) throw fullTokens
        return fullTokens
      },
      stepUsage: () => ({
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 120,
      }),
    })
    await $.session.start(bandSession)
    expect((await bandOf($))?.weatherLeft).toContain('405.7k / 512k (79%)')
    const fullCallsBefore = w.usageArgs.filter(a => a?.breakdown === 'full').length

    // Mid-turn compaction drops summary >50% (520k -> 104.4k); turn.step re-anchors once via full (73.7k).
    summaryTokens = 104400
    fullTokens = 73700
    await callStep($, 0)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsBefore + 1)
    const afterCompactStep = await bandOf($, { isWorking: true })
    expect(afterCompactStep?.weatherLeft).toContain('73.7k / 512k (14%)')
    expect(afterCompactStep?.weatherLeft).not.toContain('104.4k')

    // Subsequent steps in the same turn advance by summary delta from 73.7k without calling full again (<25k growth).
    summaryTokens = 110000
    await callStep($, 1)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsBefore + 1)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('79.3k / 512k (15%)')

    // turn.complete still detects the compaction against lastCompletedCtx (405.7k -> 78k).
    fullTokens = 78000
    await $.turn.complete(turn({ usage: usage({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 120 }) }))
    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('Cycle #2')
    await pane.unmount()
  })

  test('cumulative multi-step summary growth >=25k on a zero-input gateway re-anchors via breakdown full and throttles on error', async ($, on) => {
    mock.clock(on, { now: START })
    let summaryTokens = 135000
    let fullTokens: number | Error = 99700
    const w = world(on, {
      live: {},
      rawMax: 512000,
      breakdownTotalTokens: () => summaryTokens,
      fullBreakdownTotalTokens: () => {
        if (fullTokens instanceof Error) throw fullTokens
        return fullTokens
      },
      stepUsage: () => ({
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 120,
      }),
    })
    await $.session.start(bandSession)
    expect((await bandOf($))?.weatherLeft).toContain('99.7k / 512k (19%)')
    const fullCallsAtStart = w.usageArgs.filter(a => a?.breakdown === 'full').length

    // Two small steps (+10k each = +20k total) advance additively without calling full.
    summaryTokens = 145000
    await callStep($, 0)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsAtStart)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('109.7k / 512k (21%)')

    summaryTokens = 155000
    await callStep($, 1)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsAtStart)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('119.7k / 512k (23%)')

    // Crossing +25k cumulative growth since last full anchor (135k -> 162k) triggers one full re-anchor.
    summaryTokens = 162000
    fullTokens = 128400
    await callStep($, 2)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsAtStart + 1)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('128.4k / 512k (25%)')

    // If a later +25k re-anchor fails, it advances additively and does not retry full on the very next small step.
    summaryTokens = 188000
    fullTokens = new Error('count_tokens unavailable')
    await callStep($, 3)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsAtStart + 2)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('154.4k / 512k (30%)')

    summaryTokens = 192000
    await callStep($, 4)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullCallsAtStart + 2)
    expect((await bandOf($, { isWorking: true }))?.weatherLeft).toContain('158.4k / 512k (31%)')
  })
})

// Stage B correctness: lifecycle races and occupancy agreement. Each answer below
// is late on purpose, the way a slow host would be, so the test decides which of
// two overlapping operations arrives first.
describe('Stage B correctness races', () => {
  const gitRepo = (root: string): SessionRepo => ({ root, remote: null, internal: false, name: null })
  const envWorld = {
    live: { tokens: 200000 },
    rawMax: 512000,
    root: '/work',
    repo: gitRepo('/work'),
    files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
  }
  const agentRow = (id: string, status: 'running' | 'completed'): AgentInfo => ({
    id, type: 'judge', description: `Agent ${id}`, status, name: `Agent ${id}`,
    kind: 'local_agent', taskStatus: status, label: `Agent ${id}`, startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true,
  })
  const bgLabel = async ($: Engine) => (await bandOf($))?.buttons.find(b => b.key === 'env-bg')?.label
  // Lets every chained await of an operation in flight run until it parks on a held answer.
  const settle = async () => { for (let i = 0; i < 40; i++) await flush() }
  // A promise a test settles by hand.
  const latch = () => {
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    return { gate, open }
  }
  // Holds the deadline write of a warming window while `hold.on` is set.
  const heldDeadlineWrite = () => {
    const { gate, open } = latch()
    const hold = { on: false }
    return { hold, open, beforeStoreSet: async (key: string) => { if (hold.on && key === DEADLINE_KEY) await gate } }
  }

  // 1. Warming lifecycle ---------------------------------------------------------

  test('/tw-keepwarm off during an arm whose deadline write is still pending leaves nothing armed or persisted', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const held = heldDeadlineWrite()
    const w = world(on, { store, live: { tokens: 200000 }, beforeStoreSet: held.beforeStoreSet })
    await $.session.start(session)
    await $.turn.complete(turn())

    held.hold.on = true
    const arming = $.command.run(run('tw-keepwarm', '6h'))
    await flush()
    const off = await $.command.run(run('tw-keepwarm', 'off'))
    expect(off).toEqual({ text: 'keepwarm is off' })
    held.hold.on = false
    held.open()
    const armed = await arming
    await flush()

    // The older arm lost: it says so, leaves no deadline behind, and sets no timer.
    expect(armed).toEqual({ text: 'keepwarm was turned off before it started' })
    expect(store.has(DEADLINE_KEY)).toBe(false)
    await clock.advance(7 * HOUR)
    await flush()
    expect(w.forks).toEqual([])
    expect(w.status.at(-1)).toMatch(/^unarmed/)
  })

  test('session.end during an arm in flight revokes it, whatever the exit reason', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const held = heldDeadlineWrite()
    const w = world(on, { store, live: { tokens: 200000 }, beforeStoreSet: held.beforeStoreSet })
    await $.session.start(session)
    await $.turn.complete(turn())

    held.hold.on = true
    const arming = $.command.run(run('tw-keepwarm', '6h'))
    await flush()
    await $.session.end({ reason: 'logout', sessionId: 'S1', resume: {} as any })
    held.hold.on = false
    held.open()
    await arming
    await flush()

    expect(store.has(DEADLINE_KEY)).toBe(false)
    await clock.advance(7 * HOUR)
    await flush()
    expect(w.forks).toEqual([])
  })

  test('/tw-keepwarm off during a confirmed Cache pane arm cannot be overtaken by it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const held = heldDeadlineWrite()
    const w = world(on, { store, ...envWorld, beforeStoreSet: held.beforeStoreSet })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    await pane.select('cache-win-select', '90m')
    await pane.press('cache-warm-review')

    held.hold.on = true
    const confirming = pane.press('cache-warm-confirm')
    await settle()
    await $.command.run(run('tw-keepwarm', 'off'))
    held.hold.on = false
    held.open()
    await confirming
    await settle()

    expect(store.has(DEADLINE_KEY)).toBe(false)
    await clock.advance(2 * HOUR)
    await flush()
    expect(w.forks).toEqual([])
    expect(w.status.at(-1)).toBe('unarmed · session 200k, 99% hit')
  })

  test('closing the Cache pane from the band toggle revokes a pending warming review', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { ...envWorld })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    await (await bandOf($))?.press('band-cache')
    const pane = await paneOf($, 'tw-cache')
    await pane.press('cache-warm-review')
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')

    // Neither the pane's own Close nor a duration change: the band's second click closes it.
    await (await bandOf($))?.press('band-cache')
    expect(w.closedPanes).toEqual(['tw-cache'])
    await pane.unmount()
    // Drawn afresh from what the mod holds, with no reopen to clear it.
    const redrawn = await paneOf($, 'tw-cache')
    expect(redrawn.buttons.map(b => b.key)).not.toContain('cache-warm-confirm')
    await redrawn.unmount()
  })

  // 2. /clear and delayed reads ----------------------------------------------------

  test('an agent.list answered after /clear leaves the Background badge at zero', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let lists = 0
    let spawned = false
    on('agent.spawn', () => ({ model: MODEL, agentId: 'a1' }))
    world(on, {
      ...envWorld,
      agents: async () => {
        if (spawned && lists++ === 0) { await gate; return [agentRow('a1', 'running')] }
        return []
      },
    })
    await $.session.start(bandSession)

    spawned = true
    const spawning = $.agent.spawn({ prompt: 'audit' } as any)
    await settle()
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    open()
    await spawning
    await settle()

    expect(await bgLabel($)).toBe(' 0/0 | 0/0 ')
  })

  test('a branch read answered after /clear cannot overwrite the reset environment', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let repoCalls = 0
    let hold = false
    const files: Record<string, string> = { '/work/.git/HEAD': 'ref: refs/heads/stale-branch\n' }
    world(on, {
      ...envWorld,
      files,
      repo: async () => {
        if (hold && repoCalls++ === 0) { await gate; return gitRepo('/work') }
        return gitRepo('/work')
      },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())

    hold = true
    const completing = $.turn.complete(turn({ usage: usage() }))
    await settle()
    hold = false
    files['/work/.git/HEAD'] = 'ref: refs/heads/fresh-branch\n'
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    open()
    await completing
    await settle()

    const branch = (await bandOf($))?.buttons.find(b => b.key === 'env-branch')?.label ?? ''
    expect(branch).toContain('fresh-branch')
    expect(branch).not.toContain('stale-branch')
  })

  test('transcript history read after /clear leaves the Background pane empty of the old conversation', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let held = false
    let reads = 0
    const old: SessionMessage[] = [{
      role: 'assistant', text: '', toolUses: [
        { tool_use_id: 'old-1', tool: 'Bash', input: { command: 'npm test', description: 'Old conversation test run' }, result: 'failed', isError: true },
      ],
    }]
    world(on, {
      ...envWorld,
      messages: async () => {
        if (held && reads++ === 0) { await gate; return old }
        return []
      },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage() }))
    const band = await bandOf($)

    held = true
    const opening = band?.press('env-bg')
    await settle()
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    open()
    await opening
    await settle()

    const pane = await paneOf($, 'tw-background')
    expect(pane.text).not.toContain('Old conversation test run')
  })

  // 3. One occupancy reading per turn ---------------------------------------------

  test('turn.complete derives runway and delta from one full reading, never from the summed turn usage', async ($, on) => {
    mock.clock(on, { now: START })
    let fullTokens = 213500
    const w = world(on, {
      live: {}, rawMax: 512000, breakdownTotalTokens: 288200, fullBreakdownTotalTokens: () => fullTokens,
    })
    await $.session.start(bandSession)
    expect((await bandOf($))?.weatherLeft).toContain('213.5k / 512k (42%)')

    // A multi-call turn: its summed usage reads the context once per call, so the
    // aggregate input (600k) is not a size the context ever had.
    fullTokens = 218000
    const fullsBefore = w.usageArgs.filter(a => a?.breakdown === 'full').length
    await $.turn.complete(turn({ usage: usage({ input_tokens: 600000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 120 }) }))

    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(fullsBefore + 1)
    expect((await bandOf($))?.weatherLeft).toContain('218k / 512k (43%)')
    expect((await bandOf($))?.weatherLeft).not.toContain('600k')
    const pane = await paneOf($, 'tw-context')
    await pane.press('ctx-toggle-turns')
    const text = (await pane.read()).text
    expect(text).toContain('T1 · +4.5k')
    expect(text).not.toContain('386.5k')
    // No compaction was inferred, and the cycle never restarted.
    expect(text).toContain('Cycle #1 · since load')
    expect(text).not.toContain('Compact')
    await pane.unmount()
  })

  // 4. Ordinary prompts stay local -------------------------------------------------

  test('an ordinary prompt never asks for a full breakdown, keeps the full reading, and infers no phantom compaction', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let summaryTokens = 288200
    const w = world(on, {
      live: {}, rawMax: 512000, breakdownTotalTokens: () => summaryTokens, fullBreakdownTotalTokens: 213500,
    })
    await $.session.start(bandSession)
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(1)

    // Well past the old two-second rule, with a summary on a different scale.
    await clock.advance(10 * 1000)
    summaryTokens = 160000
    await $.prompt.submit(prompt('keep going'))
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(1)
    expect((await bandOf($))?.weatherLeft).toContain('213.5k / 512k (42%)')
    const pane = await paneOf($, 'tw-context')
    expect((await pane.read()).text).toContain('Cycle #1 · since load')

    // The summary itself halving is genuine shrink evidence, and still needs no full call.
    await clock.advance(10 * 1000)
    summaryTokens = 90000
    await $.prompt.submit(prompt('and again'))
    expect(w.usageArgs.filter(a => a?.breakdown === 'full')).toHaveLength(1)
    expect((await pane.read()).text).toContain('Cycle #2')
    await pane.unmount()
  })

  // 5. Async Agent launches ---------------------------------------------------------

  test('async Agent launches finish only on a terminal task notification, and never read as Done when they failed', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const launch = (tool_use_id: string, description: string, agentId: string, where: 'use' | 'result'): any => ({
      tool_use_id, tool: 'Agent', input: { description, subagent_type: 'judge' },
      result: { status: 'async_launched', agentId, description, prompt: 'p', outputFile: `/tmp/${agentId}.out` },
      ...(where === 'use' ? { agentId } : {}),
    })
    const note = (id: string, status: string): SessionMessage => ({
      role: 'user', toolUses: [],
      text: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>`,
    })
    const messages: SessionMessage[] = [
      {
        role: 'assistant', text: '', toolUses: [
          launch('tu-ok', 'Launch ok', 'ag-ok', 'use'),
          launch('tu-fail', 'Launch failed', 'ag-fail', 'result'),
          launch('tu-kill', 'Launch killed', 'ag-kill', 'use'),
          launch('tu-stop', 'Launch stopped', 'ag-stop', 'result'),
          launch('tu-none', 'Launch unreported', 'ag-none', 'use'),
          {
            tool_use_id: 'tu-sync', tool: 'Agent', input: { description: 'Sync done', subagent_type: 'judge' },
            result: { status: 'completed', agentId: 'ag-sync', prompt: 'p', content: [] }, agentId: 'ag-sync',
          } as any,
        ],
      },
      note('ag-ok', 'completed'), note('ag-fail', 'failed'), note('ag-kill', 'killed'), note('ag-stop', 'stopped'),
    ]
    world(on, { ...envWorld, messages })
    await $.session.start(bandSession)
    const band = await bandOf($)
    await band?.press('env-bg')

    const pane = await paneOf($, 'tw-background')
    const lines = pane.text.split('\n')
    expect(pane.text).toContain('▾ Finished 5')
    expect(pane.text).not.toContain('Launch unreported')
    // Completed outcomes are Done; failed, killed and stopped each say what they were.
    expect(lines.filter(l => l === 'Done')).toHaveLength(2)
    expect(lines.filter(l => l === 'Failed')).toHaveLength(1)
    expect(lines).toContain('killed')
    expect(lines).toContain('stopped')
    for (const label of ['Launch ok', 'Launch failed', 'Launch killed', 'Launch stopped', 'Sync done']) {
      expect(pane.text).toContain(label)
    }
  })

  test('live async_launched Agent tool.call without run_in_background is not recorded as Finished before completion', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    on('tool.call', { tool: 'Agent' }, () => ({
      result: { status: 'async_launched', agentId: 'ag-live-async', description: 'Live async audit', prompt: 'p', outputFile: '/tmp/ag.out' },
    }))
    world(on, { ...envWorld })
    await $.session.start(bandSession)
    await $.tool.call({ tool: 'Agent', description: 'Live async audit', subagent_type: 'judge', prompt: 'p' } as any)
    await flush()

    await (await bandOf($))?.press('env-bg')
    const pane = await paneOf($, 'tw-background')
    expect(pane.text).not.toContain('Live async audit')
    await pane.unmount()
  })

  // 6. The live elapsed clock -------------------------------------------------------

  describe('Background elapsed ticker', () => {
    async function runningBash($: Engine, on: On) {
      const clock = mock.clock(on, { now: START })
      let releaseBash!: () => void
      on('tool.call', { tool: 'Bash' }, async () => {
        await new Promise<void>(resolve => { releaseBash = resolve })
        return { result: { stdout: 'ok', stderr: '', interrupted: false } }
      })
      const w = world(on, { ...envWorld })
      await $.session.start(bandSession)
      const call = $.tool.call({ tool: 'Bash', command: 'sleep 9999', description: 'Long job' })
      await flush()
      await (await bandOf($))?.press('env-bg')
      const tick = async (seconds: number) => {
        for (let i = 0; i < seconds; i++) { await clock.advance(1000); await flush() }
      }
      return { clock, w, call, tick, release: () => releaseBash() }
    }

    test('keeps ticking past 300 ticks while the pane is up and work is running', { options: { environmentRow: 'show' } }, async ($, on) => {
      const { w, tick } = await runningBash($, on)
      const pane = await paneOf($, 'tw-background')
      await tick(300)
      const at300 = w.invalidations.length
      await tick(5)
      expect(w.invalidations.length - at300).toBeGreaterThanOrEqual(5)
      expect((await pane.read()).text).toContain('5m 5s')
    })

    test('stops when the pane is hidden behind another', { options: { environmentRow: 'show' } }, async ($, on) => {
      const { w, tick } = await runningBash($, on)
      await tick(3)
      await (await bandOf($))?.press('weather-headroom')
      await tick(2)
      const settled = w.invalidations.length
      await tick(10)
      expect(w.invalidations.length).toBe(settled)
    })

    test('resumes when a hidden Background pane is shown again via host tab switch', { options: { environmentRow: 'show' } }, async ($, on) => {
      const { w, tick } = await runningBash($, on)
      await tick(3)
      await (await bandOf($))?.press('weather-headroom')
      await tick(2)
      const settled = w.invalidations.length
      await tick(5)
      expect(w.invalidations.length).toBe(settled)

      // Host switches back to the Background tab without pressing the band button.
      w.showPane('tw-background')
      const pane = await paneOf($, 'tw-background')
      await tick(3)
      expect(w.invalidations.length - settled).toBeGreaterThanOrEqual(3)
      expect((await pane.read()).text).toContain('13s')
      await pane.unmount()
    })

    test('stops when the pane is closed', { options: { environmentRow: 'show' } }, async ($, on) => {
      const { w, tick } = await runningBash($, on)
      await tick(3)
      await (await bandOf($))?.press('env-bg')
      expect(w.closedPanes).toEqual(['tw-background'])
      const settled = w.invalidations.length
      await tick(10)
      expect(w.invalidations.length).toBe(settled)
    })

    test('stops when nothing is running any more', { options: { environmentRow: 'show' } }, async ($, on) => {
      const { w, call, release, tick } = await runningBash($, on)
      await tick(3)
      release()
      await call
      await flush()
      const settled = w.invalidations.length
      await tick(10)
      expect(w.invalidations.length).toBe(settled)
    })
  })

  // 7. Split live/turn [ X/T | Y/T ] counts and preview_start/preview_stop --------

  test('tracks live foreground Bash, Agent, and preview_start/preview_stop in [ X/T | Y/T ] and resets turn totals on next prompt', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    let releaseBash!: () => void
    let holdBash = false
    let activeAgents: AgentInfo[] = []
    on('agent.spawn', () => ({ model: MODEL, agentId: 'ag-1' }))
    on('tool.call', { tool: 'Agent' }, () => ({
      result: { status: 'async_launched', agentId: 'ag-1', description: 'Audit', prompt: 'p', outputFile: '/tmp/ag-1.out' },
    }))
    on('tool.call', { tool: 'Bash' }, async ($, e) => {
      const cmd = String((e as { command?: string }).command ?? '')
      if (cmd.includes('bg-watch')) return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-1' } }
      if (holdBash) await new Promise<void>(resolve => { releaseBash = resolve })
      return { result: { stdout: 'ok', stderr: '', interrupted: false } }
    })
    on('tool.call', { tool: 'mcp__Claude_Browser__preview_start' }, ($, e) => {
      const name = String((e as { name?: string }).name ?? '')
      if (name === 'reused-srv') {
        return { result: { content: [{ type: 'text', text: JSON.stringify({ serverId: 'srv-old', reused: true }) }], isError: false } }
      }
      if (name === 'new-srv') {
        return { result: { content: [{ type: 'text', text: JSON.stringify({ serverId: 'srv-1', reused: false }) }], isError: false } }
      }
      return { result: { content: [{ type: 'text', text: 'Opened tab' }], isError: false } }
    })
    on('tool.call', { tool: 'mcp__Claude_Browser__preview_stop' }, () => ({
      result: { content: [{ type: 'text', text: 'Stopped' }], isError: false },
    }))
    world(on, { ...envWorld, agents: () => activeAgents })
    await $.session.start(bandSession)
    expect(await bgLabel($)).toBe(' 0/0 | 0/0 ')

    // Foreground Bash lights up live Y while running, then drops live Y to 0 while keeping turn Y = 1.
    holdBash = true
    const fgCall = $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run tests' })
    await flush()
    expect(await bgLabel($)).toBe(' 0/0 | 1/1 ')
    holdBash = false
    releaseBash()
    await fgCall
    await flush()
    expect(await bgLabel($)).toBe(' 0/0 | 0/1 ')

    // Second foreground Bash increments turn Y to 2; preview_start (non-reused) increments turn Y to 3 without changing live Y.
    await $.tool.call({ tool: 'Bash', command: 'git status', description: 'Status' })
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_start', name: 'new-srv' } as any)
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_start', name: 'reused-srv' } as any)
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_start', url: 'https://example.com' } as any)
    expect(await bgLabel($)).toBe(' 0/0 | 0/3 ')

    // Same-turn preview_stop decrements turn Y back to 2; stopping an earlier-turn server does not decrement below 2.
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_stop', serverId: 'srv-old' } as any)
    expect(await bgLabel($)).toBe(' 0/0 | 0/3 ')
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_stop', serverId: 'srv-1' } as any)
    expect(await bgLabel($)).toBe(' 0/0 | 0/2 ')

    // Re-start preview server and launch an async Agent + background Bash.
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_start', name: 'new-srv' } as any)
    activeAgents = [agentRow('ag-1', 'running')]
    await $.agent.spawn({ prompt: 'audit' } as any)
    await $.tool.call({ tool: 'Agent', description: 'Audit', subagent_type: 'judge', prompt: 'p' } as any)
    await $.tool.call({ tool: 'Bash', command: 'bg-watch', description: 'Watch' })
    expect(await bgLabel($)).toBe(' 1/1 | 1/4 ')

    // Agent finishes -> turn.complete refreshes agents so live X drops to 0 while turn X stays 1.
    activeAgents = []
    await $.turn.complete(turn())
    expect(await bgLabel($)).toBe(' 0/1 | 1/4 ')

    // Next user prompt clears turn totals (including preview_start), while still-running bg-1 keeps 1/1.
    await $.prompt.submit(prompt('next turn'))
    expect(await bgLabel($)).toBe(' 0/0 | 1/1 ')

    // Stopping srv-1 in the new turn does not affect turn Y (already cleared).
    await $.tool.call({ tool: 'mcp__Claude_Browser__preview_stop', serverId: 'srv-1' } as any)
    expect(await bgLabel($)).toBe(' 0/0 | 1/1 ')
  })

  // 8. Judge Stage B regression probes ---------------------------------------------

  test('/tw-keepwarm off while an arm is paused at its first clock.now leaves nothing armed or pinging', async () => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, {})
    const { gate, open } = latch()
    let holdClock = false
    let now = START
    const store = new Map<string, unknown>()
    const forks: string[] = []
    const timers: Array<{ delay: number; fn: () => void; canceled: boolean }> = []
    const fake$ = {
      session: {
        id: async () => 'S1',
        root: async () => '/work',
        repo: async () => null,
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['vscode'],
        messages: async () => [],
      },
      agent: { list: async () => [] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: {
        now: async () => {
          if (holdClock) { holdClock = false; await gate }
          return now
        },
        after: (delay: number, fn: () => void) => {
          const t = { delay, fn, canceled: false }
          timers.push(t)
          return { cancel: () => { t.canceled = true } }
        },
      },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, v: unknown) => { store.set(k, v) },
        delete: async (k: string) => { store.delete(k) },
      },
      model: {
        fork: async (e: { prompt: string }) => {
          forks.push(e.prompt)
          return { isAnswered: true, text: 'warm', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 } }
        },
      },
      ui: {
        resolve: () => ({}),
        status: () => {},
        invalidate: () => {},
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    const turnHook = hooks.find(h => h.event === 'turn.complete')!
    const cmdHook = hooks.find(h => h.event === 'command.run' && (h.matcher as { command?: string })?.command === 'tw-keepwarm')!
    await startHook.fn(fake$, session, async () => ({ cwd: '/work' }))
    await turnHook.fn(fake$, turn(), async () => ({ text: 'ok' }))

    holdClock = true
    const arming = cmdHook.fn(fake$, run('tw-keepwarm', '6h'), async () => ({ text: '' }))
    await settle()
    const off = await cmdHook.fn(fake$, run('tw-keepwarm', 'off'), async () => ({ text: '' }))
    expect(off).toEqual({ text: 'keepwarm is off' })
    open()
    const armed = await arming
    await settle()

    expect(armed).toEqual({ text: 'keepwarm was turned off before it started' })
    expect(store.has(DEADLINE_KEY)).toBe(false)
    now += 7 * HOUR
    for (const t of timers) {
      if (!t.canceled) t.fn()
    }
    await settle()
    expect(forks).toEqual([])
  })

  test('4096-entry transcript after /compact shows zero drivers at 0 turns and tracks only post-compact turns as window slides', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    const messages: SessionMessage[] = Array.from({ length: 4096 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      text: i === 4094 ? 'Pre-compact prompt' : `Old message ${i}`,
      toolUses: i === 4095
        ? [{ tool_use_id: 'old-bash', tool: 'Bash', input: { command: 'ls' }, result: 'x'.repeat(8000) }]
        : [],
    }))
    world(on, { live, rawMax: 512000, messages })
    on('command.run', { command: 'compact' }, () => ({ text: 'Compacted' }))
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 400000, cache_creation_input_tokens: 0 }) }))

    live.tokens = 120000
    await $.command.run(run('compact', ''))

    // Opening Context immediately after /compact (0 turns in new cycle) must NOT revive pre-compact Bash outputs.
    const paneAtZero = await paneOf($, 'tw-context')
    expect(paneAtZero.text).toContain('0 turns in new cycle')
    expect(paneAtZero.text).toContain('Counter reset after compaction')
    expect(paneAtZero.text).not.toContain('Bash outputs')
    await paneAtZero.unmount()

    // Slide the 4,096-entry window by 2 messages for the first post-compact turn.
    messages.shift()
    messages.shift()
    messages.push(
      { role: 'user', text: 'Post-compact prompt', toolUses: [] },
      { role: 'assistant', text: 'Reading', toolUses: [{ tool_use_id: 'new-read', tool: 'Read', input: { file_path: 'a.ts' }, result: 'y'.repeat(4000) }] },
    )
    live.tokens = 130000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 130000, cache_creation_input_tokens: 0 }) }))

    const paneAfterTurn = await paneOf($, 'tw-context')
    expect(paneAfterTurn.text).toContain('+10k over 1 turn')
    expect(paneAfterTurn.text).toContain('Read files')
    expect(paneAfterTurn.text).not.toContain('Bash outputs')
    await paneAfterTurn.unmount()
  })

  test('refreshEnv clears stale branch when root changes and discards out-of-order repo answers', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let currentRoot = '/repo-a'
    let holdRepoA = false
    const files: Record<string, string> = {
      '/repo-a/.git/HEAD': 'ref: refs/heads/branch-a\n',
      '/repo-b/.git/HEAD': 'ref: refs/heads/branch-b\n',
    }
    world(on, {
      live: { tokens: 200000 },
      rawMax: 512000,
      root: () => currentRoot,
      files,
      repo: async () => {
        if (holdRepoA) {
          holdRepoA = false
          await gate
          return gitRepo('/repo-a')
        }
        return gitRepo(currentRoot)
      },
    })
    await $.session.start({ ...bandSession, cwd: '/repo-a' })
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-branch')?.label).toBe('branch-a')

    // Switch to /repo-b while holding the repo read: folder updates immediately and stale branch-a is cleared.
    currentRoot = '/repo-b'
    holdRepoA = true
    const slowTurn = $.turn.complete(turn())
    await settle()
    const midFlight = await bandOf($)
    expect(midFlight?.buttons.find(b => b.key === 'env-folder')?.label).toBe('📁  repo-b')
    expect(midFlight?.buttons.find(b => b.key === 'env-branch')).toBeUndefined()

    // A newer refresh completes for /repo-b before the older slow read resolves.
    await $.turn.complete(turn())
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-branch')?.label).toBe('branch-b')
    open()
    await slowTurn
    await settle()
    expect((await bandOf($))?.buttons.find(b => b.key === 'env-branch')?.label).toBe('branch-b')
  })

  test('delayed agent.list cannot regress live badge after a newer empty roster', { options: { environmentRow: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let holdFirst = false
    let active: AgentInfo[] = [agentRow('a1', 'running')]
    world(on, {
      ...envWorld,
      agents: async () => {
        if (holdFirst) {
          holdFirst = false
          await gate
          return [agentRow('a1', 'running')]
        }
        return active
      },
    })
    await $.session.start(bandSession)
    expect(await bgLabel($)).toBe(' 1/1 | 0/0 ')

    holdFirst = true
    const slowTurn = $.turn.complete(turn())
    await settle()
    active = []
    await $.turn.complete(turn())
    expect(await bgLabel($)).toBe(' 0/1 | 0/0 ')

    open()
    await slowTurn
    await settle()
    expect(await bgLabel($)).toBe(' 0/1 | 0/0 ')
  })

  test('Background elapsed ticker stops on non-clear session.end', { options: { environmentRow: 'show' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let releaseBash!: () => void
    on('tool.call', { tool: 'Bash' }, async () => {
      await new Promise<void>(resolve => { releaseBash = resolve })
      return { result: { stdout: 'ok', stderr: '', interrupted: false } }
    })
    const w = world(on, { ...envWorld })
    await $.session.start(bandSession)
    const call = $.tool.call({ tool: 'Bash', command: 'sleep 9999', description: 'Long job' })
    await flush()
    await (await bandOf($))?.press('env-bg')
    for (let i = 0; i < 3; i++) { await clock.advance(1000); await flush() }

    await $.session.end({ reason: 'logout', sessionId: 'S1', resume: {} as any })
    const settled = w.invalidations.length
    for (let i = 0; i < 5; i++) { await clock.advance(1000); await flush() }
    expect(w.invalidations.length).toBe(settled)
    releaseBash()
    await call
  })

  test('failed messages read during second /compact clears prior boundary and never revives old drivers', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    let failMessages = false
    const messages: SessionMessage[] = [
      { role: 'user', text: 'Cycle 1 prompt', toolUses: [] },
      { role: 'assistant', text: 'Cycle 1 reply', toolUses: [{ tool_use_id: 'c1-bash', tool: 'Bash', input: { command: 'ls' }, result: 'x'.repeat(8000) }] },
    ]
    world(on, {
      live,
      rawMax: 512000,
      messages: () => {
        if (failMessages) throw new Error('messages unavailable')
        return messages
      },
    })
    on('command.run', { command: 'compact' }, () => ({ text: 'Compacted' }))
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 400000, cache_creation_input_tokens: 0 }) }))

    // First /compact captures boundary at index 2.
    live.tokens = 120000
    await $.command.run(run('compact', ''))
    messages.push(
      { role: 'user', text: 'Cycle 2 prompt', toolUses: [] },
      { role: 'assistant', text: 'Cycle 2 reply', toolUses: [{ tool_use_id: 'c2-bash', tool: 'Bash', input: { command: 'pwd' }, result: 'z'.repeat(8000) }] },
    )
    live.tokens = 350000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 350000, cache_creation_input_tokens: 0 }) }))

    // Second /compact while $.session.messages() fails must clear the Cycle 2 boundary.
    failMessages = true
    live.tokens = 100000
    await $.command.run(run('compact', ''))
    failMessages = false

    // First turn of Cycle 3 must NOT revive Cycle 2's 2k Bash output.
    messages.push(
      { role: 'user', text: 'Cycle 3 prompt', toolUses: [] },
      { role: 'assistant', text: 'Cycle 3 reply', toolUses: [{ tool_use_id: 'c3-read', tool: 'Read', input: { file_path: 'b.ts' }, result: 'y'.repeat(4000) }] },
    )
    live.tokens = 110000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 110000, cache_creation_input_tokens: 0 }) }))

    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('Partial (last turn+)')
    expect(pane.text).toContain('Read files')
    expect(pane.text).not.toContain('Bash outputs')
    await pane.unmount()
  })

  test('repeated Done messages at old offset after 4096-entry slide never drop new turn drivers', async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    const messages: SessionMessage[] = Array.from({ length: 4096 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      text: i % 2 === 0 ? `Prompt ${i}` : 'Done.',
      toolUses: [],
    }))
    world(on, { live, rawMax: 512000, messages })
    on('command.run', { command: 'compact' }, () => ({ text: 'Compacted' }))
    await $.session.start(bandSession)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 400000, cache_creation_input_tokens: 0 }) }))

    live.tokens = 120000
    await $.command.run(run('compact', ''))

    // Slide by 2 entries where the new assistant reply ALSO ends with "Done." (same single-msg sig as old offset 4095).
    messages.shift()
    messages.shift()
    messages.push(
      { role: 'user', text: 'New prompt after compact', toolUses: [] },
      { role: 'assistant', text: 'Done.', toolUses: [{ tool_use_id: 'new-read', tool: 'Read', input: { file_path: 'c.ts' }, result: 'y'.repeat(4000) }] },
    )
    live.tokens = 130000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 130000, cache_creation_input_tokens: 0 }) }))

    const pane = await paneOf($, 'tw-context')
    expect(pane.text).toContain('Read files')
    await pane.unmount()
  })

  test('pending Background pane open held at ui.panes cannot reopen or restart ticker after logout', { options: { environmentRow: 'show' } }, async ($, on) => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, { environmentRow: 'show' })
    const { gate, open } = latch()
    let holdPanes = false
    const opened: string[] = []
    const timers: Array<{ delay: number; canceled: boolean }> = []
    const element = (type: string) => (props: any) => ({
      type,
      props,
      children: Array.isArray(props.children) ? props.children : props.children !== undefined ? [props.children] : [],
    })
    const fake$ = {
      session: {
        id: async () => 'S1',
        root: async () => '/work',
        repo: async () => null,
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      agent: { list: async () => [agentRow('a1', 'running')] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: {
        now: async () => START,
        after: (delay: number) => {
          const t = { delay, canceled: false }
          timers.push(t)
          return { cancel: () => { t.canceled = true } }
        },
      },
      store: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: () => {},
        log: () => {},
        panes: async () => { if (holdPanes) await gate; return [] },
        open: async (e: { id: string }) => { opened.push(e.id); return { isPlaced: true } },
        close: async () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    const endHook = hooks.find(h => h.event === 'session.end')!
    const bandHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { component?: string })?.component === 'AbovePrompt')!
    await startHook.fn(fake$, bandSession, async () => ({ cwd: '/work' }))
    const bandTree = bandHook.fn(fake$, { surface: 'desktop', component: 'AbovePrompt', props: { bodyColumns: 120, hasSurvey: false, isWorking: false } }, () => null)
    const bgBtn = findByKey(bandTree, 'env-bg')!

    holdPanes = true
    const opening = (bgBtn.props!.onPress as (p: { surface: string }) => Promise<void>)({ surface: 'desktop' })
    await settle()
    await endHook.fn(fake$, { reason: 'logout', sessionId: 'S1', resume: {} }, async () => ({}))
    holdPanes = false
    open()
    await opening
    await settle()

    expect(opened).toEqual([])
    expect(timers.filter(t => t.delay === 1000)).toEqual([])
  })

  test('rejected clock.now inside refreshAgents still respects agentSeq and cannot regress badge', { options: { environmentRow: 'show' } }, async () => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, { environmentRow: 'show' })
    const { gate, open } = latch()
    let rejectOnSecondClock = 0
    let active: AgentInfo[] = [agentRow('a1', 'running')]
    const element = (type: string) => (props: any) => ({
      type,
      props,
      children: Array.isArray(props.children) ? props.children : props.children !== undefined ? [props.children] : [],
    })
    const fake$ = {
      session: {
        id: async () => 'S1',
        root: async () => '/work',
        repo: async () => null,
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      agent: { list: async () => active },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: {
        now: async () => {
          if (rejectOnSecondClock > 0) {
            rejectOnSecondClock -= 1
            if (rejectOnSecondClock === 0) {
              await gate
              throw new Error('clock unavailable')
            }
          }
          return START
        },
        after: () => ({ cancel: () => {} }),
      },
      store: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: () => {},
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    const turnHook = hooks.find(h => h.event === 'turn.complete')!
    const bandHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { component?: string })?.component === 'AbovePrompt')!
    await startHook.fn(fake$, bandSession, async () => ({ cwd: '/work' }))

    // Start a turn whose refreshAgents parks on clock.now (2nd clock call in turn.complete, which rejects),
    // while a newer turn sees an empty roster.
    active = [agentRow('a2', 'running')]
    rejectOnSecondClock = 2
    const slowTurn = turnHook.fn(fake$, turn(), async () => ({ text: 'ok' }))
    await settle()
    active = []
    await turnHook.fn(fake$, turn(), async () => ({ text: 'ok' }))
    open()
    await slowTurn
    await settle()

    const bandTree = bandHook.fn(fake$, { surface: 'desktop', component: 'AbovePrompt', props: { bodyColumns: 120, hasSurvey: false, isWorking: false } }, () => null)
    expect(textElements(findByKey(bandTree, 'env-bg')).flatMap(n => n.children ?? []).join('')).toBe('0/1 | 0/0 ')
  })
})

describe('band override store in the Cache pane (T5: two-control Band layout block)', () => {
  const BAND_KEY = 'token-weather:band:S1'
  const LEGACY_KEY = 'token-weather:layout:S1'
  const gitRepo = (root: string): SessionRepo => ({ root, remote: null, internal: false, name: null })
  const envWorld = {
    live: { tokens: 200000 },
    rawMax: 512000,
    root: '/work',
    repo: gitRepo('/work'),
    files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
  }
  // With the approved default (Row 1 hidden on macOS) the band carries the
  // permanent action cluster; Row 1 shows up only when row1Environment (or an
  // override) says so, and then holds just folder + branch.
  const DEFAULT_BAND = ['weather-headroom', 'env-bg', 'band-cache']
  const ROW1_SHOWN = ['env-folder', 'env-branch', 'weather-headroom', 'env-bg', 'band-cache']
  const settle = async () => { for (let i = 0; i < 40; i++) await flush() }
  const keysOf = (band: Awaited<ReturnType<typeof bandOf>>) => band?.buttons.map(b => b.key)
  // The Band layout block's two controls: `layoutProps` reads the Row 2 · Layout
  // select, `row1Props` the Row 1 · Environment details select.
  const layoutProps = (pane: { tree: unknown }) => findByKey(pane.tree, 'cache-row2-select')?.props as
    { value?: string; label?: string; options?: Array<{ value: string; label: string }> } | undefined
  const row1Props = (pane: { tree: unknown }) => findByKey(pane.tree, 'cache-row1-select')?.props as
    { value?: string; label?: string; options?: Array<{ value: string; label: string }> } | undefined
  const row2Cycle = (pane: { tree: unknown }) => findByKey(pane.tree, 'cache-row2-cycle')?.props as
    { label?: string; onPress?: () => void } | undefined
  const row1Cycle = (pane: { tree: unknown }) => findByKey(pane.tree, 'cache-row1-cycle')?.props as
    { label?: string; onPress?: () => void } | undefined
  const rowText = (pane: { tree: unknown }) => textElements(findByKey(pane.tree, 'cache-row-layout')).map(shownText)
  const latch = () => {
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    return { gate, open }
  }

  test('Auto, Windows and macOS options persist the Row 2 override, invalidate the band, and never move Row 1', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    // The block offers the two agreed controls: Row 1 (Hide/Show, starts on the
    // effective hidden default) and Row 2 (Auto/Windows/macOS, starts on Auto).
    expect(layoutProps(pane)).toMatchObject({
      label: 'Row 2',
      value: 'auto',
      options: [{ value: 'auto', label: 'Auto' }, { value: 'windows', label: 'Windows' }, { value: 'macos', label: 'macOS' }],
    })
    expect(row1Props(pane)).toMatchObject({
      label: 'Row 1',
      value: 'hide',
      options: [{ value: 'hide', label: 'Hide' }, { value: 'show', label: 'Show' }],
    })
    expect(pane.text).toContain('Band layout')
    expect(pane.text).toContain('Row 1 · Environment details')
    expect(pane.text).toContain('Row 2 · Layout')
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)

    const before = w.invalidations.filter(e => e === 'ui.render').length
    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(w.invalidations.filter(e => e === 'ui.render').length).toBeGreaterThan(before)
    let band = await bandOf($)
    // Row 1 visibility is row1Environment's job: a Row 2 choice must not touch it.
    expect(findByKey(band?.tree, 'env-row')).toBeUndefined()
    expect(keysOf(band)).toEqual(DEFAULT_BAND)
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'macos' })

    await pane.select('cache-row2-select', 'windows')
    await settle()
    band = await bandOf($)
    expect(findByKey(band?.tree, 'env-row')).toBeUndefined()
    expect(keysOf(band)).toEqual(DEFAULT_BAND)
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'windows' })

    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'auto' })
    await pane.unmount()
  })

  test('the Row 2 choice swaps the wash plumbing while the shared waterline stays identical, independent of Row 1', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    const bandState = async () => (await bandOf($))!
    const trackOf = async () => String((await bandState()).svgs.find(s => String(s.alt).startsWith('Context '))?.source ?? '')

    // The waterline is the stretched source in every combination. The preset
    // picks the bar geometry: the Windows 3px line (8.5->11.5, three units at
    // the pinned 20px box) vs the pinned classic (8.5/11.5, byte-identical to
    // the Mac look). usedW 391 -> fill 391 units.
    const expectTrack = async (preset: 'windows' | 'macos') => {
      const [barY, barH, tickY, tickH] = preset === 'windows' ? ['8.5', '3', '6.5', '7'] : ['8.5', '11.5', '6.5', '13.5']
      expect(await trackOf()).toContain('viewBox="0 0 1000 20" preserveAspectRatio="none"')
      expect(await trackOf()).toContain(`<rect x="0" y="${barY}" width="1000" height="${barH}" fill="#464747"/>`)
      expect(await trackOf()).toContain(`<rect x="0" y="${barY}" width="391" height="${barH}" fill="#78bccd"/>`)
      expect(await trackOf()).toContain(`<rect x="960" y="${tickY}" width="2" height="${tickH}" fill="#ffffff"/>`)
    }

    // Default: Auto on the macOS host resolves to the macOS preset — the Box
    // split wash and the pinned classic bar (byte-identical to the Mac look).
    await expectTrack('macos')
    expect((await bandState()).svgs).toHaveLength(1)
    expect(findByKey((await bandState()).tree, 'waterline-tint')).toBeDefined()
    expect(findByKey((await bandState()).tree, 'waterline-corner')).toBeUndefined()

    // The Windows preset swaps the bar to the 3px line and paints the wash as
    // a second wrap-spanning Svg (the track is the first), plus the corner
    // over-reach patch.
    await pane.select('cache-row2-select', 'windows')
    await settle()
    await expectTrack('windows')
    expect((await bandState()).svgs).toHaveLength(2)
    expect(findByKey((await bandState()).tree, 'waterline-wash-wrap')).toBeDefined()
    expect(findByKey((await bandState()).tree, 'waterline-tint')).toBeUndefined()
    expect(findByKey((await bandState()).tree, 'waterline-corner')).toBeDefined()
    const washOf = async () => String((await bandState()).svgs.find(s => s.alt === 'wash')?.source ?? '')
    expect(await washOf()).toContain('<rect x="0" y="0" width="391" height="120" fill="rgba(120, 188, 205, 0.10)"/>')
    // Geometry only: Row 1 visibility is still row1Environment's business.
    expect(findByKey((await bandState()).tree, 'env-row')).toBeUndefined()

    await pane.select('cache-row2-select', 'macos')
    await settle()
    await expectTrack('macos')
    expect((await bandState()).svgs).toHaveLength(1)
    await pane.unmount()
  })

  test('selecting Row 2 options never forces Row 1 back (vocabularies are disjoint)', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)

    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()

    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    await pane.unmount()
  })

  test('the Band layout subtitle names the effective Row 2 preset as dim text, not a command', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(rowText(pane)).toContain('Row 1: Hide (config)')
    expect(rowText(pane)).toContain('Auto · macOS')
    const node = textElements(findByKey(pane.tree, 'cache-row-layout')).find(t => shownText(t).startsWith('Auto'))
    expect(node?.props).toMatchObject({ dimColor: true })
    expect(node?.props?.mono).toBeUndefined()
    expect(node?.props?.color).toBeUndefined()

    await pane.select('cache-row2-select', 'macos')
    await settle()
    const hidden = await pane.read()
    expect(rowText(hidden)).toContain('Override: macOS layout')
    expect(rowText(hidden)).toContain('Row 1: Hide (config)')
    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(rowText(await pane.read())).toContain('Override: Windows layout')
    // The existing rows keep their command subtitles.
    const report = textElements(findByKey(hidden.tree, 'cache-row-report')).find(t => shownText(t) === '/tw-cache-tax')
    expect(report?.props).toMatchObject({ color: 'suggestion' })
    await pane.unmount()
  })

  test('a configured row2Layout of windows or macos is disclosed as Config when no override is set', { options: { row2Layout: 'macos' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(rowText(pane)).toContain('Config: macOS layout')
    expect(rowText(pane)).toContain('Row 1: Hide (config)')
    expect(layoutProps(pane)).toMatchObject({ value: 'auto' })
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)

    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(rowText(await pane.read())).toContain('Override: Windows layout')
    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(rowText(await pane.read())).toContain('Config: macOS layout')
    await pane.unmount()
  })

  test('a choice is stored as a versioned {row1, row2} payload under the session\'s own key, and Auto deletes it', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })
    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'windows' })
    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(store.has(BAND_KEY)).toBe(false)
    expect(w.deletes).toContain(BAND_KEY)
    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })
    // The retired layout key is never written.
    expect(store.has(LEGACY_KEY)).toBe(false)
    await pane.unmount()
  })

  test('the Row 1 control writes an explicit override, reads the environment when Row 1 becomes shown, and hides again without new reads', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    // Hidden by default: no env reads ever ran and the band has no env-row.
    expect(w.repos).toEqual([])
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    const pane = await paneOf($, 'tw-cache')
    expect(row1Props(pane)).toMatchObject({ value: 'hide' })

    // Hide -> Show: an explicit override is stored and the environment is read now.
    const before = w.repos.length
    await pane.select('cache-row1-select', 'show')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'show', row2: 'auto' })
    expect(w.repos.length).toBe(before + 1)
    const shown = await bandOf($)
    expect(findByKey(shown?.tree, 'env-row')).toBeDefined()
    expect(findByKey(shown?.tree, 'env-branch')?.props?.label).toBe('main')
    expect(row1Props(await pane.read())).toMatchObject({ value: 'show' })
    expect(rowText(await pane.read())).toContain('Row 1: Override Show')

    // Show -> Hide: the override flips back and Row 1 leaves the band, with no new reads.
    await pane.select('cache-row1-select', 'hide')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'hide', row2: 'auto' })
    expect(w.repos.length).toBe(before + 1)
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    expect(rowText(await pane.read())).toContain('Row 1: Override Hide')
    await pane.unmount()
  })

  test('a Row 1 hide while an env read is in flight discards the stale read', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const { gate, open } = latch()
    let holdRepo = false
    world(on, {
      ...envWorld,
      store,
      repo: async () => { if (holdRepo) await gate; return envWorld.repo },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    // Select Show with the repo read parked, then hide before it can land.
    holdRepo = true
    const showing = pane.select('cache-row1-select', 'show')
    await settle()
    holdRepo = false
    const hiding = pane.select('cache-row1-select', 'hide')
    await settle()
    open()
    await Promise.all([showing, hiding])
    await settle()

    // The show's env read went stale when Row 1 was hidden again: no env-row appears,
    // and the newest selection is what persisted.
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'hide', row2: 'auto' })
    await pane.unmount()
  })

  test('a Row 2 change preserves the Row 1 override and a Row 1 change preserves the Row 2 override', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    // Row 1 override first, then a Row 2 change: the row1 slot must survive.
    await pane.select('cache-row1-select', 'show')
    await settle()
    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'show', row2: 'macos' })
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeDefined()
    expect(row1Props(await pane.read())).toMatchObject({ value: 'show' })
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'macos' })

    // Row 1 flip, then a Row 2 change: the row2 slot must survive.
    await pane.select('cache-row1-select', 'hide')
    await settle()
    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'hide', row2: 'windows' })
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    expect(row1Props(await pane.read())).toMatchObject({ value: 'hide' })
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'windows' })
    await pane.unmount()
  })

  test('Row 2 Auto clears only the Row 2 override and leaves an explicit Row 1 choice alone', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })
    await pane.select('cache-row1-select', 'show')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'show', row2: 'macos' })

    // Auto drops the Row 2 override but the Row 1 override keeps the payload alive.
    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'show', row2: 'auto' })
    expect(rowText(await pane.read())).toContain('Auto · macOS')
    expect(rowText(await pane.read())).toContain('Row 1: Override Show')
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeDefined()
    await pane.unmount()
  })

  test('the Band layout subtitle discloses Override vs Config resolution for Row 1', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(rowText(pane)).toContain('Row 1: Hide (config)')

    await pane.select('cache-row1-select', 'show')
    await settle()
    expect(rowText(await pane.read())).toContain('Row 1: Override Show')
    await pane.select('cache-row1-select', 'hide')
    await settle()
    expect(rowText(await pane.read())).toContain('Row 1: Override Hide')
    await pane.unmount()
  })

  test('an explicit row1Environment setting is disclosed as Config while no override stands', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(rowText(pane)).toContain('Row 1: Show (config)')
    expect(row1Props(pane)).toMatchObject({ value: 'show' })

    // The override disclosure takes over once Row 1 is set from the pane.
    await pane.select('cache-row1-select', 'hide')
    await settle()
    expect(rowText(await pane.read())).toContain('Row 1: Override Hide')
    await pane.select('cache-row1-select', 'show')
    await settle()
    expect(rowText(await pane.read())).toContain('Row 1: Override Show')
    await pane.unmount()
  })

  test('a stored Row 2 override is loaded before the first env read, so session.repo is never called', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      ...envWorld,
      store: new Map<string, unknown>([[BAND_KEY, { v: 1, row1: null, row2: 'macos' }]]),
    })
    await $.session.start(bandSession)
    expect(w.repos).toEqual([])
    const band = await bandOf($)
    expect(keysOf(band)).toEqual(DEFAULT_BAND)
    expect(findByKey(band?.tree, 'env-row')).toBeUndefined()
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(pane)).toMatchObject({ value: 'macos' })
    await pane.unmount()
  })

  test('a stored Row 2 override with row1 null does not show Row 1', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      ...envWorld,
      store: new Map<string, unknown>([[BAND_KEY, { v: 1, row1: null, row2: 'windows' }]]),
    })
    await $.session.start(bandSession)
    // Row 1 stays hidden: the stored payload's row1 is null, so config (hide) rules.
    expect(w.repos).toEqual([])
    const band = await bandOf($)
    expect(keysOf(band)).toEqual(DEFAULT_BAND)
    expect(findByKey(band?.tree, 'env-branch')).toBeUndefined()
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(pane)).toMatchObject({ value: 'windows' })
    await pane.unmount()
  })

  test('a stored Row 1 show override reads the branch during session start', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, {
      ...envWorld,
      store: new Map<string, unknown>([[BAND_KEY, { v: 1, row1: 'show', row2: 'auto' }]]),
    })
    await $.session.start(bandSession)
    expect(w.repos).toHaveLength(1)
    const band = await bandOf($)
    expect(keysOf(band)).toEqual(ROW1_SHOWN)
    expect(findByKey(band?.tree, 'env-branch')?.props?.label).toBe('main')
  })

  test('stale 0.7.8 layout bytes are cleared on read and never show Row 1', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([[LEGACY_KEY, 'show']])
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    // Cleared on read.
    expect(store.has(LEGACY_KEY)).toBe(false)
    expect(w.deletes).toContain(LEGACY_KEY)
    // Never misread as Row 1 visibility: the default (hidden) rules.
    const band = await bandOf($)
    expect(findByKey(band?.tree, 'env-row')).toBeUndefined()
    expect(keysOf(band)).toEqual(DEFAULT_BAND)
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(pane)).toMatchObject({ value: 'auto' })
    expect(row1Props(pane)).toMatchObject({ value: 'hide' })
    await pane.unmount()
  })

  test('stale layout hide bytes are cleared on read the same way', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([[LEGACY_KEY, 'hide']])
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    expect(store.has(LEGACY_KEY)).toBe(false)
    expect(w.deletes).toContain(LEGACY_KEY)
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    await paneOf($, 'tw-cache').then(p => p.unmount())
  })

  test('a stored value that is not a v1 payload is ignored as Auto', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { ...envWorld, store: new Map<string, unknown>([[BAND_KEY, 'bogus']]) })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(pane)).toMatchObject({ value: 'auto' })
    await pane.unmount()
  })

  test('a future-version payload is ignored as Auto', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { ...envWorld, store: new Map<string, unknown>([[BAND_KEY, { v: 2, row1: 'show', row2: 'windows' }]]) })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(pane)).toMatchObject({ value: 'auto' })
    await pane.unmount()
  })

  test("another session's stored choice does not apply", async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { ...envWorld, store: new Map<string, unknown>([['token-weather:band:OTHER', { v: 1, row1: null, row2: 'macos' }]]) })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
  })

  test('/clear resets the choice to Auto and deletes the stored key', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })

    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    await settle()
    expect(store.has(BAND_KEY)).toBe(false)
    expect(w.deletes).toContain(BAND_KEY)
    // Row 1 stays per config (hidden by default); the control returns to Auto.
    const cleared = await bandOf($)
    expect(findByKey(cleared?.tree, 'env-row')).toBeUndefined()
    expect(keysOf(cleared)).toEqual(['env-bg', 'band-cache'])
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'auto' })
    expect(row1Props(await pane.read())).toMatchObject({ value: 'hide' })
    await pane.unmount()
  })

  test('a session end that is not a clear keeps the stored choice', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    await pane.select('cache-row2-select', 'macos')
    await settle()
    await $.session.end({ reason: 'logout', sessionId: 'S1', resume: {} as any })
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })
    await pane.unmount()
  })

  test('selecting Row 2 options while Row 1 is hidden never triggers an env read', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(w.repos).toEqual([])
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()

    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect(w.repos).toEqual([])

    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(w.repos).toEqual([])

    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(w.repos).toEqual([])
    await pane.unmount()
  })

  test('a Row 2 selection never hides or reshows a configured Row 1, and reads nothing new', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    expect(keysOf(await bandOf($))).toEqual(ROW1_SHOWN)
    const reads = w.repos.length

    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(keysOf(await bandOf($))).toEqual(ROW1_SHOWN)
    expect(w.repos.length).toBe(reads)

    await pane.select('cache-row2-select', 'auto')
    await settle()
    expect(keysOf(await bandOf($))).toEqual(ROW1_SHOWN)
    expect(w.repos.length).toBe(reads)
    await pane.unmount()
  })

  test('a Layout write that lands after /clear is deleted again and the new conversation stays on Auto', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const { gate, open } = latch()
    const hold = { on: false }
    const w = world(on, {
      ...envWorld,
      store,
      beforeStoreSet: async key => { if (hold.on && key === BAND_KEY) await gate },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    hold.on = true
    const selecting = pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.has(BAND_KEY)).toBe(false)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    await settle()
    hold.on = false
    open()
    await selecting
    await settle()

    // The late write landed, saw the generation had moved, and removed itself.
    expect(w.sets).toContain(BAND_KEY)
    expect(store.has(BAND_KEY)).toBe(false)
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'auto' })
    await pane.unmount()
  })

  test('overlapping Layout callbacks reconcile a late write to the newest selection', async () => {
    // ui.mount serializes inputs; exercise the registered pane's public Select callback
    // directly to force write ordering.
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, {})
    let gate = latch()
    const store = new Map<string, unknown>()
    const writes: Array<{ op: 'set' | 'delete'; key: string; value?: unknown }> = []
    const invalidations: string[] = []
    let hold = true
    const element = (type: string) => (props: any) => ({ type, props, children: props.children ?? [] })
    const fake$ = {
      session: {
        id: async () => 'S1',
        info: async () => ({ platform: 'macos' }),
        root: async () => '/work',
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      fs: { read: async () => 'ref: refs/heads/main\n' },
      agent: { list: async () => [] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: { now: async () => START, after: () => ({ cancel: () => {} }) },
      store: {
        get: async (key: string) => store.get(key),
        set: async (key: string, value: unknown) => {
          if (hold) await gate.gate
          writes.push({ op: 'set', key, value })
          store.set(key, value)
        },
        delete: async (key: string) => {
          writes.push({ op: 'delete', key })
          store.delete(key)
        },
      },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: (ev: string) => { invalidations.push(ev) },
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    await startHook.fn(fake$, bandSession, async () => ({ cwd: '/work' }))
    const hook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')!
    const render = () => hook.fn(fake$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    const select = (value: string) => (findByKey(render(), 'cache-row2-select')!.props!.onSelect as (value: string) => Promise<void>)(value)

    const first = select('macos')
    await flush()
    expect(store.has(BAND_KEY)).toBe(false)
    hold = false
    const second = select('windows')
    expect(layoutProps({ tree: render() })).toMatchObject({ value: 'windows' })
    gate.open()
    await Promise.all([first, second])
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'windows' })
    expect(writes.map(w => `${w.op}:${(w.value as { row2?: string })?.row2 ?? ''}`)).toEqual(['set:macos', 'set:windows'])
    expect(layoutProps({ tree: render() })).toMatchObject({ value: 'windows' })
    expect(invalidations.filter(e => e === 'ui.render').length).toBeGreaterThanOrEqual(3)

    // Rapid 3-way overlap (macos -> windows -> auto) with a fresh latch holds r1 and settles on deleted Auto.
    gate = latch()
    writes.length = 0
    hold = true
    const r1 = select('macos')
    await flush()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'windows' })
    expect(writes).toEqual([])
    hold = false
    const r2 = select('windows')
    const r3 = select('auto')
    expect(layoutProps({ tree: render() })).toMatchObject({ value: 'auto' })
    gate.open()
    await Promise.all([r1, r2, r3])
    expect(store.has(BAND_KEY)).toBe(false)
    expect(writes.at(-1)).toEqual({ op: 'delete', key: BAND_KEY })
    expect(layoutProps({ tree: render() })).toMatchObject({ value: 'auto' })
  })

  test('a Layout choice persists across a full plugin reload with the same store and session ID', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'macos' })
    await pane.unmount()

    // Simulate a fresh module load (re-running register) reading the same store and sid.
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, {})
    const element = (type: string) => (props: any) => ({ type, props, children: props.children ?? [] })
    const reload$ = {
      session: {
        id: async () => 'S1',
        info: async () => ({ platform: 'macos' }),
        root: async () => '/work',
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      fs: { read: async () => 'ref: refs/heads/main\n' },
      agent: { list: async () => [] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: { now: async () => START, after: () => ({ cancel: () => {} }) },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, v: unknown) => { store.set(k, v) },
        delete: async (k: string) => { store.delete(k) },
      },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: () => {},
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    await startHook.fn(reload$, bandSession, async () => ({ cwd: '/work' }))
    const bandHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { component?: string })?.component === 'AbovePrompt')!
    const bandTree = bandHook.fn(reload$, { surface: 'desktop', component: 'AbovePrompt', props: { bodyColumns: 120, hasSurvey: false, isWorking: false } }, () => null)
    expect(findByKey(bandTree, 'env-row')).toBeUndefined()
    const cacheHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')!
    const cacheTree = cacheHook.fn(reload$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    expect(layoutProps({ tree: cacheTree })).toMatchObject({ value: 'macos' })
  })

  test('changing Layout does not revoke a pending warming review, and Confirm arm still arms', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    await pane.select('cache-win-select', '90m')
    await pane.press('cache-warm-review')
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')

    await pane.select('cache-row2-select', 'macos')
    await settle()
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')
    await pane.select('cache-row2-select', 'windows')
    await settle()
    expect((await pane.read()).buttons.map(b => b.key)).toContain('cache-warm-confirm')
    expect(w.status.at(-1)).toMatch(/^unarmed/)

    await pane.press('cache-warm-confirm')
    await settle()
    expect(w.status.at(-1)).toMatch(/^on · ends /)
    await pane.unmount()
  })

  test('a terminal pane draws the Select and drives the band', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, envWorld)
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const term = await paneOf($, 'tw-cache', { surface: 'terminal' })
    expect(layoutProps(term)).toMatchObject({ value: 'auto' })
    expect(row1Props(term)).toMatchObject({ value: 'hide' })
    await term.select('cache-row2-select', 'macos')
    await settle()
    // The Row 2 choice persists an override but leaves the band's composition untouched.
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    await term.unmount()
  })

  test('a Layout selection during /clear transition never resurrects the outgoing session key', async () => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, {})
    const store = new Map<string, unknown>([[BAND_KEY, { v: 1, row1: null, row2: 'windows' }]])
    const { gate, open } = latch()
    let sid = 'S1'
    let holdDelete = false
    const element = (type: string) => (props: any) => ({ type, props, children: props.children ?? [] })
    const fake$ = {
      session: {
        id: async () => sid,
        info: async () => ({ platform: 'macos' }),
        root: async () => '',
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      agent: { list: async () => [] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: { now: async () => START, after: () => ({ cancel: () => {} }) },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, v: unknown) => { store.set(k, v) },
        delete: async (k: string) => {
          if (holdDelete && k === BAND_KEY) await gate
          store.delete(k)
        },
      },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: () => {},
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    const endHook = hooks.find(h => h.event === 'session.end')!
    const cacheHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')!
    await startHook.fn(fake$, bandSession, async () => ({ cwd: '/work' }))

    // Start /clear (S1 -> S2) and pause while deleting S1's band key.
    holdDelete = true
    sid = 'S2'
    const clearing = endHook.fn(fake$, { reason: 'clear', sessionId: 'S1', resume: {} }, async () => ({}))
    await flush()

    // User picks macOS during the /clear transition: must bind to S2, never resurrect S1.
    const cacheTree = cacheHook.fn(fake$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    const selecting = (findByKey(cacheTree, 'cache-row2-select')!.props!.onSelect as (v: string) => Promise<void>)('macos')
    await flush()
    holdDelete = false
    open()
    await Promise.all([clearing, selecting])

    expect(store.has(BAND_KEY)).toBe(false)
    expect(store.get('token-weather:band:S2')).toEqual({ v: 1, row1: null, row2: 'macos' })
  })

  test('an older slow refreshEnv cannot overwrite a newer refresh on Row 1 shown', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let repoCalls = 0
    const files: Record<string, string> = { '/work/.git/HEAD': 'ref: refs/heads/init-branch\n' }
    world(on, {
      ...envWorld,
      files,
      repo: async () => {
        repoCalls += 1
        if (repoCalls === 2) await gate
        return gitRepo('/work')
      },
    })
    await $.session.start(bandSession)
    const pane = await paneOf($, 'tw-cache')

    // Start a slow turn.complete refresh (stale-branch) while Row 1 is shown.
    const slowTurn = $.turn.complete(turn())
    await settle()
    // Before slowTurn resolves, switch branch and toggle hide -> show so a newer
    // fast refreshEnv commits first.
    files['/work/.git/HEAD'] = 'ref: refs/heads/fresh-branch\n'
    await pane.select('cache-row1-select', 'hide')
    await pane.select('cache-row1-select', 'show')
    await settle()
    expect(findByKey((await bandOf($))?.tree, 'env-branch')?.props?.label).toBe('fresh-branch')

    // Releasing the older stale-branch refresh must not overwrite fresh-branch.
    open()
    await slowTurn
    await settle()
    expect(findByKey((await bandOf($))?.tree, 'env-branch')?.props?.label).toBe('fresh-branch')
    await pane.unmount()
  })

  test('rapid Row 1 switches with a held store write persist the newest choice and read the environment once', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const { gate, open } = latch()
    let holdSet = false
    const w = world(on, {
      ...envWorld,
      store,
      beforeStoreSet: async key => { if (holdSet && key === BAND_KEY) await gate },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    expect(w.repos).toEqual([])
    const pane = await paneOf($, 'tw-cache')

    holdSet = true
    const p1 = pane.select('cache-row1-select', 'show')
    await settle()
    const p2 = pane.select('cache-row1-select', 'hide')
    holdSet = false
    open()
    await Promise.all([p1, p2])
    await settle()

    // The show's env read ran; the newest selection (hide) persisted and rules.
    expect(w.repos.length).toBeGreaterThanOrEqual(1)
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'hide', row2: 'auto' })
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    await pane.unmount()
  })

  test('a delayed env read finishing while Row 1 is shown still repaints the branch', { options: { row1Environment: 'show' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const { gate, open } = latch()
    let holdRepo = false
    const w = world(on, {
      ...envWorld,
      repo: async () => { if (holdRepo) await gate; return envWorld.repo },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')

    holdRepo = true
    const turnPromise = $.turn.complete(turn())
    await settle()
    const beforeRelease = w.invalidations.filter(e => e === 'ui.render').length
    holdRepo = false
    open()
    await turnPromise
    await settle()

    expect(w.invalidations.filter(e => e === 'ui.render').length).toBeGreaterThan(beforeRelease)
    expect(findByKey((await bandOf($))?.tree, 'env-branch')?.props?.label).toBe('main')
    await pane.unmount()
  })

  test('a delayed session.start Layout read landing after /clear cannot overwrite the new session', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([[BAND_KEY, { v: 1, row1: null, row2: 'macos' }]])
    const { gate, open } = latch()
    let sid = 'S1'
    let holdGet = true
    world(on, {
      ...envWorld,
      store,
      sid: () => sid,
      beforeStoreGet: async key => { if (holdGet && key === BAND_KEY) await gate },
    })
    const starting = $.session.start(bandSession)
    await settle()

    sid = 'S2'
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    await settle()
    holdGet = false
    open()
    await starting
    await $.turn.complete(turn())
    await settle()

    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()
    const pane = await paneOf($, 'tw-cache')
    expect(layoutProps(await pane.read())).toMatchObject({ value: 'auto' })
    await pane.unmount()
  })

  test('a rejected session.id during /clear never writes an empty-SID Band key', async () => {
    const hooks: Array<{ event: string; matcher: unknown; fn: (...args: any[]) => any }> = []
    register(((event: string, matcherOrFn: any, maybeFn?: any) => {
      hooks.push({ event, matcher: typeof matcherOrFn === 'function' ? undefined : matcherOrFn,
        fn: typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn })
      return { catch: () => {} }
    }) as unknown as On, {})
    const store = new Map<string, unknown>([[BAND_KEY, { v: 1, row1: null, row2: 'windows' }]])
    const { gate, open } = latch()
    let failId = false
    let holdDelete = false
    const element = (type: string) => (props: any) => ({ type, props, children: props.children ?? [] })
    const fake$ = {
      session: {
        id: async () => { if (failId) throw new Error('no sid'); return 'S1' },
        info: async () => ({ platform: 'macos' }),
        root: async () => '',
        usage: async () => ({ startedAt: START, context: { window: 512000, tokens: 200000 }, rateLimits: [] }),
        surfaces: async () => ['desktop'],
        messages: async () => [],
      },
      agent: { list: async () => [] },
      command: { list: async () => [], register: async () => ({ command: '' }) },
      clock: { now: async () => START, after: () => ({ cancel: () => {} }) },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, v: unknown) => { store.set(k, v) },
        delete: async (k: string) => {
          if (holdDelete && k === BAND_KEY) await gate
          store.delete(k)
        },
      },
      ui: {
        resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button'), Select: element('Select'), Svg: element('Svg') }),
        status: () => {},
        invalidate: () => {},
        log: () => {},
      },
    }
    const startHook = hooks.find(h => h.event === 'session.start')!
    const endHook = hooks.find(h => h.event === 'session.end')!
    const cacheHook = hooks.find(h => h.event === 'ui.render' && (h.matcher as { requestId?: string })?.requestId === 'tw-cache')!
    await startHook.fn(fake$, bandSession, async () => ({ cwd: '/work' }))

    holdDelete = true
    failId = true
    const clearing = endHook.fn(fake$, { reason: 'clear', sessionId: 'S1', resume: {} }, async () => ({}))
    await flush()
    const cacheTree = cacheHook.fn(fake$, { surface: 'desktop', component: 'Pane', requestId: 'tw-cache', props: { placement: 'dock' } })
    const selecting = (findByKey(cacheTree, 'cache-row2-select')!.props!.onSelect as (v: string) => Promise<void>)('macos')
    await flush()
    holdDelete = false
    open()
    await Promise.all([clearing, selecting])

    expect(store.has('token-weather:band:')).toBe(false)
    expect(store.has(BAND_KEY)).toBe(false)
  })

  test('a store.set rejection does not reject the Row 2 selection or suppress repaint', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, {
      ...envWorld,
      store,
      beforeStoreSet: key => { if (key === BAND_KEY) throw new Error('store write failed') },
    })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const pane = await paneOf($, 'tw-cache')
    const before = w.invalidations.filter(e => e === 'ui.render').length

    await pane.select('cache-row2-select', 'windows')
    await settle()

    expect(layoutProps(await pane.read())).toMatchObject({ value: 'windows' })
    // Row 1 is hidden, so a Row 2 switch must not read its environment.
    expect(w.repos).toHaveLength(0)
    expect(w.invalidations.filter(e => e === 'ui.render').length).toBeGreaterThan(before)
    expect(findByKey((await bandOf($))?.tree, 'env-branch')).toBeUndefined()
    await pane.unmount()
  })

  test('without Select, both controls fall back to Button cycles over their own vocabularies', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, { ...envWorld, store })
    await $.session.start(bandSession)
    await $.turn.complete(turn())
    const mobile = await $.ui.mount({
      plugin: 'token-weather-mac',
      surface: 'mobile',
      component: 'Pane',
      requestId: 'tw-cache',
      props: { title: 'Cache', isFocused: true, bodyColumns: 40, placement: 'inline', scroll: { bodyRows: 24, offset: 0 }, view: {} },
    })
    const readTree = async () => {
      const tree = await mobile.drawn()
      return {
        tree,
        row1: row1Cycle({ tree }),
        row2: row2Cycle({ tree }),
      }
    }
    let view = await readTree()
    expect(view.row1).toBeDefined()
    expect(view.row2).toBeDefined()
    expect(view.row1?.label).toBe('Row 1: Hide')
    expect(view.row2?.label).toBe('Row 2: Auto')
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)

    // Row 2 cycles Auto -> Windows -> macOS -> Auto, persisting only explicit presets.
    await mobile.press({ key: 'cache-row2-cycle' })
    await settle()
    view = await readTree()
    expect(view.row2?.label).toBe('Row 2: Windows')
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: null, row2: 'windows' })
    expect(keysOf(await bandOf($))).toEqual(DEFAULT_BAND)

    await mobile.press({ key: 'cache-row2-cycle' })
    await settle()
    view = await readTree()
    expect(view.row2?.label).toBe('Row 2: macOS')

    await mobile.press({ key: 'cache-row2-cycle' })
    await settle()
    view = await readTree()
    expect(view.row2?.label).toBe('Row 2: Auto')
    expect(store.has(BAND_KEY)).toBe(false)
    expect(w.deletes).toContain(BAND_KEY)

    // Row 1 toggles Hide -> Show: an explicit override plus one env read.
    const before = w.repos.length
    await mobile.press({ key: 'cache-row1-cycle' })
    await settle()
    view = await readTree()
    expect(view.row1?.label).toBe('Row 1: Show')
    expect(store.get(BAND_KEY)).toEqual({ v: 1, row1: 'show', row2: 'auto' })
    expect(w.repos.length).toBe(before + 1)
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeDefined()

    await mobile.press({ key: 'cache-row1-cycle' })
    await settle()
    view = await readTree()
    expect(view.row1?.label).toBe('Row 1: Hide')
    expect(findByKey((await bandOf($))?.tree, 'env-row')).toBeUndefined()

    // The terminal surface, which does provide Select, shows the select form.
    const term = await paneOf($, 'tw-cache', { surface: 'terminal' })
    expect(layoutProps(term)).toMatchObject({ value: 'auto' })
    expect(row1Props(term)).toMatchObject({ value: 'hide' })
    await term.unmount()
    await mobile.unmount()
  })
})

describe('Background tasks finished-subagent subtitle (Mac 0.7.8)', () => {
  const gitRepo = (root: string): SessionRepo => ({ root, remote: null, internal: false, name: null })
  const envWorld = {
    live: { tokens: 200000 },
    rawMax: 512000,
    root: '/work',
    repo: gitRepo('/work'),
    files: { '/work/.git/HEAD': 'ref: refs/heads/main\n' },
  }
  const settle = async () => { for (let i = 0; i < 40; i++) await flush() }
  const latch = () => {
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    return { gate, open }
  }

  test('async Agent completion via task-notification records live in chronological order with grey subtitle, even after 25+ Bash calls', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
    on('tool.call', { tool: 'Agent' }, () => ({
      result: {
        status: 'async_launched',
        agentId: 'ag-chrono',
        description: 'Map token-weather-mac lines',
        resolvedModel: 'claude-haiku-5-5',
        prompt: 'p',
        outputFile: '/tmp/ag-chrono.out',
      },
    }))
    const messages: SessionMessage[] = []
    world(on, { ...envWorld, messages })
    await $.session.start(bandSession)

    // 25 older Bash calls before the subagent finishes.
    for (let i = 0; i < 25; i++) {
      await $.tool.call({ tool: 'Bash', command: `echo old-${i}`, description: `Old shell ${i}` })
    }
    await $.tool.call({ tool: 'Agent', description: 'Map token-weather-mac lines', subagent_type: 'Explore', model: 'haiku', prompt: 'p' } as any)
    await clock.advance(44622)
    await $.prompt.submit({
      text: '<task-notification><task-id>ag-chrono</task-id><status>completed</status><summary>Agent "Map token-weather-mac lines" finished</summary><usage><duration_ms>44622</duration_ms></usage></task-notification>',
      wait: false,
      origin: { kind: 'task-notification' },
    })
    // 5 newer Bash calls after the subagent finished, plus a turn.complete that runs reconcileBgTasks.
    for (let i = 0; i < 5; i++) {
      await $.tool.call({ tool: 'Bash', command: `echo new-${i}`, description: `New shell ${i}` })
    }
    messages.push({
      role: 'user',
      toolUses: [],
      text: '<task-notification><task-id>ag-chrono</task-id><status>completed</status><summary>Agent "Map token-weather-mac lines" finished</summary><usage><duration_ms>44622</duration_ms></usage></task-notification>',
    })
    await $.turn.complete(turn())

    await (await bandOf($))?.press('env-bg')
    const pane = await paneOf($, 'tw-background')
    expect(pane.text).toContain('▾ Finished 31')
    expect(pane.text).toContain('Map token-weather-mac lines')
    expect(pane.text).toContain('Explore · Haiku 5.5 · completed')
    expect(pane.text).toContain('45s')

    // Chronological order: New shell 4..0 appear BEFORE the subagent, Old shell 24..0 AFTER it
    // (reconcileBgTasks on turn.complete must not bump the already-finished subagent back to index 0).
    const new0Idx = pane.text.indexOf('New shell 0')
    const agentIdx = pane.text.indexOf('Map token-weather-mac lines')
    const old24Idx = pane.text.indexOf('Old shell 24')
    expect(new0Idx).toBeGreaterThan(-1)
    expect(agentIdx).toBeGreaterThan(new0Idx)
    expect(old24Idx).toBeGreaterThan(agentIdx)

    // Subagent card carries the dimColor subtitle; Bash card stays single-line when collapsed.
    const agentCard = findByKey(pane.tree, 'bg-card-ag-chrono')
    expect(agentCard?.children).toHaveLength(2)
    const subNode = textElements(agentCard?.children?.[1])[0]
    expect(subNode?.props?.dimColor).toBe(true)
    expect(shownText(subNode!)).toBe('Explore · Haiku 5.5 · completed')

    const bashCard = pane.buttons.find(b => b.props?.label === 'New shell 0')
    expect(bashCard?.key).toBeDefined()
    const bashCardBox = findByKey(pane.tree, bashCard!.key!.replace('bg-item-', 'bg-card-'))
    expect(bashCardBox?.children).toHaveLength(1)
    await pane.unmount()
  })

  test('finished subagent subtitle prefers resolvedModel/modelsUsed over input.model, upgrades on dedup, and keeps Bash/Monitor single-line', async ($, on) => {
    mock.clock(on, { now: START })
    on('tool.call', { tool: 'Agent' }, ($, e) => {
      const desc = String((e as { description?: string }).description ?? '')
      if (desc === 'Live resolved') {
        return {
          result: {
            status: 'completed',
            agentId: 'ag-live-res',
            agentType: 'judge',
            resolvedModel: 'claude-fable-5',
            modelsUsed: ['claude-sonnet-5-5'],
            totalDurationMs: 12000,
            prompt: 'p',
            content: [],
          },
        }
      }
      if (desc === 'Live empty resolved') {
        return {
          result: {
            status: 'completed',
            agentId: 'ag-live-empty',
            resolvedModel: '',
            modelsUsed: ['claude-opus-5-5'],
            totalDurationMs: 5000,
            prompt: 'p',
            content: [],
          },
        }
      }
      return {
        result: {
          status: 'async_launched',
          agentId: 'ag-reconcile',
          description: 'Reconciled async',
          resolvedModel: 'claude-sonnet-5-5',
          prompt: 'p',
          outputFile: '/tmp/ag-reconcile.out',
        },
      }
    })
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
    on('tool.call', { tool: 'Monitor' }, () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))

    const messages: SessionMessage[] = [
      {
        role: 'assistant',
        text: '',
        toolUses: [
          {
            tool_use_id: 'tu-hist-res',
            tool: 'Agent',
            input: { description: 'Transcript resolved', subagent_type: 'Explore', model: 'haiku' },
            result: {
              status: 'async_launched',
              agentId: 'ag-hist-res',
              resolvedModel: 'claude-haiku-5-5',
              prompt: 'p',
              outputFile: '/tmp/ag-hist-res.out',
            },
          } as any,
          {
            tool_use_id: 'tu-hist-upgrade',
            tool: 'Agent',
            input: { description: 'Roster upgrade', subagent_type: 'judge' },
            result: {
              status: 'completed',
              agentId: 'ag-upgrade',
              resolvedModel: 'claude-fable-5',
              prompt: 'p',
              content: [],
            },
          } as any,
          {
            tool_use_id: 'tu-hist-bare',
            tool: 'Agent',
            input: { description: 'Bare subagent' },
            result: { status: 'completed', agentId: 'ag-bare', prompt: 'p', content: [] },
          } as any,
        ],
      },
      {
        role: 'user',
        toolUses: [],
        text: '<task-notification><task-id>ag-hist-res</task-id><status>failed</status><usage><duration_ms>9000</duration_ms></usage></task-notification>',
      },
    ]
    // Roster entry ag-upgrade lacks a type (transcriptTasks supplies one and is pushed first);
    // ag-roster-only has no transcript counterpart and tests the s.agentsList fallback directly.
    const agents: AgentInfo[] = [
      { id: 'ag-upgrade', type: '', description: 'Roster upgrade', status: 'completed', name: 'Roster upgrade', kind: 'local_agent', taskStatus: 'completed', label: 'Roster upgrade', startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true },
      { id: 'ag-roster-only', type: 'judge', description: 'Roster fallback only', status: 'completed', name: 'Roster fallback only', kind: 'local_agent', taskStatus: 'completed', label: 'Roster fallback only', startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true },
    ]
    world(on, { ...envWorld, messages, agents })
    await $.session.start(bandSession)
    // 2.1.295's AgentInfo carries no model, so the roster fallback's model comes from s.agentModels.
    await $.turn.complete({ ...turn(), agentId: 'ag-roster-only', usage: usage({ model: 'claude-sonnet-5-5' }) })

    await $.tool.call({ tool: 'Agent', description: 'Live resolved', subagent_type: 'Explore', model: 'haiku', prompt: 'p' } as any)
    await $.tool.call({ tool: 'Agent', description: 'Live empty resolved', model: 'haiku', prompt: 'p' } as any)
    await $.tool.call({ tool: 'Bash', command: 'echo hi', description: 'Single-line shell' })
    await $.tool.call({ tool: 'Monitor', command: 'tail -f x', description: 'Single-line monitor', timeout_ms: 1000 })

    // Async launch reconciled via turn.complete when prompt.submit did not fire.
    await $.tool.call({ tool: 'Agent', description: 'Reconciled async', subagent_type: 'judge', prompt: 'p' } as any)
    messages.push({
      role: 'user',
      toolUses: [],
      text: '<task-notification><task-id>ag-reconcile</task-id><status>completed</status><summary>Agent "Reconciled async" finished</summary><usage><duration_ms>7000</duration_ms></usage></task-notification>',
    })
    await $.turn.complete(turn())

    await (await bandOf($))?.press('env-bg')
    const pane = await paneOf($, 'tw-background')

    // Live resolvedModel + agentType override input.model + input.subagent_type.
    expect(pane.text).toContain('judge · Fable 5 · completed')
    // Empty resolvedModel falls through via `||` to modelsUsed[0] and defaults unknown type to Subagent.
    expect(pane.text).toContain('Subagent · Opus 5.5 · completed')
    // Transcript async launch reads resolvedModel + notification status (failed -> Failed).
    expect(pane.text).toContain('Explore · Haiku 5.5 · failed')
    expect(pane.text).toContain('Failed')
    // Reconciled async launch appears with its resolvedModel and notification duration_ms.
    expect(pane.text).toContain('judge · Sonnet 5.5 · completed')
    expect(pane.text).toContain('7s')
    // Unknown type + unknown model drops model cleanly without placeholder.
    expect(pane.text).toContain('Subagent · completed')

    // Dedup-upgrade: ag-upgrade was in transcriptTasks before agentsList,
    // and roster entry lacking type/model does not overwrite it.
    const upgradeCard = findByKey(pane.tree, 'bg-card-ag-upgrade')
    expect(shownText(textElements(upgradeCard?.children?.[1])[0]!)).toBe('judge · Fable 5 · completed')
    // Non-active s.agentsList fallback with no transcript counterpart renders its own subtitle.
    const rosterOnlyCard = findByKey(pane.tree, 'bg-card-ag-roster-only')
    expect(shownText(textElements(rosterOnlyCard?.children?.[1])[0]!)).toBe('judge · Sonnet 5.5 · completed')

    // Bash and Monitor finished cards stay single-line when collapsed.
    const bashBtn = pane.buttons.find(b => b.props?.label === 'Single-line shell')!
    const monBtn = pane.buttons.find(b => b.props?.label === 'Single-line monitor')!
    expect(findByKey(pane.tree, bashBtn.key!.replace('bg-item-', 'bg-card-'))?.children).toHaveLength(1)
    expect(findByKey(pane.tree, monBtn.key!.replace('bg-item-', 'bg-card-'))?.children).toHaveLength(1)
    await pane.unmount()
  })

  test('pushFinished upgrades liveFinishedTasks missing model/type from transcriptTasks, TaskStop stops async Agent without flipping back, and agentModels stays bounded at 60 while preserving roster', async ($, on) => {
    mock.clock(on, { now: START })
    on('tool.call', { tool: 'Agent' }, ($, e) => {
      const desc = String((e as { description?: string }).description ?? '')
      if (desc === 'Stoppable async') {
        return {
          result: {
            status: 'async_launched',
            agentId: 'ag-stop-live',
            description: 'Stoppable async',
            resolvedModel: 'claude-haiku-5-5',
            prompt: 'p',
            outputFile: '/tmp/ag-stop-live.out',
          },
        }
      }
      return {
        result: {
          status: 'completed',
          agentId: desc,
          resolvedModel: 'claude-fable-5',
          prompt: 'p',
          content: [],
        },
      }
    })
    on('tool.call', { tool: 'TaskStop' }, ($, e) => ({
      result: { task_id: (e as { task_id?: string }).task_id },
    }))
    const messages: SessionMessage[] = [
      {
        role: 'assistant',
        text: '',
        toolUses: [
          {
            tool_use_id: 'tu-live-bare',
            tool: 'Agent',
            input: { description: 'Live bare', subagent_type: 'judge' },
            result: { status: 'completed', agentId: 'ag-live-bare', resolvedModel: 'claude-opus-5-5', prompt: 'p', content: [] },
          } as any,
          // Transcript rows with no resolvedModel/input.model: only entries still in s.agentModels show a model.
          {
            tool_use_id: 'tu-evict',
            tool: 'Agent',
            input: { description: 'Evicted model agent' },
            result: { status: 'completed', agentId: 'ag-evict-0', prompt: 'p', content: [] },
          } as any,
          {
            tool_use_id: 'tu-kept',
            tool: 'Agent',
            input: { description: 'Kept boundary agent' },
            result: { status: 'completed', agentId: 'ag-keep-59', prompt: 'p', content: [] },
          } as any,
        ],
      },
    ]
    // The roster entry omits a model (2.1.295's AgentInfo has none), so its Running subtitle
    // relies on s.agentModels['ag-keep-roster'] surviving eviction.
    const agents: AgentInfo[] = [
      { id: 'ag-keep-roster', type: 'Explore', description: 'Active roster', status: 'running', name: 'Active roster', kind: 'local_agent', taskStatus: 'running', label: 'Active roster', startTime: START, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true },
    ]
    world(on, { ...envWorld, messages, agents })
    await $.session.start(bandSession)

    // Seed ag-keep-roster (oldest, protected by keepIds), ag-evict-0 (61st from newest -> evicted),
    // ag-keep-59 (60th from newest -> kept), plus 57 ag-cap-* entries and ag-stop-live below = 61 total keys.
    await $.turn.complete({ ...turn(), agentId: 'ag-keep-roster', usage: usage({ model: 'claude-haiku-5-5' }) })
    await $.turn.complete({ ...turn(), agentId: 'ag-evict-0', usage: usage({ model: 'claude-opus-5-5' }) })
    await $.turn.complete({ ...turn(), agentId: 'ag-keep-59', usage: usage({ model: 'claude-opus-5-5' }) })
    for (let i = 0; i < 57; i++) {
      await $.turn.complete({ ...turn(), agentId: `ag-cap-${i}`, usage: usage({ model: 'claude-fable-5' }) })
    }
    await $.turn.complete(turn())

    // Pre-restart async launch whose task-notification arrives live without model/type:
    // liveFinishedTasks records it bare, and transcriptTasks upgrades it in place.
    await $.prompt.submit({
      text: '<task-notification><task-id>ag-live-bare</task-id><status>completed</status><summary>Agent "Live bare" finished</summary></task-notification>',
      wait: false,
      origin: { kind: 'task-notification' },
    })

    // TaskStop on a pending async Agent launch records it as stopped (61st key in s.agentModels, evicting ag-evict-0),
    // and a late completed notification must not flip it back.
    await $.tool.call({ tool: 'Agent', description: 'Stoppable async', subagent_type: 'Explore', prompt: 'p' } as any)
    await $.tool.call({ tool: 'TaskStop', task_id: 'ag-stop-live' } as any)
    await $.prompt.submit({
      text: '<task-notification><task-id>ag-stop-live</task-id><status>completed</status><summary>Agent "Stoppable async" finished</summary></task-notification>',
      wait: false,
      origin: { kind: 'task-notification' },
    })

    await (await bandOf($))?.press('env-bg')
    const pane = await paneOf($, 'tw-background')
    expect(pane.text).toContain('Explore · Haiku 5.5 · stopped')
    expect(pane.text).not.toContain('Explore · Haiku 5.5 · completed')
    expect(pane.text).toContain('Explore · Haiku 5.5 · running')
    const bareCard = findByKey(pane.tree, 'bg-card-ag-live-bare')
    expect(shownText(textElements(bareCard?.children?.[1])[0]!)).toBe('judge · Opus 5.5 · completed')
    // Exact 60-entry boundary: 61st-oldest ag-evict-0 was evicted, while 60th-oldest ag-keep-59 survived.
    const evictedCard = findByKey(pane.tree, 'bg-card-ag-evict-0')
    expect(shownText(textElements(evictedCard?.children?.[1])[0]!)).toBe('Subagent · completed')
    const keptCard = findByKey(pane.tree, 'bg-card-ag-keep-59')
    expect(shownText(textElements(keptCard?.children?.[1])[0]!)).toBe('Subagent · Opus 5.5 · completed')
    await pane.unmount()
  })

  test('task-notification prompt.submit resolved after /clear cannot leak a pre-clear Agent card into the cleared session', async ($, on) => {
    const { gate, open } = latch()
    let holdClock = false
    on('clock.now', async () => {
      if (holdClock) {
        holdClock = false
        await gate
      }
      return { value: START }
    })
    on('clock.after', () => ({ value: undefined }))
    world(on, { ...envWorld })
    await $.session.start(bandSession)

    holdClock = true
    const submitting = $.prompt.submit({
      text: '<task-notification><task-id>ag-pre-clear</task-id><status>completed</status><summary>Agent "Pre-clear agent" finished</summary></task-notification>',
      wait: false,
      origin: { kind: 'task-notification' },
    })
    await settle()
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: {} as any })
    open()
    await submitting
    await settle()

    await (await bandOf($))?.press('env-bg')
    const pane = await paneOf($, 'tw-background')
    expect(pane.text).not.toContain('Pre-clear agent')
    expect(pane.text).toContain('No agents, shells, or monitors recorded in this session yet.')
    await pane.unmount()
  })
})
