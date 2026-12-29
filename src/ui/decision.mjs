import {textField} from './field.mjs'
import {menu} from './menu.mjs'

// A pending read has no action. Unknown results cannot authorize a blank start.
export function libraryDecision(preview) {
  if (!preview) return {label:'Checking…'}
  switch (preview.action) {
    case 'Unavailable': return {label:'Unavailable',verb:'Details',kind:'details'}
    case 'Busy': return {label:'Busy',verb:'Retry',kind:'retry'}
    case 'Locate': return {label:'Locate',verb:'Locate',kind:'locate'}
    case 'Adopt save': return {label:'Adopt save',verb:'Adopt save',kind:'recovery'}
    case 'Resume':
      if (preview.ref && preview.frame) return {label:'Resume',verb:'Resume',kind:'play'}
      break
    case 'Saves': {
      const count = preview.slots?.filter(Boolean).length
      if (count && count <= 4) return {label:'Saves ('+count+')',verb:'Open',kind:'saves'}
      break
    }
    case 'Play': return {label:'Play',verb:'Play',kind:'play'}
  }
  return {label:'Recover',verb:'Recover',kind:'recovery'}
}

export function decision({title,consequence,label,accept,cancel,aside,removal}) {
  let pending
  const page=menu('confirm',{title,consequence,aside,removal,
    items:[{id:'cancel',label:'Cancel'},{id:'accept',label}],hint:'Enter Choose    Esc Cancel'},
    {select:item=>item.id})
  const handle=page.handle
  page.owner='confirm'
  page.handle=command=>{
    if (pending) return pending
    const action=command?.type==='cancel'?'cancel':handle(command)
    if (action!=='accept' && action!=='cancel') return action
    return pending=Promise.resolve().then(action==='accept'?accept:cancel)
  }
  return page
}

export function pathField({title,description,initial='',parse,submit,cancel}) {
  const field=textField(initial)
  let warning,busy=false
  async function handle(command) {
    if (busy || !command) return
    if (command.type==='search') return field.edit(title,()=>{ warning=undefined })
    if (command.type==='cancel') return cancel()
    if (command.type==='ui' && command.key.name==='return' &&
        !command.key.ctrl && !command.key.meta && !command.repeated) {
      busy=true
      try { return await submit(parse(field.value),field.value) }
      catch { warning='Check this path and its permissions. Use a new destination for copies.' }
      finally { busy=false }
    } else {
      const changed=field.handle(command)
      if (changed===undefined) return
      warning=changed?undefined:'Enter one path.'
    }
    return {kind:'paint'}
  }
  return {screen:'path',owner:'field',handle,get model(){
    return {title,description,warning,field:field.cursor,editable:!busy,items:[{label:'Continue'}],
      hint:'Enter Continue    Ctrl+U Clear    Esc Cancel'}
  }}
}
