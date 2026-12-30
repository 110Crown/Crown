import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {scope,root} from './scope.mjs'
import {setup} from './adapter.mjs'
import {session} from './mcp.mjs'
import {roomIdentityTool} from './room-frame.mjs'
import {createRpc} from './rpc.mjs'
const catalog=JSON.parse(fs.readFileSync(new URL('./live-tools.json',import.meta.url)))
export function service(alive,notify,userQuestions){
 let rpc,thread,init
 const ui=session(root,alive,(meta,args)=>rpc?.getHost(meta,args))
 return {
  async handle(q){
   if(!alive())throw Error('XM_HOST_REQUIRED')
   const {method,params:p={},id}=q
   const reply=result=>({id,result})
   const fail=text=>reply({isError:true,content:[{type:'text',text}]})
   if(method==='initialize'){
     init=q
     if(rpc)await rpc.handle(q)
     return reply(await ui.run(method,p))
   }
   if(!init)throw Error('INITIALIZE_REQUIRED')
   if(method==='tools/list')return reply({tools:[roomIdentityTool,...catalog.tools,...(await ui.run(method,p)).tools]})
   if(method!=='tools/call')return reply(await ui.run(method,p))
   if(!rpc){
     if(p.name!=='fish_identity')return fail('FISH_IDENTITY_REQUIRED')
     const {source,room}=scope()
     thread=source.thread
     if(p._meta?.threadId!==thread)return fail('SESSION_NOT_BOUND')
     setup(root)
     const desktopPin=createHash('sha256').update(JSON.stringify(['desktop-thread-v1',thread])).digest('hex')
     const live={thread,discover:()=>catalog,admit:(meta,identity)=>identity&&meta?.threadId===thread}
     rpc=createRpc(root,{source,room,live,alive,desktopPin,notify,userQuestions})
     await rpc.handle(init)
   }
   if(p._meta?.threadId!==thread)return fail('SESSION_NOT_BOUND')
   if(p.name.startsWith('xm_'))return reply(await ui.run(method,p))
   return rpc.handle(q)
  },
  async close(){await ui.close();await rpc?.close()}
 }
}
