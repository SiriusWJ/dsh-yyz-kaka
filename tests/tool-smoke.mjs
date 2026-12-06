/**
 * 咔咔工具冒烟测试：在临时 DSH_HOME 里用真实预设模块执行全部工具。
 *
 * 覆盖：参数 schema、执行结果、输出 schema、以及落盘副作用
 * （日记、画作、发件箱、事件表、心情）。
 *
 * 运行：node --input-type=module tests/tool-smoke.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'kaka-tool-smoke-'))
process.env.DSH_HOME = home

const failures = []
function check(label, ok, detail) {
  if (ok) return
  failures.push(`${label}${detail ? `：${detail}` : ''}`)
}

const tools = new Map()
function makeCtx() {
  return {
    systemPrompt: { section: () => {}, variable: () => {} },
    tools: { register: (tool) => { tools.set(tool.name, tool) } },
  }
}

const memory = await import('../preset/kaka-memory.mjs')
const voice = await import('../preset/kaka-voice.mjs')
const draw = await import('../preset/kaka-draw.mjs')
const runtime = await import('../lib/runtime.js')

memory.apply(makeCtx())
await voice.apply(makeCtx())
await draw.apply(makeCtx())

/** 输出 schema 的必填与类型检查。 */
function schemaProblems(tool, value) {
  const schema = tool.output?.schema || {}
  const props = schema.properties || {}
  const problems = []
  for (const [key, spec] of Object.entries(props)) {
    if (spec?.required === true && !(key in value)) problems.push(`缺 ${key}`)
    if (!(key in value)) continue
    const v = value[key]
    if (spec.type === 'string' && typeof v !== 'string') problems.push(`${key} 应为 string`)
    if (spec.type === 'integer' && !Number.isInteger(v)) problems.push(`${key} 应为 integer`)
    if (spec.type === 'number' && typeof v !== 'number') problems.push(`${key} 应为 number`)
    if (spec.type === 'boolean' && typeof v !== 'boolean') problems.push(`${key} 应为 boolean`)
    if (spec.type === 'array' && !Array.isArray(v)) problems.push(`${key} 应为 array`)
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) if (!(key in props)) problems.push(`多余字段 ${key}`)
  }
  return problems
}

const exec = {
  agent: { id: 'session-tool-smoke' },
  cwd: home,
  signal: new AbortController().signal,
}

const cases = [
  { tool: 'kaka_memory', args: { action: 'read', target: 'agent' } },
  { tool: 'kaka_memory', args: { action: 'read', target: 'user' }, label: 'kaka_memory(user)' },
  { tool: 'kaka_journal', args: { date: 'list' } },
  { tool: 'kaka_diary', args: { text: '工具冒烟：日记写入成功' } },
  { tool: 'kaka_beep', args: { sound: 'clack' } },
  { tool: 'kaka_mood', args: { mood: 'proud' } },
  { tool: 'kaka_memory', args: { action: 'replace', target: 'agent', content: '# MEMORY.md\n\n- 冒烟测试写入' }, label: 'kaka_memory(replace)' },
  { tool: 'kaka_remind', args: { afterMinutes: 5, what: '工具冒烟闹钟', mode: 'notify' } },
  {
    tool: 'kaka_draw',
    args: {
      title: '工具冒烟',
      kind: 'free',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240"><rect width="320" height="240" fill="#f4f2ee"/><circle cx="160" cy="120" r="60" fill="#d9482a"/></svg>',
    },
  },
]

const outputs = new Map()
for (const item of cases) {
  const label = item.label || item.tool
  const tool = tools.get(item.tool)
  if (!tool) { check(label, false, '工具未注册'); continue }
  try {
    const value = await tool.execute(item.args, exec)
    outputs.set(label, value)
    const problems = schemaProblems(tool, value)
    check(label, problems.length === 0, problems.join('；'))
  } catch (err) {
    check(label, false, `抛错 ${err?.message || err}`)
  }
}

// 副作用检查
const diary = join(home, 'kaka', 'diary', `${runtime.dateKey()}.md`)
check('日记落盘', existsSync(diary) && readFileSync(diary, 'utf8').includes('工具冒烟'), diary)
check('日记标记', runtime.getState().lastDiaryDate === runtime.dateKey(), runtime.getState().lastDiaryDate)
check('整理标记', runtime.getState().lastDreamDate === runtime.dateKey(), runtime.getState().lastDreamDate)

const artDir = join(home, 'kaka', 'art')
const artFiles = existsSync(artDir) ? readdirSync(artDir) : []
check('画作 SVG', artFiles.some(f => f.endsWith('.svg')), artFiles.join(','))
check('画作 PNG', artFiles.some(f => f.endsWith('.png')), artFiles.join(','))

const outbox = runtime.outboxSince(0)
const beeps = outbox.filter(e => e.kind === 'beep')
check('发件箱 beep', beeps.length >= 1 && beeps.some(e => e.sfx?.name === 'clack'), JSON.stringify(beeps.map(b => b.sfx)))

const state = runtime.getState()
check('事件表 reminder', (state.events || []).some(e => e.kind === 'reminder'), JSON.stringify(state.events))
check('心情 proud', runtime.currentMood().name === 'proud', runtime.currentMood().name)

rmSync(home, { recursive: true, force: true })

if (failures.length) {
  console.error('TOOL SMOKE FAIL')
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`TOOL SMOKE OK (${cases.length} 次调用，10 项副作用检查)`)
