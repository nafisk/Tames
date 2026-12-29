import {menuAction, menuCommand} from '../controls/bindings.mjs'
import {textField} from '../field.mjs'
import {menu, menuShortcuts} from '../menu.mjs'

const footer = [
  menuAction('move','Move'),
  menuAction('select','Choose'),
  menuAction('quickQuit','Quit')
]
const shortFooter = [
  menuAction('select','Choose'),
  menuAction('quickQuit','Quit')
]

export function homeShortcuts(item) {
  return {shortcuts:menuShortcuts('home',{items:[item]})}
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
    search: () => textField('',256).edit('Search games',draft => ({kind:'search',view:'library',draft})),
    decorate,
    select: item => ({kind:item.id}),
    shortcut(key) {
      const action = menuCommand(['quickQuit','search'],key.name)
      if (action === 'quickQuit') return {kind:'quit'}
      if (action === 'search') return {kind:'search',view:'library'}
    }
  })
}

export function repairMenu(back = 'home', message) {
  return menu('repair', {
    mode: 'form',
    title: 'Repair library',
    warning: message,
    consequence: 'Use the verified library copy. Keep damaged files and hidden games.',
    items: [{id:back, label:'Cancel'}, {id:'repair-library', label:'Repair library'}],
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')],
    hint: 'Enter Choose    Esc Cancel'
  }, {back})
}
