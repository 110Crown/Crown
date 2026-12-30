import fs from 'node:fs'
import path from 'node:path'
export function hostedWake(root,alive){
  let tick,accepting=false,signal,active
  const audit=status=>fs.appendFileSync(path.join(root,'hosted-checks.jsonl'),JSON.stringify({at:Date.now(),status})+'\n')
  function check(){if(!alive())throw Error('XM_HOST_REQUIRED')}
  return {
    registerScheduleTick(fn){tick=fn},
    followup(room,msg){
      check()
      if(!accepting||signal||msg.source?.kind!=='fish-wake'||!/^(wake-\d{4}-\d\d-\d\d|proactive)-\d+$/.test(msg.source.rpcId))return {queued:false}
      signal={room,msg}
      return {queued:true}
    },
    async begin(host,key,origin='manual',trial=false){
      check()
      if(!tick)throw Error('SCHEDULER_UNAVAILABLE')
      if(active)throw Error('TURN_BUSY')
      const receipt=path.join(root,'wake-'+key)
      if(!/^[0-9a-f]{64}$/.test(key))throw Error('INVALID_TICKET')
      fs.writeFileSync(receipt,'checked',{flag:'wx'})
      if(trial){
        if(origin!=='scheduled')throw Error('SCHEDULE_REQUIRED')
        fs.writeFileSync(path.join(root,'hosted-trial.used'),'scheduled',{flag:'wx'})
        audit('ONE_SHOT_TEST')
      }
      accepting=true
      signal=null
      try{
        if(trial){
          const result=await host.scheduledWake(host.room())
          if(!result.ok||!signal)throw Error('TEST_NOT_DELIVERED')
        }else await tick()
      }finally{accepting=false}
      check()
      const event=signal
      signal=null
      if(!event){audit('NO_WAKE');return false}
      if(event.room!==host.room())throw Error('ROOM_CHANGED')
      audit(event.msg.source.rpcId.startsWith('proactive-')?'PROACTIVE':trial?'TRIAL':'DAILY_WAKE')
      active=key
      await host.sessionEvent(event.room,{type:'turn/start',data:{turn:1},time:Date.now()})
      await host.sessionEvent(event.room,{type:'user/message',data:event.msg,time:Date.now()})
      audit(origin==='scheduled'?'SCHEDULED_WAKE_ACCEPTED':'MANUAL_WAKE_ACCEPTED')
      return true
    },
    async finish(host,key,text){
      check()
      if(active!==key)return
      active=null
      const spoken=text&&text!=='[静默]'
      try{
        if(spoken)await host.sessionEvent(host.room(),{type:'assistant/message',time:Date.now(),data:{turn:1,step:1,message:{id:key,role:'assistant',content:[{type:'text',text}]}}})
      }finally{
        await host.sessionEvent(host.room(),{type:'turn/end',data:{turn:1},time:Date.now()})
        audit(spoken?'SPOKE':text?'SILENT':'UNVERIFIED')
      }
    },
    busy:()=>Boolean(active)
  }
}
