import {textField} from './field.mjs'
import {menu} from './menu.mjs'

const choices = [
  {id:'resume',label:'Resume'},
  {id:'slots',label:'Save slots'},
  {id:'settings',label:'Settings'},
  {id:'library',label:'Library'},
  {id:'detach',label:'Save & detach'}
]

export function pauseMenu({title,frame,legacy,focus,warning}) {
  let field,list
  function filter() {
    const query=field?.value.trim().toLowerCase()
    const items=choices.filter(item=>!query || item.label.toLowerCase().includes(query))
    list=menu('pause',{title:'Paused',subtitle:title,items,playing:true,warning,
      aside:frame && {art:'frame',frame,label:title},
      description:!items.length?'No matching actions':legacy?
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
    return intent
  }
  return {screen:'pause',handle,painted:result=>list.painted(result),
    get owner(){return field?'field':'pause'},get model(){return {...list.model,field:field?.cursor}}}
}
