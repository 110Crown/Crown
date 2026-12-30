import {watchDesktop} from './desktop-life.mjs'
import {createInterface} from 'node:readline'
import {questions} from './questions.mjs'
import {service} from './service.mjs'
if(process.argv.length!==2)throw Error('INVALID_LAUNCH')
const alive=watchDesktop()
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n')
const forms=questions(send)
const rpc=service(alive,send,forms)
const input=createInterface({input:process.stdin,crlfDelay:Infinity})
let queue=Promise.resolve()
try{
  for await(const line of input){
    let q
    try{q=JSON.parse(line)}catch{send({id:null,error:{code:-32700,message:'Parse error'}});continue}
    if(forms.receive(q)||q?.jsonrpc!=='2.0'||typeof q.method!=='string'||q.id===undefined)continue
    queue=queue.then(async()=>{
      alive()
      if(q.method==='initialize')forms.configure(q.params)
      const response=await rpc.handle(q)
      alive()
      send(response)
    }).catch(e=>send({id:q.id,error:{code:-32603,message:['XM_NOT_BOUND','XM_INVALID_ROOM','XM_UNSAFE_CONFIG'].includes(e.message)?e.message:'XM request failed'}}))
  }
}finally{forms.close();await queue;await rpc.close()}
