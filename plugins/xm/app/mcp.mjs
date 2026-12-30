import fs from 'node:fs'
import path from 'node:path'
import {randomBytes,createHash} from 'node:crypto'
import {setup,panel} from './adapter.mjs'
const uri='ui://xm/observer-v1.html', mimeType='text/html;profile=mcp-app'
const ui={resourceUri:uri,visibility:['model','app']}
const schema=(properties={},required=[])=>({type:'object',properties,required,additionalProperties:false})
const tools=[{name:'xm_open',description:'打开 XM 本地观测台和设置页。仅首次在专属空白聊天调用，之后仍在该聊天打开。',inputSchema:schema(),_meta:{ui,'openai/outputTemplate':uri}},...['xm_read','xm_save'].map(name=>({
 name,description:name==='xm_read'?'读取 XM 观测台页面数据':'仅保存 XM 档案的本地设置',
 inputSchema:schema({ticket:{type:'string'},route:{type:'string'},...(name==='xm_save'?{body:{type:'object'}}:{})},name==='xm_save'?['ticket','route','body']:['ticket','route']),
 annotations:{readOnlyHint:name==='xm_read',destructiveHint:false,openWorldHint:false},_meta:{ui:{visibility:['app']}}
}))]
const resource={uri,name:'XM',mimeType}
const text=t=>[{type:'text',text:t}]
const fail=t=>({content:text(t),isError:true})
export function session(root,alive,shared){
 let host,ticket
 const locked=path.join(root,'xm-thread')
 async function run(method,p={}){
   if(!alive())throw Error('XM_HOST_REQUIRED')
   if(method==='initialize')return {protocolVersion:['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(p.protocolVersion)?p.protocolVersion:'2025-06-18',serverInfo:{name:'XM',version:'0.2.0'},capabilities:{tools:{},resources:{}}}
   if(method==='ping')return {}
   if(method==='tools/list')return {tools}
   if(method==='resources/list')return {resources:[resource]}
   if(method==='resources/templates/list')return {resourceTemplates:[]}
   if(method==='resources/read'&&p.uri===uri)return {contents:[{...resource,text:fs.readFileSync(new URL('./xm.html',import.meta.url),'utf8'),_meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}}}}]}
   if(method!=='tools/call')throw Error('METHOD')
   const thread=p._meta?.threadId,hash=typeof thread==='string'&&thread.length>0?createHash('sha256').update(thread).digest('hex'):null
   const args=p.arguments||{}
   if(p.name==='xm_open'){
     if(!hash||Object.keys(args).length)return fail('XM 需要当前桌面端提供专属会话标识。')
     fs.mkdirSync(root,{recursive:true})
     if(fs.realpathSync(root)!==root)return fail('XM 路径校验失败')
     try{fs.writeFileSync(locked,hash,{flag:'wx',mode:0o600})}catch(e){if(e.code!=='EEXIST')throw e}
     if(fs.readFileSync(locked,'utf8')!==hash)return fail('请回到首次打开 XM 的专属聊天。')
     if(shared){
       host=shared(p._meta,args)
       if(!host)return fail('ROOM_HOOK_REQUIRED')
     }else if(!host){
       setup(root)
       host=await (await import('./host.mjs')).boot(root,{desktop:true})
     }
     ticket=randomBytes(32).toString('hex')
     return {content:text('XM 本地档案已连接。如果没有出现观测台，当前宿主可能未渲染插件界面。'),_meta:{ticket}}
   }
   if(!host||!ticket||args.ticket!==ticket||(thread!==undefined&&fs.readFileSync(locked,'utf8')!==hash)||!['xm_read','xm_save'].includes(p.name))return fail('XM 访问被拒绝。')
   const result=await panel(host,{route:args.route,method:p.name==='xm_read'?'GET':'POST',body:args.body})
   return {content:text(result.status===200?'完成':'未执行'),_meta:{xm:result}}
 }
 return {run,close:async()=>{ticket=null;if(!shared)await host?.close()}}
}