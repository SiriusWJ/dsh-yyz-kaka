# 变更记录

本文件记录咔咔插件的实质变更（按时间倒序）。

## 0.5.1（2026-12-26）

- 修复 DSH 0.4.0-alpha.2 中主插件已启用但心跳未启动的问题。优先使用 `std:timer`，旧版宿主保留 `timer` 兼容路径。
- 定时器跟随注入上下文释放，避免热重载后重复触发提醒和日记。无需迁移设置或记忆。

## 0.5.0（2026-12-25）

### 适配 DSH 0.4.0-alpha.1

- **版本声明**：`engines.dsh` 改为 `^0.2.2-rc.1 || ^0.3.0-rc.1 || ^0.4.0-alpha.1`；
  0.4.0-alpha.1 下旧声明会被 `incompatible-version` 拒绝并禁用 bundle，更新后已重新启用。
- **移除 workflow 相关行**（0.3.0-rc.3 已删除 workflow/Ralph 工具与引擎）：预设里不再有 `workflow-ptc`、`tool-workflow`。
- **取消 `delegation` 分组**：`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork` 提升为预设顶层行，与 0.4.0 standard 一致。
- **新增 `progress-updates`**（`@deepseek-ai/dsh-progress-updates`），对齐 0.4.0 standard 预设。
- plan-mode 说明文本与 0.4.0 standard 逐字一致（核对通过）。
- **适配 0.4.0 的归档会话拦截**：0.4.0 新增 `archived-session-gate`，已归档会话的回合会以 `blocked` 结束、不发模型请求。
  旧「咔咔的家」在升级前已被归档，心跳投递空转并白白消耗预算。现在 `ensureHomeSession()` 与 `heartbeatTick()` 会读
  `workspaceRegistry.archivedSessionIds`，发现家被归档就自动换一个新家（旧会话仍留在归档里），不再往归档会话投递。
- 已核对未受影响的接口：`sessionController`（create/prompt/state/resolveAgent）、`session/event`、`agent/created`、`ctx.tools`、`plugins.bundle.config` 与 `conversation.input.overlay` slot、`uiWorkspace.openSession`。

## 0.4.0（2026-12-13）

### 适配 DSH 0.3.0-rc.1

- **删除的设置 tab 已迁移**：0.3.0 移除了 `settings.plugins.tab`，设置页改挂
  `plugins.bundle.config`（key = `dsh-yyz-kaka`），在**插件页 → dsh-yyz-kaka → 配置**打开；
  0.2.x 仍保留旧 tab 注入，两个版本都能用。
- **预设工具面对齐 0.3.0 standard**：`tool-office` → `tool-document`（`office_*` → `document_*`）；
  新增 `tool-cordis`（`cordis_inspect`）、`tool-plugin-market`（默认关闭）；
  `tool-fs` 去掉 `applyPatch: false`（0.3.0 默认带 `apply_patch`）；plan-mode 说明对齐官方文本。
- **版本声明**：`engines.dsh` 改为 `^0.2.2-rc.1 || ^0.3.0-rc.1`，`engines.node` 跟随 0.3.0 的 `>=24.22.3`。
- **修复绘图栅格化**：Edge 158+ 的启动器会先退出、浏览器稍后才写截图，旧代码立刻检查文件于是退回 SVG；
  现在给无头实例独立 `--user-data-dir` 并最多轮询 12 秒等文件出现，`kaka_draw` 又能生成 PNG 了。
- 实测（DSH 0.3.0-rc.1 桌面端）：咔咔预设出现在新会话预设列表、宠物与浮层渲染正常、
  会话工具表含 7 个 kaka_* 与 `apply_patch`、`cordis_inspect`。

## 0.3.0（2026-12-06）

### 新增：心跳系统（两批一起）

- **固定时间写日记**：`life.diaryAt`（默认 `23:00`，设置页可改）。到点只触发一次，
  不再依赖"连续 3 小时没人动"。到点时若她正在跑或用户刚说话，顺延到下一个检查点（每 30s 一次），当天只成功一次。
