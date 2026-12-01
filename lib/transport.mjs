/**
 * lib/transport.mjs —— 多通道适配（2026-11-23）
 * ============================================================================
 * 背景：旧桥（qq-bridge）对新用户关闭，新用户走腾讯官方机器人插件。
 *       插件本体不依赖任何通道 —— 它只产出文件；"怎么发出去"由通道决定。
 *
 * 为什么不在插件里直接调通道：
 *   桥的工具（qq_send_video）和官方 API 都在 **agent 侧**，插件拿不到。
 *   插件能做的是：**告诉 agent 怎么发** —— 给出通道清单 + 每个通道的交付话术。
 *
 * 三种通道：
 *   local    —— 不发送，成片在本机（最稳，零法律风险）
 *   bridge   —— 旧桥（老用户）：qq_save_attachment 收 / qq_send_video 发
 *   official —— 腾讯官方机器人（新用户）：能收文件就收，能发视频就发，否则本地取
 * ============================================================================
 */

export const TRANSPORTS = {
  local: {
    id: 'local',
    name: '本机交付',
    canReceive: false,
    canSendVideo: false,
    note: '不经过任何聊天通道，成片留在本机。零法律风险，新用户默认。',
  },
  bridge: {
    id: 'bridge',
    name: '旧桥（qq-bridge / SnowLuma）',
    canReceive: true,
    canSendVideo: true,
    note: '老用户可用。需要 qq-bridge 运行中，且工具白名单含 doubao_。',
    tools: { receive: 'qq_save_attachment', sendVideo: 'qq_send_video', sendText: 'qq_send_message' },
  },
  official: {
    id: 'official',
    name: '腾讯官方机器人',
    canReceive: 'depends',   // 取决于官方 API 是否能给到可下载 URL
    canSendVideo: 'depends',
    note: '新用户走这条。收/发文件能力以官方 API 为准；不支持就走本机交付。',
  },
}

/** 当前应该用哪个通道：配置优先，其次看环境变量 */
export function currentTransport(cfg = {}) {
  const explicit = String(cfg.transport || process.env.DOUBAO_TRANSPORT || 'auto').trim().toLowerCase()
  if (explicit !== 'auto' && TRANSPORTS[explicit]) return TRANSPORTS[explicit]
  // auto：桥在跑就用桥（老用户体感不变），否则本机交付
  const hasBridge = !!(process.env.QQ_BRIDGE_URL || process.env.SNOWLUMA_URL)
  return hasBridge ? TRANSPORTS.bridge : TRANSPORTS.local
}

/**
 * 生成"这些文件怎么交出去"的说明。
 * @param {{files: {label:string, path:string, sizeKB?:number}[], transport?: object}} o
 */
export function deliveryPlan({ files = [], transport } = {}) {
  const tr = transport || TRANSPORTS.local
  const list = files.map((f, i) => `${i + 1}. ${f.label} — ${f.path}${f.sizeKB ? `（${f.sizeKB} KB）` : ''}`)

  const head = `📦 交付清单（通道：${tr.name}）\n${list.join('\n') || '（没有产物）'}`

  if (tr.id === 'bridge') {
    return {
      transport: tr.id,
      text: head + `\n\n发出去：对每条成片调用 ${tr.tools.sendVideo}（file=<上面路径>）\n`
        + `收素材：用户发来的音频用 ${tr.tools.receive} 落盘，再把路径传给 doubao_bgm。\n`
        + '注意：桥只对老用户开放。',
    }
  }
  if (tr.id === 'official') {
    return {
      transport: tr.id,
      text: head + '\n\n官方通道：\n'
        + '· 收文件：如果官方 API 给的是可下载 URL，先下载到本机，再把路径传给 doubao_bgm\n'
        + '· 发视频：官方 API 支持发视频就直接发；不支持就把上面的路径交给用户自己取\n'
        + '· 文字播报：进度/报错用官方 API 的文本消息发（注意频率限制）',
    }
  }
  return {
    transport: 'local',
    text: head + '\n\n不发送：文件就在本机，直接打开或拖到任意聊天窗口。\n'
      + '（这条通道不依赖桥，也不依赖官方 API —— 新用户最稳的选择。）',
  }
}
