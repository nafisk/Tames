import {menu} from '../menu.mjs'

const footer = [
  {key:'↑ ↓', label:'Move'},
  {key:'Enter', label:'Choose'},
  {key:'Q', label:'Quit'}
]
const shortFooter = [
  {key:'Enter', label:'Choose'},
  {key:'Q', label:'Quit'}
]

export function homeShortcuts(item) {
  const label = item.id === 'home' ? 'Dismiss' : item.id === 'quit' ? 'Quit' : item.id === 'repair' ? 'Review' : 'Open'
  const enter = {key:'Enter', label}
  const exit = {key:'Esc', label:'Quit'}
  return {shortcuts:{
    full:[{key:'↑ ↓', label:'Move'}, enter, {key:'/', label:'Search'}, exit],
    short:[enter, exit]
  }}
}

export function homeMenu({damaged, warning, art, retirement}, decorate) {
  const items = [
    {id:'console', label:'Select console'},
    {id:'settings', label:'Settings'},
    {id:'quit', label:'Quit'}
  ]
  if (retirement) {
    warning = 'GB and GBC are no longer playable here. Your saves stay in place. Use Settings → Back up older games, then open only the copy in Tames v0.1.0.'
    items.unshift({id:'home',label:'Dismiss'})
  }
  if (damaged) items.splice(1, 0, {id:'repair', label:'Repair library'})
  return menu('home', {
    mode: 'home',
    title: 'Tames',
    subtitle: 'Games for your Terminal',
    items,
    warning,
    aside: art && !warning ? {art:'home'} : undefined,
    ...(!decorate && {footer, shortFooter,
      hint: '↑ ↓ Move    Enter Choose    Q Quit',
      shortHint: 'Enter Choose    Q Quit'})
  }, {
    back: 'quit',
    decorate,
    select: item => ({kind:item.id}),
    shortcut: key => key.name === 'q' ? {kind:'quit'} :
      key.name === '/' ? {kind:'search', view:'library'} : undefined
  })
}

export function repairMenu(back = 'home', message) {
  return menu('repair', {
    mode: 'form',
    title: 'Repair library',
    warning: message,
    consequence: 'Use the verified library copy. Keep damaged files and hidden games.',
    items: [{id:back, label:'Cancel'}, {id:'repair-library', label:'Repair library'}],
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {back})
}
