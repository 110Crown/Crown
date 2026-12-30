import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {roomRoot,wakeIntent} from './room-policy.mjs'

export const turnKey=(thread,turn)=>createHash('sha256').update(JSON.stringify([thread,turn])).digest('hex')
const text=(blocks,kind)=>Array.isArray(blocks)&&blocks.length&&blocks.every(b=>b.type===kind&&typeof b.text==='string')?blocks.map(b=>b.text).join('\n').trim():''
const uid=s=>typeof s==='string'&&/^[a-f0-9-]{36}$/i.test(s)

// Only the pinned local room may opt into this bridge. No file path comes from MCP.
export function localSource(dir,sessions){
  const pin=JSON.parse(fs.readFileSync(path.join(dir,'turn-source.json'),'utf8'))
  if(!uid(pin.thread)||!/^\d{4}\/\d{2}\/\d{2}\/rollout-[0-9T-]+-[a-f0-9-]{36}\.jsonl$/.test(pin.file)||
    !pin.file.endsWith('-'+pin.thread+'.jsonl')||!Number.isSafeInteger(pin.start)||pin.start<0)throw Error('INVALID_SOURCE')
  const file=path.join(sessions,pin.file)
  if(fs.realpathSync(file)!==file||!fs.statSync(file).isFile())throw Error('INVALID_SOURCE')
  return {...pin,file}
}
export function spokenReply(raw,id){
  if(!raw||!id)return null
  const m=/^\s*<heartbeat>\s*<automation_id>([a-zA-Z0-9_-]+)<\/automation_id>\s*<decision>(NOTIFY|DONT_NOTIFY)<\/decision>\s*<message>([^<>]+)<\/message>\s*<\/heartbeat>\s*$/.exec(raw)
  if(!m||m[1]!==id)return null
  if(m[2]==='DONT_NOTIFY')return '[静默]'
  return m[3].trim()||null
}
export function trackTurns(root,source,host,wake=null){
  const {file,thread,start}=source
  const journal=path.join(root,'room-turns.jsonl')
  const audit=(status,key)=>fs.appendFileSync(journal,JSON.stringify({at:Date.now(),status,key})+'\n',{mode:0o600})
  const ledger=path.join(root,'turn-receipts')
  fs.mkdirSync(ledger,{recursive:true})
  if(fs.lstatSync(ledger).isSymbolicLink())throw Error('INVALID_LEDGER')
  const pending=new Map()
  let floor=start,cursor=start,buffer=Buffer.alloc(0),running=false,timer,closed=false
  const marker=k=>path.join(ledger,k)
  function arm(key,scheduled=false){
    if(fs.existsSync(path.join(root,'turn-source.json'))){
      const pin=JSON.parse(fs.readFileSync(path.join(root,'turn-source.json'),'utf8'))
      if(pin.disabled||pin.thread!==thread||pin.start!==start)return
    }
    if(!/^[a-f0-9]{64}$/.test(key)||fs.existsSync(marker(key)))return
    if(!pending.has(key)){
      pending.set(key,{at:Date.now(),room:host.room(),scheduled})
      // A single OS read may also contain the beginning of the next turn.
      // Rewind only to the opt-in boundary and select by the new verified ticket.
      cursor=floor;buffer=Buffer.alloc(0)
    }
    if(!timer){
      timer=setInterval(()=>{
        if(running||closed)return
        running=true
        host.serial(drain).catch(()=>{audit('READ_FAILED');pause()}).finally(()=>{running=false})
      },500)
      timer.unref()
    }
  }
  function pause(){clearInterval(timer);timer=null}
  function discard(key,reason){pending.delete(key);audit(reason,key)}
  async function backup(key){
    try{
      const {catchupBackup,runAutoBackup,autoBackupDue}=await import('../src/lib/autobackup.js')
      const {loadConfig}=await import('../src/lib/settings.js')
      const {config}=await loadConfig(root)
      if(!config.backup.enabled)return
      if(autoBackupDue(config).due){
        const saved=await runAutoBackup(root,{config})
        if(!saved.ok)throw Error('BACKUP_FAILED')
      }
      const r=await catchupBackup(root,{force:true})
      if(!r.ok&&!r.skipped)throw Error('BACKUP_FAILED')
    }catch{audit('BACKUP_CHECK_REQUIRED',key)}
  }
  async function settle(k,p){
    if(p.scheduled){
      const valid=(!p.mid||wakeIntent(p.me)===p.expectedIntent)&&p.start&&p.validCwd&&!p.invalid&&p.identity&&p.room===host.room()&&host.access({threadId:thread}).ok
      const reply=valid?(p.verifiedHeartbeat?spokenReply(p.her,p.automationId):p.her):null
      discard(k,reply?'HOST_WAKE_COMPLETE':'HOST_WAKE_INVALID')
      await wake.finish(host,k,reply)
      if(reply)await backup(k)
      return
    }
    const a=p.start?.turn_attribution
    if(!a||a.turn_trigger!=='composer'||a.parent_turn_id||a.initiating_agent_path||
       a.turn_id!==p.start.turn_id||a.root_turn_id!==a.turn_id||!p.validCwd||p.invalid||
       !p.me||wakeIntent(p.me)||!p.her||!p.identity||p.room!==host.room()||!host.access({threadId:thread}).ok)
      return discard(k,'SKIPPED')
    try{fs.writeFileSync(marker(k),'pending',{flag:'wx',mode:0o600})}
    catch(e){if(e.code==='EEXIST'){pending.delete(k);return}throw e}
    pending.delete(k)
    const home=()=>JSON.parse(fs.readFileSync(path.join(root,'home.json'),'utf8'))
    const before=Number(home().turns||0),turn=before+1
    const emit=(type,data,time)=>host.sessionEvent(p.room,{type,data,time})
    try{
      await emit('turn/start',{turn},p.time)
      await emit('user/message',{id:p.mid,role:'user',content:[{type:'text',text:p.me}],
        source:{kind:'user',rpcId:a.turn_id,clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}},p.time)
      await emit('assistant/message',{turn,step:1,message:{id:p.aid,role:'assistant',content:[{type:'text',text:p.her}]}},p.end)
      await emit('turn/end',{turn},p.end)
      const status=home().turns===turn?'SETTLED':'CHECK_REQUIRED'
      fs.writeFileSync(marker(k),status)
      audit(status,k)
      if(status==='SETTLED')await backup(k)
    }catch{audit('CHECK_REQUIRED',k)}
  }
  async function line(row){
    const e=row.payload
    if(!e||!uid(e.turn_id))return
    const k=turnKey(thread,e.turn_id),p=pending.get(k)
    if(!p)return
    if(row.type==='turn_context'){
      p.validCwd=typeof e.cwd==='string'&&path.relative(roomRoot,e.cwd)===''
      return
    }
    if(row.type!=='event_msg')return
    if(e.type==='task_started'){p.start=e;p.time=Date.parse(row.timestamp);return}
    if(e.type==='turn_aborted'||e.type==='task_failed'){discard(k,'ABORTED');return wake?.finish(host,k,null)}
    if(e.type==='item_completed'&&e.thread_id===thread){
      const i=e.item
      if(wake&&i?.type==='FunctionCallOutput'&&i.namespace==='agent'&&i.kind==='automation'&&i.name==='automation_run'){
        if(p.automationId||!wakeIntent(i.output))p.invalid=true
        p.automationId=i.output?.match(/<automation_id>([a-zA-Z0-9_-]+)<\/automation_id>/)?.[1]
        p.taskIntent=wakeIntent(i.output)
      }
      if(i?.type==='UserMessage'){
        if(p.mid&&p.mid!==i.id)p.invalid=true
        p.mid=i.id;p.me=text(i.content,'text')
        if(/XM_WAKE_[0-9a-f]{24}/.test(p.me))p.invalid=true
      }
      if(i?.type==='McpToolCall'&&i.server==='xm'&&i.tool==='fish_identity'){
        if(i.status==='completed'&&i.result?.isError===false)p.identity=true
        else p.invalid=true
      }
      if(i?.type==='AgentMessage'&&i.phase==='final_answer'){
        p.aid=i.id;p.her=text(i.content,'Text')
      }
    }
    if(e.type==='task_complete'){
      p.end=Date.parse(row.timestamp)
      if((!p.mid&&!p.verifiedHeartbeat)||!p.aid||typeof e.last_agent_message!=='string'||e.root_turn_id!==e.turn_id||p.her!==e.last_agent_message?.trim()||
         !Number.isFinite(p.time)||!Number.isFinite(p.end))p.invalid=true
      await settle(k,p)
    }
  }
  async function drain(){
    if(!pending.size||closed)return
    if(JSON.parse(fs.readFileSync(path.join(root,'turn-source.json'),'utf8')).disabled){
      pending.clear();buffer=Buffer.alloc(0);pause();return
    }
    if(fs.realpathSync(file)!==file)throw Error('SOURCE_CHANGED')
    const fd=fs.openSync(file,'r')
    try{
      const end=fs.fstatSync(fd).size
      if(wake&&cursor===floor&&!buffer.length&&end-floor>4*1024*1024){
        // New hosted tickets can only refer to the current turn. Skip old history at a line boundary.
        const tail=Buffer.alloc(4*1024*1024)
        const offset=end-tail.length
        if(fs.readSync(fd,tail,0,tail.length,offset)!==tail.length||tail.indexOf(10)<0)throw Error('SOURCE_RANGE')
        floor=cursor=offset+tail.indexOf(10)+1
      }
      if(end<cursor||end-cursor>16*1024*1024)throw Error('SOURCE_RANGE')
      while(cursor<end){
        const chunk=Buffer.alloc(Math.min(end-cursor,65536))
        const read=fs.readSync(fd,chunk,0,chunk.length,cursor)
        if(!read)break
        cursor+=read
        buffer=Buffer.concat([buffer,chunk.subarray(0,read)])
        let pos
        while((pos=buffer.indexOf(10))!==-1){
          const raw=buffer.subarray(0,pos).toString('utf8')
          buffer=buffer.subarray(pos+1)
          if(raw.trim())await line(JSON.parse(raw))
          if(!pending.size){
            floor=cursor-buffer.length
            buffer=Buffer.alloc(0)
            cursor=floor
            return pause()
          }
        }
        if(buffer.length>4*1024*1024)throw Error('LINE_TOO_LONG')
      }
    }finally{fs.closeSync(fd)}
    for(const [key,p] of pending)if(Date.now()-p.at>900000){discard(key,'EXPIRED');await wake?.finish(host,key,null)}
    if(!pending.size)pause()
  }
  async function origin(key,trial){
    if(!wake)throw Error('HOST_REQUIRED')
    arm(key,true)
    // Only a verified hook ticket can select a turn. The text is not proof of scheduling.
    for(let i=0;i<6;i++){
      await drain()
      const p=pending.get(key)
      if(!p?.scheduled)break
      const a=p.start?.turn_attribution
      if(a&&p.validCwd){
        const kind=a.turn_trigger
        const auto=kind==='automation_heartbeat_scheduled'
        const ok=a.turn_id===p.start.turn_id&&a.root_turn_id===a.turn_id&&!a.parent_turn_id&&!a.initiating_agent_path&&
          !p.invalid&&(auto?(!p.mid&&!!p.automationId&&p.taskIntent===(trial?'trial':true)):(p.mid&&wakeIntent(p.me)===(trial?'trial':true)))
        p.verifiedHeartbeat=ok&&auto
        p.expectedIntent=trial?'trial':true
        audit(ok&&auto?'SCHEDULED_SOURCE':ok&&kind==='composer'?'MANUAL_SOURCE':'UNKNOWN_SOURCE',key)
        if(ok&&(auto||(!trial&&kind==='composer')))return auto?'scheduled':'manual'
        break
      }
      if(i<5)await new Promise(resolve=>setTimeout(resolve,150))
    }
    cancel(key)
    audit('SOURCE_REJECTED',key)
    return null
  }
  function cancel(key){pending.delete(key);if(!pending.size)pause()}
  return {arm,drain,origin,cancel,async close(){pause();try{await host.serial(drain)}finally{closed=true;pending.clear()}}}
}
