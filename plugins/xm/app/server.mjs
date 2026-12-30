import {createInterface} from 'node:readline'
import path from 'node:path'
import os from 'node:os'
import {watchDesktop} from './desktop-life.mjs'
import {session} from './mcp.mjs'
const alive=watchDesktop()
const root=path.resolve(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'XM','Preview-1')
const instance=session(root,alive)
const input=createInterface({input:process.stdin,crlfDelay:Infinity})
try{
 for await(const line of input){
  let q
  try{
   q=JSON.parse(line)
   if(q.id==null)continue
   const result=await instance.run(q.method,q.params)
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\n')
  }catch(e){
   const code=e.message==='METHOD'?-32601:-32603
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q?.id??null,error:{code,message:code===-32601?'Unsupported method':'XM request failed'}})+'\n')
  }
 }
}finally{await instance.close()}