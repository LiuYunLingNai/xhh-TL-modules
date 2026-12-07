/**
 * 米游社签到客户端（原神 / 星铁 / 绝区零）
 *
 * 关键点：不复用 TL.js 里那套「每次随机 device_id + 写死假 device_fp」的老 header，
 * 那是签到爱弹极验验证码(retcode 1034/5003/10035/10041)的根因。这里改走与官方
 * genshin / 早柚同源的做法：
 *   1) device_id 按 uid 稳定派生（复用 LiteMysApi 的 deviceId(uid)）
 *   2) 请求前先 getFp 拿「真」设备指纹并全程带上（复用 LiteMysApi 的 getFp 流程）
 *   3) 签到用专用 LK2 salt + x-rpc-signgame，Origin/Referer 指向 act.mihoyo.com
 *
 * 签到接口（GT-Manual / xiaoyao 同款，已核对）：
 *   info : GET  event/luna/info   act_id&region&uid&lang  —— 查询签到状态(is_sign/total_sign_day/first_bind)
 *   home : GET  event/luna/home   同上                     —— 取奖励列表(awards)
 *   sign : POST event/luna/sign   {act_id,region,uid,lang} —— 执行签到
 */

import md5 from 'md5'
import fetch from 'node-fetch'
import LiteMysApi, { getServer } from './mysClient.js'
import { solveByLocalService } from './mysVerify.js'
import { captchaTip } from './captchaTip.js'
import { config } from './pluginConfig.js'

const log = {
  mark: (...a) => (typeof logger !== 'undefined' ? logger.mark(...a) : console.log(...a)),
  error: (...a) => (typeof logger !== 'undefined' ? logger.error(...a) : console.error(...a)),
  debug: (...a) => (typeof logger !== 'undefined' ? logger.debug?.(...a) : null),
}

// 三游戏签到活动 ID（与 TL.js / GT-Manual 一致）
const SIGN_ACT_ID = {
  gs: 'e202311201442471',
  sr: 'e202304121516551',
  zzz: 'e202406242138391',
  hyg: 'e202611241658231',
}

// 签到接口 x-rpc-signgame（gs 传 hk4e；sr/zzz 各自 biz）
const SIGN_GAME = {
  gs: 'hk4e',
  sr: 'hkrpg',
  zzz: 'zzz',
  hyg: 'hyg',
}

const GAME_LABEL = { gs: '原神', sr: '星铁', zzz: '绝区零', hyg: '星布谷地' }

const SIGN_HOST = 'https://api-takumi.mihoyo.com/'
// 签到专用 salt（LK2，@Womsxd）：event/luna/* 的 DS 用它，且不含 q/b
const SIGN_SALT = 'jEpJb9rRARU2rXDA9qYbZ3selxkuct9a'

function getSignDs() {
  const t = Math.round(Date.now() / 1000)
  let r = ''
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (let i = 0; i < 6; i++) r += chars[Math.floor(Math.random() * chars.length)]
  const DS = md5(`salt=${SIGN_SALT}&t=${t}&r=${r}`)
  return `${t},${r},${DS}`
}

/**
 * 组装签到请求 headers。cn 服；device_fp 传入真指纹，device_id 稳定派生。
 */
function buildSignHeaders(cookie, device, deviceFp, game) {
  const headers = {
    Cookie: cookie,
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 12; Mi 10 Build/SKQ1.211006.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.88 Mobile Safari/537.36 miHoYoBBS/2.73.1',
    'Content-Type': 'application/json;charset=UTF-8',
    'x-rpc-app_version': '2.73.1',
    'x-rpc-client_type': '5',
    'x-rpc-device_id': String(device),
    'x-rpc-device_fp': deviceFp || '38d7ee834d1e9',
    'x-rpc-platform': '4',
    'x-rpc-channel': 'miyousheluodi',
    Origin: 'https://act.mihoyo.com',
    Referer: 'https://webstatic.mihoyo.com/',
    DS: getSignDs(),
  }
  const sg = SIGN_GAME[game]
  if (sg) headers['x-rpc-signgame'] = sg
  if (game === 'hyg') Object.assign(headers, { 'x-rpc-captcha_version': 'v4', 'x-rpc-gt_version': 'v4', Referer: 'https://act.mihoyo.com/planet/community/signin/index.html' })
  return headers
}

