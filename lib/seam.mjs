/**
 * lib/seam.mjs —— 接缝体检 / 亮度与色度校正（2026-11-28 重写）
 * ============================================================================
 * 真机问题：成片"跑着跑着亮度颜色就变了"。
 *
 * 实测结论（修复同学 11-28 两轮）：
 *   ① 段间差已收敛（Y 3.9 / U 1.4 / V 1.1）—— 拼接不是主因
 *   ② 真正在变的是**单段内部**：第 2 段 0s Y=107 → 7s Y=120，U 也从 124.8→125.8
 *   ③ 之前的 flattenDrift 只校 Y，且按 10 个采样点分段补偿 →
 *      做成 10 级台阶、整段压暗 3–4.7、逐帧漂移只降 1 点（等于没用）
 *
 * 本版原则：
 *   · 检测：Y / U / V 三条都要看，分开报（亮度漂 / 色偏漂）
 *   · 修复：**整段单增益**（不做分段台阶），亮度用 eq、色度用 colorbalance
 *   · 只报数据，动不动手由鱼决定（applyXxx 必须显式调用）
 * ============================================================================
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, statSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'

const TMP = () => join(process.env.TEMP || process.env.TMPDIR || '.', 'dsh-seam')

function run(exe, args, opts = {}) {
  return spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, ...opts })
}

const probeExe = (exe) => String(exe).replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')

/** 段时长 */
export function duration(exe, file) {
  const r = run(probeExe(exe), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file])
  let d = Number(String(r.stdout || '').trim()) || 0
  if (!d) {
    const r2 = run(exe, ['-hide_banner', '-i', file])
    const m = String(r2.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/)
    if (m) d = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
  return d
}

/** 单帧的 Y/U/V 均值 */
function frameYUV(exe, file, at) {
  const r = run(exe, ['-hide_banner', '-nostats', '-ss', String(Math.max(0, at)), '-i', file,
    '-frames:v', '1', '-vf', 'signalstats,metadata=print', '-an', '-f', 'null', '-'])
  const txt = String(r.stderr || '')
  const num = (k) => {
    const m = txt.match(new RegExp(k + '=([0-9.]+)'))
    return m ? Number(m[1]) : null
  }
  return { y: num('YAVG'), u: num('UAVG'), v: num('VAVG') }
}

/**
 * 整段平均 Y/U/V + 亮度极差（2026-11-28 加密）
 * 5 点采样会漏白闪（实测漏 8.8）：改成按 0.33s 密采样，最多 30 点，
 * 同时返回 yMin/yMax/yRange，别只看均值。
 */
export function luma(exe, file, { points } = {}) {
  const dur = duration(exe, file)
  if (!dur) return { y: null, u: null, v: null, yMin: null, yMax: null, yRange: null }
  const n = Math.max(6, Math.min(30, Number(points) || Math.round(dur * 3) || 6))
  const acc = { y: [], u: [], v: [] }
  for (let i = 0; i < n; i += 1) {
    const t = Math.min(dur - 0.04, (dur * i) / (n - 1))
    const f = frameYUV(exe, file, t)
    if (f.y != null) acc.y.push(f.y)
    if (f.u != null) acc.u.push(f.u)
    if (f.v != null) acc.v.push(f.v)
  }
  const avg = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(1) : null)
  return {
    y: avg(acc.y), u: avg(acc.u), v: avg(acc.v),
    yMin: acc.y.length ? +Math.min(...acc.y).toFixed(1) : null,
    yMax: acc.y.length ? +Math.max(...acc.y).toFixed(1) : null,
    yRange: acc.y.length ? +(Math.max(...acc.y) - Math.min(...acc.y)).toFixed(1) : null,
  }
}

/** 抽一帧（尾帧用 -sseof；首帧走输入侧），三级回退 + 验大小 */
function grab(exe, file, at, out, { head = false } = {}) {
  const tries = head
    ? [['-ss', String(Math.max(0, at))], ['-sseof', '-3']]
    : [['-sseof', '-0.1'], ['-sseof', '-0.3'], ['-ss', String(Math.max(0, at))]]
  for (const args of tries) {
    try { if (existsSync(out)) unlinkSync(out) } catch { /* 忽略 */ }
    const r = run(exe, ['-y', '-hide_banner', '-loglevel', 'error', ...args, '-i', file, '-frames:v', '1', out])
    if (r.status === 0 && existsSync(out)) {
      let size = 0
      try { size = statSync(out).size } catch { size = 0 }
      if (size > 1000) return true
    }
  }
  return false
}

