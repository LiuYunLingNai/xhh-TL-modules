import path from 'node:path'
import plugin from '../../../lib/plugins/plugin.js'
import Runtime from '../../../lib/plugins/runtime.js'
import { StaminaService, getShowUid } from '../utils/staminaService.js'
import { expeditionView, prepareExpeditionAvatars } from '../utils/expeditionData.js'
import { ExpeditionStore, ExpeditionMonitor, observeExpeditions, nextExpeditionCheck, setExpeditionReg, offExpeditionReg, listExpeditionReg, beginExpeditionCommand, cancelExpeditionCommands, validExpeditionView, expeditionDeliverySucceeded, sameExpeditionSubscription } from '../utils/expeditionSubscription.js'
import { config, pluginDir, pickCharacterPortrait, toDataUrlTrim, getImageFormat } from '../utils/pluginConfig.js'
import { guardModule, isModuleEnabled } from '../utils/modules.js'
import { taskIsCurrent } from '../utils/taskLifecycle.js'
import { subscriptionRoute, ownsSubscription, resolveDeliveryBot, protocolId, mention } from '../utils/delivery.js'
import { quoteEnabled } from '../utils/replyHelper.js'
import { renderTpl } from '../utils/render.js'
import { roundCorners } from '../utils/renderImage.js'
import { expeditionCardData, renderExpeditionWithTimeout } from '../utils/expeditionCard.js'