- **夜间回合合并**：写日记 + 整理记忆合并成**一次模型回合**（`runNightly`），省掉原来"日记 1 轮 + 3 分钟后整理 1 轮"的一整轮 ≈33k input。
- **信号驱动 + 自适应节奏**（`lib/heartbeat.mjs`）：signal 权重 → arousal → 间隔 `20min × 1/(1+arousal/2) × (1+unanswered)`，夹在 3 分钟–12 小时，带确定性 jitter。
- **L0/L1 本地优先**：闹钟、关心、深夜、问候、久未出现、干完活——全部本地气泡 + 螃蟹声 + 心情，**0 token**；每小时最多 2 次。
- **L2 模型预算**：`heartbeat.modelPerDay`（默认 3）、`modelPerHour`（默认 1）；90 分钟去重窗口；连续 2 次没人回应暂停到用户下次发言。
- **可观测**：`state.heartbeat.vitals`（最近 50 条）、`GET /kaka/heartbeat`、关于页一行"心跳 · 下次 X 分钟 · 今天 N/M 次" + 「拍一下」（纯本地，免费）。
- **设置项**：写日记时间、每天/每小时模型次数。

### 配置瘦身（去掉没用的旋钮）

- **删除作息窗口与静默阈值**：`life.windowStart` / `life.windowEnd` / `life.idleHours` 从设置、界面、代码里全部移除；
  夜间免打扰改为**固定 00:00–08:00**（不可配置），写日记只看 `life.diaryAt`。
- 删除未使用/已废弃字段：`life.diary`、`life.dreamMemory`、`pet.size`、`pet.enabled`、`pet.side`、
  `voice.voiceId`、`voice.autoRead`、`voice.cache`、`voice.maxBilledChars`（TTS 已于 0.2.x 移除）。
- 旧 `settings.json` 里的这些键会在读取时自动剪掉；设置页「心跳」组只剩写日记时间与模型预算。
- 顺带删除遗留的 TTS 合成、音频缓存与 `/kaka/audio*` 路由、凭据注入（只服务 TTS）。

### 修复

- **心跳现在每拍都跑**：原先误放在「安静窗口内」分支里，白天永远不会触发（11:51 的固定日记因此没发）。
- **投递链路换成 `agent.followup`**：按 agent-loop 要求的消息形状（`role` / `content` / `source: plugin:kaka`）投递，
  空闲直接开一轮、忙时进 next-turn inbox；`agent/created` + `resolveAgent` 维护 Agent 注册表，RPC prompt 只作兜底。
- **心跳状态不再丢写**：`await` 期间状态对象会被重建，`lastBeatAt` / `unanswered` 现在写之前重新取一次。
- **预算检查提前到去重之前**，忙时补发的 pending 也会先查预算。
- **「投递成功」不再等于「日记写完」**：`lastDiaryDate` / `lastDreamDate` 改由 `kaka_diary` / `kaka_memory` **真正落盘时**标记，
  避免回合被阻塞时误判已写（本轮踩到过）。
- 老「咔咔的家」会话被 DSH 判成 `blocked`（回合一开始就结束、从不发模型请求），新增 `POST /kaka/debug/home-reset` 换成新家会话；
  旧会话文件保留。
- 宿主插件对心跳 runtime 导出改用命名空间访问 + 降级，避免"半截热重载"导致整个插件链接失败（本轮踩到并修好）。

## 0.2.2（2026-12-06）

- **修复（重要）**：宿主插件里 `KAKA_PRESET_ID` 常量丢失，导致 `isKakaSession()` 永远返回 false——
  会话观察器因此跳过所有咔咔会话：`journal/` 素材不再记录、`/kaka/home` 也无法新建会话（静默失败）。
  现已补回常量；实测新会话素材正常写入。
- **新增**：`tests/tool-smoke.mjs` 工具冒烟测试（临时 DSH_HOME，跑全部 8 次工具调用 + 8 项副作用断言），
  `npm run smoke` 一并执行。
- **新增**：`POST /kaka/debug/new-session` 调试接口，用于新建咔咔预设会话做端到端测试。

## 0.2.1（2026-11-15）

- **修复**：`kaka_mood` 的 `speech` 参数还在调用已删除的 TTS，会抛 ReferenceError；改成头顶气泡文字（不出声、不花钱）。
- **文案一致性**：插件描述、市场详情、README、人格提示词全部去掉「嗓子 / TTS / 做梦 / 主人画像图片」等过期表述；
  `docs/DETAIL.md` 重写为当前能力的插件详情页。

