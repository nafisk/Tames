import {menu} from '../menu.mjs'

export function setupMenu({report, back='home'}) {
  const names = {build:'GBA emulator',storage:'Save folder',graphics:'Graphics',pixels:'Pane pixels',
    focus:'Focus tracking',releases:'Key releases',audio:'Mac audio'}
  const items = Object.entries(names).map(([id,label]) => {
    const value = report[id]
    const action = value.status === 'measured' ? value.width+' × '+value.height : value.status
    const detail = value.fix || (id === 'build' ? value.adapter+' · '+value.revision+' · ABI '+value.abi :
      id === 'storage' ? value.location : '')
    return {id,label,action,detail}
  })
  const page = menu('setup',{title:'Check setup',items,
    hint:'↑ ↓ Details    Enter Retry checks    Esc Back',shortHint:'Enter Retry  Esc Back'},{
    back, select:()=>({kind:'retry-setup'}),decorate:item=>({description:item.detail || item.label+' · '+item.action})
  })
  return Object.assign(page,{report})
}
