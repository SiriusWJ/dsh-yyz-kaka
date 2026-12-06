/**
 * 咔咔（Kaka）宿主插件。
 *
 * 职责（全部是"生命"层面的，与具体会话无关）：
 *   1. HTTP 路由：给浏览器面与设置面板用的本地接口；
 *   2. 生命线程：5 秒一跳的事件循环，驱动作息 / 日记 / 夜间整理 / 闹钟 / 冒泡；
 *   3. 会话观察：统计每轮的工具数、写流水、按提示档位发提示音；
 *   4. 「咔咔的家」会话：生命周期消息的唯一落地会话。
 *
 * 会话级的能力（工具注册、提示词注入）不在这个文件里，见 preset/kaka-*.mjs。
 */

import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 注意：热重载只替换改动过的模块。若 index.js 换了而 runtime.js 还是旧缓存，
// 命名导入一个新导出会让整个插件 import 失败（实测会把插件停用）。
// 所以「新加的运行时函数」一律走命名空间 + 兜底，老函数才用命名导入。
import * as runtimeNs from './runtime.js'
import { artForDate, latestPortrait, listArt, readArt } from './art-store.mjs'

import {
  DSH_HOME,
  KAKA_DIR,
  audioCacheStats,
  beep,
  billingToday,
  clearAudioCache,
  clearDiaries,
  clearMemory,
  currentMood,
  dateKey,
  ensureDirs,
  getSettings,
  getState,
  getHomeSessionId,
  inQuietWindow,
  lifeSnapshot,
  listDiaries,
  log,
  msUntilWindowEnd,
  outboxCursor,
  outboxSince,
  patchSettings,
  pickRamble,
  pushMood,
  pushOutbox,
  quietDue,
  readDiary,
  readDream,
  readMemory,
  recentDreams,
  refreshApiKeyAvailability,
  saveState,
  scheduleEvent,
  setApiKeyResolver,
  setHomeSessionId,
  setPhase,
  takeDueEvents,
  touchActivity,
  voiceAvailable,
} from './runtime.js'
import {
  arousalOf,
  collectSignals,
  decide,
  nextIntervalMs,
  renderLocalLine,
  renderNightlyPrompt,
} from './heartbeat.mjs'

export const name = 'dsh-yyz-kaka'

/** 需要的能力都用可选注入：缺了也不该让插件起不来。 */
export const inject = []

const appendJournalFact = (...args) => {
  const fn = runtimeNs.appendJournalFact
  if (typeof fn === 'function') return fn(...args)
  // 半截热重载：runtime 还是旧版，这一天就没有素材，但绝不能因此挂掉
}

// 目录常量也走命名空间：热重载时旧 runtime 缺新导出也不会让插件起不来
// 心跳相关的 runtime 导出都走命名空间：半截热重载时旧 runtime 缺这些函数，
// 直接命名导入会让整个插件链接失败，所以这里包一层并在缺函数时整体降级。
const heartbeatReady = typeof runtimeNs.getHeartbeat === 'function'
  && typeof runtimeNs.heartbeatSpend === 'function'
  && typeof runtimeNs.heartbeatBudgetAllows === 'function'
  && typeof runtimeNs.pushVital === 'function'
  && typeof runtimeNs.dedupeSeen === 'function'

const getHeartbeat = () => (heartbeatReady ? runtimeNs.getHeartbeat() : null)
const pushVital = (entry) => (heartbeatReady ? runtimeNs.pushVital(entry) : undefined)
const dedupeSeen = (key, minutes) => (heartbeatReady ? runtimeNs.dedupeSeen(key, minutes) : false)
const heartbeatBudgetAllows = (kind) => (heartbeatReady ? runtimeNs.heartbeatBudgetAllows(kind) : { allowed: false, reason: 'runtime-stale' })
const heartbeatSpend = (kind) => (heartbeatReady ? runtimeNs.heartbeatSpend(kind) : undefined)
const reviveHeartbeat = () => (heartbeatReady ? runtimeNs.reviveHeartbeat() : undefined)
const heartbeatSnapshot = (now) => {
  if (heartbeatReady && typeof runtimeNs.heartbeatSnapshot === 'function') return runtimeNs.heartbeatSnapshot(now)
  const settings = getSettings()
  return {
    enabled: settings.heartbeat ? settings.heartbeat.enabled !== false : false,
    lastBeatAt: 0, nextBeatAt: 0, nextInMs: 0, unanswered: 0,
    modelUsed: 0,
    modelPerDay: settings.heartbeat ? Number(settings.heartbeat.modelPerDay ?? 3) : 0,
    diaryAt: settings.life.diaryAt,
    vitals: [],
  }
}
/** 气泡：旧 runtime 没有 pushBubble 时退回发件箱。 */
const pushBubble = (text, session = '') => {
  if (typeof runtimeNs.pushBubble === 'function') return runtimeNs.pushBubble(text, session)
  return pushOutbox({ kind: 'bubble', text: String(text || '').trim(), session: session ? String(session) : '' })
}

const DIARY_DIR = runtimeNs.DIARY_DIR || join(KAKA_DIR, 'diary')
const JOURNAL_DIR = runtimeNs.JOURNAL_DIR || join(KAKA_DIR, 'journal')
const DREAMS_DIR = runtimeNs.DREAMS_DIR || join(KAKA_DIR, 'dreams')
// 画作存储（独立模块：不依赖 runtime，热重载也能立刻拿到新版本）
const artList = kind => { try { return listArt(kind) } catch { return [] } }
const artForDay = day => { try { return artForDate(day) } catch { return [] } }
const artPortrait = () => { try { return latestPortrait() } catch { return null } }
const artSvg = id => { try { return readArt(id) } catch { return null } }
const ROUTE = '/kaka'
/** 咔咔预设的 id（cordis.patch.yml 里 preset-kaka 的 id）。 */
const KAKA_PRESET_ID = 'kaka'

/** 包根目录：用来把 sprite.png / icon.png 这类静态资源喂给浏览器。 */
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------- HTTP 小工具

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: String(message || 'unknown') })
}

function readJsonBody(req, limit = 262144) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (err) {
        reject(new Error(`请求体不是合法 JSON：${err.message}`))
      }
    })
    req.on('error', reject)
  })
}

/** 同源护栏：跨站页面不能驱动本地接口。 */
function sameOrigin(req) {
  const site = String(req.headers['sec-fetch-site'] || '')
  if (site === 'cross-site') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const host = req.headers.host
    const originHost = new URL(origin).host
    return !host || originHost === host
  } catch {
    return false
  }
}

function requestUrl(req) {
  try {
    return new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
  } catch {
    return new URL('http://127.0.0.1/')
  }
}

