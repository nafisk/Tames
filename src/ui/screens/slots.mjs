import {decision} from '../decision.mjs'
import {textField} from '../field.mjs'
import {menu} from '../menu.mjs'
import {portableMenu} from './portable.mjs'
import {slotRecoveryMenu} from './recovery.mjs'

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

export function slotsMenu(play, options) {
  return openSlots(play, options, false)
}

// Only injected private pages can request the four-slot service.
export function candidateSlotsMenu(play, options) {
  return openSlots(play, options, true)
}

function choices(screen,model,cancel,select) {
  const page=menu(screen,model,{select})
  const handle=page.handle
  page.handle=command=>command?.type==='cancel'?cancel():handle(command)
  return page
}

function startFresh({slots,preReset},run,cancel,position) {
  const title='Start fresh?'
  const reset=options=>run({action:'reset',confirmed:'reset',...options})
  const kept='Restarting keeps your in-game saves. Your '+position+' position '
  if (!preReset) return decision({title,label:'Start fresh',cancel,accept:()=>reset(),
    consequence:kept+'will be saved as Before Start fresh.'})

  const aside=picture(preReset)
  const warning=kept+'replaces the backup from '+time(preReset)+'. '
  const free=slots.flatMap((slot,i)=>slot===null || (slot.ref===null && !slot.locked) ? [i+1] : [])
  if (!free.length) {
    const manage=slots.every(slot=>slot.locked)
      ? 'All four slots are locked. To make room, cancel and open Save slots in Pause. Pick a slot to unlock.'
      : 'All four slots are full. To make room, cancel and open Save slots in Pause. Choose Delete on an unlocked slot.'
    return decision({title,aside,label:'Replace backup only',cancel,
      consequence:warning+manage+' Replacing the backup keeps all slots and Undo Load.',
      accept:()=>reset({replaceBackup:true})})
  }
  function choose() {
    return choices('restart',{title,aside,consequence:warning+'Choose an empty slot to keep a copy.',
      items:[{id:'cancel',label:'Cancel'},...free.map(id=>({id,label:'Copy to Slot '+id})),
        {id:'replace',label:'Replace backup only'}],
      hint:'Enter Choose    Esc Cancel'},cancel,({id})=>{
        if (id==='cancel') return cancel()
        if (id==='replace') return decision({title,aside,label:'Replace backup only',cancel:choose,
          consequence:warning+'No copy will be kept. Slots and Undo Load stay intact.',
          accept:()=>reset({replaceBackup:true})})
        return decision({title,aside,label:'Copy and start fresh',cancel:choose,
          consequence:warning+'Copy that backup to Slot '+id+' first.',accept:()=>reset({copyTo:id})})
      })
  }
  return choose()
}

function confirmUndo(slot,id,run,cancel) {
  return decision({title:'Undo Load',aside:picture(slot),
    consequence:id==='undo'?'Return to '+time(slot)+' and clear Undo Load.':
      'Give up the option to return to '+time(slot)+'. Your current position stays intact.',
    label:id==='undo'?'Undo Load':'Dismiss undo',cancel,accept:()=>run({action:id,confirmed:id})})
}

function backupMenu(target,slot,run,cancel) {
  const undo=target==='undo', subtitle=time(slot), aside=picture(slot)
  const title=undo?'Undo Load':'Before Start fresh'
  const items=undo ? [{id:'undo',label:'Undo Load'},{id:'dismiss',label:'Dismiss undo'}]
    : [{id:'restore',label:'Restore'},{id:'dismiss-reset',label:'Dismiss'}]
  function choose() {
    return choices(target,{title,subtitle,aside,items,
      footer:[{key:'Enter',label:'Review'},{key:'Esc',label:'Back'}]},cancel,({id,label})=>{
      if (undo) return confirmUndo(slot,id,run,choose)
      return decision({title,label,aside,cancel:choose,accept:()=>run({action:id,confirmed:id}),
        consequence:id==='restore'
          ? 'Restore the position, in-game saves and clock from '+subtitle+'. This uses the backup. Undo Load is unchanged.'
          : 'Dismiss only the backup from '+subtitle+'. Your current position, slots and Undo Load stay intact.'})
    })
  }
  return choose()
}

function confirmLoad(slot,run,cancel,automatic) {
  const {number}=slot
  const source=label(slot)+(slot.capturedAt==null?'':' · '+time(slot))
  return decision({title:'Load Slot '+number+'?',label:'Load',aside:picture(slot),cancel,
    consequence:source+'. '+(automatic
      ? 'Undo Load keeps the position you leave and replaces the previous undo.'
      : 'Make this your automatic position. The slot and Undo Load stay intact.'),
    accept:()=>run({action:'load',number,confirmed:'load'})})
}

export function libraryPositionMenu(state,target,run,cancel) {
  if (target==='reset') {
    if (!state.automatic || state.preReset?.incompatible) return cancel()
    return startFresh(state,run,cancel,'automatic')
  }
  const backup=target==='undo' || target==='preReset'
  const slot=backup ? state[target] : Number.isInteger(target) && state.slots[target-1]
  if (!slot?.ref || slot.damaged || slot.incompatible) return cancel()
  if (backup) return backupMenu(target,slot,run,cancel)
  return confirmLoad({...slot,number:target},run,cancel,state.automatic)
}

