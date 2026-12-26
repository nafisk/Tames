import {textField} from './field.mjs'
import {menu} from './menu.mjs'
import {decision} from './decision.mjs'

export function leaveDecision(accept,cancel) {
  return decision({title:'Leave without saving?',label:'Leave without saving',
    consequence:'This emulator cannot save checkpoints. Leaving loses this session.',accept,cancel})
}

const choices = [
  {id:'resume',label:'Resume'},
  {id:'slots',label:'Save slots'},
  {id:'settings',label:'Settings'},
  {id:'library',label:'Library'},
  {id:'detach',label:'Save & detach'}
]

export function pauseMenu({title,frame,legacy,focus,warning,snapshots=true}) {
  let field,list
  const available=snapshots?choices:[
    {id:'resume',label:'Resume'}, {id:'library',label:'Library'},
    {id:'leave',label:'Leave without saving'}
  ]
  function filter() {
    const query=field?.value.trim().toLowerCase()
    const items=available.filter(item=>!query || item.label.toLowerCase().includes(query))
    list=menu('pause',{title:'Paused',subtitle:title,items,playing:true,warning,
      aside:frame && {art:'frame',frame,label:title},
      description:!items.length?'No matching actions':!snapshots?
        'This emulator cannot save checkpoints. Detach, save slots and undo are unavailable.':legacy?
        'Holds depend on key repeat. Release after 150 ms. Settings offers a speed toggle.':undefined,
      hint:field?'↑ ↓ Move    Enter Choose    Esc Clear search':'↑ ↓ Move    Enter Choose    / Search    Esc Close menu',
      shortHint:field?'Esc Clear search':'/ Search    Esc Close menu'})
  }
  filter()
  function handle(command) {
    if (!command) return
    if (field && command.type==='cancel') { field=undefined; filter(); return {kind:'paint'} }
    if (field && !['return','up','down','pageup','pagedown'].includes(command.key?.name) &&
        field.handle(command)!==undefined) {
      filter()
      return {kind:'paint'}
    }
    if (!field && command.type==='ui' && command.key.name==='/' && !command.key.ctrl && !command.key.meta) {
      field=textField('',128)
      focus.push('field')
      return {kind:'paint'}
    }
    const intent=list.handle(command)
    if (field && intent && !['paint','resume'].includes(intent.kind)) {
      focus.back()
      field=undefined
      filter()
    }
    if (intent?.kind==='leave') return leaveDecision(()=>({kind:'leave'}),()=>({kind:'pause'}))
    return intent
  }
  return {screen:'pause',handle,painted:result=>list.painted(result),
    get owner(){return field?'field':'pause'},get model(){return {...list.model,field:field?.cursor}}}
}
