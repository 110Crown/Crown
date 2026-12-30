import {randomBytes} from 'node:crypto'
import {performance} from 'node:perf_hooks'
import {identityTool} from './identity.mjs'

// The reference is only a transport hint, never an authorization credential.
export const roomIdentityTool={
  ...identityTool,
  inputSchema:{...identityTool.inputSchema,properties:{reuse:{type:'string',
    description:'仅在当前上下文仍能逐字看到上次完整 fish:identity、fish:tools、fish:wake 时填其 frameId。看不到全文、只有摘要或拿不准就传空对象 {}。'}}}
}
const fixed=new Set(['fish:identity','fish:tools','fish:wake'])
export function frameSender(now=()=>performance.now()){
  let base,retry
  return {
    reset(){base=retry=undefined},
    clearRetry(){retry=undefined},
    send(data,reuse,room,epoch,turn){
      // A retry must still pass the hook, room binding, gate and fresh payload comparison.
      const at=now()
      const prior=retry
      retry=undefined
      const key=turn?JSON.stringify([turn,room,epoch,reuse,data]):null
      if(key&&prior?.key===key&&base&&at-base.at<600000&&at-prior.at<15000){
        retry=prior
        return prior.result
      }
      const finish=payload=>{
        const result=JSON.stringify(payload)
        if(key&&base)retry={key,at,result}
        return result
      }
      const stable=data.sections.filter(s=>fixed.has(s.name))
      const live=data.sections.filter(s=>!fixed.has(s.name))
      const signature=JSON.stringify([stable,data.sections.map(s=>s.name)])
      const complete=stable.length===fixed.size && new Set(stable.map(s=>s.name)).size===fixed.size &&
        stable.every(s=>s.text?.trim())
      if(complete&&base&&base.id===reuse&&base.room===room&&base.epoch===epoch&&
        base.signature===signature&&base.left>0&&now()-base.at<600000){
        base.left--
        return finish({mode:'refresh',reuse,
          instruction:'仅沿用该完整帧的 identity、tools、wake。其余段和处境全部以本次为准。若缺原文，立即用 {} 重读。',
          sections:live,contexts:data.contexts})
      }
      base=complete?{id:randomBytes(8).toString('hex'),signature,room,epoch,at:now(),left:5}:undefined
      return finish({...data,mode:'full',frameId:base?.id})
    }
  }
}
