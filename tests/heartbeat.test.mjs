/**
 * 心跳纯逻辑测试：时钟、免打扰、信号、节奏、决定。
 * 运行：node --test tests/heartbeat.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseClock,
  inQuietHours,
  dayKey,
  yesterdayKey,
  collectSignals,
  arousalOf,
  nextIntervalMs,
  decide,
  renderLocalLine,
  renderNightlyPrompt,
  renderCarePrompt,
} from '../lib/heartbeat.mjs'

const at = (hour, minute) => new Date(2026, 11, 6, hour, minute, 0)
const settings = {
  life: { windowStart: '00:00', windowEnd: '08:00', diaryAt: '23:00' },
  heartbeat: { enabled: true, modelPerDay: 3, modelPerHour: 1, dedupeMinutes: 90, quietWhileUserActiveSeconds: 120, localsPerHour: 2 },
}
const baseState = { lastDiaryDate: '', lastDreamDate: '', lastGreetDate: '', phase: 'awake' }

test('parseClock', () => {
  assert.equal(parseClock('23:00'), 1380)
  assert.equal(parseClock('00:05'), 5)
  assert.equal(parseClock('24:00'), undefined)
  assert.equal(parseClock('bad'), undefined)
})

test('inQuietHours 支持跨午夜', () => {
  assert.equal(inQuietHours({ start: '00:00', end: '08:00' }, at(3, 0)), true)
  assert.equal(inQuietHours({ start: '00:00', end: '08:00' }, at(9, 0)), false)
  assert.equal(inQuietHours({ start: '23:00', end: '08:00' }, at(23, 30)), true)
  assert.equal(inQuietHours({ start: '23:00', end: '08:00' }, at(12, 0)), false)
  assert.equal(inQuietHours(null, at(3, 0)), false)
})

test('dayKey / yesterdayKey', () => {
  assert.equal(dayKey(at(10, 0)), '2026-12-06')
  assert.equal(yesterdayKey(at(10, 0)), '2026-12-05')
})

test('固定时间写日记：到点且没写才有信号', () => {
  const now = at(23, 5)
  const signals = collectSignals({
    now,
    settings,
    heartbeat: { unanswered: 0 },
    state: { ...baseState, lastDiaryDate: '' },
    lastHumanActivity: now.getTime(),
    lastKakaActivity: now.getTime(),
  })
  const diary = signals.find(s => s.kind === 'nightly')
  assert.ok(diary, '应有夜间信号')
  assert.equal(diary.level, 'L2')
  assert.equal(diary.task, 'nightly')
})

test('还没到点不触发夜间任务', () => {
  const now = at(22, 30)
  const signals = collectSignals({
    now,
    settings,
    heartbeat: { unanswered: 0 },
    state: { ...baseState, lastDiaryDate: '' },
    lastHumanActivity: now.getTime(),
    lastKakaActivity: now.getTime(),
  })
  assert.equal(signals.find(s => s.kind === 'nightly'), undefined)
})

test('已写过日记则不再触发', () => {
  const now = at(23, 30)
  const signals = collectSignals({
    now,
    settings,
    heartbeat: { unanswered: 0 },
    state: { ...baseState, lastDiaryDate: '2026-12-06' },
    lastHumanActivity: now.getTime(),
    lastKakaActivity: now.getTime(),
  })
  assert.equal(signals.find(s => s.kind === 'nightly'), undefined)
})

test('arousal 有上限', () => {
  assert.equal(arousalOf([]), 0)
  assert.equal(arousalOf([{ weight: 5 }, { weight: 4 }]), 8)
})

test('间隔随情绪缩短、随未回应退避，并夹在范围内', () => {
  const calm = nextIntervalMs({ baseMinutes: 20, arousal: 0, unanswered: 0, seed: 's', now: 0 })
  const excited = nextIntervalMs({ baseMinutes: 20, arousal: 4, unanswered: 0, seed: 's', now: 0 })
  assert.ok(calm >= 20 * 60000)
  assert.ok(excited < calm, '高 arousal 应更快')
  const backedOff = nextIntervalMs({ baseMinutes: 20, arousal: 0, unanswered: 2, seed: 's', now: 0 })
  assert.ok(backedOff > calm, '未回应应退避')
  assert.ok(nextIntervalMs({ baseMinutes: 1, arousal: 8, unanswered: 0, seed: 's', now: 0 }) >= 3 * 60000)
  assert.ok(nextIntervalMs({ baseMinutes: 600, arousal: 0, unanswered: 9, seed: 's', now: 0 }) <= 12 * 3600 * 1000)
})

test('gate：用户刚说过话 → L0（夜间任务除外）', () => {
  const now = at(12, 0)
  const care = [{ key: 'care:1', kind: 'care', level: 'L1', weight: 2, text: '关心' }]
  const decision = decide({ settings, heartbeat: {}, signals: care, now, lastHumanActivity: now.getTime() - 30000, running: false })
  assert.equal(decision.level, 'L0')
  assert.equal(decision.suppressedBy, 'user-active')

  const nightly = [{ key: 'diary:1', kind: 'nightly', level: 'L2', weight: 5, task: 'nightly', text: '写日记' }]
  const nightDecision = decide({ settings, heartbeat: {}, signals: nightly, now: at(23, 5), lastHumanActivity: at(23, 5).getTime() - 30000, running: false })
  assert.equal(nightDecision.level, 'L2', '固定时间的夜间任务应放行')
})

test('gate：忙、连续没回应、关闭都静默', () => {
  const now = at(12, 0)
  const care = [{ key: 'care:1', kind: 'care', level: 'L1', weight: 2, text: '关心' }]
  assert.equal(decide({ settings, heartbeat: {}, signals: care, now, lastHumanActivity: 0, running: true }).suppressedBy, 'busy')
  assert.equal(decide({ settings, heartbeat: { unanswered: 2 }, signals: care, now, lastHumanActivity: 0, running: false }).suppressedBy, 'unanswered')
  const disabled = { ...settings, heartbeat: { ...settings.heartbeat, enabled: false } }
  assert.equal(decide({ settings: disabled, heartbeat: {}, signals: care, now, lastHumanActivity: 0, running: false }).suppressedBy, 'disabled')
})

test('gate：免打扰时段不冒泡', () => {
  const now = at(3, 0)
  const care = [{ key: 'care:1', kind: 'care', level: 'L1', weight: 2, text: '关心' }]
  const decision = decide({ settings, heartbeat: {}, signals: care, now, lastHumanActivity: 0, running: false })
  assert.equal(decision.level, 'L0')
  assert.equal(decision.suppressedBy, 'quiet')
})

test('gate：手动拍一下不看礼貌门', () => {
  const now = at(3, 0)
  const care = [{ key: 'care:1', kind: 'care', level: 'L1', weight: 2, text: '关心' }]
  const decision = decide({ settings, heartbeat: { unanswered: 5 }, signals: care, now, lastHumanActivity: now.getTime(), running: true, manual: true })
  assert.equal(decision.level, 'L1')
})

test('本地文案：按情绪给声音与心情', () => {
  const line = renderLocalLine('care', () => 0)
  assert.ok(line.text.length > 0)
  assert.equal(line.sound, 'chirp')
  assert.equal(line.mood, 'proud')
})

test('夜间提示词：一次回合完成日记 + 整理', () => {
  const prompt = renderNightlyPrompt({ now: at(23, 0), date: '2026-12-06' })
  assert.ok(prompt.includes('kaka_journal'))
  assert.ok(prompt.includes('kaka_diary'))
  assert.ok(prompt.includes('kaka_memory'))
  assert.ok(prompt.includes('2026-12-06'))
})

test('关心提示词：一句话、不调工具', () => {
  const prompt = renderCarePrompt({ now: at(15, 0), reason: '主人连轴转' })
  assert.ok(prompt.includes('一句话'))
  assert.ok(prompt.includes('不要调用工具'))
})