/** 两帧 SSIM（0–1） */
function ssim(exe, a, b) {
  const r = run(exe, ['-hide_banner', '-nostats', '-i', a, '-i', b, '-lavfi', 'ssim=stats_file=-', '-f', 'null', '-'])
  const txt = String(r.stdout || '') + String(r.stderr || '')
  const m = txt.match(/All:\s*([0-9.]+)/)
  return m ? Number(m[1]) : null
}

/**
 * 接缝报告：每处「前段尾帧 vs 后段首帧」的 SSIM + 建议。
 */
export function seamReport(files, { ffmpegPath = 'ffmpeg', tmpDir } = {}) {
  const exe = ffmpegPath
  const list = (files || []).filter((p) => p && existsSync(p))
  if (list.length < 2) return { ok: false, error: '至少要两段' }

  const dir = tmpDir || TMP()
  try { mkdirSync(dir, { recursive: true }) } catch { /* 已存在 */ }

  const seams = []
  let sum = 0
  let scored = 0
  for (let i = 0; i < list.length - 1; i += 1) {
    const a = list[i]
    const b = list[i + 1]
    const durA = duration(exe, a)
    const tailPng = join(dir, `t${i}.png`)
    const headPng = join(dir, `h${i + 1}.png`)
    const okA = grab(exe, a, durA - 0.06, tailPng)
    const okB = grab(exe, b, 0.05, headPng, { head: true })
    const score = (okA && okB) ? ssim(exe, tailPng, headPng) : null
    try { if (okA) unlinkSync(tailPng) } catch { /* 忽略 */ }
    try { if (okB) unlinkSync(headPng) } catch { /* 忽略 */ }

    let verdict = 'unknown'
    let hint = '两边都没抽到帧'
    if (score != null) {
      if (score >= 0.85) { verdict = 'good'; hint = '接得上，硬切可以' }
      else if (score >= 0.65) { verdict = 'loose'; hint = '构图有变化：建议 0.25–0.35s 转场' }
      else { verdict = 'bad'; hint = '接不上：建议重生成，或用遮挡/甩镜转场盖住' }
      sum += score
      scored += 1
    }
    seams.push({ at: +durA.toFixed(2), from: i + 1, to: i + 2, ssim: score, verdict, hint })
  }
  return { ok: true, seams, avg: scored ? +(sum / scored).toFixed(3) : null }
}

/**
 * 段内漂移：按秒密采样，分别报 Y / U / V 的极差。
 * 阈值参考：Y 差 4、U/V 差 2 肉眼可辨。
 */
export function driftInfo(file, { ffmpegPath = 'ffmpeg', points } = {}) {
  const exe = ffmpegPath
  const dur = duration(exe, file)
  if (!dur) return { ok: false, error: '读不出时长' }

  const n = Math.max(4, Math.min(24, Number(points) || Math.round(dur) || 4))
  const ys = []
  const us = []
  const vs = []
  for (let i = 0; i < n; i += 1) {
    const at = Math.min(dur - 0.04, (dur * i) / (n - 1))
    const f = frameYUV(exe, file, at)
    if (f.y != null) ys.push(f.y)
    if (f.u != null) us.push(f.u)
    if (f.v != null) vs.push(f.v)
  }
  if (ys.length < 2) return { ok: false, error: '抽不到足够帧' }

  const range = (a) => (a.length ? +(Math.max(...a) - Math.min(...a)).toFixed(1) : 0)
  const yRange = range(ys)
  const uRange = range(us)
  const vRange = range(vs)
  const driftY = yRange > 4
  const driftC = uRange > 2 || vRange > 2
  return {
    ok: true,
    duration: +dur.toFixed(2),
    yRange, uRange, vRange,
    ySeries: ys.map((x) => Math.round(x)),
    uSeries: us.map((x) => Math.round(x)),
    vSeries: vs.map((x) => Math.round(x)),
    driftY, driftC,
    drifting: driftY || driftC,
    avgY: +(ys.reduce((a, b) => a + b, 0) / ys.length).toFixed(1),
    avgU: us.length ? +(us.reduce((a, b) => a + b, 0) / us.length).toFixed(1) : null,
    avgV: vs.length ? +(vs.reduce((a, b) => a + b, 0) / vs.length).toFixed(1) : null,
  }
}

