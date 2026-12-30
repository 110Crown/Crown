import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {guidance} from './identity.mjs'

// Only classify input. A hook receipt and an independent host turn attribution are mandatory.
export function wakeIntent(prompt){
  if(typeof prompt!=='string')return false
  const input=prompt.trim()
  const wrapped=/^<heartbeat>\s*<automation_id>[a-zA-Z0-9_-]{1,128}<\/automation_id>\s*<current_time_iso>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z<\/current_time_iso>\s*<instructions>\s*(【XM定时实测】|【XM宿主唤醒】)\s*<\/instructions>\s*<\/heartbeat>$/.exec(input)
  const marker=wrapped?.[1]??input
  return marker==='【XM定时实测】'?'trial':marker==='【XM宿主唤醒】'
}

export function roomInstructions(prompt){
  const explicit=typeof prompt==='string'&&/fish_identity[\s，,、：:（(]*(?:参数(?:为)?|传(?:入)?|使用(?:空对象)?|空对象)?[\s：:]*\{\s*\}/i.test(prompt)
  const how=explicit?'本轮已明确指定空参数，直接传 {}，不要先复用。':'若明确要求全文、看不到上次完整身份/工具/唤醒原文或不确定，传 {}。否则传 reuse=上次全文的 frameId。'
  return guidance+' 只用 xm。每轮先读一次 fish_identity。'+how+' 保留完整工具结果。成功后不重复读取，除非缺原文、上下文压缩或写入需要重新授权。失败即停止。'
}

export let roomRoot
export function selectRoom(cwd){roomRoot=cwd}
const local=new Set('fish_identity growth_commit her_recall her_archive xm_open her_stance her_diary her_people her_person her_leave her_note her_appoint her_make her_work ask_owner ask_pronoun her_dream her_say'.split(' '))
const digest=(...v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
function canonical(v){
  if(Array.isArray(v))return v.map(canonical)
  if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]))
  return v
}
const valid=s=>typeof s==='string'&&s.trim().length>0&&s.length<=1024
const deny=reason=>({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}})
export const blocked=()=>deny('XM_ROOM_DENIED XM专属目录仅允许本地XM工具。不要尝试其他路径。')
export function roomPolicy(dir,thread,verifySchedule=null,now=Date.now){
  const file=(...keys)=>path.join(dir,digest(...keys)+'.json')
  function save(dest,obj){
    const tmp=dest+'.'+randomUUID()
    fs.writeFileSync(tmp,JSON.stringify(obj),{flag:'wx',mode:0o600})
    fs.renameSync(tmp,dest)
  }
  const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
  function epoch(s){
    if(!valid(s))return ''
    const f=file('compact',s)
    return fs.existsSync(f)?read(f).epoch:'initial'
  }
  function audit(event){
    fs.appendFileSync(path.join(dir,'checks.jsonl'),JSON.stringify({at:now(),event})+'\n',{mode:0o600})
  }
  function handle(q){
    const start=q.hook_event_name==='UserPromptSubmit'
    const refusal=start?{continue:false,stopReason:'XM_ROOM_CONTEXT_UNAVAILABLE'}:blocked()
    try{
      fs.mkdirSync(dir,{recursive:true})
      if(fs.lstatSync(dir).isSymbolicLink())return refusal
      const {session_id:s,turn_id:t}=q
      if(!thread||s!==thread)return refusal
      if(q.hook_event_name==='PostCompact'&&valid(s)){
        save(file('compact',s),{epoch:randomUUID()})
        audit('COMPACT')
        return {}
      }
      if(!valid(s)||!valid(t)||!q.cwd||path.relative(roomRoot,q.cwd)!==''||q.permission_mode==='bypassPermissions'){
        audit(!valid(s)?'SESSION_MISSING':!valid(t)?'TURN_MISSING':!q.cwd||path.relative(roomRoot,q.cwd)!==''?'WRONG_DIRECTORY':'BYPASS_MODE')
        return refusal
      }
      const turn=digest(s,t)
      if(start){
        const wake=wakeIntent(q.prompt)
        const panel=q.prompt?.trim()==='打开 XM 观测台'
        save(file(s),{turn,wake,panel})
        if(panel)return {hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:'先调用 fish_identity {}，成功后仅调用 xm_open。'}}
        audit(wake==='trial'?'TRIAL_PROMPT':wake?'WAKE_PROMPT':'TURN')
        return {hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:roomInstructions(q.prompt)+(wake?' 这是宿主检查信号，不是主人发言。只调用一次 fish_identity {}。XM_NOT_DUE 或决定沉默时仅返回 [静默]。有 fish:wake-now 时自行决定是否说话，想说才直接写出原话。':'')}}
      }
      if(q.hook_event_name!=='PreToolUse')return refusal
      if(q.tool_name==='tool_search')return {}
      const prefix='mcp__xm__'
      const name=q.tool_name?.startsWith(prefix)?q.tool_name.slice(prefix.length):''
      if(['xm_read','xm_save'].includes(name)&&read(file(s)).panel&&read(file(s)).turn===turn)return {}
      if(!local.has(name)||q.tool_input?.file||q.tool_input?.photo){
        audit('DENIED')
        return refusal
      }
      const current=fs.existsSync(file(s))?read(file(s)):{}
      if(name==='xm_open'&&!current.panel)return refusal
      if(current.turn!==turn){
        if(!verifySchedule||name!=='fish_identity'||Object.keys(q.tool_input??{}).length)return refusal
        const wake=verifySchedule(s,t)
        if(wake!==true){audit('SCHEDULE_REJECTED');return refusal}
        fs.writeFileSync(file('scheduled',s,t),'checked',{flag:'wx',mode:0o600})
        save(file(s),{turn,wake,scheduled:true})
        audit('SCHEDULE_VERIFIED')
      }else if(current.scheduled||current.wake&&name!=='fish_identity')return refusal
      save(file(s,name),{turn,epoch:epoch(s),at:now(),args:digest(turn,canonical(q.tool_input??{}))})
      audit('CHECKED')
      return {}
    }catch{return refusal}
  }
  function consume(s,name,args={}){
    if(!valid(s)||!local.has(name))return null
    const dest=file(s,name),once=dest+'.'+randomUUID()
    try{
      if(fs.lstatSync(dir).isSymbolicLink())return null
      fs.renameSync(dest,once)
      try{
        const ticket=read(once),age=now()-ticket.at
        if(age>=0&&age<30000&&ticket.epoch===epoch(s)&&ticket.turn===read(file(s)).turn&&
          ticket.args===digest(ticket.turn,canonical(args)))return ticket.turn
      }finally{fs.unlinkSync(once)}
    }catch{}
    return null
  }
  function wake(s,key){
    const current=read(file(s))
    if(!key||current.turn!==key)throw Error('STALE_TURN')
    return current.wake==='trial'?'trial':current.wake===true
  }
  return {handle,consume,epoch,wake}
}
