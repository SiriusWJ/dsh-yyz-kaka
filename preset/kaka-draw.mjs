/**
 * 咔咔预设 · 画笔（agent 作用域）。
 *
 * 只注册在咔咔预设里：别的预设的模型看不到 `kaka_draw`。
 * 画出来的 SVG 存在 `~/.dsh/kaka/art/`，网页通过 `/kaka/art/file/<id>` 或宿主的
 * `api/file?path=…` 显示，所以聊天里能直接看到成品，面板里也能翻。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadDshPackage } from '../lib/dsh-modules.js'
import { log } from '../lib/runtime.js'
import { saveArt } from '../lib/art-store.mjs'

export const name = 'kaka-draw'
export const inject = ['tools', 'systemPrompt']

const KINDS = ['diary', 'free']
const MAX_CHARS = 40000

/** 画风说明：给模型的硬约束，避免画出跑偏的东西。 */
const DRAW_GUIDE = `## 你的画笔（kaka_draw）

你可以用 \`kaka_draw\` 画 SVG，画完会存进你自己的小本子里，也能直接在对话里显示。

**什么时候画**
- 主人让你画、或者聊天里想"比划一下"（示意图、小图标、心情涂鸦）→ kind=free
- 写日记时想给这一天留一张小画 → kind=diary（会自动归到当天日记页）

**画风（重要）**
- 扁平、干净、留白多；2～4 个颜色就够，主色参考 #d9482a（橙红）/ #2e2a28（近黑）/ #f4f2ee（米白）
- 线条粗一点（stroke-width 3～6），圆角（stroke-linecap="round"）
- 画布固定写 \`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240">\`
- 只用这些元素：svg / g / path / circle / rect / ellipse / line / polygon / polyline / text / tspan / defs / linearGradient / radialGradient / stop
- 不要写 \`<script>\`、\`<foreignObject>\`、\`on*=...\`、外链 \`href\`；不要嵌图片

**画完必须做一件事**
把工具返回的 \`markdown\` 字段原样放进你的回复里（形如 \`![标题](C:\\Users\\…\\art\\xxx.svg)\`，Windows 反斜杠路径），
这样主人才能在对话里看到画。保持反斜杠原样，**不要**换成正斜杠（正斜杠在聊天里渲染不出来）。`

/** 去掉脚本、外链与事件属性；补上必需的根属性。 */
function sanitizeSvg(raw) {
  let svg = String(raw || '').trim()
  if (svg === '') throw new Error('svg 不能是空的')
  if (svg.length > MAX_CHARS) throw new Error(`图太大了：${svg.length} 字符，上限 ${MAX_CHARS}`)
  if (!/^<svg[\s>]/iu.test(svg)) throw new Error('必须以 <svg ...> 开头（只要 SVG 本体，不要 markdown 代码围栏）')

  svg = svg.replace(/<script[\s\S]*?<\/script>/giu, '')
  svg = svg.replace(/<foreignObject[\s\S]*?<\/foreignObject>/giu, '')
  svg = svg.replace(/\son[a-z]+\s*=\s*"[^"]*"/giu, '')
  svg = svg.replace(/\son[a-z]+\s*=\s*'[^']*'/giu, '')
  svg = svg.replace(/\son[a-z]+\s*=\s*[^\s>]+/giu, '')
  svg = svg.replace(/(href|xlink:href)\s*=\s*["'](?!data:)[^"']*["']/giu, '')
  svg = svg.replace(/javascript:/giu, '')

  const head = svg.slice(0, 400)
  if (!/xmlns=/u.test(head)) svg = svg.replace(/^<svg/iu, '<svg xmlns="http://www.w3.org/2000/svg"')
  if (!/viewBox=/u.test(head)) svg = svg.replace(/^<svg/iu, '<svg viewBox="0 0 320 240" width="320" height="240"')
  return svg
}

/** 本机 Edge 的常见位置（无头栅格化 SVG → PNG 用）。 */
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