## 0.2.0（2026-11-15）

首个面向 dsh-market 的发布版本。相对 0.1.0 的主要变化：

### 新增

- **画笔 `kaka_draw`**：她自己画 SVG（图标 / 示意图 / 日记插画），保存到 `~/.dsh/kaka/art/`，
  会自动栅格化成 2 倍 PNG，聊天里直接显示。
- **宠物图标坞 + 浮层小本子**：宠物下方的按钮打开 404×560 固定尺寸面板（关于 / 事项 / 记忆 / 设置四页；
  记忆里再分 日记 / 记忆 / 画像），手机窄屏自动铺宽贴底。
- **螃蟹声引擎**：本地 WebAudio 合成 6 种物理声（咔嚓、咔嚓咔嚓、叩壳、咕噜、沙沙爬、吱吱），
  `kaka_beep` 支持 `sound` / `emotion` / `pitch` / `speed` / `volume`，可按情绪叫、也能自定义叫法。
- **画画状态**：`kaka_draw` 执行时宠物切到 `drawing`，右钳握笔、笔尖画动，6 秒后回 idle。
- **`dsh` 清单**：图标、keywords、`engines.dsh` 与 `dsh.compatibility.dshReleases`，供 dsh-market 读取。

### 移除

- **TTS 说话**：`kaka_say` 工具、`/kaka/say` 路由与全部语音配置项（音色、自动朗读、缓存、字数上限、花费）。
- **梦**：`kaka_dream` 工具与面板「梦」页；`dreaming` 状态只做记忆整理。
- **主人画像图片**：画像页只保留 `USER.md` 文字记忆，`kaka_draw` 不再接受 `kind=user`。
- **设置页多余项**：显示宠物、尺寸、做梦写故事、整个数据栏（含立刻做梦、清记忆、日记翻页、自检）。

### 修复

- 画作路由去掉 CSP `sandbox`（Chrome 因此拒绝把 SVG 当图片渲染）；有 PNG 时优先用 PNG。
- 音频改精确路由 `/kaka/audio?id=`（prefix 路由在部分 DSH 版本不匹配，导致播放 404）。
- 预设 `exports` 补上 `kaka-draw.mjs`（缺失会让整个咔咔预设「加载失败」）。
- 开关、设置页窄面板排版、宠物定位（锚定 `data-composer-card`）。

## 0.1.0（开发中，未发布）

### 已实现并实测通过

- **预设 `kaka`**：独立人格 preset，工具面照抄 standard，**不挂 `agent-instructions`**（工作区 AGENTS.md 与人设零注入）。
- **人格**：螃蟹工作助手「咔咔」，口头禅「钳子准备好了！」「咔嚓！」，任务优先、比喻克制、不编造。
- **记忆**：`MEMORY.md`（长记忆）+ `USER.md`（主人画像），存 `$DSH_HOME/kaka/`，所有咔咔会话共享；
  通过系统提示章节 + 变量每轮注入，内容是空的时章节自动消失。
- **记忆/日记工具**：`kaka_memory`、`kaka_journal`、`kaka_diary`、`kaka_dream`。
- **嗓子**：`kaka_say`（DeepSeek 官方 TTS，sha1 缓存、单条计费字符上限、超出只念首句）、
  `kaka_beep`（WebAudio 合成，免费）、`kaka_mood`（心情/动作，可顺带说话）。
  凭据优先取 DSH 凭据服务的 `DEEPSEEK_API_KEY`，其次环境变量，最后直读 `.credentials.yaml`。
- **闹钟**：`kaka_remind`，存进生命线程的事件表，重启不丢；到点响提示音并把她叫醒开口。
- **生命线程**：5 秒一跳；作息窗口（默认 00:00–08:00）内连续 3 小时无活动 → 写日记 → 做梦 →
  醒来；另有随机冒泡与「咔咔的家」会话管理。
- **日记**：只有咔咔自己写的第一人称散文（无时间戳、无列表、无流水）；
  宿主记录的机械事实改存 `journal/YYYY-MM-DD.md`，只作为她写日记的素材，绝不进日记正文。
