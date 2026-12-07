import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { expeditionView, expeditionDuration } from '../modules/shared_stamina/files/utils/expeditionData.js'
import { ExpeditionStore, ExpeditionMonitor, observeExpeditions, nextExpeditionCheck, setExpeditionReg, offExpeditionReg, listExpeditionReg, beginExpeditionCommand, cancelExpeditionCommands, validExpeditionView, expeditionDeliverySucceeded, sameExpeditionSubscription } from '../modules/expedition_push/files/utils/expeditionSubscription.js'
import { expeditionCardData, renderExpeditionWithTimeout } from '../modules/expedition_push/files/utils/expeditionCard.js'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const now = 1800000000000
const role = (id, status = 'Ongoing', seconds = '3600') => ({ avatar_id: id, avatar_side_icon: 'https://example.com/'+id+'.png', status, remained_time: seconds })
const view = (rows, uid = '100000001') => ({ ...expeditionView({expeditions: rows, max_expedition_num: 5, expedition_observed_at: now}, now), uid })
function harness(initial = [role(1)]) {
  let state = {schema:1, subscriptions:{a:{revision:'r1',bot:'b',group:'g',user:'u',account:'u',uid:'100000001',nextCheck:0,slots:observeExpeditions(null,view(initial),true).slots}}}
  const calls = {queries:0,sent:[],fail:false,time:now,enabled:true,rows:initial,queryHook:null,sendHook:null}
  const store = {load:()=>structuredClone(state),save:s=>{state=structuredClone(s)}}
  const monitor = new ExpeditionMonitor({store,now:()=>calls.time,enabled:()=>calls.enabled,query:async sub=>{calls.queries++;if(calls.queryHook)await calls.queryHook();return calls.rows === null ? null : view(calls.rows,sub.uid)},send:async(s,p,v)=>{calls.sent.push(p.map(p=>p.key));if(calls.sendHook)await calls.sendHook();return !calls.fail}})
  return {calls,store,monitor,advance:()=>{calls.time+=700000}}
}
test('完成状态没有秒数字段仍正确显示',()=>{const v=view([role(1,'Finished',undefined)]);assert.equal(v.completed,1);assert.equal(v.list[0].text,'已完成');assert.equal(v.summary,'全部已完成')})
test('缺明细、空列表和畸形元素不猜全部完成',()=>{assert.equal(expeditionView({}),null);assert.equal(view([]).summary,'暂无派遣');assert.equal(view([null]).total,0)})
test('原生 remained_time 字符串与 remaining_time 别名均可显示',()=>{assert.equal(view([role(1)]).list[0].text,'1时');const r=role(1);delete r.remained_time;r.remaining_time=125;assert.equal(view([r]).list[0].text,'3分钟')})
test('缺失/空/非法/负倒计时均显示未知',()=>{for(const seconds of [undefined,null,'','no',-1]){const r=role(1);if(seconds===undefined)delete r.remained_time;else r.remained_time=seconds;assert.equal(view([r]).list[0].text,'时间未知')}})
test('持续 Ongoing 即使归零仍须接口确认',()=>{const v=view([role(1,'Ongoing','0')]);assert.equal(v.completed,0);assert.equal(v.list[0].text,'待确认');assert.equal(observeExpeditions(null,v).pending.length,0)})
test('快照重绘会扣除已过去时间',()=>{const v=expeditionView({expeditions:[role(1)],expedition_observed_at:now-1800000},now);assert.equal(v.list[0].text,'30分钟');assert.equal(v.list[0].dueAt,now+1800000)})
test('混合完成与最长倒计时汇总',()=>{const v=view([role(1,'Finished'),role(2,'Ongoing','3660'),role(3,'Ongoing','120')]);assert.equal(v.completed,1);assert.equal(v.summary,'全部完成还需 1小时1分');assert.equal(v.nextAt,now+120000)})
test('未知角色时间不会混入全部完成时间',()=>{const r=role(2);delete r.remained_time;assert.equal(view([role(1),r]).summary,'部分完成时间未知')})
test('重复头像得到独立槽位；拒绝脚本图片 URL',()=>{const v=view([role(1),role(1)]);assert.notEqual(v.list[0].key,v.list[1].key);const r=role(2);r.avatar_side_icon='javascript:alert(1)';assert.equal(view([r]).list[0].icon,'')})
test('秒数向上取整，不提前显示完成',()=>{assert.equal(expeditionDuration(1),'1分钟');assert.equal(expeditionDuration(7199),'2小时');assert.equal(expeditionDuration(Infinity),'时间未知')})
test('已知到点时间提前于低频同步；最小一分钟复核',()=>{assert.equal(nextExpeditionCheck(view([role(1,'Ongoing','180')]),now,10),now+183000);assert.equal(nextExpeditionCheck(view([role(1,'Ongoing','0')]),now,10),now+60000)})
test('订阅时已完成只作为基线，后续不重复旧提醒',async()=>{const h=harness([role(1,'Finished')]);await h.monitor.tick();assert.equal(h.calls.sent.length,0)})
test('派遣完成发一次，持续 Finished 不重复',async()=>{const h=harness();h.calls.rows=[role(1,'Finished')];await h.monitor.tick();h.advance();await h.monitor.tick();assert.equal(h.calls.sent.length,1)})
test('重新派出自动重新武装，下一轮再次提醒',async()=>{const h=harness();h.calls.rows=[role(1,'Finished')];await h.monitor.tick();h.advance();h.calls.rows=[role(1)];await h.monitor.tick();h.advance();h.calls.rows=[role(1,'Finished')];await h.monitor.tick();assert.equal(h.calls.sent.length,2)})
test('分批完成只通知新增角色，同时完成合并',async()=>{const h=harness([role(1),role(2),role(3)]);h.calls.rows=[role(1,'Finished'),role(2,'Finished'),role(3)];await h.monitor.tick();assert.equal(h.calls.sent[0].length,2);h.advance();h.calls.rows=[role(1,'Finished'),role(2,'Finished'),role(3,'Finished')];await h.monitor.tick();assert.equal(h.calls.sent[1].length,1)})
test('投递失败保留未提醒，下一次成功后不再重复',async()=>{const h=harness();h.calls.rows=[role(1,'Finished')];h.calls.fail=true;await h.monitor.tick();assert.equal(h.store.load().subscriptions.a.slots['1:0'].notified,false);assert.equal(h.store.load().subscriptions.a.nextCheck,now+120000);h.advance();h.calls.fail=false;await h.monitor.tick();h.advance();await h.monitor.tick();assert.equal(h.calls.sent.length,2)})
test('查询失败不会误报或清空上一轮状态',async()=>{const h=harness();h.calls.rows=null;await h.monitor.tick();assert.equal(h.calls.sent.length,0);assert.equal(h.store.load().subscriptions.a.slots['1:0'].finished,false)})
test('取消或重新设置订阅后，未完成查询不会继续发送',async()=>{for(const change of ['delete','revision']){const h=harness();h.calls.rows=[role(1,'Finished')];h.calls.queryHook=async()=>{const s=h.store.load();if(change==='delete')delete s.subscriptions.a;else s.subscriptions.a.revision='r2';h.store.save(s)};await h.monitor.tick();assert.equal(h.calls.sent.length,0)}})
test('模块关闭或旧代任务失效后不发送',async()=>{const h=harness();h.calls.rows=[role(1,'Finished')];h.calls.queryHook=async()=>{h.calls.enabled=false};await h.monitor.tick();assert.equal(h.calls.sent.length,0)})
test('同一监控实例不并发查询与投递',async()=>{const h=harness();let release;h.calls.queryHook=()=>new Promise(r=>{release=r});const first=h.monitor.tick();await Promise.resolve();assert.equal(await h.monitor.tick(),false);release();await first;assert.equal(h.calls.queries,1)})
test('重启读取落盘的已提醒状态，不再发送',async()=>{const h=harness();h.calls.rows=[role(1,'Finished')];await h.monitor.tick();h.advance();const m=new ExpeditionMonitor({store:h.store,query:async()=>view(h.calls.rows),send:async()=>{assert.fail('不应重复')},now:()=>h.calls.time});await m.tick()})
test('多 UID 状态互相独立',async()=>{const h=harness();const s=h.store.load();s.subscriptions.b={...structuredClone(s.subscriptions.a),uid:'100000002'};h.store.save(s);h.calls.rows=[role(1,'Finished')];await h.monitor.tick();assert.equal(h.calls.sent.length,2)})
test('真实文件原子写入、重建 store 读取、坏记录不静默覆盖',()=>{const scratch=path.resolve(root,'../test-work');fs.mkdirSync(scratch,{recursive:true});const dir=fs.mkdtempSync(path.join(scratch,'xhh-expedition-')); try{const file=path.join(dir,'data','subscriptions.json'),store=new ExpeditionStore(file);assert.deepEqual(store.load(),{schema:1,subscriptions:{}});store.save({schema:1,subscriptions:{a:{revision:'x'}}});assert.equal(new ExpeditionStore(file).load().subscriptions.a.revision,'x');assert.deepEqual(fs.readdirSync(path.dirname(file)),['subscriptions.json']);fs.writeFileSync(file,'broken');assert.throws(()=>store.load());assert.equal(fs.readFileSync(file,'utf8'),'broken')}finally{const rel=path.relative(scratch,path.resolve(dir));if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('清理路径越界');fs.rmSync(dir,{recursive:true,force:true})}})
test('开启、关闭、列表全部别名与 UID 参数符合文档，互不误路由',()=>{let count=0;for(const prefix of ['#','＃','']){for(const gs of ['','原神']){for(const word of ['派遣提醒','派遣通知'])for(const on of ['','开启','打开'])for(const uid of ['',' 100000001']){assert.ok(setExpeditionReg.test(prefix+on+gs+word+uid));count++}for(const uid of ['',' 100000001'])assert.ok(setExpeditionReg.test(prefix+gs+'订阅派遣'+uid));for(const word of ['派遣提醒','派遣通知','派遣订阅']){assert.ok(listExpeditionReg.test(prefix+gs+word+'列表'));for(const off of ['关闭','取消'])for(const uid of ['',' 100000001']){assert.ok(offExpeditionReg.test(prefix+off+gs+word+uid));assert.ok(offExpeditionReg.test(prefix+gs+word+off+uid));assert.equal(setExpeditionReg.test(prefix+off+gs+word+uid),false)}}}}assert.equal(count,72);for(const text of ['#派遣提醒 100','#派遣提醒列表 UID','#派遣提醒 abc','*派遣提醒'])assert.equal(setExpeditionReg.test(text),false)})
test('通知强制按 UID 走 dailyNote，失败不会退回无 UID widget',async()=>{
 const source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8'),start=source.indexOf("  async note(e, game = 'gs'"),end=source.indexOf('\n  /**',start)
 const calls=[];let valid=true;const ctx={GAME_LABEL:{gs:'原神'},logger:{debug(){}},getHiddenUids:async()=>new Set(),getAliveMysIds:async()=>({hasRow:true,ids:new Set(['own'])}),hasRuntimeBinding:()=>false,createUser:async()=>({getUid:()=> '100000001',mysUsers:{own:{uids:{gs:['100000001']}}}}),getstoken:async()=> 'stuid=own;stoken=secret;',cookiePart:(s,k)=>s.match(new RegExp(k+'=([^;]+)'))?.[1]||'',redis:{get:async()=>null},redisSetEx:async()=>{},stokenToCookie:async()=> 'cookie_token=owned_cookie;account_id=own;',getHeaders:(_e,ck)=>({Cookie:ck}),fetch:async()=>assert.fail('不应走 widget')};vm.createContext(ctx);vm.runInContext('class Service {'+source.slice(start,end)+source.slice(source.indexOf('  async expeditionNote('),source.indexOf('  async noteViaCookie('))+'};globalThis.Service=Service',ctx);const p=new ctx.Service();p.noteViaCookie=async(_e,_g,ck,uid)=>{calls.push({ck,uid});return valid?{retcode:0,data:{expeditions:[role(1)]}}:{retcode:1034}};p.finishNote=async(_e,_g,r,uid)=>({uid,data:r.data});const event={user_id:'u',message:[]};assert.equal((await p.note(event,'gs',true,'u','100000001',{expeditionOnly:true})).uid,'100000001');assert.equal(calls[0].uid,'100000001');valid=false;assert.equal(await p.note(event,'gs',true,'u','100000001',{expeditionOnly:true}),false);assert.equal(await p.note(event,'gs',true,'u','199999999',{expeditionOnly:true}),'没有')
})

const appSource = fs.readFileSync(path.join(root,'modules/expedition_push/files/apps/expeditionPush.js'),'utf8')
function appHarness() {
  let state={schema:1,subscriptions:{}};const messages=[];const ctx={path,pluginDir:'/plugin',plugin:class {constructor(opts){Object.assign(this,opts)}},Runtime:class {},StaminaService:class {},expeditionView,ExpeditionMonitor,ExpeditionStore:class {load(){return structuredClone(state)}save(s){state=structuredClone(s)}},observeExpeditions,nextExpeditionCheck,setExpeditionReg,offExpeditionReg,listExpeditionReg,beginExpeditionCommand,cancelExpeditionCommands,validExpeditionView,expeditionDeliverySucceeded,sameExpeditionSubscription,expeditionCardData,renderExpeditionWithTimeout,getShowUid:async()=>true,prepareExpeditionAvatars:async v=>v,renderTpl:async()=>null,pickCharacterPortrait:()=>'',toDataUrlTrim:async p=>p,roundCorners:async b=>b,getImageFormat:()=> 'png',segment:{image:b=>({type:'image',file:b})},config:()=>({expedition_push_poll_minutes:10}),guardModule(){},isModuleEnabled:()=>true,taskIsCurrent:()=>true,subscriptionRoute:e=>({revision:'rev'+messages.length,bot:String(e.self_id),group:String(e.group_id),user:String(e.user_id),account:String(e.originalUserId||e.user_id)}),ownsSubscription:(sub,e)=>!sub||sub.bot===String(e.self_id),resolveDeliveryBot:()=>({pickGroup:id=>({sendMsg:async s=>{messages.push({kind:'group',id,s});return {message_id:'sent'}}}),pickFriend:id=>({sendMsg:async s=>{messages.push({kind:'private',id,s});return {message_id:'sent'}}})}),protocolId:id=>id,mention:id=>({type:'at',qq:id}),quoteEnabled:()=>true};vm.createContext(ctx);vm.runInContext(appSource.replace(/^import .*$/gm,'').replace('export class expeditionPush','class expeditionPush')+'\nglobalThis.App=expeditionPush',ctx);const app=new ctx.App();app.query=async sub=>({...view([role(1)]),uid:sub.uid||'100000001'});return {app,ctx,newApp:()=>new ctx.App(),messages,get state(){return state},event:(msg,extra={})=>({user_id:'u',self_id:'b',group_id:'g',msg,reply:async text=>messages.push({kind:'reply',text}),...extra})}
}
test('真实指令处理支持主 UID 与指定 UID 独立保存',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));await h.app.subscribe(h.event('#派遣提醒 100000002'));assert.deepEqual(Object.keys(h.state.subscriptions),['u:100000001','u:100000002']);assert.ok(h.messages.every(m=>m.kind==='reply'))})
test('订阅失败不创建任何记录',async()=>{const h=appHarness();h.app.query=async()=>null;await h.app.subscribe(h.event('#派遣提醒'));assert.equal(Object.keys(h.state.subscriptions).length,0);assert.match(h.messages[0].text,/扫码登录/)})
test('私聊订阅不保存 undefined 群号，来源账号与投递用户分开',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒',{group_id:undefined,originalUserId:'account'}));const sub=h.state.subscriptions['account:100000001'];assert.equal(sub.group,'');assert.equal(sub.user,'u');assert.equal(sub.account,'account')})
test('相同位置重复订阅不会清空未提醒状态',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));const old=h.state.subscriptions['u:100000001'].revision;await h.app.subscribe(h.event('#派遣提醒'));assert.equal(h.state.subscriptions['u:100000001'].revision,old);assert.match(h.messages.at(-1).text,/无需重复/)})
test('其他机器人不能覆盖或关闭原订阅',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));await h.app.subscribe(h.event('#派遣提醒',{self_id:'other'}));assert.equal(h.state.subscriptions['u:100000001'].bot,'b');await h.app.off(h.event('#关闭派遣提醒',{self_id:'other'}));assert.ok(h.state.subscriptions['u:100000001'])})
test('指定 UID 取消不影响另一个账号，省略 UID 才全部取消',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));await h.app.subscribe(h.event('#派遣提醒 100000002'));await h.app.off(h.event('#关闭派遣提醒 100000002'));assert.deepEqual(Object.keys(h.state.subscriptions),['u:100000001']);await h.app.off(h.event('#关闭派遣提醒'));assert.equal(Object.keys(h.state.subscriptions).length,0)})
test('列表只展示自己的账号与当前机器人的订阅',async()=>{const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));await h.app.list(h.event('#派遣提醒列表',{user_id:'other'}));assert.match(h.messages.at(-1).text,/没有开启/);await h.app.list(h.event('#派遣提醒列表'));assert.match(h.messages.at(-1).text,/100000001/)})
test('真实发送方法按订阅机器人和群/私聊选择目标（仅模拟投递）',async()=>{const h=appHarness(),v=view([role(1,'Finished')]);for(const group of ['g','']){const sub={revision:'r',bot:'b',group,user:'u',account:'u',uid:'100000001'};h.state.subscriptions['u:100000001']=sub;assert.equal(await h.app.send(sub,v.list,v),true);}assert.equal(h.messages[0].kind,'group');assert.equal(h.messages[0].s[0].type,'at');assert.equal(h.messages[1].kind,'private');assert.match(h.messages[1].s,/100000001/)})

function detailService({failure=false}={}){
 const source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8'),a=source.indexOf('  async expeditionNote('),b=source.indexOf('  async noteViaCookie('),cache=new Map(),calls=[]
 const ctx={logger:{debug(){}},cookiePart:(s,k)=>s.match(new RegExp(k+'=([^;]+)'))?.[1]||'',redis:{get:async k=>cache.get(k)||null},redisSetEx:async(k,v)=>{cache.set(k,v)},stokenToCookie:async entry=> 'cookie_token=private;account_id='+entry.stuid+';'};vm.createContext(ctx);vm.runInContext('class Service {'+source.slice(a,b)+'};globalThis.Service=Service',ctx);const p=new ctx.Service();p.noteViaCookie=async(_e,_g,_ck,uid)=>{calls.push(uid);return failure?{retcode:1034}:{retcode:0,data:{expeditions:[role(1)],current_expedition_num:1,secret:'never-cache'}}};return {p,cache,calls}
}
test('普通出图短缓存避免重复请求，通知到点强制刷新',async()=>{const {p,calls}=detailService();await p.expeditionNote({},'100000001','stuid=own;stoken=x;','u');await p.expeditionNote({},'100000001','stuid=own;stoken=x;','u');assert.equal(calls.length,1);await p.expeditionNote({},'100000001','stuid=own;stoken=x;','u',{fresh:true});assert.equal(calls.length,2)})
test('派遣短缓存按账号和 UID 隔离，不缓存凭据或无关字段',async()=>{const {p,cache,calls}=detailService();for(const [uid,sid] of [['100000001','one'],['100000002','one'],['100000001','two']])await p.expeditionNote({},uid,'cookie_token=private;stuid='+sid+';','u');assert.equal(calls.length,3);for(const [key,raw] of cache)if(key.startsWith('xhh:expedition_note:')){assert.ok(!raw.includes('secret'));assert.ok(!raw.includes('cookie_token'));assert.ok(!raw.includes('private'))}})
test('派遣接口失败不会缓存伪完成状态',async()=>{const {p,cache}=detailService({failure:true});assert.equal(await p.expeditionNote({},'100000001','cookie_token=private;stuid=own;','u'),false);assert.equal([...cache.keys()].filter(k=>k.startsWith('xhh:expedition_note:')).length,0)})
test('真实 finishNote 以当前 UID 便笺覆盖初查后改变的派遣状态；失败明确标注暂不可用',async()=>{
 const source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8'),a=source.indexOf('  async finishNote('),b=source.indexOf('\n  /**',a),ctx={logger:{error(){},debug(){}},getTime:()=> '1小时',cookiePart:()=>'',widgetActLimit:()=>0,formatTransformer:()=>null,recordResinTimer:()=>{},config:()=>({})};vm.createContext(ctx);vm.runInContext('class Service {'+source.slice(a,b)+'};globalThis.Service=Service',ctx);const p=new ctx.Service();p.getGameDate=async()=>({});p.hideUidIfNeeded=async()=>{};p.expeditionNote=async()=>({retcode:0,observedAt:now,data:{expeditions:[role(1)],current_expedition_num:1}});const e={user_id:'u'},res=()=>({retcode:0,data:{expeditions:[role(1,'Finished')],current_expedition_num:1}});const got=await p.finishNote(e,'gs',res(),'100000001',{});assert.equal(got.expeditions[0].status,'Ongoing');assert.equal(got.expeditions_,false);p.expeditionNote=async()=>false;const bad=await p.finishNote(e,'gs',res(),'100000001',{});assert.equal(bad.expeditions,undefined);assert.equal(bad.expedition_unavailable,true);assert.equal(expeditionView(bad).unavailable,true)
})

function captchaService({codes=[1034,0],solved=true,enabled=true}={}) {
 const source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8');const calls=[],solves=[];let active;
 class Api {
  constructor(uid,cookie){this.uid=uid;this.cookie=cookie;this.device='same-device';this._device_fp={data:{device_fp:'same-fp'}};active=this}
  getUrl(){return {headers:{'x-rpc-client_type':'5'}}}
  async getData(type,data){calls.push({type,data,uid:this.uid,cookie:this.cookie});const retcode=codes[Math.min(calls.length-1,codes.length-1)];return {retcode,data:retcode===0?{expeditions:[role(1)]}:null}}
 }
 const ctx={LiteMysApi:Api,NOTE_CAPTCHA_RC:[1034,10035,10041],TRANSFORMER_RETRY_GAPS:[0,0,0],config:()=>({auto_verify_addr:enabled?'configured':''}),logger:{info(){},debug(){}},solveByLocalService:async opts=>{solves.push(opts);opts.challengeOut.challenge='verified-challenge';return solved}};
 vm.createContext(ctx);vm.runInContext('class Service {'+source.slice(source.indexOf('  async noteViaCookie('))+';globalThis.Service=Service',ctx);
 return {service:new ctx.Service(),calls,solves,get active(){return active}}
}
test('派遣撞码后自动过码并保持 UID、凭据、设备、指纹与客户端一致',async()=>{
 const h=captchaService();const result=await h.service.noteViaCookie({},'gs','cookie_token=own','100000001','u');assert.equal(result.retcode,0);assert.equal(result._expeditionExact,true);assert.equal(h.calls.length,2);assert.equal(h.solves.length,1);const options=h.solves[0];assert.equal(options.cookie,'cookie_token=own');assert.equal(options.device,h.active.device);assert.equal(options.deviceFp,'same-fp');assert.equal(options.clientType,'5');assert.equal(options.game,'gs');assert.ok(h.calls.every(c=>c.uid==='100000001'&&c.cookie==='cookie_token=own'&&c.data.headers['x-rpc-device_id']==='same-device'));assert.equal(h.calls[1].data.headers['x-rpc-challenge'],'verified-challenge')
})
test('派遣过码后仍受限会按梯度重试，遇到其他错误就停止',async()=>{
 for(const [codes,expected,count] of [[[1034,1034,0],0,3],[[10035,-100],-100,2],[[10041,10041,10041,10041],10041,4]]){const h=captchaService({codes});const result=await h.service.noteViaCookie({},'gs','cookie_token=own','100000001','u');assert.equal(result.retcode,expected);assert.equal(h.calls.length,count);assert.equal(h.solves.length,1)}
})
test('未配置过码、过码失败和普通接口错误不会伪造派遣完成或无限重试',async()=>{
 for(const opts of [{enabled:false},{solved:false},{codes:[-100]}]){const h=captchaService(opts);const result=await h.service.noteViaCookie({},'gs','cookie_token=own','100000001','u');assert.notEqual(result.retcode,0);assert.equal(result._expeditionExact,undefined);assert.equal(h.calls.length,1)}
})
test('派遣查询失败有明确状态，未知数据和空派遣仍分别处理',()=>{
 const missing=expeditionView({expedition_unavailable:true,current_expedition_num:5});assert.equal(missing.unavailable,true);assert.equal(missing.nextAt,null);assert.equal(missing.completed,0);assert.equal(missing.list.length,0);assert.match(missing.summary,/暂时获取失败/);assert.equal(expeditionView({}),null);assert.equal(view([]).summary,'暂无派遣')
})
test('同 UID 的后续质变仪补查成功时补回派遣角色、倒计时和状态',async()=>{
 let source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8');const a=source.indexOf('  async finishNote('),b=source.indexOf('\n  /**',a);source=source.slice(a,b).replace("await import('./ckAutoRefresh.js')",'refreshMock');
 const ctx={logger:{error(){},debug(){}},getTime:()=> '1小时',cookiePart:(_s,k)=>k==='stuid'?'own':'',widgetActLimit:()=>0,formatTransformer:()=>null,recordResinTimer(){},config:()=>({}),redis:{get:async()=>null},redisSetEx:async()=>{},fetchDeviceFp:async()=> 'fp',md5:()=> 'device',getServer:()=> 'cn_gf01',getHeaders:()=>({}),AbortSignal,fetch:async()=>({json:async()=>({retcode:0,data:{expeditions:[role(2)],current_expedition_num:1,max_expedition_num:5,home_coin_recovery_time:123}})}),refreshMock:{retryBoundCookie:async value=>value}};
 vm.createContext(ctx);vm.runInContext('class Service {'+source+'};globalThis.Service=Service',ctx);const service=new ctx.Service();service.getGameDate=async()=>({});service.expeditionNote=async()=>false;
 const data=await service.finishNote({user_id:'u'},'gs',{retcode:0,data:{expeditions:[role(1,'Finished')],current_expedition_num:5}},'100000001',{Cookie:'cookie_token=own;stuid=own;'});
 assert.equal(data.expedition_unavailable,undefined);assert.equal(data.expeditions.length,1);assert.equal(data.expeditions[0].avatar_id,2);assert.equal(data.expeditions_,false);assert.equal(data.current_expedition_num,1);assert.equal(data.max_expedition_num,5);assert.equal(data.home_coin_recovery_time,123);assert.equal(expeditionView(data).list[0].text,'1时')
})


test('错误 UID 的完成数据不能发给当前订阅者，保留状态等待重查', async () => {
 const h=harness();h.monitor.query=async()=>view([role(1,'Finished')],'100000002');await h.monitor.tick();assert.equal(h.calls.sent.length,0);assert.equal(h.store.load().subscriptions.a.slots['1:0'].finished,false);assert.equal(h.store.load().subscriptions.a.nextCheck,now+120000)
})
test('不可用、条目数不符、身份缺失和未知状态均不能清空去重状态',async()=>{
 for(const v of [{...view([]),unavailable:true},{...view([]),incomplete:true},view([{status:'Finished'}]),view([role(1,'Unknown')])]){
  const h=harness([role(1,'Finished')]);h.monitor.query=async()=>v;await h.monitor.tick();assert.equal(h.store.load().subscriptions.a.slots['1:0'].notified,true);assert.equal(h.calls.sent.length,0)
 }
 const h=harness([role(1,'Finished')]);h.calls.rows=[role(1,'Unknown')];await h.monitor.tick();h.advance();h.calls.rows=[role(1,'Finished')];await h.monitor.tick();assert.equal(h.calls.sent.length,0)
 assert.equal(expeditionView({expeditions:[],current_expedition_num:5}).incomplete,true)
})
test('底层发送返回失败对象、空回执与部分失败不会被当作送达',()=>{
 for(const r of [false,null,undefined,{},[],{status:'failed',retcode:100},{success:false,message_id:'x'},{retcode:1},{message_id:[]},{data:[{message_id:'x'},false],message_id:['x']}])assert.equal(expeditionDeliverySucceeded(r),false)
 for(const r of [true,{message_id:'x'},{retcode:0,data:{message_id:7}},{data:[{message_id:'a'},{message_id:'b'}],message_id:['a','b']}])assert.equal(expeditionDeliverySucceeded(r),true)
})
test('实际发送方法拒绝失败回执，监控会保留重试',async()=>{
 const h=appHarness(),v=view([role(1,'Finished')]);h.ctx.resolveDeliveryBot=()=>({pickGroup:()=>({sendMsg:async()=>({status:'failed',retcode:100})})});const sub={revision:'r',bot:'b',group:'g',user:'u',account:'u',uid:v.uid};h.state.subscriptions['u:'+v.uid]=sub;await assert.rejects(h.app.send(sub,v.list,v),/未确认送达/)
})
test('开启请求尚未返回时关闭，跨插件实例也不能被旧查询重新开启',async()=>{
 for(const off of ['#关闭派遣提醒','#关闭派遣提醒 100000001']){const h=appHarness();let release;h.app.query=()=>new Promise(r=>release=r);const pending=h.app.subscribe(h.event('#派遣提醒'));await h.newApp().off(h.event(off));release(view([role(1)]));await pending;assert.equal(Object.keys(h.state.subscriptions).length,0)}
})
test('不同账号或机器人的关闭不能取消别人的开启请求',async()=>{
 for(const extra of [{user_id:'other'},{self_id:'other'}]){const h=appHarness();let release;h.app.query=()=>new Promise(r=>release=r);const pending=h.app.subscribe(h.event('#派遣提醒'));await h.newApp().off(h.event('#关闭派遣提醒',extra));release(view([role(1)]));await pending;assert.equal(Object.keys(h.state.subscriptions).length,1)}
})
test('同 UID 新设置先返回后，旧设置不能覆盖新群',async()=>{
 const h=appHarness();let release;h.app.query=()=>new Promise(r=>release=r);const pending=h.app.subscribe(h.event('#派遣提醒 100000001'));const next=h.newApp();next.query=async()=>view([role(1)]);await next.subscribe(h.event('#派遣提醒 100000001',{group_id:'new'}));release(view([role(1)]));await pending;assert.equal(h.state.subscriptions['u:100000001'].group,'new')
})
test('移动订阅位置保留尚未提醒的完成角色，不能把它当成已提醒基线',async()=>{
 const h=appHarness();await h.app.subscribe(h.event('#派遣提醒'));h.app.query=async()=>view([role(1,'Finished')]);await h.app.subscribe(h.event('#派遣提醒',{group_id:'new'}));assert.equal(h.state.subscriptions['u:100000001'].slots['1:0'].notified,false)
})
test('指定 UID 的开启拒绝返回另一个 UID 或不可用视图',async()=>{
 for(const v of [view([role(1)],'100000002'),{...view([]),unavailable:true}]){const h=appHarness();h.app.query=async()=>v;await h.app.subscribe(h.event('#派遣提醒 100000001'));assert.equal(Object.keys(h.state.subscriptions).length,0)}
})
test('查询卡住不会一直挡住其他 UID，迟到查询不会补发旧结果',async()=>{
 const h=harness(),s=h.store.load();s.subscriptions.b={...structuredClone(s.subscriptions.a),uid:'100000002'};h.store.save(s);let release;h.monitor.queryTimeoutMs=10;h.monitor.onError=()=>{};h.monitor.query=async sub=>sub.uid==='100000001'?new Promise(r=>release=r):view([role(1,'Finished')],sub.uid);await h.monitor.tick();assert.equal(h.calls.sent.length,1);release(view([role(1,'Finished')]));await new Promise(r=>setImmediate(r));assert.equal(h.calls.sent.length,1);assert.equal(h.store.load().subscriptions.a.slots['1:0'].notified,false)
})
test('发送回执超时不阻塞其他 UID，也不重复发送同一笔；迟到成功仍保存',async()=>{
 const h=harness(),s=h.store.load();s.subscriptions.b={...structuredClone(s.subscriptions.a),uid:'100000002'};h.store.save(s);h.calls.rows=[role(1,'Finished')];let release;const sent=[];h.monitor.sendTimeoutMs=10;h.monitor.send=async sub=>{sent.push(sub.uid);return sub.uid==='100000001'?new Promise(r=>release=r):true};await h.monitor.tick();assert.deepEqual(sent,['100000001','100000002']);h.advance();await h.monitor.tick();assert.equal(sent.length,2);release(true);await new Promise(r=>setImmediate(r));assert.equal(h.store.load().subscriptions.a.slots['1:0'].notified,true);h.advance();await h.monitor.tick();assert.equal(sent.length,2)
})
test('发送回执迟到失败可重试，但取消后的迟到成功不能复活订阅',async()=>{
 for(const cancelled of [false,true]){const h=harness();h.calls.rows=[role(1,'Finished')];let release;h.monitor.sendTimeoutMs=10;h.monitor.send=()=>new Promise(r=>release=r);await h.monitor.tick();if(cancelled){const s=h.store.load();delete s.subscriptions.a;h.store.save(s)}release(cancelled);await new Promise(r=>setImmediate(r));if(cancelled)assert.equal(h.store.load().subscriptions.a,undefined);else {assert.equal(h.store.load().subscriptions.a.nextCheck,now+120000);h.advance();h.monitor.send=async()=>true;await h.monitor.tick();assert.equal(h.store.load().subscriptions.a.slots['1:0'].notified,true)}}
})

function identityHarness({binding=true,owner=true,ck='cookie_token=own-token;account_id=own;',fallback='',hidden=false}={}) {
 const source=fs.readFileSync(path.join(root,'modules/shared_stamina/files/utils/staminaService.js'),'utf8'),a=source.indexOf("  async note(e, game = 'gs'"),b=source.indexOf('\n  /**',a),calls=[];
 const ctx={GAME_LABEL:{gs:'原神'},logger:{debug(){}},getHiddenUids:async()=>{if(hidden)assert.fail('派遣订阅不应读取体力隐藏设置');return new Set()},getAliveMysIds:async()=>({hasRow:binding,ids:new Set(['own'])}),hasRuntimeBinding:()=>false,createUser:async()=>({getUid:()=> '100000001',mysUsers:owner?{own:{uids:{gs:['100000001']}}}:{}}),getstoken:async()=>ck,cookiePart:(s,k)=>s.split(';').map(v=>v.trim()).find(v=>v.startsWith(k+'='))?.slice(k.length+1)||'',resolveAuth:async()=>({ck:fallback}),getHeaders:()=>({}),fetch:async()=>assert.fail('不应走 widget')};
 vm.createContext(ctx);vm.runInContext('class Service {'+source.slice(a,b)+'};globalThis.Service=Service',ctx);const service=new ctx.Service();service.expeditionNote=async(_e,uid,cookie)=>{calls.push({uid,cookie});return {retcode:0,observedAt:now,data:{expeditions:[role(1)]}}};service.noteViaCookie=async(_e,_g,cookie,uid)=>{calls.push({uid,cookie});return {retcode:0,data:{uid:'100000001',expeditions:[role(1)]}}};service.finishNote=async()=>assert.fail('订阅不能走渲染附加请求');return {service,calls,ctx,query:()=>service.note({user_id:'u'},'gs',true,'u',null,{expeditionOnly:true})}
}
test('无宿主绑定库时仍必须证明原神 UID 归属，不借用其他 stoken',async()=>{
 const h=identityHarness({binding:false,owner:false});assert.equal(await h.query(),'没有');assert.equal(h.calls.length,0)
})
test('凭据属于别的通行证或内部账号ID互相冲突时拒绝，可信同UID回退才可继续',async()=>{
 for(const ck of ['cookie_token=secret;account_id=other;','stuid=own;ltuid=other;stoken=secret;']){const h=identityHarness({ck});assert.equal(await h.query(),'没有');assert.equal(h.calls.length,0)}
 const h=identityHarness({ck:'cookie_token=wrong;account_id=other;',fallback:'cookie_token=right;account_id=own;'});assert.equal((await h.query()).uid,'100000001');assert.equal(h.calls.length,1);assert.match(h.calls[0].cookie,/right/)
})
test('不带UID的订阅固定当前主UID，体力隐藏设置不会偷偷换号',async()=>{
 const h=identityHarness({hidden:true});assert.equal((await h.query()).uid,'100000001');assert.equal(h.calls[0].uid,'100000001')
})
test('cookie回退不能把接口返回的另一个UID强行标成订阅UID',async()=>{
 const h=identityHarness({ck:false,fallback:'cookie_token=own;account_id=own;'});h.service.noteViaCookie=async()=>({retcode:0,data:{uid:'100000002',expeditions:[role(1,'Finished')]}});assert.equal(await h.query(),false)
})
test('过期的stoken兑换缓存会换票再查，不等一小时缓存到期',async()=>{
 const h=detailService();h.cache.set('xhh:transformer_ck:own','cookie_token=expired;account_id=own;');const seen=[];h.p.noteViaCookie=async(_e,_g,ck)=>{seen.push(ck);return ck.includes('expired')?{retcode:-100}:{retcode:0,data:{expeditions:[role(1)]}}};assert.equal((await h.p.expeditionNote({},'100000001','stuid=own;stoken=s;','u',{fresh:true})).retcode,0);assert.equal(seen.length,2);assert.ok(!h.cache.get('xhh:transformer_ck:own').includes('expired'))
})
test('缓存的凭据属主错误时丢弃重换，绝不拿它查询',async()=>{
 const h=detailService();h.cache.set('xhh:transformer_ck:own','cookie_token=foreign;account_id=other;');const seen=[];h.p.noteViaCookie=async(_e,_g,ck)=>{seen.push(ck);return {retcode:0,data:{expeditions:[role(1)]}}};assert.equal((await h.p.expeditionNote({},'100000001','stuid=own;stoken=s;','u',{fresh:true})).retcode,0);assert.equal(seen.length,1);assert.ok(!seen[0].includes('foreign'))
})
test('直接派遣查询拒绝接口显式返回的错误 UID',async()=>{
 const h=detailService();h.p.noteViaCookie=async()=>({retcode:0,data:{uid:'100000002',expeditions:[role(1,'Finished')]}});assert.equal(await h.p.expeditionNote({},'100000001','cookie_token=s;account_id=own;','u',{fresh:true}),false)
})

test('主UID与显式UID同时设置同一个账号时仍以最新指令位置为准',async()=>{
 for(const [first,second] of [['#派遣提醒','#派遣提醒 100000001'],['#派遣提醒 100000001','#派遣提醒']]){const h=appHarness();let release;h.app.query=()=>new Promise(r=>release=r);const pending=h.app.subscribe(h.event(first));const next=h.newApp();next.query=async()=>view([role(1)]);await next.subscribe(h.event(second,{group_id:'latest'}));release(view([role(1)]));await pending;assert.equal(h.state.subscriptions['u:100000001'].group,'latest')}
})
test('两个不同UID的并发开启不会互相取消',async()=>{
 const h=appHarness();let release;h.app.query=()=>new Promise(r=>release=r);const pending=h.app.subscribe(h.event('#派遣提醒 100000001'));const next=h.newApp();next.query=async()=>view([role(1)],'100000002');await next.subscribe(h.event('#派遣提醒 100000002'));release(view([role(1)]));await pending;assert.equal(Object.keys(h.state.subscriptions).length,2)
})


function cardHarness(group='g') {
 const h=appHarness(),sub={revision:'card-r1',bot:'b',group,user:'u',account:'u',uid:'100000001'};
 h.state.subscriptions['u:100000001']=sub;
 const v=view([role(1,'Finished'),role(2,'Finished'),role(3,'Ongoing','7200')]);
 return {...h,sub,v,roles:[v.list[0]]}
}
test('提醒图准确区分本次完成、之前完成与仍在派遣，隐藏UID不泄露',()=>{
 const h=cardHarness(),d=expeditionCardData(h.sub,h.roles,h.v,{showUid:false});assert.equal(d.uid,'****');assert.equal(d.freshCount,1);assert.equal(d.completed,2);assert.equal(d.remaining,1);assert.equal(d.list[0].label,'本次完成');assert.equal(d.list[1].label,'已完成');assert.equal(d.list[2].value,'2时');assert.ok(!JSON.stringify(d).includes(h.sub.uid))
})
test('实际提醒渲染函数按同一订阅者和快照传参，只返回图片不主动发消息',async()=>{
 const h=cardHarness();let call;h.ctx.renderTpl=async(e,opts)=>{call={e,opts};return Buffer.from('image')};const result=await h.app.renderCard(h.sub,h.roles,h.v,false);assert.equal(result.toString(),'image');assert.equal(call.e.originalUserId,h.sub.account);assert.equal(call.e.self_id,h.sub.bot);assert.equal(call.opts.reply,false);assert.equal(call.opts.rem,true);assert.equal(call.opts.baseScale,1.4);assert.equal(call.opts.data.d.game,'gs');assert.equal(call.opts.data.d.icon,'探索派遣.png');assert.equal(call.opts.data.d.uid,'****');assert.equal(call.opts.data.d.freshCount,1);assert.match(call.opts.tplFile,/expedition.*Reminder.html/);assert.equal(h.messages.length,0)
})
test('群提醒实际发送顺序为@、图、文案；私聊不带@',async()=>{
 for(const group of ['g','']){const h=cardHarness(group);h.app.renderCard=async()=>Buffer.from('image');assert.equal(await h.app.send(h.sub,h.roles,h.v),true);const msg=h.messages[0].s;if(group){assert.equal(msg[0].type,'at');assert.equal(msg[2].type,'image');assert.match(msg[3],/领取奖励/)}else {assert.equal(msg[0].type,'image');assert.equal(msg.length,2)}}
})
test('出图失败仍发送文字，图片和兜底文字都遵守隐藏UID设置',async()=>{
 const h=cardHarness('');h.ctx.getShowUid=async()=>false;h.app.renderCard=async(_s,_r,_v,show)=>{assert.equal(show,false);throw Error('render failed')};assert.equal(await h.app.send(h.sub,h.roles,h.v),true);assert.match(h.messages[0].s,/UID：\*\*\*\*/);assert.ok(!h.messages[0].s.includes(h.sub.uid));assert.match(h.messages[0].s,/本次有 1 名/)
})
test('图片生成期间关闭或重新设置订阅，图片完成后也不能发到旧位置',async()=>{
 for(const action of ['cancel','move']){const h=cardHarness();let release;h.app.renderCard=()=>new Promise(r=>release=r);const pending=h.app.send(h.sub,h.roles,h.v);await new Promise(r=>setImmediate(r));assert.equal(typeof release,'function');if(action==='cancel')delete h.state.subscriptions['u:100000001'];else h.state.subscriptions['u:100000001']={...h.sub,revision:'r2',group:'new'};release(Buffer.from('image'));assert.equal(await pending,false);assert.equal(h.messages.length,0)}
})
test('图片生成期间模块重载后不发送；未存在的订阅也不会出图',async()=>{
 const h=cardHarness();let renderCount=0;h.app.renderCard=async()=>{renderCount++;h.ctx.taskIsCurrent=()=>false;return Buffer.from('image')};assert.equal(await h.app.send(h.sub,h.roles,h.v),false);assert.equal(h.messages.length,0);h.ctx.taskIsCurrent=()=>true;delete h.state.subscriptions['u:100000001'];assert.equal(await h.app.send(h.sub,h.roles,h.v),false);assert.equal(renderCount,1)
})
test('出图超时有界；迟到渲染返回不会自行补发第二条消息',async()=>{
 let release;const pending=renderExpeditionWithTimeout(()=>new Promise(r=>release=r),10);await assert.rejects(pending,/出图超时/);release(Buffer.from('late'));await new Promise(r=>setImmediate(r));assert.equal((await renderExpeditionWithTimeout(async()=>Buffer.from('ok'),100)).toString(),'ok')
})

test('派遣提醒与洞天宝钱共用立绘选取、裁边和圆角输出',async()=>{
 const h=cardHarness();let picked,trimmed,rounded;
 h.ctx.pickCharacterPortrait=game=>{picked=game;return '/portraits/gs.png'};
 h.ctx.toDataUrlTrim=async(p,opts)=>{trimmed={p,opts};return 'data:image/png;base64,portrait'};
 h.ctx.renderTpl=async(_e,opts)=>{assert.equal(opts.data.d.portrait,'data:image/png;base64,portrait');return Buffer.from('image')};
 h.ctx.roundCorners=async(b,opts)=>{rounded=opts;return b};
 await h.app.renderCard(h.sub,h.roles,h.v,true);assert.equal(picked,'gs');assert.equal(trimmed.opts.trimSolid,true);assert.equal(rounded.imgType,'png')
})