/**
 * 亮度/色偏计划：各段相对基准的差。
 * **只给数据**，动不动手由鱼决定。
 */
export function lumaPlan(files, { ffmpegPath = 'ffmpeg', tolerance = 6, cTolerance = 3 } = {}) {
  const exe = ffmpegPath
  const list = (files || []).filter((p) => p && existsSync(p))
  const rows = list.map((f, i) => {
    const m = luma(exe, f)
    return { index: i + 1, file: f, yavg: m.y, uavg: m.u, vavg: m.v }
  })
  const valid = rows.filter((r) => r.yavg != null)
  if (!valid.length) return { ok: false, error: '读不出亮度' }

  const base = { y: valid[0].yavg, u: valid[0].uavg, v: valid[0].vavg }
  for (const r of rows) {
    if (r.yavg == null) { r.delta = null; r.gainDb = null; r.needsFix = false; continue }
    r.delta = +(r.yavg - base.y).toFixed(1)
    r.uDelta = r.uavg == null ? null : +(r.uavg - base.u).toFixed(1)
    r.vDelta = r.vavg == null ? null : +(r.vavg - base.v).toFixed(1)
    r.gainDb = +(20 * Math.log10(Math.max(1, base.y) / Math.max(1, r.yavg))).toFixed(2)
    r.needsFix = Math.abs(r.delta) > tolerance
      || (r.uDelta != null && Math.abs(r.uDelta) > cTolerance)
      || (r.vDelta != null && Math.abs(r.vDelta) > cTolerance)
  }
  return { ok: true, base: base.y, baseU: base.u, baseV: base.v, tolerance, cTolerance, rows, anyFix: rows.some((r) => r.needsFix) }
}

/** 乘法亮度校正（2026-11-28 实测：lut 乘法误差 0.7，加性 eq 误差 43） */
function eqAdditive(targetY, curY) {
  const ratio = Math.max(0.2, Math.min(4, targetY / Math.max(1, curY)))
  return `lut=y='clip(val*${ratio.toFixed(4)},0,255)'`
}

/** 按计划生成「亮度+色度」归一副本（原文件不动；带复测与一次迭代） */
export function applyLuma(files, plan, { ffmpegPath = 'ffmpeg', outDir, applyColor = false } = {}) {
  const exe = ffmpegPath
  const results = []
  for (const r of plan.rows || []) {
    const du = r.uDelta == null ? 0 : r.uDelta
    const dv = r.vDelta == null ? 0 : r.vDelta
    const needY = r.delta != null && Math.abs(r.delta) > (plan.tolerance ?? 6) / 2
    const needC = Math.abs(du) > 1.5 || Math.abs(dv) > 1.5
    if (!needY && !needC) { results.push({ index: r.index, src: r.file, out: r.file, changed: false }); continue }

    const out = join(outDir || dirname(r.file),
      `${(r.file.split(/[\\/]/).pop() || 'seg').replace(/\.[^.]+$/, '')}-luma.mp4`)
    const target = r.yavg - (r.delta || 0) // 基准 Y
    // 2026-11-30：色温校正**默认关闭**。
    // 实测 colorbalance 的 rm/bm 对我这边的样本几乎无效（U130.9→130.7），
    // 而修复同学机器上同一组参数会过冲（122/133→139/119）—— 说明它对画面类型强依赖。
    // 不能拿"有时有效有时过冲"的东西当默认，先把 U/V 偏差报出来，改不改由鱼定。
    // 2026-11-30 修（修复同学报的崩）：色度串**不能带前导逗号**，
    // 否则 needY=false 时 vf 变成 ",colorbalance=..." → 「No such filter: ''」。
    const color = applyColor
      ? `colorbalance=rm=${(-dv / 40).toFixed(3)}:bm=${(-du / 40).toFixed(3)}`
      : ''

    let cur = r.file
    let tmpIn = r.file
    let ok = false
    // 最多三次：校正 → 复测 → 未达 ±2 再补（eq 是加性近似，需要迭代收敛）
    for (let pass = 0; pass < 3; pass += 1) {
      const m = pass === 0 ? { y: r.yavg } : luma(exe, tmpIn)
      if (pass > 0 && m.y != null && Math.abs(m.y - target) <= 2) { cur = tmpIn; ok = true; break }
      // 2026-11-30 修：色度**只在第一轮**应用。colorbalance 会顺带改 Y，
      // 若每轮都跟着 Y 的迭代重复校色，暖片会被校两遍 → 过冲（实测 122/133 → 139/119）。
      const useColor = pass === 0 ? color : ''
      const vf = [needY ? eqAdditive(target, m.y) : null, useColor || null].filter(Boolean).join(',') || 'null'
      const dst = join(dirname(out), `tmp-${pass}-${(out.split(/[\\/]/).pop() || 'x')}`)
      const res = run(exe, ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpIn,
        '-vf', vf, '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', dst])
      if (res.status !== 0 || !existsSync(dst)) {
        return { ok: false, error: `第 ${r.index} 段归一失败：${String(res.stderr || '').slice(-200)}` }
      }
      cur = dst
      ok = true
      tmpIn = dst
    }
    // 收敛后把最终文件改名到正式输出名
    if (cur !== out) {
      try { renameSync(cur, out); cur = out } catch { /* 留原样 */ }
    }
    results.push({ index: r.index, src: r.file, out: cur, changed: ok })
  }
  const copies = results.filter((x) => x.changed).map((x) => x.out)
  const skipped = results.filter((x) => !x.changed).map((x) => x.src)
  // 关键：files 按输入顺序返回（修复同学报的 P2）
  const filesOrdered = results.map((x) => x.out)
  return { ok: true, copies, skipped, files: filesOrdered, detail: results }
}