function isKakaSession(session) {
  try {
    return session?.header?.agentPreset === KAKA_PRESET_ID
  } catch {
    return false
  }
}

function shortSessionId(session) {
  try {
    const id = String(session?.id || '')
    // session-xxxxxxxx-...-yyyyyyy：取尾部 6 位，比前缀 "sessio" 有辨识度
    const tail = id.split('-').pop() || id
    return tail.slice(-6)
  } catch {
    return 'unknown'
  }
}

// ---------------------------------------------------------------- 插件本体

/** 活着的 Agent 注册表：agent/created 时登记，用于 followup 投递（空闲会直接开一轮）。 */
const liveAgents = new Map()

/** 登记一个 Agent（幂等）。 */
function rememberAgent(agent) {
  try {
    const id = agent?.id || agent?.session?.id
    if (id && typeof agent.followup === 'function') liveAgents.set(String(id), agent)
  } catch { /* ignore */ }
}

/** 拿到某个会话的 Agent：先查注册表，再让 sessionController 解析/恢复。 */
async function resolveHostAgent(ctx, sessionId) {
  const cached = liveAgents.get(String(sessionId))
  if (cached) return cached
  try {
    const controller = ctx.get('sessionController')
    if (!controller?.resolveAgent) return undefined
    const result = await controller.resolveAgent(String(sessionId))
    const agent = result?.agent
    if (agent) rememberAgent(agent)
    return agent
  } catch (err) {
    log('resolveAgent 失败', err?.message || err)
    return undefined
  }
}

/** 对外的消息来源标识（session format v4 要求 producer-owned kind）。 */
const KAKA_SOURCE = { kind: 'plugin:kaka' }

/** 挂起的 followup 消息 id（同一会话最多一条，忙时原地替换）。 */
const pendingFollowups = new Map()

/**
 * 用 agent.followup 投递一条用户消息（正确形状才能被 agent-loop 接受）。
 * 空闲时直接开一轮；忙时进 next-turn inbox，最多一条并原地替换。
 */
