import {bindings,chord,proposeBinding} from './bindings.mjs'
import {menu} from './menu.mjs'

const labels={a:'A',b:'B',l:'L',r:'R',select:'Select',start:'Start',up:'Up',down:'Down',
  left:'Left',right:'Right',fastForward:'4× speed',layout:'Size',video:'Video',statusRow:'Status row',
  smooth:'Smooth',quieter:'Quieter',louder:'Louder',mute:'Mute',detach:'Detach'}

export function controlMap(report) {
  const keys=bindings(report)
  return Object.keys(report.actual.bindings).map(id=>labels[id]+' '+keys.name(id)).join(' · ')+
    ' · Menu '+keys.name('menu')
}

export function padTest(report,{legacy=false,now=()=>performance.now()}={}) {
  const keys=bindings(report)
  const held=new Map()
  function handle(command) {
    if (command?.type==='cancel') return {kind:'controls'}
    if (command?.type!=='pad') return
    const {key,down}=command
    const action=keys.resolve(key)
    const label=labels[action] ?? (action==='menu'?'Menu':'Unassigned')
    if (down) held.set(key.name,{label:label+' ('+chord(key)+')',until:legacy?now()+150:Infinity})
    else held.delete(key.name)
    return {kind:'paint'}
  }
  return {screen:'pad',owner:'pad',handle,clear:()=>held.clear(),
    get model() {
      for (const [name,item] of held) if (item.until<=now()) held.delete(name)
      return {title:'Test controls',description:legacy?'Holds need repeats. Keys expire after 150 ms.':
        'Hold several keys to test a combination.',hint:'Esc Exit test',
        items:held.size?[...held.values()]:[{label:'Press a button'}]}
    }}
}

function capture(report,scope,action,change) {
  let warning
  const expected=report.choices[scope].values.bindings
  const target={bindingsFor:()=>expected,describe:()=>report,
    editBindings:(_,entries)=>change({op:'bindings',scope,entries,expected},action)}
  function handle(command) {
    if (command?.type==='cancel') return {kind:'controls',selected:action}
    if (command?.type!=='ui' || command.repeated) return
    try {
      const proposal=proposeBinding(target,scope,action,command.key)
      if (!proposal.conflict) {
        if (proposal.key===expected[action]) return {kind:'controls',selected:action}
        return proposal.choose('Apply')
      }
      const other=proposal.conflict
      return Object.assign(menu('swap',{title:'Swap controls',
        consequence:labels[action]+' will use '+proposal.key+'. '+labels[other]+' will use '+expected[action]+'.',
        items:[{id:'cancel',label:'Cancel'},{id:'swap',label:'Swap'}],hint:'Enter Choose    Esc Cancel'},
        {back:'controls',select:item=>item.id==='swap'?proposal.choose('Swap'):{kind:'controls',selected:action}}),
        {owner:'confirm'})
    } catch {
      warning='Reserved or unsupported key. Try another combination.'
      return {kind:'paint'}
    }
  }
  return {screen:'capture',owner:'capture',handle,get model(){
    return {title:'Bind '+labels[action],warning,items:[{label:'Press a key with optional modifiers'}],
      subtitle:'F1 and ? always open the menu.',hint:'Esc Cancel'}
  }}
}

export function controls(report,{scope,change,legacy,selected}) {
  const keys=bindings(report)
  const items=[{id:'pad',label:'Test controls'},...Object.keys(report.actual.bindings).map(id=>
    ({id,label:labels[id],action:keys.name(id)}))]
  const page=menu('controls',{title:'Controls',items,selected:items.findIndex(item=>item.id===selected),
    warning:report.temporaryOnly?'Temporary controls only':undefined,
    subtitle:scope==='game'?'This game':'All games',hint:'Enter Change    Backspace Reset    Esc Back'},
    {back:'settings',decorate:item=>({description:item.id==='pad'?'Test buttons without sending them to the game.':
      'Menu '+keys.name('menu')+' · '+report.source.bindings[item.id]+' · '+report.choices[scope].values.bindings[item.id]}),
    select:item=>item.id==='pad'?padTest(report,{legacy}):capture(report,scope,item.id,change),
    shortcut(key){
      if (key.name!=='backspace') return
      const id=page.model.items[page.model.selected].id
      if (id!=='pad') return change({op:'edit',field:'bindings.'+id,scope},id)
    }})
  return page
}
