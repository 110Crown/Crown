import {AsyncLocalStorage} from 'node:async_hooks'
import {bindRooms} from './binding.mjs'

import {forgetTurnIdentity} from '../src/lib/identity.js'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {wakeNow} from '../src/lib/scheduler.js'
import {deliverWake} from '../src/lib/deliver.js'
import {apply,VERSION} from '../src/lib/index.js'
import {paths} from '../src/lib/store.js'
import {loadConfig} from '../src/lib/settings.js'
import {herToolsVisibleNow} from '../src/lib/restrict.js'

function hooks(){
  const groups=new Map()
  const listeners=k=>[...(groups.get(k)||[])]
  return {
    on(k,f){
      if(!groups.has(k)) groups.set(k,new Set())
      groups.get(k).add(f)
      return ()=>groups.get(k).delete(f)
    },
    async emit(k,...args){ for(const f of listeners(k)) await f(...args) },
    async bail(k,...args){
      for(const f of listeners(k)){
        const r=await f(...args)
        if(r!==undefined && r!==null) return r
      }
    },
    async around(k,exec,run,...extra){
      const chain=listeners(k).reduceRight((next,f)=>()=>f(exec,...extra,next),run)
      return chain()
    }
  }
}

export async function boot(root,{registerScheduleTick,followup,bindRoom,desktop=false,desktopPin,userQuestions}={}){
  const {herDir}=paths(root)
  const file=path.join(root,'home.json')
  const readHome=()=>JSON.parse(fs.readFileSync(file,'utf8'))
  const previous=fs.existsSync(file)?readHome():{}
  let id=previous.sessionId||randomUUID()
  const ws={id:previous.wsId||randomUUID(),path:herDir,sessionIds:previous.sessionId?[id]:[]}
  const binding=bindRooms(root,Date.now,desktop,desktopPin)
  const rotating=new AsyncLocalStorage()
  let tail=Promise.resolve()
  function serial(fn){
    const next=tail.then(fn)
    tail=next.catch(()=>{})
    return next
  }
  let session,agent,turnOpen=false,frameTurn,seq=0
  const currentEvents=new Map()
  const registry=new Map(), sections=new Set(), contexts=new Set(), routes=new Set(), limits=new Set(), guards=new Set()
  const events=hooks(), disposers=[]
  const bind=(set,item)=>{set.add(item);return ()=>set.delete(item)}
  const scope={
    getAll:()=>[...registry.values()].filter(t=>[...limits].every(r=>
      (!r.allow||r.allow.includes(t.name))&&!r.deny?.includes(t.name))),
    restrict:r=>bind(limits,r),
    guard:fn=>bind(guards,fn)
  }
  function makeAgent(){
    currentEvents.clear()
    session={id,eventAt:index=>currentEvents.get(index),cwd:herDir,header:{id,cwd:herDir},workspaceId:ws.id}
    agent={session,ctx:{...events,tools:scope,
      on(name,fn){
        const unbind=events.on(name,fn)
        disposers.push(unbind)
        return unbind
      },
    effect:fn=>disposers.push(fn()),systemPrompt:{section:s=>bind(sections,s),context:s=>bind(contexts,s)}}}
  }
  makeAgent()
  async function activate(){
    const home=readHome()
    binding.commit(home)
    if(home.sessionId===id)return
    for(const d of disposers.splice(0).reverse())if(typeof d==='function')await d()
    sections.clear();contexts.clear();limits.clear();guards.clear();frameTurn=undefined
    forgetTurnIdentity(id)
    id=home.sessionId
    bindRoom?.(id)
    ws.sessionIds=[id]
    makeAgent()
    await events.emit('agent/created',{agent})
    turnOpen=false
  }
  const unavailable=async()=>{throw Error('HOST_PROMPT_UNAVAILABLE')}
  function enqueue(message){
    if(typeof followup!=='function')throw Error('HOST_PROMPT_UNAVAILABLE')
    const receipt=followup(id,message)
    if(receipt?.then){
      Promise.resolve(receipt).catch(()=>{})
      throw Error('SYNC_RECEIPT_REQUIRED')
    }
    if(receipt?.queued!==true)throw Error('HOST_NOT_QUEUED')
  }
  const ctx={...events,registerScheduleTick,get(k){return this[k]},
    ...(userQuestions?{userQuestions,agents:{get:key=>key===id?agent:undefined,roots:()=>[agent]}}:{}),
    logger:{debug(){},info(){},warn(){},error:console.error},
    workspaceRegistry:{list:()=>[ws],get:key=>key===ws.id?ws:undefined,create:()=>ws},
    sessionController:{
      async create(){
        if(ws.sessionIds.length){
          const target=rotating.getStore()
          if(!target?.room||target.used)throw Error('HOST_ROTATION_UNAVAILABLE')
          target.used=true
          return {sessionId:target.room}
        }
        ws.sessionIds.push(id)
        return {sessionId:id}
      },
      async list(){return {items:[{sessionId:id,id,workspaceId:ws.id}]}},
      async rename({sessionId,title}){if(sessionId===id)session.title=title},
      async resolveAgent(key){
        if(key!==id||!followup) return unavailable()
        return {agent:{...agent,followup:enqueue}}
      },
      async prompt(req,signal){
        signal?.throwIfAborted()
        if(req.sessionId!==id||!req.requestId?.startsWith('wake-fresh-'))return unavailable()
        enqueue({id:req.requestId,role:'user',content:req.content,source:{kind:'fish-wake',rpcId:req.requestId}})
      }
    },
    tools:{register(t){
      if(registry.has(t.name)) throw Error('Duplicate tool '+t.name)
      registry.set(t.name,t)
      return ()=>registry.delete(t.name)
    }},
    connection:{admit:()=>({rejection:401})},
    webServer:{register:r=>bind(routes,r)}
  }
  const plugin=apply(ctx,{root})
  async function close(){
    try{for(const d of disposers.reverse()) if(typeof d==='function') await d()}
    finally{await plugin.dispose()}
  }
  try{
    const deadline=Date.now()+12000
    while(![...routes].some(r=>r.path==='/dsh-fish/state')){
      if(Date.now()>deadline) throw Error('PLUGIN_BOOT_FAILED')
      await wait(20)
    }
    if(readHome().sessionId!==id||!registry.has('growth_commit')) throw Error('HOME_UNAVAILABLE')
    bindRoom?.(id)
    await events.emit('agent/created',{agent})

    const visible=async()=>{
      if(!guards.size||!limits.size)return []
      const {config}=await loadConfig(root)
      const allow=new Set(herToolsVisibleNow(config))
      return scope.getAll().filter(t=>allow.has(t.name))
    }
    return {close,version:VERSION,registry,routes,visible,serial,room:()=>id,
      access(meta,claim=false){
        const home=readHome()
        if(id!==home.sessionId)throw Error('ROOM_CHANGED')
        return binding.check(meta,home,claim)
      },
      async transfer(code,run){
        return serial(async()=>{
          if(turnOpen)return false
          const room=binding.prepare(code,readHome())
          if(!room)return false
          try{await rotating.run({room},run)}
          finally{await activate()}
          return true
        })
      },
      // 只接受受信宿主的回合通知。绝不允许 MCP 工具参数冒充真人消息。
      async sessionEvent(sessionId,event){
        if(sessionId!==id) throw Error('SESSION_MISMATCH')
        if(event.type==='turn/start'){turnOpen=true;currentEvents.clear()}
        const index=Number.isSafeInteger(event.seq)?event.seq:seq
        seq=Math.max(seq,index+1)
        const entry={...event,seq:index}
        currentEvents.set(index,entry)
        if(currentEvents.size>512)currentEvents.delete(currentEvents.keys().next().value)
        try{await events.emit('session/event',session,entry)}
        finally{if(event.type==='turn/end'){turnOpen=false;currentEvents.clear()}}
      },
      async scheduledWake(sessionId){
        if(sessionId!==id)throw Error('SESSION_MISMATCH')
        if(turnOpen||!followup)return {ok:false,why:turnOpen?'TURN_BUSY':'HOST_PROMPT_UNAVAILABLE'}
        return wakeNow(ctx,{root,sessionId:id,herDir,wsId:ws.id})
      },
      async wake(sessionId,opts){
        if(sessionId!==id)throw Error('SESSION_MISMATCH')
        return deliverWake(ctx,ctx.sessionController,id,opts)
      },
      async assemble(){
        async function render(group){
          const result=[]
          for(const s of [...group].sort((a,b)=>a.order-b.order)){
            const text=typeof s.text==='function'?await s.text():s.text
            if(text)result.push({...s,text})
          }
          return result
        }
        const frame={sections:await render(sections),contexts:await render(contexts)}
        return events.around('system-prompt/assemble',frame,()=>frame,{agent,session})
      },
      async identityFrame(turn){
        // Keep upstream turnSlot for repeat reads in one verified host turn.
        if(!turnOpen&&(!turn||turn!==frameTurn))forgetTurnIdentity(id)
        frameTurn=turn
        return this.assemble()
      },
      async prompt(){
        const frame=await this.identityFrame()
        return [...frame.sections,...frame.contexts].map(s=>s.text).join('\n\n')
      },
      async execute(name,args){
        const t=(await visible()).find(t=>t.name===name)
        if(!t) throw Error('TOOL_UNAVAILABLE')
        const exec={callId:randomUUID(),name,args,arguments:args,sessionId:id,session,agent}
        try{
          for(const guard of guards){
            const reason=guard(exec)
            if(reason!==undefined)return {value:{ok:false},content:[{type:'text',text:String(reason)}]}
          }
          const value=await events.around('tools/pre-execute',exec,()=>t.execute(args,exec))
          if(value?.kind==='deny'){
            await events.emit('tools/result',exec,{isError:true})
            return {value:{ok:false},content:[{type:'text',text:value.reason}]}
          }
          await events.emit('tools/result',exec,{value,ok:value?.ok!==false})
          return {value,content:await t.output?.render?.(args,value)}
        }catch(e){
          await events.emit('tools/result',exec,{isError:true})
          throw e
        }
      }
    }
  }catch(e){await close();throw e}
}