// 撞验证码的判定：challenge 出现 或 风控码
export function isCaptcha(res) {
  const rc = Number(res?.retcode), d = res?.data || {}, risk = d.gt_result?.is_risk ? d.gt_result : d
  const v4 = risk.geetest_v4 || risk.v4_info || {}
  return !!(risk.challenge || risk.gt || risk.is_risk === true || Number(risk.is_risk) === 1 || Number(risk.risk_code) > 0 || (v4.captcha_id && risk.is_risk !== false && risk.is_risk !== 0) || [1034, 5003, 10035, 10041].includes(rc))
}

/**
 * 对单个 uid 执行签到。
 * @param {string} uid 游戏 uid
 * @param {string} cookie 完整 cookie（角色属主的 cookie_token / cookie_token_v2）
 * @param {'gs'|'sr'|'zzz'} game
 * @param {object} [opts]
 * @param {string} [opts.autoVerifyAddr] 全自动过码服务地址（本机或远程）；配了则撞码自动过（定时任务也走这条）
 * @returns {Promise<{ code, msg, game, uid }>}
 *   code: 'ok' 签到成功 | 'already' 今日已签 | 'captcha' 触发验证码（未过/过码失败）|
 *         'expired' 登录失效 | 'first_bind' 需先手动签 | 'no_role' 接口未找到角色 | 'fail' 其他失败
 */