async function followupAgent(agent, text) {
  if (!agent || typeof agent.followup !== 'function') return { ok: false, error: 'no-followup' }
  const sessionId = String(agent.id || agent.session?.id || '')
  const message = {
    id: `kaka-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source: KAKA_SOURCE,
  }
  try {
    const previous = pendingFollowups.get(sessionId)
    const inbox = agent.inbox
    const pending = previous && inbox && typeof inbox.locate === 'function' ? inbox.locate(previous) : undefined
    if (pending !== undefined && typeof inbox.replace === 'function') {
      inbox.replace(previous, message)
    } else {
      agent.followup(message)
    }
    pendingFollowups.set(sessionId, message.id)
    return { ok: true, via: 'followup' }
  } catch (err) {
    log('followup 投递失败', err?.message || err)
    return { ok: false, error: err?.message || String(err) }
  }
}


export function apply(ctx) {
  ensureDirs()
  log(`启动，数据目录 ${KAKA_DIR}`)

  // 记住活着的 Agent：心跳/日记用 followup 投递比 RPC prompt 可靠
  ctx.effect(() => ctx.on('agent/created', payload => { rememberAgent(payload?.agent) }))
  try {
    const agents = ctx.get('agents')
    const list = typeof agents?.list === 'function' ? agents.list() : (typeof agents?.roots === 'function' ? agents.roots() : [])
    for (const agent of list || []) rememberAgent(agent)
  } catch { /* 注册表还没准备好 */ }

  // 凭据：优先用 DSH 自己的凭据服务（设置页存的 key / .credentials.yaml），
  // 其次才是环境变量。这样轮换 key 不需要重启，也不逼用户多写一份 .env。
  ctx.inject(['credentials'], credCtx => {
    setApiKeyResolver(async () => {
      const hit = await credCtx.credentials.resolve('DEEPSEEK_API_KEY')
      return hit?.value
    })
    void refreshApiKeyAvailability().then(available => {
      log(`TTS${available ? '可用' : '已停用（说话功能已移除）'}`)
    })
  })

  registerRoutes(ctx)
  observeSessions(ctx)
  startLifeThread(ctx)
}

// ---------------------------------------------------------------- 1. 路由

function registerRoutes(ctx) {
  ctx.inject(['webServer'], webCtx => {
    const disposers = []
    const register = route => {
      try {
        disposers.push(webCtx.webServer.register(route))
      } catch (err) {
        log('路由注册失败', route.path, err?.message || err)
      }
    }

    const guard = (req, res) => {
      if (!sameOrigin(req)) {
        sendError(res, 403, 'cross-site request refused')
        return false
      }
      return true
    }

    register({
      kind: 'exact',
      path: `${ROUTE}/profile`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        const url = requestUrl(req)
        await refreshApiKeyAvailability()
        sendJson(res, 200, {
          ok: true,
          plugin: name,
          session: url.searchParams.get('session') || '',
          homeSessionId: getHomeSessionId(),
          settings: getSettings(),
          billing: billingToday(),
          audio: audioCacheStats(),
          voiceAvailable: false,
          life: lifeSnapshot(),
        })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/life/state`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const state = getState()
        sendJson(res, 200, {
          ok: true,
          ...lifeSnapshot(),
          cursor: outboxCursor(),
          // 她给自己排的日程（闹钟 / 写日记 / 夜间整理 / 醒来），供小本子面板的「事项」页用
          events: (state.events || []).map(event => ({
            id: event.id,
            kind: event.kind,
            dueAt: event.dueAt,
            what: event.payload && event.payload.what ? event.payload.what : '',
            mode: event.payload && event.payload.mode ? event.payload.mode : '',
          })),
        })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/voice/pending`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const after = Number(requestUrl(req).searchParams.get('after') || 0)
        sendJson(res, 200, { ok: true, cursor: outboxCursor(), items: outboxSince(after) })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/settings`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          if (req.method === 'GET') return sendJson(res, 200, { ok: true, settings: getSettings() })
          if (req.method === 'POST' || req.method === 'PUT') {
            const body = await readJsonBody(req)
            const settings = patchSettings(body?.settings ?? body ?? {})
            // 通知已打开的页面刷新宠物尺寸/音量等即时设置
            pushOutbox({ kind: 'settings' })
            return sendJson(res, 200, { ok: true, settings })
          }
          return sendError(res, 405, 'method not allowed')
        } catch (err) {
          return sendError(res, 400, err?.message || err)
        }
      },
    })

    /**
     * 关于咔咔：生日、陪伴时长，以及她这些天攒下的小统计。
     */
    register({
      kind: 'exact',
      path: `${ROUTE}/about`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        try {
          const state = getState()
          const settings = getSettings()
          const createdAt = Number(state.createdAt) || Date.now()
          const now = Date.now()

          // 素材行数 ≈ 说过的轮次
          let turns = 0
          try {
            for (const name of readdirSync(JOURNAL_DIR)) {
              if (!name.endsWith('.md')) continue
              const text = readFileSync(join(JOURNAL_DIR, name), 'utf8')
              for (const line of text.split('\n')) {
                if (/^-\s/.test(line)) turns += 1
              }
            }
          } catch { /* 目录还没建 */ }

          let diaryDays = 0
          try {
            diaryDays = readdirSync(DIARY_DIR).filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name)).length
          } catch { /* ignore */ }
          let dreamCount = 0
          try {
            dreamCount = readdirSync(DREAMS_DIR).filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name)).length
          } catch { /* ignore */ }

          const memoryAgent = readMemory('agent').length
          const memoryUser = readMemory('user').length
          const totals = Object.values(state.billing || {}).reduce(
            (acc, bucket) => ({
              chars: acc.chars + (bucket?.chars || 0),
              calls: acc.calls + (bucket?.calls || 0),
            }),
            { chars: 0, calls: 0 },
          )

          return sendJson(res, 200, {
            ok: true,
            name: '咔咔',
            species: '螃蟹',
            role: '主人的积极工作助手',
            quote: '钳子准备好了！',
            birthday: createdAt,
            companionMs: Math.max(0, now - createdAt),
            stats: {
              turns,
              diaryDays,
              dreamCount,
              artCount: artList().length,
              memoryChars: memoryAgent + memoryUser,
              memoryAgent,
              memoryUser,
              billedChars: totals.chars,
              voiceCalls: totals.calls,
              yuan: Number(((totals.chars / 10000) * 1.5).toFixed(4)),
            },
            today: billingToday(),
            lastDreamDate: getState().lastDreamDate || '',
            heartbeat: heartbeatSnapshot(),
            mood: currentMood().name,
            phase: getState().phase || 'awake',
            pet: { size: settings.pet.size, enabled: settings.pet.enabled },
            voice: settings.voice.voiceId,
          })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /**
     * 咔咔页签的数据源：日记 / 梦 / 记忆，一个接口分片返回。
     *   part=meta                                  → 列表与统计
     *   part=diary&date=YYYY-MM-DD                 → 某天日记
     *   part=dream&date=YYYY-MM-DD                 → 某天梦
     *   part=memory&target=agent|user              → 记忆原文
     */
    register({
      kind: 'exact',
      path: `${ROUTE}/view`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const url = requestUrl(req)
        const part = url.searchParams.get('part') || 'meta'
        try {
          if (part === 'meta') {
            const agent = readMemory('agent')
            const user = readMemory('user')
            return sendJson(res, 200, {
              ok: true,
              part,
              days: listDiaries(14),
              dreams: recentDreams(14).map(item => item.date),
              memory: { agent: agent.length, user: user.length },
              today: dateKey(),
            })
          }
          if (part === 'diary' || part === 'dream') {
            const day = String(url.searchParams.get('date') || '').trim()
            const date = day ? new Date(`${day}T12:00:00`) : new Date()
            if (Number.isNaN(date.getTime())) return sendError(res, 400, '日期格式要写成 YYYY-MM-DD')
            const text = part === 'diary' ? readDiary(date) : readDream(date)
            const dayKey = day || dateKey(date)
            return sendJson(res, 200, {
              ok: true,
              part,
              date: dayKey,
              text,
              // 日记页上的小画（她给这一天画的插图）
              art: part === 'diary' ? artForDay(dayKey) : [],
            })
          }
          if (part === 'memory') {
            const target = url.searchParams.get('target') === 'user' ? 'user' : 'agent'
            return sendJson(res, 200, { ok: true, part, target, text: readMemory(target) })
          }
          return sendError(res, 400, `不认识的 part=${part}`)
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /**
     * 自检：把"咔咔现在健康吗"一次说清楚（设置页的「诊断」用的就是它）。
     */
    register({
      kind: 'exact',
      path: `${ROUTE}/selftest`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const state = getState()
        const settings = getSettings()
        const home = getHomeSessionId()
        const memoryAgent = existsSync(join(KAKA_DIR, 'MEMORY.md'))
        const memoryUser = existsSync(join(KAKA_DIR, 'USER.md'))
        const diaryToday = existsSync(join(KAKA_DIR, 'diary', `${dateKey()}.md`))
        const dreamToday = existsSync(join(KAKA_DIR, 'dreams', `${dateKey()}.md`))
        sendJson(res, 200, {
          ok: true,
          checks: {
            dataDir: { path: KAKA_DIR, writable: canWrite(KAKA_DIR) },
            memory: { agent: memoryAgent, user: memoryUser },
            diary: { today: diaryToday, lastDate: state.lastDiaryDate || '' },
            dream: { today: dreamToday, lastDate: state.lastDreamDate || '' },
            home: { sessionId: home, exists: homeSessionExists(home) },
            tick: {
              count: tickCount,
              lastTickAgoMs: lastTickAt ? Date.now() - lastTickAt : null,
              expectedMs: settings.life.tickMs || 5000,
            },
            voice: { available: false, removed: true },
            runtime: {
              journalFacts: typeof runtimeNs.appendJournalFact === 'function',
              journalRead: typeof runtimeNs.readJournal === 'function',
            },
            events: { scheduled: Array.isArray(state.events) ? state.events.length : 0 },
            outbox: { cursor: outboxCursor() },
            billing: billingToday(),
            audio: audioCacheStats(),
          },
        })
      },
    })

    /** 心跳计数与线程状态：用来验证热重载后没有留下重复的定时器。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/life/tick`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        // 心跳计数用于验证"没有定时器泄漏"：如果一次重载漏了旧 interval，
        // 单位时间内的 tick 次数会翻倍。
        sendJson(res, 200, { ok: true, ticks: tickCount, startedAt: lifeThreadStartedAt, at: Date.now() })
      },
    })

    /** 调试用：读一个会话的被动状态（running/queue/pendingInput）。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/debug/session-state`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        const sessionId = requestUrl(req).searchParams.get('session') || ''
        if (!sessionId) return sendError(res, 400, '缺少 session 参数')
        try {
          const controller = ctx.get('sessionController')
          if (!controller?.state) return sendError(res, 500, 'sessionController.state 不可用')
          const state = await controller.state({ sessionId }, new AbortController().signal)
          return sendJson(res, 200, { ok: true, sessionId, state })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /** 调试用：把「咔咔的家」换成一个新会话（老会话被 DSH 判 blocked 时用）。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/debug/home-reset`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const controller = ctx.get('sessionController')
          if (!controller?.create) return sendError(res, 500, 'sessionController.create 不可用')
          const oldId = getHomeSessionId()
          const created = await controller.create({ agentPreset: KAKA_PRESET_ID, cwd: KAKA_DIR })
          const sessionId = String(created?.sessionId || '')
          if (!sessionId) return sendError(res, 500, '无法创建新会话')
          setHomeSessionId(sessionId)
          return sendJson(res, 200, { ok: true, old: oldId, sessionId })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /** 调试用：新建一个咔咔预设会话（工具自测用）。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/debug/new-session`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const controller = ctx.get('sessionController')
          if (!controller?.create) return sendError(res, 500, 'sessionController.create 不可用')
          const body = req.headers['content-length'] ? await readJsonBody(req) : {}
          const created = await controller.create({ agentPreset: KAKA_PRESET_ID, cwd: String(body.cwd || KAKA_DIR) })
          return sendJson(res, 200, { ok: true, sessionId: String(created?.sessionId || '') })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /** 调试用：fork 一个会话（验证 fork 后记忆注入不重复、工具作用域一致）。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/debug/fork`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const body = await readJsonBody(req)
          const sessionId = String(body.sessionId || '')
          if (!sessionId) return sendError(res, 400, '缺少 sessionId')
          const controller = ctx.get('sessionController')
          if (!controller?.fork) return sendError(res, 500, 'sessionController.fork 不可用')
          const created = await controller.fork({ sessionId })
          return sendJson(res, 200, { ok: true, from: sessionId, sessionId: String(created?.sessionId || '') })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /**
     * 调试用：直接改生命状态里的计时器（不落盘要等下一次 tick）。
     * body: { lastHumanActivity?, lastKakaActivity?, lastDiaryDate?, lastDreamDate?, phase? }
     */
    register({
      kind: 'exact',
      path: `${ROUTE}/life/debug`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const body = await readJsonBody(req)
          const state = getState()
          if (Number.isFinite(Number(body.lastHumanActivity))) state.lastHumanActivity = Number(body.lastHumanActivity)
          if (Number.isFinite(Number(body.lastKakaActivity))) state.lastKakaActivity = Number(body.lastKakaActivity)
          if (typeof body.lastDiaryDate === 'string') state.lastDiaryDate = body.lastDiaryDate
          if (typeof body.lastDreamDate === 'string') state.lastDreamDate = body.lastDreamDate
          if (typeof body.phase === 'string') setPhase(body.phase, 'debug')
          if (body.schedule && typeof body.schedule === 'object') {
            scheduleEvent(
              String(body.schedule.kind || 'dream'),
              Number(body.schedule.dueAt) || Date.now(),
              body.schedule.payload || {},
              String(body.schedule.id || ''),
            )
          }
          saveState()
          return sendJson(res, 200, {
            ok: true,
            lastHumanActivity: state.lastHumanActivity,
            lastDiaryDate: state.lastDiaryDate,
            lastDreamDate: state.lastDreamDate,
            phase: state.phase,
          })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    /**
     * 手动触发一次生命周期动作（调试与演示用）：
     *   { kind: 'diary' | 'dream' | 'ramble' | 'wake' | 'reminder', what? }
     * 夜里等不到 03:00 的时候，用它验证整条链路。
     */
    register({
      kind: 'exact',
      path: `${ROUTE}/life/force`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const body = await readJsonBody(req)
          const kind = String(body.kind || '')
          switch (kind) {
            case 'diary': {
              const state = getState()
              state.lastDiaryDate = ''
              saveState()
              await runNightly(ctx, { reason: '调试：立刻写日记' })
              return sendJson(res, 200, { ok: true, kind, phase: getState().phase })
            }
            case 'dream': {
              const state = getState()
              state.lastDreamDate = ''
              saveState()
              await runTidy(ctx)
              return sendJson(res, 200, { ok: true, kind, phase: getState().phase })
            }
            case 'ramble': {
              pushOutbox({ kind: 'bubble', text: pickRamble() })
              return sendJson(res, 200, { ok: true, kind })
            }
            case 'ramble-heavy': {
              const sent = await promptHomeSession(ctx, [
                '【咔咔的生活提醒 · 冒个泡】',
                '主人这会儿没在找你，你自己闲下来了。',
                '用一两句话冒个泡就好：可以关心一下主人、吐槽一下今天的活、或者用个螃蟹比喻。',
                '不要调用任何工具，也不要写长段落。',
              ].join('\n'))
              return sendJson(res, 200, { ok: sent.ok, kind, error: sent.error })
            }
            case 'wake': {
              await handleLifeEvent(ctx, { kind: 'wake', payload: {} })
              return sendJson(res, 200, { ok: true, kind, phase: getState().phase })
            }
            case 'reminder': {
              await handleLifeEvent(ctx, {
                kind: 'reminder',
                payload: { what: String(body.what || '测试闹钟：主人，该喝水了'), mode: body.mode === 'notify' ? 'notify' : 'prompt' },
              })
              return sendJson(res, 200, { ok: true, kind })
            }
            default:
              return sendError(res, 400, `不认识的 kind=${kind}`)
          }
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/home`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const before = getHomeSessionId()
          const sessionId = await ensureHomeSession(ctx)
          if (!sessionId) return sendError(res, 500, '无法创建「咔咔的家」会话')
          return sendJson(res, 200, {
            ok: true,
            sessionId,
            created: Boolean(sessionId && sessionId !== before),
          })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/poke`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const body = await readJsonBody(req)
          const sessionId = String(body.sessionId || body.session || '')
          if (!sessionId) return sendError(res, 400, '缺少 sessionId')
          const result = await pokeSession(ctx, sessionId, body.text)
          pushMood('petted', 'wiggle', { session: sessionId })
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/beep`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const body = req.method === 'POST' ? await readJsonBody(req) : {}
          return sendJson(res, 200, { ok: true, ...beep(String(body.sound || 'done')) })
        } catch (err) {
          return sendError(res, 400, err?.message || err)
        }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/memory/clear`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        clearMemory()
        return sendJson(res, 200, { ok: true })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/diary/clear`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        return sendJson(res, 200, { ok: true, ...clearDiaries() })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/audio/clear`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        return sendJson(res, 200, { ok: true, ...clearAudioCache() })
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/diaries`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const date = requestUrl(req).searchParams.get('date') || ''
        if (date) {
          return sendJson(res, 200, { ok: true, date, text: readDiary(new Date(`${date}T12:00:00`)) })
        }
        return sendJson(res, 200, {
          ok: true,
          days: listDiaries(14),
          dreams: recentDreams(7).map(item => item.date),
        })
      },
    })

    // 静态资源：宠物精灵图（没有 sprite.png 时回退插件图标）
    register({
      kind: 'exact',
      path: `${ROUTE}/asset/sprite.png`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const candidates = [join(PACKAGE_ROOT, 'sprite.png'), join(PACKAGE_ROOT, 'icon.png')]
        for (const file of candidates) {
          try {
            const stat = statSync(file)
            res.writeHead(200, {
              'content-type': 'image/png',
              'content-length': stat.size,
              'cache-control': 'public, max-age=3600',
            })
            res.end(readFileSync(file))
            return
          } catch {
            // 试下一个候选
          }
        }
        sendError(res, 404, 'sprite not found')
      },
    })

    // 心跳状态：面板/调试用
    register({
      kind: 'exact',
      path: `${ROUTE}/heartbeat`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        try {
          const settings = getSettings()
          const hbCfg = settings.heartbeat || {}
          return sendJson(res, 200, {
            ok: true,
            ...heartbeatSnapshot(),
            settings: {
              diaryAt: settings.life.diaryAt,
              windowStart: settings.life.windowStart,
              windowEnd: settings.life.windowEnd,
              modelPerDay: hbCfg.modelPerDay ?? 3,
              modelPerHour: hbCfg.modelPerHour ?? 1,
              enabled: hbCfg.enabled !== false,
            },
          })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    // 手动拍一下：只做本地表达（不消耗模型预算）
    register({
      kind: 'exact',
      path: `${ROUTE}/heartbeat/beat`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const line = expressLocal({ kind: 'greet' })
          return sendJson(res, 200, { ok: true, line: line.text, sound: line.sound })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    // 开关心跳
    register({
      kind: 'exact',
      path: `${ROUTE}/heartbeat/pause`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
        try {
          const body = await readJsonBody(req)
          const enabled = body.enabled !== false
          patchSettings({ heartbeat: { enabled } })
          return sendJson(res, 200, { ok: true, enabled })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    // 画作列表：/kaka/art/list?kind=user|diary|free
    register({
      kind: 'exact',
      path: `${ROUTE}/art/list`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const kind = url.searchParams.get('kind') || ''
          const items = artList(kind || undefined)
          return sendJson(res, 200, {
            ok: true,
            items,
            portrait: artPortrait(),
          })
        } catch (err) {
          return sendError(res, 500, err?.message || err)
        }
      },
    })

    // 单张画作：/kaka/art/file?id=<id>（精确路由，不依赖 prefix 匹配）
    register({
      kind: 'exact',
      path: `${ROUTE}/art/file`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const url = new URL(req.url, 'http://127.0.0.1')
        const name = String(url.searchParams.get('id') || '')
        if (!/^[\w.-]{1,80}$/u.test(name)) return sendError(res, 400, 'bad art id')
        // PNG 版本优先：SVG 在 <img> 里偶尔渲染不出来，PNG 稳妥
        if (url.searchParams.get('fmt') === 'png') {
          try {
            const pngFile = join(ART_DIR, `${name}.png`)
            const stat = statSync(pngFile)
            res.writeHead(200, {
              'content-type': 'image/png',
              'content-length': stat.size,
              'cache-control': 'no-store',
            })
            res.end(readFileSync(pngFile))
            return
          } catch { /* 没有 PNG 就回退 SVG */ }
        }
        const svg = artSvg(name)
        if (!svg) return sendError(res, 404, 'art not found')
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-length': Buffer.byteLength(svg),
          'cache-control': 'no-store',
          // 不要加 Content-Security-Policy: sandbox——Chrome 会因此拒绝把 SVG 当图片渲染！
          // 脚本已在保存时清洗过（kaka_draw 的 sanitizeSvg），这里只补 nosniff。
          'x-content-type-options': 'nosniff',
        })
        res.end(svg)
      },
    })

    // 音频文件（精确路由）：/kaka/audio?id=<sha1>
    // 注意：prefix 类型的路由在部分 DSH 版本上匹配不到，所以走 query。
    register({
      kind: 'exact',
      path: `${ROUTE}/audio`,
      handler: (req, res) => {
        if (!guard(req, res)) return
        const url = new URL(req.url, 'http://127.0.0.1')
        const raw = String(url.searchParams.get('id') || '')
        const name = raw.endsWith('.wav') ? raw : `${raw}.wav`
        if (!/^[a-f0-9]{40}\.wav$/.test(name)) return sendError(res, 400, 'bad audio id')
        try {
          const audio = join(KAKA_DIR, 'audio', name)
          const stat = statSync(audio)
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': stat.size,
            'cache-control': 'public, max-age=86400',
          })
          res.end(readFileSync(audio))
        } catch {
          sendError(res, 404, 'audio not found')
        }
      },
    })

    // 音频文件（兼容旧 URL）：/kaka/audio/<sha1>.wav
    register({
      kind: 'prefix',
      path: `${ROUTE}/audio/`,
      handler: (req, res, rest) => {
        if (!guard(req, res)) return
        const fileName = String(rest || '').replace(/^\/+/, '')
        if (!/^[a-f0-9]{40}\.wav$/.test(fileName)) return sendError(res, 400, 'bad file name')
        try {
          const file = join(KAKA_DIR, 'audio', fileName)
          const stat = statSync(file)
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': stat.size,
            'cache-control': 'public, max-age=86400',
          })
          res.end(readFileSync(file))
        } catch {
          sendError(res, 404, 'audio not found')
        }
      },
    })

    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
    })
    log(`路由已注册 ${ROUTE}/*`)
  })
}

// ---------------------------------------------------------------- 2. 会话观察

const turnStats = new Map()

function statsFor(session) {
  const key = String(session?.id || '')
  let stats = turnStats.get(key)
  if (!stats) {
    stats = { turn: 0, tools: [], startedAt: 0 }
    turnStats.set(key, stats)
  }
  return stats
}

function observeSessions(ctx) {
  const disposer = ctx.on('session/event', (session, event) => {
    try {
      observeSessionEvent(session, event)
    } catch (err) {
      log('会话观察异常', err?.message || err)
    }
  })

  ctx.effect(() => () => {
    try { disposer() } catch { /* ignore */ }
  })
}

function observeSessionEvent(session, event) {
  if (!event || typeof event.type !== 'string') return

  if (event.type === 'user/message') {
    touchActivity('human')
    reviveHeartbeat()
    return
  }

  if (!isKakaSession(session)) return

  const stats = statsFor(session)
  const settings = getSettings()

  switch (event.type) {
    case 'turn/start': {
      stats.turn = Number(event.data?.turn || 0)
      stats.tools = []
      stats.startedAt = Date.now()
      pushMood('focus', 'working', { session: session.id })
      touchActivity('kaka')
      return
    }
    case 'tool/call': {
      const toolName = String(event.data?.name || '')
      if (toolName) stats.tools.push(toolName)
      if (toolName === 'ask_user_question' && settings.notify.level !== 'off') beep('question', session.id)
      touchActivity('kaka')
      return
    }
    case 'approval/asked': {
      if (settings.notify.level !== 'off') beep('question', session.id)
      return
    }
    case 'turn/end': {
      const reason = String(event.data?.reason?.kind || '')
      const tools = stats.tools.slice()
      const durationMs = stats.startedAt ? Date.now() - stats.startedAt : 0
      const long = tools.length >= 3 || durationMs >= 60000

      const toolLabel = tools.length ? Array.from(new Set(tools)).slice(0, 4).join('/') : '无工具'
      const minutes = Math.max(1, Math.round(durationMs / 60000))
      try {
        appendJournalFact(`会话 ${shortSessionId(session)} · 第 ${stats.turn || '?'} 轮 · ${minutes} 分钟 · ${toolLabel}`)
      } catch (err) {
        log('写日记素材失败', err?.message || err)
      }

      if (reason === 'completed') {
        pushMood('proud', 'celebrate', { session: session.id })
        if (settings.notify.level === 'always' || (long && settings.notify.level === 'important')) beep('done', session.id)
        scheduleMoodDecay(session.id)
      } else if (reason === 'error') {
        pushMood('worried', 'shake', { session: session.id })
        if (settings.notify.level !== 'off') beep('error', session.id)
      } else {
        pushMood('idle', '', { session: session.id })
      }
      stats.tools = []
      stats.startedAt = 0
      touchActivity('kaka')
      return
    }
    default:
      return
  }
}

let moodDecayTimer = null
function scheduleMoodDecay(sessionId) {
  if (moodDecayTimer) clearTimeout(moodDecayTimer)
  moodDecayTimer = setTimeout(() => {
    moodDecayTimer = null
    pushMood('idle', '', { session: sessionId })
  }, 8000)
  if (typeof moodDecayTimer.unref === 'function') moodDecayTimer.unref()
}

// ---------------------------------------------------------------- 3. 生命线程

function startLifeThread(ctx) {
  ctx.inject(['timer'], timerCtx => {
    const tickMs = Math.max(1000, getSettings().life.tickMs || 5000)
    let running = false
    let disposed = false

    const tick = async () => {
      if (running || disposed) return
      running = true
      try {
        await runTick(ctx)
      } catch (err) {
        log('生命线程异常', err?.message || err)
      } finally {
        running = false
      }
    }

    lifeThreadStartedAt = Date.now()
    const dispose = timerCtx.timer.interval(() => { void tick() }, tickMs)
    log(`生命线程启动，心跳 ${tickMs}ms`)
    void tick()

    ctx.effect(() => () => {
      disposed = true
      try { dispose() } catch { /* ignore */ }
    })
  })
}

/** 心跳计数与线程建立时间：用来验证热重载后没有留下重复的定时器。 */
let tickCount = 0
let lifeThreadStartedAt = 0
let lastTickAt = 0

async function runTick(ctx) {
  tickCount += 1
  lastTickAt = Date.now()
  const now = Date.now()
  const settings = getSettings()

  for (const event of takeDueEvents(now)) {
    try {
      await handleLifeEvent(ctx, event)
    } catch (err) {
      log('生命周期事件失败', event?.kind, err?.message || err)
    }
  }

  if (!settings.life.enabled) {
    setPhase('awake', 'disabled')
    return
  }

  // 心跳：每拍都要跑（白天也要），固定时间日记 + 信号驱动（详见 lib/heartbeat.mjs）
  await heartbeatTick(ctx, now)

  if (!inQuietWindow()) {
    if (getState().phase !== 'awake') {
      setPhase('awake', 'window-end')
      pushMood('idle')
    }
    maybeRamble(ctx, now, settings)
    ensureWakeEvent(now)
    return
  }

  const phase = getState().phase
  if ((phase === 'awake' || phase === 'quiet') && inQuietWindow()) {
    const due = quietDue()
    if (!due.due && due.reason !== 'still-active' && due.reason !== 'no-activity-yet' && phase !== 'quiet') {
      setPhase('quiet', due.reason)
      pushMood('tired', 'doze')
    }
  }

  ensureWakeEvent(now)
}

function ensureWakeEvent(now) {
  const state = getState()
  if (state.events.some(event => event.kind === 'wake')) return
  const delay = Math.max(30000, msUntilWindowEnd())
  scheduleEvent('wake', now + delay, {}, 'wake')
}

/**
 * 心跳驱动：信号 → 节奏 → 门 → 动作（本地 L1 / 模型 L2）。
 * 纯逻辑在 lib/heartbeat.mjs，这里只负责落地与 IO。
 */

/** 每 30 秒最多做一次决策（tick 本身是 5 秒）。 */
const HEARTBEAT_CHECK_MS = 30000
let lastHeartbeatDecisionAt = 0

/** 她的家会话是否正在跑（跑的时候不打断，挂起 pending）。 */
async function homeSessionRunning(ctx) {
  try {
    const controller = ctx.get('sessionController')
    const sessionId = getHomeSessionId()
    if (!controller || !sessionId) return false
    const state = await controller.state({ sessionId }, new AbortController().signal)
    return Boolean(state?.running)
  } catch {
    return false
  }
}

/** 昨天（本地）。 */
function yesterdayOf(date) {
  const copy = new Date(date.getTime())
  copy.setDate(copy.getDate() - 1)
  return copy
}

/**
 * 一次模型回合：写下今天的日记 + 顺手把长期记忆合并去重（合并省一整轮）。
 * @param {object} ctx
 * @param {{late?: boolean, reason?: string}} [options]
 */
async function runNightly(ctx, { late = false, reason = '' } = {}) {
  const state = getState()
  const now = new Date()
  const today = dateKey(now)
  const target = late ? dateKey(yesterdayOf(now)) : today

  if (!late && state.lastDiaryDate === today) return runTidy(ctx)

  setPhase('diary', 'nightly')
  pushMood('tired', 'writing')

  const prompt = renderNightlyPrompt({ now, date: target, late, reason })
  const sent = await promptHomeSession(ctx, prompt)
  if (!sent.ok) log('夜间任务投递失败：', sent.error || '')
  // 注意：lastDiaryDate / lastDreamDate 由 kaka_diary / kaka_memory 真正落盘时写，
  // 这里只负责把任务交出去——否则"投递成功但回合被阻塞"会误判成已经写完。
  return sent
}

/** 日记已写、只缺整理时的单步回合。 */
async function runTidy(ctx) {
  const state = getState()
  const today = dateKey()
  if (state.lastDreamDate === today) return { ok: true, skipped: true }

  setPhase('dreaming', 'tidy')
  pushMood('dreaming', 'sleep')

  const prompt = [
    '【咔咔的夜间整理】',
    '今天日记已经写了，只剩把记忆收拾干净。请做完回一句「整理好了」：',
    '1. 用 kaka_journal 带 facts=true 看今天的素材与日记；',
    '2. 用 kaka_memory 读写 target=agent 与 target=user：合并去重、删掉过期的，',
    '   再用 action=replace 写回一份不超过 8000 字符的版本（只留事实与偏好，不写叙事）。',
    '不要额外展开。',
  ].join('\n')

  const sent = await promptHomeSession(ctx, prompt)
  if (!sent.ok) log('夜间整理投递失败：', sent.error || '')
  return sent
}

/** 本地表达（0 token）：气泡 + 叫声 + 心情。 */
function expressLocal(signal) {
  const kind = signal?.kind || 'care'
  const settings = getSettings()
  const line = renderLocalLine(kind)
  const state = getState()

  if (kind === 'greet') {
    state.lastGreetDate = dateKey()
    saveState()
  }

  pushBubble(line.text)
  if (settings.notify.level !== 'off') beep(line.sound)
  if (settings.pet.moodAuto) pushMood(line.mood, '')
  log('心跳 L1', kind, line.text)
  return line
}

/** 花一次模型预算：夜间任务或一句话关心。 */
async function deliverModelBeat(ctx, decision, now) {
  const hb = getHeartbeat()
  const task = decision.signal?.task || 'nightly'

  if (await homeSessionRunning(ctx)) {
    hb.pending = { at: now, task, reason: decision.reason }
    saveState()
    pushVital({ level: 'L0', reason: 'pending-busy', signal: decision.signal?.kind || '' })
    return { delivered: false, reason: 'busy' }
  }

  let sent
  if (task === 'late-diary') sent = await runNightly(ctx, { late: true, reason: decision.reason })
  else sent = await runNightly(ctx, { reason: decision.reason })

  // await 期间 getHeartbeat() 可能重建状态对象，所以这里重新取一次再写
  const fresh = getHeartbeat()
  if (!fresh) return { delivered: false }
  if (sent && sent.ok) {
    heartbeatSpend('model')
    fresh.unanswered = (fresh.unanswered || 0) + 1
  } else {
    log('模型拍投递失败：', sent?.error || '')
  }
  fresh.lastBeatAt = Date.now()
  fresh.nextBeatAt = Date.now() + nextIntervalMs({
    baseMinutes: 20,
    arousal: 0,
    unanswered: fresh.unanswered,
    seed: getHomeSessionId(),
    now: Date.now(),
  })
  saveState()
  return { delivered: Boolean(sent && sent.ok) }
}

/**
 * 心跳主循环：每个 tick 调用，内部 30 秒节流。
 * @param {object} ctx
 * @param {number} now
 */
async function heartbeatTick(ctx, now) {
  if (!heartbeatReady) return
  const settings = getSettings()
  if (!settings.life.enabled) return
  const hb = getHeartbeat()

  // 忙时挂起的模型拍：空闲后补发一次（只保留一条）
  if (hb.pending) {
    if (!(await homeSessionRunning(ctx))) {
      const budget = heartbeatBudgetAllows('model')
      if (!budget.allowed) {
        const clear = getHeartbeat()
        if (clear) { clear.pending = null; saveState() }
        pushVital({ level: 'L0', reason: budget.reason, signal: 'pending' })
        return
      }
      const pending = hb.pending
      const clear = getHeartbeat()
      if (clear) { clear.pending = null; saveState() }
      const sent = pending.task === 'late-diary'
        ? await runNightly(ctx, { late: true, reason: pending.reason })
        : await runNightly(ctx, { reason: pending.reason })
      if (sent && sent.ok) {
        heartbeatSpend('model')
        const fresh = getHeartbeat()
        if (fresh) {
          fresh.unanswered = (fresh.unanswered || 0) + 1
          fresh.lastBeatAt = Date.now()
          saveState()
        }
      }
    }
    return
  }

  if (now - lastHeartbeatDecisionAt < HEARTBEAT_CHECK_MS) return
  lastHeartbeatDecisionAt = now

  const state = getState()
  const running = await homeSessionRunning(ctx)
  const signals = collectSignals({
    now: new Date(now),
    settings,
    heartbeat: hb,
    state,
    lastHumanActivity: state.lastHumanActivity,
    lastKakaActivity: state.lastKakaActivity,
  })
  const decision = decide({
    settings,
    heartbeat: hb,
    signals,
    now: new Date(now),
    lastHumanActivity: state.lastHumanActivity,
    running,
  })

  if (decision.level === 'L0') {
    pushVital({ level: 'L0', reason: decision.reason, signal: decision.signal?.kind || decision.suppressedBy || '' })
    return
  }


  if (decision.level === 'L1') {
    const budget = heartbeatBudgetAllows('local')
    if (!budget.allowed) {
      pushVital({ level: 'L0', reason: budget.reason, signal: decision.signal?.kind || '' })
      return
    }
    if (decision.signal && dedupeSeen(decision.signal.key, settings.heartbeat.dedupeMinutes)) {
      pushVital({ level: 'L0', reason: 'dedupe', signal: decision.signal.kind })
      return
    }
    expressLocal(decision.signal)
    heartbeatSpend('local')
    // spend 会让 getHeartbeat() 重建对象，重新取一次再写节拍时间
    const fresh = getHeartbeat()
    if (fresh) {
      fresh.lastBeatAt = now
      fresh.nextBeatAt = now + nextIntervalMs({
        baseMinutes: 20,
        arousal: arousalOf(signals),
        unanswered: fresh.unanswered,
        seed: getHomeSessionId(),
        now,
      })
      saveState()
    }
    return
  }

  const budget = heartbeatBudgetAllows('model')
  if (!budget.allowed) {
    pushVital({ level: 'L0', reason: budget.reason, signal: decision.signal?.kind || '' })
    return
  }
  if (decision.signal && dedupeSeen(decision.signal.key, settings.heartbeat.dedupeMinutes)) {
    pushVital({ level: 'L0', reason: 'dedupe', signal: decision.signal.kind })
    return
  }
  await deliverModelBeat(ctx, decision, now)
}

async function handleLifeEvent(ctx, event) {
  switch (event.kind) {
    case 'wake': {
      setPhase('awake', 'wake')
      pushMood('idle')
      return
    }
    case 'dream': {
      await runTidy(ctx)
      return
    }
    case 'reminder': {
      const payload = event.payload || {}
      const settings = getSettings()
      // 默认 L1：铃声 + 气泡，不花 token；只有 mode=prompt 才走模型
      if (settings.notify.level !== 'off') beep('clack2')
      pushMood('worried', 'shake')
      pushBubble(payload.what ? `叮——${payload.what}` : '叮——到点了，主人。')
      if (payload.mode === 'prompt') {
        await promptHomeSession(ctx, `【咔咔的闹钟】${payload.what || '到点了，该提醒主人了'}`)
      }
      return
    }
    default:
      return
  }
}

function maybeRamble(ctx, now, settings, force = false) {
  if (!settings.pet.ramble || !settings.life.enabled) return
  const state = getState()
  const minGap = Math.max(5, settings.life.rambleMinMinutes || 20) * 60000
  if (!force && now - (state.lastRambleAt || 0) < minGap) return
  const lastActivity = Math.max(state.lastHumanActivity || 0, state.lastKakaActivity || 0)
  if (!force && now - lastActivity < 120000) return
  if (inQuietWindow()) return

  state.lastRambleAt = now

  // 每天重置一次「生成式冒泡」的配额
  const today = dateKey()
  if (state.rambleDate !== today) {
    state.rambleDate = today
    state.rambleCount = 0
  }

  // 约 15% 的机会来一次「重冒泡」：真的调一次模型，说一句结合当前情景的话；
  // 其余是零成本的本地气泡。重冒泡每天最多 3 次，免得变成话痨和烧钱机器。
  const heavy = !force && (state.rambleCount || 0) < 3 && Math.random() < 0.15
  if (heavy) {
    state.rambleCount = (state.rambleCount || 0) + 1
    saveState()
    void promptHomeSession(ctx, [
      '【咔咔的生活提醒 · 冒个泡】',
      '主人这会儿没在找你，你自己闲下来了。',
      '用一两句话冒个泡就好：可以关心一下主人、吐槽一下今天的活、或者用个螃蟹比喻。',
      '不要调用任何工具，也不要写长段落。',
    ].join('\n'))
    return
  }

  saveState()
  pushOutbox({ kind: 'bubble', text: pickRamble() })
}

// ---------------------------------------------------------------- 4. 会话投递

async function promptHomeSession(ctx, text) {
  const sessionId = await ensureHomeSession(ctx)
  if (!sessionId) return { ok: false, error: '咔咔的家不存在' }
  return promptSession(ctx, sessionId, text)
}

async function promptSession(ctx, sessionId, text) {
  // 首选 followup：空闲直接开一轮；忙时排队，最多一条。
  const agent = await resolveHostAgent(ctx, sessionId)
  if (agent) {
    const sent = await followupAgent(agent, text)
    if (sent.ok) return sent
    log('followup 不可用，退回 RPC 投递', sent.error || '')
  }

  const controller = ctx.get('sessionController')
  if (!controller) {
    log('sessionController 不可用，无法投递消息')
    return { ok: false, error: 'sessionController 不可用' }
  }

  // 目前用客户端 RPC 通道投递：它能把消息按时序塞进会话，且不会破坏请求体。
  // （试过 Agent.followup()：消息来源种类与请求体序列化会冲突，上游报
  // `messages[9]: missing field role`，所以暂时不用。）
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 15000)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    await controller.prompt(
      {
        requestId: `kaka-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      abort.signal,
    )
    return { ok: true, via: 'prompt' }
  } catch (err) {
    const message = err?.message || String(err)
    log('投递消息失败', message, err?.code || '')
    return { ok: false, error: message, code: err?.code }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 判断一个已记录的「咔咔的家」是否还在磁盘上。
 *
 * 不能用 `controller.state()` 判断：会话没有活跃 Agent 时它会抛错，
 * 我们于是误以为"失效了"，结果每投递一次就新建一个家（实测侧栏堆了 4 个）。
 * 直接看会话文件才是最稳的判据。
 */
function canWrite(dir) {
  const probe = join(dir, `.kaka-write-probe-${process.pid}`)
  try {
    writeFileSync(probe, 'ok')
    unlinkSync(probe)
    return true
  } catch {
    try { unlinkSync(probe) } catch { /* 忽略 */ }
    return false
  }
}

function homeSessionExists(sessionId) {
  if (!sessionId) return false
  const root = join(DSH_HOME, 'sessions')
  try {
    const workspaces = readdirSync(root, { withFileTypes: true })
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue
      const file = join(root, workspace.name, sessionId, 'session.v4.jsonl.zstd')
      if (existsSync(file)) return true
    }
  } catch (err) {
    log('扫描会话目录失败', err?.message || err)
  }
  return false
}

async function ensureHomeSession(ctx) {
  const controller = ctx.get('sessionController')
  if (!controller) return ''

  const existing = getHomeSessionId()
  if (existing && homeSessionExists(existing)) return existing
  if (existing) {
    log('咔咔的家在磁盘上找不到了，重建')
    setHomeSessionId('')
  }

  try {
    const created = await controller.create({ agentPreset: KAKA_PRESET_ID, cwd: KAKA_DIR })
    const id = String(created?.sessionId || '')
    if (id) {
      setHomeSessionId(id)
      log(`已创建「咔咔的家」会话 ${id}`)
    }
    return id
  } catch (err) {
    log('创建「咔咔的家」失败', err?.message || err)
    return ''
  }
}

async function pokeSession(ctx, sessionId, customText = '') {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('sessionController 不可用')

  try {
    // 注意：state 是 Remote，第二个参数必须是 AbortSignal；漏了会抛
    // "Cannot read properties of undefined (reading 'throwIfAborted')"，
    // 然后忙时判断被吞掉、照样投递。
    const state = await controller.state({ sessionId }, new AbortController().signal)
    if (state?.running) return { delivered: false, reason: 'busy' }
  } catch {
    // 读不到状态也继续尝试投递
  }

  const override = String(customText || '').trim()
  const variants = [
    '（主人戳了戳你的钳子）',
    '（主人摸了摸你的壳）',
    '（主人敲了敲你的壳，问你在不在）',
  ]
  const line = variants[Math.floor(Math.random() * variants.length)]
  const text = override || `${line}\n主人刚才点了一下你。你可以自己决定怎么回应：说句话、换个心情，或者只是挥挥钳子。`
  const result = await promptSession(ctx, sessionId, text)
  return { delivered: result.ok, error: result.error }
}