function findEdge() {
  for (const candidate of EDGE_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 把 SVG 文件栅格化成 PNG。聊天里的本地图片只有 PNG 这类位图稳定，SVG 时常空白。
 * @returns {string|null} PNG 路径；失败返回 null。
 */
/** 从 SVG 源码里读出画布尺寸（优先 viewBox，其次 width/height），默认 320×240。 */
function canvasSize(svgText) {
  const viewBox = /viewBox\s*=\s*["']([^"']+)["']/iu.exec(String(svgText || ''))
  if (viewBox) {
    const parts = viewBox[1].trim().split(/[\s,]+/u).map(Number)
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { width: Math.round(parts[2]), height: Math.round(parts[3]) }
    }
  }
  return { width: 320, height: 240 }
}

/**
 * 把 SVG 文件栅格化成 PNG。
 * 窗口尺寸按画布来——否则 Edge 会截整个视口，图只占左上角，剩下的全是透明留白。
 * @returns {string|null} PNG 路径；失败返回 null。
 */
function rasterize(svgPath, pngPath, size) {
  const edge = findEdge()
  if (!edge) return null
  const canvas = size || { width: 320, height: 240 }
  const fileUrl = `file:///${svgPath.replace(/\\/gu, "/")}`
  // Edge 158+ 在默认用户目录被占用时不会写截图；给无头实例一个临时 profile。
  const profileDir = join(tmpdir(), 'kaka-edge-profile')
  try { mkdirSync(profileDir, { recursive: true }) } catch { /* 用不了就用默认 */ }
  try { unlinkSync(pngPath) } catch { /* 没有旧文件 */ }
  const result = spawnSync(edge, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-sandbox',
    `--user-data-dir=${profileDir}`,
    '--force-device-scale-factor=2',
    '--default-background-color=00000000',
    `--window-size=${canvas.width},${canvas.height}`,
    `--screenshot=${pngPath}`,
    fileUrl,
  ], { timeout: 20000, windowsHide: true })
  if (result.error) return null
  // Edge 158+ 的启动器会先退出、浏览器稍后才写截图：最多等 12 秒轮询文件。
  const deadline = Date.now() + 12000
  const sleepCell = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(pngPath) && Date.now() < deadline) {
    Atomics.wait(sleepCell, 0, 0, 150)
  }
  return existsSync(pngPath) ? pngPath : null
}

export async function apply(ctx, config) {
  const { defineTool } = await loadDshPackage('@deepseek-ai/dsh-tools')

  ctx.systemPrompt.section({
    name: 'kaka:draw',
    order: 10102,
    text: DRAW_GUIDE,
  })

  ctx.tools.register(defineTool({
    name: 'kaka_draw',
    description: '画一张 SVG（图标、示意图、涂鸦、日记插画都行）。画完把返回的 markdown 原样放进回复里，主人才能看到。',
    parameters: {
      svg: {
        type: 'string',
        required: true,
        description: '完整 SVG 源码，以 <svg ...> 开头，带 xmlns 和 viewBox="0 0 320 240"。不要包 markdown 代码围栏。',
      },
      title: {
        type: 'string',
        required: true,
        description: '给这张画起个名字，2～10 个字。',
      },
      kind: {
        type: 'string',
        enum: KINDS,
        description: 'diary=当天日记插画；free=随便画的。默认 free。',
      },
      date: {
        type: 'string',
        description: '给日记画时可选，YYYY-MM-DD，默认今天。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          title: { type: 'string', required: true },
          url: { type: 'string', required: true },
          markdown: { type: 'string', required: true },
          chars: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `画好了：${value.title}（${value.kind}，${value.chars} 字符）\n请把下面这行原样放进回复里：\n${value.markdown}`,
      }],
    },
    execute(args, exec) {
      const kind = KINDS.includes(args.kind) ? args.kind : 'free'
      const svg = sanitizeSvg(args.svg)
      const saved = saveArt({
        svg,
        title: args.title,
        kind,
        date: args.date,
        session: exec?.agent?.id || '',
      })
      log('画了一张', saved.id, saved.kind, saved.title)

      // 聊天里显示：宿主的 api/file 对 ~/.dsh 下的文件会拒（实测空白），
      // 而工作区里的普通目录能正常渲染。所以额外在工作区写一份给聊天用。
      // 目录名不带点：点开头的目录会被当隐藏路径跳过。
      // 聊天里显示：把 SVG 栅格化成 PNG（SVG 路径图在聊天里经常空白，PNG 稳定）
      let displayPath = saved.file
      try {
        const pngPath = saved.file.replace(/\.svg$/u, '.png')
        const png = rasterize(saved.file, pngPath, canvasSize(svg))
        if (png) displayPath = png
        else log('栅格化失败，退回 SVG')
      } catch (err) {
        log('栅格化异常，退回 SVG', err?.message || err)
      }
      const chatMarkdown = `![${saved.title}](${displayPath})`
      return {
        ok: true,
        id: saved.id,
        kind: saved.kind,
        title: saved.title,
        url: saved.url,
        markdown: chatMarkdown,
        chars: svg.length,
      }
    },
    presentCall() {
      return { card: 'generic', title: '画画', kind: 'other' }
    },
  }))
}