export class expeditionPush extends plugin {
  constructor() {
    super({ name: '[小火花]原神派遣提醒', dsc: '派遣完成通知', event: 'message', priority: -Infinity,
      rule: [{ reg: listExpeditionReg.source, fnc: 'list' }, { reg: offExpeditionReg.source, fnc: 'off' }, { reg: setExpeditionReg.source, fnc: 'subscribe' }] })
    this.store = new ExpeditionStore(path.join(pluginDir, 'data', 'expedition_subscriptions.json'))
    this.monitor = new ExpeditionMonitor({ store: this.store, query: sub => this.query(sub), send: (sub, roles, view) => this.send(sub, roles, view),
      enabled: () => taskIsCurrent() && isModuleEnabled('expedition_push'), minutes: () => config().expedition_push_poll_minutes,
      onError: error => globalThis.logger?.warn?.('[小火花][派遣提醒] ' + error.message) })
    this.task = { name: '小火花原神派遣到期检查', cron: '15 * * * * *', fnc: () => this.monitor.tick(), log: false }
  }
  account(e) { return String(e.originalUserId || e.user_id) }
  eventFor(sub) {
    const bot = resolveDeliveryBot(sub.bot, sub.group)
    const e = { user_id: sub.user, originalUserId: sub.account, self_id: sub.bot, bot, isGroup: !!sub.group, group_id: sub.group || undefined,
      message: [], msg: '', reply: async () => false, sender: { nickname: sub.user } }
    if (sub.group) e.group = bot.pickGroup(protocolId(sub.group))
    e.runtime = new Runtime(e)
    return e
  }
  async query(sub, event = null) {
    const e = event || this.eventFor(sub)
    const item = await new StaminaService().note(e, 'gs', true, sub.account, sub.uid || null, { allowDetail: false, expeditionOnly: true })
    if (!item || typeof item !== 'object') return null
    const view = expeditionView(item)
    const result = view ? { ...view, uid: String(item.uid) } : null
    return validExpeditionView(result, sub.uid) ? result : null
  }
  async subscribe(e) {
    const uid = String(e.msg || '').match(setExpeditionReg)?.[1] || ''
    let route
    try { route = { ...subscriptionRoute(e), group: e.group_id ? String(e.group_id) : '' } }
    catch (error) { return e.reply(error.message, quoteEnabled()) }
    const command = beginExpeditionCommand(pluginDir, route, uid)
    try {
      const view = await this.query({ ...route, uid }, e).catch(() => null)
      if (command.cancelled || !taskIsCurrent() || !isModuleEnabled('expedition_push')) return false
      if (!validExpeditionView(view, uid)) return e.reply('暂时无法读取派遣状态，请确认已扫码登录原神，稍后重试。', quoteEnabled())
      if (!command.accept(view.uid)) return false
      const key = this.account(e) + ':' + view.uid
      const state = this.store.load(), old = state.subscriptions[key]
      if (!ownsSubscription(old, e)) return e.reply('请到原订阅机器人处关闭派遣提醒后再设置。', quoteEnabled())
      const existing = old && old.bot === route.bot && old.group === route.group && old.user === route.user
      if (existing) return e.reply('UID ' + view.uid + ' 已在这里开启派遣提醒，无需重复订阅。', quoteEnabled())
      const now = Date.now()
      state.subscriptions[key] = { ...route, uid: view.uid, slots: observeExpeditions(old?.slots, view, !old).slots,
        nextCheck: nextExpeditionCheck(view, now, config().expedition_push_poll_minutes), createdAt: now }
      this.store.save(state)
      return e.reply('已开启原神派遣提醒（UID ' + view.uid + '）。\n' + view.summary + (view.completed ? '，已有 ' + view.completed + ' 名角色可领取。' : '。') +
        '\n后续派遣完成会在' + (route.group ? '本群 @你' : '当前私聊') + '提醒，每轮只提醒一次；重新派出后自动继续监控。\n关闭：#关闭派遣提醒 ' + view.uid, quoteEnabled())
    } finally { command.close() }
  }
  async off(e) {
    const uid = String(e.msg || '').match(offExpeditionReg)?.[1] || ''
    cancelExpeditionCommands(pluginDir, { account: this.account(e), bot: String(e.self_id ?? e.bot?.uin ?? '') }, uid)
    const state = this.store.load(), account = this.account(e)
    let count = 0, foreign = 0
    for (const [key, sub] of Object.entries(state.subscriptions)) {
      if (sub.account !== account || (uid && sub.uid !== uid)) continue
      if (!ownsSubscription(sub, e)) { foreign++; continue }
      delete state.subscriptions[key]; count++
    }
    if (count) this.store.save(state)
    return e.reply(count ? '已关闭 ' + count + ' 个原神 UID 的派遣提醒。' : foreign ? '请到原订阅机器人处关闭派遣提醒。' : '你还没有开启' + (uid ? '该 UID 的' : '') + '派遣提醒。', quoteEnabled())
  }
  async list(e) {
    const rows = Object.values(this.store.load().subscriptions).filter(sub => sub.account === this.account(e) && ownsSubscription(sub, e))
    return e.reply(rows.length ? ['你的原神派遣提醒：', ...rows.map(sub => 'UID ' + sub.uid + ' · ' + (sub.group ? '群 ' + sub.group : '私聊')),
      '关闭单号：#关闭派遣提醒 UID；全部关闭：#关闭派遣提醒'].join('\n') : '你还没有开启派遣提醒。发送 #派遣提醒，或 #派遣提醒 UID 订阅指定账号。', quoteEnabled())
  }
  async renderCard(sub, roles, view, showUid) {
    const prepared = await prepareExpeditionAvatars(view)
    const d = expeditionCardData(sub, roles, prepared, { showUid })
    const portrait = pickCharacterPortrait('gs')
    if (portrait) d.portrait = await toDataUrlTrim(portrait, { trimSolid: true })
    const image = await renderTpl(this.eventFor(sub), {
      tpl: 'expeditionReminder',
      tplFile: path.join(pluginDir, 'resources', 'expedition', 'Reminder.html'),
      saveId: 'expedition_' + String(sub.uid),
      data: { d },
      baseScale: 1.4,
      rem: true,
      reply: false,
    })
    return image ? roundCorners(image, { imgType: getImageFormat() }) : null
  }
  async send(sub, roles, view) {
    const current = () => taskIsCurrent() && isModuleEnabled('expedition_push') &&
      sameExpeditionSubscription(this.store.load().subscriptions[sub.account + ':' + sub.uid], sub)
    if (!current() || !validExpeditionView(view, sub.uid)) return false
    const showUid = await getShowUid(sub.account).catch(() => false)
    let image = null
    try {
      const buffer = await renderExpeditionWithTimeout(() => this.renderCard(sub, roles, view, showUid))
      if (buffer && typeof globalThis.segment?.image === 'function') image = globalThis.segment.image(buffer)
    } catch (error) { globalThis.logger?.warn?.('[小火花][派遣提醒] 出图失败，改用文字提醒：' + error.message) }
    // 渲染含异步下载/截图；出图期间取消、换群或热重载后，不能再向旧位置投递。
    if (!current()) return false
    const bot = resolveDeliveryBot(sub.bot, sub.group)
    const text = '原神探索派遣已完成！\nUID：' + (showUid ? sub.uid : '****') + '\n本次有 ' + roles.length + ' 名角色完成派遣，可以前往领取。\n' +
      (view.completed === view.total ? '全部 ' + view.total + ' 名角色均已完成。' : '已完成 ' + view.completed + ' / ' + view.total + '，其余角色会继续监控。')
    const target = sub.group ? bot.pickGroup(protocolId(sub.group)) : bot.pickFriend?.(protocolId(sub.user))
    if (typeof target?.sendMsg !== 'function') throw new Error('当前机器人不支持订阅位置的消息发送')
    // 沿用到期提醒的顺序：@ → 图片 → 文案；渲染失败仍及时投递文字。
    const message = image ? [...(sub.group ? [mention(sub.user), '\n'] : []), image, '你的探索派遣完成啦，记得去游戏里领取奖励~'] :
      sub.group ? [mention(sub.user), '\n' + text] : text
    const result = await target.sendMsg(message)
    if (!expeditionDeliverySucceeded(result)) throw new Error('派遣提醒未确认送达')
    return true
  }
}
guardModule(expeditionPush, 'expedition_push', ['subscribe', 'off', 'list'])
