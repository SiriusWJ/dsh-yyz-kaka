/**
 * 运行时单元测试（node:test）。
 *
 * 用临时目录当 DSH_HOME，绝不碰真实的 ~/.dsh/kaka。
 * 运行：node --test tests/
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'kaka-test-'))
process.env.DSH_HOME = home

const runtime = await import('../lib/runtime.js')

after(() => {
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
})

before(() => {
  runtime.ensureDirs()
})

test('billedChars：汉字算 2、ASCII 算 1', () => {
  assert.equal(runtime.billedChars('咔咔'), 4)
  assert.equal(runtime.billedChars('ab'), 2)
  assert.equal(runtime.billedChars('咔嚓!'), 5)
})

test('记忆：写入、读取、渲染与摘要稳定', () => {
  runtime.writeMemory('agent', '# 长记忆\n- [决策] 用 deepseek-flash\n')
  runtime.writeMemory('user', '# 画像\n- 称呼：主人\n')

  const block = runtime.renderMemoryBlock()
  assert.ok(block.includes('用 deepseek-flash'))
  assert.ok(block.includes('称呼：主人'))

  const digest1 = runtime.memoryDigest()
  assert.equal(digest1, runtime.memoryDigest(), '同样的内容摘要必须一致')

  runtime.appendMemory('agent', '- [偏好] 喜欢白茶')
  const digest2 = runtime.memoryDigest()
  assert.notEqual(digest1, digest2, '内容变了摘要必须变')
  assert.ok(runtime.readMemory('agent').includes('喜欢白茶'))
})

test('渲染结果为空时返回空串（用于丢弃空章节）', () => {
  runtime.writeMemory('agent', '')
  runtime.writeMemory('user', '')
  assert.equal(runtime.renderMemoryBlock(), '')
})

test('日记：只有正文，素材另存', () => {
  runtime.appendJournalFact('测试一轮 · 3 分钟 · bash')
  runtime.appendDiaryNote('今天主人让我把插件跑起来了。')
  runtime.appendDiaryNote('夜里很安静，我把钳子收好。')

  const diary = runtime.readDiary()
  assert.ok(diary.startsWith('# '), '日记要有日期标题')
  assert.ok(diary.includes('插件跑起来了'))
  assert.ok(diary.includes('夜里很安静'))
  assert.ok(!diary.includes('测试一轮'), '日记正文不能出现素材')
  assert.ok(!diary.includes('## 流水'), '不应该再有流水小节')
  assert.ok(!/^\s*-\s/m.test(diary.replace(/^#.*$/gm, '')), '日记正文不应该有列表符号')

  const facts = runtime.readJournal()
  assert.ok(facts.includes('测试一轮'), '素材要落在 journal')
  assert.ok(facts.includes('bash'))
  assert.ok(!diary.includes('bash'), '素材里的工具名不能漏进日记')
})

test('梦：写入后能被读到，且可以列出', () => {
  runtime.writeDream('# 梦\n\n我梦到把主人的插件摊在壳上晒太阳。\n')
  const dream = runtime.readDream()
  assert.ok(dream.includes('晒太阳'))
  const list = runtime.recentDreams(3)
  assert.equal(list.length, 1)
  assert.ok(list[0].text.includes('晒太阳'))
})

test('事件表：安排、到期、取出后清空', () => {
  runtime.scheduleEvent('reminder', Date.now() - 1000, { what: '喝水' }, 'test-reminder')
  const due = runtime.takeDueEvents()
  assert.equal(due.length, 1)
  assert.equal(due[0].payload.what, '喝水')
  assert.equal(runtime.takeDueEvents().length, 0, '取过的必须被摘掉')
})

test('设置：补丁合并并夹紧数值', () => {
  const next = runtime.patchSettings({ voice: { volume: 9 } })
  assert.equal(next.voice.volume, 1, '音量要被夹到 1')
  const settings = runtime.getSettings()
  assert.equal(settings.notify.level, 'important', '未提供的字段保持默认')
})

test('设置：已移除窗口/静默阈值/宠物尺寸/嗓子字段', () => {
  const settings = runtime.getSettings()
  assert.equal(settings.life.windowStart, undefined)
  assert.equal(settings.life.windowEnd, undefined)
  assert.equal(settings.life.idleHours, undefined)
  assert.equal(settings.pet.size, undefined)
  assert.equal(settings.pet.enabled, undefined)
  assert.equal(settings.voice.voiceId, undefined)
  assert.equal(settings.voice.autoRead, undefined)
})

test('夜间窗口：固定 00:00–08:00，不可配置', () => {
  const at = hour => {
    const d = new Date()
    d.setHours(hour, 30, 0, 0)
    return d
  }
  assert.equal(runtime.inQuietWindow(at(3)), true)
  assert.equal(runtime.inQuietWindow(at(7)), true)
  assert.equal(runtime.inQuietWindow(at(8)), false)
  assert.equal(runtime.inQuietWindow(at(23)), false)
})

test('msUntilWindowEnd：固定夜间窗口', () => {
  const night = new Date()
  night.setHours(3, 0, 0, 0)
  const ms = runtime.msUntilWindowEnd(night)
  assert.ok(ms > 0 && ms < 8 * 3600_000, `ms=${ms}`)
  const day = new Date()
  day.setHours(12, 0, 0, 0)
  assert.equal(runtime.msUntilWindowEnd(day), 0)
})

test('pickRamble：总是从文案池里挑一条非空的话', () => {
  for (let i = 0; i < 20; i += 1) {
    const line = runtime.pickRamble()
    assert.equal(typeof line, 'string')
    assert.ok(line.length > 0)
  }
})

test('发件箱：序号递增，可增量取', () => {
  const before = runtime.outboxCursor()
  const entry = runtime.beep('done')
  assert.equal(entry.seq, before + 1)
  const items = runtime.outboxSince(before)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'beep')
})

test('心情：未知值回落到 idle', () => {
  const mood = runtime.setMood('咆哮', '')
  assert.equal(mood.name, 'idle')
})

test('清理：记忆可清空', () => {
  runtime.appendMemory('user', '- 临时')
  runtime.clearMemory()
  assert.ok(runtime.readMemory('user').includes('主人画像'))
})
