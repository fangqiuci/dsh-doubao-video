/**
 * lib/topic.mjs —— 选题闸（2026-11-23）
 * ============================================================================
 * 设计红线：**创意权归鱼，插件只做记录与状态机。**
 *
 * 插件不生成文案（它没有语言模型），所以候选必须由 agent/鱼提供；
 * 插件负责的是：**存住候选、记录鱼的每一次判断、禁止绕过鱼直接采用**。
 *
 * 状态流转：
 *   candidate ──鱼说"行、不用改"──→ adopted
 *             ──鱼说"行、但要改"──→ revised ──鱼再审──→ adopted / rejected
 *             ──鱼说"不行"───────→ rejected（保留记录，不删）
 *
 * 四种判断必须都能表达：
 *   ① 行，不用改   → adopt
 *   ② 行，但要改   → modify → 改完鱼再看
 *   ③ 不行         → reject
 *   ④ 不行，但改完可以 → modify（改完再审，鱼点头才 adopt）
 * ============================================================================
 */

export const STATUS = ['candidate', 'revised', 'adopted', 'rejected']

/** 一次判断是否"带鱼的原话"——所有决策必须有出处，不能 agent 自说自话 */
export function hasFishVoice(text) {
  return String(text || '').trim().length >= 2
}

/**
 * 加候选。source 标明来路，三种都支持：
 *   search —— 联网查热点得到
 *   fish   —— 鱼自己丢进来的素材
 *   model  —— 模型补的套路候选（必须标注，不能冒充热点）
 */
export function addCandidates(project, list) {
  project.topics = project.topics || {}
  const added = []
  for (const c of list || []) {
    const text = String(c?.text || '').trim()
    if (!text) continue
    const id = 'T' + (Object.keys(project.topics).length + 1)
    project.topics[id] = {
      id,
      text,
      source: ['search', 'fish', 'model'].includes(c?.source) ? c.source : 'model',
      hook: String(c?.hook || '').trim(),
      note: String(c?.note || '').trim(),
      status: 'candidate',
      createdAt: new Date().toISOString(),
      history: [{ at: new Date().toISOString(), action: 'add', by: c?.source || 'model' }],
    }
    added.push(project.topics[id])
  }
  return added
}

/**
 * 鱼的判断。verdict：
 *   adopt  —— 行，不用改     （必须带 fishSaid）
 *   modify —— 行/不行，但要改（必须带 fishSaid + revision）
 *   reject —— 不行           （必须带 fishSaid）
 */
export function review(project, { id, verdict, fishSaid, revision }) {
  const t = project.topics?.[id]
  if (!t) return { ok: false, error: `没有候选 ${id}` }
  if (!hasFishVoice(fishSaid)) return { ok: false, error: '必须带鱼的原话（fishSaid）：插件不能替鱼做判断' }

  const at = new Date().toISOString()
  if (verdict === 'adopt') {
    t.status = 'adopted'
    t.adoptedAt = at
    project.topic = { id: t.id, text: t.text, by: fishSaid, at, source: t.source }
  } else if (verdict === 'reject') {
    t.status = 'rejected'
    t.rejectReason = fishSaid
  } else if (verdict === 'modify') {
    const rev = String(revision || '').trim()
    if (!rev) return { ok: false, error: 'modify 必须给 revision（改完的版本）：光说"改"没有产物' }
    t.status = 'revised'
    t.revision = rev
    // 记住这是鱼的创意，不是插件的
    t.revisedBy = fishSaid
  } else {
    return { ok: false, error: 'verdict 只能是 adopt / modify / reject' }
  }
  t.history = t.history || []
  t.history.push({ at, action: verdict, by: fishSaid, revision: revision || null })
  return { ok: true, topic: t }
}

/** 汇总给鱼看：每个候选现在什么状态 */
export function summarize(project) {
  const list = Object.values(project.topics || {})
  if (!list.length) return '（还没有候选）'
  const tag = { candidate: '待判', revised: '改完待看', adopted: '已采用', rejected: '已否' }
  return list.map((t) => `${t.id} [${tag[t.status] || t.status}] ${t.text}`
    + (t.source === 'search' ? '（联网搜的）' : t.source === 'fish' ? '（鱼给的）' : '（模型想的，不代表热门）')
    + (t.revision ? `\n    改后：${t.revision}` : '')).join('\n')
}
