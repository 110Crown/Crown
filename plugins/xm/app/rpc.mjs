import {identityGate,identityTool,guidance} from './identity.mjs'
import {trackTurns} from './room-turns.mjs'
import {frameSender,roomIdentityTool} from './room-frame.mjs'
import {hostedWake} from './hosted-wake.mjs'
export function createRpc(root,{notify,desktopPin,userQuestions,room,source,alive,live}){
  if(!room||!source||!alive||!desktopPin||!live||source.disabled||source.thread!==live.thread)throw Error('INVALID_LIVE_PROFILE')
  const wake=hostedWake(root,alive)
  const frames=frameSender(),gate=identityGate('guarded')
  const identityDescriptor=roomIdentityTool,harness=live
  let turns,identityTurn,catalog
  function accepts(s,v){
    if(s.enum&&!s.enum.includes(v)) return false
    if(s.type==='object'){
      if(!v||typeof v!=='object'||Array.isArray(v)) return false
      if(s.required?.some(k=>!Object.hasOwn(v,k))) return false
      return Object.entries(v).every(([k,x])=>{
        if(['__proto__','prototype','constructor'].includes(k)) return false
        if(Object.hasOwn(s.properties??{},k)) return accepts(s.properties[k],x)
        return s.additionalProperties!==false
      })
    }
    if(s.type==='array') return Array.isArray(v)&&(!s.items||v.every(x=>accepts(s.items,x)))
    if(s.type==='integer') return Number.isSafeInteger(v)
    if(s.type==='number') return Number.isFinite(v)
    return !s.type||typeof v===s.type
  }
  function descriptor(t){
    return {name:t.name,description:t.description,inputSchema:t.parameters}
  }
  const send=x=>({jsonrpc:'2.0',...x})
  const fail=(id,code,message)=>send({id, error:{code,message}})
  const error=text=>({isError:true,content:[{type:'text',text}]})
  let host
  async function dispatch({method,id,params:p={}}){
    const reply=result=>send({id,result})
    if(!alive())throw Error('XM_HOST_REQUIRED')
    if(method==='initialize'){
      frames.reset()
      gate.clear()
      identityTurn=undefined
      catalog=live.discover()
      return reply({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'XM',version:'0.2.0'}})
    }
    if(!catalog)return fail(id,-32002,'Not initialized')
    if(method!=='tools/call') return fail(id,-32601,'Method not found')
    const identity=gate.enabled&&p.name===identityTool.name
    const t=identity?identityDescriptor:catalog?catalog.tools.find(t=>t.name===p.name):(await host.visible()).find(t=>t.name===p.name)
    if(!t) return fail(id,-32602,'Tool unavailable')
    const args=p.arguments===undefined?{}:p.arguments
    if(!accepts({...(identity||catalog?t.inputSchema:t.parameters),additionalProperties:false},args)) return fail(id,-32602,'Invalid arguments')
    if(((p.name==='her_make'&&args.file)||(p.name==='growth_commit'&&args.photo)))
      return reply(error(live?'ROOM_FILE_IMPORT_DISABLED':'TEST_FILE_IMPORT_DISABLED'))
    const ticket=room?.consume(p._meta?.threadId,p.name,args)
    const epoch=room?.epoch(p._meta?.threadId)
    const turn=ticket?ticket+epoch:null
    if(room){
      if(!identity||!turn||turn!==identityTurn)frames.clearRetry()
      if(identity){identityTurn=undefined;gate.clear()}
      if(!turn)return reply(error('ROOM_HOOK_REQUIRED'))
      if(!identity&&turn!==identityTurn)return reply(error('FISH_IDENTITY_REQUIRED'))
    }
    if(source&&p._meta?.threadId!==source.thread)return reply(error('SESSION_NOT_BOUND'))
    if(!host&&harness){
      if(!harness.admit(p._meta,identity))return reply(error('SESSION_NOT_BOUND'))
      host=await (await import('./host.mjs')).boot(root,{desktop:true,desktopPin,userQuestions,registerScheduleTick:wake?.registerScheduleTick,followup:wake?.followup})
    }
    if(catalog&&!identity&&!(await host.visible()).some(tool=>tool.name===p.name))return fail(id,-32602,'Tool unavailable')
    if(!host.access(p._meta,identity).ok)return reply(error('SESSION_NOT_BOUND'))
    try{
      if(identity){
        const scheduled=wake&&room.wake(p._meta.threadId,ticket)
        if(source){
          turns??=trackTurns(root,source,host,wake)
          await turns.drain()
          if(wake?.busy())return reply(error('TURN_BUSY'))
          if(scheduled){
            if(live&&scheduled==='trial')return reply(error('LIVE_TRIAL_DISABLED'))
            const trial=scheduled==='trial'
            const origin=await turns.origin(ticket,trial)
            if(!origin||live&&origin!=='scheduled'){turns.cancel(ticket);return reply(error('WAKE_SOURCE_UNVERIFIED'))}
            if(!await wake.begin(host,ticket,origin,trial)){
              turns.cancel(ticket)
              return reply({content:[{type:'text',text:'XM_NOT_DUE'}],isError:false})
            }
          }else{
            turns.arm(ticket)
            await turns.drain()
          }
        }
        const {text,data}=await gate.read(host,turn)
        if(scheduled&&!data.contexts.some(c=>c.name==='fish:wake-now'))throw Error('WAKE_FRAME_MISSING')
        const result=frames?frames.send(data,args.reuse,host.room(),epoch,turn):text
        identityTurn=turn
        const content=[{type:'text',text:result}]
        return reply({content,isError:false})
      }
      const stop=gate.check(host,t.name)
      if(stop)return reply(error(stop))
      const {content,value}=await host.execute(t.name,args)
      if(!Array.isArray(content)) return reply(error('NO_TOOL_RENDERER'))
      return reply({content,isError:value?.ok===false})
    }catch{if(identity&&wake){
      turns?.cancel(ticket)
      try{await wake.finish(host,ticket,null)}catch{}
    }
    if(identity){frames?.reset();gate.clear();identityTurn=undefined}return reply(error('TOOL_EXECUTION_FAILED'))}
  }
  return {
    getHost(meta,args){
      if(!host||!alive()||meta?.threadId!==source.thread||!host.access(meta).ok)return null
      const token=room.consume(source.thread,'xm_open',args)
      return token&&token+room.epoch(source.thread)===identityTurn?host:null
    },
    async handle(q){
      let result
      try{result=await (host?host.serial(()=>dispatch(q)):dispatch(q))}
      catch(e){result=send({id:q.id,error:e.rpc??{code:-32603,message:'Host unavailable'}})}
      
      return result
    },
    async close(){try{await turns?.close()}finally{await host?.close()}}
  }
}
