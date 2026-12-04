import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
const read = file => fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
const client = read('modules/redeem/files/utils/redeemClient.js').replace(/^import .*$/gm,'').replace(/export /g,'')
const app = read('modules/redeem/files/apps/redeemCodes.js').replace(/^import .*$/gm,'').replace(/export /g,'')
const SUBS='Yunzai:ycdk:auto:subs',STATUS='Yunzai:ycdk:auto:status'
const codes=['她所眷爱的世界','冰之女皇安娜丝塔夏','冬宫侍影达妮卡']
function harness(options={}) {
 let clock=1796388897000, enabled=true, current=true
 const hashes=options.hashes||new Map(), values=options.values||new Map(), requests=[], messages=[], logs=[], pauses=[]
 const hash=k=>{if(!hashes.has(k))hashes.set(k,new Map());return hashes.get(k)}
 const redis={hGet:async(k,f)=>hash(k).get(f),hGetAll:async k=>Object.fromEntries(hash(k)),hSet:async(k,f,v)=>hash(k).set(f,v),hDel:async(k,f)=>hash(k).delete(f),get:async k=>values.get(k),set:async(k,v,o)=>{if(o?.NX&&values.has(k))return null;values.set(k,v);return 'OK'},eval:async(_,{keys,arguments:a})=>{if(values.get(keys[0])===a[0])values.delete(keys[0])}}
 const user={qq:'caller'}, accounts=options.accounts||[{uid:'100000001',ltuid:'101',ck:'account_id=101;cookie_token=fixture;'}]
 const ctx=vm.createContext({crypto,URLSearchParams,AbortController,AsyncLocalStorage,root:'test-root',Date:class extends Date{static now(){return clock}},
 setTimeout:(fn,ms)=>{if(ms!==20000){pauses.push(ms);clock+=ms;options.onWait?.({hashes,values});queueMicrotask(fn)}return 1},clearTimeout(){},
 fetch:async(url,init)=>{const u=new URL(url);requests.push(u);if(options.failSource&&!u.pathname.includes('webExchange'))throw Error('source down');let data
 if(u.pathname.includes('user_instant'))data={retcode:0,data:{list:options.posts??[{post:{post:{created_at:Math.floor(clock/1000)-20*86400,structured_content:JSON.stringify([{link:'https://other.invalid/?act_id=wrong'},{link:'https://webstatic.mihoyo.com/bbs/event/live/index.html?act_id=official123'}])}}}]}}
 else if(u.pathname.includes('/home/new'))data={retcode:0,data:{navigator:options.nav??[]}}
 else if(u.pathname.endsWith('/miyolive/index')){assert.equal(init.headers['x-rpc-act_id'],'official123');data=options.index??{retcode:0,data:{live:{remain:0,code_ver:'abc'}}}}
 else if(u.pathname.endsWith('/refreshCode'))data={retcode:0,data:{code_list:options.rows??codes.map(code=>({code,to_get_time:String(Math.floor(clock/1000)-60)}))}}
 else if(u.pathname.includes('getUserGameRoles'))data={retcode:0,data:{list:accounts.map(a=>({game_uid:a.uid,region:'cn_gf01',game_biz:u.searchParams.get('game_biz')}))}}
 else if(u.pathname.endsWith('/webExchangeCdkey')){options.onExchange?.({hashes,values,url:u});data={retcode:options.retcode??0,message:'OK'}}
 else throw Error('unexpected source '+u.hostname+u.pathname)
 return{ok:true,json:async()=>data}},redis,logger:Object.fromEntries(['info','warn','error'].map(k=>[k,s=>logs.push(s)])),
 plugin:class{constructor(o){Object.assign(this,o)}},Runtime:class{async ready(){}},createUser:async qq=>{assert.equal(qq,'caller');return user},getSignAccounts:()=>accounts,hasRuntimeBinding:()=>true,findStokenEntry:()=>null,stokenToCookie:async()=>'',cookiePart:(s,k)=>new RegExp('(?:^|;)'+k+'=([^;]+)').exec(s)?.[1]||'',isModuleEnabled:()=>enabled,taskIsCurrent:()=>current,quoteEnabled:()=>false,
 Bot:options.noBot?{}:{bot:{uin:'bot',pickGroup:id=>({sendMsg:async msg=>messages.push({id,msg})}),pickFriend:id=>({sendMsg:async msg=>messages.push({id,msg})})}}})
 const api=vm.runInContext(client+'\n'+app+'\n({getCodes,getAutoCodes,redeemCodes})',ctx)
 const instance=new api.redeemCodes()
 const event=msg=>({msg,user_id:'caller',self_id:'bot',isGroup:true,group_id:'group',runtime:{ready:async()=>{}},reply:async msg=>messages.push({id:'group',msg})})
 const key=JSON.stringify(['bot','caller','gs']),sub={qq:'caller',bot:'bot',group:'group',game:'gs'}
 const subscribe=(game='gs',group='group')=>{const k=JSON.stringify(['bot','caller',game]);hash(SUBS).set(k,JSON.stringify({...sub,game,group}));return k}
 return{api,instance,event,requests,messages,logs,pauses,hashes,values,key,subscribe,ctx,disable:()=>enabled=false,cancelGeneration:()=>current=false,advance:ms=>clock+=ms}
}
const exchanges=h=>h.requests.filter(u=>u.pathname.endsWith('/webExchangeCdkey'))
for(const game of ['gs','sr','zzz'])test('三游戏空参与订阅共享官方国服源 '+game,async()=>{
 const h=harness();const a=await h.api.getCodes(game),b=await h.api.getAutoCodes(game)
 assert.deepEqual(Array.from(a,x=>x.code),codes);assert.equal(a,b)
 assert.equal(h.requests.filter(u=>u.pathname.endsWith('/refreshCode')).length,1)
 assert.ok(h.requests.every(u=>u.hostname.endsWith('mihoyo.com')))
})
test('空参完整handler仅兑换官方三码，不插入国际服社区码',async()=>{
 const h=harness();await h.instance.handle(h.event('#使用兑换码  \n'))
 assert.deepEqual(exchanges(h).map(u=>u.searchParams.get('cdkey')),codes)
 assert.ok(h.messages.some(x=>x.msg.includes('共3个')))
})
test('旧预告仍可提供刚发布的码，未来码及无效占位不入队',async()=>{
 const h=harness({rows:[{code:codes[0],to_get_time:'1796388896'},{code:'未公布代码',to_get_time:'1796388898'},{code:''},{code:codes[1]}]})
 assert.deepEqual(Array.from(await h.api.getCodes('gs'),x=>x.code),codes.slice(0,2))
})
test('官方动态无活动时使用与查码一致的导航',async()=>{
 const h=harness({posts:[],nav:[{name:'前瞻特别节目',app_path:'https://webstatic.mihoyo.com/?act_id=official123'}]})
 assert.equal((await h.api.getCodes('gs')).length,3)
})
for(const opt of [{posts:[]},{index:{retcode:-500007,data:null}},{index:{retcode:0,data:{live:{remain:30,code_ver:'a'}}}},{rows:[]}])test('无可用官方码不回退其他源 '+JSON.stringify(opt),async()=>{
 const h=harness(opt);await h.instance.handle(h.event('#使用兑换码'))
 assert.equal(exchanges(h).length,0);assert.match(h.messages[0].msg,/暂无可用的官方国服兑换码/)
})
test('官方接口失败不静默改用社区，失败缓存可恢复',async()=>{
 const options={failSource:true},h=harness(options)
 await assert.rejects(h.api.getCodes('gs'),/source down/)
 options.failSource=false
 assert.equal((await h.api.getCodes('gs')).length,3)
})
test('开启订阅立即处理官方三码并持久保存检查结果',async()=>{
 const h=harness();await h.instance.handle(h.event('#自动兑换码'))
 assert.equal(exchanges(h).length,3);assert.ok(h.hashes.get(SUBS).has(h.key));assert.ok(h.hashes.get(STATUS).has(h.key))
 assert.match(h.messages[0].msg,/现在检查一次/);assert.deepEqual(h.pauses,[6500,6500])
 await h.instance.handle(h.event('#自动兑换码状态'))
 assert.match(h.messages.at(-1).msg,/最近检查/);assert.match(h.messages.at(-1).msg,/本轮处理3项/)
})
test('既有订阅通过实际task回调处理，二次轮询不重复兑换',async()=>{
 const h=harness();h.subscribe();await h.instance.task.fnc();await h.instance.task.fnc()
 assert.equal(exchanges(h).length,3);assert.equal(h.messages.length,1);assert.equal(h.messages[0].id,'group')
 assert.match(h.messages[0].msg,/自动兑换码 · caller/)
})
test('进程重建后保留订阅与去重状态',async()=>{
 const h=harness();h.subscribe();await h.instance.task.fnc()
 const next=harness({hashes:h.hashes,values:h.values});await next.instance.task.fnc()
 assert.equal(exchanges(next).length,0);assert.equal(next.messages.length,0)
})
test('手动已用的码不被自动重兑',async()=>{
 const h=harness();await h.instance.handle(h.event('#使用兑换码 '+codes.join(' ')))
 h.subscribe();await h.instance.task.fnc();assert.equal(exchanges(h).length,3)
})
test('多角色各兑三码，共六项结果',async()=>{
 const h=harness({accounts:[{uid:'100000001',ltuid:'101',ck:'account_id=101;cookie_token=fixture;'},{uid:'100000002',ltuid:'101',ck:'account_id=101;cookie_token=fixture;'}]})
 h.subscribe();await h.instance.task.fnc();assert.equal(exchanges(h).length,6)
})
test('私聊订阅只回到订阅者',async()=>{
 const h=harness();h.subscribe('gs','');await h.instance.task.fnc();assert.equal(h.messages[0].id,'caller')
})
test('关闭订阅删除状态并停止轮询',async()=>{
 const h=harness();h.subscribe();await h.instance.task.fnc();await h.instance.handle(h.event('#自动兑换码关闭'))
 const n=h.requests.length;await h.instance.task.fnc();assert.equal(h.requests.length,n);assert.equal(h.hashes.get(STATUS).has(h.key),false)
})
test('没有新码立即反馈，后台检查保持安静',async()=>{
 const h=harness({posts:[]});await h.instance.handle(h.event('#自动兑换码'));assert.match(h.messages.at(-1).msg,/暂无可用/)
 const n=h.messages.length;await h.instance.task.fnc();assert.equal(h.messages.length,n)
})
test('后台取码失败写入可见状态并留订阅',async()=>{
 const h=harness({failSource:true});h.subscribe();await h.instance.task.fnc()
 assert.match(JSON.parse(h.hashes.get(STATUS).get(h.key)).message,/未完成/);assert.ok(h.hashes.get(SUBS).has(h.key));assert.equal(h.messages.length,0)
})
test('机器人离线时保留订阅并明确记录原因',async()=>{
 const h=harness({noBot:true});h.subscribe();await h.instance.task.fnc()
 assert.match(JSON.parse(h.hashes.get(STATUS).get(h.key)).message,/机器人暂不可用/);assert.equal(exchanges(h).length,0)
})
test('解绑后不复活账号',async()=>{
 const h=harness({accounts:[]});h.subscribe();await h.instance.task.fnc();assert.equal(exchanges(h).length,0)
 assert.match(JSON.parse(h.hashes.get(STATUS).get(h.key)).message,/未找到本人绑定账号/)
})
test('定时任务并发进入只执行一轮',async()=>{
 const h=harness();h.subscribe();await Promise.all([h.instance.task.fnc(),h.instance.task.fnc()]);assert.equal(exchanges(h).length,3)
})
test('兑换中取消订阅不继续请求或回报',async()=>{
 const h=harness({onExchange:({hashes})=>hashes.get(SUBS).clear()});h.subscribe();await h.instance.task.fnc()
 assert.equal(exchanges(h).length,1);assert.equal(h.messages.length,0)
})
test('睡眠期间取消订阅不兑换下一码',async()=>{
 const h=harness({onWait:({hashes})=>hashes.get(SUBS).clear()});h.subscribe();await h.instance.task.fnc()
 assert.equal(exchanges(h).length,1);assert.equal(h.messages.length,0)
})
test('旧任务代数失效时停止后续兑换',async()=>{
 const options={},h=harness(options);options.onExchange=()=>h.cancelGeneration();h.subscribe();await h.instance.task.fnc()
 assert.equal(exchanges(h).length,1);assert.equal(h.messages.length,0)
})
test('关闭模块不执行自动兑换',async()=>{
 const h=harness();h.subscribe();h.disable();await h.instance.task.fnc();assert.equal(h.requests.length,0)
})
test('自动非终态失败最多三轮，显式手动仍可重试',async()=>{
 const h=harness({retcode:999});h.subscribe();for(let i=0;i<4;i++)await h.instance.task.fnc()
 assert.equal(exchanges(h).length,9);await h.instance.handle(h.event('#使用兑换码 '+codes[0]));assert.equal(exchanges(h).length,10)
})
test('缓存到期后新发布的码进入后续定时检查',async()=>{
 const options={rows:[{code:codes[0]}]},h=harness(options);h.subscribe();await h.instance.task.fnc()
 options.rows.push({code:codes[1]});h.advance(600000);await h.instance.task.fnc()
 assert.deepEqual(exchanges(h).map(u=>u.searchParams.get('cdkey')),codes.slice(0,2))
})
