import {Readable} from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'
const readRoutes=new Set('state quality events beliefs diary works archive/usage archive/rooms archive/search memory home config tools rules reports ask dream inbox history decisions away risk health host-compat status memory-provider unclaimed session-pressure notices comment at browse outing possession backup/auto avatar/info templates notify update/channel wiki.data faq.data paths move reset cloud owner'.split(' '))
const keys=new Set('absenceAfterDays wakesPerDay daily growthDays avoid window windows browse video bili notify chat tools memory comment at people bridge diary proactive interest dream drive mood scene soul works rooms privacy'.split(' '))
const bad=(error,status=403)=>({status,body:{error}})
function allowed(p){
 if(!p||typeof p!=='object'||Array.isArray(p)||!Object.keys(p).length||Object.keys(p).some(k=>!keys.has(k)))return false
 if(/"(?:__proto__|constructor|prototype)"\s*:/.test(JSON.stringify(p)))return false
 for(const k of ['browse','bili','video','notify','comment','at'])if(k in p&&(!p[k]||typeof p[k]!=='object'||Array.isArray(p[k])||('enabled' in p[k]&&p[k].enabled!==false)))return false
 if('bridge' in p&&(p.bridge?.port!==0||Object.keys(p.bridge).length!==1))return false
 if('tools' in p&&(p.tools?.restrict!==true||!Array.isArray(p.tools.allow)||p.tools.allow.length||Object.keys(p.tools).some(k=>!['restrict','allow','hints'].includes(k))))return false
 if('memory' in p&&Object.keys(p.memory||{}).some(k=>!['docBudget','sleepEveryDays','sleepKeep','beliefsShown','hearEvery','echo'].includes(k)))return false
 if('proactive' in p&&Object.keys(p.proactive||{}).some(k=>!['enabled','maxPerDay','quietMinutes','foldSilent','idleCountsSeen','allowDoing','interestGate','consumePerDay','consumePerWeek','itemCooldownDays'].includes(k)))return false
 return true
}
export function setup(root){
 fs.mkdirSync(root,{recursive:true})
 if(fs.realpathSync(root)!==root)throw Error('XM_PROFILE_LINK')
 for(const key of Object.keys(process.env))if(/^DSH_/i.test(key))delete process.env[key]
 Object.assign(process.env,{HOME:root,USERPROFILE:root,TEMP:root,TMP:root,APPDATA:root,LOCALAPPDATA:root,DSH_HOME:path.join(root,'host'),DSH_FISH_HOME:root,DSH_FISH_HOMES:path.join(root,'homes.json')})
 process.chdir(root)
 const cfg=path.join(root,'config.json')
 const off=Object.fromEntries('bili browse video comment at notify webui observe cloud backup'.split(' ').map(k=>[k,{enabled:false}]))
 if(!fs.existsSync(cfg))fs.writeFileSync(cfg,JSON.stringify({...off,tools:{restrict:true,allow:[]},archive:{enabled:true,provider:'native'},memory:{backend:'native'},bridge:{port:0,claim:false}}),{flag:'wx'})
 const c=JSON.parse(fs.readFileSync(cfg))
 if(Object.keys(off).some(k=>c[k]?.enabled!==false)||c.tools?.restrict!==true||c.tools.allow?.length!==0||c.bridge?.port!==0||c.memory?.backend!=='native')throw Error('XM_UNSAFE_CONFIG')
}
export async function panel(host,{route,method='GET',body}){
 if(typeof route!=='string'||!/^\/dsh-fish\/[a-z0-9./-]+(?:\?[^#\\]*)?$/.test(route)||route.length>2048)return bad('无效路径')
 const name=route.split('?')[0].slice(10)
 if(method==='POST'){
   if(route!=='/dsh-fish/config'||!allowed(body))return bad('XM 预览仅开放本地设置，联网、权限和档案操作未开放。')
 }else if(method!=='GET'||!readRoutes.has(name))return bad('该操作在 XM 预览中未开放。')
 const handler=[...host.routes].filter(r=>r.auth==='required'&&(r.path===route.split('?')[0]||(name==='avatar/info'&&r.path==='/dsh-fish/avatar')||(name==='update/channel'&&r.path==='/dsh-fish/update')))[0]
 if(!handler)return bad('没有对应接口',404)
 const raw=Buffer.from(JSON.stringify(body??{}))
 if(raw.length>32768)return bad('内容过长',413)
 const req=Object.assign(Readable.from(method==='GET'?[]:[raw]),{method,url:route,headers:{host:'localhost',origin:'http://localhost','content-type':'application/json','x-fish-webui':'1','sec-fetch-site':'same-origin'},socket:{remoteAddress:'127.0.0.1'}})
 let result
 const res={statusCode:200,writableEnded:false,setHeader(){},writeHead(n){this.statusCode=n},end(s){this.writableEnded=true;result={status:this.statusCode,body:JSON.parse(String(s||'{}'))}}}
 await host.serial(()=>handler.handler(req,res,{principal:{kind:'owner'},signal:new AbortController().signal}))
 if(name==='wiki.data'&&result?.body){delete result.body.url;result.body.error='独立网页在 XM 预览中未启用。'}
 return result??bad('未收到响应',502)
}