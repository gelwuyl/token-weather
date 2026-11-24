import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2]
if (!target || !path.isAbsolute(target)) throw new Error('Pass a new absolute preview folder as the only argument.')
if (fs.existsSync(target)) throw new Error('Target already exists. Inspect it before replacing any development preview.')
const name = 'token-tax-weather-preview'
const original = fs.readFileSync(path.join(root, 'token-tax-weather/hooks/register.ts'), 'utf8')
const hash = crypto.createHash('sha256').update(original).digest('hex')
function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Expected one source marker: ${before}`)
  return source.replace(before, after)
}
let source = original.replaceAll('token-tax-weather', name)
  .replaceAll('cache-tax', 'preview-cache-tax').replaceAll('keepwarm', 'preview-keepwarm')
source = once(source, 'export const register: Register = on => {', 'const registerCandidate: Register = on => {')
source = once(source, "const PING_PROMPT = 'Reply with the single word: warm'\n", '')
source = once(source, 'reply = await $.model.fork({ prompt: PING_PROMPT })',
  "reply = await Promise.resolve<Awaited<ReturnType<EngineInterface['model']['fork']>>>({ isAnswered: false, reason: 'nothing-to-fork' })")
source = once(source, "  on('command.run', { command: 'preview-keepwarm' }, async ($, e) => {",
  "  on('command.run', { command: 'preview-keepwarm' }, async ($, e) => {\n    if (e.command === 'preview-keepwarm') return { text: 'Paid warming is disabled in this development preview.' }")
source = once(source, '$.ui.status(text)', 'void text')
source = once(source, '    $.clock.after(3000, () => { void publish($, s) })\n    return r',
  "    $.clock.after(3000, () => { void publish($, s) })\n    $.ui.toast('0.5.0 development preview enabled. Installed 0.4.27 is unchanged.')\n    return r")
source += `

export const register: Register = (on, options) => {
  registerCandidate(on, options)
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const hasPreview = e.props.rows.some(row => row.plugin === '${name}')
    return next({ ...e, props: { ...e.props,
      rows: hasPreview ? e.props.rows.filter(row => row.plugin !== 'token-tax-weather') : e.props.rows,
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
  name, version: '0.5.0', author: { name: 'Local development' },
  description: `Session-local native environment-band preview; source ${hash.slice(0, 12)}. Warming disabled; installed plugin unchanged.`,
}, null, 2) + '\n')
console.log(JSON.stringify({ folder: target, sourceSha256: hash, name, version: '0.5.0' }, null, 2))
