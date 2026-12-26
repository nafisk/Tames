import {capability} from '../../systems/adapter.mjs'
import {decision} from '../decision.mjs'
import {textField} from '../field.mjs'
import {menu} from '../menu.mjs'
import {portableMenu} from './portable.mjs'

const label=slot=>'Slot '+slot.number+(slot.name?' · '+slot.name:'')
const time=slot=>new Date(slot.capturedAt).toLocaleString()
function picture(slot) {
  if (!slot?.frame) return
  const {width,height,frame}=slot
  return {art:'frame',label:time(slot),frame:{width,height,id:slot.ref.hash,
    pixels:new Uint32Array(Uint8Array.from(frame).buffer,0,width*height)}}
}

function nameField(slot,save,back) {
  const field=textField(slot.name,128)
  let warning
  return {screen:'slot-name',owner:'field',get model(){
    return {title:'Name slot '+slot.number,field:field.cursor,warning,items:[{label:'Save name'}],
      hint:'Enter Save    Ctrl+U Clear    Esc Cancel'}
  },handle(command){
    if (command?.type==='cancel') return back()
    if (command?.type==='ui' && command.key.name==='return' && !command.repeated) {
      if (Buffer.byteLength(field.value)<=128) return save(field.value)
      warning='Name exceeds 128 bytes.'
    } else warning=field.handle(command)===false?'Enter a shorter name.':undefined
    return {kind:'paint'}
  }}
}

export async function slotsMenu(play,{selected,warning,pathField}={}) {
  const support=capability(play.info,'slots')
  if (!support.enabled) return menu('slots',{title:'Save slots',description:support.reason,
    items:[{id:'pause',label:'Back'}]},{back:'pause'})
  const state=await play.slots({action:'read'})
  if (state.status!=='ready') return menu('slots',{title:'Save slots',warning:'Could not verify the save list.',
    items:[{id:'slots',label:'Retry'},{id:'pause',label:'Back'}]},{back:'pause'})
  const back=()=>slotsMenu(play,{selected,pathField})
  function interrupted(review,message='Save unconfirmed. The game stays paused.') {
    const page=menu('slot-retry',{title:'Check save',warning:message,failed:true,
      items:[{id:'retry',label:'Retry'},{id:'copy',label:'Copy files'},{id:'exit',label:'Exit without saving'}],
      hint:'Enter Choose    Game paused'},{select:({id})=>{
        if (id==='copy') return pathField({title:'Copy files to a new folder',cancel:()=>interrupted(review),
          async submit(destination) {
            const result=await play.slots({action:'copy',destination})
            return interrupted(review,result.status==='copied'?'Files verified. Playability unknown.':'Copy failed. Try a new folder.')
          }})
        if (id==='exit') return decision({title:'Exit without saving',label:'Exit without saving',
          consequence:'Unsaved play will be lost. Tames will check the interrupted save on the next open.',
          cancel:()=>interrupted(review),accept:async()=>{
            const result=await play.slots({action:'exit',confirmed:'exit'})
            return result.status==='discarded'?{kind:'discarded'}:interrupted(review)
          }})
        return run({action:'retry'},review)
      }})
    const handle=page.handle
    page.handle=command=>command?.type==='cancel'?undefined:handle(command)
    return page
  }
  async function run(request,review) {
    const result=await play.slots({...request,revision:state.revision})
    if (result.status==='uncertain') return interrupted(review)
    if (result.verified && review) return review(result)
    const message=({unavailable:'Could not verify this change. Previous progress kept.',
      stale:'Saves changed. Review the current list.',locked:'Unlock this slot first.',
      copied:'Copy saved and verified.'})[result.status]
    return slotsMenu(play,{pathField,selected:request.number ?? selected,warning:message})
  }
  function actions(slot) {
    const {number,locked}=slot
    const items=[{id:'load',label:'Load'},{id:'rename',label:'Name slot'},
      locked?{id:'unlock',label:'Unlock'}:{id:'lock',label:'Lock'}]
    if (!locked) items.push({id:'replace',label:'Replace'},{id:'delete',label:'Delete'})
    const messages={
      load:'Return to this position. Undo Load keeps the position you leave and replaces the previous undo.',
      replace:'Replace this save with the paused position. The old slot will be lost.',
      delete:'Delete this slot. Automatic progress stays intact.'}
    return menu('slot',{title:label(slot),subtitle:time(slot),aside:picture(slot),items,
      hint:'Enter Choose    Esc Back'},{
      back:'slots',select({id:action}){
        if (action==='rename') return nameField(slot,name=>run({action,number,name}),back)
        if (messages[action]) return decision({title:label(slot),aside:picture(slot),
          consequence:'Slot '+number+' · '+time(slot)+'. '+messages[action],
          label:items.find(row=>row.id===action).label,accept:()=>run({action,number,confirmed:action}),cancel:back})
        return run({action,number})
      }})
  }
  const items=state.slots.map(slot=>({id:slot.number,label:label(slot),slot,
    action:!slot.ref?'Empty':slot.locked?'Locked':'Saved'}))
  items.push({id:'auto',label:'Automatic progress',action:'View',slot:state.automatic})
  if (state.undo) items.push({id:'undo',label:'Undo Load',slot:state.undo},{id:'dismiss',label:'Dismiss undo'})
  items.push({id:'portable',label:'Portable saves'})
  return menu('slots',{title:'Save slots',warning,items,selected:items.findIndex(item=>item.id===selected),
    hint:'Enter Choose    Esc Back'},{
    back:'pause',decorate:({slot})=>({aside:picture(slot),subtitle:slot?.ref?time(slot):undefined}),
    select({id,slot}){
      selected=id
      if (id==='auto') return menu('automatic',{title:'Automatic progress',aside:picture(slot),
        description:slot?'Saved '+time(slot)+'. Updated during play and on detach.':'No automatic save yet.',
        items:[{id:'slots',label:'Back'}]},{back:'slots'})
      if (id==='portable') return portableMenu({play,state,run,back,pathField})
      if (id==='undo' || id==='dismiss') return decision({title:'Undo Load',aside:picture(state.undo),
        consequence:id==='undo'?'Return to '+time(state.undo)+' and clear Undo Load.':
          'Keep playing here and give up the option to return to '+time(state.undo)+'.',
        label:id==='undo'?'Undo Load':'Dismiss undo',cancel:back,accept:()=>run({action:id,confirmed:id})})
      return slot.ref?actions(slot):nameField(slot,name=>run({action:'save',number:id,name}),back)
    }})
}
