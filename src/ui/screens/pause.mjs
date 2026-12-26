import {textField} from '../field.mjs'
import {menu} from '../menu.mjs'
import {decision} from '../decision.mjs'

export function leaveDecision(accept, cancel) {
  return decision({
    title: 'Leave without saving?',
    label: 'Leave without saving',
    consequence: 'This emulator cannot save checkpoints. Leaving loses this session.',
    accept,
    cancel
  })
}

const snapshotChoices = [
  {id:'resume', label:'Resume'},
  {id:'return-home', label:'Save & return home'},
  {id:'detach', label:'Save & detach'},
  {id:'slots', label:'Save slots'},
  {id:'settings', label:'Settings'}
]

const notes = {
  'resume': 'Continue playing right where you paused.',
  'return-home': 'Save progress and choose another game.',
  'detach': 'Save progress and return to your terminal.',
  'slots': 'Manage three manual save slots and undo.',
  'settings': 'Adjust display, audio and controls.'
}

function formatTime(ms = 0) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':')
}

export function pauseMenu({title, frame, activeMs = 0, legacy, focus, warning, snapshots = true}) {
  let field, list
  const available = snapshots ? snapshotChoices : [
    {id:'resume', label:'Resume'},
    {id:'return-home-unsaved', label:'Return home'},
    {id:'leave', label:'Leave without saving'}
  ]
  function filter() {
    const query = field?.value.trim().toLowerCase()
    const items = available.filter(item => !query || item.label.toLowerCase().includes(query))
    const kicker = 'Paused · ' + formatTime(activeMs)
    const footer = field
      ? [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Clear'}]
      : [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Resume'}]
    list = menu('pause', {
      title: title || 'Paused',
      kickerRight: kicker,
      subtitle: kicker,
      leftWidth: 34,
      centerLeft: true,
      fixedNote: true,
      items,
      playing: true,
      warning,
      aside: frame && {art:'frame', frame, label:'Game Boy Advance'},
      footer,
      shortFooter: field ? [{key:'Esc', label:'Clear'}] : [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Resume'}],
      hint: field ? '↑ ↓ Move    Enter Choose    Esc Clear search' : '↑ ↓ Move    Enter Choose    Esc Resume',
      shortHint: field ? 'Esc Clear search' : 'Enter Choose    Esc Resume'
    }, {
      decorate: item => {
        if (!items.length) return {description:'No matching actions'}
        if (!snapshots) return {description:'This emulator cannot save checkpoints, slots or undo.'}
        if (legacy && item?.id === 'settings') return {description:'Legacy key repeat active · Speed toggle available.'}
        return {description: item ? notes[item.id] : undefined}
      }
    })
  }
  filter()
  function handle(command) {
    if (!command) return
    if (field && command.type === 'cancel') { field = undefined; filter(); return {kind:'paint'} }
    if (field && !['return', 'up', 'down', 'pageup', 'pagedown'].includes(command.key?.name) &&
        field.handle(command) !== undefined) {
      filter()
      return {kind:'paint'}
    }
    if (!field && command.type === 'ui' && command.key.name === '/' && !command.key.ctrl && !command.key.meta) {
      field = textField('', 128)
      focus.push('field')
      return {kind:'paint'}
    }
    const intent = list.handle(command)
    if (field && intent && !['paint', 'resume'].includes(intent.kind)) {
      focus.back()
      field = undefined
      filter()
    }
    if (intent?.kind === 'leave') return leaveDecision(() => ({kind:'leave'}), () => ({kind:'pause'}))
    if (intent?.kind === 'return-home-unsaved')
      return leaveDecision(() => ({kind:'return-home-unsaved'}), () => ({kind:'pause'}))
    return intent
  }
  return {
    screen: 'pause',
    handle,
    painted: result => list.painted(result),
    get owner() { return field ? 'field' : 'pause' },
    get model() { return {...list.model, field:field?.cursor} }
  }
}
