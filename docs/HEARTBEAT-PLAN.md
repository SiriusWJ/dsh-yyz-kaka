# 咔咔心跳 · 实施方案（两批一起做）

> 状态：**已实现（0.3.0）**。设计见 [HEARTBEAT.md](HEARTBEAT.md)，本文是改动清单。
> 核心变化：**夜间日记改成固定时间触发（默认 23:00，可配）**，并把「写日记 + 整理记忆」合并成一次模型回合。

---

## 0. 行为变化一览

| 项 | 现在 | 改后 |
|---|---|---|
| 夜间日记触发 | 窗口内"连续 3 小时没人动" | **固定时间 `life.diaryAt`（默认 23:00）**；到点后只做一次 |
| 夜间模型回合 | 日记 1 轮 + 3 分钟后整理 1 轮 | **合并 1 轮**（写日记 + 顺手整理记忆） |
| 白天主动 | 随机冒泡（本地） | 信号驱动：闹钟 / 关心 / 深夜 / 问候 / 久未出现（本地为主） |
| 模型预算 | 无 | L2 ≤ `modelPerDay`（默认 3）/天，≤ `modelPerHour`（默认 1）/小时 |
| 去重 | 无 | 同一信号 90 分钟内不重复（可配） |
| 未回应 | 无 | 连续 2 次 L2 无人回应 → 暂停到用户下次发言 |
| 可观测 | 无 | `state.heartbeat.vitals`（最近 50 条）+ 面板一行 + 手动"拍一下" |

**注意**：固定时间不等于无条件打断——到点时如果她正在跑、或用户 2 分钟内说过话，就顺延到下一个检查点（每 30 秒一次），当天只成功一次。

---

## 1. 设置项（`settings.json`）

```jsonc
{
  "life": {
    "enabled": true,
    "windowStart": "00:00",
    "windowEnd": "08:00",
    "idleHours": 3,          // 保留：仅用于"安静"判定，不再触发日记
    "diaryAt": "23:00"       // 新增：固定写日记时间
  },
  "heartbeat": {
    "enabled": true,
    "modelPerDay": 3,        // L2 每日上限
    "modelPerHour": 1,       // L2 每小时上限
    "dedupeMinutes": 90,
    "quietWhileUserActiveSeconds": 120,
    "localsPerHour": 2       // L1 每小时上限（免费，但别太吵）
  }
}
```

默认值写进 `runtime.DEFAULT_SETTINGS`，迁移时缺失字段自动补默认值（`getSettings` 的 merge 行为已支持）。

---

## 2. 状态（`state.json` 新增 `heartbeat`）

```jsonc
{
  "heartbeat": {
    "lastBeatAt": 0,
    "nextBeatAt": 0,
    "unanswered": 0,
    "pending": null,               // 忙时挂起的一条 L2（time + task + reason）
    "dedupe": { "diary:2026-12-06": 1794... },
    "budget": { "date": "2026-12-06", "model": 0, "local": 0, "hour": 20, "hourModel": 0 },
    "vitals": [ { "at": 1794..., "level": "L0", "reason": "user-active", "signal": "care" } ]
  }
}
```

`vitals` 只保留最近 50 条；`dedupe` 只保留 24 小时内的 key。

---

## 3. 新增 `lib/heartbeat.mjs`（纯函数，可单测）

```js
parseClock(text) -> minutes | undefined
inQuietHours({start,end}, date) -> boolean

collectSignals({ now, state, settings, activity }) -> Signal[]
// Signal: { key, kind, level:'L1'|'L2', weight, task?, text }

arousalOf(signals) -> number
nextIntervalMs({ baseMinutes, arousal, unanswered, jitterSeed, now }) -> ms

decide({ settings, state, signals, now, lastUserActivityAt, running }) ->
  { level:'L0'|'L1'|'L2', reason, signal? , suppressedBy? }

renderLocalLine(signal, phase, rng) -> { text, sound?, mood? }
renderNightlyPrompt({ now, date, reason }) -> string
```

