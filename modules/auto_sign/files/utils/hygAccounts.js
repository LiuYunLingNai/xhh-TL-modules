/** 星布谷地角色只从当前用户已绑定的米游社账号取得，不使用公共 CK 池。 */
import fetch from 'node-fetch'
import { retryBoundCookie } from './ckAutoRefresh.js'
import { findStokenEntry, stokenToCookie } from './auth.js'

export async function getHygSignAccounts(user, { e, qq } = {}) {
  const accounts = [], errors = [], seen = new Map(), conflicts = new Set()
  for (const [ltuid, mys] of Object.entries(user.mysUsers || {})) {
    if (mys?.type === 'hoyolab') continue
    let ck = mys?.ck || ''
    const sourceGame = ['gs', 'sr', 'zzz'].find(g => mys?.uids?.[g]?.length)
    const sourceUid = sourceGame ? String(mys.uids[sourceGame][0]) : ''
    const failure = (code, msg) => errors.push({ uid: `米游社账号 ${ltuid}`, game: 'hyg', code, msg })
    try {
      if (!/cookie_token(?:_v2)?=/.test(ck) && sourceUid) {
        const entry = findStokenEntry(user.qq || qq, sourceUid)
        if (entry && String(entry.stuid || entry.ltuid || '') === String(ltuid)) ck = (await stokenToCookie(entry)) || ck
      }
      if (!/cookie_token(?:_v2)?=/.test(ck)) { failure('expired', '缺少完整登录凭据，请【#扫码登录】'); continue }
      const owner = /(?:^|;\s*)(?:account_id|ltuid)(?:_v2)?=([^;]+)/.exec(ck)?.[1]
      if (owner && owner !== String(ltuid)) throw new Error('角色属主与登录账号不一致')
      const read = cookie => fetch('https://api-takumi.mihoyo.com/binding/api/getUserGameRolesByCookie?game_biz=hyg_cn', {
        headers: { Cookie: cookie, Referer: 'https://act.mihoyo.com/planet/community/signin/index.html' }, signal: AbortSignal.timeout(12000),
      }).then(r => { if (!r.ok) throw new Error('角色接口请求失败'); return r.json() })
      let res = await read(ck)
      if (sourceUid) res = await retryBoundCookie(res, { e, qq, uid: sourceUid, game: sourceGame, cookie: ck, retry: read, onSuccess: value => { ck = value } })
      if (Number(res?.retcode) !== 0) {
        const expired = [-1,-100,-101,-10001,1001,10001,10103].includes(Number(res?.retcode))
        failure(expired ? 'expired' : 'fail', expired ? '登录暂时无法恢复，请稍后重试；持续失败请【#扫码登录】' : '星布谷地角色查询失败，请稍后重试')
        continue
      }
      if (!Array.isArray(res?.data?.list)) throw new Error('角色列表格式异常')
      for (const role of res.data.list) {
        if (role.game_biz !== 'hyg_cn') continue
        const uid = String(role.game_uid || ''), region = String(role.region || '')
        if (!/^\d+$/.test(uid) || !/^[a-zA-Z0-9_]+$/.test(region)) throw new Error('角色信息不完整')
        const key = `${region}:${uid}`
        if (seen.has(key) && seen.get(key) !== ltuid) { conflicts.add(key); throw new Error('签到角色归属冲突') }
        if (seen.has(key)) continue
        seen.set(key, ltuid)
        accounts.push({ uid, region, ltuid, ck, sourceUid, sourceGame })
      }
    } catch (err) {
      globalThis.logger?.error?.(`[xhh-TL][星布谷地签到] 角色读取失败：${err?.name || 'Error'}`)
      failure('fail', '星布谷地角色读取失败，请稍后重试')
    }
  }
  // 两个绑定账号声称同一个角色时，拒绝整次操作，不能择一使用凭据。
  if (conflicts.size) return { accounts: [], errors }
  return { accounts, errors }
}