/**
 * 段内漂移校正（2026-11-28 第三次重写，按实测选型）：
 *   normalize=independence=0 做**时域**亮度归一（实测爬升片极差 25 → 14）
 *   + 加性 eq 把整段均值拉回首帧水平（eq 的 brightness 是 [-1,1] 加性，约 ×255 码值）
 *   + 输出后密采样复测，偏差 > 2 再补一轮
 *
 * 为什么不用分段 trim+eq：实测每段增益几乎相同（等于整条套一个平均值），
 * 还会把整段压暗、做成台阶 —— 修复同学 16:30 报告已证伪。
 */
/**
 * 段内漂移校正（2026-11-30 第四次重写，按修复同学的实测选型）
 *
 * 前三次都错在方法：
 *   ① trim+eq 分段  → 每段增益几乎相同 = 整体压暗，极差不变
 *   ② 单增益        → 不改变极差
 *   ③ normalize     → 它是"每帧空间归一"，纯色/渐变会被压成黑（实测 128→16），真机上又几乎不动
 *
 * 正确做法（实测验证）：eq 的 brightness 支持按帧求值，直接写 y(t) 的线性补正：
 *   eq=brightness='-斜率/255*t':eval=frame   → 爬升片极差 30 → 4
 * 色温用 colorbalance 的中间调 rm/bm（rs/bs 只作用于阴影，实测无效）。
 */
