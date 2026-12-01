/**
 * lib/asr.mjs —— 按原声语音岛出字幕（2026-11-04，采纳修复同学的实测方案）
 * ============================================================================
 * 为什么不用"脚本台词均分"那一套（我原来的做法）：
 *   film26 真机实测：脚本 9 句台词，豆包**只念了 3 句**。按脚本均分排 9 条字幕，
 *   就有 6 条在对着空气说话 —— 偏差 5.8~6.8 秒，比"算得准不准"严重得多。
 *
 * 所以改成：
 *   ① 先按能量切「语音岛」（0.1s RMS，阈值 -32dB，间隙 <0.45s 合并）
 *   ② 逐岛喂 whisper —— 不要整段喂，长静音会让时间戳漂到离谱
 *   ③ 幻觉过滤：纯音效段 whisper 会吐"字幕by索兰娅""请不吝点赞"这类固定短语
 *   ④ 找不到 python / faster-whisper 时**明确报错 + 给安装命令**，不静默降级
 * ============================================================================
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, '..', 'scripts', 'asr_run.py')

/** whisper 在无语音处的高频幻觉，命中即丢（可继续补） */
export const HALLUCINATIONS = [
  '字幕by索兰娅', '字幕由索兰娅提供', '请不吝点赞', '订阅转发', '打赏支持明镜与点点栏目',
  '谢谢观看', '谢谢大家', '下期再见', '明镜与点点', '請不吝點贊',
]

/** 繁体/标点规范化（他实测发现 '你到底是什麼?' 会原样吐出来） */
/** 常用繁→简（2026-11-28：原来只有 3 条，用户字幕里"筆/裡/間"全露出来了） */
const T2S_WORDS = [
  ['說話', '说话'], ['時間', '时间'], ['什麼', '什么'], ['這裡', '这里'],
  ['那兒', '那儿'], ['這兒', '这儿'], ['哪裡', '哪里'], ['這么', '这么'],
]
const T2S_CHARS = '這筆錢裡個們對沒會來開關進過還為於後髮幹幾樣點兒處讓給著誰東車頭聲聽見覺學問題實現發長該應場邊剛帶臉淚傷氣熱親愛萬與從變認識記憶夢願買賣貴輕麼單'
const T2S_MAP = {
  這: '这', 筆: '笔', 錢: '钱', 裡: '里', 個: '个', 們: '们', 對: '对', 沒: '没', 會: '会',
  來: '来', 開: '开', 關: '关', 進: '进', 過: '过', 還: '还', 為: '为', 於: '于', 後: '后',
  髮: '发', 幹: '干', 幾: '几', 樣: '样', 點: '点', 兒: '儿', 處: '处', 讓: '让', 給: '给',
  著: '着', 誰: '谁', 東: '东', 車: '车', 頭: '头', 聲: '声', 聽: '听', 見: '见', 覺: '觉',
  學: '学', 問: '问', 題: '题', 實: '实', 現: '现', 發: '发', 長: '长', 該: '该', 應: '应',
  場: '场', 邊: '边', 剛: '刚', 帶: '带', 臉: '脸', 淚: '泪', 傷: '伤', 氣: '气', 熱: '热',
  親: '亲', 愛: '爱', 萬: '万', 與: '与', 從: '从', 變: '变', 認: '认', 識: '识', 記: '记',
  憶: '忆', 夢: '梦', 願: '愿', 買: '买', 賣: '卖', 貴: '贵', 輕: '轻', 麼: '么', 單: '单',
  說: '说', 話: '话', 時: '时', 間: '间', 驚: '惊', 嚇: '吓', 緊: '紧', 張: '张', 難: '难',
  讓: '让', 獨: '独', 誰: '谁', 疼: '疼', 哭: '哭', 笑: '笑', 恨: '恨', 怕: '怕', 遠: '远', 近: '近',
}

/** 繁 → 简：先整词，再单字 */
export function toSimplified(s) {
  let out = String(s || '')
  for (const [a, b] of T2S_WORDS) out = out.split(a).join(b)
  let r = ''
  for (const ch of out) r += T2S_MAP[ch] || ch
  return r
}

