/** 派遣通知只展示本次已核验快照，不另查账号或重算完成状态。 */
export function expeditionCardData(sub, roles, view, { showUid = true } = {}) {
  const fresh = new Set(roles.map(role => role.key))
  const list = view.list.map(role => ({ ...role,
    fresh: fresh.has(role.key),
    label: role.finished ? (fresh.has(role.key) ? '本次完成' : '已完成') : '进行中',
    value: role.finished ? '可领取奖励' : role.text,
    displayName: /^角色\d+$/.test(role.name || '') ? '' : role.name,
  }))
  return { game: 'gs', icon: '探索派遣.png', name: '探索派遣',
    progress: view.total > 0 ? 100 * view.completed / view.total : 0, uid: showUid ? String(sub.uid) : '****', freshCount: roles.length,
    completed: view.completed, total: view.total, remaining: view.total - view.completed,
    allDone: view.completed === view.total, list,
    followup: view.completed === view.total ? '全部派遣已完成，前往游戏领取奖励吧' : '其余 ' + (view.total - view.completed) + ' 名角色完成后会继续提醒',
  }
}
export async function renderExpeditionWithTimeout(render, timeoutMs = 20000) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(render),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('派遣提醒出图超时')), timeoutMs) }),
    ])
  } finally { clearTimeout(timer) }
}
