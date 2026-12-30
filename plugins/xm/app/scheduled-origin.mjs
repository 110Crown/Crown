import fs from 'node:fs'
import path from 'node:path'
import {roomRoot,wakeIntent} from './room-policy.mjs'
import {localSource} from './room-turns.mjs'

export function verifyScheduledRows(rows,session,turn,now){
  let started,context,intent=false
  for(const {type,payload:e,timestamp} of rows){
    if(type==='event_msg'&&e.type==='task_started'){
      if(started!==undefined)return false
      const a=e.turn_attribution
      started=Date.parse(timestamp)
      if(e.turn_id!==turn||a?.turn_id!==turn||a.root_turn_id!==turn||a.turn_trigger!=='automation_heartbeat_scheduled'||
         a.parent_turn_id||a.initiating_agent_path||!Number.isFinite(started)||now<started||now-started>90000)return false
    }
    if(started===undefined)continue
    if(type==='turn_context'){
      if(context||e.turn_id!==turn||e.root_turn_id!==turn||path.relative(roomRoot,e.cwd)!==''||
         e.approval_policy!=='on-request'||e.sandbox_policy?.type!=='read-only'||e.permission_profile?.network!=='restricted')return false
      context=true
    }
    if(type!=='event_msg')continue
    if(['task_complete','task_failed','turn_aborted'].includes(e.type))return false
    if(e.type!=='item_completed')continue
    const i=e.item
    if(e.turn_id!==turn||e.thread_id!==session||['UserMessage','McpToolCall','AgentMessage'].includes(i?.type))return false
    if(i?.type!=='FunctionCallOutput')continue
    if(!context||intent||i.namespace!=='agent'||i.kind!=='automation'||i.name!=='automation_run'||
       !i.output?.includes('<automation_id>'))return false
    const when=Date.parse(i.output.match(/<current_time_iso>([^<]+)</)?.[1])
    if(!Number.isFinite(when)||Math.abs(when-started)>30000)return false
    intent=wakeIntent(i.output)
    if(!intent)return false
  }
  return intent
}

export function scheduledOrigin(session,turn,root,sessions){
  const thread=session
  const pin=localSource(root,sessions)
  if(pin.disabled||pin.thread!==thread)return false
  const fd=fs.openSync(pin.file,'r')
  try{
    const end=fs.fstatSync(fd).size,from=Math.max(pin.start,end-1024*1024)
    if(end<=from)return false
    const b=Buffer.alloc(end-from)
    if(fs.readSync(fd,b,0,b.length,from)!==b.length)return false
    const lines=b.toString().split('\n')
    if(from!==pin.start)lines.shift()
    if(lines.pop()!=='')return false
    const rows=lines.filter(Boolean).map(s=>JSON.parse(s))
    const start=rows.findLastIndex(r=>r.type==='event_msg'&&r.payload?.type==='task_started')
    return start>=0&&verifyScheduledRows(rows.slice(start),session,turn,Date.now())
  }finally{fs.closeSync(fd)}
}
