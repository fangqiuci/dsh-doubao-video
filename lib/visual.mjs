/**
 * lib/visual.mjs —— 画面类工具（2026-11-23）
 * ============================================================================
 * 三条红线：
 *   ① 只给数据，不给结论（审片：报清晰度/亮度，好不好鱼自己判断）
 *   ② 只给能力，不主动用（动画/封面：鱼调用才做）
 *   ③ 文案永远由鱼给（本模块不接受"帮我起标题"）
 * ============================================================================
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

// 字体目录：优先 SystemRoot（各机器不同），取不到就用 windir，都没有则跳过字体检测
const FONT_DIR = join(process.env.SystemRoot || process.env.windir || '', 'Fonts')
const FONTS = [
  join(FONT_DIR, 'msyh.ttc'),
  join(FONT_DIR, 'msyhbd.ttc'),
  join(FONT_DIR, 'simhei.ttf'),
  join(FONT_DIR, 'arial.ttf'),
]

function pickFont() {
  for (const f of FONTS) { try { if (existsSync(f)) return f } catch { /* next */ } }
  return null
}

/**
 * 抽帧审片：抽 N 帧，算「清晰度（拉普拉斯方差）/ 平均亮度 / 边缘密度」。
 * **只返回数据**，不写"合格/不合格"。
 */
export function frameReview(video, { frames = 5, ffmpegPath, width = 320, height = 180 } = {}) {
  const exe = ffmpegPath || 'ffmpeg'
  const ffprobe = exe.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
  let dur = 0
  try {
    const out = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', video], { encoding: 'utf8', windowsHide: true }).stdout
    dur = Number(String(out || '').trim()) || 0
  } catch { dur = 0 }
  if (!dur) {
    // 退回 ffmpeg -i 解析
    const r0 = spawnSync(exe, ['-hide_banner', '-i', video], { encoding: 'utf8', windowsHide: true })
    const m = String(r0.stderr || '').match(/Duration:\\s*(\\d+):(\\d+):(\\d+\\.?\\d*)/)
    if (m) dur = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
  if (!dur) return { ok: false, error: '读不出时长' }

  const n = Math.max(2, Math.min(12, Number(frames) || 5))
  const fps = n / dur
  // 一次解码：缩到 320x180 灰度原始帧
  const r = spawnSync(exe, ['-v', 'error', '-i', video,
    '-vf', `fps=${fps.toFixed(4)},scale=${width}:${height}`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 512 * 1024 * 1024, windowsHide: true })
  const buf = r.stdout || Buffer.alloc(0)
  const size = width * height
  const total = Math.floor(buf.length / size)
  if (!total) return { ok: false, error: '解不出画面' }

  const rows = []
  for (let k = 0; k < total; k += 1) {
    const base = k * size
    let sum = 0
    let lap = 0
    let n2 = 0
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const i = base + y * width + x
        const v = buf[i]
        sum += v
        // 4 邻域拉普拉斯
        const l = 4 * v - buf[i - 1] - buf[i + 1] - buf[i - width] - buf[i + width]
        lap += l * l
        n2 += 1
      }
    }
    rows.push({
      t: +((k + 0.5) / total * dur).toFixed(2),
      brightness: Math.round(sum / n2),
      sharpness: Math.round(lap / n2),
    })
  }
  const sharp = rows.map((x) => x.sharpness)
  const bright = rows.map((x) => x.brightness)
  return {
    ok: true,
    duration: +dur.toFixed(2),
    frames: rows,
    summary: {
      sharpnessMin: Math.min(...sharp), sharpnessMax: Math.max(...sharp),
      sharpnessAvg: Math.round(sharp.reduce((a, b) => a + b, 0) / sharp.length),
      brightnessMin: Math.min(...bright), brightnessMax: Math.max(...bright),
      brightnessAvg: Math.round(bright.reduce((a, b) => a + b, 0) / bright.length),
    },
    note: '只报数据，好不好由鱼判断（清晰度低 ≠ 不能用，可能是浅景深或运动模糊）',
  }
}

/** 文字动画 / 开场卡：深底 + 大字 + 高亮色块（差评式开场） */
export function titleCard({
  out, lines = [], width = 1080, height = 1920, seconds = 3, bg = '0x111318',
  fontSize = 72, highlight = ['teal', 'green'], ffmpegPath,
} = {}) {
  const exe = ffmpegPath || 'ffmpeg'
  const font = pickFont()
  const fontEsc = font ? font.replace(/:/g, '\\:') : null
  if (!font) return { ok: false, error: '找不到中文字体（需要 msyh.ttc / simhei.ttf）' }
  if (!lines.length) return { ok: false, error: 'lines 不能为空（文案由鱼给）' }

  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\u2019")
  const filters = []
  const lineH = Math.round(fontSize * 1.35)
  const startY = Math.round(height / 2 - (lines.length * lineH) / 2)

  lines.forEach((line, i) => {
    const y = startY + i * lineH
    const color = highlight[i % highlight.length]
    // 高亮色块：垫在文字下方（半高）
    filters.push(`drawbox=x=${Math.round(width * 0.08)}:y=${y + Math.round(fontSize * 0.72)}:w=${Math.round(width * 0.84)}:h=${Math.round(fontSize * 0.42)}:color=${color}:t=fill`)
    filters.push(`drawtext=fontfile='${fontEsc}':text='${esc(line)}':fontcolor=white:fontsize=${fontSize}` +
      `:x=${Math.round(width * 0.08)}:y=${y}:shadowx=2:shadowy=2`)
  })

  try { mkdirSync(dirname(out), { recursive: true }) } catch { /* 建不了就让 ffmpeg 报 */ }

  const args = ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=${bg}:s=${width}x${height}:d=${seconds}`,
    '-vf', filters.join(','), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out]
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) return { ok: false, error: String(r.stderr || '').slice(-400) }
  return { ok: true, out, lines: lines.length, seconds }
}

/** 封面：底图（可选）+ 鱼给的标题 */
export function cover({ out, title, base, width = 1080, height = 1440, fontSize = 90, ffmpegPath } = {}) {
  const exe = ffmpegPath || 'ffmpeg'
  const font = pickFont()
  const fontEsc = font ? font.replace(/:/g, '\\:') : null
  if (!font) return { ok: false, error: '找不到中文字体' }
  if (!String(title || '').trim()) return { ok: false, error: 'title 不能为空（标题由鱼给，插件不生成）' }
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019')

  const inputs = base && existsSync(base)
    ? ['-i', base, '-f', 'lavfi', '-i', `color=c=black@0.35:s=${width}x${height}:d=1`]
    : ['-f', 'lavfi', '-i', `color=c=0x111318:s=${width}x${height}:d=1`]

  const vf = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x111318`,
    `drawtext=fontfile='${fontEsc}':text='${esc(title)}':fontcolor=white:fontsize=${fontSize}` +
      `:x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=black:boxborderw=24`,
  ].join(',')

  try { mkdirSync(dirname(out), { recursive: true }) } catch { /* 同上 */ }

  const args = ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-vf', vf, '-frames:v', '1', out]
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) return { ok: false, error: String(r.stderr || '').slice(-400) }
  return { ok: true, out, title }
}
