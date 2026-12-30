window.__DSH_BASE_PATH__='/'
;(async()=>{
 const waiting=new Map()
 let id=0, ticket='',ready=false,started=false
 function send(method,params){parent.postMessage({jsonrpc:'2.0',method,params},'*')}
 function call(method,params){
   return new Promise((resolve,reject)=>{
     const n=++id
     const timeout=setTimeout(()=>{waiting.delete(n);reject(Error('宿主响应超时'))},30000)
     waiting.set(n,{resolve,reject,timeout})
     parent.postMessage({jsonrpc:'2.0',method,params,id:n},'*')
   })
 }
 const label=document.getElementById('room')
 function start(){
   if(!ready||!ticket||started)return
   started=true
   window.fetch=async(url,init={})=>{
     const method=init.method||'GET'
     if(typeof url!=='string'||!url.startsWith('/dsh-fish/'))throw Error('仅限本地观测台')
     const response=await call('tools/call',{name:method==='POST'?'xm_save':'xm_read',arguments:{ticket,route:url,...(method==='POST'?{body:JSON.parse(init.body)}:{})}})
     const result=response._meta?.xm
     if(!result)throw Error('当前宿主未返回面板数据，请重新打开 XM。')
     return new Response(JSON.stringify(result.body),{status:result.status,headers:{'Content-Type':'application/json'}})
   }
   window.renderXM()
   if(window.ResizeObserver)new ResizeObserver(()=>send('ui/notifications/size-changed',{height:Math.min(900,Math.max(520,document.body.scrollHeight))})).observe(document.body)
 }
 window.addEventListener('message',e=>{
   if(e.source!==parent||e.data?.jsonrpc!=='2.0')return
   const msg=e.data
   if(msg.method==='ui/notifications/tool-result'&&msg.params?._meta?.ticket){
     ticket=msg.params._meta.ticket;start()
   }
   if(msg.method==='ui/resource-teardown'){ticket='';parent.postMessage({jsonrpc:'2.0',id:msg.id,result:{}},'*');return}
   const item=waiting.get(msg.id)
   if(!msg.method&&item){
     clearTimeout(item.timeout);waiting.delete(msg.id)
     if(msg.error)item.reject(Error(msg.error.message));else item.resolve(msg.result)
   }
 })
 try{
   await call('ui/initialize',{appInfo:{name:'XM',version:'0.1.0'},appCapabilities:{},protocolVersion:'2026-01-26'})
   send('ui/notifications/initialized',{});ready=true;start()
   setTimeout(()=>{if(!started)label.textContent='未收到 XM 的界面凭证，请从专属聊天重新打开。'},12000)
 }catch{label.textContent='当前宿主未完成 MCP Apps 界面初始化。'}
})()