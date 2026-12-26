import {pastedPath} from '../src/data/library/import.mjs'
import {textField} from './field.mjs'
import {menu} from './menu.mjs'

export function decision({title,consequence,label,accept,cancel,aside}) {
  let pending
  const page=menu('confirm',{title,consequence,aside,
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

export function pathField({title,description,initial='',submit,cancel}) {
  const field=textField(initial)
  let warning,busy=false
  async function handle(command) {
    if (busy || !command) return
    if (command.type==='cancel') return cancel()
    if (command.type==='ui' && command.key.name==='return' && !command.repeated) {
      busy=true
      try { return await submit(pastedPath(field.value),field.value) }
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
    return {title,description,warning,field:field.cursor,items:[{label:'Continue'}],
      hint:'Enter Continue    Ctrl+U Clear    Esc Cancel'}
  }}
}
