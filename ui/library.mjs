import {home} from '../session.mjs'
import {hideGame} from '../library/activity.mjs'
import {peekCatalog} from '../library/catalog.mjs'
import {browse,favorite,locate,rememberView,views} from '../library/query.mjs'
import {loadPreview,previewTag} from '../library/preview.mjs'
import {inspectBuild} from '../host/probe.mjs'
import {textField} from './field.mjs'
import {menu} from './menu.mjs'
import {picker} from './picker.mjs'
import {reviewAdd} from './import.mjs'

const names = ['Library','Favorites','Recent','A to Z']
const paint = {kind:'paint'}

function time(frame) {
  const minutes = Math.floor(frame.activeMs/60000)
  const when = new Date(frame.capturedAt)
  return 'Saved '+when.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})+
    ' · '+Math.floor(minutes/60)+'h '+minutes%60+'m played'
}

export function findGame(row,root) {
  return picker('locate',{root,back:'library',warning:'Choose the original file for '+row.id+'.',
    async onLocate(path) {
      const result = await locate(root,row.game,path)
      if (result.status==='located') return {kind:'library',selected:row.key}
      if (result.status!=='mismatch') return {kind:'setup'}
      return menu('mismatch',{title:'Different game',
        description:'This file does not match. Keep the original save and add a separate game?',
        requireDescription:true,items:[{id:'library',label:'Cancel'},{id:'add',label:'Review addition'}]},
        {back:'library',select:item=>item.id==='add'?reviewAdd(path,'"'+path+'"',root):{kind:'library'}})
    }})
}

function remove(row,root) {
  return Object.assign(menu('remove',{title:'Remove from Library',subtitle:row.label,
    consequence:'Hide '+row.id+' from Library and automatic resume. Keep the file and all saves.',
    items:[{id:'library',label:'Cancel'},{id:'remove',label:'Remove'}]},
    {back:'library',async select(item) {
      if (item.id==='remove') await hideGame(root,row.game)
      return {kind:'library'}
    }}),{owner:'confirm'})
}

export async function library(options={}) {
  const {root=home,back='home',inspect=inspectBuild,read=loadPreview,build,
    changed=()=>{},flags={}} = options
  let available=options.available
  if (available===undefined) available=!!options.runner || (await inspect()).status==='ready'
  let catalog=options.catalog ?? peekCatalog(root), view=options.view ?? 'library'
  let field=options.search?textField('',256):undefined
  let list,index,top,count=12,warning=options.warning,preview,token=0,closed=false,loading
  const current=()=>list.rows[index]
  const controller=new AbortController()
  let ready
  function request() {
    const row=current(), mine=++token
    preview=undefined
    // Coalesce motion before reading, and discard a changed generation
    // even when its replacement belongs to the same game.
    ready=(async()=>{
      if (!row) return
      if (loading) await loading
      if (closed || mine!==token) return
      const tag=previewTag(root,row,build)
      let result
      try {
        loading=Promise.resolve(read({root,row,available,build,tag},controller.signal)).catch(()=>null)
        result=await loading
      } finally { loading=undefined }
      if (closed || mine!==token) return
      if (tag!==previewTag(root,row,build)) return request()
      preview=result ?? {action:'Recover'}
      changed()
    })()
    return ready
  }
  function reset(key,previous=0) {
    list=browse(catalog,{view,search:field?.value,pageSize:count,previousIndex:previous})
    const match=list.rows.findIndex(row=>row.key===key)
    index=match>=0?match:list.index
    // First paint knows the actual row capacity. Keep the saved scroll
    // until then, even if the default page estimate is smaller.
    top=catalog.views[view]?.selected===current()?.key ? catalog.views[view]?.scroll ?? 0 : list.scroll
    request()
  }
  reset(options.selected)
  async function remember() {
    if (!current()) return
    try { catalog=await rememberView(root,view,current().key,top) }
    catch { warning='Selection could not be saved.' }
  }
  async function select() {
    const row=current(), mine=token
    if (!row) return
    await ready
    if (mine!==token || closed || !preview) return
    const {action}=preview
    await remember()
    if (mine!==token || closed) return
    if (action==='Locate') return findGame(row,root)
    if (action==='Check setup') return {kind:'setup'}
    if (action==='Recover') return {kind:'recovery',entry:row}
    // Bind to the complete ID even if a prefix changes after this paint.
    return {kind:'play',id:row.game.system+':'+row.game.digest,flags}
  }
  async function handle(command) {
    if (!command || closed) return
    const row=current()
    if (command.type==='cancel') {
      if (field) { field=undefined; reset(row?.key); return paint }
      await remember()
      return {kind:back}
    }
    const key=command.key ?? {}
    const name=key.name
    if (field && !['return','up','down','pageup','pagedown'].includes(name) && field.handle(command)!==undefined) {
      reset(row?.key)
      return paint
    }
    if (command.type!=='ui' || key.ctrl || key.meta) return
    const last=list.rows.length-1
    const move={up:index-1,down:index+1,pageup:index-count,pagedown:index+count,home:0,end:last}
    if (last>=0 && Object.hasOwn(move,name)) {
      const next=Math.min(last,Math.max(0,move[name]))
      if (index!==next) { index=next; request() }
      return paint
    }
    if (command.repeated) return
    if (name==='return') return select()
    if (field) return
    if (name==='/') { field=textField('',256); return paint }
    if (['left','right','tab'].includes(name)) {
      await remember()
      view=views[(views.indexOf(view)+(name==='left'||key.shift?-1:1)+views.length)%views.length]
      reset()
      return paint
    }
    if (name==='a') { await remember(); return {kind:'add'} }
    if (name==='t' && !row) return {kind:'demo',demo:'stripe-v1',flags}
    if (!row) return
    if (name==='delete' || name==='r') { await remember(); return remove(row,root) }
    if (name==='f' || name==='*') {
      try {
        catalog=await favorite(root,row.game,!row.favorite)
        reset(row.key,index)
        await remember()
      } catch { warning='Could not update favorites. Reopen Library.' }
      return paint
    }
  }
  function model() {
    const row=current(), frame=preview?.frame
    const summary=frame?time(frame):preview?.action==='Play'?'Ready to play':undefined
    const hint=field?'↑ ↓ Move    Enter Choose    Esc Clear search':
      row?'← → View    / Search    F Star    A Add    R Remove    Enter Choose    Esc Back':
        '← → View    A Add games    T Try demo    Esc Back'
    const radius=Math.max(64,options.pane?.rows ?? 0,count)
    const start=Math.max(0,index-radius)
    const items=list.rows.slice(start,index+radius+1).map((entry,i)=>({
      label:(entry.favorite?'★ ':'')+entry.label,
      action:i+start===index?(preview?.action ?? 'Checking'):undefined
    }))
    return {title:names[views.indexOf(view)]+' · '+list.rows.length,warning,
      subtitle:row?row.id:field?'No matching games':'A Add games    T Try demo',
      description:summary,field:field?.cursor,items,itemOffset:start,total:list.rows.length,
      selected:index,top,hint,shortHint:field?'Esc Clear search':'Tab View   / Search   F Star   A Add   R Remove   Esc Back',
      aside:frame?{art:'frame',frame,label:row.label}:summary?{art:'cartridge',label:row.label}:undefined}
  }
  return {screen:'library',handle,remember,get model(){return model()},get ready(){return ready},
    get owner(){return field?'field':'menu'},get view(){return view},get selected(){return current()?.key},
    painted(result) {
      if (result.visible && result.accepts) { top=result.top; count=Math.max(1,result.count) }
    },
    close(){closed=true;controller.abort()}
  }
}