- **睡觉整理**：夜里进入 `dreaming` 状态（宠物显示 💤）→ 读日记与素材 → 把长期记忆合并去重写回 `MEMORY.md`。
  **不再写梦、不再展示梦**：`kaka_dream` 工具与面板里的「梦」页签已移除，`dreams/` 里已有文件保留但不展示。
- **宠物**：输入框旁的螃蟹（`conversation.input.overlay` 锚点 + portal），心情动画、点击=摸她、
  气泡、只在咔咔会话出现。
- **设置页**：放在「插件」设置里的「咔咔」tab（`settings.plugins.tab`），宠物/嗓子/提示/作息/数据五组。
- **画笔 `kaka_draw`**：她可以画 SVG（图标 / 示意图 / 日记插画 / 主人画像），存在 `~/.dsh/kaka/art/`；
  聊天里用 markdown 图片直接显示，面板里也能翻。工具带清洗：去掉 script、事件属性与外链，只留安全元素。
- **小本子三页美化**：日记做成横线笔记本（红色页边线、楷体、首字标色、当天插画）；
  记忆加「记忆云」（按 `[标签]` 频次浮动的气泡）；画像页显示她画的主人形象，没画过时给提示。
  效果图 `docs/kaka-pages.png`。
- **宠物图标坞**：宠物右侧五个精致小图标（关于 / 日记 / 记忆 / 梦 / 她的日程），鼠标移上去有提示与微动效，点开是浮层「咔咔的小本子」，Esc 或 ✕ 收起。效果图见 `docs/kaka-dock.png`。
  为什么不用对话页签：`conversation.view` 的登记是全局的，而客户端拿不到「当前会话 id」（`SessionListState` 只有 `ids/byId/phase`，没有 `current`），所以按预设条件显示页签这条路走不通；浮层完全由自己控制，天然只在咔咔会话出现。
  **只在咔咔预设出现**——守门组件盯着当前会话的预设动态登记/注销这个视图，别的预设连标签都没有。
  界面按「小本子」设计：螃蟹头像 + 页签胶囊 + 日期胶囊 + 纸张卡片（虚线日期头、首字下沉、记忆按小标题与条目排版），
  深浅色都适配；空态是一只淡出的螃蟹，加载态是骨架占位。效果图见 `docs/kaka-view.png`。
- **宠物显隐**：只在「对话」页签显示；切到轨迹、上下文、咔咔页签时自动让位。

### 实测证据

- 咔咔会话：62 个工具含 8 个 `kaka_*`；标准会话 0 个。
- AGENTS.md 注入次数：咔咔会话 0，标准会话 2（对照组）。
- 记忆块在系统提示中出现；她按指令把「主人喜欢白茶」写进 `USER.md`。
- TTS 真实出声：`/kaka/say` 生成 109 KB / 73 KB WAV，20 计费字符。
- 自动生命周期：`awake → quiet → diary → dreaming` 自行走完，日记流水记录了她
  `kaka_journal → kaka_memory → kaka_dream` 的三步。
- 做梦产出：1599 字第一人称的梦 + 记忆整理成三段（关于我自己 / 在主人这里的经验 / 待跟进）。

### 工程保障

- 运行时单测 13 条（计费、去 Markdown、首句截断、记忆、日记、事件表、设置夹紧、跨午夜窗口、发件箱、心情回落）。
- 客户端渲染测试：迷你 React + 迷你渲染器，真跑组件体，断言「非咔咔会话只出锚点、咔咔会话出宠物、关闭宠物不渲染、设置页出容器」。
- 预设冒烟：在 DSH 的 Electron 运行时里加载两个预设插件，校验 8 个工具的 schema。
- 会话验收器：解析多帧 zstd 会话日志，输出预设 / 工具 / AGENTS.md 注入 / 人格关键词。

### 已知问题 / 后续

- 宠物在真实页面里的位置与观感仍需人眼确认（无浏览器控制）。
- 预设 `.mjs` 改动需要重启 DSH（Node 按 URL 缓存模块，热重载只重载 `lib/`）。
- 调试期遗留了几个多余的「咔咔的家」会话，可在侧栏归档。
- v1.1：宠物动画升级为拆件驱动（挥钳子/眨眼）；`ideas.md` 灵感册。
