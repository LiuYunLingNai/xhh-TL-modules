import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const setExpeditionReg = /^[#＃]?(?:(?:开启|打开)?(?:原神)?派遣(?:提醒|通知)|(?:原神)?订阅派遣)(?:\s*(\d{9,10}))?$/
export const offExpeditionReg = /^[#＃]?(?:(?:关闭|取消)(?:原神)?(?:派遣(?:提醒|通知)|派遣订阅)|(?:原神)?(?:派遣(?:提醒|通知)|派遣订阅)(?:关闭|取消))(?:\s*(\d{9,10}))?$/
export const listExpeditionReg = /^[#＃]?(?:原神)?派遣(?:提醒|通知|订阅)列表$/

/** 原子落盘。损坏记录报错，不静默清空订阅。 */
export class ExpeditionStore {
  constructor(file) { this.file = file }
  load() {
    let raw
    try { raw = fs.readFileSync(this.file, 'utf8') } catch (error) {
      if (error.code === 'ENOENT') return { schema: 1, subscriptions: {} }
      throw error
    }
    const state = JSON.parse(raw)
    if (state?.schema !== 1 || !state.subscriptions || typeof state.subscriptions !== 'object' || Array.isArray(state.subscriptions)) throw new Error('派遣订阅记录格式错误')
    return state
  }
  save(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = this.file + '.' + crypto.randomUUID() + '.tmp'
    try { fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, this.file) }
    finally { try { fs.unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
  }
}

// 同一文件的命令/投递共享状态，兼容宿主每条消息重新实例化插件和模块热重载。
const sharedKey = Symbol.for('xhh-TL.expedition-operations.v1')
const shared = globalThis[sharedKey] ||= { commands: new Map(), deliveries: new Map() }
export function beginExpeditionCommand(scope, route, uid) {
  const key = JSON.stringify([scope, route.account, route.bot])
  const group = shared.commands.get(key) || { pending: new Set(), resolved: new Map(), serial: 0 }
  for (const task of group.pending) if (task.uid === uid) task.cancelled = true
  const task = { uid, order: ++group.serial, cancelled: false,
    accept(resolvedUid) {
      if (task.cancelled || (group.resolved.get(resolvedUid) || 0) > task.order) return false
      group.resolved.set(resolvedUid, task.order)
      return true
    },
    close() { group.pending.delete(task); if (!group.pending.size) shared.commands.delete(key) }
  }
  group.pending.add(task); shared.commands.set(key, group)
  return task
}
export function cancelExpeditionCommands(scope, route, uid = '') {
  const group = shared.commands.get(JSON.stringify([scope, route.account, route.bot]))
  for (const task of group?.pending || []) if (!uid || !task.uid || task.uid === uid) task.cancelled = true
}
export function validExpeditionView(view, uid = '') {
  return !!view && !view.unavailable && !view.incomplete && /^\d{9,10}$/.test(String(view.uid || '')) &&
    (!uid || String(view.uid) === String(uid)) && Array.isArray(view.list) && view.total === view.list.length &&
    view.list.every(role => role && role.identityKnown !== false && typeof role.key === 'string' &&
      (role.finished === true || role.running === true))
}
export function expeditionDeliverySucceeded(result) {
  if (result === true) return true
  if (!result || typeof result !== 'object' || result instanceof Error) return false
  if (Array.isArray(result)) return result.length > 0 && result.every(expeditionDeliverySucceeded)
  if (result.success === false || result.status === 'failed' || result.status === 'error' ||
      (result.retcode !== undefined && Number(result.retcode) !== 0)) return false
  if (Array.isArray(result.data)) return result.data.length > 0 && result.data.every(expeditionDeliverySucceeded)
  const id = result.message_id ?? result.messageId ?? result.id
  if (id !== undefined && id !== null && String(id) !== '' && (!Array.isArray(id) || id.length > 0)) return true
  return result.data && typeof result.data === 'object' ? expeditionDeliverySucceeded(result.data) : false
}
function bounded(promise, timeoutMs, label) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), timeoutMs) })])
    .finally(() => clearTimeout(timer))
}

