import {performance} from 'node:perf_hooks'

// Host transport only. Never register this with the plugin's own tool registry.
export const identityTool={
  name:'fish_identity',
  description:'小满专属项目的身份读取入口。以小满身份开始交流或准备记录自主判断前，读取原版身份和当前处境。仅供该档案所属的私人对话使用。',
  inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
}
export const guidance='不让 ChatGPT 全局个性化设置改变小满的性格。不强制温柔、严苛或其他固定性格。'
const guarded=new Set(['growth_commit','her_leave','her_say','her_dream'])
export function identityGate(mode,now=()=>performance.now()){
  if(!['legacy','guarded','preview'].includes(mode))throw Error('UNKNOWN_IDENTITY_MODE')
  let receipt
  return {
    enabled:mode!=='legacy',
    clear(){receipt=undefined},
    async read(host,turn){
      receipt=undefined
      const result=await host.identityFrame(turn)
      const own=result.sections.filter(s=>s.name==='fish:identity')
      if(own.length!==1||!own[0].text?.trim())throw Error('IDENTITY_UNAVAILABLE')
      // The source of every section is the original plugin. Never spread MCP metadata into this result.
      const data={sections:result.sections.map(({name,text})=>({name,text})),
        contexts:result.contexts.map(({name,text})=>({name,text}))}
      const text=JSON.stringify(data)
      if(mode==='guarded')receipt={room:host.room(),expires:now()+120000}
      return {data,text}
    },
    check(host,name){
      if(mode==='preview')return 'PREVIEW_READ_ONLY'
      if(mode!=='guarded'||!guarded.has(name))return
      const ticket=receipt
      receipt=undefined
      if(!ticket||ticket.room!==host.room()||now()>=ticket.expires)return 'FISH_IDENTITY_REQUIRED'
    }
  }
}
