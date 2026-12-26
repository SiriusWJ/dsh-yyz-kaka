// 冒烟测试：在真实 DSH 运行时（Electron asar 感知）里加载预设插件，
// 用假 ctx 收集注册结果，验证 defineTool 解析与工具 schema 形态。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = mkdtempSync(join(tmpdir(), 'kaka-presets-'))
process.env.DSH_HOME = home
process.on('exit', () => rmSync(home, { recursive: true, force: true }))
const root = new URL('../', import.meta.url).href

const registered = []
const sections = []
const variables = []

function makeCtx() {
  return {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      variable(name, provider) {
        variables.push(name)
        return () => {}
      },
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
  }
}

const memory = await import(root + 'preset/kaka-memory.mjs')
const voice = await import(root + 'preset/kaka-voice.mjs')
const draw = await import(root + 'preset/kaka-draw.mjs')

await memory.apply(makeCtx())
await voice.apply(makeCtx())
await draw.apply(makeCtx())

console.log('sections:', sections.map(s => `${s.name}@${s.order}`).join(', '))
console.log('variables:', variables.join(', '))
console.log('tools:', registered.map(d => d.name).join(', '))
for (const def of registered) {
  const required = def.parameters?.required || []
  console.log(`- ${def.name}: props=${Object.keys(def.parameters?.properties || {}).join('|')} required=${required.join('|')}`)
}
const sample = registered.find(d => d.name === 'kaka_beep')
assert.ok(sample, 'missing kaka_beep')
const args = { sound: 'clack' }
const value = await sample.execute(args, { signal: new AbortController().signal })
assert.equal(value.sound, args.sound)
assert.match(sample.output.render(args, value)[0].text, /clack/)
console.log('SMOKE OK')