export function normalizeText(s) {
  return toSimplified(s)
    .replace(/[?？!！,，。.\s]+$/g, '')
    .replace(/\s+/g, '')
    .trim()
}

/**
 * 2026-11-04 修复同学补：DSH 自带解释器要进候选。
 * 实测这台机器 PATH 上的 `python.exe` 是**微软商店占位符**（WindowsApps 下的 0 字节转发器），
 * 一调就退出、没有 faster_whisper ⇒ findPython 判定"没装 Python"，但 DSH 运行时里其实就带了一个。
 * 顺带把失败原因记下来，别再让用户对着"pip install"发呆（他装的可能是另一个解释器）。
 */
export function pythonCandidates(cfg = {}) {
  const out = [process.env.DOUBAO_PYTHON, cfg.pythonPath]
  const home = process.env.USERPROFILE || process.env.HOME || ''
  if (home) {
    // 2026-11-20：系统 Python 常常是干净的（只有 pip），而 DSH 运行时自带的那个
  // 往往已经装了 faster-whisper。所以运行时优先，系统 Python 兜底。
  const rt = join(home, '.dsh', 'dsh-runtimes')
    for (const base of ['dsh-primary-runtime', 'dsh-runtime']) {
      out.push(join(rt, base, 'dependencies', 'python', 'python.exe'))
    }
  }
  const local = process.env.LOCALAPPDATA || ''
  if (local) out.push(join(local, 'Programs', 'Python', 'Python312', 'python.exe'), join(local, 'Programs', 'Python', 'Python311', 'python.exe'))
  out.push('python', 'python3', 'py')
  return out.filter(Boolean)
}

export function findPython(cfg = {}, tried = []) {
  for (const c of pythonCandidates(cfg)) {
    const r = spawnSync(c, ['-c', 'import faster_whisper,sys;print("ok")'], { encoding: 'utf8', windowsHide: true })
    const ok = r.status === 0 && /ok/.test(r.stdout || '')
    tried.push({ python: c, ok, why: ok ? '' : (r.error?.code || r.stderr?.split('\n')[0]?.slice(0, 80) || `exit ${r.status}`) })
    if (ok) return c
  }
  return null
}

/**
 * 抽音轨 → 切岛 → 逐岛识别 → 返回行。
 * worker 第 6 个参数传输出文件（Windows 控制台 GBK 会把 stdin/stdout 中文打成 U+FFFD）。
 */