规则：
- `diary` 信号（到 diaryAt 且今天没写）→ L2，task=`nightly`
- `diary-late`（过了 windowEnd 仍没写昨天的）→ L2
- `alarm` → L1；`care`/`night`/`greet`/`miss` → L1
- L2 只有三种 task：`nightly` / `late-diary` / `care-line`
- 门顺序：enabled → 免打扰（夜间只放夜间任务）→ 用户刚说话 → running → 去重 → 小时/日预算 → unanswered≥2

---

## 4. 宿主改动（`lib/index.js`）

| 位置 | 改动 |
|---|---|
| `runTick()` | 删除"quietDue → startDiary"分支；改调 `heartbeatTick(ctx, now)`；保留 wake/phase/ramble |
| 新增 `heartbeatTick()` | 每 30s 执行一次（节流）；collectSignals → decide → action |
| 新增 `runNightly(ctx, reason)` | **一次回合**：读素材 → 写日记 → 合并记忆；成功后写 `lastDiaryDate = lastDreamDate = today` |
| 删除 `startDream()` 的独立调度 | 保留 `handleLifeEvent('dream')` 兼容旧事件，内部转 `runNightly` |
| 新增 `deliverModelBeat()` | 空闲 → `promptHomeSession`；忙 → 写 `state.heartbeat.pending`；pending 最多 1 条，新的替换旧的 |
| 新增 `expressLocal()` | `pushBubble` + `beep` + `pushMood`（按信号选文案池） |
| 事件处理 `reminder` | 改为 L1：气泡 + beep；`mode=prompt` 才走模型 |
| 新增路由 | `GET /kaka/heartbeat`（状态+vitals）、`POST /kaka/heartbeat/beat`（手动 L1，不耗模型）、`POST /kaka/heartbeat/pause` |

## 5. 客户端改动（`client/client.js`）

- **设置页**「作息」组：
  - 日记时间输入（`HH:MM`，默认 23:00）
  - 模型预算：每天次数（1–12）、每小时次数（1–4）
  - 免打扰窗口保持不变
- **关于页**新增一行：`心跳` = `下次 5 分钟后 · 今天 1/3 次`，右侧「拍一下」按钮（调 `/kaka/heartbeat/beat`，L1，免费）
- 面板底部状态条保持

## 6. 测试

| 文件 | 覆盖 |
|---|---|
| `tests/heartbeat.test.mjs`（新增） | 时钟解析/免打扰、信号收集、arousal、间隔计算、预算与去重、`unanswered>=2` 暂停、固定时间只触发一次 |
| `tests/runtime.test.mjs` | 设置默认值包含 `diaryAt` / `heartbeat.*` |
| `tests/tool-smoke.mjs` | 不变（8 次调用 + 副作用） |
| `tools/smoke-client.mjs` | 设置页新增行断言、关于页心跳行断言 |

## 7. 验收标准

1. 把 `diaryAt` 设为 1 分钟后 → 到点只发**一次**模型回合，且一条 prompt 同时完成日记与整理。
2. 同一天第二次到点不再触发（去重）。
3. 用户 2 分钟内说过话 → 该拍 L0 且 `vitals` 有记录。
4. 连续 2 次 L2 无回应 → 暂停，用户发一条真实消息后恢复。
5. 一天 L2 不超过 `modelPerDay`，一小时不超过 `modelPerHour`。
6. 所有 L1 表达不产生模型回合（会话日志里没有新的 `request/header`）。

## 8. 回滚

- 设置 `heartbeat.enabled=false` → 只保留旧行为（固定时间写日记）。
- 完全回退：`git revert` 本批提交；`state.heartbeat` 是新增字段，旧代码忽略即可。

---

## 实现记录（2026-12-06）

- 心跳决策从「安静窗口内」移到每拍执行；白天也生效。
- 投递改用 `agent.followup`（空闲开轮 / 忙时排队），RPC prompt 兜底。
- 日记/整理标记改由工具真正落盘时写入。
- 老 home 会话被 DSH 判 `blocked`，已通过 `/kaka/debug/home-reset` 换新；旧会话保留。