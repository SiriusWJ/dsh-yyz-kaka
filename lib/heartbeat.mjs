/**
 * 咔咔心跳 · 纯逻辑层（不碰 IO，全部可单测）。
 *
 * 设计见 docs/HEARTBEAT.md，实施方案见 docs/HEARTBEAT-PLAN.md。
 * 这里的函数只做三件事：算信号、算节奏、决定要不要开口/花不花钱。
 *
 * @module dsh-yyz-kaka/heartbeat
 */

/** 'HH:MM' → 一天中的分钟数；非法返回 undefined。 */
export function parseClock(text) {
  if (typeof text !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/u.exec(text.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return undefined
  return hours * 60 + minutes
}

/** 时间戳 → 一天中的分钟数。 */
export function minuteOfDay(date) {
  return date.getHours() * 60 + date.getMinutes()
}

/** 是否落在免打扰窗口（支持跨午夜，如 00:00–08:00）。 */
export function inQuietHours(quietHours, date) {
  if (!quietHours) return false
  const start = parseClock(quietHours.start)
  const end = parseClock(quietHours.end)
  if (start === undefined || end === undefined || start === end) return false
  const now = minuteOfDay(date)
  if (start < end) return now >= start && now < end
  return now >= start || now < end
}

/** 本地日期 key（YYYY-MM-DD）。 */
export function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 昨天的 key。 */
export function yesterdayKey(date) {
  const copy = new Date(date.getTime())
  copy.setDate(copy.getDate() - 1)
  return dayKey(copy)
}

/**
 * 收集信号。全部本地计算，0 token。
 * @param {object} input
 * @param {Date} input.now
 * @param {object} input.settings
 * @param {object} input.heartbeat 心跳状态（unanswered 等）
 * @param {object} input.state 宿主状态（lastDiaryDate / lastDreamDate / phase）
 * @param {number} input.lastHumanActivity
 * @param {number} input.lastKakaActivity
 * @returns {Array<{key:string,kind:string,level:'L1'|'L2',weight:number,task?:string,text:string}>}
 */
export function collectSignals({ now, settings, heartbeat, state, lastHumanActivity, lastKakaActivity }) {
  const signals = []
  const today = dayKey(now)
  const yesterday = yesterdayKey(now)
  const minute = minuteOfDay(now)
  const diaryAt = parseClock(settings?.life?.diaryAt || '23:00') ?? 23 * 60
  const quiet = inQuietHours(
    { start: settings?.life?.windowStart || '00:00', end: settings?.life?.windowEnd || '08:00' },
    now,
  )

  // 固定时间写日记：到点且今天没写
  if ((state.lastDiaryDate || '') !== today && minute >= diaryAt) {
    signals.push({
      key: `diary:${today}`,
      kind: 'nightly',
      level: 'L2',
      weight: 5,
      task: 'nightly',
      text: `到 ${String(Math.floor(diaryAt / 60)).padStart(2, '0')}:${String(diaryAt % 60).padStart(2, '0')} 了，今天还没写日记`,
    })
  }

  // 补写：昨天没写，且现在还没到今天的日记时间
  if (minute < diaryAt && (state.lastDiaryDate || '') !== yesterday && (state.lastDiaryDate || '') !== today) {
    signals.push({
      key: `diary-late:${yesterday}`,
      kind: 'late-diary',
      level: 'L2',
      weight: 3,
      task: 'late-diary',
      text: `昨天的日记还没写（${yesterday}）`,
    })
  }

  // 该整理了：今天日记已写，但记忆还没整理
  if ((state.lastDiaryDate || '') === today && (state.lastDreamDate || '') !== today) {
    signals.push({
      key: `tidy:${today}`,
      kind: 'tidy',
      level: 'L2',
      weight: 2,
      task: 'nightly',
      text: '今天还没整理记忆',
    })
  }

  // 深夜提醒：23:30 之后用户还在活动，一天一次
  if ((minute >= 23 * 60 + 30 || minute < 3 * 60) && now - lastHumanActivity < 10 * 60000) {
    signals.push({
      key: `night:${today}`,
      kind: 'night',
      level: 'L1',
      weight: 2,
      text: '夜深了主人还在忙',
    })
  }

  // 白天关心：用户在场、每 3 小时一次
  const block = Math.floor(minute / 180)
  if (!quiet && minute >= 10 * 60 && minute <= 22 * 60 && now - lastHumanActivity < 5 * 60000) {
    signals.push({
      key: `care:${today}:${block}`,
      kind: 'care',
      level: 'L1',
      weight: 2,
      text: '主人已经连轴转了一阵子',
    })
  }

  // 当天第一次见面（窗口外也允许）
  if (!quiet && (state.lastGreetDate || '') !== today && now - lastHumanActivity < 5 * 60000) {
    signals.push({
      key: `greet:${today}`,
      kind: 'greet',
      level: 'L1',
      weight: 1,
      text: '今天第一次见到主人',
    })
  }

  // 很久没来
  if (now - lastHumanActivity >= 24 * 3600 * 1000) {
    signals.push({
      key: `miss:${today}`,
      kind: 'miss',
      level: 'L1',
      weight: 1,
      text: '主人一天多没来了',
    })
  }

  // 她刚干完一段活（2 分钟内结束），叫一声
  if (now - lastKakaActivity < 2 * 60000 && (heartbeat?.lastBeatAt || 0) < lastKakaActivity) {
    signals.push({
      key: `done:${today}:${Math.floor(lastKakaActivity / 60000)}`,
      kind: 'done',
      level: 'L1',
      weight: 1,
      text: '她刚干完一段活',
    })
  }

  return signals
}

/** 信号权重和 → arousal（0–8）。 */
export function arousalOf(signals) {
  const sum = (signals || []).reduce((acc, signal) => acc + (Number(signal.weight) || 0), 0)
  return Math.max(0, Math.min(8, sum))
}

/** 确定性 jitter：0..jitterMs。 */
export function jitterFor(seed, nowMs, jitterMs = 120000) {
  if (jitterMs <= 0) return 0
  const text = `${seed || ''}:${Math.trunc(nowMs / 60000)}`
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (Math.imul(hash, 31) + text.charCodeAt(index)) >>> 0
  }
  return hash % jitterMs
}

/**
 * 下一拍间隔：基础节奏 × 情绪 × 没回应的退避，夹在 3 分钟–12 小时。
 * @returns {number} 毫秒
 */
export function nextIntervalMs({ baseMinutes = 20, arousal = 0, unanswered = 0, seed = '', now = Date.now() } = {}) {
  const base = Math.max(1, Number(baseMinutes) || 20) * 60000
  const mood = 1 / (1 + Math.max(0, Math.min(4, arousal)) / 2)
  const backoff = 1 + Math.max(0, Math.trunc(unanswered))
  const raw = base * mood * backoff
  const withJitter = Math.max(3 * 60000, raw) + jitterFor(seed, now)
  return Math.round(Math.min(12 * 3600 * 1000, withJitter))
}

/**
 * 决定这一拍做什么。
 * @param {object} input
 * @param {object} input.settings
 * @param {object} input.heartbeat
 * @param {Array} input.signals
 * @param {Date} input.now
 * @param {number} input.lastHumanActivity
 * @param {boolean} input.running 她是否正在跑 turn
 * @param {boolean} [input.manual] 手动拍（用户点了按钮）
 * @returns {{level:'L0'|'L1'|'L2', reason:string, signal?:object, suppressedBy?:string}}
 */
export function decide({ settings, heartbeat, signals = [], now, lastHumanActivity, running = false, manual = false }) {
  const silent = (suppressedBy, reason = suppressedBy) => ({ level: 'L0', reason, suppressedBy })
  const cfg = settings?.heartbeat || {}

  if (manual) {
    const first = signals[0]
    return first ? { level: first.level, reason: '手动拍一下', signal: first } : { level: 'L1', reason: '手动拍一下', signal: null }
  }
  if (cfg.enabled === false) return silent('disabled', '心跳已关闭')

  const nightly = signals.find(signal => signal.level === 'L2' && (signal.task === 'nightly' || signal.task === 'late-diary'))
  const quiet = inQuietHours(
    { start: settings?.life?.windowStart || '00:00', end: settings?.life?.windowEnd || '08:00' },
    now,
  )

  // 用户刚说过话：只允许"她自己的夜间任务"（不打断用户），其它静默
  const quietSeconds = Math.max(0, Number(cfg.quietWhileUserActiveSeconds ?? 120))
  if (!nightly && quietSeconds > 0 && lastHumanActivity > 0 && now.getTime() - lastHumanActivity < quietSeconds * 1000) {
    return silent('user-active', '主人刚说过话')
  }

  if (running) return silent('busy', '她正在跑一轮')

  if ((heartbeat?.unanswered || 0) >= 2) return silent('unanswered', '连续两次没人回应，先不开口')

  if (nightly) {
    if (quiet && nightly.task !== 'nightly' && nightly.task !== 'late-diary') return silent('quiet', '免打扰时段')
    return { level: 'L2', reason: nightly.text, signal: nightly }
  }

  if (quiet) return silent('quiet', '免打扰时段')

  const localSignals = signals.filter(signal => signal.level === 'L1')
  if (localSignals.length) {
    localSignals.sort((a, b) => b.weight - a.weight)
    return { level: 'L1', reason: localSignals[0].text, signal: localSignals[0] }
  }

  return silent('no-signal', '没有值得开口的信号')
}

/** 本地文案池（L1 全部免费）。 */
const LOCAL_LINES = {
  care: [
    '主人，坐了一会儿了吧？起来动动，咔咔帮你看着屏幕。',
    '钳子举酸了也要歇一下——主人，喝口水。',
    '咔嚓一下，活动活动脖子。咔咔在这儿盯着。',
  ],
  night: [
    '夜深了，主人。壳里该关灯了。',
    '这个点还没睡？咔咔把钳子收小一点，不吵你。',
    '夜里凉，主人披件衣服。',
  ],
  greet: [
    '钳子准备好了！今天要干点什么？',
    '主人来了，咔咔在壳里等半天了。',
    '咔嚓！早，主人。',
  ],
  miss: [
    '主人好久没来了，咔咔把壳擦了又擦。',
    '钳子一直举着，等主人回来。',
  ],
  done: [
    '咔嚓！主人要的事办完了。',
    '钳子收好，活儿干完了。',
  ],
  alarm: [
    '叮——到点了，主人。',
    '闹钟响了，咔咔提醒你。',
  ],
}

const LOCAL_SOUNDS = {
  care: 'chirp',
  night: 'bubble',
  greet: 'clack2',
  miss: 'bubble',
  done: 'clack',
  alarm: 'clack2',
}

const LOCAL_MOODS = {
  care: 'proud',
  night: 'tired',
  greet: 'idle',
  miss: 'worried',
  done: 'proud',
  alarm: 'focus',
}

/**
 * 取一条本地文案（不花 token）。
 * @param {string} kind - care / night / greet / miss / done / alarm
 * @param {() => number} [random] 注入随机源便于测试
 */
export function renderLocalLine(kind, random = Math.random) {
  const pool = LOCAL_LINES[kind] || LOCAL_LINES.done
  const index = Math.floor(random() * pool.length) % pool.length
  return {
    text: pool[index],
    sound: LOCAL_SOUNDS[kind] || 'clack',
    mood: LOCAL_MOODS[kind] || 'idle',
  }
}

/**
 * 夜间一次回合：写日记 + 顺手整理记忆（合并，省一轮 33k）。
 * @param {object} input
 * @param {Date} input.now
 * @param {string} input.date
 * @param {boolean} [input.late] 补写
 * @param {string} [input.reason]
 */
export function renderNightlyPrompt({ now, date, late = false, reason = '' }) {
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const lines = [
    late ? '【咔咔的夜间任务 · 补写】' : '【咔咔的夜间任务】',
    `现在是 ${time}。${reason ? `原因：${reason}。` : ''}`,
    '这是一次性的，请按顺序做完，中途不要展开解释：',
    `1. 用 kaka_journal 带 facts=true 读 ${date} 的素材与日记（素材是记录，不是日记正文）；`,
    `2. 用 kaka_diary 写 ${date} 的日记：第一人称，两三段，写今天做了什么、遇到什么、心里怎么想；`,
    '   —— 不要时间戳、不要「几点几分」、不要列表符号、不要复述素材原文、不要写项目路径和文件名；',
    '   —— 用你自己的话，可以有情绪、有螃蟹的小比喻，但别硬凑；',
    '3. 用 kaka_memory 把长期记忆合并去重：先读 target=agent 与 target=user，删掉过期的，',
    '   再用 action=replace 写回一份不超过 8000 字符的版本（只留事实与偏好，不写叙事）。',
    '做完回一句「写完了」，不要额外展开。',
  ]
  return lines.join('\n')
}

/** 白天的"真关心"回合：一句话，不做事。 */
export function renderCarePrompt({ now, reason = '' }) {
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  return [
    '【咔咔的心跳】',
    `现在是 ${time}。原因：${reason || '想关心一下主人'}。`,
    '用一句话关心主人：可以提醒喝水、活动、休息，或者只是问一句在忙什么。',
    '不要调用工具、不要复盘历史、不要说教、不要超过两句。',
  ].join('\n')
}