export function transcribe({ video, python, thresholdDb = -32, minGapSec = 0.45, minIslandSec = 0.35, model = 'small', outJson = null }) {
  const jsonOut = outJson || join(dirname(video), `asr-${Date.now()}.json`)
  const args = [WORKER, video, String(thresholdDb), String(minGapSec), String(minIslandSec), model, jsonOut]
  const r = spawnSync(python, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
  if (r.status !== 0) {
    return { ok: false, error: 'E_ASR_FAILED', hint: (r.stderr || '').slice(-400) || `python worker 退出码 ${r.status}` }
  }
  let rows
  try {
    rows = JSON.parse(readFileSync(jsonOut, 'utf8'))
  } catch {
    try { rows = JSON.parse(r.stdout) } catch { return { ok: false, error: 'E_ASR_BAD_JSON', hint: (r.stdout || '').slice(0, 200) } }
  }

  const dropped = []
  const lines = []
  for (const it of rows) {
    const text = normalizeText(it.text)
    if (!text) { dropped.push({ ...it, why: 'empty' }); continue }
    if (HALLUCINATIONS.some((h) => text.includes(h))) { dropped.push({ ...it, why: 'hallucination' }); continue }
    if (Number(it.lp) > -0.35 && text.length <= 2 && it.end - it.start < 0.4) { dropped.push({ ...it, why: 'low-conf-short' }); continue }
    lines.push({ start: Number(it.start), end: Number(it.end), text, conf: it.lp })
  }
  return { ok: true, lines, dropped, raw: rows, json: jsonOut }
}

const ts = (t) => {
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = t % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`.replace('.', ',')
}

export function toSrt(lines, { padStartSec = 0.2, padEndSec = 0.4 } = {}) {
  return lines.map((l, i) => `${i + 1}\n${ts(Math.max(0, l.start - padStartSec))} --> ${ts(l.end + padEndSec)}\n${l.text}\n`).join('\n')
}


/**
 * 用脚本台词校正 ASR 文本（2026-11-06）：
 * ASR 的时间轴通常是对的，但小模型会听错字（"这雨要下到什么时候" → "车瘀要吓到什么时候"）。
 * 做法：每条 cue 在本段脚本台词里找最像的一句，相似度 > 0.5 就用脚本原文替换，
 * 并在字幕里标记来源，让人能看出"改没改"。
 */
export function correctByScript(cues, scriptLines) {
  const lines = (scriptLines || [])
    .map((s) => String(s || '').replace(/^[^：:]{1,8}[：:]/, '').trim())
    .filter((s) => s && s !== '无')
  if (!lines.length) return { cues, corrected: 0 }

  const bigrams = (s) => {
    const out = new Set()
    const chars = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    for (let i = 0; i < chars.length - 1; i += 1) out.add(chars.slice(i, i + 2))
    return out
  }
  const sim = (a, b) => {
    const A = bigrams(a); const B = bigrams(b)
    if (!A.size || !B.size) return 0
    let hit = 0
    for (const g of A) if (B.has(g)) hit += 1
    return hit / Math.max(A.size, B.size)
  }

  let corrected = 0
  // 2026-12-01：ASR 同音字（馆/管、闭管了/闭馆了）整句相似度会掉到阈值以下 → 校正 0 条。
  // 加一条字级判据：**只差 1 个字**且长度相同 → 用脚本原文替。
  const oneCharOff = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1
    return diff === 1
  }
  const out = cues.map((c) => {
    const text = String(c.text || '')
    let best = null; let bestScore = -1
    for (const l of lines) {
      const sc = sim(text, l)
      if (sc > bestScore) { bestScore = sc; best = l }
    }
    if (best && (bestScore >= 0.5 || oneCharOff(text, best)) && best !== text) {
      corrected += 1
      return { ...c, text: best, source: 'script-corrected', score: Number(bestScore.toFixed(2)) }
    }
    return { ...c, source: c.source || 'asr' }
  })
  return { cues: out, corrected }
}


/**
 * 合并"同一句话被切成多条"的字幕（2026-11-20 真机）。
 * 现象：4.6–6.4「你给我把话说清楚」/ 6.3–7.7「你给我摆清楚」/ 7.7–9.4「你给我把话清楚」
 * 三条时间首尾相接、文本高度相似 —— 播起来像角色结巴。
 *
 * 策略：时间上相接（间隔 ≤ maxGap）且文本相似（二元组相似度 ≥ minSim）→ 合成一条，
 * 时间取【首条 start, 后条 end】，文本取更完整（更长）的那句。
 */
export function mergeSimilarCues(cues, { maxGap = 0.4, minSim = 0.4 } = {}) {
  const list = (cues || []).filter((c) => c && String(c.text || '').trim())
    .map((c) => ({ ...c, text: String(c.text).trim() }))
    .sort((a, b) => a.start - b.start)
  if (list.length < 2) return { cues: list, merged: 0 }

  const bigrams = (s) => {
    const out = new Set()
    const chars = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    for (let i = 0; i < chars.length - 1; i += 1) out.add(chars.slice(i, i + 2))
    return out
  }
  const sim = (a, b) => {
    const A = bigrams(a); const B = bigrams(b)
    if (!A.size || !B.size) return 0
    let hit = 0
    for (const g of A) if (B.has(g)) hit += 1
    return hit / Math.max(A.size, B.size)
  }

  let merged = 0
  const out = []
  for (const c of list) {
    const prev = out[out.length - 1]
    if (prev && c.start - prev.end <= maxGap && sim(prev.text, c.text) >= minSim) {
      prev.end = Math.max(prev.end, c.end)
      if (c.text.length > prev.text.length) prev.text = c.text
      prev.merged = (prev.merged || 1) + 1
      merged += 1
      continue
    }
    out.push({ ...c })
  }
  return { cues: out, merged }
}
