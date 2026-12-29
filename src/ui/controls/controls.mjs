import {bindings,chord,padBindings,proposeBinding} from './bindings.mjs'
import {menu} from '../menu.mjs'

const labels={a:'A',b:'B',x:'X',y:'Y',l:'L',r:'R',select:'Select',start:'Start',up:'Up',down:'Down',
  left:'Left',right:'Right',fastForward:'4× speed',layout:'Size',video:'Video',statusRow:'Status row',
  smooth:'Smooth',quieter:'Quieter',louder:'Louder',mute:'Mute',detach:'Detach'}

const xboxButtons = {
  up:'D-pad/LS ↑', down:'D-pad/LS ↓', left:'D-pad/LS ←', right:'D-pad/LS →',
  south:'A', east:'B', west:'X', north:'Y', leftShoulder:'LB', rightShoulder:'RB',
  menu:'Menu', options:'View', leftStick:'LS click', rightTrigger:'RT'
}
export const xboxActions = Object.fromEntries(Object.entries(padBindings).map(([button,action]) => [action,xboxButtons[button]]))

function xboxHelp(map) {
  return 'Xbox · D-pad or left stick moves. In menus, A confirms and B goes back. Menu for Start, View for Select. '+
    'LS click to pause.' + (map.fastForward ? ' RT for 4× fast-forward.' : '')
}

// Keep the full map for conflict checks and edits, including shared shortcuts.
function visibleMap(report, speeds) {
  if (!speeds || speeds.includes(4)) return report
  const {fastForward, ...bindings} = report.actual.bindings
  return {actual:{bindings}}
}

export function controlMap(report, speeds) {
  report = visibleMap(report, speeds)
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
    const {key,down,button}=command
    const action=button ? command.action : keys.resolve(key)
    const id=button ? 'pad:'+button : key.name
    const label=action==='menu' ? 'Pause' : (keys.keys(action).length && labels[action]) || 'Unassigned'
    if (down) held.set(id,{label:label+' ('+(button ?? chord(key))+')',
      xboxLabel:button && label+' ('+xboxButtons[button]+')',until:legacy && !button?now()+150:Infinity})
    else if (!held.delete(id)) return
    return {kind:'paint'}
  }
  function expire() {
    const count=held.size, at=now()
    for (const [name,item] of held) if (item.until<=at) held.delete(name)
    return count!==held.size
  }
  return {screen:'pad',owner:'pad',handle,clear:()=>held.clear(),expire:legacy && expire,
    xboxPrompts(model) {
      model.description=xboxHelp(report.actual.bindings)
      model.items=model.items.map(item=>({label:item.xboxLabel ?? item.label}))
    },
    get model() {
      if (legacy) expire()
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
  return {screen:'capture',owner:'capture',handle,
    xboxPrompts(model) { model.subtitle='Keyboard only. Xbox buttons are fixed.' },
    get model(){
      return {title:'Bind '+labels[action],warning,items:[{label:'Press a key with optional modifiers'}],
        subtitle:'Esc, F1 and ? open Pause.',hint:'Esc Cancel'}
    }}
}

export function controls(report,{scope,speeds,change,legacy,selected,warning}) {
  const choice=report.choices[scope]
  // Display and test the map we will edit. A game's own bindings can
  // override either side of the console swap shown from Pause.
  const map=visibleMap(choice.bindingSource ? {actual:choice.values} : report, speeds)
  const keys=bindings(map)
  const origin=choice.bindingSource ?? report.source.bindings
  const subtitle=scope==='game'?'This game':report.system?'All games on '+report.system.toUpperCase():'All games'
  function description({id}) {
    if (id==='pad') {
      const game=map.actual.bindings
      return 'Use the keyboard if the terminal cannot confirm focus. Release all buttons to enable the controller. '+
        'D-pad or left stick moves. A confirms, B goes back. Click the left stick to Pause. '+
        'Menu for Start, Options for Select (Xbox View).'+(game.fastForward?' RT for 4× fast-forward.':'')+
        (game.l?' LB/RB for L/R.':'')+(game.x?' X/Y for X/Y.':'')
    }
    if (!report.system) return 'Menu '+keys.name('menu')+' · '+origin[id]+' · '+choice.values.bindings[id]
    const system=report.system.toUpperCase()
    const source={game:'This game',user:'All games',console:system+' default','built-in':'Default',
      ['user.systems.'+report.system]:system+' override'}
    return labels[id]+' · '+(source[origin[id]] ?? origin[id])+' · '+keys.name(id)
  }
  const items=[{id:'pad',label:'Test controls'},...Object.keys(map.actual.bindings).map(id=>
    ({id,label:labels[id],action:keys.name(id)}))]
  const page=menu('controls',{title:'Controls',items,selected:items.findIndex(item=>item.id===selected),
    warning:warning ?? (report.temporaryOnly?'Temporary controls only':undefined),
    subtitle,kickerRight:report.system && subtitle,hint:'Enter Change    Backspace Reset    Esc Back'},
    {back:'settings',decorate:item=>({description:description(item)}),
    select:item=>item.id==='pad'?padTest(map,{legacy}):capture(report,scope,item.id,change),
    shortcut(key){
      if (key.name!=='backspace') return
      const id=page.model.items[page.model.selected].id
      if (id!=='pad') return change({op:'edit',field:'bindings.'+id,scope},id)
    }})
  page.xboxPrompts=model=>{
    const selected=items[model.selected]
    model.description=selected.id==='pad' ? xboxHelp(map.actual.bindings)
      : 'A changes the keyboard binding only. Current key is '+selected.action+'.'
    model.items=items.map(item=>item.id==='pad' ? item :
      {...item,action:xboxActions[item.id] ?? 'Key '+item.action})
  }
  return page
}
