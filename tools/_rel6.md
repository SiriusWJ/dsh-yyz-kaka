# 咔咔 v0.4.0 · 适配 DSH 0.3.0-rc.1

DSH 升级到 `0.3.0-rc.1` 后，咔咔按官方迁移指引完成适配，并在桌面端实测通过。

## 迁移内容

| 变更 | 处理 |
|---|---|
| `settings.plugins.tab` slot 被移除（0.2.2-rc.3） | 设置页改挂 `plugins.bundle.config`（key = `dsh-yyz-kaka`），入口变成 **插件页 → dsh-yyz-kaka → 配置**；0.2.x 的旧 tab 注入保留，两个版本都能用 |
| `dsh-tool-office` 改名 `dsh-tool-document` | 预设工具行同步改名，`office_*` → `document_*` |
| standard 预设工具面变化 | 补上 `tool-cordis`、`tool-plugin-market`（默认关闭）、`apply_patch` 默认开启，plan-mode 说明对齐官方 |
| WebServer 路由默认要求认证 | 浏览器端同源请求自带 Cookie，宠物/面板/画作图片均正常 |
| Node 要求提升 | `engines.node` 改为 `>=24.22.3`，`engines.dsh` 改为 `^0.2.2-rc.1 \|\| ^0.3.0-rc.1` |

## 实测（DSH 0.3.0-rc.1 桌面端）

- 新会话预设列表里出现「咔咔」，可直接选用
- 宠物与气泡渲染在输入框右侧，图标坞正常
- 会话工具表 67 项：7 个 `kaka_*` + `apply_patch` + `cordis_inspect`，无缺失行
- 她正常回话（「在呢，老大！钳子准备好了，咔嚓！」）

## 顺手修复

- **绘图栅格化**：Edge 158+ 的启动器先退出、浏览器稍后才写截图，旧逻辑立刻检查文件导致退回 SVG。现在给无头实例独立 `--user-data-dir`，并最多轮询 12 秒等 PNG 出现。

## 验证

```
运行时 + 心跳单测   29 项通过
客户端渲染          CLIENT SMOKE OK（bundle 配置 key + summary 视图）
预设冒烟            7 个 kaka_* 工具与 3 个提示词 section
工具冒烟            9 次调用 + 10 项副作用（含 PNG 落盘）
```
