import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes,randomUUID} from 'node:crypto'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const valid=v=>typeof v==='string'&&v.trim()&&v.length<=1024
// Only correlate calls inside an already private single-user transport.
// No raw host identifiers or conversation text on disk.
export function bindRooms(root,now=Date.now,desktop=false,desktopPin){
  const record=path.join(root,'chatgpt-binding.json')
  const legacy=path.join(root,'chatgpt-session.sha256')
  function save(data,initial=false){
    const tmp=record+'.'+randomUUID()
    fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true})
    if(initial){
      // Publish a complete record without replacing a concurrent winner.
      try{fs.linkSync(tmp,record)}
      catch(e){if(e.code!=='EEXIST')throw e}
      finally{fs.unlinkSync(tmp)}
    }else fs.renameSync(tmp,record)
    return data
  }
  function read(home){
    if(!fs.existsSync(record))return null
    const state=JSON.parse(fs.readFileSync(record,'utf8'))
    if(!state?.room||!state.owner||!state.active||!Array.isArray(state.requests))throw Error('INVALID_BINDING')
    if(state.room===home.sessionId)return state
    // A restart can occur between the upstream home commit and local binding commit.
    const next=state.next
    if(next&&next.room===home.sessionId&&home.rotatedFrom===state.room&&home.rotatedTo===next.room)
      return save({owner:state.owner,active:next.target,room:next.room,requests:[]})
    throw Error('ROOM_BINDING_MISMATCH')
  }
  return {
    check(meta,home,claim=false){
      if(desktop){
        const thread=meta?.threadId
        if(!valid(thread)||!home.sessionId||fs.existsSync(legacy))return {ok:false}
        const target=hash(['desktop-thread-v1',thread])
        let state=read(home)
        if(desktopPin!==undefined&&desktopPin!==target)return {ok:false}
        if(!state&&claim&&(desktopPin===target||desktop==='test')){
          save({room:home.sessionId,owner:'desktop-v1',active:target,requests:[]},true)
          state=read(home)
        }
        return {ok:state?.owner==='desktop-v1'&&state.active===target}
      }
      const subject=meta?.['openai/subject'],session=meta?.['openai/session'],org=meta?.['openai/organization']??''
      if(!valid(subject)||!valid(session)||(org!==''&&!valid(org))||!home.sessionId)return {ok:false}
      const owner=hash([subject,org]),target=hash([owner,session])
      const state=read(home)
      if(!state){
        if(fs.existsSync(legacy)&&fs.readFileSync(legacy,'utf8')!==hash([subject,session]))return {ok:false}
        save({owner,active:target,room:home.sessionId,requests:[]},true)
        const bound=read(home)
        return {ok:bound?.owner===owner&&bound.active===target}
      }
      if(state.owner!==owner)return {ok:false}
      if(state.active===target)return {ok:true}
      const requests=state.requests.filter(x=>x.expires>now())
      let item=requests.find(x=>x.target===target)
      if(!item){
        const code=randomBytes(6).toString('hex')
        item={target,code,expires:now()+600000}
        save({...state,requests:[...requests.slice(-7),item]})
      }
      return {ok:false,code:item.code}
    },
    prepare(code,home){
      if(desktop)return null
      const state=read(home)
      const match=state?.requests.find(x=>x.code===code&&x.expires>now())
      if(!match)return null
      const next={room:randomUUID(),target:match.target}
      save({...state,next})
      return next.room
    },
    commit:read
  }
}
