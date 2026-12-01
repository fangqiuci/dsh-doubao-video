/**
 * dsh-doubao-video —— host 半端
 * ============================================================================
 * 它是干什么的：把《大肥鱼豆包制作视频》这份 SOP 里"写了但没人能验"的部分，
 * 变成一串**模型必须调用、调了就有明确 PASS/FAIL** 的闸门工具。
 *
 *   风格锁  →  doubao_style_lock        （第 0 节 / 原第 6 节，必须在写脚本之前）
 *   脚本    →  doubao_script_submit     （第 1 节：10 秒一段 / ≥3 分镜 / 12 字段 / 占位符 / 情绪不重复）
 *   角色卡  →  doubao_role_register     （第 2 节：角色必须来自脚本 / 设定卡 ≠ 参考图）
 *   场景    →  doubao_scene_register    （第 3 节：场景名不带景别 / 场景里不许有人）
 *   生成    →  doubao_shot_check        （第 4 节：风格锁 + 参考图 + 场景卡 + 上一段尾帧，顺带拼好提示词）
 *   首尾帧  →  doubao_clip_register     （第 5 节：成片 10 秒 / 尾帧取在段末）
 *   总览    →  doubao_status / doubao_gate_table
 *
 * 设计约束（都是踩过的）：
 *   - `@deepseek-ai/dsh-tools` / `schemastery` 是 optional peer，桌面版 profile
 *     （autoInstallPeers=false）可能根本没有 ⇒ **裸 import 失败会让整条插件不激活**。
 *     所以这里全部 try/catch 动态取，取不到就降级（没有 Config，工具照常注册）。
 *   - 工具返回值必须是无损 JSON（函数/循环引用会让宿主报 "value is not lossless JSON"）。
 *   - 每条违规都带 `where` + **怎么改**，不然模型只会反复重试同一份稿子。
 * ============================================================================
 */
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { dirname, join , basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  SHOT_FIELDS,
  checkScript,
  checkRole,
  checkScene,
  checkVideo,
  checkClip,
  checkGenerateWindow,
  auditPrompt,
  auditUploads,
  buildShotPrompt,
  collectEntities,
  splitNames,
} from './rules.mjs'
import { loadHostPackage, loadFromProfile } from './hostdeps.mjs'
import { checkImage } from './media.mjs'
import { checkModel, DEFAULT_MODEL, MODELS, maxSecondsFor } from './models.mjs'
import { buildCues, burn as burnSubs } from './subtitle.mjs'

/**
 * 把字符串参数解析成数组（2026-11-04）。
 * 为什么工具参数不直接用 type:'array'：实测装进 DSH 后**整类插件工具都挂不上 schema**，
 * 表现是 unknown tool / 会话里一个 doubao_* 都没有。改成字符串再自己解析最稳。
 */
/**
 * 平台拒绝/额度/改版的判定（2026-11-06 异常即停）。
 * 这些文案是真机上出现过的，命中就**立刻停整批**，不要继续烧额度白等。
 */
const PAGE_REJECT_RE = /参考图资源校验失败|无法直接生成该片段|内容不符合|额度已用完|开通订阅畅享|当前人数过多/
const PAGE_FIXED_RE = /参考图资源校验失败|无法直接生成该片段|内容不符合/

/** 从状态里判断要不要停；返回 null 表示正常 */
export function haltReasonOf(st) {
  const tail = String(st?.lastText || '') + ' ' + String(st?.quotaText || '')
  if (!tail.trim()) return null
  if (!PAGE_REJECT_RE.test(tail)) return null
  if (/额度已用完|开通订阅畅享/.test(tail)) return { reason: 'quota', text: '额度用完' }
  if (PAGE_FIXED_RE.test(tail)) return { reason: 'rejected', text: tail.slice(0, 120) }
  if (/当前人数过多/.test(tail)) return { reason: 'busy', text: '平台繁忙' }
  return { reason: 'unknown', text: tail.slice(0, 120) }
}

export function parseList(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null)
  const s = String(v ?? '').trim()
  if (!s) return []
  if (s.startsWith('[')) {
    try { const a = JSON.parse(s); return Array.isArray(a) ? a.filter((x) => x != null) : [] } catch { return [] }
  }
  return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
}

/** 画幅 → 输出尺寸。16:9 走横屏，其余默认竖屏（2026-11-03 新增 16:9 支持） */
export function resolveWH(ratio, fallback = { width: 1080, height: 1920 }) {
  const r = String(ratio ?? '').trim().replace('：', ':')
  if (r === '16:9') return { width: 1920, height: 1080 }
  if (r === '9:16') return { width: 1080, height: 1920 }
  if (r === '1:1') return { width: 1080, height: 1080 }
  if (r === '4:3') return { width: 1440, height: 1080 }
  if (r === '3:4') return { width: 1080, height: 1440 }
  return fallback
}
import { speak as ttsSpeak, probe as ttsProbe } from './tts.mjs'
import { generateBatch } from './images.mjs'
// 生成后端（web / mock）：浏览器那套动作收在 lib/providers/ 里，工具只说"要做什么"
import { provider } from './providers/index.mjs'
import { findPython, transcribe, toSrt, correctByScript, mergeSimilarCues } from './asr.mjs'
import { checkQuota, commitCall, readGuard } from './guard.mjs'
import { balanceAudio, measureLoudness } from './audio.mjs'
import { assetPrompt } from './assetprompt.mjs'
import { TRANSPORTS, currentTransport, deliveryPlan } from './transport.mjs'
import { addCandidates, review as reviewTopic, summarize } from './topic.mjs'
import { frameReview, titleCard, cover } from './visual.mjs'
import { seamReport, lumaPlan, applyLuma, clipCheck, clipAdvice, driftInfo, flattenDrift, neutralize } from './seam.mjs'
import { detectBeats, beatScore, snapToBeats } from './beats.mjs'
import { providerKind } from './providers/index.mjs'
import { timelineFromScript, timelineFromClips, mixDubbing, cuesToScript, pickLine } from './dub.mjs'
import { addBgm, listBgm, resolveBgm, bgmDir } from './bgm.mjs'
import {
  defaultHome,
  loadProject,
  saveProject,
  recordHistory,
  bumpAttempt,
  resetAttempt,
  safeSlug,
  toMap,
} from './store.mjs'

/* ── 宿主依赖：能拿就拿，拿不到就降级 ───────────────────────────── */

let z = null
const schemastery = await loadHostPackage('schemastery')
if (schemastery) z = schemastery.default ?? schemastery

let defineTool = null
const dshTools = await loadHostPackage('dsh-tools')
if (dshTools?.defineTool) defineTool = dshTools.defineTool
if (typeof defineTool !== 'function') {
  // 宿主的 defineTool 会做 schema 转换与参数校验；这里只保证"原样透传"，
  // 参数已经按 JSON Schema 写好了，不影响使用。
  defineTool = (options) => options
}

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(PLUGIN_DIR, '..', 'package.json'), 'utf8')) } catch { return { version: '0.1.0' } }
})()

export const name = 'doubao-video'
// 只声明 tools：没有 webServer 也要能装，设置命名空间靠 entry id + Config 推导
export const inject = ['tools']

/**
 * 设置命名空间（entry id 必须等于 `doubao-video`，见 cordis.patch.yml）。
 * ⚠️ 每个字段都要 `.extra('volatile', true)`，否则 DSH 的 settings.update() 会抛
 *    "Plugin entry … has no volatile fields"，设置页写不进去。
 */
export const Config = !z ? undefined : z.object({
  /** 状态目录；留空 = $DSH_HOME/doubao-video */
  home: z.string().default('').extra('volatile', true),
  /** 当前项目名（一个项目一个文件） */
  project: z.string().default('default').extra('volatile', true),
  /** 每段时长（秒）：第 5 节取尾帧、第 1 节校验都按它 */
  segmentSeconds: z.number().default(10).extra('volatile', true),
  /** 单段最短秒数（低于这个读不出信息） */
  minSegmentSeconds: z.number().default(5).extra('volatile', true),
  /** 单段最长秒数（超过豆包单次生成撑不住） */
  maxSegmentSeconds: z.number().default(40).extra('volatile', true),
  /** 是否已开豆包会员：开了才能用 Seedance 2.0 / 2.5 */
  hasMembership: z.boolean().default(false).extra('volatile', true),
  /** 默认模型（换模型必须经本人指定） */
  defaultModel: z.string().default('Seedance 2.0 Mini').extra('volatile', true),
  /** 每段最少几个分镜 */
  minShotsPerSegment: z.natural().default(3).extra('volatile', true),
  /** 同一闸门最多重做几次（第 7 节：一共 3 次，第 4 次转人工） */
  maxAttempts: z.natural().default(3).extra('volatile', true),
  /** 严格模式：违规即 FAIL（关掉只警告，不建议） */
  strict: z.boolean().default(true).extra('volatile', true),
  /** 全片画幅，只用于提示，不参与校验 */
  aspectRatio: z.string().default('9:16').extra('volatile', true),
  /** 同一段允许自动重试几次（默认 1；第 2 次起必须本人说「确定重试」） */
  maxAutoRetries: z.number().default(1).extra('volatile', true),
  /** 一句台词连停顿约占几秒（用于"这一段塞得下几句"） */
  secondsPerLine: z.number().default(2.5).extra('volatile', true),
  /** 段长里能拿来念白的比例（默认 0.8，留画面呼吸） */
  usableRatio: z.number().default(0.8).extra('volatile', true),
  /** 片型预设：dance（单镜头连续动作）/ manju（多分镜台词密）/ general */
  profile: z.string().default('general').extra('volatile', true),
  /** 批量授权默认段数（0=必须逐段确认） */
  batchMaxSegments: z.number().default(8).extra('volatile', true),
  /** 交付通道：auto / local / bridge / official */
  transport: z.string().default('auto').extra('volatile', true),
  /** 从第几段起强制回拉第 1 段尾帧做人物校准（默认 5） */
  calibrateFromSegment: z.number().default(5).extra('volatile', true),
  /** 每日发送上限（风控自保，0=不限） */
  dailyCallLimit: z.number().default(30).extra('volatile', true),
  /** 两次发送的最小/最大间隔秒数（随机，打破固定节奏） */
  minGapSec: z.number().default(60).extra('volatile', true),
  maxGapSec: z.number().default(180).extra('volatile', true),
  /** 风格块强度：soft=建议一致（默认）/ strict=不得改变 / off=不加这块 */
  styleBlockMode: z.string().default('soft').extra('volatile', true),
  /** 一条 10 秒片段的正常生成耗时下限（分钟）：低于它只提示，不阻断。
   *  2026-10-31 实测这台机器 0.5–3.4 分钟就出片，原来写 5 会天天误报"太快，可能旧片"（修 #7）。 */
  genMinMinutes: z.number().default(1).extra('volatile', true),
  /** 一条 10 秒片段的生成耗时上限（分钟）：超过即判不正常，这段作废 */
  genMaxMinutes: z.number().default(10).extra('volatile', true),
  /** 素材体检：图片短边下限（px） */
  mediaMinSide: z.number().default(512).extra('volatile', true),
  /** 素材体检：每百万像素最少多少 KB（太低=纯色/占位图） */
  mediaMinKBPerMP: z.number().default(40).extra('volatile', true),
})

/* ── 小工具 ────────────────────────────────────────────────────── */

/** 工具返回值一律过一遍：宿主只吃无损 JSON */
const safe = (v) => {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => {
    const text = value && typeof value === 'object' && typeof value.text === 'string'
      ? value.text
      : JSON.stringify(value, null, 2)
    return [{ type: 'text', text }]
  },
}

/** 把判定结果排成人能读的几行 */
function formatVerdict(title, result, extra = '') {
  const lines = []
  lines.push(`${result.ok ? '✅ PASS' : '❌ FAIL'} · ${title}`)
  if (extra) lines.push(extra)
  if (result.violations?.length) {
    lines.push(`违规 ${result.violations.length} 条（必须改完再提交）：`)
    result.violations.forEach((v, i) => lines.push(`  ${i + 1}. [${v.code}] ${v.where}\n     → ${v.message}`))
  } else {
    lines.push('违规 0 条')
  }
  if (result.warnings?.length) {
    lines.push(`提示 ${result.warnings.length} 条（不阻断）：`)
    result.warnings.forEach((w) => lines.push(`  - [${w.code}] ${w.where}：${w.message}`))
  }
  return lines.join('\n')
}

/** 解析 scriptJson：接受字符串或已经是对象 */
function parseScript(input) {
  if (input === undefined || input === null) return { error: '没有收到 script（scriptJson 为空）' }
  if (typeof input === 'object') return { value: input }
  const raw = String(input).trim()
  if (!raw) return { error: 'scriptJson 是空字符串' }
  try {
    return { value: JSON.parse(raw) }
  } catch (e) {
    return { error: `scriptJson 不是合法 JSON：${String(e?.message || e).slice(0, 200)}\n提示：先用 json 代码块包好，避免中文引号` }
  }
}

/* ── apply ─────────────────────────────────────────────────────── */