async function openSlots(play,{selected,warning,pathField,recover,restart}={},candidate) {
  const {support}=play
  if (!support.enabled) return menu('slots',{title:'Save slots',description:support.reason,
    items:[{id:'pause',label:'Back'}]},{back:'pause'})
  const state=await play.slots({action:'read'})
  const refresh=warning=>openSlots(play,{selected,pathField,recover,warning},candidate)
  const back=()=>refresh()
  if (candidate && state.status==='uncertain') return interrupted()
  if (state.status!=='ready' || candidate && (!state.stamp || !Number.isSafeInteger(state.revision) ||
      state.slots?.length !== 4 || restart && (!state.automatic?.ref || state.preReset?.incompatible)))
    return menu('slots',{title:'Save slots',warning:'Could not verify the save list.',
      items:[{id:candidate && restart?'restart':'slots',label:'Retry'},{id:'pause',label:'Back'}]},{back:'pause'})
  function interrupted(review,message='Save unconfirmed. The game stays paused.') {
    const page=menu('slot-retry',{title:'Check save',warning:message,failed:true,
      items:[{id:'retry',label:'Retry'},...(candidate?[]:[{id:'copy',label:'Copy files'}]),
        {id:'exit',label:'Exit without saving'}],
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
    const result=await play.slots({...request,revision:state.revision,...(candidate && {stamp:state.stamp})})
    if (result.status==='uncertain') return interrupted(review)
    if (candidate && result.status==='completed' && (restart || selected==='preReset')) return {kind:'pause'}
    if (result.verified && review) return review(result)
    const message=({unavailable:'Could not verify this change. Previous progress kept.',
      stale:'Saves changed. Review the current list.',locked:'Unlock this slot first.',
      copied:'Copy saved and verified.'})[result.status]
    selected=request.number ?? selected
    return refresh(message)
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
    if (candidate) messages.unlock='Unlock this slot. Replacing or deleting it still needs confirmation.'
    return menu('slot',{title:label(slot),subtitle:time(slot),aside:picture(slot),items,
      ...(slot.requiresUpgrade && {warning:'Loading keeps the original slot and opens a compatible copy.'}),
      hint:'Enter Choose    Esc Back'},{
      back:'slots',select({id:action}){
        if (candidate && action==='load') return confirmLoad(slot,run,back,true)
        if (action==='rename') return nameField(slot,name=>run({action,number,name}),back)
        if (messages[action]) return decision({title:label(slot),aside:picture(slot),
          consequence:'Slot '+number+' · '+time(slot)+'. '+messages[action],
          label:items.find(row=>row.id===action).label,accept:()=>run({action,number,confirmed:action}),cancel:back})
        return run({action,number})
      }})
  }
  if (candidate && restart) return startFresh(state,run,()=>({kind:'pause'}),'paused')
  if (candidate && state.slots.every(slot=>slot.ref))
    warning??=state.slots.every(slot=>slot.locked)
      ? 'All four slots are locked. Open a slot and select Unlock before Replace or Delete.'
      : 'All four slots are full. Open an unlocked slot and select Replace or Delete.'
  const items=state.slots.map(slot=>({id:slot.number,label:label(slot),slot,
    action:slot.damaged?'Recover':slot.incompatible?'Unavailable':!slot.ref?'Empty':slot.locked?'Locked':'Saved'}))
  items.push({id:'auto',label:'Automatic progress',action:'View',slot:state.automatic})
  if (state.undo) {
    items.push({id:'undo',label:'Undo Load',slot:state.undo})
    if (!state.undo.incompatible) items.push({id:'dismiss',label:'Dismiss undo'})
  }
  if (candidate && state.preReset) items.push({id:'preReset',label:'Before Start fresh',slot:state.preReset})
  if (!candidate) items.push({id:'portable',label:'Portable saves'})
  return menu('slots',{title:'Save slots',warning,items,selected:items.findIndex(item=>item.id===selected),
    hint:'Enter Choose    Esc Back'},{
    back:'pause',decorate:({slot})=>({aside:picture(slot),
      subtitle:slot?.damaged || slot?.incompatible ? (slot.locked?'Locked':undefined) : slot?.ref?time(slot):undefined}),
    select({id,slot}){
      selected=id
      if (candidate && slot?.damaged) {
        if (!recover) return refresh('This slot needs repair. Keep it until recovery is available.')
        const actions=recover({number:id,ref:slot.ref,revision:state.revision})
        return slotRecoveryMenu({slot,actions,pathField,refresh})
      }
      if (slot?.incompatible)
        return refresh('Open this position in its original build. No saves were changed.')
      if (id==='preReset') return backupMenu(id,slot,run,()=>({kind:'slots'}))
      if (id==='auto') return menu('automatic',{title:'Automatic progress',aside:picture(slot),
        description:slot?'Saved '+time(slot)+'. Updated during play and on detach.':'No automatic save yet.',
        items:[{id:'slots',label:'Back'}]},{back:'slots'})
      if (id==='portable') return portableMenu({play,state,run,back,pathField})
      if (id==='undo' || id==='dismiss') return confirmUndo(state.undo,id,run,back)
      return slot.ref?actions(slot):nameField(slot,name=>run({action:'save',number:id,name}),back)
    }})
}
