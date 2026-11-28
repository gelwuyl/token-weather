import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2]
if (!target || !path.isAbsolute(target)) throw new Error('Pass a new absolute preview folder as the only argument.')
if (fs.existsSync(target)) throw new Error('Target already exists. Inspect it before replacing any development preview.')
const name = 'token-weather-preview'
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'token-weather-windows/.claude-plugin/plugin.json'), 'utf8'))
const original = fs.readFileSync(path.join(root, 'token-weather-windows/hooks/register.ts'), 'utf8')
const hash = crypto.createHash('sha256').update(original).digest('hex')
function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Expected one source marker: ${before}`)
  return source.replace(before, after)
}
let source = original
  // Exact identity replacement first, so the renamed Windows identity maps to
  // the preview name instead of corrupting into 'token-weather-preview-windows'.
  .replaceAll('token-weather-windows', name)
  // Exact store-key prefix isolation (the release module keeps 'token-weather:*').
  .replaceAll('token-weather:', `${name}:`)
  .replaceAll('tw-', 'preview-tw-')
source = once(source, 'export const register: Register = (on, options) => {', 'const registerCandidate: Register = (on, options) => {')
source = once(source, "const PING_PROMPT = 'Reply with the single word: warm'\n", '')
source = once(source, 'reply = await $.model.fork({ prompt: PING_PROMPT })',
  "reply = await Promise.resolve<Awaited<ReturnType<EngineInterface['model']['fork']>>>({ isAnswered: false, reason: 'nothing-to-fork' })")
const warmingHandler = "  on('command.run', { command: 'preview-tw-keepwarm' }, async ($, e, next) => {\n    if (!claimed.has(e.command)) return next(e)"
source = once(source, warmingHandler,
  `${warmingHandler}\n    if (e.command === 'preview-tw-keepwarm') return { text: 'Paid warming is disabled in this development preview.' }`)
const paneWarmFn = 'async function armFromPane($: EngineInterface, s: State, windowMs: number, clearGen: number): Promise<string> {\n  const now = await $.clock.now()\n  if (s.clearGen !== clearGen) return \'Canceled by /clear. Warming was not armed.\'\n  const armed = await startWindow($, s, windowMs, PING_AFTER_MS, clearGen)\n  return armed ? armedText(s, now, windowMs)\n    : s.clearGen !== clearGen ? \'Canceled by /clear. Warming was not armed.\'\n    : \'Warming was turned off before it started.\'\n}'
source = once(source, paneWarmFn,
  "async function armFromPane(_$: EngineInterface, _s: State, _windowMs: number, _clearGen: number): Promise<string> {\n  return 'Paid warming is disabled in this development preview.'\n}")
source = once(source, '$.ui.status(text)', 'void text')
source = once(source, '    $.clock.after(3000, () => { void publish($, s) })\n    return r',
  `    $.clock.after(3000, () => { void publish($, s) })\n    $.ui.toast('${manifest.version} development preview enabled. Installed plugin is unchanged.')\n    return r`)
source += `

export const register: Register = (on, options) => {
  registerCandidate(on, options)
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const hasPreview = e.props.rows.some(row => row.plugin === '${name}')
    return next({ ...e, props: { ...e.props,
      rows: hasPreview ? e.props.rows.filter(row => row.plugin !== 'token-weather' && row.plugin !== 'token-weather-windows') : e.props.rows,
    } })
  })
}
`
if (source.includes('$.model.')) throw new Error('Preview still contains a model request; refusing to stage it.')
fs.mkdirSync(path.join(target, 'hooks'), { recursive: true })
fs.mkdirSync(path.join(target, '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(target, 'hooks/register.ts'), source)
fs.writeFileSync(path.join(target, 'hooks/hooks.json'), JSON.stringify({ modules: ['./register.ts'] }, null, 2) + '\n')
fs.writeFileSync(path.join(target, '.claude-plugin/plugin.json'), JSON.stringify({
  name, version: manifest.version, author: { name: 'Local development' },
  description: `Session-local native environment-band preview; source ${hash.slice(0, 12)}. Warming disabled; installed plugin unchanged.`,
  ...(manifest.userConfig ? { userConfig: manifest.userConfig } : {}),
}, null, 2) + '\n')
console.log(JSON.stringify({ folder: target, sourceSha256: hash, name, version: manifest.version }, null, 2))