export function apply(ctx, entryConfig = {}) {
  /**
   * ⚠️ 2026-10-31 实测踩坑：DSH 传进来的第 2 个参数**不是普通配置对象**。
   *   表现为 `entryConfig.home` 是个对象 ⇒ `path.join()` 抛
   *   `The "path" argument must be of type string. Received an instance of Object`，
   *   doubao_status / doubao_style_lock 一调就挂，而且连 diag 日志都被同一个
   *   try/catch 吞掉，磁盘上什么都留不下（排查时等于盲人摸象）。
   *   ⇒ 配置一律按类型取：不是 string / number / boolean 就回落默认值，
   *     绝不把未知对象直接丢给 fs。
   */
  const pickString = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback)
  const pickNumber = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback)
  const pickBool = (v, fallback) => (typeof v === 'boolean' ? v : fallback)

  const cfg = () => ({
    home: pickString(entryConfig?.home, defaultHome()),
    project: pickString(entryConfig?.project, 'default'),
    segmentSeconds: pickNumber(entryConfig?.segmentSeconds, 10),
    minShotsPerSegment: pickNumber(entryConfig?.minShotsPerSegment, 3),
    minSegmentSeconds: pickNumber(entryConfig?.minSegmentSeconds, 5),
    maxSegmentSeconds: pickNumber(entryConfig?.maxSegmentSeconds, 40),
    hasMembership: pickBool(entryConfig?.hasMembership, false),
    defaultModel: pickString(entryConfig?.defaultModel, DEFAULT_MODEL),
    maxAttempts: pickNumber(entryConfig?.maxAttempts, 3),
    strict: pickBool(entryConfig?.strict, true),
    aspectRatio: pickString(entryConfig?.aspectRatio, '9:16'),
    styleBlockMode: pickString(entryConfig?.styleBlockMode, 'soft'),
    maxAutoRetries: pickNumber(entryConfig?.maxAutoRetries, 1),
    secondsPerLine: pickNumber(entryConfig?.secondsPerLine, 2.5),
    usableRatio: pickNumber(entryConfig?.usableRatio, 0.8),
    profile: String(entryConfig?.profile || 'general'),
    batchMaxSegments: pickNumber(entryConfig?.batchMaxSegments, 8),
    transport: String(entryConfig?.transport || 'auto'),
    calibrateFromSegment: pickNumber(entryConfig?.calibrateFromSegment, 5),
    dailyCallLimit: pickNumber(entryConfig?.dailyCallLimit, 30),
    minGapSec: pickNumber(entryConfig?.minGapSec, 60),
    maxGapSec: pickNumber(entryConfig?.maxGapSec, 180),
    genMinMinutes: pickNumber(entryConfig?.genMinMinutes, 1),
    genMaxMinutes: pickNumber(entryConfig?.genMaxMinutes, 10),
    mediaMinSide: pickNumber(entryConfig?.mediaMinSide, 512),
    mediaMinKBPerMP: typeof entryConfig?.mediaMinKBPerMP === 'number' ? entryConfig.mediaMinKBPerMP : 40,
  })

  // 装配留痕写死到系统临时目录：**不要**依赖 cfg().home —— 那段一坏，日志也跟着消失。
  try {
    appendFileSync(join(tmpdir(), 'doubao-video-apply.jsonl'), `${JSON.stringify({
      at: new Date().toISOString(),
      version: PKG.version,
      hasTools: typeof ctx?.tools?.register === 'function',
      keys: entryConfig && typeof entryConfig === 'object' ? Object.keys(entryConfig) : [],
      typeofHome: typeof entryConfig?.home,
      homePreview: (() => { try { return String(entryConfig?.home) } catch { return '<unstringable>' } })(),
      resolvedHome: cfg().home,
      schemastery: !!z,
      defineTool: defineTool?.name || 'local',
    })}\n`, 'utf8')
  } catch { /* 留痕失败不该挡住插件 */ }

  // 装配留痕：插件到底有没有被 DSH 装进来，看这一个文件就够了。
  // （DSH 没有专门的插件日志，装失败时常常只有一句 "did not activate"，排查全靠猜。）
  try {
    const diagDir = cfg().home
    mkdirSync(diagDir, { recursive: true })
    appendFileSync(
      join(diagDir, 'plugin.log'),
      `[${new Date().toISOString()}] apply ok · v${PKG.version} · tools=${typeof ctx?.tools?.register} · schemastery=${!!z} · defineTool=${defineTool?.name || 'local'}\n`,
      'utf8',
    )
  } catch { /* 留痕失败不该挡住插件 */ }

  /** 读项目（每次工具调用都重读，避免多轮之间状态过期） */
  const openProject = (slugRaw) => {
    const c = cfg()
    const slug = safeSlug(slugRaw || c.project)
    return { c, slug, project: loadProject(c.home, slug) }
  }

  /** 判定收尾：落盘 + 记历史 + 重试计数 */
  const settle = ({ c, slug, project }, gateId, result, summary) => {
    let attempt = 0
    if (result.ok) {
      resetAttempt(project, gateId)
    } else {
      attempt = bumpAttempt(project, gateId)
    }
    project.history = [...(project.history || []), {
      gate: gateId,
      ok: !!result.ok,
      attempt,
      summary: summary || '',
      at: new Date().toISOString(),
    }].slice(-200)
    saveProject(c.home, slug, project)
    recordHistory(c.home, slug, { gate: gateId, ok: result.ok, summary })

    if (!result.ok && attempt >= c.maxAttempts) {
      result.warnings = [...(result.warnings || []), {
        code: 'W_HUMAN_REQUIRED',
        where: 'attempts',
        message: `第 ${attempt} 次仍不通过：按第 7 节「一共制作三次」的口径已经到上限，第 ${attempt + 1} 次必须先经本人确认`,
      }]
    }
    return { attempt, maxAttempts: c.maxAttempts }
  }

  // 失败日志的目录：优先环境变量（测试/多 home），否则默认状态目录\n  const LOG_HOME = process.env.DOUBAO_HOME || defaultHome()
  const tool = (spec) => ctx.tools.register(defineTool({
    ...spec,
    output: spec.output || textOutput,
    async execute(args = {}) {
      const t0 = Date.now()
      let res
      try {
        res = safe(await spec.execute(args))
      } catch (e) {
        res = safe({
          ok: false,
          text: `❌ 工具执行出错：${String(e?.message || e)}\n（插件 ${PKG.version}；这多半是参数格式问题，检查 JSON 后用 doubao_status 看当前状态）`,
          code: 'E_THROWN',
        })
      }
      // 2026-11-07：失败也要留痕。以前只有 PASS 写日志，出问题时只能靠翻对话。
      try {
        const code = res?.code || (Array.isArray(res?.violations) ? res.violations.map((v) => v.code).join('+') : '')
        if (res && res.ok === false) {
          const slug = args.project ? String(args.project) : null
          if (slug) {
            const dir = join(LOG_HOME, 'projects')
            mkdirSync(dir, { recursive: true })
            const line = `[${new Date().toISOString()}] FAIL ${spec.name} ${slug} ${code || ''} `
              + `${String(res.text || '').replace(/\s+/g, ' ').slice(0, 160)}\n`
            appendFileSync(join(dir, `${slug}.log`), line, 'utf8')
          }
        }
      } catch { /* 日志失败绝不影响工具 */ }
      return res
    },
  }))

  /* ── 1. 总览 ──────────────────────────────────────────────── */

  tool({
    name: 'doubao_beat_grid',
    description: '节拍分析（0.1.7）：算 BPM、出节拍网格、给切点打分（卡点准不准用毫秒说话）。'
      + '传 cuts 就顺便算卡点评分；传 snap=true 返回吸附到节拍的切点。',
    parameters: {
      video: { type: 'string', description: '带音乐的成片或配乐文件' },
      cuts: { type: 'string', description: '切点秒数，逗号分隔（可选，如 3.0,7.5,11.2）' },
      snap: { type: 'boolean', description: '是否把切点吸附到最近节拍（默认 false）' },
    },
    async execute(args) {
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const r = detectBeats(args.video, { ffmpegPath: fp })
      if (!r.ok) return { ok: false, text: '❌ 节拍分析失败：' + r.reason, bpm: null }
      const cuts = String(args.cuts || '').split(/[,\uFF0C\s]+/).map(Number).filter((n) => Number.isFinite(n))
      const score = cuts.length ? beatScore(cuts, r.beats) : null
      const snappedPre = (cuts.length && args.snap) ? snapToBeats(cuts, r.beats) : null
      const scoreAfter = snappedPre ? beatScore(snappedPre, r.beats) : null
      const snapped = snappedPre
      const lines = [
        'BPM：' + r.bpm + (r.confident ? '（可信）' : '（周期不明显，别硬卡）'),
        '节拍：' + r.beats.length + ' 个，第一拍 ' + (r.firstBeat ?? '-') + 's，每拍 ' + r.periodSec + 's',
        r.beats.slice(0, 12).map((b) => b + 's').join(' ') + (r.beats.length > 12 ? ' …' : ''),
      ]
      if (score) {
        lines.push('', '卡点评分（吸附前）：偏差中位数 ' + score.medianMs + 'ms（' + (score.verdict === 'good' ? '合格' : score.verdict === 'ok' ? '勉强' : '没卡上') + '）')
      }
      if (snapped) lines.push('吸附后切点：' + snapped.join(', '))
      return { ok: true, bpm: r.bpm, beats: r.beats, confident: r.confident, score, snapped,
        text: '🥁 ' + lines.join('\n') }
    },
  }),

  tool({
    name: 'doubao_clip_recipe',
    description: '剪辑手法库（0.1.7）：12 个手法各自的参数模板 + 前置条件 + 别用在哪。传手法名返回可照抄的参数。',
    parameters: {
      name: { type: 'string', description: '手法名（不填就列出全部）' },
    },
    async execute(args) {
      const R = {
        '卡点': { 前置: 'doubao_beat_grid 拿到 bpm', 做法: '切点落在节拍上；副歌每拍一切，主歌每 2-4 拍一切', 参数: 'cuts 用 snap=true 吸附', 别用: '纪录片/慢节奏叙事' },
        '变速ramp': { 前置: '同源素材', 做法: '同一段切 3 份，0.5×→1×→2×，每段≥8帧', 参数: '[{speed:0.5},{speed:1},{speed:2}]', 别用: '口播镜头（会变声）' },
        '匹配剪辑': { 前置: '首尾帧衔接', 做法: '前后镜头形状/动作对齐，让观众错觉连贯', 参数: '相邻段 动作 写成接续', 别用: '场景跳跃' },
        '遮挡转场': { 前置: '有遮挡物入画', 做法: '手/门/屏幕挡住画面瞬间切', 参数: 'transition=wipeleft', 别用: '空镜' },
        '甩镜': { 前置: '运镜写 pan', 做法: '快速横摇接下一镜，用运动糊过去', 参数: 'transition=slideleft + 短段(1-2s)', 别用: '对话戏' },
        '定格+音效': { 前置: '动作顶点', 做法: '停在顶点 0.3s 再接下一镜', 参数: 'speed≈0.05 的短段 + 音效', 别用: '连续舞蹈' },
        '三连切': { 前置: '3 个同主题镜头', 做法: '三个 0.5s 快切', 参数: 'cuts 三段各 0.5s', 别用: '10 秒以上长片' },
        '变装换装': { 前置: '两段同机位', 做法: '甩镜同帧换衣', 参数: '同 sceneRef + 不同 outfit', 别用: '不同景别' },
        '屏幕内嵌': { 前置: '需要合成', 做法: '人从屏幕里冒出来', 参数: '0.1.9 才有 overlay', 别用: '—' },
        '倒放': { 前置: '动作可逆', 做法: '动作反着来', 参数: 'clip.reverse=true', 别用: '有台词的镜头' },
        '分屏': { 前置: '两条素材', 做法: '左右同时发生', 参数: '0.1.9 才有 hstack', 别用: '竖屏 9:16' },
        '视线匹配': { 前置: '视线约束已写进提示词', 做法: 'A 看的方向接 B 看回来', 参数: '两句台词分两段', 别用: '单人独白' },
      }
      const key = String(args.name || '').trim()
      if (!key) {
        return { ok: true, techniques: Object.keys(R),
          text: '🎬 12 个手法：\n' + Object.entries(R).map(([k, v]) => '  ' + k + ' — ' + v.做法).join('\n')
            + '\n\n传 name 看某个手法的参数模板。' }
      }
      const hit = R[key]
      if (!hit) return { ok: false, text: '❌ 没有「' + key + '」这个手法。可选：' + Object.keys(R).join('、') }
      return { ok: true, recipe: hit,
        text: '🎬 ' + key + '\n前置：' + hit.前置 + '\n做法：' + hit.做法 + '\n参数：' + hit.参数 + '\n别用：' + hit.别用 }
    },
  }),
  tool({
    name: 'doubao_delivery',
    description: '交付中心（多通道适配）：列出本项目的全部产物（分段/成片/字幕版），并按当前通道给出怎么交出去。'
      + '支持 local（本机）/ bridge（旧桥，老用户）/ official（腾讯官方机器人）。不装桥也能用。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      transport: { type: 'string', description: '通道：auto（默认）/ local / bridge / official' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const cfg = { transport: String(args.transport || c.transport || 'auto') }
      const tr = currentTransport(cfg)

      // 收集产物：项目登记的片段 + clips 目录里属于本项目的文件
      const files = []
      const clips = project.clips || {}
      for (const k of Object.keys(clips).sort((a, b) => Number(a) - Number(b))) {
        const cl = clips[k]
        if (cl?.file && existsSync(cl.file)) {
          files.push({ label: `第 ${k} 段`, path: cl.file, sizeKB: Math.round(statSync(cl.file).size / 1024) })
        }
      }
      try {
        const dir = join(c.home, 'clips')
        for (const f of readdirSync(dir)) {
          if (!f.startsWith(slug)) continue
          if (!/\.(mp4|srt|png)$/i.test(f)) continue
          if (files.some((x) => x.path.endsWith(f))) continue
          const p = join(dir, f)
          files.push({ label: f.replace(slug + '-', ''), path: p, sizeKB: Math.round(statSync(p).size / 1024) })
        }
      } catch { /* 没有 clips 目录 */ }

      const plan = deliveryPlan({ files, transport: tr })
      recordHistory(c.home, slug, { gate: 'G12-delivery', ok: true, summary: tr.id + ' · ' + files.length + ' 个文件' })
      return {
        ok: true,
        transport: tr.id,
        files,
        text: plan.text + '\n\n当前可用通道：' + Object.values(TRANSPORTS).map((x) => x.id).join(' / ')
          + '（配置里改 transport 可切换）',
      }
    },
  }),
  tool({
    name: 'doubao_selfcheck',
    description: '一键自检：ffmpeg / ffprobe / Python+ASR / 浏览器连通 / 页面指纹 / 素材目录 / 白名单。'
      + '装完插件、或片子跑不通时先跑它，比逐个工具试快。',
    parameters: {
      cdpUrl: { type: 'string', description: 'CDP 地址（可选）' },
    },
    async execute(args) {
      const rows = []
      const add = (name, ok, detail) => rows.push({ name, ok, detail })

      // 1. ffmpeg / ffprobe
      try {
        const f = await ffmpegApi()
        const v = f.version()
        add('ffmpeg', !!v.ok, v.ok ? String(v.version || '').split(' ')[0]
          : '找不到 —— 三条路任选：① 设 FFMPEG_PATH 环境变量后重启 DSH；'
            + '② 复制到 ~/.dsh/tools/ffmpeg/bin/；③ 加进系统 PATH')
        const hasX = typeof f.hasFilter === 'function' ? f.hasFilter('xfade') : false
        add('ffmpeg 转场能力', hasX, hasX ? 'xfade 可用（转场没问题）' : '缺 xfade（<4.3）：transition 只能设 none，其余功能不受影响')
        const fb = typeof f.findFfprobe === 'function' ? f.findFfprobe() : null
        add('ffprobe', !!fb, fb || '找不到（取帧/时长会退化）')
      } catch (e) { add('ffmpeg', false, String(e.message)) }

      // 2. Python + faster-whisper（ASR 字幕）
      try {
        const py = typeof findPython === 'function' ? findPython() : null
        add('Python（ASR 字幕）', !!py, py || '没装 → 字幕只能按脚本时间轴排，走了 ASR 也不行')
      } catch { add('Python（ASR 字幕）', false, '检测失败') }

      // 3. 浏览器 + 页面指纹
      try {
        const gen = await genProvider(args)
        const st = await gen.status()
        add('浏览器连通', st?.ok !== false, st?.url ? String(st.url).slice(0, 60) : '连不上')
        // 首页（没进会话）时上传口本来就不存在 —— 这不算"改版"，只提示
        const onHome = /doubao\.com\/chat\/?$/.test(String(st?.url || ''))
        add('页面指纹', st?.fingerprintOk !== false || onHome, st?.fingerprintOk === false && !onHome
          ? `缺 ${(st.missing || []).map((m) => m.label).join('、')}` : '输入框/上传口都在')
      } catch (e) { add('浏览器连通', false, String(e.message).slice(0, 80)) }

      // 4. 素材目录
      try {
        // 2026-11-12 修复同学：原来写的是 c.home，但这个作用域里没有 c（selfcheck 一跑就 ReferenceError）
        const ad = join(cfg().home, 'assets')
        mkdirSync(ad, { recursive: true })
        add('素材目录可写', true, ad)
      } catch (e) { add('素材目录可写', false, String(e.message)) }

      // 5. 后端类型
      try { add('生成后端', true, providerKind()) } catch { add('生成后端', false, '未知') }

      const bad = rows.filter((r) => !r.ok)
      const mk = (r) => (r.ok ? '✅' : '❌') + ' ' + r.name + ' — ' + r.detail
      return {
        ok: bad.length === 0,
        rows,
        text: (bad.length ? '⚠️ 自检：' + bad.length + ' 项不合格\n\n' : '✅ 自检全过\n\n')
          + rows.map(mk).join('\n')
          + (bad.length ? '\n\n先修 ❌ 的那几项，再跑片子。' : '\n\n可以开跑。'),
      }
    },
  }),
  tool({
    name: 'doubao_status',
    description: '看当前视频项目的进度：风格锁有没有、脚本过没过、角色/场景登记了几张、片段到第几段、哪道闸门被打回几次。\n'
      + '每次开新会话、或不确定下一步做什么时先跑它。',
    parameters: {
      project: { type: 'string', description: '项目名（不填用设置里的 default）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segs = project.script?.segments || []
      const shots = segs.reduce((n, s) => n + (s.shots?.length || 0), 0)
      const entities = project.script ? collectEntities(project.script) : { roles: [], scenes: [] }
      const missingRoles = entities.roles.filter((n) => !project.roles[n])
      const missingScenes = entities.scenes.filter((n) => !project.scenes[n])
      const clipSegs = Object.keys(project.clips).map(Number).sort((a, b) => a - b)
      const attempts = Object.entries(project.attempts || {}).filter(([, n]) => n > 0)
      // 开机自检：用户报错里最多的就是"缺东西"，先摆出来
      const pre = [`Node ${process.version}`]
      try {
        const fx = await ffmpegApi()
        pre.push(fx.version().ok ? 'ffmpeg ✅' : 'ffmpeg ❌ 未找到（取帧/混音/字幕/拼接 不可用）')
      } catch { pre.push('ffmpeg ❌ 检测失败') }
      try {
        const pw = await loadFromProfile('playwright')
        pre.push(pw ? 'Playwright ✅' : 'Playwright ❌ 未找到（浏览器五个工具不可用）')
      } catch { pre.push('Playwright ❌ 未找到（浏览器五个工具不可用）') }


      const lines = [`📽 项目「${slug}」`, `状态目录：${c.home}`, `环境：${pre.join(' · ')}`, '']
      // 风控状态（当天用量 / 自设上限）
      try {
        const g = readGuard(c.home)
        lines.push(`风控：今天已发 ${g.count}/${c.dailyCallLimit || '不限'} 次 · 间隔 ${c.minGapSec}–${c.maxGapSec}s`)
      } catch { /* 读不到不阻断 */ }

      // 当前生成后端（mock 会返回假成片，必须显眼）
      try {
        const pk = providerKind()
        lines.push(pk === 'mock'
          ? '后端：⚠️ mock（假数据！不会真的生成视频）'
          : `后端：${pk}（网页端）`)
      } catch { /* 探测失败不阻断 */ }

      const authTxt = project.auth && project.auth.grantedAt
        ? `已授权（${new Date(project.auth.grantedAt).toLocaleString('zh-CN')}，后续段落免确认）`
        : '未授权（第一段生成前需本人说一次「确定生成视频」）'
      lines.push(`授权：${authTxt}`)
      // 2026-11-04：ASR 字幕依赖 python + faster-whisper。
      // 没装不是错误 —— 出片不需要它，只是没有"按原声"的字幕。这里提前说清楚。
      try {
        const py = findPython(cfg())
        lines.push(py
          ? '字幕能力：✅ ASR 可用（按原声切岛出字幕）'
          : '字幕能力：⚠️ 未装 Python+faster-whisper —— 出片不受影响，但没有 ASR 字幕（pip install faster-whisper）')
      } catch { /* 检测失败不阻断状态面板 */ }
      lines.push(`风格锁：${project.styleLock ? `${project.styleLock.id} · ${project.styleLock.artStyle}` : '❌ 未锁定（第 0 步）'}`)
      lines.push(`脚本：${project.script ? `已通过 · ${segs.length} 段 / ${shots} 分镜` : '❌ 未提交'}`)
      lines.push(`角色：${Object.keys(project.roles).length} 张${missingRoles.length ? `（还差：${missingRoles.join('、')}）` : ''}`)
      lines.push(`场景：${Object.keys(project.scenes).length} 张${missingScenes.length ? `（还差：${missingScenes.join('、')}）` : ''}`)
      lines.push(`片段：${clipSegs.length ? clipSegs.map((n) => `第${n}段`).join(' ') : '无'}`)
      if (clipSegs.length) lines.push(`剪辑顺序：${clipSegs.join(' → ')}`)

      // 待生成 / 待确认
      const pendings = Object.entries(project.pending || {})
        .filter(([, p]) => p && !project.clips[p.segment])
        .map(([k, p]) => ({ segment: Number(k), audited: !!p.auditHash, approved: !!p.approvedAt, sent: !!p.confirmedAt }))
      if (pendings.length) {
        lines.push('待生成：')
        pendings.forEach((p) => lines.push(`  - 第 ${p.segment} 段：${p.sent
          ? `已发送，生成中（正常 ${c.genMinMinutes}–${c.genMaxMinutes} 分钟）`
          : p.approved ? '已确认待发送 ⏸（还没真发出去）'
            : p.audited ? '已审计，⏸ 等待本人确认「确定生成视频」' : '⏸ 待审计（上传图 + 补 @ 后跑 doubao_prompt_audit）'}`))
      }
      // 断点续跑（2026-11-04）：重启/崩溃后，一眼看出该从哪继续。
      const sentSegs = pendings.filter((p) => p.sent)
      const auditedSegs = pendings.filter((p) => p.audited && !p.sent)
      if (sentSegs.length) {
        lines.push('', `断点：第 ${sentSegs.map((p) => p.segment).join('、')} 段已发送、还没登记成片`)
        lines.push(`  下一步：doubao_browser_capture（抓第 ${sentSegs[0].segment} 段）→ doubao_clip_register`)
      }
      if (auditedSegs.length) {
        lines.push(`  排队：第 ${auditedSegs.map((p) => p.segment).join('、')} 段已审计，等前一段出片`)
      }

      if (attempts.length) {
        lines.push('', '被打回过的闸门：')
        attempts.forEach(([gate, n]) => lines.push(`  - ${gate}: ${n} 次${n >= c.maxAttempts ? '（已到上限，需本人确认）' : ''}`))
      }

      // 下一步建议
      let next = ''
      if (!project.styleLock) next = '先 doubao_style_lock 锁定全片风格（第 0 步，必须在写脚本之前）'
      else if (!project.script) next = '用第 1 节提示词让豆包出脚本 → doubao_script_submit 提交'
      else if (missingRoles.length) next = `补角色参考图：doubao_role_register（还差 ${missingRoles.join('、')}）`
      else if (missingScenes.length) next = `补场景卡：doubao_scene_register（还差 ${missingScenes.join('、')}）`
      else if (pendings.some((p) => p.confirmed)) next = `第 ${pendings.find((p) => p.confirmed).segment} 段生成中：出片后取 10 秒处尾帧 → doubao_clip_register`
      else if (pendings.some((p) => p.audited)) next = `第 ${pendings.find((p) => p.audited).segment} 段已审计，等本人回「确定生成视频」→ doubao_generate_confirm`
      else if (pendings.length) next = `第 ${pendings[0].segment} 段：先上传图 + 补 @，再跑 doubao_prompt_audit（否则确认会被拒）`
      else if (clipSegs.length < segs.length) next = `第 ${clipSegs.length + 1} 段：doubao_shot_check 拿提示词 → 本人确认 → 生成 → doubao_clip_register`
      else next = '全部片段已登记，可以进后期（配音/字幕/拼接）'

      lines.push('', `👉 下一步：${next}`)

      return {
        ok: true,
        text: lines.join('\n'),
        project: slug,
        styleLock: project.styleLock,
        script: project.script ? { segments: segs.length, shots } : null,
        roles: Object.keys(project.roles),
        scenes: Object.keys(project.scenes),
        clips: clipSegs,
        next,
      }
    },
  })

  /* ── 2. 风格锁 ────────────────────────────────────────────── */

  tool({
    name: 'doubao_style_lock',
    description: '锁定全片美术基准（风格/色调/材质/镜头语言/禁止项）。**必须在写脚本之前调用** —— 原文档把「视频风格确定」放在第 6 节，'
      + '但第 1 节的提示词就要求"每一段统一风格、统一色调"，不先锁死这条就是空话。锁定后脚本、角色卡、场景卡都只能引用它。',
    parameters: {
      artStyle: { type: 'string', description: '美术风格，例如「3D 动漫（非写实）」「东方玄幻写实」' },
      palette: { type: 'string', description: '色调/色温，例如「冷调冰雪质感，低饱和度」' },
      material: { type: 'string', description: '材质渲染，例如「PBR 次世代材质，无夸张光效」' },
      lens: { type: 'string', description: '镜头语言，例如「固定机位为主，不炫技推拉」' },
      forbidden: { type: 'string', description: '禁止项，逗号分隔，例如「真人质感,字幕水印,夸张光效」' },
      characterScale: { type: 'string', description: '人物占画幅比例，例如「全身约 90% 画面高」「中景约 1/2 画面高，头顶留白 10%」；填了会自动加防变形约束' },
      framing: { type: 'string', description: '构图要求，例如「人物居中偏左，视线朝向屏幕右侧」' },
      aspectRatio: { type: 'string', description: '画幅：9:16（默认竖屏）/ 16:9（横屏）/ 1:1（方形）' },
      profile: { type: 'string', description: '片型预设：general（默认）/ dance（跳舞，每段 1 分镜+连续运动）/ manju（漫剧，多分镜+台词按配音算）' },
      antiDeform: { type: 'boolean', description: '是否追加强制防变形约束（默认 true，仅在填了 characterScale 时生效）' },
      force: { type: 'boolean', description: '已经锁过还想改，传 true（会作废已通过的脚本与片段）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)

      if (project.styleLock && !args.force) {
        return {
          ok: false,
          text: `⚠️ 这个项目已经锁过风格了：${project.styleLock.id} · ${project.styleLock.artStyle}\n`
            + `全片只能有一处风格定义。真要改，传 force=true —— 但已通过的脚本和已生成的片段都会作废。`,
          styleLock: project.styleLock,
        }
      }

      const artStyle = String(args.artStyle || '').trim()
      const palette = String(args.palette || '').trim()
      const material = String(args.material || '').trim()
      const lens = String(args.lens || '').trim()
      const forbidden = String(args.forbidden || '')
        .split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)

      const violations = []
      if (artStyle.length < 2) violations.push({ code: 'E_STYLE_ART', where: 'artStyle', message: '必须写美术风格（3D 动漫 / 写实 / 水墨…），这是后面所有提示词的唯一基准' })
      if (palette.length < 2) violations.push({ code: 'E_STYLE_PALETTE', where: 'palette', message: '必须写色调与色温，否则每段生成出来不是一个片子' })
      if (violations.length) {
        const result = { ok: false, violations, warnings: [] }
        settle({ c, slug, project }, 'G0-style', result, 'style lock missing fields')
        return { ok: false, text: formatVerdict('G0 风格锁', result) }
      }

      const lock = {
        id: 'SL-1',
        artStyle, palette, material, lens, forbidden,
        aspectRatio: String(args.aspectRatio || c.aspectRatio || '9:16'),
        profile: String(args.profile || c.profile || 'general'),
        // 2026-11-04：人物比例 / 构图 / 自定义字段 / 强度，都要落进锁里，
        // 否则 style_lock 收了参数却没保存，提示词里也就没有。
        characterScale: String(args.characterScale || '').trim() || null,
        framing: String(args.framing || '').trim() || null,
        title: String(args.title || '').trim() || null,
        antiDeform: args.antiDeform === false ? false : true,
        extra: (args.extra && typeof args.extra === 'object') ? args.extra : null,
        custom: String(args.custom || '').trim() || null,
        lockedAt: new Date().toISOString(),
      }
      project.styleLock = lock
      if (args.force) {
        // 改了风格，下游全部作废：宁可重做，也不要交出前后两个片子
        project.script = null
        project.clips = {}
      }
      resetAttempt(project, 'G0-style')
      const result = { ok: true, violations: [], warnings: [] }
      settle({ c, slug, project }, 'G0-style', result, `${artStyle} / ${palette}`)

      const block = [
        `风格：${artStyle}`,
        `色调：${palette}`,
        material ? `材质：${material}` : null,
        lens ? `镜头：${lens}` : null,
        forbidden.length ? `禁止：${forbidden.join('、')}` : null,
      ].filter(Boolean).join('\n')

      return {
        ok: true,
        text: `✅ 风格已锁定（${lock.id}）\n\n${block}\n\n画幅：${lock.aspectRatio}\n\n`
          + '接下来：角色卡、场景卡、每一段脚本都必须原样引用这段文字，一个字都不许改写。',
        styleLock: lock,
      }
    },
  })

  /* ── 3. 脚本 ──────────────────────────────────────────────── */

  tool({
    name: 'doubao_script_submit',
    description: '提交第 1 节产出的分镜脚本并做机器校验：每段 5–40 秒（默认按模型上限，常见 8–10 秒）、每段 ≥3 个分镜（dance 预设可 1 个）、每个分镜 12 个字段写满、'
      + '不许留「例如/XXX/【】」占位、表情细节 ≠ 感情细节、有台词就不许再铺旁白、相邻两段不许逐字重复。\n'
      + '⚠️ 提交的是**豆包照着第 1 节提示词产出的成稿**，不是让本工具替你写。',
    parameters: {
      scriptJson: { type: 'string', description: '脚本 JSON 字符串：{ segments:[{ index, durationSeconds, styleRef, shots:[{景别,运镜,主角,动作,台词,旁白,内心旁白,表情细节,感情细节,音效,光影,场景}] }] }' },
      project: { type: 'string', description: '项目名' },
      replace: { type: 'boolean', description: '已有通过稿时是否覆盖' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)

      // G0 必须先过：没有风格锁，第 1 节的「每一段统一风格、统一色调」就是一句空话，
      // 到第 4 节才发现风格对不上时，脚本已经白写了。
      if (!project.styleLock) {
        const result = {
          ok: false,
          violations: [{
            code: 'E_NO_STYLE_LOCK',
            where: 'styleLock',
            message: '还没锁定全片风格：先 doubao_style_lock（artStyle / palette 至少这两项），再交脚本',
          }],
          warnings: [],
        }
        const { attempt } = settle({ c, slug, project }, 'G1-script', result, 'no style lock')
        return { ok: false, text: formatVerdict('G1 脚本', result, `第 ${attempt}/${c.maxAttempts} 次`), attempts: attempt }
      }

      if (project.script && !args.replace) {
        return {
          ok: false,
          text: `⚠️ 这个项目已经有通过校验的脚本了（${project.script.segments?.length || 0} 段）。\n`
            + '要重交传 replace=true。',
        }
      }

      const parsed = parseScript(args.scriptJson)
      if (parsed.error) {
        return { ok: false, text: `❌ 脚本没读懂：${parsed.error}` }
      }

      const script = parsed.value
      const result = checkScript(script, {
        segmentSeconds: c.segmentSeconds,
        minSegmentSeconds: c.minSegmentSeconds,
        maxSegmentSeconds: c.maxSegmentSeconds,
        minShotsPerSegment: c.profile === 'dance' ? 1 : (c.profile === 'manju' ? 3 : c.minShotsPerSegment),
        audioPlan: c.profile === 'manju' ? 'dub' : 'original',
        secondsPerLine: c.secondsPerLine,
        usableRatio: c.usableRatio,
        styleLockId: project.styleLock?.id || null,
      })

      // 模型维度：段长不能超过该模型单条上限；换模型/会员门槛也在这里拦
      const modelName = project.model?.name || c.defaultModel
      ;(script.segments || []).forEach((seg, i) => {
        const mr = checkModel(modelName, {
          hasMembership: c.hasMembership,
          durationSeconds: seg.durationSeconds,
          approved: !!project.model?.approved,
        })
        mr.violations.forEach((v) => result.violations.push({ ...v, where: `segments[${i}].${v.where}` }))
      })
      result.ok = result.violations.length === 0

      const { attempt } = settle({ c, slug, project }, 'G1-script', result, `${result.counts.segments} 段 / ${result.counts.shots} 分镜`)

      if (!result.ok) {
        return {
          ok: false,
          text: formatVerdict('G1 脚本', result, `统计：${result.counts.segments} 段 / ${result.counts.shots} 分镜 · 第 ${attempt}/${c.maxAttempts} 次`)
            + '\n\n打回后不要自己重写，把上面每条违规交给豆包按第 1 节提示词重做这一段。',
          attempts: attempt,
        }
      }

      const entities = collectEntities(script)
      project.script = {
        id: `SC-${Date.now()}`,
        approvedAt: new Date().toISOString(),
        segments: script.segments,
        entities,
      }
      saveProject(c.home, slug, project)

      const missingRoles = entities.roles.filter((n) => !project.roles[n])
      const missingScenes = entities.scenes.filter((n) => !project.scenes[n])

      return {
        ok: true,
        text: `✅ 脚本通过（${result.counts.segments} 段 / ${result.counts.shots} 分镜）\n`
          + `出场角色：${entities.roles.join('、') || '（无）'}\n`
          + `场景：${entities.scenes.join('、') || '（无）'}\n\n`
          + `下一步：\n`
          + (missingRoles.length ? `  1. 给这些角色出参考图：${missingRoles.join('、')} → doubao_role_register\n` : '')
          + (missingScenes.length ? `  2. 给这些场景出场景卡：${missingScenes.join('、')} → doubao_scene_register\n` : '')
          + '  记牢：角色卡分两种 —— 设定卡（杂志排版，给人看）和参考图（白底单人，给模型看），视频只用后者。'
          + ((result.warnings || []).length
            ? '\n\n⚠️ ' + result.warnings.length + ' 条提醒：\n' + result.warnings.map((w) => '  · [' + w.code + '] ' + String(w.message || '').slice(0, 140)).join('\n')
            : ''),
        entities,
        attempts: attempt,
        // 2026-11-12：warnings 必须带出去 —— 否则"对话只写一个角色""动作写成分解式"
        // 这些提醒等于没加（前端/agent 只读返回体）。
        warnings: result.warnings || [],
        textWarnings: (result.warnings || []).length
          ? '\n\n⚠️ ' + (result.warnings || []).length + ' 条提醒：\n'
            + (result.warnings || []).map((w) => '  · [' + w.code + '] ' + String(w.message || '').slice(0, 120)).join('\n')
          : '',
      }
    },
  })

  /* ── 4. 角色卡 ────────────────────────────────────────────── */

  tool({
    name: 'doubao_asset_prompt',
    description: '出素材提示词：三视图 / 干净参考图 / 场景空镜，三套专业模板（版式、光线、镜头、材质、禁止项都写全），'
      + 'agent 只填角色外貌服装或场景信息，别自己编短提示词。返回可直接喂给 doubao_image_batch 的原文。',
    parameters: {
      kind: { type: 'string', description: 'role（三视图设定卡）/ ref（干净参考图）/ scene（场景空镜）' },
      name: { type: 'string', description: '角色名或场景名' },
      appearance: { type: 'string', description: '角色外貌：年龄/发型发色/五官/体型（kind=role 或 ref 时必填）' },
      outfit: { type: 'string', description: '服装（来自脚本设定）' },
      timeOfDay: { type: 'string', description: '场景时间，如 傍晚 / 雨夜（kind=scene）' },
      weather: { type: 'string', description: '空气感：薄雾/细雨/晚霞（kind=scene）' },
      style: { type: 'string', description: '画风（不填就沿用风格锁）' },
      project: { type: 'string', description: '项目名（用于取风格锁）' },
    },
    async execute(args) {
      const { project } = openProject(args.project)
      const style = String(args.style || '').trim()
        || [project.styleLock?.artStyle, project.styleLock?.palette].filter(Boolean).join('，')
      const prompt = assetPrompt(args.kind, {
        name: args.name, appearance: args.appearance, outfit: args.outfit,
        timeOfDay: args.timeOfDay, weather: args.weather, style,
      })
      const kind = String(args.kind || '').toLowerCase()
      const tip = kind === 'role' ? '这张是设定卡，只能存档给人看，绝对不能当 reference 用（新版式会被模型当成画面内容）。'
        : (kind === 'ref' ? '这张才是给模型用的 reference：白底、单人、全身，配合 role_register 的 cardRef 字段。'
          : '场景图必须没有人，否则角色会跟场景里的人混脸。')
      return {
        ok: true,
        prompt,
        text: '🎨 ' + String(args.name || '') + ' 的' + (kind === 'scene' ? '场景图' : (kind === 'ref' ? '参考图' : '三视图')) + '提示词：\n\n'
          + prompt + '\n\n' + tip,
      }
    },
  }),
  tool({
    name: 'doubao_role_register',
    description: '登记一个角色。**三视图设定卡 + 干净参考图两件都要**，并且必须写生成来源。'
      + '同时做体量体检：文件不存在、尺寸太小、像纯色占位图（KB/百万像素过低）都会被拒 —— '
      + '2026-10-31 就是一张 13KB 的占位符混进来，豆包照着它生成了整条片子的脸。',
    parameters: {
      name: { type: 'string', description: '角色名，与脚本「主角」字段一字不差' },
      cardRef: { type: 'string', description: '干净参考图路径（白底单人无文字）；填了它才允许当 reference 用' },
      cardImage: { type: 'string', description: '三视图设定卡路径（正面/侧面/背面全身，png/jpg/webp）' },
      reference: { type: 'string', description: '干净参考图路径（白底/单人/无文字；文件名叫什么，@ 就写什么）' },
      external: { type: 'boolean', description: '这张图来自外部（抖音/手拍/素材站），不是豆包生成：传 true 并让本人确认' },
      source: { type: 'string', description: '生成来源：豆包对话链接 / 生成时间 / 用的哪版提示词（必填，没有溯源不收）' },
      appearance: { type: 'string', description: '外貌：年龄/发型发色/五官/体型' },
      outfit: { type: 'string', description: '服装：必须来自脚本设定' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      // 外部图必须本人确认（2026-11-19）：否则等于允许 agent 随手抓张图冒充角色卡
      if (args.external === true && !/确定用外部图/.test(String(args.confirmText || ''))) {
        return {
          ok: false,
          text: '⛔ 外部图要本人确认：confirmText 里写「确定用外部图」，并在 source 里写清来源（抖音链接/拍摄说明/素材站）。',
        }
      }
      const scriptRoles = project.script?.entities?.roles || []

      const role = {
        name: String(args.name || '').trim(),
        cardImage: String(args.cardImage || '').trim(),
        reference: String(args.reference || args.file || '').trim(),
        source: String(args.source || '').trim(),
        external: !!args.external,
        appearance: String(args.appearance || '').trim(),
        outfit: String(args.outfit || '').trim(),
        kind: 'reference',
      }

      const result = checkRole(role, { scriptRoles })

      // 体量体检：文件在不在、尺寸、以及"是不是纯色占位图"
      for (const [label, p] of [['三视图设定卡', role.cardImage], ['参考图', role.reference]]) {
        if (!p) continue
        const m = checkImage(p, { label, minSide: c.mediaMinSide, minKBPerMP: c.mediaMinKBPerMP })
        result.violations.push(...m.violations)
        if (m.info) (result.infos ||= {})[label] = m.info
      }
      result.ok = result.violations.length === 0

      const { attempt } = settle({ c, slug, project }, 'G2-role', result, role.name)

      if (!result.ok) {
        return { ok: false, text: formatVerdict(`G2 角色卡 · ${role.name || '(未命名)'}`, result, `第 ${attempt}/${c.maxAttempts} 次`), attempts: attempt }
      }

      project.roles[role.name] = { ...role, at: new Date().toISOString() }
      saveProject(c.home, slug, project)

      const token = role.reference.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
      return {
        ok: true,
        text: `✅ 角色「${role.name}」已登记\n`
          + `三视图：${role.cardImage}\n`
          + `参考图：${role.reference}\n`
          + `来源：${role.source}\n\n`
          + `引用时写：@${token}=${role.name}（对应人物角色卡）`,
        role,
        mention: `@${token}=${role.name}（对应人物角色卡）`,
      }
    },
  })

  /* ── 5. 场景 ──────────────────────────────────────────────── */

  tool({
    name: 'doubao_scene_register',
    description: '登记一张场景卡。硬性校验：场景名里不能带景别（土屋中景 ✗ / 土屋 ✓）；场景卡里不许有人物。'
      + '同一场景不同景别复用同一张卡，不要再生成一次。',
    parameters: {
      name: { type: 'string', description: '场景名，只写地点（土屋 / 赵府后门）' },
      file: { type: 'string', description: '场景图本地路径（png/jpg/webp）' },
      source: { type: 'string', description: '生成来源：豆包对话链接 / 生成时间 / 用的哪版提示词（必填）' },
      characters: { type: 'string', description: '画面里的人物，应为空；有的话逗号分隔（会被拒）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const scriptScenes = project.script?.entities?.scenes || []
      const characters = String(args.characters || '').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)

      const scene = {
        name: String(args.name || '').trim(),
        file: String(args.file || '').trim(),
        source: String(args.source || '').trim(),
        characters,
      }

      const result = checkScene(scene, { scriptScenes })
      if (scene.file) {
        const m = checkImage(scene.file, { label: '场景图', minSide: c.mediaMinSide, minKBPerMP: c.mediaMinKBPerMP })
        result.violations.push(...m.violations)
        if (m.info) result.info = m.info
      }
      result.ok = result.violations.length === 0

      const { attempt } = settle({ c, slug, project }, 'G3-scene', result, scene.name)

      if (!result.ok) {
        return { ok: false, text: formatVerdict(`G3 场景卡 · ${scene.name || '(未命名)'}`, result, `第 ${attempt}/${c.maxAttempts} 次`), attempts: attempt }
      }

      project.scenes[scene.name] = { ...scene, at: new Date().toISOString() }
      saveProject(c.home, slug, project)

      const token = scene.file.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
      return {
        ok: true,
        text: `✅ 场景「${scene.name}」已登记\n来源：${scene.source}\n引用时写：@${token}=${scene.name}（对应场景图片）`,
        scene,
        mention: `@${token}=${scene.name}（对应场景图片）`,
      }
    },
  })

  /* ── 6. 生成前检查 ────────────────────────────────────────── */

  tool({
    name: 'doubao_shot_check',
    description: '生成某一段之前的闸门：检查风格锁、该镜头的角色参考图、场景卡、以及上一段尾帧是否齐；通过后**直接吐出可以粘进豆包的完整提示词**'
      + '（@ 引用 + 12 字段 + 首帧衔接块）。这是第 4 节唯一该走的入口。',
    parameters: {
      segment: { type: 'number', description: '第几段（从 1 开始）' },
      shotIndex: { type: 'number', description: '段内第几个分镜（从 0 开始，默认 0）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segIndex = Math.max(1, Number(args.segment) || 1)
      const shotIndex = Math.max(0, Number(args.shotIndex) || 0)

      if (!project.script) {
        return { ok: false, text: '❌ 还没有通过校验的脚本：先 doubao_script_submit（第 1 节）。' }
      }
      // 脚本可见闸（0.1.6）：人没看过脚本，不许往下走
      if (!project.scriptReviewedAt && process.env.DOUBAO_SKIP_SCRIPT_REVIEW !== '1') {
        return {
          ok: false,
          text: '⛔ 脚本还没给本人看过。先跑 doubao_script_review（它会输出完整脚本原文），'
            + '本人回一句「看过，可以」再继续。',
        }
      }

      const seg = project.script.segments?.[segIndex - 1]
      if (!seg) {
        return { ok: false, text: `❌ 脚本里没有第 ${segIndex} 段（一共 ${project.script.segments?.length || 0} 段）` }
      }
      const shot = seg.shots?.[shotIndex]
      if (!shot) {
        return { ok: false, text: `❌ 第 ${segIndex} 段没有第 ${shotIndex} 个分镜（这段有 ${seg.shots?.length || 0} 个）` }
      }

      const result = checkVideo(shot, {
        styleLock: project.styleLock,
        roles: toMap(project.roles),
        scenes: toMap(project.scenes),
        clips: project.clips,
        segIndex,
      })
      const { attempt } = settle({ c, slug, project }, 'G4-video', result, `seg${segIndex}.shot${shotIndex}`)

      // 校验通过 = 可以生成，但**还不能生成**：等本人确认。这里只记一个待确认记录，
      // 计时从确认那一刻开始（见 doubao_generate_confirm / doubao_clip_register）。
      const roleMap = toMap(project.roles)
      const sceneMap = toMap(project.scenes)
      if (result.ok) {
        // 上传清单：豆包必须先看到这些图，@ 才有意义（2026-10-31 真实跑掉的就是这一步）
        const requiredUploads = []
        const scene = sceneMap.get(String(shot['场景'] ?? '').trim())
        if (scene?.file) requiredUploads.push(scene.file)
        for (const n of splitNames(shot['主角'])) {
          const role = roleMap.get(n)
          const ref = role?.cardRef || role?.reference || role?.file
          if (ref) requiredUploads.push(ref)
        }
        const prev = (project.clips || {})[segIndex - 1]
        if (segIndex > 1 && prev?.tailFrame) requiredUploads.push(prev.tailFrame)

        // 关键帧回拉（2026-11-04）：长片里人物会越飘越远。
        // 从第 5 段起，强制把「第 1 段的尾帧」一起上传，让豆包拿它校准人物。
        // 2026-11-06：回拉频率改成**每 3 段**（3/6/9/…），锚优先用角色 cardRef（防脸漂），
      // 没有 cardRef 才退回「第 1 段尾帧」（防场景漂）。续跑后锚点改到最近成功段。
      const CALIBRATE_EVERY = Number(c.calibrateEvery ?? 3)
      const CALIBRATE_FROM = Number(c.calibrateFromSegment ?? 3)
        const firstClip = project.clips?.[1]
        if (segIndex >= CALIBRATE_FROM && firstClip?.tailFrame
            && !requiredUploads.includes(firstClip.tailFrame)) {
          requiredUploads.push(firstClip.tailFrame)
        }

        project.pending = project.pending || {}
        project.pending[String(segIndex)] = {
          segment: segIndex,
          shotIndex,
          startedAt: new Date().toISOString(),
          confirmedAt: null,
          requiredUploads,
          auditHash: null,
        }
        saveProject(c.home, slug, project)
      }

      if (!result.ok) {
        return { ok: false, text: formatVerdict(`G4 生成前 · 第 ${segIndex} 段 #${shotIndex}`, result, `第 ${attempt}/${c.maxAttempts} 次`), attempts: attempt }
      }

      const prompt = buildShotPrompt(shot, {
        profile: c.profile,
        segIndex,
        roles: roleMap,
        scenes: sceneMap,
        clips: project.clips,
        // 让提示词自带时长/画幅，豆包就不会自己猜（修 #5：实测不写就默认 15 秒）
        durationSeconds: seg.durationSeconds,
        aspectRatio: project.styleLock?.aspectRatio,
        styleLock: project.styleLock,
        styleBlockMode: c.styleBlockMode,
        // 2026-11-02 修：模型必须写进提示词。豆包页面没有模型下拉框，
        // 只在 project.model 里记一个名字平台根本不知道 —— 真机实测两次都用了 Mini。
        modelName: project.model?.name,
      })

      const pending = project.pending[String(segIndex)]
      const uploadList = (pending?.requiredUploads || [])
        .map((f, i) => `   ${i + 1}. ${f}`).join('\n')

      return {
        ok: true,
        text: `✅ 校验通过 · 第 ${segIndex} 段 #${shotIndex}\n\n`
          + '① 先上传这几张图（少一张都不行，@ 才有意义）：\n'
          + `${uploadList || '   （无需上传）'}\n\n`
          + '② 再把这整段粘进豆包（一个字都别改，尤其是第一行的 @）：\n'
          + '────────────\n' + prompt + '\n────────────\n\n'
          + '③ 粘完先自检：@ 后面的字必须和文件名一模一样；12 个字段和上面一字不差。\n'
          + `   然后调用 doubao_prompt_audit（segment=${segIndex}, promptText=你实际粘的那段, uploadedFiles=已上传的文件）\n\n`
          + '⏸ 还没到生成：审计通过后，本人回「确定生成视频」，再调 doubao_generate_confirm。\n'
          + `   确认后到出片正常 ${c.genMinMinutes}–${c.genMaxMinutes} 分钟，超过 ${c.genMaxMinutes} 分钟按不正常处理。`,
        prompt,
        segment: segIndex,
        shotIndex,
        requiredUploads: pending?.requiredUploads || [],
        status: 'awaiting_audit',
      }
    },
  })

  /* ── 6.4 提示词审计（新） ──────────────────────────────────── */

  tool({
    name: 'doubao_prompt_audit',
    description: '把**你真正要粘进豆包的那段文字**交上来审计：每个角色/场景都要有 @文件名=名字、'
      + '12 个字段必须与已通过的脚本逐字一致、上一段尾帧要挂上、不许有模板占位；同时核对已上传的文件清单。\n'
      + '没通过就拿不到 auditHash，doubao_generate_confirm 会拒绝。\n'
      + '⚠️ 这一步就是拦「图没上传 / 漏了 @ / 手搓提示词」的闸门。',
    parameters: {
      segment: { type: 'number', description: '第几段（从 1 开始）' },
      shotIndex: { type: 'number', description: '段内第几个分镜（默认 0）' },
      promptText: { type: 'string', description: '实际要粘贴给豆包的完整文本（含 @ 行与 12 个字段）' },
      uploadedFiles: { type: 'string', description: '已经上传到豆包的文件，多个用换行或分号分隔（绝对路径或文件名都行）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segIndex = Math.max(1, Number(args.segment) || 1)
      const shotIndex = Math.max(0, Number(args.shotIndex) || 0)
      const shot = project.script?.segments?.[segIndex - 1]?.shots?.[shotIndex]

      if (!shot) {
        return { ok: false, text: `❌ 找不到第 ${segIndex} 段 #${shotIndex} 的分镜：先 doubao_shot_check。` }
      }

      const pending = project.pending?.[String(segIndex)]
      if (!pending) {
        return { ok: false, text: `❌ 第 ${segIndex} 段还没过 doubao_shot_check：先拿提示词，再来审计。` }
      }

      const uploaded = String(args.uploadedFiles || '')
        .split(/[\n;；]+/).map((s) => s.trim()).filter(Boolean)
      const uploadedAll = uploaded.length ? uploaded : (args.uploadedFiles ? [String(args.uploadedFiles)] : [])

      // 模型闸（2026-11-02 真机事故）：豆包不认插件里的项目状态，只认提示词里的文字。
      // 切了 Fast/2.0/2.5 却没把「模型：X」写进提示词，平台照样用默认 Mini 生成 —— 白跑两条。
      if (project.model?.name && project.model.name !== c.defaultModel
          && !String(args.promptText || '').includes(`模型：${project.model.name}`)) {
        return {
          ok: false,
          text: `❌ 提示词里没有「模型：${project.model.name}」。\n`
            + '豆包只认提示词里的文字，不认插件的项目状态；漏了这一行它会用默认的 Seedance 2.0 Mini 生成。\n'
            + '回去跑 doubao_shot_check 重新拿提示词（它会自动带上模型行）。',
        }
      }

      // 人物比例闸（2026-11-04）：设了 characterScale 却不写进提示词，豆包会按参考图自由缩放 ——
      // 昨晚真机出现人物被压扁、头身比忽大忽小。和"模型行"是同一类坑：只记在插件里没用。
      if (project.styleLock?.characterScale
          && !String(args.promptText || '').includes('人物比例：')) {
        return {
          ok: false,
          text: '❌ 提示词里没有「人物比例：」这一行。\n'
            + `本项目已锁定比例：${project.styleLock.characterScale}\n`
            + '不写这一行，豆包会按参考图自由缩放，容易出现人物变形/忽大忽小。\n'
            + '回去跑 doubao_shot_check 重新拿提示词（它会自动带上）。',
        }
      }

      // 时长闸（2026-11-30 真机事故）：提示词写了「时长：15 秒」，模型却是 Mini（上限 10 秒）。
      // 豆包只认提示词文字 —— 写 15 它就按 15 试，模型撑不住 → 出片时长/画面异常。
      // 所以必须把「提示词里的时长」和「当前模型上限 + 脚本段长」三方对齐。
      {
        const m = String(args.promptText || '').match(/时长[：:]\s*(\d+(?:\.\d+)?)\s*秒/)
        const want = m ? Number(m[1]) : null
        const model = MODELS[project.model?.name] || MODELS[DEFAULT_MODEL]
        const segDur = Number(project.script?.segments?.[segIndex - 1]?.durationSeconds) || null
        if (want == null) {
          // 没有时长行：老提示词模板可能不带，交给后面的字段校验兜底（不在这里硬拦）
        } else if (want > model.maxSeconds) {
          return {
            ok: false,
            text: `❌ 提示词写「时长：${want} 秒」，但当前模型 ${project.model?.name || DEFAULT_MODEL} 单条上限是 ${model.maxSeconds} 秒。\n`
              + `要么把脚本段长改成 ≤${model.maxSeconds} 秒（建议 10 秒），要么换更高的模型（要本人点头）。\n`
              + '照这样发出去，平台撑不住，会出黑片或时长不对。',
          }
        }
        if (want != null && segDur != null && Math.abs(segDur - want) > 0.5) {
          return {
            ok: false,
            text: `❌ 提示词时长 ${want} 秒 ≠ 脚本第 ${segIndex} 段的 ${segDur} 秒。\n`
              + '两边不一致，后面登记/拼接/尾帧都会错。回去跑 doubao_shot_check 重新拿提示词。',
          }
        }
      }

      const textCheck = auditPrompt(shot, args.promptText, {
        roles: toMap(project.roles),
        scenes: toMap(project.scenes),
        clips: project.clips,
        segIndex,
      })
      const uploadCheck = auditUploads(pending.requiredUploads || [], uploadedAll)

      const result = {
        ok: textCheck.ok && uploadCheck.ok,
        violations: [...textCheck.violations, ...uploadCheck.violations],
        warnings: [...textCheck.warnings, ...uploadCheck.warnings],
      }
      const { attempt } = settle({ c, slug, project }, 'G4.5-audit', result, `seg${segIndex}.shot${shotIndex}`)

      if (!result.ok) {
        return {
          ok: false,
          text: formatVerdict(`G4.5 提示词审计 · 第 ${segIndex} 段 #${shotIndex}`, result, `第 ${attempt}/${c.maxAttempts} 次`)
            + '\n\n按上面逐条改：缺图的先上传，缺 @ 的补 @，字段对不上就改用 doubao_shot_check 给的原文。',
          attempts: attempt,
        }
      }

      // 加盐：只对文本做 hash 会让两个项目"同文同 hash"，拿 A 的 hash 去确认 B 也能对上。
      // 带上项目与段/镜编号，才算这一段的审计。
      const hash = createHash('sha256').update([slug, segIndex, shotIndex, String(args.promptText)].join('|')).digest('hex').slice(0, 16)
      pending.auditHash = hash
      pending.auditAt = new Date().toISOString()
      pending.uploadedFiles = uploadedAll
      // 提示词原文落进状态（2026-11-04 真机发现）：元数据 JSON 里 prompt 一直是 null，
      // 因为从来没有人把它存下来。复盘时最想看的恰好就是这段原文。
      pending.promptText = String(args.promptText || '')
      project.pending[String(segIndex)] = pending
      saveProject(c.home, slug, project)

      return {
        ok: true,
        text: `✅ 审计通过 · 第 ${segIndex} 段 #${shotIndex}\n`
          + `auditHash：${hash}\n`
          + `已上传：${uploadedAll.length} 个文件\n\n`
          + `下一步：本人回「确定生成视频」→ doubao_generate_confirm（segment=${segIndex}, auditHash=${hash}）`,
        auditHash: hash,
        uploaded: uploadedAll,
        status: 'awaiting_confirm',
      }
    },
  })

  /* ── 6.5 生成确认 ──────────────────────────────────────────── */

  tool({
    name: 'doubao_model_select',
    description: '切换视频模型。**默认是 Seedance 2.0 Mini，一般不用调**。'
      + 'Fast / 2.0 / 2.5 都必须由本人明确指定（confirmText 要带上模型名和「确定使用」）。'
      + '2.0 需会员且单条 ≤15 秒，2.5 需会员且单条 ≤30 秒；没会员这两档用不了。',
    parameters: {
      model: { type: 'string', description: '模型名：Seedance 2.0 Mini / Seedance 2.0 Fast / Seedance 2.0 / Seedance 2.5' },
      confirmText: { type: 'string', description: '本人原话，必须同时包含模型名和「确定使用」' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const model = String(args.model || '').trim()
      const txt = String(args.confirmText || '').trim()

      if (!MODELS[model]) {
        return { ok: false, text: `❌ 未知模型「${model}」，可选：${Object.keys(MODELS).join(' / ')}` }
      }
      if (!txt.includes(model) || !txt.includes('确定使用')) {
        return {
          ok: false,
          text: `⛔ 换模型要本人点头：confirmText 里必须同时出现「${model}」和「确定使用」。\n`
            + '（默认用 Seedance 2.0 Mini，不需要这一步。）',
        }
      }
      const check = checkModel(model, { hasMembership: c.hasMembership, approved: true })
      if (!check.ok) {
        return { ok: false, text: formatVerdict(`模型「${model}」不可用`, check) }
      }

      // 2026-12-01 修：切到更小的模型时必须复查已有脚本。
      // 原来是"只提示一句需要重交"，结果 15 秒脚本配 Mini 照样能跑（真机事故）。
      // 现在：超限就拒绝切换；本人坚持要切，confirmText 里带「仍然切换」才放行。
      {
        const maxSeg = MODELS[model].maxSeconds
        const overs = (project.script?.segments || [])
          .map((s, i) => ({ i: i + 1, d: Number(s?.durationSeconds) || 0 }))
          .filter((x) => x.d > maxSeg)
        if (overs.length && !/仍然切换/.test(txt)) {
          return {
            ok: false,
            text: `⛔ 切到 ${model} 会让脚本违规：单条上限 ${maxSeg} 秒，但有 ${overs.length} 段超了\n`
              + overs.map((x) => `  第 ${x.i} 段 ${x.d} 秒`).join('\n') + '\n'
              + `处理：① 把脚本段长改到 ≤${maxSeg} 秒（推荐 10 秒）重交；或 ② 换回高上限模型。\n`
              + '如果确实要先切、之后再改脚本，confirmText 里加「仍然切换」。',
          }
        }
      }

      project.model = { name: model, approved: model !== DEFAULT_MODEL, approvedAt: new Date().toISOString(), by: txt.slice(0, 100) }
      saveProject(c.home, slug, project)
      return {
        ok: true,
        text: `✅ 模型已切到 ${model}（单条上限 ${MODELS[model].maxSeconds} 秒）\n`
          + `会员：${c.hasMembership ? '已开' : '未开'}\n`
          + `脚本：${(project.script?.segments || []).length
            ? ((project.script.segments || []).every((s) => (Number(s?.durationSeconds) || 0) <= MODELS[model].maxSeconds)
              ? '段长都在上限内 ✔' : '⚠️ 有段落超上限（你选了「仍然切换」，记得改脚本再交）')
            : '还没交脚本'}`,
        model: project.model,
      }
    },
  })

  tool({
    name: 'doubao_generate_confirm',
    description: '生成前的最后一个闸门：必须**先通过 doubao_prompt_audit**（拿到 auditHash），并且由本人明确说「确定生成视频」。\n'
      + '两道缺一不可 —— 没审计就等于图没上传/漏 @/手搓提示词，确认了也是白生成。\n'
      + '调用后开始计时（正常按设置里的生成窗口判定），超过上限登记时会被判不正常。',
    parameters: {
      segment: { type: 'number', description: '第几段（从 1 开始）' },
      confirmText: { type: 'string', description: '本人原话，必须包含「确定生成视频」' },
      auditHash: { type: 'string', description: 'doubao_prompt_audit 返回的 auditHash（证明那段提示词+上传清单已经审过）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segment = Number(args.segment) || 0
      const text = String(args.confirmText || '').trim()

      // 授权粒度（本人 2026-11-02 改）：**首次确认，后续免问**。
      // 豆包那边的「确认生成视频」仍然每条都要发——那是平台侧的动作，与本闸无关。
      const sessionAuth = project.auth && project.auth.grantedAt
      if (!sessionAuth && !/确定生成视频/.test(text)) {
        return {
          ok: false,
          text: '⛔ 没有本人授权，不能生成。\n'
            + '这一步要求本人在对话里明确说出「确定生成视频」，再把原话放进 confirmText。\n'
            + '（不接受"可以了""你继续"这类模糊同意——生成要花额度。）',
          status: 'blocked',
        }
      }

      const pending = project.pending?.[String(segment)]
      if (!pending) {
        return { ok: false, text: `❌ 第 ${segment} 段没有待生成记录：先跑 doubao_shot_check（segment=${segment}）通过校验。` }
      }

      // 没有审计就没有确认：这一步专治"图没传、@ 没写、提示词手搓"。
      if (!pending.auditHash) {
        return {
          ok: false,
          text: `⛔ 第 ${segment} 段还没过 doubao_prompt_audit。\n`
            + '先把图传上去、把 @ 写全，再把实际要粘的那段文字交给 doubao_prompt_audit 审一遍。\n'
            + '「图没上传 / 漏了 @ / 手搓提示词」就是在这道闸上被拦的。',
          status: 'blocked',
        }
      }

      const givenHash = String(args.auditHash || '').trim()
      if (givenHash !== pending.auditHash) {
        return {
          ok: false,
          text: `⛔ auditHash 对不上（当前应为 ${pending.auditHash}）。\n`
            + '如果你改了提示词或换了图，说明审计已经作废，回去重跑 doubao_prompt_audit。',
          status: 'blocked',
        }
      }

      if (sessionAuth && !pending.approvedAt) {
        pending.approvedAt = new Date().toISOString()
        pending.reusedAuth = true
        project.pending[String(segment)] = pending
        saveProject(c.home, slug, project)
        return {
          ok: true,
          text: `✅ 第 ${segment} 段沿用首次授权（${project.auth.grantedAt}），无需再次确认。\n`
            + '注意：豆包页面上每条仍要发一次「确认生成视频」，那是平台侧动作。',
          status: 'approved',
          reused: true,
        }
      }

      if (pending.confirmedAt) {
        return { ok: true, text: `ℹ️ 第 ${segment} 段已经确认过了（${pending.confirmedAt}），直接生成即可。`, status: 'already_confirmed' }
      }

      // 确认 ≠ 已发送：这里只记"本人批准了"。confirmedAt 留到 browser_send 真发成功后写，
      // 否则 status 会把"一条都没发出去"显示成"生成中"（2026-10-31 的真实误导）。
      pending.approvedAt = new Date().toISOString()
      if (!sessionAuth) {
        // 只在第一次落授权；后面几段直接复用，不再询问本人
        project.auth = {
          grantedAt: pending.approvedAt,
          by: text.slice(0, 100),
          note: '首次确认后，本次会话的后续片段不再询问',
        }
      }
      pending.confirmText = text.slice(0, 100)
      project.pending[String(segment)] = pending
      saveProject(c.home, slug, project)

      return {
        ok: true,
        text: `▶️ 第 ${segment} 段已获本人批准（${pending.approvedAt}）\n`
          + `计时开始：正常 ${c.genMinMinutes}–${c.genMaxMinutes} 分钟出片；超过 ${c.genMaxMinutes} 分钟，登记时会被判不正常并要求重做。\n`
          + '出片后：取最后一帧（10 秒处）截图 → doubao_clip_register 登记。',
        status: 'generating',
        startedAt: pending.confirmedAt,
      }
    },
  })

  /* ── 7. 片段登记 ──────────────────────────────────────────── */

  tool({
    name: 'doubao_clip_register',
    description: '登记一段生成好的成片：文件、时长（必须 10 秒）、尾帧截图（必须取在这段末尾）。'
      + '尾帧就是下一段的首帧，取早了下一段会跳。',
    parameters: {
      segment: { type: 'number', description: '第几段（从 1 开始）' },
      file: { type: 'string', description: '成片视频路径（mp4/mov/webm/mkv）' },
      tailFrame: { type: 'string', description: '尾帧截图路径（png/jpg/webp）' },
      durationSeconds: { type: 'number', description: '成片时长，默认 10' },
      tailTimeSeconds: { type: 'number', description: '尾帧取在第几秒，应该等于段长' },
      generateMinutes: { type: 'number', description: '可选：从点「生成」到出片的实际分钟数。填了就按它判生成窗口（默认 1–10 分钟），不看墙钟（避免登记晚了被误判超时）' },
      confirmText: { type: 'string', description: '可选：接缝太烂但你要硬收时，写「接受接缝」放行' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {

      // 2026-11-20：豆包会返回整段全黑的空白片 —— 只验时长/文件是不够的，必须验画面。
      if (args.file && existsSync(String(args.file))) {
        try {
          const fx = await ffmpegApi()
          const bi = typeof fx.blankInfo === 'function' ? fx.blankInfo(String(args.file)) : null
          if (bi && bi.ok && bi.blank) {
            return {
              ok: false,
              code: 'E_CLIP_BLANK',
              text: '⛔ 这段是空白片（整段全黑，只有水印）\n'
                + '数据：黑帧 ' + bi.blackSec + 's / 全长 ' + bi.duration + 's（占比 ' + Math.round(bi.blackRatio * 100) + '%），平均亮度 YAVG ' + bi.yavg + '\n'
                + '这不是你的操作问题 —— 直接重生成这一段即可（一般重试一次就正常）。',
              blank: bi,
            }
          }
        } catch { /* 判不了就按原流程 */ }
      }


      const { c, slug, project } = openProject(args.project)
      // 2026-11-26：登记时就体检（亮度 + 与上一段接缝）—— 提前发现，别等拼完"顿一下"
      let check = null
      let advice = null
      try {
        const fx0 = await ffmpegApi()
        const fp0 = (typeof fx0.findFfmpeg === 'function' ? fx0.findFfmpeg() : null) || 'ffmpeg'
        const prevKey = String(Number(args.segment) - 1)
        const prevFile = project.clips?.[prevKey]?.file
        check = clipCheck(String(args.file), prevFile || null, { ffmpegPath: fp0 })
        const firstKey = Object.keys(project.clips || {}).sort((a, b) => Number(a) - Number(b))[0]
        const baseY = firstKey ? project.clips[firstKey]?.yavg : null
        const baseU = firstKey ? project.clips[firstKey]?.uavg : null
        const baseV = firstKey ? project.clips[firstKey]?.vavg : null
        // 段内漂移（2026-11-28 重写）：按秒密采样，Y 与 U/V 分开判
        const dr = driftInfo(String(args.file), { ffmpegPath: fp0 })
        if (dr.ok) check.drift = dr
        advice = clipAdvice(check, { baseY, baseU, baseV })
      } catch { check = null; advice = null }

      // 旧片闸（2026-12-01）：额度被拦后手动回退，会抓到**上一部片**的视频卡，
      // 结果被登记成本段成片（metro1130-seg1 里是便利店画面）。
      // 判据：文件修改时间必须晚于该段 sentAt（留 60 秒容差）。
      {
        const rec = project.pending?.[String(args.segment)]
        const sentAt = rec?.sentAt ? Date.parse(rec.sentAt) : null
        if (sentAt && args.file && existsSync(String(args.file))) {
          let mt = 0
          try { mt = statSync(String(args.file)).mtimeMs } catch { mt = 0 }
          if (mt && mt + 60000 < sentAt) {
            return {
              ok: false,
              code: 'E_CLIP_STALE',
              text: '⛔ 这个文件比本段发送时间还早，是旧片，不能登记。\n'
                + '文件时间：' + new Date(mt).toISOString() + '\n'
                + '本段发送：' + rec.sentAt + '\n'
                + '常见原因：额度被拦后手动回退，抓到了上一部片的视频卡。\n'
                + '处理：等这条重新生成，不要拿旧片顶。',
            }
          }
        }
      }

      // 接缝硬闸（2026-12-01 用户实拍）：7 秒→8 秒背景/姿势整段换掉，SSIM 0.67 还是收了。
      // <0.55 直接拒（换了场景那种级别）；0.55–0.75 放行但点名提醒要加转场。
      // 真要硬收：confirmText 写「接受接缝」。
      if (check?.seamSsim != null && check.seamSsim < 0.55
          && !/接受接缝/.test(String(args.confirmText || ''))) {
        return {
          ok: false,
          code: 'E_CLIP_SEAM',
          seamSsim: check.seamSsim,
          text: '⛔ 这段的开头和上一段的结尾接不上（SSIM ' + check.seamSsim.toFixed(2) + ' < 0.55）。\n'
            + '判据是「上一段最后一帧」vs「这一段第一帧」—— 场景/机位/人物姿势变了才会掉到这个分。\n'
            + '处理：① 重生成这一段（提示词里的首帧衔接会自动带上）；'
            + '或 ② 确实要收，confirmText 写「接受接缝」，拼接时用转场盖住。',
        }
      }

      const clip = {
        segment: Number(args.segment) || 0,
        file: String(args.file || '').trim(),
        durationSeconds: args.durationSeconds === undefined ? c.segmentSeconds : Number(args.durationSeconds),
        tailFrame: String(args.tailFrame || '').trim(),
        tailTimeSeconds: args.tailTimeSeconds === undefined ? c.segmentSeconds : Number(args.tailTimeSeconds),
      }

      const clipCheck = checkClip(clip, { segmentSeconds: c.segmentSeconds, minSegmentSeconds: c.minSegmentSeconds, maxSegmentSeconds: c.maxSegmentSeconds })

      /**
       * 音轨只**记录**，不拦截。
       * 口径（本人 2026-10-31）：豆包出的片子有声无声都可以，后期要不要留原声由人工决定，
       * 所以这里探一下就存下来，绝不因为它有声或没声而打回。
       */
      let hasAudio = null
      try {
        const f = await ffmpegApi()
        if (f.version().ok && clip.file) {
          const meta = f.probe(clip.file)
          if (meta.ok) hasAudio = !!meta.hasAudio
        }
      } catch { /* 探测失败就留 null，不影响登记 */ }

      // 生成必须经过本人确认；没确认就不认这条成片
      const pending = project.pending?.[String(clip.segment)]
      let elapsedMinutes = NaN
      let confirmCheck
      if (!pending?.confirmedAt) {
        confirmCheck = {
          ok: false,
          violations: [{
            code: 'E_NOT_CONFIRMED',
            where: `pending.${clip.segment}`,
            message: '这一段没有「确定生成视频」的确认记录：先让本人确认，再 doubao_generate_confirm，最后登记成片',
          }],
          warnings: [],
        }
      } else {
        const wallMinutes = (Date.now() - new Date(pending.confirmedAt).getTime()) / 60000
        const reported = Number(args.generateMinutes)
        // 墙钟会把"生成完忘了来登记"也算进去，所以允许填实际耗时。
        // 但差太多要提示一句，免得有人用这个参数把超时洗掉。
        if (Number.isFinite(reported) && reported > 0) {
          elapsedMinutes = reported
          if (wallMinutes - reported > 20) {
            confirmCheck = {
              ok: true,
              violations: [],
              warnings: [{
                code: 'W_LATE_REGISTER',
                where: 'generateMinutes',
                message: `登记晚了：墙钟已过 ${wallMinutes.toFixed(0)} 分钟，按你填的实际生成 ${reported} 分钟判定`,
              }],
            }
          } else {
            confirmCheck = { ok: true, violations: [], warnings: [] }
          }
        } else {
          elapsedMinutes = wallMinutes
          confirmCheck = { ok: true, violations: [], warnings: [] }
        }
        const windowCheck = checkGenerateWindow(elapsedMinutes, {
          minMinutes: c.genMinMinutes,
          maxMinutes: c.genMaxMinutes,
        })
        confirmCheck = {
          ok: confirmCheck.ok && windowCheck.ok,
          violations: [...confirmCheck.violations, ...windowCheck.violations],
          warnings: [...confirmCheck.warnings, ...windowCheck.warnings],
        }
      }

      // 去重：同一项目里两段字节完全相同 = 拿同一段充数（2026-11-01 真实踩过）
      let clipHash = null
      try {
        if (clip.file && existsSync(clip.file)) {
          clipHash = createHash('sha256').update(readFileSync(clip.file)).digest('hex').slice(0, 12)
          const dup = Object.entries(project.clips || {}).find(([, v]) => v && v.hash === clipHash)
          if (dup) {
            clipCheck.ok = false
            clipCheck.violations.push({
              code: 'E_CLIP_DUPLICATE', where: 'file',
              message: `与第 ${dup[0]} 段字节完全相同（hash ${clipHash}）：同一段不能登记两次`,
            })
          }
        }
      } catch { /* 读不到就跳过 */ }

      // 模型维度：成片时长同样受模型上限约束
      const clipModel = project.model?.name || c.defaultModel
      const cm = checkModel(clipModel, {
        hasMembership: c.hasMembership,
        durationSeconds: clip.durationSeconds,
        approved: !!project.model?.approved,
      })
      cm.violations.forEach((v) => clipCheck.violations.push(v))
      if (cm.violations.length) clipCheck.ok = false

      const result = {
        ok: clipCheck.ok && confirmCheck.ok,
        violations: [...clipCheck.violations, ...confirmCheck.violations],
        warnings: [...clipCheck.warnings, ...confirmCheck.warnings],
      }
      const { attempt } = settle({ c, slug, project }, 'G5-clip', result, `seg${clip.segment}`)

      if (!result.ok) {
        return { ok: false, text: formatVerdict(`G5 片段登记 · 第 ${clip.segment} 段`, result, `第 ${attempt}/${c.maxAttempts} 次`), attempts: attempt }
      }

      project.clips[clip.segment] = {
        yavg: check?.yavg ?? null,
        uavg: check?.uavg ?? null,
        vavg: check?.vavg ?? null,
        seamSsim: check?.seamSsim ?? null,
        ...clip,
        generateMinutes: Number.isFinite(elapsedMinutes) ? Number(elapsedMinutes.toFixed(1)) : null,
        hasAudio,
        hash: clipHash,
        at: new Date().toISOString(),
      }
      saveProject(c.home, slug, project)

      // 元数据落盘（2026-11-04）：成片旁边留一份 <文件名>.json。
      // 复盘时不用翻聊天记录：这一段用的什么模型、什么提示词、重试了几次、生成多久。
      try {
        const shot0 = project.script?.segments?.[clip.segment - 1]?.shots?.[0]
        const meta = {
          project: slug,
          segment: clip.segment,
          file: clip.file,
          durationSeconds: clip.durationSeconds,
          tailTimeSeconds: clip.tailTimeSeconds,
          model: project.model?.name || c.defaultModel,
          aspectRatio: project.styleLock?.aspectRatio || c.aspectRatio,
          styleLock: project.styleLock || null,
          generateMinutes: project.clips[clip.segment].generateMinutes,
          retries: Number(project.pending?.[String(clip.segment)]?.retries) || 0,
          hash: clipHash,
          prompt: project.pending?.[String(clip.segment)]?.promptText || null,
          shotFields: shot0 || null,
          registeredAt: project.clips[clip.segment].at,
        }
        writeFileSync(clip.file.replace(/\.[^.]+$/, '.json'), JSON.stringify(meta, null, 2), 'utf8')
      } catch { /* 元数据写不进去不影响主流程 */ }

      const total = project.script?.segments?.length || 0
      const done = Object.keys(project.clips).length
      const order = Object.keys(project.clips).map(Number).sort((a, b) => a - b).join(' → ')
      return {
        ok: true,
        text: `✅ 第 ${clip.segment} 段已登记（${done}/${total} 段）· 本次生成耗时 ${Number.isFinite(elapsedMinutes) ? elapsedMinutes.toFixed(1) : '?'} 分钟\n`
          + `音轨：${hasAudio === null ? '未探测' : hasAudio ? '有（后期保留还是丢弃，由人定）' : '无（后期需要配音）'}\n`
          + `剪辑顺序：${order}\n`
          + (done < total
            ? `下一段：doubao_shot_check segment=${clip.segment + 1} —— 上一段尾帧会自动作为首帧参考`
            : '全部片段到齐，进后期：按段序拼接 → 配音（同一角色跨片段同音色）→ 字幕 → AIGC 标识')
          // 2026-11-26：登记时就给接缝/亮度预警 —— 别等拼完才发现"顿一下"
          + ((advice && advice.notes && advice.notes.length)
            ? '\n\n⚠️ 这段有隐患（只提醒，不改片）：\n' + advice.notes.map((x) => '  · ' + x).join('\n')
              + (check?.driftWarn ? '\n  · ' + check.driftWarn : '')
            : ''),
        clip,
        check,
        advice,
        done,
        total,
      }
    },
  })

  /* ── 7.5 浏览器直连（上传 + 粘贴 + 发送） ─────────────────── */

  // 浏览器动作已收进 lib/providers/：工具只说"上传/写稿/发送/等片"，
  // 具体怎么点页面在 providers/web.mjs（playwright 也是那时才连）。
  // provider() 是单例 —— 6 个工具共用同一个 page，不再每个工具 open 一次。
  // 后端选择：DOUBAO_PROVIDER=mock 时走假后端（provider-sim.mjs 用）。
  const genProvider = (args) => provider({ cdpUrl: args?.cdpUrl })

  /** provider 的 status() 允许带 ok/error；工具只想要原始页面状态（返回结构不能变） */
  const pageState = (st) => {
    if (!st || st.ok === false) return null
    const s = { ...st }
    delete s.ok
    return s
  }

  tool({
    name: 'doubao_batch_authorize',
    description: '批量授权：本人一次说清「连续生成 N 段」，之后不再逐段问。授权绑定脚本版本，脚本改过就作废。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      maxSegments: { type: 'number', description: '允许连续生成几段' },
      confirmText: { type: 'string', description: '本人原话，必须含「确定连续生成」' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const n = Math.max(1, Number(args.maxSegments) || c.batchMaxSegments)
      if (!/确定连续生成|连续生成/.test(String(args.confirmText || ''))) {
        return { ok: false, text: '⛔ 要本人明确说「确定连续生成 N 段」。' }
      }
      project.batch = {
        maxSegments: n, used: Number(project.batch?.used) || 0,
        scriptVersion: Number(project.scriptVersion) || 1,
        grantedAt: new Date().toISOString(),
        by: String(args.confirmText).slice(0, 100),
      }
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G4.8-batch', ok: true, summary: '授权 ' + n + ' 段' })
      return { ok: true, text: '✅ 已授权连续生成 ' + n + ' 段（脚本版本 v' + project.batch.scriptVersion + '）。\n'
        + '这段期间不再逐段问；出错会自动停。脚本一改，授权作废。', batch: project.batch }
    },
  }),
  tool({
    name: 'doubao_script_review',
    description: '把脚本原文交给本人看，等他明确说「看过、可以」——这是 0.1.6 新加的脚本可见闸。'
      + '没过这道闸，doubao_shot_check 会拒绝。顺带给出一份「可直接抄的 @ 行 + 历史素材清单」，治 agent 不会引用参考图。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      confirmText: { type: 'string', description: '本人原话，必须含「看过」「可以」之类确认' },
      audioPlan: { type: 'string', description: 'original（豆包原声）| dub（后期配音）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const script = project.script
      if (!script || !Array.isArray(script.segments)) return { ok: false, text: '❌ 还没有脚本：先跑 doubao_script_submit。' }
      const raw = String(args.confirmText || '')
      if (args.audioPlan) project.audioPlan = String(args.audioPlan)
      // 2026-11-06 收紧：以前只要出现「可以/OK」就放行——agent 自己在 confirmText 里写"可以"就能过闸。
      // 现在要求二者之一：① 带脚本版本号（如「看过 v3」）② 引用脚本里某句台词原文。
      // 2026-11-19 改口径（总工程师决定）：不再要求"引用原句"——
      // 真人不背台词，agent 却能抄到原句，两头都错。
      // 改成**确认码**：review 输出一个 4 位码，人回「看过 XXXX」。
      // 码存在 project.from 里，每次 review 重新生成，用完即弃。
      const wantCode = String(project.reviewCode || '')
      const byCode = wantCode && raw.toUpperCase().includes(wantCode)
      // 兼容：仍允许引用台词原句（老文档里这么写过）
      const qTexts = []
      for (const s of script.segments || []) {
        for (const sh of s.shots || []) {
          const v = String(sh['台词'] ?? '').trim()
          if (v && v !== '无') qTexts.push(v.replace(/^[^：:]{1,8}[：:]/, '').trim())
        }
      }
      const byQuote = qTexts.some((q) => {
        if (q.length < 2) return false
        if (q.length <= 6) return raw.includes(q)
        return raw.includes(q.slice(0, 6)) || raw.includes(q)
      })
      const quoted = byCode || byQuote
      const approved = quoted
      const lines = []
      for (const seg of script.segments) {
        lines.push('第 ' + seg.index + ' 段（' + seg.durationSeconds + ' 秒）')
        ;(seg.shots || []).forEach((s, i) => {
          lines.push('  ' + (i + 1) + '. [' + s['景别'] + '] ' + s['动作'])
          if (s['台词'] && s['台词'] !== '无') lines.push('     台词：' + s['台词'])
        })
      }
      const roles = Object.values(project.roles || {})
      const scenes = Object.values(project.scenes || {})
      const at = []
      for (const r of roles) { const p = r.reference || r.file; if (p) at.push('@' + basename(p) + '=' + r.name + '（人物）') }
      for (const s of scenes) { if (s.file) at.push('@' + basename(s.file) + '=' + s.name + '（场景）') }
      if (!approved) {
        // 4 位码：去掉易混字符（0/O/1/I）
        const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        let code = String(project.reviewCode || '')
        if (!code) {
          code = Array.from({ length: 4 }, () => ALPH[Math.floor(Math.random() * ALPH.length)]).join('')
          project.reviewCode = code
          saveProject(c.home, slug, project)
        }
        return {
          ok: true,
          reviewCode: code,
          text: '📜 完整脚本如下，请本人确认：\n\n' + lines.join('\n')
            + '\n\n可抄的 @ 行：\n' + (at.join(' ') || '（还没有登记角色卡/场景卡）')
            + '\n\n⛔ 还没确认 —— 请本人回一句「看过 ' + code + '」（带上面这 4 位码才算数）。',
          awaitingApproval: true,
        }
      }
      project.scriptReviewedAt = new Date().toISOString()
      project.reviewCode = null   // 一码一次，用完即弃
      project.scriptReviewText = raw.slice(0, 200)
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G1.5-script-review', ok: true, summary: '本人看过脚本' })
      return {
        ok: true,
        text: '✅ 脚本已确认（' + project.scriptReviewedAt + '）\n\n'
          + '—— 已确认的脚本原文 ——\n' + lines.join('\n') + '\n\n'
          + '可抄的 @ 行：\n' + (at.join(' ') || '（无）') + '\n'
          + '下一步：doubao_shot_check → doubao_prompt_audit → doubao_browser_send。',
        approved: true,
      }
    },
  }),
  tool({
    name: 'doubao_resume',
    description: '断点续跑：报告下一段该从哪跑、为什么停过；确认后清掉停机标记，接着批量授权继续。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      confirmText: { type: 'string', description: '本人原话，必须含「继续」' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const total = project.script?.segments?.length || 0
      const done = Object.keys(project.clips || {}).map(Number).filter((n) => n > 0).sort((a, b) => a - b)
      const next = (done.length ? Math.max(...done) : 0) + 1
      const info = ['已完成 ' + done.length + '/' + total + ' 段' + (done.length ? '（' + done.join(',') + '）' : ''),
        '下一段：第 ' + next + ' 段']
      if (project.halt) info.push('上次停在第 ' + (project.halt.nextSegment || '?') + ' 段，原因：' + project.halt.reason + ' —— ' + String(project.halt.text || '').slice(0, 100))
      if (!/继续/.test(String(args.confirmText || ''))) {
        return { ok: true, text: info.join('\n') + '\n\n⛔ 还没恢复：要本人说「继续」才清停机标记。', nextSegment: next, done }
      }
      const wasHalt = project.halt
      project.halt = null
      project.failStreak = 0
      // 续跑时把回拉基准重新锚到最近成功段的尾帧（跑了几天的片子，第 1 段早就不是基准了）
      const last = done.length ? project.clips[String(Math.max(...done))] : null
      if (last?.tailFrame) project.resumeAnchor = last.tailFrame
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G4.9-resume', ok: true, summary: '续跑第 ' + next + ' 段' })
      return { ok: true, text: '▶️ 已恢复（' + info.join(' · ') + '）\n回拉基准改成第 ' + (done.length ? Math.max(...done) : 0) + ' 段的尾帧。\n接着跑第 ' + next + ' 段即可。', nextSegment: next, resumed: true, wasHalt }
    },
  }),

  tool({
    name: 'doubao_frame_review',
    description: '抽帧审片：抽 N 帧算清晰度/亮度，**只给数据不给结论**——好不好由鱼判断。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      video: { type: 'string', description: '要看的视频' },
      frames: { type: 'number', description: '抽几帧（默认 5）' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const r = frameReview(args.video, { frames: Number(args.frames) || 5, ffmpegPath: fp })
      if (!r.ok) return { ok: false, text: '❌ 抽帧失败：' + r.error }
      recordHistory(c.home, slug, { gate: 'G13-frame-review', ok: true, summary: r.frames.length + ' 帧' })
      const s = r.summary
      return {
        ok: true, ...r,
        text: '🔍 抽帧数据（共 ' + r.frames.length + ' 帧 / ' + r.duration + 's）\n'
          + r.frames.map((f) => '  ' + f.t + 's  清晰度 ' + f.sharpness + '  亮度 ' + f.brightness).join('\n')
          + '\n\n汇总：清晰度 ' + s.sharpnessMin + '–' + s.sharpnessMax + '（均 ' + s.sharpnessAvg + '）'
          + '｜亮度 ' + s.brightnessMin + '–' + s.brightnessMax + '（均 ' + s.brightnessAvg + '）'
          + '\n（只报数据，好不好你来判断）',
      }
    },
  }),

  tool({
    name: 'doubao_motion',
    description: '文字动画/开场卡：深底 + 大字 + 高亮色块（差评式开场）。**文案由鱼给**，插件只排版渲染。默认不用，鱼要才调。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      lines: { type: 'string', description: '文案，每行一句（鱼给的原文，插件不改写）' },
      out: { type: 'string', description: '输出路径（可选）' },
      seconds: { type: 'number', description: '时长（默认 3 秒）' },
      width: { type: 'number', description: '宽（默认 1080）' },
      height: { type: 'number', description: '高（默认 1920）' },
      fontSize: { type: 'number', description: '字号（默认 72）' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      const out = String(args.out || '').trim() || join(c.home, 'clips', slug + '-title.mp4')
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const lines = String(args.lines || '').split(/\n/).map((s) => s.trim()).filter(Boolean)
      if (!lines.length) return { ok: false, text: '⛔ lines 不能为空：文案必须由鱼给，插件不生成标题' }
      const r = titleCard({
        out, lines, ffmpegPath: fp,
        seconds: Number(args.seconds) || 3,
        width: Number(args.width) || 1080,
        height: Number(args.height) || 1920,
        fontSize: Number(args.fontSize) || 72,
      })
      if (!r.ok) return { ok: false, text: '❌ 渲染失败：' + r.error }
      recordHistory(c.home, slug, { gate: 'G14-motion', ok: true, summary: lines.length + ' 行' })
      return { ok: true, out, text: '🎬 开场卡已生成：' + out + '\n（' + lines.length + ' 行 / ' + r.seconds + 's）' }
    },
  }),

  tool({
    name: 'doubao_cover',
    description: '封面：底图（可选）+ 鱼给的标题。**标题由鱼给**，插件不出文案、不改字。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      title: { type: 'string', description: '封面标题（鱼给的原话）' },
      base: { type: 'string', description: '底图路径（可选，不填就是纯色底）' },
      out: { type: 'string', description: '输出路径（可选）' },
      width: { type: 'number', description: '宽（默认 1080）' },
      height: { type: 'number', description: '高（默认 1440）' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      const out = String(args.out || '').trim() || join(c.home, 'clips', slug + '-cover.png')
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const r = cover({
        out, title: args.title, base: args.base, ffmpegPath: fp,
        width: Number(args.width) || 1080, height: Number(args.height) || 1440,
      })
      if (!r.ok) return { ok: false, text: '❌ 封面生成失败：' + r.error }
      recordHistory(c.home, slug, { gate: 'G15-cover', ok: true, summary: String(args.title).slice(0, 20) })
      return { ok: true, out, text: '🖼 封面已生成：' + out + '\n（标题用的是鱼给的原话，插件没改）' }
    },
  }),


  tool({
    name: 'doubao_seam',
    description: '接缝体检：每处衔接的 SSIM（尾帧 vs 首帧）+ 建议；顺带给各段亮度偏差与归一增益。'
      + '**只报数据，是否归一/加转场由鱼决定**（传 applyLuma=true 才真的生成归一副本）。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      applyLuma: { type: 'boolean', description: '是否真的生成亮度归一副本（默认 false）' },
      applyColor: { type: 'boolean', description: '是否归中色温（默认 false；colortemperature 闭环搜索，只保留更接近的那次）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const clips = project.clips || {}
      const files = Object.keys(clips).sort((a, b) => Number(a) - Number(b))
        .map((k) => clips[k]?.file).filter((p) => p && existsSync(p))
      if (files.length < 2) return { ok: false, text: '至少要有两段才能看接缝（现在 ' + files.length + ' 段）' }

      const seam = seamReport(files, { ffmpegPath: fp })
      const plan = lumaPlan(files, { ffmpegPath: fp })
      recordHistory(c.home, slug, { gate: 'G16-seam', ok: true, summary: files.length + ' 段 / 平均 SSIM ' + (seam.avg ?? '-') })

      const lines = ['🔗 接缝体检（' + files.length + ' 段）']
      for (const s of seam.seams || []) {
        lines.push('  ' + s.at + 's  第' + s.from + '→' + s.to + '段  SSIM ' + (s.ssim == null ? '?' : s.ssim.toFixed(2)) + '  ' + s.hint)
      }
      lines.push('', '💡 亮度（基准第 1 段 Y=' + plan.base + '，容差 ±' + plan.tolerance + '）')
      for (const r of plan.rows || []) {
        lines.push('  第' + r.index + '段  Y=' + r.yavg + '  差 ' + (r.delta > 0 ? '+' : '') + r.delta + (r.needsFix ? '  ← 偏了，增益 ' + r.gainDb + 'dB' : '  ok'))
      }
      if (plan.anyFix && !args.applyLuma) lines.push('', '（只报数据。要归一请传 applyLuma=true，我不会自己动手）')

      let applied = null
      if (args.applyLuma) {
        const r2 = applyLuma(files, plan, { ffmpegPath: fp, outDir: join(c.home, 'clips'), applyColor: !!args.applyColor })
        if (!r2.ok) return { ok: false, text: '❌ 归一失败：' + r2.error }
        applied = r2.files
        const nCopy = (r2.copies || []).length
        const nSkip = (r2.skipped || []).length
        lines.push('', nCopy ? ('✅ 已生成归一副本：' + nCopy + ' 个（原文件没动）' + (nSkip ? '；' + nSkip + ' 段在容差内跳过' : '')) : ('✅ 不需要归一：' + nSkip + ' 段都在容差内，原文件没动'))
      }

      // 色温归中（2026-12-01）：单独一条路，用 colortemperature 闭环搜索。
      // 不走 colorbalance —— 那个系数在两边机器上表现相反（一边过冲、一边无效）。
      let colorFix = null
      if (args.applyColor) {
        const base = plan.rows?.[0]
        const tu = base?.uavg ?? 128
        const tv = base?.vavg ?? 128
        colorFix = []
        for (const r of plan.rows || []) {
          const du = r.uDelta == null ? 0 : Math.abs(r.uDelta)
          const dv = r.vDelta == null ? 0 : Math.abs(r.vDelta)
          if (du <= 1.5 && dv <= 1.5) { colorFix.push({ index: r.index, changed: false, note: '在容差内' }); continue }
          const dst = join(c.home, 'clips', (r.file.split(/[\\/]/).pop() || 'seg').replace(/\.[^.]+$/, '') + '-cast.mp4')
          const nr = neutralize(r.file, { ffmpegPath: fp, out: dst, targetU: tu, targetV: tv })
          colorFix.push({ index: r.index, changed: !!(nr.ok && nr.changed), ...nr })
        }
        const okCount = colorFix.filter((x) => x.changed).length
        lines.push('', okCount
          ? ('🎨 色温归中：' + okCount + ' 段已生成 -cast.mp4（原文件没动）')
          : '🎨 色温归中：各段都在容差内，没动文件')
        for (const x of colorFix.filter((y) => y.changed)) {
          lines.push('  第' + x.index + '段  K=' + x.temperature + '  U' + (x.before?.u ?? '?') + '→' + (x.after?.u ?? '?') + '  V' + (x.before?.v ?? '?') + '→' + (x.after?.v ?? '?') + '  残差 ' + x.residual)
        }
      }

      return { ok: true, seams: seam.seams, luma: plan.rows, applied, colorFix, text: lines.join('\n') }
    },
  }),

  tool({
    name: 'doubao_topic',
    description: '选题闸（创意权归鱼）：存候选 + 记录鱼的每一次判断。插件不生成文案、不替鱼选题。'
      + 'action=add 加候选（source: search/fish/model）；review 让鱼判（adopt/modify/reject，必须带鱼的原话）；list 看状态。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      action: { type: 'string', description: 'add / review / list（默认 list）' },
      items: { type: 'string', description: 'add 用：每行「来源|命题|一句话钩子」，来源写 search/fish/model' },
      id: { type: 'string', description: 'review 用：候选编号（如 T1）' },
      verdict: { type: 'string', description: 'review 用：adopt（行不改）/ modify（要改）/ reject（不行）' },
      fishSaid: { type: 'string', description: 'review 用：鱼的原话（必须）' },
      revision: { type: 'string', description: 'review 用：modify 时改完的版本（鱼的创意）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const action = String(args.action || 'list')

      if (action === 'add') {
        const rows = String(args.items || '').split(/\n|；/).map((s) => s.trim()).filter(Boolean)
        const list = rows.map((r) => {
          const [source, text, hook] = r.split('|').map((x) => String(x || '').trim())
          return { source: ['search', 'fish', 'model'].includes(source) ? source : 'model', text: text || source, hook }
        })
        if (!list.length) return { ok: false, text: 'items 是空的。格式：来源|命题|钩子' }
        const added = addCandidates(project, list)
        saveProject(c.home, slug, project)
        return { ok: true, added: added.map((x) => x.id), text: '加了 ' + added.length + ' 个候选（待判）\n\n' + summarize(project) }
      }

      if (action === 'review') {
        const r = reviewTopic(project, {
          id: String(args.id || '').trim(),
          verdict: String(args.verdict || '').trim(),
          fishSaid: args.fishSaid,
          revision: args.revision,
        })
        if (!r.ok) return { ok: false, text: '拒绝：' + r.error }
        saveProject(c.home, slug, project)
        const t2 = r.topic
        let msg
        if (t2.status === 'adopted') msg = '已采用：' + t2.text
        else if (t2.status === 'revised') msg = '已记下改法，等鱼再看：\n' + t2.revision
        else msg = '已否掉：' + t2.text
        return { ok: true, topic: t2, text: msg + '\n\n' + summarize(project) }
      }

      return { ok: true, text: '选题状态\n' + summarize(project) }
    },
  }),

  tool({
    name: 'doubao_idea_submit',
    description: '创意闸（0.1.6）：本人给出 ≥600 字创意描述，插件比对「人原话保留度」——整理后与原文差异超过 10% 视为代写，直接拒。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      humanSaid: { type: 'string', description: '本人原话（≥600 字，不改写）' },
      final: { type: 'string', description: 'agent 整理后的创意（可选，默认同原文）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const said = String(args.humanSaid || '').trim()
      const fin = String(args.final || said).trim()
      if (said.length < 600) {
        return { ok: false, text: '⛔ 创意原文只有 ' + said.length + ' 字，规则要求 ≥600 字。请本人写完整创意再提交。' }
      }
      const setSaid = new Set(said.replace(/\\s/g, ''))
      const setFin = new Set(fin.replace(/\\s/g, ''))
      let add = 0
      for (const ch of setFin) if (!setSaid.has(ch)) add += 1
      const drift = setFin.size ? add / setFin.size : 0
      if (drift > 0.1) {
        return { ok: false, text: '⛔ 整理稿与本人原话差异 ' + (drift * 100).toFixed(1) + '%（上限 10%）——这已经不算整理，算代写。\n'}
      }
      project.idea = { humanSaid: said.slice(0, 2000), final: fin.slice(0, 2000), drift: Number(drift.toFixed(3)), at: new Date().toISOString() }
      project.intent = project.intent || 'A'
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G0.5-idea', ok: true, summary: '创意 ' + said.length + ' 字 · 差异 ' + (drift * 100).toFixed(1) + '%' })
      return { ok: true, text: '✅ 创意已登记：' + said.length + ' 字，整理差异 ' + (drift * 100).toFixed(1) + '%（上限 10%）\n模式：' + (project.intent || 'A') + '（人主导）', drift }
    },
  }),

  tool({
    name: 'doubao_mode_authorize',
    description: '意图授权：A=人主导（默认）/ B=采风融合 / C=自主生成（必须显式授权，且原话要含「你自己定」「随便做」这类授权词）。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      mode: { type: 'string', description: 'A | B | C' },
      confirmText: { type: 'string', description: '本人原话（C 必须含授权词）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const m = String(args.mode || 'A').toUpperCase()
      const raw = String(args.confirmText || '')
      if (!['A', 'B', 'C'].includes(m)) return { ok: false, text: '❌ mode 只能是 A / B / C' }
      if (m === 'C' && !/你自己定|随便做|你来定|自主|不用问我/.test(raw)) {
        return { ok: false, text: '⛔ C（自主生成）必须本人明确授权：原话里要有「你自己定」「随便做」「你来定」这类话。' }
      }
      project.intent = m
      project.intentBy = raw.slice(0, 100)
      project.intentAt = new Date().toISOString()
      saveProject(c.home, slug, project)
      const note = m === 'A' ? '创意是人写的，闸门验忠实度' : (m === 'B' ? '创意来自外部参考，闸门验方向一致性' : '创意由 agent 生成——回头验的只能是结果质量，不是「忠实于谁」')
      return { ok: true, text: '✅ 模式已设：' + m + '\n' + note }
    },
  }),

  tool({
    name: 'doubao_reuse_assets',
    description: '跨集复用：把另一部片子的角色卡/场景卡拷进本项目（漫剧连载第 2 集不用重登）。',
    parameters: {
      project: { type: 'string', description: '当前项目名' },
      fromProject: { type: 'string', description: '从哪个项目拷（同一个人自己的片子）' },
      what: { type: 'string', description: 'roles | scenes | all（默认 all）' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      let src
      try { src = loadProject(c.home, args.fromProject) } catch { src = null }
      if (!src) return { ok: false, text: '❌ 找不到来源项目：' + args.fromProject }
      const what = String(args.what || 'all')
      let nR = 0, nS = 0
      if (what !== 'scenes' && src.roles) {
        project.roles = project.roles || {}
        for (const [k, v] of Object.entries(src.roles)) if (!project.roles[k]) { project.roles[k] = v; nR += 1 }
      }
      if (what !== 'roles' && src.scenes) {
        project.scenes = project.scenes || {}
        for (const [k, v] of Object.entries(src.scenes)) if (!project.scenes[k]) { project.scenes[k] = v; nS += 1 }
      }
      if (!project.styleLock && src.styleLock) project.styleLock = src.styleLock
      project.reuseFrom = String(args.fromProject)
      saveProject(c.home, slug, project)
      return { ok: true, text: '✅ 已复用：角色 ' + nR + ' 个、场景 ' + nS + ' 个（来自「' + args.fromProject + '」）\n风格锁' + (project.styleLock ? '已沿用' : '未设置') }
    },
  }),
  tool({
    name: 'doubao_browser_clear',
    description: '清空豆包输入框里的草稿，并尝试把已挂上的附件一起摘掉。试跑/写错了用它收拾现场，不会发送任何东西。',
    parameters: {
      cdpUrl: { type: 'string', description: 'CDP 地址' },
    },
    async execute(args) {
      const gen = await genProvider(args)
      const res = await gen.clear()
      if (res.ok === false) return { ok: false, text: `❌ 清空失败：${res.error || '浏览器没连上'}` }
      await gen.shot(join(defaultHome(), 'cleared.png'))
      return {
        ok: true,
        text: `🧹 已清空输入框${res.removed ? `，摘掉 ${res.removed} 张附件` : ''}\n`
          + `当前草稿：${res.draft ? res.draft.slice(0, 60) : '（空）'}\n`
          + `剩余附件：${res.attachmentsLeft} 张\n`
          + `截图：${join(defaultHome(), 'cleared.png')}`,
        removed: res.removed,
        attachmentsLeft: res.attachmentsLeft,
        draft: res.draft,
      }
    },
  })

  tool({
    name: 'doubao_browser_capture',
    description: '等这一条视频生成完，**自动下载成片**并**抓最后一帧（原生分辨率）**，落盘后直接给出可以喂给 doubao_clip_register 的两个路径。',
    parameters: {
      segment: { type: 'number', description: '第几段（决定文件命名与尾帧归属）' },
      waitSeconds: { type: 'number', description: '最多等多久（秒），默认 900' },
      project: { type: 'string', description: '项目名' },
      cdpUrl: { type: 'string', description: 'CDP 地址' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segment = Math.max(1, Number(args.segment) || 1)
      const gen = await genProvider(args)

      const dir = join(c.home, 'clips')
      mkdirSync(dir, { recursive: true })
      const videoPath = join(dir, `${slug}-seg${segment}.mp4`)
      const tailPath = join(dir, `${slug}-seg${segment}-tail.png`)
      const waitMs = (Number(args.waitSeconds) || 900) * 1000

      // 基线快照 + 等新片 + 下载 + 尾帧全在 provider 里（providers/web.mjs）：
      //   豆包的结果是「竖版海报 + 播放控件」的懒加载卡片，DOM 里没有 <video>，
      //   而且对话是虚拟列表（只留最近几条消息），所以：
      //     · 不能数 <video>（修 #1）
      //     · 不能数「你的视频生成好了」的条数（修 #4）
      //     · 判定"新片"要看卡片数量变多 + src 没出现过（修 #3）
      // 这里只负责把 provider 带回来的现场拼成人话。
      const r = await gen.fetchClip({
        segment,
        savePath: videoPath,
        tailPath,
        waitSeconds: Number(args.waitSeconds) || 900,
      })
      const before = r.before || { cards: 0 }

      // 异常即停（2026-11-06）：这几类失败不该继续下一段
      if (!r.ok) {
        const nextSeg = Number(args.segment) || 1
        const why = r.quota ? 'quota'
          : (PAGE_FIXED_RE.test(String(r.detail || '') + String(r.state?.lastText || '')) ? 'rejected'
            : (r.phase === 'timeout' ? 'timeout' : 'failed'))
        project.failStreak = Number(project.failStreak || 0) + 1
        const stopNow = why === 'quota' || why === 'rejected' || project.failStreak >= 2
        if (stopNow) {
          project.halt = {
            reason: why,
            text: String(r.detail || '').slice(0, 200),
            at: new Date().toISOString(),
            nextSegment: nextSeg,
          }
          saveProject(c.home, slug, project)
        }
        // 2026-12-01：超时不再让人干等 —— 明确告诉他"片子可能已经出来了，去页面取"，
        // 并给出取片后该怎么登记（含旧片闸提醒，避免抓到上一部）。
        if (why === 'timeout') {
          project.halt = {
            reason: 'timeout',
            text: '等待超时（' + Math.round((r.waitedMs || 0) / 1000) + 's）',
            at: new Date().toISOString(),
            nextSegment: nextSeg,
            manualHint: true,
          }
          saveProject(c.home, slug, project)
        }
      } else if (project.halt) {
        project.halt = null
        saveProject(c.home, slug, project)
      }

      if (r.phase === 'timeout') {
        const mins = Math.round((r.waitedMs || 0) / 60000)
        return {
          ok: false,
          phase: 'timeout',
          text: '⏱ 等超时了（' + (mins || 1) + ' 分钟）。\n'
            + '片子可能已经生成好了，只是插件没等到 —— 去豆包页面看看：\n'
            + '  1. 有视频卡 → 点开、下载，再用 doubao_clip_register 登记（它会挡旧片）\n'
            + '  2. 没有 → 这条还在排队，稍等再试；别急着重发（会重复烧额度）\n'
            + '项目已挂起（halt=timeout），处理完用 doubao_resume 继续。',
        }
      }

      if (r.phase === 'quota-before') {
        return {
          ok: false,
          text: `⛔ 豆包提示额度不够：${r.quotaText ? `「${r.quotaText}」` : '（页面出现额度拦截文案）'}\n`
            + '这一段没有生成，也没有消耗额度。换号 / 等额度恢复 / 开通订阅后再来。',
        }
      }
      if (r.phase === 'quota-wait') {
        const hit = r.quotaText
        return {
          ok: false,
          text: `⛔ 等片期间豆包返回额度拦截：${hit ? `「${hit}」` : '（页面出现额度拦截文案）'}\n`
            + '这一段没生成出来，别登记；等额度恢复或换号后重跑。',
        }
      }
      if (!r.found || !r.found.ok) {
        const st = r.state || pageState(await gen.status()) || {}
        return {
          ok: false,
          text: `⏳ 等了 ${Math.round(waitMs / 1000)} 秒仍没出现新卡片（动手前 ${before.cards} 张，生成中=${r.found?.state?.generating ? '是' : '否'}）。\n`
            + `页面尾部：${String(st.lastText || '').slice(-200)}`,
        }
      }

      const found = r.found
      const dl = r.dl || { ok: false, error: r.detail || '成片没下下来' }
      let tf = r.tf || { ok: false, error: r.detail || '尾帧没取到' }
      if (tf && !Array.isArray(tf.size)) tf = { ...tf, size: ['?', '?'] }

      // 用 pending 的确认时间估算实际生成耗时（豆包出片后才知道）
      const pending = project.pending?.[String(segment)]
      const minutes = pending?.confirmedAt
        ? Number(((Date.now() - new Date(pending.confirmedAt).getTime()) / 60000).toFixed(1))
        : null

      const lines = [`🎬 第 ${segment} 段抓取结果`]
      lines.push(dl.ok ? `成片：${dl.path}（${dl.via}，第 ${dl.attempt || 1} 次尝试${dl.bytes ? `，${Math.round(dl.bytes / 1024)} KB` : ''}）` : `成片：❌ ${dl.error}`)
      lines.push(tf.ok ? `尾帧：${tf.path}（取自 ${Number(tf.at).toFixed(2)}s / 全长 ${Number(tf.duration).toFixed(2)}s，${tf.size.join('×')}）` : `尾帧：❌ ${tf.error}`)
      if (minutes !== null) lines.push(`距确认：${minutes} 分钟`)
      if (found.waitedMs) lines.push(`等片耗时：${(found.waitedMs / 1000).toFixed(0)} 秒（卡片 ${before.cards} → ${found.cards}）`)
      lines.push('')
      lines.push(dl.ok && tf.ok
        ? `下一步：doubao_clip_register(segment=${segment}, file="${dl.path}", tailFrame="${tf.path}"${minutes !== null ? `, generateMinutes=${minutes}` : ''})`
        : '有一步没成功：成片没下下来就手动另存，尾帧抓不到就手动截最后一帧（必须是 10 秒处）。')

      return {
        ok: dl.ok && tf.ok,
        text: lines.join('\n'),
        video: dl.ok ? dl.path : null,
        tailFrame: tf.ok ? tf.path : null,
        generateMinutes: minutes,
      }
    },
  })

  /* ── 7.6 后期：ffmpeg ─────────────────────────────────────── */

  const ffmpegApi = async () => import('./ffmpeg.mjs')

  tool({
    name: 'doubao_tts',
    description: '合成语音（HTTP 调用本机 TTS 插件，不 import 对方包）。默认音色 zh-CN-XiaoyiNeural。'
      + '返回文本而不是音频时会明确报 E_TTS_NOT_AUDIO，不会把「发好了」当成功。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      text: { type: 'string', description: '要合成的文字' },
      segment: { type: 'number', description: '第几段（可选，只影响文件名）' },
      line: { type: 'number', description: '段内第几句（可选，只影响文件名）' },
      voice: { type: 'string', description: '音色（默认 zh-CN-XiaoyiNeural）' },
      rate: { type: 'string', description: '语速，如 +10% / -5%（默认 +0%）' },
      out: { type: 'string', description: '输出 mp3 路径（可选）' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      // 2026-11-04 修复同学修：原来只解构了 { c }，下面却用 slug → ReferenceError: slug is not defined。
      // 文件名带 项目-段-句：一次跑 6 句时，时间戳名根本分不清哪句是哪句（2026-11-02 提的）
      const parts = [slug]
      if (args.segment) parts.push(`seg${Number(args.segment)}`)
      if (args.line) parts.push(`line${Number(args.line)}`)
      const autoName = `${parts.join('-')}-${Date.now()}.mp3`
      const out = args.out || join(c.home, 'audio', autoName)
      const r = await ttsSpeak({ text: args.text, voice: args.voice, rate: args.rate, outFile: out })
      if (r.ok) return { ...r, text: `✅ 语音已生成：${r.file}（${Math.round(r.bytes / 1024)} KB，端口 ${r.port}）` }
      return { ok: false, error: r.error, text: `❌ ${r.error}\n${r.hint}` }
    },
  })

  tool({
    name: 'doubao_image_batch',
    description: '批量生成图片素材（做图文视频用）：一次给 N 段提示词，逐条发给豆包、等图出来、下载到 assets/images/。'
      + '串行执行（并发会把对话搞乱）。生成的图会按 img-01.png / img-02.png 命名。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      prompts: { type: 'string', description: '每张图一段提示词。JSON 数组字符串（["...","..."]）或换行分隔都行。' },
      outDir: { type: 'string', description: '输出目录；不填 = <状态目录>/assets/images' },
      waitSeconds: { type: 'number', description: '每张图最多等多久（默认 90 秒）' },
      refs: { type: 'string', description: '参考图路径（逗号或换行分隔）；QQ 发来的图先存到本机再把路径填这里。不填就一张都不挂。' },
      cdpUrl: { type: 'string', description: 'CDP 地址，默认 http://127.0.0.1:9333' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      // 2026-11-04 事故：这个参数原来是 type:'array'，装进 DSH 后整类工具都挂不上去
      // （24 个工具一个都进不了 schema）。改成字符串，自己解析。
      const prompts = parseList(args.prompts)
      if (!prompts.length) return { ok: false, text: '❌ prompts 是空的：给 JSON 数组或换行分隔的多段提示词。' }
      if (!prompts.length) return { ok: false, text: '❌ prompts 是空的：给一个字符串数组，每项一段提示词。' }

      const gen = await genProvider(args)
      const outDir = String(args.outDir || '').trim() || join(c.home, 'assets', 'images')

      const logs = []
      // 补丁④：参考图（角色卡/场景卡）。用 parseList 拆，只留真实存在的文件 ——
      // 路径写错时宁可不挂，也不要让浏览器去传一个不存在的文件。
      const refs = parseList(String(args.refs || '')).filter((x) => x && existsSync(x))
      const r = await generateBatch(gen, prompts, {
        outDir,
        waitSeconds: Number(args.waitSeconds) || 90,
        onLog: (m) => logs.push(m),
        refs,
      })

      if (!r.ok) {
        return {
          ok: false,
          text: `❌ 一张都没出成。\n${r.failed.map((x) => `  - #${x.index}: ${x.reason}`).join('\n')}\n`
            + '检查：豆包是否登录、对话是否被额度拦、waitSeconds 是否给够。',
          failed: r.failed,
        }
      }
      // 2026-11-07：返回本次对话 URL —— 登记角色时 source 必须填它，
      // 以前 agent 要再调一次 browser_status 去拿（昨天就卡在这一步）。
      let chatUrl = null
      try {
        const st = await gen.status()
        chatUrl = st?.url && /doubao\.com\/chat\//.test(st.url) ? st.url : null
      } catch { chatUrl = null }

      recordHistory(c.home, slug, { gate: 'G8-images', ok: true, summary: `${r.saved.length} 张` })
      return {
        ok: true,
        text: `🖼 批量出图：${r.saved.length}/${prompts.length} 张 → ${r.dir}\n`
          + r.saved.map((x) => `  #${x.index} ${x.file.split(/[\\/]/).pop()}（${Math.round(x.bytes / 1024)} KB）`).join('\n')
          + (r.failed.length ? `\n失败 ${r.failed.length} 张：${r.failed.map((x) => `#${x.index} ${x.reason}`).join('；')}` : ''),
        dir: r.dir,
        saved: r.saved,
        failed: r.failed,
      }
    },
  })

  tool({
    name: 'doubao_dub',
    description: '按成片节奏做后期配音。**BGM 必须用户自己提供（mp3/wav 路径），插件不内置任何音乐**——' +
      '不光是体积问题，更因为商用/发布用的 BGM 版权要用户自己负责。两种模式：replace=用 TTS 铺在时间轴上替换原声，'
      + 'keep=沿用豆包原声、只叠 BGM（字幕另走 doubao_subtitle）。时间轴按脚本每段时长+分镜顺序累计，'
      + '所以「第 5 秒才说话」的镜头，声音就从第 5 秒起。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      video: { type: 'string', description: '成片路径（doubao_concat 的产物）' },
      out: { type: 'string', description: '输出路径（可选）' },
      mode: { type: 'string', description: 'replace（默认，重配）| keep（沿用原声，只加 BGM）' },
      bgm: { type: 'string', description: 'BGM 文件路径——**必须用户自己提供**，插件不内置音乐（版权与体积都由用户负责）' },
      bgmDb: { type: 'number', description: 'BGM 增益 dB（默认 -18，负数=压低）' },
      voice: { type: 'string', description: '音色（默认 zh-CN-XiaoyiNeural）' },
      dryRun: { type: 'boolean', description: '只输出时间轴，不合成' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      // 声音方案闸（2026-11-04）：没人工确认过用后期配音，不许直接重配。
      const confirmedMode = process.env.DOUBAO_SKIP_AUDIO_GATE === '1' ? 'dub' : project.audio?.mode
      if (!confirmedMode) {
        return {
          ok: false,
          text: '⛔ 还没确定这一集用哪种声音。\n先 doubao_audio_confirm(mode="dub", confirmText="确定使用后期配音")。',
        }
      }
      if (confirmedMode !== 'dub' && String(args.mode || 'replace') !== 'keep') {
        return { ok: false, text: '⛔ 本项目确认的是「豆包原声」，不能在这里重配。要改先重新 doubao_audio_confirm。' }
      }
      const mode = String(args.mode || 'replace').trim() === 'keep' ? 'keep' : 'replace'
      // 与字幕同一套时间轴（修 bug①：按真实片段时长）
      const cues = timelineFromClips(project.script?.segments || [], project.clips, { overlapMs: 40 })
      if (!cues.length) return { ok: false, text: '❌ 脚本里没有任何台词/旁白，没什么可配的。' }

      const plan = cuesToScript(cues)
      if (args.dryRun === true) {
        return { ok: true, text: `🗒 时间轴（${cues.length} 条）\n${plan}`, cues }
      }
      if (mode === 'keep' && !args.bgm) {
        return {
          ok: false,
          text: '❌ 还差一个 BGM 文件。\n'
            + '插件**不内置任何音乐**（体积 + 版权都得用户自己负责），请先准备一个音频文件再传 bgm：\n'
            + '  bgm: "C:\\...\\雨夜.mp3"（mp3 / wav / m4a 都行）\n'
            + '建议 bgmDb 设 -18 左右，别盖住人声。',
        }
      }

      const out = String(args.out || '').trim() || join(c.home, 'clips', `${slug}-dub.mp4`)
      let lines = []
      if (mode === 'replace') {
        const audioDir = join(c.home, 'audio', `dub-${Date.now()}`)
        const failed = []
        for (let i = 0; i < cues.length; i += 1) {
          const cue = cues[i]
          const file = join(audioDir, `seg${cue.segment}-line${i + 1}.mp3`)
          const sp = await ttsSpeak({ text: cue.text, voice: args.voice, outFile: file })
          if (!sp.ok) { failed.push(`${cue.start}s ${cue.text.slice(0, 12)}：${sp.error}`); continue }
          lines.push({ file: sp.file, start: cue.start })
        }
        if (!lines.length) return { ok: false, text: `❌ 一条配音都没生成：\n${failed.join('\n')}` }
        if (failed.length) {
          return {
            ok: false,
            text: `⚠️ 有 ${failed.length} 条配音失败，为避免"缺句"先不合成：\n${failed.join('\n')}\n`
              + '（缺句比音画不同步更难受，所以这里直接中止。）',
            failed,
          }
        }
      }

      // BGM 允许写「名字」：用户在 QQ 里发过、辞辞用 doubao_bgm 收进归档后，
      // 这里只写「雨夜」就能找到，不用记绝对路径。
      let bgmPath = null
      if (args.bgm) {
        bgmPath = resolveBgm(c.home, args.bgm)
        if (!bgmPath) {
          const have = listBgm(c.home).map((x) => x.name).join('、') || '（还没有）'
          return {
            ok: false,
            text: `❌ 找不到 BGM「${args.bgm}」。\n现有：${have}\n`
              + '让用户把音频发到 QQ，然后先跑 doubao_bgm（action=add）把它收进归档。',
          }
        }
      }

      const r = mixDubbing({
        video: args.video, lines, mode,
        bgm: bgmPath,
        bgmDb: args.bgmDb === undefined ? -18 : Number(args.bgmDb),
        out,
      })
      if (!r.ok) return { ok: false, text: `❌ 合成失败：${r.error}` }

      recordHistory(c.home, slug, { gate: 'G9-dub', ok: true, summary: `${mode} · ${lines.length} 条` })
      return {
        ok: true,
        text: `🎙 配音完成（${mode === 'keep' ? '沿用原声' : '重配'}）：${r.out}\n`
          + `时间轴 ${cues.length} 条，配音 ${r.lines} 条${r.bgm ? `，BGM：${r.bgm}` : ''}\n`
          + `下一步：doubao_subtitle 烧字幕（若还没烧）\n\n${plan}`,
        out: r.out, cues, lines: r.lines,
      }
    },
  })

  tool({
    name: 'doubao_audio_confirm',
    description: '确定这一集用哪种声音方案（**必须人工确认，不能由 AI 自己选**）。'
      + 'mode=original 用豆包原声（后续只加字幕/BGM）；mode=dub 用后期配音（TTS + BGM + 字幕）。'
      + 'confirmText 必须包含「确定使用豆包原声」或「确定使用后期配音」。'
      + '没确认过调 doubao_subtitle / doubao_dub 会被拒。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      mode: { type: 'string', description: 'original（豆包原声）| dub（后期配音）' },
      confirmText: { type: 'string', description: '本人原话，含「确定使用豆包原声」或「确定使用后期配音」' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const mode = String(args.mode || '').trim()
      const txt = String(args.confirmText || '').trim()
      if (!['original', 'dub'].includes(mode)) {
        return { ok: false, text: '❌ mode 只能是 original（豆包原声）或 dub（后期配音）。' }
      }
      const phrase = mode === 'original' ? '确定使用豆包原声' : '确定使用后期配音'
      if (!txt.includes(phrase)) {
        return {
          ok: false,
          text: `⛔ 这一步必须本人拍板：confirmText 里要写「${phrase}」。\n`
            + '原因：豆包原声和后期配音是两条完全不同的成片，选错整片重做。',
        }
      }
      project.audio = { mode, confirmedAt: new Date().toISOString(), by: txt.slice(0, 100) }
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G9-audio', ok: true, summary: mode })
      return {
        ok: true,
        text: `✅ 声音方案已定：${mode === 'original' ? '豆包原声（只加字幕/BGM）' : '后期配音（TTS+BGM+字幕）'}\n`
          + (mode === 'original'
            ? '下一步：doubao_subtitle（字幕按成片真实时长对齐）'
            : '下一步：doubao_dub（按节奏配音）→ doubao_subtitle'),
        audio: project.audio,
      }
    },
  })

  tool({
    name: 'doubao_asr_subtitle',
    description: '按**原声实际发声**出字幕：切语音岛 → 逐岛 ASR → 过滤幻觉 → 烧字幕，原声 -c:a copy 保留。'
      + '适用"豆包只念了部分台词"的情况——脚本台词只作校对参考，条数和时间以实测为准。'
      + '不用按脚本均分，因为脚本写 9 句而实际只念 3 句时，6 条字幕会对着空气说话。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      video: { type: 'string', description: '成片路径（已拼接）' },
      out: { type: 'string', description: '输出路径（可选）' },
      thresholdDb: { type: 'number', description: '语音岛能量阈值（默认 -32dB）' },
      minGapSec: { type: 'number', description: '小于该间隙合并（默认 0.45s）' },
      minIslandSec: { type: 'number', description: '太短的岛丢弃（默认 0.35s）' },
      padStartSec: { type: 'number', description: '字幕提前量（默认 0.2s）' },
      padEndSec: { type: 'number', description: '字幕延后量（默认 0.4s）' },
      fontSize: { type: 'number', description: '字号（默认 14）' },
      dryRun: { type: 'boolean', description: '只出 srt 和报告，不烧字幕' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const audioMode = process.env.DOUBAO_SKIP_AUDIO_GATE === '1' ? 'original' : project.audio?.mode
      if (!audioMode) {
        return {
          ok: false,
          text: '⛔ 还没确定这一集用哪种声音。\n先让本人拍板：doubao_audio_confirm(mode="original", confirmText="确定使用豆包原声")',
        }
      }
      if (audioMode !== 'original') {
        return { ok: false, text: '⛔ 本项目确认的是「后期配音」；ASR 字幕只适用于豆包原声。先用 doubao_audio_confirm 改回 original。' }
      }

      const py = findPython(cfg())
      if (!py) {
        return {
          ok: false,
          text: '❌ 没有可用的 Python + faster-whisper。\n'
            + '安装：pip install faster-whisper\n'
            + '或用环境变量 DOUBAO_PYTHON 指向带该包的解释器。\n'
            + '（这是 ASR 字幕的硬依赖：不装就没法按原声出字幕。）',
        }
      }

      const r = transcribe({
        video: args.video, python: py,
        thresholdDb: args.thresholdDb, minGapSec: args.minGapSec, minIslandSec: args.minIslandSec,
        model: String(args.model || 'small'),
      })
      if (!r.ok) return { ok: false, text: `❌ ASR 失败：${r.error}\n${r.hint}` }

      const srtPath = join(c.home, 'clips', `${slug}-asr.srt`)
      writeFileSync(srtPath, toSrt(r.lines, { padStartSec: args.padStartSec, padEndSec: args.padEndSec }), 'utf8')

      if (args.dryRun === true) {
        return {
          ok: true, srt: srtPath, lines: r.lines, dropped: r.dropped,
          text: `🗒 ASR 出稿：${r.lines.length} 条（丢弃 ${r.dropped.length}）\n`
            + r.lines.map((l) => `  ${l.start.toFixed(1)}–${l.end.toFixed(1)}s  ${l.text}`).join('\n')
            + `\nsrt：${srtPath}`,
        }
      }

      const out = String(args.out || '').trim() || join(c.home, 'clips', `${slug}-asr.mp4`)
      // 2026-11-06：ASR 时间准、文本常听错（"这雨要下到什么时候"→"车瘀要吓到什么时候"）。
      // 用脚本台词做音近校正：相似度 > 0.5 换成脚本原文，并标 source=script-corrected。
      const scriptLines = []
      for (const sg of project.script?.segments || []) {
        for (const sh of sg.shots || []) {
          const v = String(sh['台词'] ?? '').trim()
          if (v && v !== '无') scriptLines.push(v)
        }
      }
      const fix = correctByScript(r.lines.map((l) => ({ start: l.start, end: l.end, text: l.text })), scriptLines)
      // 2026-11-20：ASR 会把同一句切成 2-3 条（时间相接、文本相似）→ 先合并，否则字幕闪三遍
      const merged = mergeSimilarCues(fix.cues, { maxGap: 0.4, minSim: 0.4 })
      const finalLines = merged.cues
      const cues = finalLines.map((l) => ({ start: Math.max(0, l.start - (Number(args.padStartSec) || 0.2)), end: l.end + (Number(args.padEndSec) || 0.4), text: l.text }))
      const b = burnSubs({ video: args.video, cues, out, fontSize: args.fontSize || 14 })
      if (!b.ok) return { ok: false, text: `❌ 烧字幕失败：${b.stderr}`, srt: srtPath }

      recordHistory(c.home, slug, { gate: 'G10-asr', ok: true, summary: `${r.lines.length} 条` })
      return {
        ok: true, srt: srtPath, out, lines: r.lines, dropped: r.dropped,
        text: `✅ 按原声出字幕：${finalLines.length} 条（丢弃 ${r.dropped.length} 条幻觉/无效，按脚本校正 ${fix.corrected} 条）\n`
          + `成片：${out}\nsrt：${srtPath}\n`
          + r.lines.map((l) => `  ${l.start.toFixed(1)}–${l.end.toFixed(1)}s  ${l.text}`).join('\n'),
      }
    },
  })

  tool({
    name: 'doubao_audio_balance',
    description: '响度平衡：把"音效盖过人声"压下去，并归一到发布平台标准的 -16 LUFS。'
      + '豆包给的是一条混好的音轨（人声和音效烧在一起），所以做不到"抽掉雨声"，'
      + '能做的是：切掉 90Hz 以下轰鸣、2–4k 提亮人声、压缩动态让持续大声退后、整体响度归一。',
    parameters: {
      project: { type: 'string', description: '项目名' },
      video: { type: 'string', description: '成片路径' },
      out: { type: 'string', description: '输出路径（可选）' },
      mode: { type: 'string', description: 'voice（默认，强调人声）| mix（只做响度归一）' },
      targetLufs: { type: 'number', description: '目标响度，默认 -16 LUFS' },
      presenceDb: { type: 'number', description: '2–4k 提亮 dB（默认 2）' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      const out = String(args.out || '').trim() || join(c.home, 'clips', `${slug}-balanced.mp4`)
      const fx = await ffmpegApi()
      const fp = (typeof fx.findFfmpeg === 'function' ? fx.findFfmpeg() : null) || 'ffmpeg'
      const target = args.targetLufs === undefined ? -16 : Number(args.targetLufs)
      const r = balanceAudio({
        video: args.video, out,
        mode: String(args.mode || 'voice'),
        targetLufs: target,
        presenceDb: args.presenceDb === undefined ? 2 : Number(args.presenceDb),
        ffmpegPath: fp,
      })
      if (!r.ok) return { ok: false, text: `❌ 响度平衡失败：${r.error}`, ...(r.before ? { before: r.before, after: r.after } : {}) }
      const before = r.before?.lufs ?? '测不到'
      const after = r.after?.lufs ?? '测不到'
      recordHistory(c.home, slug, { gate: 'G11-loudness', ok: true, summary: `${before} → ${after} LUFS` })
      // 2026-11-05：增益被底噪保护截住时，响度到不了目标 —— 必须说清，否则用户以为工具坏了
      const notes = []
      if (r.cappedBy != null) {
        notes.push(`最终响度 ${after} LUFS（目标 ${target}）：底噪保护把增益截在 +${r.cappedBy}dB，`
          + `再抬会把雨声一起放大。要更响请先做音源分离。`)
      }
      if (r.noiseRiseDb != null && r.noiseRiseDb > 0) {
        notes.push(`底噪变化 +${r.noiseRiseDb}dB（允许 ≤ +6）`)
      } else if (r.noiseRiseDb != null) {
        notes.push(`底噪变化 ${r.noiseRiseDb}dB（没被放大 ✅）`)
      }
      return {
        ok: true,
        text: `🔊 响度平衡完成：${out}\n`
          + `响度：${before} → ${after} LUFS（目标 ${target}）\n`
          + `增益：${r.gainDb > 0 ? '+' : ''}${r.gainDb} dB（需求 ${r.wantedDb > 0 ? '+' : ''}${r.wantedDb} dB）\n`
          + `模式：${r.mode}\n滤镜：${r.filters}\n`
          + (notes.length ? notes.join('\n') + '\n' : '')
          + '注意：豆包把人和音效混在一条轨里，这一步只能"让人声更突出"，不能真的删掉音效。',
        out, before, after, noiseRiseDb: r.noiseRiseDb, gainDb: r.gainDb,
      }
    },
  })

  tool({
    name: 'doubao_bgm',
    description: '管理 BGM 归档。用户在 QQ 里发来音频后，用它收进固定目录（<状态目录>/bgm/），'
      + '之后 doubao_dub 只要写名字就能用。action=list 看已有；action=add 收一份（file=桥接落盘的本机路径，或 url=直链）。'
      + '**插件自带音乐库是不可能的（版权+体积），所以永远是用户提供、这里只负责归档。**',
    parameters: {
      action: { type: 'string', description: 'list（默认）| add' },
      project: { type: 'string', description: '项目名（仅用于日志）' },
      file: { type: 'string', description: '桥接把音频落盘后的本机路径（action=add 时用）' },
      url: { type: 'string', description: '音频直链（action=add 时用，和 file 二选一）' },
      name: { type: 'string', description: '归档名（默认取文件名）。之后 doubao_dub 用这个名字引用' },
    },
    async execute(args) {
      const { c, slug } = openProject(args.project)
      const action = String(args.action || 'list').trim()
      if (action === 'list') {
        const list = listBgm(c.home)
        if (!list.length) {
          return {
            ok: true,
            text: '📂 BGM 归档还是空的。\n让用户把音频发到 QQ，再用 doubao_bgm（action=add）收进来。',
            dir: bgmDir(c.home),
          }
        }
        return {
          ok: true,
          text: `📂 BGM 归档（${list.length} 首）\n` + list.map((x) => `  ${x.name}  ${Math.round(x.bytes / 1024)} KB`).join('\n'),
          items: list,
        }
      }
      if (action !== 'add') return { ok: false, text: `❌ 不认识的 action：${action}（只有 list / add）` }

      const r = await addBgm(c.home, { file: args.file, url: args.url, name: args.name })
      if (!r.ok) return { ok: false, text: `❌ 收 BGM 失败：${r.error}` }

      recordHistory(c.home, slug, { gate: 'G8-bgm', ok: true, summary: r.name })
      const how = { url: '从链接下载', copy: '从本机复制', already: '本来就在归档里' }[r.via] || r.via
      return {
        ok: true,
        text: `✅ 已收进归档：${r.name}（${Math.round(r.bytes / 1024)} KB，${how}）\n`
          + `路径：${r.file}\n`
          + `用的时候：doubao_dub(..., bgm: "${r.name}")`,
        name: r.name, file: r.file,
      }
    },
  })

  tool({
    name: 'doubao_ffmpeg_status',
    description: '看 ffmpeg 装没装、版本、路径。后期取帧/拼接/压片都靠它。',
    parameters: {
      ffmpegPath: { type: 'string', description: '可选：手动指定 ffmpeg.exe 路径' },
    },
    async execute(args) {
      const f = await ffmpegApi()
      const v = f.version(args.ffmpegPath)
      if (!v.ok) {
        return {
          ok: false,
          text: '❌ 没找到 ffmpeg。\n'
            + '便携版装在 ~/.dsh/tools/ffmpeg/bin/，或设环境变量 FFMPEG_PATH，或在设置里填路径。',
        }
      }
      return { ok: true, text: `🎞 ${v.version}\n路径：${v.path}`, path: v.path, version: v.version }
    },
  })

  tool({
    name: 'doubao_tail_frame',
    description: '用 ffmpeg 精确取尾帧（默认片尾前 0.05 秒，可手动指定秒数）。比浏览器 canvas 准，且不受播放器状态影响。',
    parameters: {
      video: { type: 'string', description: '视频文件路径' },
      out: { type: 'string', description: '输出 png 路径；不填就放在同目录 <名字>-tail.png' },
      atSeconds: { type: 'number', description: '取第几秒；不填 = 时长 - 0.05' },
      ffmpegPath: { type: 'string', description: '可选：ffmpeg.exe 路径' },
    },
    async execute(args) {
      const f = await ffmpegApi()
      const video = String(args.video || '').trim()
      if (!video) return { ok: false, text: '❌ 没给 video 路径' }
      const out = String(args.out || '').trim() || video.replace(/\.[^.]+$/, '') + '-tail.png'
      const r = f.tailFrame(video, out, { atSeconds: args.atSeconds, ffmpegPath: args.ffmpegPath })
      if (!r.ok) return { ok: false, text: `❌ 取帧失败：${r.error}` }
      return {
        ok: true,
        text: `✅ 尾帧已取出\n文件：${r.path}\n取自 ${Number(r.at).toFixed(2)}s / 全长 ${Number(r.duration).toFixed(2)}s · ${r.size.join('×')}`,
        path: r.path,
      }
    },
  })

  tool({
    name: 'doubao_concat',
    description: '把项目里已登记的片段**按段序拼接**成整片（统一重编码到同规格，避免接缝花屏）。后期合成就靠这一步。',
    parameters: {
      out: { type: 'string', description: '输出路径；不填 = <状态目录>/clips/成片.mp4' },
      width: { type: 'number', description: '目标宽；不填则按项目画幅（9:16→1080，16:9→1920）' },
      height: { type: 'number', description: '目标高；不填则按项目画幅（9:16→1920，16:9→1080）' },
      overlapMs: { type: 'number', description: '接缝裁切毫秒（默认 40）：上一段尾帧=下一段首帧，硬拼会重复一帧' },
      cuts: { type: 'string', description: '按段粗剪，JSON 数组： [{"segment":1,"start":0.2,"trimEnd":0.3}]；也可写进 clip.trimStart/trimEnd' },
      allowPartial: { type: 'boolean', description: '允许缺段（默认 false，缺段拒绝）' },
      episode: { type: 'number', description: '（这一集）集号；填了会自动命名成 <项目>-EP<集>-<WxH>.mp4' },
      transition: { type: 'string', description: '转场类型：none / fade / wipeleft / slideleft / dissolve …（ffmpeg xfade 的名字）。默认 none=硬切' },
      flattenDrift: { type: 'boolean', description: '拼接前先把每段的段内亮度漂移拉平（默认 false；登记时提示建议开就开）' },
      transitionMs: { type: 'number', description: '转场时长毫秒（默认 300）' },
      project: { type: 'string', description: '项目名' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segs = project.script?.segments?.length || 0
      const keys = Object.keys(project.clips || {}).map(Number).sort((a, b) => a - b)
      if (!keys.length) return { ok: false, text: '❌ 还没有登记任何片段：先把各段 clip_register 完。' }

      const missing = []
      for (let i = 1; i <= segs; i += 1) if (!project.clips[i]) missing.push(i)
      if (missing.length && args.allowPartial !== true) {
        return {
          ok: false,
          text: `❌ 第 ${missing.join('、')} 段还没登记，缺段不许先拼（否则后半截会错位）。\n`
            + '确实要只拼已登记的段，传 allowPartial: true。',
        }
      }

      let files = keys.map((k) => project.clips[k].file)
      // 2026-11-28：段内亮度漂移（跑着跑着变亮/变色）—— 拼接前逐段拉平。
      // 原来只在 clip_register 里提示"建议开 flattenDrift"，但 concat 根本没有这个开关（死提示）。
      if (args.flattenDrift) {
        try {
          const fxD = await ffmpegApi()
          const fpD = (typeof fxD.findFfmpeg === 'function' ? fxD.findFfmpeg() : null) || 'ffmpeg'
          const flatDir = join(c.home, 'clips', '_flat')
          mkdirSync(flatDir, { recursive: true })

          // 2026-12-01（修复同学实测）：顺序反了。
          // 原来只做"段内拉平"→ 每段各拉回自己的首帧，段间差反而被放大（8.1 → 12.7）。
          // 正确顺序：**先段间归一到基准段，再逐段拉平段内**。
          let staged = []
          for (const k of keys) staged.push(project.clips[k].file)
          const notes = []

          const planX = lumaPlan(staged, { ffmpegPath: fpD })
          if (planX.ok) {
            const lx = applyLuma(staged, planX, { ffmpegPath: fpD, outDir: flatDir })
            if (lx.ok) {
              staged = lx.files
              if ((lx.copies || []).length) notes.push('段间归一 ' + lx.copies.length + ' 段')
            }
          }

          const outs = []
          for (let i = 0; i < keys.length; i += 1) {
            const src = staged[i]
            const k = keys[i]
            const di = driftInfo(src, { ffmpegPath: fpD })
            if (!di.ok || !di.drifting) { outs.push(src); notes.push('第' + k + '段段内不漂'); continue }
            const dst = join(flatDir, (src.split(/[\\/]/).pop() || 'seg').replace(/\.[^.]+$/, '') + '-flat.mp4')
            const r = flattenDrift(src, di, { ffmpegPath: fpD, out: dst })
            if (r.ok) { outs.push(dst); notes.push('第' + k + '段 漂 ' + di.yRange + ' → ' + (r.after && r.after.range != null ? r.after.range : '?')) }
            else { outs.push(src); notes.push('第' + k + '段 拉平失败：' + String(r.error || '').slice(0, 60)) }
          }
          files = outs
          console.log('[flattenDrift] ' + notes.join(' | '))
        } catch (e) { /* 失败就按原片拼 */ }
      }
      // 2026-11-04 修复同学修：原来 nameDefault(1568) 先用了 width/height，而它们在 1571/1572 才声明
      // → 只要传了 episode 就 TDZ 崩（Cannot access 'width' before initialization）。先把宽高算出来。
      const wh = resolveWH(project.styleLock?.aspectRatio, { width: 1080, height: 1920 })
      const width = Number(args.width) || wh.width
      const height = Number(args.height) || wh.height
      // 输出标准化命名（2026-11-04）：杂乱的成片名是后期整理的大头成本。
      // 给了 episode 就按 <项目>-EP<集>-<WxH>.mp4 落盘，并在 exports/ 留一份。
      const ep = args.episode === undefined || args.episode === '' ? '' : String(args.episode).trim()
      const nameDefault = ep ? `${slug}-EP${ep}-${width}x${height}.mp4` : '成片.mp4'
      const out = String(args.out || '').trim() || join(c.home, 'clips', nameDefault)

      // 粗剪：参数优先，其次读 clip 上固化的 trimStart/trimEnd
      const cutsInput = parseList(args.cuts)
      const cuts = cutsInput.length
        ? args.cuts
        : keys.map((k) => ({
          segment: k,
          start: Number(project.clips[k]?.trimStart) || 0,
          trimEnd: Number(project.clips[k]?.trimEnd) || 0,
        })).filter((x) => x.start > 0 || x.trimEnd > 0)

      const f = await ffmpegApi()
      const overlapMs = args.overlapMs === undefined ? 40 : Number(args.overlapMs) || 0
      // 2026-12-01：transition='auto' —— 先看接缝，差到 <0.8 就自动上 0.3s fade，
      // 好的接缝保持硬切（不无脑全加转场）。
      let transition = String(args.transition || '').trim()
      if (transition === 'auto') {
        const fpA = (typeof f.findFfmpeg === 'function' ? f.findFfmpeg() : null) || 'ffmpeg'
        const sr = seamReport(files, { ffmpegPath: fpA })
        const worst = (sr.seams || []).reduce((m, s) => (s.ssim == null ? m : Math.min(m, s.ssim)), 1)
        transition = worst < 0.8 ? 'fade' : ''
      }
      const r = (typeof f.concatCut === 'function' ? f.concatCut : f.concat)(files, out, {
        width, height, overlapMs, cuts,
        transition,
        transitionMs: Number(args.transitionMs) || 300,
      })
      if (!r.ok) return { ok: false, text: `❌ 拼接失败：${r.error}` }

      // 2026-11-26：拼完自动给接缝数据（只报，不改片）—— 四段硬切"顿一下"就是接缝问题
      let seamInfo = null
      try {
        const fx2 = await ffmpegApi()
        const fp2 = (typeof fx2.findFfmpeg === 'function' ? fx2.findFfmpeg() : null) || 'ffmpeg'
        const segFiles = []
        for (const k of Object.keys(project.clips || {}).sort((a, b) => Number(a) - Number(b))) {
          const f = project.clips[k]?.file
          if (f && existsSync(f)) segFiles.push(f)
        }
        if (segFiles.length >= 2) seamInfo = seamReport(segFiles, { ffmpegPath: fp2 })
      } catch { seamInfo = null }

      recordHistory(c.home, slug, { gate: 'G7-concat', ok: true, summary: `${r.segments} 段` })
      return {
        ok: true,
        text: `🎬 拼接完成：${r.path}\n段序：${keys.join(' → ')}（共 ${r.segments} 段）\n`
          + `成片：${Number(r.meta?.duration || 0).toFixed(2)}s · ${r.meta?.width}×${r.meta?.height} · ${r.meta?.fps}fps\n`
          + `接缝：裁掉 ${r.trimmedMs ? `${r.trimmedMs.toFixed(0)}ms` : '未裁'} · 粗剪 ${cuts.length} 段 · 转场：${r.transition ? `${r.transition.type} ${r.transition.ms}ms` : '硬切'}`
        // 2026-11-26：把每处接缝的 SSIM 与建议直接给出来（只报数据，改不改鱼定）
        + ((seamInfo && seamInfo.ok && (seamInfo.seams || []).length)
          ? '\n\n🔗 接缝体检：\n' + seamInfo.seams.map((s) =>
            `  ${s.at}s  第${s.from}→${s.to}段  SSIM ${s.ssim == null ? '?' : s.ssim.toFixed(2)}  ${s.hint}`).join('\n')
          : '\n\n（接缝体检不可用：段数不足或抽帧失败）'),
        path: r.path,
        segments: r.segments,
        seams: seamInfo && seamInfo.ok ? seamInfo.seams : null,
      }
    },
  })

  tool({
    name: 'doubao_browser_status',
    description: '看豆包网页现在是什么状态：连没连上、在哪个对话、输上框里有没有草稿、是不是正在生成。只读，不会动任何东西。',
    parameters: {
      cdpUrl: { type: 'string', description: 'CDP 地址，默认 http://127.0.0.1:9333' },
    },
    async execute(args) {
      const gen = await genProvider(args)
      const st = pageState(await gen.status())
      if (!st) return { ok: false, text: '❌ 连不上豆包页面：先确认带调试端口的浏览器开着，再重试。' }
      return {
        ok: true,
        text: `🖥 豆包页面：${st.title}\n${st.url}\n`
          + `输入框：${st.composer ? '在' : '没找到'}\n`
          + `草稿：${st.draftText ? st.draftText.slice(0, 80) : '（空）'}\n`
          + `正在生成：${st.generating ? '是（别插队）' : '否'}\n`
          + `文件输入口：${st.fileInputs} 个`
          + (st.fingerprintOk === false
            ? `\n\n⚠️ 页面结构不对：${(st.missing || []).map((m) => m.label).join('、')} 没了。`
              + '\n豆包很可能改版了 —— 这时候继续点只会静默出错。先告诉我，我改选择器。'
            : ''),
        state: st,
      }
    },
  })

  tool({
    name: 'doubao_browser_stage',
    description: '把该段的图片上传到豆包、把提示词写进输入框——**但不发送**。发送要另外过 doubao_browser_send 的审计+确认。'
      + '默认会用 doubao_shot_check 拼好的那段原文；传 promptText 则用你给的（仍建议先跑 doubao_prompt_audit）。',
    parameters: {
      segment: { type: 'number', description: '第几段（从 1 开始）' },
      shotIndex: { type: 'number', description: '段内第几个分镜（默认 0）' },
      promptText: { type: 'string', description: '可选：要写进去的原文；不传就用插件拼好的' },
      project: { type: 'string', description: '项目名' },
      cdpUrl: { type: 'string', description: 'CDP 地址' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segIndex = Math.max(1, Number(args.segment) || 1)
      const shotIndex = Math.max(0, Number(args.shotIndex) || 0)
      const shot = project.script?.segments?.[segIndex - 1]?.shots?.[shotIndex]
      if (!shot) return { ok: false, text: `❌ 找不到第 ${segIndex} 段 #${shotIndex} 的分镜：先 doubao_shot_check。` }

      const pending = project.pending?.[String(segIndex)]
      if (!pending) return { ok: false, text: `❌ 第 ${segIndex} 段还没过 doubao_shot_check。` }

      const gen = await genProvider(args)
      const st = pageState(await gen.status())
      if (!st) return { ok: false, text: '❌ 连不上豆包页面：先确认带调试端口的浏览器开着，再重试。' }
      if (st.generating) return { ok: false, text: '⏸ 豆包正在生成上一条视频，先等它出来再说（插队会被拒或串味）。' }

      // 清单实时算（2026-11-06 P0-3）：pending.requiredUploads 是 shot_check 那刻的快照，
      // 脚本/角色改过就过期（"一段只有两个角色却传了四张"）。这里按当前分镜重算。
      const _seg = project.script?.segments?.[segIndex - 1]
      const _shot = _seg?.shots?.[shotIndex] || _seg?.shots?.[0]
      const _roles = toMap(project.roles)
      const _scenes = toMap(project.scenes)
      const _live = []
      const _scene = _scenes.get(String(_shot?.['场景'] ?? '').trim())
      if (_scene?.file) _live.push(_scene.file)
      for (const _n of splitNames(_shot?.['主角'])) {
        const _r = _roles.get(_n)
        const _ref = _r?.cardRef || _r?.reference || _r?.file
        if (_ref) _live.push(_ref)
      }
      const _prev = (project.clips || {})[segIndex - 1]
      if (_prev?.tailFrame) _live.push(_prev.tailFrame)
      const uploads = _live.length ? [...new Set(_live)] : (pending.requiredUploads || [])
      const text = String(args.promptText || '').trim() || buildShotPrompt(shot, {
        segIndex,
        roles: toMap(project.roles),
        scenes: toMap(project.scenes),
        clips: project.clips,
        durationSeconds: project.script?.segments?.[segIndex - 1]?.durationSeconds,
        aspectRatio: project.styleLock?.aspectRatio,
        styleLock: project.styleLock,
        styleBlockMode: c.styleBlockMode,
        // 2026-11-02 修：stage 这处也要带模型名，否则"暂存的文本"和"审计的文本"不一致
        modelName: project.model?.name,
      })
      // 上传 + 写稿是 provider 的一个动作（上传在前、写稿在后，顺序别反）
      const staged = await gen.stage({ uploads, promptText: text })
      if (staged.ok === false) return { ok: false, text: `❌ 上传/写入失败：${staged.error || '浏览器没连上'}` }
      await gen.shot(join(c.home, `stage-seg${segIndex}.png`))
      const attachRes = { attached: staged.attached ?? uploads.length }
      const fillRes = { draftLength: staged.draftLength ?? text.length }

      const prompt = text.startsWith('@') ? text : `（缺 @ 行！）\n${text}`
      return {
        ok: true,
        text: `✅ 已上传 ${attachRes.attached} 张、已写进输入框 ${fillRes.draftLength} 字（**没有按发送**）\n\n`
          + `截图：${join(c.home, `stage-seg${segIndex}.png`)}\n`
          + `开头：${prompt.slice(0, 120)}\n\n`
          + '下一步：对着截图核对 @ 与图是否都在，然后 doubao_prompt_audit → 本人说「确定生成视频」→ doubao_browser_send。',
        attached: uploads,
        draftLength: fillRes.draftLength,
      }
    },
  })

  tool({
    name: 'doubao_browser_send',
    description: '把已经写进输入框的内容发送出去。必须同时满足：该段审计通过（auditHash 对得上）+ 本人明确说「确定生成视频」。'
      + '发送即开始消耗额度，所以这道闸刻意做得很窄。',
    parameters: {
      segment: { type: 'number', description: '第几段' },
      confirmText: { type: 'string', description: '本人原话，必须含「确定生成视频」' },
      auditHash: { type: 'string', description: 'doubao_prompt_audit 返回的 auditHash' },
      confirmAfterSend: { type: 'string', description: '可选：发送后再补一句话（例如豆包要求确认时回「确认生成视频」）' },
      project: { type: 'string', description: '项目名' },
      cdpUrl: { type: 'string', description: 'CDP 地址' },
    },
    async execute(args) {
      const { c, slug, project } = openProject(args.project)
      const segment = Number(args.segment) || 0
      const pending = project.pending?.[String(segment)]

      if (!pending) return { ok: false, text: `❌ 第 ${segment} 段没有待生成记录。` }
      if (!pending.auditHash) return { ok: false, text: '⛔ 还没过 doubao_prompt_audit，不许发送。' }
      if (String(args.auditHash || '').trim() !== pending.auditHash) {
        return { ok: false, text: `⛔ auditHash 对不上（应为 ${pending.auditHash}）：改过字或换过图就得重审。` }
      }
      // 批量授权（0.1.6）：授权有效时不要求逐段重说；脚本改过则作废
      const bt = project.batch
      const batchOk = !!bt && Number(bt.used) < Number(bt.maxSegments)
        && Number(bt.scriptVersion) === (Number(project.scriptVersion) || 1)
      if (!batchOk && !/确定生成视频/.test(String(args.confirmText || ''))) {
        return { ok: false, text: '⛔ 没有本人授权：要求本人在对话里明确说「确定生成视频」。' }
      }

      const gen = await genProvider(args)
      const before = pageState(await gen.status())
      if (!before) return { ok: false, text: '❌ 连不上豆包页面：先确认带调试端口的浏览器开着，再重试。' }
      if (before.generating) return { ok: false, text: '⏸ 正在生成中，不能再发。' }
      if (!before.draftText) return { ok: false, text: '❌ 输入框是空的：先跑 doubao_browser_stage。' }

      // 重试闸（2026-11-04）：同一段已经发过 N 次时，第 N+1 次要么是自动重试（配额内），
      // 要么必须本人说「确定重试」。自动重试上限默认 1 —— 每次重试都在烧额度。
      // 异常即停（2026-11-06）：整批被停过就拒绝，直到 doubao_resume 或本人重新授权
      if (project.halt && !args.forceResume) {
        return {
          ok: false,
          text: '⛔ 这一批已经停了：' + (project.halt.reason === 'rejected' ? '平台拒绝了上一段' : project.halt.reason)
            + '\n原因：' + String(project.halt.text || '').slice(0, 120)
            + '\n处理：排查后跑 doubao_resume 从第 ' + (project.halt.nextSegment || '?') + ' 段接上。',
          halted: true,
        }
      }

      // 风控自保（2026-11-04）：日限额 + 随机间隔。机器人的固定节奏是封号的第一步。
      const q = checkQuota(c.home, {
        dailyLimit: c.dailyCallLimit, minGapSec: c.minGapSec, maxGapSec: c.maxGapSec,
      })
      if (!q.ok) return { ok: false, text: `⛔ ${q.reason}`, guard: { count: q.count, limit: q.limit } }
      if (q.waitMs && q.waitMs > 3000) {
        await new Promise((r) => setTimeout(r, Math.min(q.waitMs, 180000)))
      }

      const prevRetries = Number(pending.retries) || 0
      const alreadySent = !!pending.sentAt
      if (alreadySent && prevRetries > c.maxAutoRetries
          && !/确定重试/.test(String(args.confirmText || ''))) {
        return {
          ok: false,
          text: `⛔ 第 ${segment} 段已经发过 ${prevRetries + 1} 次（自动重试上限 ${c.maxAutoRetries}）。\n`
            + '再试一次要本人点头：confirmText 里写「确定重试」。\n'
            + '（每次重试都消耗额度，所以第 2 次起不再自动放行。）',
          retries: prevRetries,
        }
      }

      // 发送（内部会验"草稿真的空了"）+ 豆包追问时补一句确认，都在 provider.submit 里做完
      const sendRes = await gen.submit({ confirmAfterSend: args.confirmAfterSend })
      const after = pageState(await gen.status()) || { draftText: '' }

      if (!sendRes.ok) {
        // 没真发出去：不写 confirmedAt、不动草稿、不补发确认。
        // 这条是 2026-11-01 事故的直接修复（提示词被「确认生成视频」覆盖）。
        return {
          ok: false,
          text: `⛔ 没发出去（草稿还剩 ${String(after.draftText || '').length} 字，Enter 可能只换了行）。\n`
            + '现场已保留：状态没改、提示词没清。手动点一下发送键，或再跑一次 doubao_browser_send。',
          draftLeft: after.draftText || '',
          clickedSendButton: !!sendRes.clicked,
        }
      }

      pending.confirmedAt = new Date().toISOString()
      pending.sentAt = pending.confirmedAt
      pending.retries = prevRetries + 1
      if (batchOk) { bt.used = Number(bt.used) + 1 }
      project.failStreak = 0   // 发出去就算正常，清连续失败计数
      try { commitCall(c.home) } catch { /* 记账失败不阻断发送 */ }
      pending.confirmText = String(args.confirmText).slice(0, 100)
      project.pending[String(segment)] = pending
      saveProject(c.home, slug, project)
      recordHistory(c.home, slug, { gate: 'G4.7-send', ok: true, summary: `seg${segment}` })

      // 豆包侧：每条生成都要一句「确认生成视频」（平台要求，和 QQ 那边的授权无关）。
      // 默认自动补发；显式传空字符串可以关掉。这一步在 provider.submit 里做完了。
      const confirmRes = sendRes.confirmText ? { text: sendRes.confirmText } : null

      return {
        ok: true,
        text: `📤 已发送 · 第 ${segment} 段（${pending.confirmedAt}）\n`
          + `发送前草稿：${before.draftText.length} 字\n`
          + (confirmRes
            ? (sendRes.confirmSent === false
              // 2026-11-04：补发确认失败必须说出来，否则用户以为在生成、其实豆包在等那句确认
              ? `⚠️ 补充发送失败：${sendRes.confirmError || confirmRes.text}\n   豆包可能还在等「确认生成视频」，请在页面上手动补一句。\n`
              : `补充发送：${confirmRes.text}\n`)
            : '')
          + (sendRes.generating === false
            ? '⚠️ 提示词已发出，但页面还没显示「生成中」——先看一眼是不是在等确认或撞了额度。\n'
            : '')
          + `计时开始：正常 ${c.genMinMinutes}–${c.genMaxMinutes} 分钟出片；超过 ${c.genMaxMinutes} 分钟登记会被判不正常。\n`
          + '出片后取最后一帧截图 → doubao_clip_register。',
        status: after,
      }
    },
  })



  tool({
    name: 'doubao_gate_table',
    description: '打印这套 SOP 的全部判定条件（Gate 编号 → 判据 → 失败动作），写文档、跟人对齐口径时用。只读，不改任何状态。',
    parameters: {},
    async execute() {
      const table = `G0 风格锁 ｜ 在写脚本之前锁定 artStyle/palette/material/lens/forbidden；全片只有这一处定义 ｜ 缺 → 不许进第 1 节
G1 脚本    ｜ 每段 ${cfg().minSegmentSeconds}–${cfg().maxSegmentSeconds}s（且不超所选模型上限）、每段 ≥${cfg().minShotsPerSegment} 分镜、12 字段写满、无占位符、表情≠感情、有台词不铺旁白、相邻段不重复 ｜ 打回，重做这一段
G2 角色卡  ｜ 名字在脚本里、kind=reference、有文件/外貌/服装 ｜ 打回；设定卡不得当参考图
G3 场景卡  ｜ 名字不带景别、画面里没人、有文件 ｜ 打回
G4 生成前  ｜ 风格锁 + 各角色参考图 + 场景卡 + 上一段尾帧齐备 ｜ 打回；齐了才吐提示词
G4.5 审计  ｜ 实际粘贴的文本必须带上全部 @、12 字段与脚本逐字一致、上传清单齐全 ｜ 打回；拿不到 auditHash
G4.6 确认  ｜ 本人明确说「确定生成视频」+ auditHash 对得上 ｜ 没有 → 不许生成
G5 片段    ｜ 时长 ${cfg().minSegmentSeconds}–${cfg().maxSegmentSeconds}s、尾帧取在段末、从确认到登记 ${cfg().genMinMinutes}–${cfg().genMaxMinutes} 分钟 ｜ 超 ${cfg().genMaxMinutes} 分钟 → 作废重来
G6 重试    ｜ 同一闸门最多 ${cfg().maxAttempts} 次；第 ${cfg().maxAttempts + 1} 次必须本人确认 ｜ 转人工`

      return {
        ok: true,
        text: '判定条件总表（与《大肥鱼豆包制作视频》v2 第 8 节一致）\n\n' + table
          + '\n\n补充口径：\n'
          + '- 模型：默认 Seedance 2.0 Mini（≤10s）· Fast（≤10s）· 2.0（需会员 ≤15s）· 2.5（需会员 ≤30s）；换模型必须本人指定\n- 一段 = 5–30 秒（受模型上限约束）= 一次豆包生成 = 一个独立片段；片段各自生成，**后期按段序拼接**\n'
          + '- 段内 ≥3 个分镜是表演节拍，不是硬切三刀；要硬切必须在「运镜」里写明\n'
          + '- 每次生成前必须本人在对话里说「确定生成视频」（doubao_generate_confirm）\n'
          + `- 一条片段的生成验收窗口 ${cfg().genMinMinutes}–${cfg().genMaxMinutes} 分钟：超过按不正常作废，不足只提示\n`
          + '- @ 后面的文字必须等于文件名（去扩展名）\n'
          + '- 台词优先级：人物说话 ＞ 旁白 ＞ 内心旁白\n'
          + '- 角色卡分「设定卡（给人看）」和「参考图（给模型看）」，视频只用后者\n'
          + '- 后期统一补：配音（跨片段同角色同音色）/ 字幕 / AIGC 显式标识',
      }
    },
  })
}