export function flattenDrift(file, info, { ffmpegPath = 'ffmpeg', out, applyColor = false, targetY = null } = {}) {
  const exe = ffmpegPath
  if (!info || !info.ok) return { ok: false, error: '没有漂移数据' }
  if (!out) return { ok: false, error: '缺少输出路径' }
  try { mkdirSync(dirname(out), { recursive: true }) } catch { /* 忽略 */ }

  const dur = Number(info.duration) || 0
  const ys = info.ySeries || []
  if (!dur || ys.length < 2) return { ok: false, error: '采样不足，无法建时域曲线' }
  // 2026-12-01：拉平目标可指定。默认用"本段首帧"，但段间归一时必须传**全片基准**，
  // 否则每段各拉回自己的首帧 → 整体亮度被拖走（实测基准 97.7 被压到 77）。

  const u0 = info.uSeries?.[0]
  const v0 = info.vSeries?.[0]
  const du = (u0 != null && info.avgU != null) ? (u0 - info.avgU) : 0
  const dv = (v0 != null && info.avgV != null) ? (v0 - info.avgV) : 0
  const color = (applyColor && (Math.abs(du) > 0.5 || Math.abs(dv) > 0.5))
    ? ',colorbalance=rm=' + (-dv / 40).toFixed(3) + ':bm=' + (-du / 40).toFixed(3)
    : ''

  let cur = file
  let passes = 0
  let after = null
  let curInfo = info

  // 最多两轮：首尾斜率补正 → 复测；残差仍大再补一次
  for (let i = 0; i < 2; i += 1) {
    const series = curInfo.ySeries || []
    if (series.length < 2) break
    const first = series[0]
    const last = series[series.length - 1]
    // 2026-12-01：试过分段线性（首/中/尾三点建表达式），实测反而更差：
    //   阶梯片 16.2 → 17.3、爬升片 24 → 8.6（线性是 5）。
    // 说明"按采样点切段"这条路（第 3 次尝试）同样不可靠 —— 保留线性，别为了治非线性把线性也拖坏。
    const slope = (first - last) / Math.max(0.1, dur)
    if (Math.abs(slope) < 1 && i > 0) break
    const dst = i === 0 ? out : join(dirname(out), 'tmp-' + (out.split(/[\\/]/).pop() || 'x'))
    // 色度同样只在第一轮应用，避免第二轮重复校色过冲
    const yExpr = (slope / 255).toFixed(6) + '*t'
    const vf = "eq=brightness='" + yExpr + "':eval=frame" + (i === 0 ? color : '')
    const r = run(exe, ['-y', '-hide_banner', '-loglevel', 'error', '-i', cur,
      '-vf', vf, '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', dst])
    if (r.status !== 0 || !existsSync(dst)) return { ok: false, error: String(r.stderr || '').slice(-300) }
    cur = dst
    passes = i + 1
    after = luma(exe, dst)
    if (after.yRange != null && after.yRange <= 3) break
    curInfo = driftInfo(cur, { ffmpegPath: exe })
    if (!curInfo.ok) break
  }

  if (!after) after = luma(exe, cur)

  // 2026-12-01：段间归一后拉平，整体亮度会被拖走（实测基准 97.7 → 75）。
  // 这里补一次"整段偏移回基准"，只动整体、不动时间曲线。
  if (targetY != null && after.y != null && Math.abs(after.y - Number(targetY)) > 2) {
    const ratio = Math.max(0.2, Math.min(4, Number(targetY) / Math.max(1, after.y)))
    const fixOut = join(dirname(out), 'bias-' + (out.split(/[\\/]/).pop() || 'x'))
    const rr = run(exe, ['-y', '-hide_banner', '-loglevel', 'error', '-i', cur,
      '-vf', "lut=y='clip(val*" + ratio.toFixed(4) + ",0,255)'",
      '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', fixOut])
    if (rr.status === 0 && existsSync(fixOut)) {
      cur = fixOut
      after = luma(exe, cur)
    }
  }
  return {
    ok: true,
    out: cur,
    passes,
    before: { y: info.avgY, range: info.yRange, u: info.avgU, v: info.avgV },
    after: { y: after.y, range: after.yRange, u: after.u, v: after.v },
  }
}

export function clipCheck(file, prev, { ffmpegPath = 'ffmpeg' } = {}) {
  const exe = ffmpegPath
  const m = luma(exe, file)
  let score = null
  if (prev && existsSync(prev)) {
    const r = seamReport([prev, file], { ffmpegPath: exe })
    if (r.ok && r.seams.length) score = r.seams[0].ssim
  }
  return { ok: true, yavg: m.y, uavg: m.u, vavg: m.v, seamSsim: score, judgedAgainst: prev || null }
}

/** 把体检翻译成人话（只报，不阻断） */
export function clipAdvice({ yavg, uavg, vavg, seamSsim, drift }, {
  baseY = null, baseU = null, baseV = null, lumaTol = 8, cTol = 3, ssimWarn = 0.7,
} = {}) {
  const notes = []
  let level = 'ok'

  if (baseY != null && yavg != null && Math.abs(yavg - baseY) > lumaTol) {
    notes.push(`亮度 ${yavg}（首段 ${baseY}，差 ${(yavg - baseY).toFixed(0)}）—— 拼起来会忽明忽暗`)
    level = 'warn'
  }
  if (baseU != null && uavg != null && Math.abs(uavg - baseU) > cTol) {
    notes.push(`偏蓝 ${uavg}（首段 ${baseU}，差 ${(uavg - baseU).toFixed(1)}）—— 一段偏冷一段偏暖`)
    level = 'warn'
  }
  if (baseV != null && vavg != null && Math.abs(vavg - baseV) > cTol) {
    notes.push(`偏红 ${vavg}（首段 ${baseV}，差 ${(vavg - baseV).toFixed(1)}）—— 同一场戏色温不一致`)
    level = 'warn'
  }
  if (seamSsim != null && seamSsim < ssimWarn) {
    notes.push(`与上一段接缝 SSIM ${seamSsim.toFixed(2)}（< ${ssimWarn}）—— 硬切会顿；建议 0.3s 转场或重生成`)
    level = 'warn'
  }
  if (drift && drift.driftY) {
    notes.push(`这段**内部**亮度漂了 ${drift.yRange}（Y ${(drift.ySeries || []).join('→')}）—— 越走越亮；模型特性，后期只能整段归位，压不平`)
    level = 'warn'
  }
  if (drift && drift.driftC) {
    notes.push(`这段**内部**色偏漂了 U${drift.uRange}/V${drift.vRange}（V ${(drift.vSeries || []).join('→')}）—— 跑着跑着变色；建议重生成这段`)
    level = 'warn'
  }
  return { level, notes }
}

