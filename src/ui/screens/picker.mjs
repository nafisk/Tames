import {menu} from '../menu.mjs'
import {textField} from '../field.mjs'

// The typed path takes precedence. Only deliberately entering a folder
// lists it and only Preview reads game contents for a staged import.
export function picker(mode,options={}) {
  const {cwd, value='', launch, back='home', onLocate, list, parent, parse, review} = options
  const adding = mode==='add'
  if (!['open','add','locate'].includes(mode)) throw Error('Unknown picker mode.')
  let directory = cwd, field = textField(value), listing, warning = options.warning, busy
  function browse(path) {
    let items
    try { items=list(path,adding); directory=path }
    catch {
      warning='Cannot list this folder. Enter a readable path.'
      if (listing) return
      items=directory===parent(directory)?[]:[{id:'folder',label:'..',path:parent(directory)}]
    }
    listing=menu(mode,{title:adding?'Add games':mode==='locate'?'Locate game':'Open game',
      items,subtitle:directory,hint:'↑ ↓ Browse    Enter '+(adding?'Preview':'Choose')+'    Ctrl+U Clear    Esc Back',
      shortHint:'Enter Choose   Esc Back'},{select:item=>item})
  }
  browse(directory)
  function problem(message) {
    warning=message
    return {kind:'paint'}
  }
  async function choose(item) {
    if (!field.value && !item) return problem('Enter a file path.')
    let path
    try { path=field.value ? parse(field.value,directory) : item.path }
    catch { return problem('Enter a path with matching quotes.') }
    if (!field.value && item.id==='folder') {
      warning=undefined
      browse(path)
      return {kind:'paint'}
    }
    // The paste parser treats a quoted path literally, including Finder
    // escapes and trailing spaces. Keep that form for Retry and Edit path.
    if (!field.value) field=textField('"'+path+'"')
    try {
      if (adding) return review(path,field.value)
      if (mode==='locate') return await onLocate(path)
      const result = await launch({kind:'open',path,flags:options.flags ?? {}})
      if (result.screen==='open') return problem(result.message)
      return result
    } catch {
      return problem(adding?'Check the file or folder and library, then retry.':
        'Choose a readable, uncompressed .gba file up to 32 MiB.')
    }
  }
  function handle(command) {
    if (busy || !command) return
    if (command.type==='cancel') return {kind:back}
    if (command.type==='ui' && !command.key.ctrl && !command.key.meta) {
      const {name}=command.key
      if (name==='return' && !command.repeated) {
        busy=choose(listing.handle(command)).finally(()=>{busy=undefined})
        return busy
      }
      if (['up','down','pageup','pagedown'].includes(name)) {
        field=textField()
        warning=undefined
        return listing.handle(command)
      }
    }
    const edited=field.handle(command)
    if (edited===undefined) return
    warning=edited?undefined:'Enter one path without control characters.'
    return {kind:'paint'}
  }
  return {screen:mode,owner:'field',handle,painted:result=>listing.painted(result),
    get value(){return field.value},
    get model(){
      const page=listing.model
      return {...page,warning,field:field.cursor,
        ...(field.value && {items:[{label:adding?'Preview this path':mode==='locate'?'Check this game':'Open this game'}],
          selected:0,top:0})}
    }}
}
