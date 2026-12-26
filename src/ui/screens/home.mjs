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

export function homeMenu({damaged, warning, art}) {
  const items = [
    {id:'console', label:'Select console'},
    {id:'settings', label:'Settings'},
    {id:'quit', label:'Quit'}
  ]
  if (damaged) items.splice(1, 0, {id:'repair', label:'Repair library'})
  return menu('home', {
    mode: 'home',
    title: 'Tames',
    subtitle: 'Games for your Terminal',
    items,
    warning,
    aside: art && !warning ? {art:'home'} : undefined,
    footer,
    shortFooter,
    hint: '↑ ↓ Move    Enter Choose    Q Quit',
    shortHint: 'Enter Choose    Q Quit'
  }, {
    back: 'quit',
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