/**
 * 色温归中（2026-12-01 v2）—— 直接平移 U/V 均值，不靠猜温度。
 *
 * 试过且否掉的方案：
 *   · colorbalance rm/bm：同一组系数两边机器表现相反（一边过冲、一边无效）
 *   · colortemperature 闭环搜索：能砍一半（残差 22.6 → 12.7），但搜不到零
 *
 * 现在用 lutyuv 直接加色度偏移（实测 U116.1/V138.7 → 127.1/127.7，残差 ~1.4）：
 *   lutyuv=u='clip(val+Δu,0,255)':v='clip(val+Δv,0,255)'
 * 再复测一次，残差 > 1.5 就补一轮，只保留更接近的那次。
 */
export function neutralize(file, { ffmpegPath = 'ffmpeg', out, targetU, targetV, maxPasses = 2 } = {}) {
  const exe = ffmpegPath
  if (!out) return { ok: false, error: '缺少输出路径' }
  try { mkdirSync(dirname(out), { recursive: true }) } catch { /* 忽略 */ }

  const tu = targetU == null ? 128 : targetU
  const tv = targetV == null ? 128 : targetV
  const dist = (m) => Math.abs((m.u ?? 128) - tu) + Math.abs((m.v ?? 128) - tv)

  const src = luma(exe, file)
  if (src.u == null || src.v == null) return { ok: false, error: '读不到色度' }
  let best = { file, dist: dist(src), u: src.u, v: src.v, pass: 0 }
  if (best.dist <= 1.5) {
    return { ok: true, out: file, changed: false, before: { u: src.u, v: src.v }, after: { u: src.u, v: src.v }, residual: +best.dist.toFixed(1) }
  }

  let cur = file
  let curU = src.u
  let curV = src.v
  for (let i = 0; i < maxPasses; i += 1) {
    const du = Math.round((tu - curU) * 10) / 10
    const dv = Math.round((tv - curV) * 10) / 10
    if (Math.abs(du) < 0.3 && Math.abs(dv) < 0.3) break
    const dst = i === maxPasses - 1 ? out : join(dirname(out), 'uv-' + i + '-' + (out.split(/[\\/]/).pop() || 'x'))
    const vf = "lutyuv=u='clip(val+" + du + ",0,255)':v='clip(val+" + dv + ",0,255)'"
    const r = run(exe, ['-y', '-hide_banner', '-loglevel', 'error', '-i', cur,
      '-vf', vf, '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', dst])
    if (r.status !== 0 || !existsSync(dst)) return { ok: false, error: String(r.stderr || '').slice(-250) }
    const m = luma(exe, dst)
    const d = dist(m)
    if (d < best.dist) best = { file: dst, dist: d, u: m.u, v: m.v, pass: i + 1 }
    cur = dst
    curU = m.u ?? curU
    curV = m.v ?? curV
    if (d <= 1.5) break
  }

  if (best.file !== out && existsSync(best.file)) {
    try { renameSync(best.file, out) } catch { /* 保留原名 */ }
  }
  const after = luma(exe, out)
  return {
    ok: true,
    out,
    changed: true,
    passes: best.pass,
    before: { u: src.u, v: src.v },
    after: { u: after.u, v: after.v },
    residual: +(Math.abs((after.u ?? 128) - tu) + Math.abs((after.v ?? 128) - tv)).toFixed(1),
  }
}
