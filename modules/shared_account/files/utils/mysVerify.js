/**
 * 米游社过码 —— 全自动服务
 *
 * 撞码时把账号 cookie 交给过码服务（#过码部署 装在本机的那套，或公共/远程服务），
 * 服务自己完成「申请极验 → 解滑块 → 回交米游社」，全程不需要用户手划。
 *
 * ⚠️ game 必须一起送过去：星铁/绝区零申请极验要带 x-rpc-challenge_game（6 / 8），
 * 服务端拿不到游戏就会按原神走，zzz 的验证码清不掉。
 */

import fetch from 'node-fetch'

const log = {
  mark: (...a) => (typeof logger !== 'undefined' ? logger.mark(...a) : console.log(...a)),
  error: (...a) => (typeof logger !== 'undefined' ? logger.error(...a) : console.error(...a)),
}

/**
 * 本地自动过码服务：POST {cookie} → 服务自己跑「申请→解滑块→回交」全流程。
 *
 * @param {object} opts
 * @param {string} opts.cookie 完整 cookie（需含 cookie_token / account_id）
 * @param {string} opts.autoVerifyAddr 过码服务地址
 * @param {string|object} [opts.device] 撞码那次请求的设备（id 字符串或 { id, fp }）
 * @param {string} [opts.deviceFp] 设备指纹
 * @param {string} [opts.clientType] 客户端形态：2=App / 5=网页
 * @param {string} [opts.game] gs / sr / zzz / hyg
 * @param {object} [opts.challengeOut] 传对象进来时，会把米游社颁的 challenge 写进 .challenge ——
 *   POST 类接口（签到）必须拿它当 x-rpc-challenge 重发才放行，光清风险分不管用。
 * @returns {Promise<boolean>} 是否过码成功
 */
export async function solveByLocalService({
  cookie,
  autoVerifyAddr,
  device = null,
  deviceFp = '',
  clientType = '',
  game = '',
  challengeOut = null,
  captcha = null,
}) {
  try {
    // 把调用方的设备/客户端类型/游戏一起送过去：过码要跟调用方同一套身份，米游社才认
    const devId = typeof device === 'object' && device ? device.id : device
    const devFp = (typeof device === 'object' && device ? device.fp : '') || deviceFp || ''
    if (challengeOut) { delete challengeOut.challenge; delete challengeOut.headers }
    const payload = { cookie }
    if (captcha && typeof captcha === 'object') {
      const risk = captcha.gt_result || captcha
      const v4 = risk.geetest_v4 || risk.v4_info
      payload.captcha = {}
      if (v4 && typeof v4.captcha_id === 'string') payload.captcha.geetest_v4 = {
        captcha_id: v4.captcha_id, ...(typeof v4.risk_type === 'string' ? { risk_type: v4.risk_type } : {}),
      }
      for (const key of ['gt', 'challenge', 'gt_version']) if (typeof risk[key] === 'string') payload.captcha[key] = risk[key]
    }
    if (devId) {
      payload.deviceId = String(devId)
      payload.deviceFp = String(devFp)
    }
    if (clientType) payload.clientType = String(clientType)
    if (game) payload.game = String(game)
    const res = await fetch(autoVerifyAddr, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(360000),
    }).then((r) => r.json())
    if (res?.data?.result === 'ok') {
      if (challengeOut) {
        challengeOut.challenge = typeof res.data.challenge === 'string' ? res.data.challenge : ''
        const values = res.data.geetest_v4 || res.data.v4_info || res.data
        const fields = ['lot_number', 'captcha_output', 'pass_token', 'gen_time']
        const headers = {}
        for (const key of fields) {
          const value = values[key] ?? res.data.headers?.[`x-rpc-${key}`]
          if ((typeof value === 'string' || typeof value === 'number') && String(value).length <= 16384 && !/[\r\n]/.test(String(value))) headers[`x-rpc-${key}`] = String(value)
        }
        if (fields.every(key => headers[`x-rpc-${key}`])) challengeOut.headers = { ...headers, 'x-rpc-captcha_version': 'v4' }
        if (!challengeOut.challenge && !challengeOut.headers) return false
      }
      log.mark(`[xhh-TL][verify] 自动验证服务返回有效结果（第 ${res.data.round || 1} 轮）`)
      return true
    }
    log.mark('[xhh-TL][verify] 自动验证服务未返回有效验证结果')
    return false
  } catch (err) {
    log.error(`[xhh-TL][verify] 本地服务不可用: ${err?.message}`)
    return false
  }
}

/**
 * 批量自动过码：一次把所有账号的 cookie 提交给服务，服务端并发跑。
 * 多账号时总耗时≈最慢那个号，而不是逐个相加（服务端按 display 池大小并发）。
 * @param {string[]} cookies 各账号的完整 cookie
 * @param {string} autoVerifyAddr
 * @param {string} [game] gs / sr / zzz / hyg
 * @returns {Promise<boolean[]>} 与 cookies 等长的结果数组
 */
export async function solveBatchByLocalService(cookies, autoVerifyAddr, game = '') {
  const n = cookies.length
  if (!autoVerifyAddr || !n) return new Array(n).fill(false)
  try {
    const payload = { cookies }
    if (game) payload.game = String(game)
    const res = await fetch(autoVerifyAddr, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(600000),
    }).then((r) => r.json())
    const results = res?.data?.results
    if (!Array.isArray(results)) {
      log.mark(`[xhh-TL][verify] 批量过码返回异常: ${JSON.stringify(res).slice(0, 120)}`)
      return new Array(n).fill(false)
    }
    const okCount = results.filter((r) => r?.ok).length
    log.mark(`[xhh-TL][verify] 批量自动过码完成：${okCount}/${n} 成功`)
    return results.map((r) => !!r?.ok)
  } catch (err) {
    log.error(`[xhh-TL][verify] 批量过码服务不可用: ${err?.message}`)
    return new Array(n).fill(false)
  }
}

export default { solveByLocalService, solveBatchByLocalService }
