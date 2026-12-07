/** 原神 dailyNote / widget 的派遣明细。缺字段不猜完成，也不把空列表判为全部完成。 */
export function expeditionDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '时间未知'
  const minutes = Math.max(1, Math.ceil(seconds / 60))
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return hours ? hours + '小时' + (rest ? rest + '分' : '') : minutes + '分钟'
}
export function expeditionView(data, now = Date.now()) {
  if (!Array.isArray(data?.expeditions)) {
    return data?.expedition_unavailable ? { unavailable: true, list: [], total: null, max: null, completed: 0, nextAt: null, summary: '派遣时间暂时获取失败，请稍后再试' } : null
  }
  const sampledAt = Number(data.expedition_observed_at) || now
  const elapsed = Math.max(0, (now - sampledAt) / 1000), duplicates = new Map()
  const list = data.expeditions.filter(v => v && typeof v === 'object').map((raw, index) => {
    const icon = String(raw.avatar_side_icon || raw.avatar_icon || raw.icon || '')
    const identity = String(raw.avatar_id || raw.id || icon || index)
    const ordinal = duplicates.get(identity) || 0; duplicates.set(identity, ordinal + 1)
    const status = String(raw.status || '').toLowerCase()
    const finished = status === 'finished', running = status === 'ongoing'
    const value = raw.remained_time ?? raw.remaining_time
    const valid = value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0
    const seconds = finished ? 0 : valid ? Math.max(0, Number(value) - elapsed) : null
    return { key: identity + ':' + ordinal, icon: (icon.startsWith('https://') || icon.startsWith('http://')) ? icon : '', name: String(raw.avatar_name || raw.name || ('角色' + (index + 1))), finished, running, identityKnown: !!(raw.avatar_id || raw.id || icon), seconds,
      text: finished ? '已完成' : seconds === null ? '时间未知' : seconds <= 0 ? '待确认' : expeditionDuration(seconds).replace('小时', '时'),
      dueAt: !finished && valid ? sampledAt + Number(value) * 1000 : null }
  })
  const running = list.filter(v => !v.finished), known = running.filter(v => v.seconds !== null)
  const completed = list.length - running.length
  let summary = !list.length ? '暂无派遣' : !running.length ? '全部已完成' : known.length !== running.length ? '部分完成时间未知' : '全部完成还需 ' + expeditionDuration(Math.max(...known.map(v => v.seconds)))
  if (known.length && completed < list.length && known.length === running.length && Math.min(...known.map(v => v.seconds)) <= 0) summary = '派遣到时，等待确认'
  const incomplete = data.expeditions.length !== list.length ||
    (data.current_expedition_num != null && Number(data.current_expedition_num) !== list.length)
  return { incomplete, list, total: list.length, completed, max: Number(data.max_expedition_num) || list.length, summary,
    nextAt: known.length ? Math.min(...known.map(v => v.dueAt)) : null }
}


// 侧面头像自带透明留白：出图前裁掉透明边，再居中等比填满圆形头像框。
// 仅处理官方图片域名；sharp 不可用或网络失败时保留原头像。
const expeditionAvatarCache = new Map()
let expeditionSharp
async function expeditionAvatarCover(icon) {
  let url
  try { url = new URL(icon) } catch (_) { return icon }
  if (url.protocol !== 'https:' || !['mihoyo.com', 'hoyoverse.com', 'hoyolab.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return icon
  if (expeditionAvatarCache.has(icon)) return expeditionAvatarCache.get(icon)
  const pending = (async () => {
    const sharp = await (expeditionSharp ||= import('sharp').then(mod => mod.default).catch(() => null))
    if (!sharp || typeof globalThis.fetch !== 'function') return icon
    const response = await fetch(icon, { signal: AbortSignal.timeout(8000), redirect: 'error' })
    if (!response.ok || Number(response.headers.get('content-length')) > 512 * 1024) throw new Error('派遣头像下载失败')
    const chunks = []; let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > 512 * 1024) throw new Error('派遣头像图片过大')
      chunks.push(Buffer.from(chunk))
    }
    const bytes = await sharp(Buffer.concat(chunks), { limitInputPixels: 1024 * 1024 })
      .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 10 })
      .resize(96, 96, { fit: 'cover', position: 'centre' })
      .png().toBuffer()
    return 'data:image/png;base64,' + bytes.toString('base64')
  })().catch(() => { expeditionAvatarCache.delete(icon); return icon })
  if (expeditionAvatarCache.size >= 64) expeditionAvatarCache.delete(expeditionAvatarCache.keys().next().value)
  expeditionAvatarCache.set(icon, pending)
  return pending
}
export async function prepareExpeditionAvatars(view) {
  if (!view?.list?.length) return view
  return { ...view, list: await Promise.all(view.list.map(async role => ({ ...role, icon: role.icon ? await expeditionAvatarCover(role.icon) : '' }))) }
}
