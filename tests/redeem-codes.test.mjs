import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import crypto from 'node:crypto'
const root = new URL('../', import.meta.url)
const read = file => fs.readFileSync(new URL(file, root), 'utf8')
const clientSource = read('modules/redeem/files/utils/redeemClient.js').replace(/^import .*$/gm, '').replace(/export /g, '')
const appSource = read('modules/redeem/files/apps/redeemCodes.js').replace(/^import .*$/gm, '').replace(/export /g, '')
const sample = ['她所眷爱的世界', '冰之女皇安娜丝塔夏', '冬日待家达妮卡']
function harness(retcodes = []) {
  const requests = [], replies = [], waits = [], store = new Map()
  let now = 100000
  const context = vm.createContext({ URLSearchParams, AbortController, crypto,
    Date: class extends Date { static now() { return now } },
    setTimeout: (fn, delay) => { if (delay !== 20000) { waits.push(delay); now += delay; queueMicrotask(fn) } return 1 }, clearTimeout() {},
    fetch: async (url, options) => { const u = new URL(url); requests.push({ url: u, options }); return { ok: true, json: async () => u.pathname.includes('getUserGameRoles') ? { retcode: 0, data: { list: [{ game_biz: 'hk4e_cn', game_uid: '100000001', region: 'cn_gf01' }] } } : { retcode: retcodes.shift() ?? 0, message: 'OK' } } },
    plugin: class { constructor(options) { Object.assign(this, options) } },
    Runtime: class {}, taskIsCurrent: () => true, isModuleEnabled: () => true, quoteEnabled: () => false,
    createUser: async () => ({ qq: 'owner' }), hasRuntimeBinding: () => true,
    getSignAccounts: () => [{ uid: '100000001', ltuid: '101', ck: 'account_id=101;cookie_token=fixture;' }],
    cookiePart: (s, k) => new RegExp('(?:^|;)'+k+'=([^;]+)').exec(s)?.[1] || '',
    findStokenEntry: () => null, stokenToCookie: async () => '', logger: { info() {}, warn() {}, error() {} },
    redis: { get: async k => store.get(k), set: async (k, v, options) => { if (options?.NX && store.has(k)) return null; store.set(k, v); return 'OK' }, eval: async (_, { keys, arguments: args }) => { if (store.get(keys[0]) === args[0]) store.delete(keys[0]) }, hGet: async () => null },
  })
  const api = vm.runInContext(clientSource+'\n'+appSource+'\n({parseCommand,normalizeCodes,redeemCode,COMMAND_REG,redeemCodes})', context)
  const event = msg => ({ msg, user_id: 'owner', self_id: 'bot', runtime: { ready: async () => {} }, reply: async msg => replies.push(msg) })
  return { api, requests, replies, waits, store, event }
}
const plain = value => JSON.parse(JSON.stringify(value))
for (const [prefix, game] of [['#','gs'],['*','sr'],['%','zzz'],['#原神','gs'],['#星铁','sr'],['#绝区零','zzz']]) {
  for (const alias of ['使用兑换码','兑换码使用']) test(prefix+alias+' 中文多行', () => {
    const { api } = harness(), msg = prefix+alias+sample.join('\n')
    assert.match(msg, new RegExp(api.COMMAND_REG))
    assert.deepEqual(plain(api.parseCommand(msg)), { game, action: 'redeem', codes: sample })
  })
}
for (const separator of [' ', '\n', '\r\n', '\t', ',', '，', ';', '；', '、', '　']) test('批量分隔 '+JSON.stringify(separator), () => {
  assert.deepEqual(plain(harness().api.parseCommand('#使用兑换码'+separator+sample.join(separator)+separator)).codes, sample)
})
test('中英文混合、重复码和末尾标点', () => {
  assert.deepEqual(plain(harness().api.parseCommand('#使用兑换码，测试Ab12；ABC123\n测试ab12、abc123，')).codes, ['测试AB12','ABC123'])
})
test('20个不同的码可用，21个被拒绝，重复不占名额', () => {
  const { api } = harness(), codes = Array.from({length:20}, (_,i) => '中文'+i)
  assert.equal(api.parseCommand('#使用兑换码 '+codes.join('\n')).codes.length, 20)
  assert.equal(api.parseCommand('#使用兑换码 '+codes.concat('超出数量').join('\n')).action, 'usage')
  assert.equal(api.parseCommand('#使用兑换码 '+Array(25).fill('重复码').join('\n')).codes.length, 1)
})
for (const code of ['a', '中', '😀😀', 'https://example.com', 'abc-def', '中'.repeat(65), ',，;；、']) test('拒绝非法输入 '+code.slice(0,20), () => {
  assert.equal(harness().api.parseCommand('#使用兑换码 '+code).action, 'usage')
})
test('长度按Unicode码点校验', () => {
  const { api } = harness()
  assert.equal(api.parseCommand('#使用兑换码 '+ '𠀀'.repeat(64)).action, 'redeem')
  assert.equal(api.parseCommand('#使用兑换码 '+ '𠀀'.repeat(65)).action, 'usage')
})
test('不带码与自动订阅行为保持', () => {
  const { api } = harness()
  assert.equal(api.parseCommand('#使用兑换码').codes, null)
  for (const [arg, action] of [['','on'],['开启','on'],['关闭','off'],['状态','status'],['中文码','usage']]) assert.equal(api.parseCommand('#自动兑换码'+arg).action, action)
  assert.equal(api.parseCommand('无关消息'), null)
})
test('收录码支持中文，保留时效过滤、去重与通用码排除', () => {
  const { api } = harness(), now = 1000000
  const rows = [...sample, sample[0], 'test12', 'TEST12', 'GENSHINGIFT', 'bad!'].map(code => ({code, added_at:now}))
  rows.push({code:'旧中文码',added_at:1}, {code:'未来码',added_at:now+1000})
  assert.deepEqual(plain(api.normalizeCodes(rows,now)).map(x=>x.code), [...sample,'TEST12'])
})
test('完整handler串行兑换三个中文码，逐码结果及冷却均保留', async () => {
  const h = harness(), app = new h.api.redeemCodes()
  assert.equal(await app.handle(h.event('#兑换码使用'+sample.join('\n'))), true)
  const exchanges = h.requests.filter(x=>x.url.searchParams.has('cdkey'))
  assert.deepEqual(exchanges.map(x=>x.url.searchParams.get('cdkey')), sample)
  assert.equal(exchanges.every(x=>x.url.searchParams.get('uid')==='100000001'), true)
  assert.deepEqual(h.waits, [6500,6500])
  assert.match(h.replies[0], /共3个/)
  for (const code of sample) assert.ok(h.replies[1].includes(code+'：兑换成功'))
  assert.equal([...h.store.keys()].some(k=>k.includes(':lock:')), false)
})
test('无效或已用码继续兑换后续码', async () => {
  const h=harness([-2003,-2017,0])
  await new h.api.redeemCodes().handle(h.event('#使用兑换码 '+sample.join('\n')))
  assert.equal(h.requests.filter(x=>x.url.searchParams.has('cdkey')).length,3)
  assert.match(h.replies[1], /无效的兑换码/)
  assert.match(h.replies[1], /已被使用/)
})
for (const code of [-2016,-1035,-1071]) test('冷却或登录安全异常停止本批 '+code, async () => {
  const h=harness([code])
  await new h.api.redeemCodes().handle(h.event('#使用兑换码 '+sample.join('\n')))
  assert.equal(h.requests.filter(x=>x.url.searchParams.has('cdkey')).length,1)
})
for (const game of ['gs','sr','zzz']) test('官方请求URL无损传递中文 '+game, async () => {
  const h=harness()
  await h.api.redeemCode(game, {game_uid:'100000001',region:'test'},'fixture',sample[0])
  assert.equal(h.requests[0].url.searchParams.get('cdkey'),sample[0])
})
