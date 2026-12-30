import {randomUUID} from 'node:crypto'

// Only a matching MCP form reply can answer the original plugin's question.
export function questions(send){
  let enabled=false,closed=false,pending
  return {
    configure(params){
      const cap=params?.capabilities?.elicitation
      enabled=!!cap&&typeof cap==='object'&&!Array.isArray(cap)&&
        (Object.keys(cap).length===0||!!cap.form)&&
        ['2025-06-18','2025-11-25'].includes(params.protocolVersion)
    },
    receive(msg){
      if(msg?.jsonrpc!=='2.0'||msg.method!==undefined||!pending||msg.id!==pending.id)return false
      pending.done(msg.error?null:msg.result)
      return true
    },
    close(){closed=true;pending?.done(null)},
    async ask({questions,signal}){
      const q=questions?.[0]
      if(!enabled||closed||pending||signal?.aborted||questions?.length!==1||!q?.question)return {answers:[]}
      const choices=[...new Set(q.options.map(o=>o.label))]
      if(!choices.length||choices.some(s=>typeof s!=='string'||!s))return {answers:[]}
      const id=randomUUID()
      const result=await new Promise(resolve=>{
        const cancel=()=>done(null)
        const timer=setTimeout(cancel,120000)
        function done(answer){
          clearTimeout(timer)
          signal?.removeEventListener('abort',cancel)
          pending=undefined
          resolve(answer)
        }
        pending={id,done}
        signal?.addEventListener('abort',cancel,{once:true})
        send({method:'elicitation/create',id,params:{message:q.question,requestedSchema:{
          type:'object',properties:{choice:{type:'string',title:q.header,enum:choices}},required:['choice']
        }}})
      })
      const value=result?.content?.choice
      if(result?.action!=='accept'||!choices.includes(value))return {answers:[]}
      return {answers:[{id:q.id,selected:[value]}]}
    }
  }
}
