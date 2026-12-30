window.__ModuleLoader__={load({id,factory}){
  if(id!=='@ssamurias/dsh-fish')throw Error('Unexpected module')
  const plugin=factory(name=>{
    if(name==='react')return window.React
    throw Error('Missing host module '+name)
  })
  const slots=new Map()
  plugin.apply({
    effect:start=>start(),
    slots:{inject:(_name,start)=>start(),register:({name},component)=>slots.set(name,component)}
  })
  const h=React.createElement
  ReactDOM.createRoot(document.getElementById('settings')).render(h(slots.get('settings.section')))
  document.getElementById('room').textContent='XM · 独立预览　仅开放本地设置，网络、发帖和档案管理受限。'
}}