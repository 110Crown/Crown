import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {selectRoom,roomPolicy,blocked} from './room-policy.mjs'
import {scheduledOrigin} from './scheduled-origin.mjs'
import {localSource} from './room-turns.mjs'

const data=path.resolve(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'XM','Core-1')
export const root=path.join(data,'profile')
const access=path.join(data,'access'),binding=path.join(data,'room.json')
const sessions=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'sessions')
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
function dirs(){
 for(const d of [path.dirname(data),data,root,access]){
   fs.mkdirSync(d,{recursive:true})
   if(fs.realpathSync(d)!==d)throw Error('XM_PROFILE_LINK')
 }
}
function pin(q){
 const thread=q.session_id,cwd=q.cwd
 if(!uuid.test(thread)||!uuid.test(q.turn_id)||fs.realpathSync(cwd)!==cwd||q.permission_mode==='bypassPermissions')throw Error('XM_INVALID_ROOM')
 const date=new Date(parseInt(thread.replaceAll('-','').slice(0,12),16))
 const options=new Set()
 if(q.transcript_path)options.add(path.resolve(q.transcript_path))
 for(const delta of [-86400000,0,86400000]){
   const dir=path.join(sessions,new Date(+date+delta).toISOString().slice(0,10).replaceAll('-','/'))
   if(fs.existsSync(dir)&&fs.realpathSync(dir)===dir)
     for(const n of fs.readdirSync(dir))if(n.endsWith('-'+thread+'.jsonl'))options.add(path.join(dir,n))
 }
 for(const file of options){
   const rel=path.relative(sessions,file).split(path.sep).join('/')
   if(!/^\d{4}\/\d\d\/\d\d\/rollout-[0-9T-]+-[a-f0-9-]{36}\.jsonl$/.test(rel)||!rel.endsWith('-'+thread+'.jsonl')||!fs.existsSync(file)||fs.realpathSync(file)!==file)continue
   const start=fs.statSync(file).size
   dirs()
   fs.writeFileSync(binding,JSON.stringify({thread,cwd,file:rel,start}),{flag:'wx',mode:0o600})
   return
 }
 throw Error('XM_LOCAL_TRANSCRIPT_REQUIRED')
}
export function scope(){
 if(!fs.existsSync(binding))throw Error('XM_NOT_BOUND')
 dirs()
 const b=read(binding)
 if(!uuid.test(b.thread)||fs.realpathSync(b.cwd)!==b.cwd)throw Error('XM_INVALID_ROOM')
 const f=path.join(root,'turn-source.json')
 if(!fs.existsSync(f))fs.writeFileSync(f,JSON.stringify(b),{flag:'wx',mode:0o600})
 const source=localSource(root,sessions)
 if(source.disabled||source.thread!==b.thread||source.start!==b.start||source.file!==path.join(sessions,b.file)||fs.statSync(source.file).size<b.start)throw Error('XM_INVALID_ROOM')
 selectRoom(b.cwd)
 return {source,room:roomPolicy(access,b.thread,(s,t)=>scheduledOrigin(s,t,root,sessions))}
}
export function hook(q){
 const submit=q.hook_event_name==='UserPromptSubmit'
 try{
   if(q.cwd&&path.basename(q.cwd)!=='XM'&&!fs.existsSync(binding))return {}
   if(!fs.existsSync(binding)){
     if(!submit||q.prompt?.trim()!=='启用 XM'||!q.cwd||path.basename(q.cwd)!=='XM')return {}
     pin(q)
   }
   const b=read(binding)
   if(q.session_id!==b.thread&&(!q.cwd||path.relative(b.cwd,q.cwd)!==''))return {}
   return scope().room.handle(q)
 }catch{
   return submit?{continue:false,stopReason:'XM_ROOM_CONTEXT_UNAVAILABLE'}:blocked()
 }
}
