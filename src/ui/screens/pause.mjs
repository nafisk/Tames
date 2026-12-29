import {chord, menuAction, menuCommand, menuKey} from '../controls/bindings.mjs'
import {textField} from '../field.mjs'
import {formatPlayTime, menu, menuShortcuts} from '../menu.mjs'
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

const notes = {
  'resume': 'Continue playing right where you paused.',
  'return-home': 'Save progress and choose another game.',
  'detach': 'Save progress and return to your terminal.',
  'slots': 'Manage three manual save slots and undo.',
  'restart': 'Start over and keep your in-game saves.',
  'settings': 'Adjust display, audio and controls.'
}

export function pauseMenu(options) {
  return buildPause(options, false)
}

export function candidatePauseMenu(options) {
  return buildPause(options, true)
}

function buildPause({title, system, consoleName, speeds, frame, activeMs = 0, legacy, focus, warning, padWarning = warning, snapshots = true, retryAudio, retryVideo}, candidate) {
  let field, list
  const resume = {id:'resume', label:'Resume'}
  const home = snapshots ? {id:'return-home', label:'Save & return home'}
    : {id:'return-home-unsaved', label:'Return home'}
  const exit = snapshots ? {id:'detach', label:'Save & detach'} : {id:'leave', label:'Leave without saving'}
  const more = []
  if (snapshots) more.push({id:'slots', label:candidate ? 'Saves' : 'Save slots'})
  if (candidate && snapshots) more.push({id:'restart', label:'Restart…'})
  if (candidate || snapshots) more.push({id:'settings', label:'Settings'})
  if (retryAudio) more.push({id:'retry-audio', label:'Retry audio'})
  if (retryVideo) more.push({id:'retry-video', label:'Retry graphics'})
  const available = [resume, home, exit, ...more]
  const actions = candidate ? [
    {...resume, action:menuKey('back')}, {...home, action:menuKey('home')}, {...exit, action:menuKey('detach')}, ...more
  ] : available

  function filter() {
    const query = field?.value.trim().toLowerCase()
    const items = field ? available.filter(item => item.label.toLowerCase().includes(query) ||
      (item.id === 'slots' && 'save slots'.includes(query)) ||
      (item.id === 'restart' && 'restart / start fresh'.includes(query))) : actions
    const elapsed = formatPlayTime(activeMs)
    const kicker = 'Paused · ' + elapsed
    const footer = field
      ? [menuAction('move','Move'), menuAction('select','Choose'), menuAction('back','Clear')]
      : [menuAction('move','Move'), menuAction('select','Choose'), menuAction('back','Resume')]
    list = menu('pause', {
      title: title || (candidate ? 'Game' : 'Paused'),
      items,
      playing: true,
      warning,
      aside: frame && {art:'frame', frame, label:consoleName ?? system?.toUpperCase() ?? 'Game Boy Advance'},
      ...(candidate ? {mode:'pause', elapsed, canDetach:snapshots && !field} : {
        kickerRight: kicker,
        subtitle: kicker,
        leftWidth: 34,
        centerLeft: true,
        fixedNote: true,
        footer,
        shortFooter: field ? [menuAction('back','Clear')] : [menuAction('select','Choose'), menuAction('back','Resume')],
        hint: field ? '↑ ↓ Move    Enter Choose    Esc Clear search' : '↑ ↓ Move    Enter Choose    Esc Resume',
        shortHint: field ? 'Esc Clear search' : 'Enter Choose    Esc Resume'
      })
    }, {
      back: candidate ? 'resume' : 'home',
      decorate: item => {
        if (!items.length) return {description:'No matching actions'}
        if (item?.id === 'settings' && speeds && !speeds.includes(4))
          return {description:'This game runs at normal speed only.'}
        if (!snapshots) return {description:'This emulator cannot save checkpoints, slots or undo.'}
        if (legacy && item?.id === 'settings') return {description:'Legacy key repeat active · Speed toggle available.'}
        if (!candidate) return {description: notes[item.id]}
      }
    })
  }
  filter()
  function handle(command) {
    if (!command) return
    if (candidate && command.owner && command.owner !== (field ? 'field' : 'pause')) return
    if (command.type === 'search') return (field ?? textField('',128)).edit('Search actions', draft => {
      field = draft
      filter()
    })
    if (field && command.type === 'cancel') { field = undefined; filter(); return {kind:'paint'} }
    if (field && !['return', 'up', 'down', 'pageup', 'pagedown'].includes(command.key?.name) &&
        field.handle(command) !== undefined) {
      filter()
      return {kind:'paint'}
    }
    const key = !field && command.type === 'ui' && command.key
    const shortcut = candidate && key && !command.repeated && menuCommand(['search','home','detach'],chord(key))
    if (candidate ? shortcut === 'search' : key && key.name === '/' && !key.ctrl && !key.meta) {
      field = textField('', 128)
      focus.push('field')
      if (candidate) filter()
      return {kind:'paint'}
    }
    const intent = shortcut === 'home' ? {kind:home.id}
      : shortcut === 'detach' ? {kind:exit.id}
      : list.handle(command)
    if (field && intent && !['paint', 'resume'].includes(intent.kind)) {
      focus.back()
      field = undefined
      filter()
    }
    if (intent?.kind === 'leave' || intent?.kind === 'return-home-unsaved')
      return leaveDecision(() => intent, () => ({kind:'pause'}))
    return intent
  }
  return {
    screen: 'pause',
    xboxPrompts(model) { model.warning = padWarning },
    handle,
    painted: result => list.painted(result),
    get owner() { return field ? 'field' : 'pause' },
    get model() {
      const model = {...list.model, field:field?.cursor, editable:!!field}
      if (candidate) model.shortcuts = menuShortcuts('pause', model)
      return model
    }
  }
}