// 手动与定时撞在同一角色时共用本次结果，避免重复提交。
const inFlight = new Map()
export async function signOne(uid, cookie, game = 'gs', opts = {}) {
  const key = `${game}:${opts.region || ''}:${uid}:${md5(cookie || '')}`
  if (inFlight.has(key)) return inFlight.get(key)
  const task = doSignOne(uid, cookie, game, opts)
  inFlight.set(key, task)
  try { return await task } finally { if (inFlight.get(key) === task) inFlight.delete(key) }
}
async function doSignOne(uid, cookie, game = 'gs', opts = {}) {
  const { autoVerifyAddr = '' } = opts
  const label = GAME_LABEL[game] || game
  const actId = SIGN_ACT_ID[game]
  if (!actId) return { code: 'fail', msg: `不支持的游戏: ${game}`, game, uid }
  if (!uid || !cookie) return { code: 'expired', msg: '登录信息不完整，请【#扫码登录】', game, uid }

  const server = game === 'hyg' ? String(opts.region || '') : getServer(String(uid), game)
  if (!/^[a-zA-Z0-9_]+$/.test(server)) return { code: 'fail', msg: `${label} 角色区服缺失，请重新查询角色`, game, uid }
  const deviceUid = opts.bindingUid || uid

  // 复用 LiteMysApi 取「真」device_fp + 稳定 device_id（避开验证码的关键）
  let deviceFp = ''
  let device = ''
  try {
    const api = new LiteMysApi(deviceUid, cookie, { game, server, log: false })
    device = api.device
    const fpRes = await api.getData('getFp', {
      seed_id: md5(String(uid) + Date.now()).slice(0, 16),
      Getfp: true,
    })
    deviceFp = fpRes?.data?.device_fp || ''
  } catch (err) {
    log.debug(`[xhh-TL][sign] getFp 失败 ${uid}: ${err?.message}`)
  }
  if (game === 'hyg' && !deviceFp) return { code: 'fail', msg: '暂时无法取得签到设备信息，请稍后重试', game, uid }
  if (!device) device = `Yz-${md5(String(uid)).substring(0, 5)}`

  const signBase = `${SIGN_HOST}event/luna${game === 'hyg' ? '/hyg' : ''}`
  const infoUrl = `${signBase}/info?act_id=${actId}&region=${server}&uid=${uid}&lang=zh-cn`
  const signUrl = `${signBase}/sign${game === 'hyg' ? '?lang=zh-cn' : ''}`

  // 只对明确的登录拒绝换票，签到接口超时/断网不重放；一次签到至多换票一次。
  let refreshAttempted = false
  const recover = async (res, retry) => {
    if (refreshAttempted || ![-1, -100, -101, -10001, 1001, 10001, 10103].includes(Number(res?.retcode)) || !/(登录|login)/i.test(res?.message || '')) return res
    refreshAttempted = true
    const { retryBoundCookie } = await import('./ckAutoRefresh.js')
    return retryBoundCookie(res, { e: opts.e, qq: opts.qq, uid: opts.bindingUid || uid, game: opts.bindingGame || game, cookie, retry,
      onSuccess: ck => { cookie = ck } })
  }
  const readInfo = ck => fetch(infoUrl, {
    method: 'GET', headers: buildSignHeaders(ck, device, deviceFp, game), signal: AbortSignal.timeout(12000),
  }).then(r => r.json())

  // 1) 先查状态：已签 / 首绑 / 失效 提前返回，减少无谓 sign 请求
  try {
    let infoRes = await readInfo(cookie)
    infoRes = await recover(infoRes, readInfo)
    if (isCaptcha(infoRes)) {
      const addr = autoVerifyAddr || config().auto_verify_addr || ''
      const out = {}
      if (addr && await solveByLocalService({ cookie, autoVerifyAddr: addr, device, deviceFp, game, clientType: '5', challengeOut: out, captcha: infoRes?.data })) {
        infoRes = await fetch(infoUrl, { headers: { ...buildSignHeaders(cookie, device, deviceFp, game), ...(out.challenge ? { 'x-rpc-challenge': out.challenge } : {}), ...out.headers }, signal: AbortSignal.timeout(12000) }).then(r => r.json())
      }
    }

    log.debug(`[xhh-TL][sign] game=${game} uid=${uid} region=${server} phase=info retcode=${infoRes?.retcode}`)
    if (Number(infoRes?.retcode) === -10002) {
      log.mark(`[xhh-TL][sign] game=${game} uid=${uid} region=${server} phase=info retcode=-10002`)
      return { code: 'no_role', msg: `${label} 未查询到签到角色，请稍后重试并核对绑定 UID`, game, uid }
    }
    if ([-100, -101, 10001, -10001].includes(Number(infoRes?.retcode))) {
      return { code: 'expired', msg: `${label} 登录暂时无法恢复，请稍后重试；持续失败请【#扫码登录】`, game, uid }
    }
    if (isCaptcha(infoRes) || Number(infoRes?.retcode) !== 0) {
      return { code: isCaptcha(infoRes) ? 'captcha' : 'fail', msg: `${label} 签到状态查询失败，请稍后重试`, game, uid }
    }
    if (infoRes?.data?.first_bind) {
      return { code: 'first_bind', msg: `${label} 需先在米游社 App 手动签到一次`, game, uid }
    }
    if (infoRes?.data?.is_sign) {
      const day = infoRes.data.total_sign_day || 0
      return { code: 'already', msg: `${label} 已经签到过了，请勿重复签到（累计第 ${day} 天）`, game, uid }
    }
  } catch (err) {
    log.debug(`[xhh-TL][sign] info 失败 ${uid}: ${err?.message}`)
    return { code: 'fail', msg: `${label} 签到状态查询失败，请稍后重试`, game, uid }
  }

  // 发一次签到 POST，归一成 { rc, res }
  let challenge = ''
  let verificationHeaders = {}
  const doSign = async (requestCookie = cookie) => {
    const body = JSON.stringify({ act_id: actId, region: server, uid: String(uid), lang: 'zh-cn' })
    const res = await fetch(signUrl, {
      method: 'POST',
      headers: { ...buildSignHeaders(requestCookie, device, deviceFp, game), ...(challenge ? { 'x-rpc-challenge': challenge } : {}), ...verificationHeaders },
      body,
      signal: AbortSignal.timeout(12000),
    }).then((r) => r.json())
    log.debug(`[xhh-TL][sign] game=${game} uid=${uid} region=${server} phase=sign retcode=${res?.retcode}`)
    return { rc: Number(res?.retcode), res }
  }

  // 2) 执行签到：过码后携带验证凭据限次重试。
  try {
    let { rc, res: signRes } = await doSign()
    signRes = await recover(signRes, async ck => (await doSign(ck)).res)
    rc = Number(signRes?.retcode)

    // 撞码：配了全自动过码服务就直接过；没配就只提示稍后再试
    const auto = autoVerifyAddr || config().auto_verify_addr || ''
    let verified = false
    if (isCaptcha(signRes) && auto) {
      log.mark(`[xhh-TL][sign] uid=${uid} 撞验证码，尝试过码…`)
      const challengeOut = {}
      const ok = await solveByLocalService({ cookie, autoVerifyAddr: auto, device, deviceFp, game, clientType: '5', challengeOut, captcha: signRes?.data?.gt_result || signRes?.data })
      if (ok) {
        verified = true
        challenge = challengeOut.challenge || ''
        verificationHeaders = challengeOut.headers || {}
        for (const gap of (verificationHeaders['x-rpc-lot_number'] ? [0] : [0, 6000, 15000])) {
          if (gap) await new Promise(resolve => setTimeout(resolve, gap))
          ;({ rc, res: signRes } = await doSign())
          if (!isCaptcha(signRes)) break
        }
      }
    }

    // -5003：今日已签（部分区服签到成功也走这个码）
    if (rc === -5003) {
      return { code: 'already', msg: `${label} 已经签到过了，请勿重复签到`, game, uid }
    }
    if (isCaptcha(signRes)) {
      // 验证成功不等于签到成功，按最终业务响应提示。
      return {
        code: 'captcha',
        msg: verified ? '已尝试自动验证并重试，米游社仍要求验证码，请稍后再试' : captchaTip(),
        game,
        uid,
      }
    }
    if ([-100, -101, 10001, -10001].includes(rc)) {
      return { code: 'expired', msg: `${label} 登录暂时无法恢复，请稍后重试；持续失败请【#扫码登录】`, game, uid }
    }
    // -10002 是本次接口未查到角色，不等于用户未绑定；上层保留失败结果。
    if (rc === -10002) {
      log.mark(`[xhh-TL][sign] game=${game} uid=${uid} region=${server} phase=sign retcode=-10002`)
      return { code: 'no_role', msg: `${label} 未查询到签到角色，请稍后重试并核对绑定 UID`, game, uid }
    }
    if (rc === 0 && game === 'hyg') {
      const confirmed = await readInfo(cookie)
      if (Number(confirmed?.retcode) !== 0 || confirmed?.data?.is_sign !== true) return { code: 'fail', msg: `${label} 签到结果暂未确认，请稍后查询`, game, uid }
    }
    if (rc === 0) {
      return { code: 'ok', msg: `${label} 签到成功`, game, uid }
    }
    return { code: 'fail', msg: `${label} 签到失败，请稍后重试`, game, uid }
  } catch (err) {
    log.error(`[xhh-TL][sign] sign 请求异常 ${uid}: ${err?.message}`)
    return { code: 'fail', msg: `${label} 签到请求异常，请稍后重试`, game, uid }
  }
}

export { SIGN_ACT_ID, SIGN_GAME, GAME_LABEL }
export default { signOne }
