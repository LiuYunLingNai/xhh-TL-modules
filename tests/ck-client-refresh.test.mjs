import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import crypto from 'node:crypto'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (module, name) => fs.readFileSync(path.join(root, 'modules', module, 'files', name), 'utf8')
const hook = read('shared_account','utils/ckAutoRefresh.js').split('// genshin 可独立存在')[0].replace(/^import .*$/gm,'').replace(/export (async )?function/g,'$1function').replaceAll("await import('node:sqlite')",'({ DatabaseSync: globalThis.DatabaseSync })')
const lite = read('shared_account','utils/mysClient.js').replace(/^import .*$/gm,'').replace('export default class','class').replace(/^export \{.*$/gm,'').replace("await import('./ckAutoRefresh.js')",'({ retryBoundCookie: globalThis.api.retryBoundCookie })')
const noteSource = read('shared_stamina','utils/staminaService.js')
const oldCk='account_id=101;ltuid=101;cookie_token=old;',newCk='account_id=101;ltuid=101;cookie_token=new;',uid='100000001'
const dead={retcode:-100,message:'登录状态失效，请重新登录'},good={retcode:0,data:{current_resin:100,max_resin:200}}
const cookiePart=(s,k)=>new RegExp('(?:^|;\\s*)'+k+'(?:_v2)?=([^;]*)').exec(s)?.[1]||''
let DatabaseSync
try { ({DatabaseSync}=await import('node:sqlite')) } catch {}
function harness(opts={}) {
 const calls={refresh:[],retry:[],writes:[],loads:[],fetch:[],logs:[],updated:[]}
 const owner={ltuid:'101',type:'mys',ck:oldCk,uids:{gs:[uid],sr:[uid],zzz:[uid]},setCkData({ck}){this.ck=ck;calls.writes.push('set')},async save(){calls.writes.push('save')},async initCache(){calls.writes.push('cache')}}
 const user={mysUsers:{101:owner},getUidList:()=>[{uid,ltuid:'101'}]}
 const e={user_id:'caller',runtime:{_mysInfo:{all:{ckInfo:{ltuid:'101',ck:oldCk}}}}}
 const ctx={fs,path,crypto,DatabaseSync,process:{cwd:()=>opts.dir||'/nonexistent'},YAML:{parse:JSON.parse,stringify:JSON.stringify},getStokenCandidateFiles:()=>opts.files||[],hasRuntimeBinding:()=>opts.runtime!==false,
 cookiePart,logger:Object.fromEntries(['mark','debug','error','info'].map(k=>[k,s=>calls.logs.push(s)])),AbortSignal,md5:s=>crypto.createHash('md5').update(s).digest('hex'),
 createUser:async(q,ev)=>{calls.loads.push(q);return opts.loadUser?opts.loadUser(q,ev,user):user},
 realRefreshCk:async(...args)=>{calls.refresh.push(args);return opts.refresh?opts.refresh(...args):{ck:newCk}},
 fetch:async(url,init)=>{calls.fetch.push({url,init});return {ok:true,json:async()=>url.includes('/getFp')?{retcode:0,data:{device_fp:'test-fp'}}:opts.fetch?opts.fetch(url,init):init.headers.Cookie===newCk?good:dead}},
 config:()=>({}),solveByLocalService:async()=>false,captchaTip:()=> '验证码',console}
 vm.createContext(ctx);vm.runInContext(hook+'\nglobalThis.api=(()=>{'+lite+';return {retryBoundCookie,LiteMysApi,getServer}})();',ctx)
 const recover=(res=dead,extra={})=>ctx.api.retryBoundCookie(res,{e,qq:'target',uid,game:'gs',cookie:oldCk,retry:async ck=>{calls.retry.push(ck);return opts.retry?opts.retry(ck,user):good},onSuccess:ck=>calls.updated.push(ck),...extra})
 return {ctx,calls,owner,user,e,recover,api:ctx.api}
}
test('自有查询按目标QQ与同账号换票，原接口成功才保存并更新缓存',async()=>{const h=harness();assert.equal((await h.recover()).retcode,0);assert.equal(h.calls.refresh[0][0],'target');assert.equal(h.calls.refresh[0][2].accountId,'101');assert.deepEqual(h.calls.retry,[newCk]);assert.deepEqual(h.calls.writes,['set','save','cache']);assert.equal(h.e.runtime._mysInfo.all.ckInfo.ck,newCk);assert.equal(h.calls.updated[0],newCk)})
for(const result of [false,{retcode:0},{retcode:1034,message:'登录验证'},{retcode:5003,message:'登录验证'},{retcode:-100,message:'系统繁忙'},{retcode:-10002,message:'登录后未找到角色'}])test('非登录失效不换票 '+JSON.stringify(result),async()=>{const h=harness();assert.equal(await h.recover(result),result);assert.equal(h.calls.refresh.length,0);assert.equal(h.calls.writes.length,0)})
for(const setup of [h=>delete h.user.mysUsers[101],h=>{h.owner.uids={gs:['999']};h.user.getUidList=()=>[]},h=>h.owner.type='hoyolab'])test('缺归属或公共/海外凭据不刷新 '+String(setup),async()=>{const h=harness();setup(h);assert.equal(await h.recover(),dead);assert.equal(h.calls.refresh.length,0)})
for(const state of [false,true])test('换票失败保留凭据且区分根授权状态 '+state,async()=>{const h=harness({refresh:async()=>({ck:'',stokenDead:state})});assert.equal((await h.recover())._xhhCkRefresh,state?'expired':'unavailable');assert.equal(h.owner.ck,oldCk);assert.equal(h.calls.writes.length,0);assert.equal(h.calls.retry.length,0)})
test('拒绝其他账号换出的CK',async()=>{const h=harness({refresh:async()=>({ck:'account_id=202;cookie_token=x;'})});assert.equal((await h.recover())._xhhCkRefresh,'unavailable');assert.equal(h.calls.retry.length,0)})
for(const result of [dead,false,{retcode:1034,message:'验证码'}])test('重试失败或验证码不保存 '+JSON.stringify(result),async()=>{const h=harness({retry:async()=>result});const out=await h.recover();assert.equal(out.retcode,result?.retcode||-100);assert.equal(h.owner.ck,oldCk);assert.equal(h.calls.writes.length,0);assert.equal(h.calls.updated.length,0)})
test('并行旧请求共用一次换票，各自重试原业务',async()=>{const h=harness();await Promise.all([h.recover(),h.recover(),h.recover()]);assert.equal(h.calls.refresh.length,1);assert.equal(h.calls.retry.length,3)})
test('请求新票据也被拒绝时缓存失效并重新换票',async()=>{const h=harness({refresh:async()=>({ck:h.calls.refresh.length===1?newCk:'account_id=101;cookie_token=next;'})});await h.recover();await h.recover(dead,{cookie:newCk});assert.equal(h.calls.refresh.length,2)})
test('等待换票期间解绑不复活绑定',async()=>{const h=harness({retry:async(_ck,user)=>{delete user.mysUsers[101];return good}});assert.equal((await h.recover()).retcode,0);assert.equal(h.calls.writes.length,0);assert.equal(h.user.mysUsers[101],undefined)})
test('等待换票期间重新登录不覆盖更新的CK',async()=>{const h=harness({retry:async(_ck,user)=>{user.mysUsers[101].ck='fresh-login';return good}});await h.recover();assert.equal(h.owner.ck,'fresh-login');assert.equal(h.calls.writes.length,0)})
test('刷新异常不会泄漏票据或删除绑定',async()=>{const h=harness({refresh:async()=>{throw Error('secret-cookie')}});assert.equal((await h.recover())._xhhCkRefresh,'unavailable');assert.equal(h.calls.writes.length,0);assert.ok(!h.calls.logs.join('').includes('secret-cookie'))})
for(const game of ['gs','sr'])test('实际Lite dailyNote恢复并沿用设备指纹 '+game,async()=>{const h=harness();const a=new h.api.LiteMysApi(uid,oldCk,{game,auth:{e:h.e,qq:'target'}});const r=await a.getData('dailyNote');assert.equal(r.retcode,0);assert.equal(a.cookie,newCk);assert.equal(h.calls.refresh.length,1);const req=h.calls.fetch.filter(x=>!x.url.includes('/getFp'));assert.equal(req.length,2);assert.equal(req[0].init.headers['x-rpc-device_fp'],req[1].init.headers['x-rpc-device_fp']);assert.equal(req[1].init.headers.Cookie,newCk)})
test('Lite getFp/海外/缺属主上下文均不自动换票',async()=>{for(const option of [{auth:undefined},{server:'os_asia',auth:{qq:'target'}}]){const h=harness();const a=new h.api.LiteMysApi(uid,oldCk,option);await a.getData('dailyNote');assert.equal(h.calls.refresh.length,0)}})
test('Lite最多重试一次，不递归刷新失败票据',async()=>{const h=harness({fetch:async()=>dead});const a=new h.api.LiteMysApi(uid,oldCk,{auth:{e:h.e,qq:'target'}});assert.equal((await a.getData('dailyNote'))._xhhCkRefresh,'unavailable');assert.equal(h.calls.refresh.length,1);assert.equal(h.calls.fetch.filter(x=>!x.url.includes('/getFp')).length,2)})
function makeNote(h,{sk=oldCk,widget=dead}={}) {
 const {ctx}=h;Object.assign(ctx,{GAME_LABEL:{gs:'原神',sr:'星铁',zzz:'绝区零'},quoteEnabled:()=>true,getHiddenUids:async()=>new Set(),getAliveMysIds:async()=>({hasRow:true,ids:new Set(['101'])}),getstoken:async()=>sk,getHeaders:(_e,ck)=>({Cookie:ck}),NOTE_CAPTCHA_RC:[1034,10035,10041],LiteMysApi:h.api.LiteMysApi})
 const start=noteSource.indexOf('  async note(e,');const end=noteSource.indexOf('\n  /**',start);const via=noteSource.slice(noteSource.indexOf('  async noteViaCookie('),noteSource.lastIndexOf('\n}'))
 vm.runInContext('globalThis.NoteService=class {'+noteSource.slice(start,end)+via+'}',ctx)
 const svc=new ctx.NoteService();svc.gsUrl='widget';svc.finishNote=async(_e,_g,r,u,headers)=>({res:r,uid:u,headers});svc.verifyZzzNote=async()=>false
 return svc
}
test('ystl实际note纯CK路径自动恢复且后续明细使用新CK',async()=>{const h=harness(),svc=makeNote(h);const r=await svc.note(h.e,'gs',false,'target',uid);assert.equal(r.res.retcode,0);assert.equal(r.headers.Cookie,newCk);assert.equal(h.calls.refresh[0][0],'target')})
test('widget纯stoken失败仍走同UID cookie恢复，不以缺cookie字段跳过',async()=>{const h=harness(),svc=makeNote(h,{sk:'stuid=101;stoken=old;'});const r=await svc.note(h.e,'gs',false,'target',uid);assert.equal(r.res.retcode,0);assert.equal(h.calls.refresh.length,1);assert.equal(r.headers.Cookie,newCk)})
test('目标体力恢复失败只提示目标扫码，不要求手动刷新',async()=>{const h=harness({refresh:async()=>({stokenDead:true})}),svc=makeNote(h);const replies=[];h.e.reply=async s=>replies.push(s);assert.equal(await svc.note(h.e,'gs',false,'target',uid),'过期');assert.match(replies[0],/被查询用户.*授权已过期.*请对方发送【#扫码登录】/);assert.ok(!replies[0].includes('#刷新ck'))})
test('后台体力查询恢复失败保持静默',async()=>{const h=harness({refresh:async()=>({ck:''})}),svc=makeNote(h);h.e.reply=()=>{throw Error('must remain silent')};assert.equal(await svc.note(h.e,'gs',true,'target',uid),'过期')})
function makeSign(h){const src=read('auto_sign','utils/signClient.js').replace(/^import .*$/gm,'').replace(/export (async )?function/g,'$1function').replace(/^export .*/gm,'').replace("await import('./ckAutoRefresh.js')",'({ retryBoundCookie: globalThis.api.retryBoundCookie })');Object.assign(h.ctx,{LiteMysApi:h.api.LiteMysApi,getServer:h.api.getServer});return vm.runInContext('(()=>{'+src+';return signOne})()',h.ctx)}
test('签到状态先恢复后返回已签，不重复发签到POST',async()=>{const h=harness({fetch:async(url,init)=>init.headers.Cookie===newCk?{retcode:0,data:{is_sign:true}}:dead}),sign=makeSign(h);const r=await sign(uid,oldCk,'gs',{e:h.e,qq:'target'});assert.equal(r.code,'already');assert.equal(h.calls.refresh.length,1);assert.ok(!h.calls.fetch.some(x=>x.url.endsWith('/sign')))})
test('签到POST仅明确登录拒绝时安全重试一次',async()=>{const h=harness({fetch:async(url,init)=>url.includes('/info')?{retcode:0,data:{is_sign:false}}:init.headers.Cookie===newCk?{retcode:0}:dead}),sign=makeSign(h);assert.equal((await sign(uid,oldCk,'gs',{e:h.e,qq:'target'})).code,'ok');assert.equal(h.calls.refresh.length,1);assert.equal(h.calls.fetch.filter(x=>x.url.endsWith('/sign')).length,2)})
test('签到网络结果未知不重放POST',async()=>{const h=harness({fetch:async(url)=>{if(url.endsWith('/sign'))throw Error('timeout');return {retcode:0,data:{is_sign:false}}}}),sign=makeSign(h);assert.equal((await sign(uid,oldCk,'gs',{e:h.e,qq:'target'})).code,'fail');assert.equal(h.calls.refresh.length,0);assert.equal(h.calls.fetch.filter(x=>x.url.endsWith('/sign')).length,1)})
test('签到查不到角色不误换票，不再建议刷新CK',async()=>{const h=harness({fetch:async()=>({retcode:-10002,message:'not found'})}),sign=makeSign(h);const r=await sign(uid,oldCk,'gs',{e:h.e,qq:'target'});assert.equal(r.code,'no_role');assert.equal(h.calls.refresh.length,0);assert.ok(!r.msg.includes('#刷新ck'))})
test('兼容宿主成功后仅更新仍归属目标的SQLite记录',{skip:!DatabaseSync},async t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xhh-client-ck-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.mkdirSync(path.join(dir,'data/db'),{recursive:true});const db=new DatabaseSync(path.join(dir,'data/db/data.db'));db.exec('CREATE TABLE Users(id TEXT,ltuids TEXT);CREATE TABLE MysUsers(ltuid TEXT,ck TEXT)');db.prepare('INSERT INTO Users VALUES(?,?)').run('target','101');db.prepare('INSERT INTO MysUsers VALUES(?,?)').run('101',oldCk);db.prepare('INSERT INTO MysUsers VALUES(?,?)').run('202','other');const h=harness({dir,runtime:false});delete h.owner.save;await h.recover();assert.equal(db.prepare('SELECT ck FROM MysUsers WHERE ltuid=?').get('101').ck,newCk);assert.equal(db.prepare('SELECT ck FROM MysUsers WHERE ltuid=?').get('202').ck,'other');db.close()})
