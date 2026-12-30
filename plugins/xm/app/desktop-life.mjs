import {spawnSync} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
export function desktopChain(rows,parent){
  const bin=rows?.[0]?.ExecutablePath
  if(!bin||rows[0].ProcessId!==parent||!/^C:\\Program Files\\WindowsApps\\OpenAI\.Codex_[\d.]+_x64__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i.test(bin))return []
  const gui=bin.replace(/resources\\codex\.exe$/i,'ChatGPT.exe')
  const ids=[parent]
  for(const row of rows.slice(1)){
    if(row.ExecutablePath?.toLowerCase()!==gui.toLowerCase()||row.ProcessId!==rows[ids.length-1].ParentProcessId)break
    ids.push(row.ProcessId)
  }
  return ids.length>1?ids:[]
}
export function watchDesktop(){
  const query='$n='+process.ppid+'; $rows=for($i=0;$i -lt 4;$i++){ $p=Get-CimInstance Win32_Process -Filter "ProcessId=$n"; if(!$p){break}; $p|Select-Object ProcessId,ParentProcessId,ExecutablePath; $n=$p.ParentProcessId }; ConvertTo-Json -Compress -InputObject @($rows)'
  const r=spawnSync(path.win32.join('C:\\Windows\\System32','WindowsPowerShell\\v1.0\\powershell.exe'),['-NoProfile','-NonInteractive','-Command',query],{encoding:'utf8',windowsHide:true,timeout:6000})
  let ids=[]
  try{if(r.status===0)ids=desktopChain(JSON.parse(r.stdout),process.ppid)}catch{}
  if(!ids.length)throw Error('XM_HOST_REQUIRED')
  return stopOnDisconnect(ids,null)
}

// Shared with isolated child-process lifecycle tests. This never grants room access.
export function stopOnDisconnect(ids,file){
  const run=randomUUID()
  let reason='EXIT'
  const record=event=>{
    if(!file)return
    try{
      const row={run,event,at:Date.now(),pid:process.pid,host:ids.at(-1),parent:ids[0]}
      fs.appendFileSync(file,JSON.stringify(row)+'\n',{mode:0o600})
    }catch{} // Logging can never delay shutdown with retries.
  }
  const stop=why=>{reason=why;process.exit(1)}
  if(ids.length<2)stop('INVALID_HOST')
  process.once('exit',()=>record(reason))
  for(const e of ['end','error','close'])process.stdin.once(e,()=>stop('CONNECTION_LOST'))
  const check=()=>{
    if(process.stdin.destroyed||process.stdin.readableEnded)stop('CONNECTION_LOST')
    try{for(const id of ids)process.kill(id,0)}catch{stop('HOST_EXIT')}
    return true
  }
  check()
  record('CONNECTED')
  setInterval(check,400).unref()
  return check
}
