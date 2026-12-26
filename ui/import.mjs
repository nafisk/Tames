import {basename} from 'node:path'
import {previewSelection} from '../library/import.mjs'
import {menu} from './menu.mjs'

export function reviewAdd(path,input,root) {
  return review(previewSelection(path,input,root))
}

function review(preview,changed=false) {
  const {counts} = preview
  const summary = counts.new+' new · '+counts.duplicate+' duplicate · '+
    counts.unsupported+' unsupported · '+counts.skipped+' skipped'
  const items = [{id:'edit',label:'Edit path'}]
  if (counts.new) items.push({id:'confirm',label:counts.new===1?'Add 1 game':'Add '+counts.new+' games'})
  for (const item of preview.items) items.push({id:'file',label:basename(item.path),
    action:item.status,reason:item.reason})
  let outcome
  async function edit() {
    await preview.cancel()
    return {kind:'edit',value:preview.input}
  }
  async function commit() {
    try {
      const result = await preview.confirm()
      if (result.status==='changed') return review(result.preview,true)
      if (result.status==='added') return {kind:'library',added:result.count,selected:result.selected}
      return edit()
    } catch {
      return {kind:'edit',value:preview.input,warning:'Could not add these games. Check the path and library.'}
    }
  }
  const page = menu('import',{title:'Add games',items,requireDescription:true,
    warning:changed?'The selection changed. Review the new list before adding.':undefined,
    hint:'↑ ↓ Review    Enter Choose    Esc Cancel'},{
    decorate:item=>({description:item.reason?summary+' · '+item.reason:summary,
      subtitle:'Files stay where they are. No game will start.'}),
    select:item => {
      if (item.id==='file') return
      return outcome ??= item.id==='confirm'?commit():edit()
    }
  })
  const handle = page.handle
  page.handle = command => command?.type==='cancel' ? outcome ??= edit() : handle(command)
  return Object.assign(page,{counts,changed})
}