/** 只有接口明确 Finished 才提醒。持续完成不会重复，重新派出后自动恢复监控。 */
export function observeExpeditions(previous, view, baseline = false) {
  const slots = {}, pending = []
  for (const role of view.list) {
    const old = previous?.[role.key]
    if (!role.finished && role.running !== true) { if (old) slots[role.key] = { ...old }; continue }
    const notified = role.finished ? baseline || old?.notified === true : false
    slots[role.key] = { finished: role.finished, notified }
    if (role.finished && !notified) pending.push(role)
  }
  return { slots, pending }
}
export function nextExpeditionCheck(view, now, minutes = 10) {
  const interval = Math.max(3, Math.min(60, Number(minutes) || 10)) * 60000
  if (view.nextAt === null || !Number.isFinite(view.nextAt)) return now + interval
  return Math.min(now + interval, Math.max(now + 60000, view.nextAt + 3000))
}
export function sameExpeditionSubscription(current, expected) {
  return !!current && ['revision', 'bot', 'group', 'user', 'account', 'uid'].every(k => String(current[k] ?? '') === String(expected[k] ?? ''))
}

/** 依赖注入隔离查询和投递；异步返回后重新读订阅，避免取消/改订阅后继续推送。 */
export class ExpeditionMonitor {
  constructor({ store, query, send, enabled = () => true, minutes = () => 10, now = Date.now, onError = () => {}, queryTimeoutMs = 120000, sendTimeoutMs = 30000 }) {
    Object.assign(this, { store, query, send, enabled, minutes, now, onError, queryTimeoutMs, sendTimeoutMs }); this.running = false
  }
  deliveryKey(key) { return JSON.stringify([this.store.file || '', key]) }
  async check(key, expected) {
    if (shared.deliveries.has(this.deliveryKey(key))) return
    // 前一账号查询期间也可能关闭了后面的订阅，查询前先复核。
    if (!sameExpeditionSubscription(this.store.load().subscriptions[key], expected)) return
    let view
    try { view = await bounded(Promise.resolve().then(() => this.query(expected)), this.queryTimeoutMs, '派遣查询超时，稍后重试') }
    catch (error) { this.onError(error); view = null }
    let state = this.store.load(), current = state.subscriptions[key]
    if (!this.enabled() || !sameExpeditionSubscription(current, expected)) return
    if (!validExpeditionView(view, current.uid)) {
      current.nextCheck = this.now() + 120000; this.store.save(state); return
    }
    const observation = observeExpeditions(current.slots, view)
    current.slots = observation.slots
    current.nextCheck = nextExpeditionCheck(view, this.now(), this.minutes())
    current.lastChecked = this.now()
    this.store.save(state)
    if (!observation.pending.length) return
    state = this.store.load(); current = state.subscriptions[key]
    if (!this.enabled() || !sameExpeditionSubscription(current, expected)) return
    const deliveryKey = this.deliveryKey(key)
    // 超时只解除本轮调度等待；原投递未结束时不重复发送，迟到回执仍会落盘。
    const delivery = Promise.resolve().then(() => {
      const latest = this.store.load().subscriptions[key]
      if (!this.enabled() || !sameExpeditionSubscription(latest, expected)) return false
      return this.send(latest, observation.pending, view)
    }).catch(error => { this.onError(error); return false }).then(delivered => {
      const state = this.store.load(), sub = state.subscriptions[key]
      if (sameExpeditionSubscription(sub, expected)) {
        if (delivered === true) {
          for (const role of observation.pending) if (sub.slots[role.key]?.finished) sub.slots[role.key].notified = true
        } else sub.nextCheck = this.now() + 120000
        this.store.save(state)
      }
      return delivered === true
    }).finally(() => shared.deliveries.delete(deliveryKey))
    shared.deliveries.set(deliveryKey, delivery)
    try { await bounded(delivery, this.sendTimeoutMs, '派遣消息回执超时，保留待确认状态') }
    catch (error) { this.onError(error) }
  }
  async tick() {
    if (this.running || !this.enabled()) return false
    this.running = true
    try {
      const subscriptions = Object.entries(this.store.load().subscriptions)
        .sort((a, b) => Number(a[1]?.nextCheck || 0) - Number(b[1]?.nextCheck || 0))
      for (const [key, expected] of subscriptions) {
        if (!this.enabled()) break
        if (!expected || Number(expected.nextCheck || 0) > this.now()) continue
        try { await this.check(key, expected) } catch (error) { this.onError(error) }
      }
      return true
    } finally { this.running = false }
  }
}
