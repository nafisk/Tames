import {bindings, menuAction, menuKey} from '../controls/bindings.mjs'
import {controls, controlMap, xboxActions} from '../controls/controls.mjs'
import {menu, stepSelection} from '../menu.mjs'
import {defaultMenuSize, defaultTheme, menuSizes, themes} from '../../contracts/themes.mjs'

const activeTheme = report => Object.hasOwn(themes, report.actual.theme) ? report.actual.theme : defaultTheme
const activeMenuSize = report => menuSizes.includes(report.actual?.menuSize) ? report.actual.menuSize : defaultMenuSize
const menuSizeNotes = {
  auto: 'Fits menus to the window. Games stay the same size.',
  compact: 'Uses smaller text and closer rows. Games stay the same size.',
  standard: 'Uses moderate menu text. Games stay the same size.',
  large: 'Makes menus easier to read. Games stay the same size.'
}

const fields = {
  volume: 'Volume',
  muted: 'Mute',
  menuAudio: 'Menu sounds',
  menuMusic: 'Menu music',
  reducedMotion: 'Reduced motion',
  speedMode: 'Fast-forward',
  muteFastForward: 'Mute at 4×',
  layout: 'Game picture',
  video: 'Graphics mode',
  smooth: 'Edge smoothing',
  statusRow: 'Status bar'
}
const legacyFields = {
  layout: 'Screen size',
  video: 'Renderer',
  smooth: 'Edge smoothing',
  statusRow: 'Status bar',
  volume: 'Game volume',
  muted: 'Mute',
  speedMode: 'Fast-forward',
  muteFastForward: 'Mute at 4×'
}
const candidateOrder = [
  'appearance', 'menuSize', 'volume', 'muted', 'menuAudio', 'menuMusic',
  'reducedMotion', 'controls', 'speedMode', 'muteFastForward',
  'layout', 'video', 'smooth', 'statusRow'
]
const groupStarts = new Set(['volume', 'controls', 'layout'])
const legacyGroupStarts = new Set(['volume', 'speedMode', 'controls'])
const options = {layout:['fit', 'fill', 'integer'], video:['sharp', 'fast', 'blocks'], speedMode:['hold', 'toggle']}
const capitalize = s => s[0].toUpperCase() + s.slice(1)
const scopeLabel = scope => scope === 'user' ? 'All games' : 'This game'

function rowHelp(report, preview, id, scope, legacy) {
  if (id === 'scope') {
    return scope === 'game' ? 'Changes apply only to this game.' : 'Changes apply to all games by default.'
  }
  if (id === 'appearance') return 'Choose menu colors for all games.'
  if (id === 'menuSize') {
    const current = activeMenuSize(report)
    const active = preview.actual?.menuSize
    const reason = preview.reasons?.menuSize
    if (reason) return active && active !== current ? 'Active: ' + capitalize(active) + ' · ' + reason : reason
    return menuSizeNotes[current]
  }
  if (id === 'controls') return 'View and remap keyboard controls for this system.'
  if (id === 'older-games') return 'Export GB and GBC games and saves to a separate folder.'
  if (id === 'setup') return 'Check terminal graphics, audio and installed emulators.'
  if (id === 'reload') return 'Reload saved settings from disk.'
  if (id?.startsWith('reset-')) {
    return 'Back up overrides and restore defaults for ' + scopeLabel(id.slice(6)) + '.'
  }
  const value = preview.actual?.[id]
  const active = id === 'volume' ? value + '%' : typeof value === 'boolean' ? (value ? 'On' : 'Off') : capitalize(String(value))
  const reason = preview.reasons?.[id]
  const flag = report.source?.[id] === 'flags' ? 'Command line · ' : ''
  if (reason) {
    if (id === 'video' && value === 'blocks' && reason === 'Graphics unavailable')
      return flag + 'Using text blocks because graphics are unavailable.'
    return flag + 'Active: ' + active + ' · ' + reason.split(' · ')[0]
  }
  switch (id) {
    case 'volume': return flag + (scope === 'user'
      ? 'Sets menu volume and the maximum game volume. Reset removes the limit.'
      : report.audioLimits?.volume < 100 ? 'All games limits volume to ' + report.audioLimits.volume + '%.'
      : 'Adjusts volume for this game.')
    case 'muted':
      if (scope === 'game' && report.audioLimits?.muted) return 'Turn off Mute in All games to hear this game.'
      return flag + (scope === 'game' ? 'Mutes this game and its Pause menu.' : 'Mutes all games and menu sounds.')
    case 'menuAudio': return value ? 'Plays subtle clicks as you move through menus.' : 'Silences menu clicks and menu music.'
    case 'menuMusic': return value ? 'Plays between games when menu sounds are on.' : 'Keeps menus quiet between games.'
    case 'reducedMotion': return value ? 'Skips menu animations and slide transitions.' : 'Uses subtle menu motion and slide transitions.'
    case 'speedMode':
      if (value === 'toggle') return flag + 'Press once to toggle 4× speed on or off.'
      return flag + (legacy ? 'Holds expire after 150 ms without repeats. Try Toggle for 4×.'
        : 'Hold the fast-forward key to run at 4× speed.')
    case 'muteFastForward': return flag + (value
      ? 'Silences game audio while fast-forwarding.'
      : 'Keeps game audio playing while fast-forwarding.')
    case 'layout':
      if (value === 'fill') return flag + 'Fills the window. The picture may look wider or taller.'
      if (value === 'integer') return flag + 'Enlarges each pixel in whole steps for crisp edges.'
      return flag + (preview.integerAvailable
        ? 'Shows the whole picture without stretching it. Integer keeps edges crisp.'
        : 'Shows the whole picture without stretching it.')
    case 'video':
      if (value === 'fast') return flag + 'Sends a smaller image for the terminal to enlarge.'
      if (value === 'blocks') return flag + 'Draws the picture using colored text blocks.'
      return flag + 'Renders a crisp image at the window size.'
    case 'smooth': return flag + (value ? 'Softens sharp pixel corners when enlarged.' : 'Keeps raw, unsmoothed pixel edges.')
    case 'statusRow': return flag + (value
      ? 'Shows controls and notices along the bottom during play.'
      : 'Hides the bottom bar unless a notice needs attention.')
  }
}

function volumeMeter(percent) {
  const filled = Math.round(percent / 10)
  return '█'.repeat(filled) + '░'.repeat(10 - filled)
}

function formatField(id, value) {
  if (id === 'volume') return {meter: volumeMeter(value), action: value + '%'}
  if (typeof value === 'boolean') return {action: value ? 'On' : 'Off'}
  return {action: '< ' + capitalize(String(value)) + ' >'}
}

function keyReference(report, fastForward, xbox = false) {
  const keys = !xbox && bindings(report)
  const first = action => xbox ? xboxActions[action] : keys.name(action).split(' / ')[0]
  return [
    ...(xbox ? [['Move', menuKey('move',true)+' '+menuKey('adjust',true)]] : []),
    ['A / B', first('a') + ' / ' + first('b')],
    ...(report.actual.bindings.l ? [['L / R', first('l') + ' / ' + first('r')]] : []),
    ['Start / Select', first('start') + ' / ' + first('select')],
    ...(fastForward ? [['Fast-forward', first('fastForward')]] : []),
    ['Pause', first('menu')],
    ...(!xbox ? [['Detach', first('detach')]] : [])
  ]
}

function resetDialog(report, scope, apply, back) {
  return Object.assign(menu('reset', {
    mode: 'form',
    title: 'Back up and reset',
    consequence: 'Copy the current settings for ' + scopeLabel(scope) + ', then remove these overrides. Keep all game saves.',
    items: [{id:'cancel', label:'Cancel'}, {id:'reset', label:'Back up and reset'}],
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back,
    select: item => item.id === 'cancel' ? {kind:back} : apply({op:'reset', scope, confirmed:true,
      stamp:report.choices[scope].stamp, game:report.game})
  }), {owner:'confirm'})
}

export function settingsChoice(report, {apply, speeds, olderGames, back = 'home'} = {}) {
  const scope = report.errors[0].scope
  const items = [{id:'cancel', label:'Cancel'}]
  if (report.lastGood.includes(scope)) items.push({id:'last-good', label:'Use last good settings'})
  items.push({id:'defaults', label:'Use safe defaults'}, {id:'reset', label:'Back up and reset ' + scopeLabel(scope)})
  if (olderGames) items.push({id:'older-games',label:'Back up older games'})
  const message = report.errors.map(error => scopeLabel(error.scope) + ' · ' + error.field + ' ' + error.code).join(' · ')
  const request = apply ?? (choice => ({kind:'retry-settings', choice}))
  return menu('settings-choice', {
    mode: 'form',
    title: 'Check settings',
    items,
    requireDescription: true,
    warning: (report.resetFailed ? 'Reset failed. ' : '') + message + '. Changes will be temporary.',
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back,
    decorate: item => {
      const defaults = item.id === 'defaults' || !report.lastGood.includes(scope)
      const map = defaults ? {actual:{bindings:report.defaults}} : report
      return {description:(defaults ? 'Safe defaults · ' : 'Last good · ') + 'Keyboard · ' + controlMap(map, speeds)}
    },
    select: item => {
      if (item.id === 'cancel') return {kind:back}
      if (item.id === 'older-games') return {kind:item.id}
      if (item.id === 'reset') return resetDialog(report, scope, request, 'settings-choice')
      return request(item.id)
    }
  })
}

export async function settingsMenu({playing, olderGames, speeds, frame, access, previewFor, legacy, project, redraw, attach,
  scope = playing ? 'game' : 'user', selected, back = playing ? 'pause' : 'home', warning}) {
  const fastForward = speeds?.includes(4) ?? true
  let report = await access({op:'read'})
  let stable, revision = 0, writing = false, pending = Promise.resolve()
  if (!report.choices[scope]) scope = 'user'
  const menuSetting = field => field === 'menuAudio' || field === 'menuMusic' || field === 'reducedMotion'
  const fieldScope = field => menuSetting(field) ? 'user' : scope

  function audioValue(id) {
    const choice = report.choices[scope]
    return choice.overrides?.[id] ?? choice.values[id]
  }

  function render(field, problem) {
    const next = build(field, problem)
    return attach ? attach(next) : next
  }
  function build(field, problem) {
    if (!report.choices[scope]) scope = 'user'
    if (report.needsChoice) return settingsChoice(report, {back, speeds, olderGames, apply:choice =>
      change(typeof choice === 'string' ? {op:'choose', value:choice} : choice)})
    const preview = previewFor(report)
    const theme = activeTheme(report)
    const menuSize = activeMenuSize(report)
    const items = report.choices.game ? [{id:'scope', label:'Apply to', action:'< ' + scopeLabel(scope) + ' >'}] : []
    function addField(id, title, groupBreak) {
      if (!fastForward && (id === 'speedMode' || id === 'muteFastForward')) return
      const label = fieldScope(id) === scope ? title : title + ' · All games'
      const value = !project ? preview.actual[id] :
        id === 'volume' || id === 'muted' ? audioValue(id) : report.requested[id]
      const active = preview.actual[id]
      const changed = value !== active && ['layout','video','smooth','statusRow'].includes(id)
      const now = changed && (typeof active === 'boolean' ? (active ? 'On' : 'Off') : capitalize(active))
      items.push({id, label:changed ? label + ' · now ' + now : label, shortLabel:label,
        groupBreak, ...formatField(id, value)})
    }
    if (project) {
      for (const id of candidateOrder) {
        if (id === 'appearance') {
          items.push({id:'appearance', label:scope === 'game' ? 'Appearance · All games' : 'Appearance',
            action:themes[theme].name + ' ↵'})
        } else if (id === 'menuSize') {
          const label = scope === 'game' ? 'Menu size · All games' : 'Menu size'
          const active = preview.actual?.menuSize
          const changed = active && active !== menuSize
          items.push({id:'menuSize', label:changed ? label + ' · now ' + capitalize(active) : label,
            shortLabel:label, action:capitalize(menuSize) + ' ↵'})
        } else if (id === 'controls') {
          items.push({id:'controls', label:'Controls', groupBreak:groupStarts.has(id), action:'↵'})
        } else {
          addField(id, fields[id], groupStarts.has(id))
        }
      }
    } else {
      for (const [id, title] of Object.entries(legacyFields)) addField(id, title, legacyGroupStarts.has(id))
      items.push({id:'controls', label:'Controls', groupBreak:true, action:'↵'})
    }
    let maintenance = false
    if (olderGames) {
      items.push({id:'older-games', label:'Back up older games', groupBreak:!!project, action:'↵'})
      maintenance = true
    }
    if (!project) items.push({id:'setup', label:'Check setup', action:'↵'})
    if (!project) items.push({id:'reload', label:'Reload settings'})
    for (const name of new Set(report.errors.map(error => error.scope))) {
      items.push({id:'reset-' + name, label:'Back up and reset ' + scopeLabel(name), groupBreak:!!project && !maintenance})
      maintenance = true
    }
    const error = report.errors[0]
    const message = problem || (error && scopeLabel(error.scope) + ' · ' + error.field + ' ' + error.code + '. Temporary changes only.')

    const picture = typeof frame === 'function' ? frame() : frame
    const aside = picture
      ? {art:'frame', frame:picture, label:preview.caption}
      : {pairs:keyReference(report, fastForward), label:project ? preview.caption : 'Customize keys in Controls'}

    // Ordinary edits leave the menu, scroll position and row objects intact.
    if (stable && stable.items.length === items.length && items.every((item,i) => item.id === stable.items[i].id)) {
      for (const [i,item] of items.entries()) Object.assign(stable.items[i],item)
      Object.assign(stable.model, {warning:message, aside, kickerRight:scopeLabel(scope), theme, menuSize})
      return Object.assign(stable.page, {scope, report, preview})
    }
    const model = {
      title: 'Settings',
      theme,
      menuSize,
      kickerRight: scopeLabel(scope),
      leftWidth: 46,
      fixedNote: true,
      items,
      selected: items.findIndex(item => item.id === field),
      warning: message,
      playing,
      aside,
      hint: '↑ ↓ Move    ← → Adjust    Backspace Reset    Esc Back',
      shortHint: '← → Adjust    Esc Back'
    }
    const page = menu('settings', model, {
      back,
      decorate: item => {
        const id = item?.id
        const isAction = !Object.hasOwn(fields, id) && id !== 'scope'
        const shortFooter = [isAction ? menuAction('select','Open') : menuAction('adjust','Adjust'), menuAction('back','Back')]
        const footer = [menuAction('move','Move'), shortFooter[0]]
        if (Object.hasOwn(fields, id) || id === 'menuSize') footer.push(menuAction('reset','Reset'))
        footer.push(shortFooter[1])
        if (project) return {footer, shortFooter, description:rowHelp(report, page.preview, id, page.scope, legacy)}
        if (!Object.hasOwn(fields, id)) return {footer, shortFooter}
        const notes = [preview.reasons[id],
          id === 'speedMode' && legacy && 'Legacy terminal repeat active · Toggle available.'
        ].filter(Boolean)
        return {footer, shortFooter, description:notes.length ? notes.join(' · ') : undefined}
      },
      select: item => adjust(item.id, 1),
      reset: ({id}) => (Object.hasOwn(fields,id) || id === 'menuSize') &&
        (() => change({op:'edit', scope:id === 'menuSize' ? 'user' : fieldScope(id), field:id}, id)),
      shortcut(key) {
        const id = items[page.model.selected].id
        if (['left', 'right'].includes(key.name) && (id === 'scope' || Object.hasOwn(fields, id)))
          return adjust(id, key.name === 'left' ? -1 : 1)
      }
    })
    page.xboxPrompts = model => {
      if (model.aside?.pairs) model.aside = {label:project ? model.aside.label : 'Xbox controls', pairs:keyReference(report, fastForward, true)}
      model.items = model.items.map(item => {
        if (item.id === 'menuSize') return {...item, action:capitalize(activeMenuSize(report))+' '+menuKey('select',true)}
        if (item.id === 'appearance') return {...item, action:themes[activeTheme(report)].name+' '+menuKey('select',true)}
        if (['controls','older-games','setup'].includes(item.id)) return {...item, action:menuKey('select',true)}
        return item
      })
    }
    if (project) {
      stable = {page, model, items}
      Object.assign(page, {sync, drain:() => pending})
    }
    return Object.assign(page, {scope, report, preview, controls:showControls})
  }

  function showControls(selected, warning) {
    return controls(report, {scope, speeds, legacy, selected, warning, change:(command, id) => change(command, id, true)})
  }

  function appearance(selected) {
    const current = activeTheme(report)
    const items = Object.entries(themes).map(([id, {name}], index) => ({
      id, label:(index + 1) + '  ' + name + (id === defaultTheme ? ' (default)' : ''),
      action:id === current ? 'Applied' : ''
    }))
    const defaultIndex = items.findIndex(item => item.id === defaultTheme)
    const preview = menu('appearance', {
      title:'Appearance', kickerRight:'All games', items, playing,
      selected:selected ?? items.findIndex(item => item.id === current),
      footer:[menuAction('move','Preview'), menuAction('select','Apply'), menuAction('reset','Reset'), menuAction('back','Cancel')],
      shortFooter:[menuAction('select','Apply'), menuAction('back','Cancel')]
    }, {
      decorate:item => ({theme:item.id}),
      select:item => item.id === current && !report.temporaryOnly ? render('appearance')
        : change({op:'edit', scope:'user', field:'theme', value:item.id}, 'appearance'),
      reset: () => () => appearance(defaultIndex),
      shortcut({name}) {
        if (/^[1-9]$/.test(name)) return appearance(Number(name) - 1)
      }
    })
    const handle = preview.handle
    preview.handle = command => command?.type === 'cancel' ? render('appearance') : handle(command)
    return preview
  }

  function menuSizePicker(selected) {
    const current = activeMenuSize(report)
    const items = menuSizes.map((id, index) => ({
      id, label:(index + 1) + '  ' + capitalize(id) + (id === defaultMenuSize ? ' (default)' : ''),
      action:id === current ? 'Applied' : ''
    }))
    const defaultIndex = items.findIndex(item => item.id === defaultMenuSize)
    const preview = menu('menu-size', {
      title:'Menu size', kickerRight:'All games', items, playing,
      theme:activeTheme(report),
      selected:selected ?? items.findIndex(item => item.id === current),
      footer:[menuAction('move','Preview'), menuAction('select','Apply'), menuAction('reset','Reset'), menuAction('back','Cancel')],
      shortFooter:[menuAction('select','Apply'), menuAction('back','Cancel')]
    }, {
      decorate:item => {
        const applied = activeMenuSize(report)
        for (const entry of items) entry.action = entry.id === applied ? 'Applied' : ''
        const next = previewFor({...report,
          requested:{...report.requested, menuSize:item.id},
          actual:{...report.actual, menuSize:item.id}})
        const active = next.actual?.menuSize
        const reason = next.reasons?.menuSize
        const description = reason
          ? (active && active !== item.id ? 'Active: ' + capitalize(active) + ' · ' : '') + reason
          : menuSizeNotes[item.id]
        return {theme:activeTheme(report), menuSize:item.id, description}
      },
      select:item => item.id === activeMenuSize(report) && !report.temporaryOnly ? render('menuSize')
        : change({op:'edit', scope:'user', field:'menuSize', value:item.id}, 'menuSize'),
      reset: () => () => menuSizePicker(defaultIndex),
      shortcut({name}) {
        if (/^[1-4]$/.test(name)) return menuSizePicker(Number(name) - 1)
      }
    })
    const handle = preview.handle
    preview.handle = command => command?.type === 'cancel' ? render('menuSize') : handle(command)
    if (project) preview.recheck = nextPane => stable?.page.recheck?.(nextPane, preview)
    return preview
  }

  function adjust(field, direction) {
    if (field === 'scope') { scope = scope === 'user' ? 'game' : 'user'; return render(field) }
    if (field === 'controls') return showControls()
    if (field === 'appearance') return appearance()
    if (field === 'menuSize') return menuSizePicker()
    if (field === 'setup' || field === 'older-games') return {kind:field}
    if (field === 'reload') return change({op:'reload'}, field)
    if (field.startsWith('reset-')) return resetDialog(report, field.slice(6), change, 'settings')
    const currentScope = fieldScope(field)
    const before = project && (field === 'volume' || field === 'muted')
      ? audioValue(field) : report.choices[currentScope].values[field]
    const range = options[field]
    const value = range ? range[stepSelection(range.indexOf(before), direction, range.length)]
      : field === 'volume' ? Math.max(0, Math.min(100, before + 10 * direction)) : !before
    if (before !== value) return change({op:'edit', scope:currentScope, field, value}, field)
  }

  // The calibration or paused frame stays fixed during an edit. Compare
  // its presentation and the menu text without serializing the pixels.
  function editView(page) {
    const {aside, ...text} = page.model
    return JSON.stringify([text, aside?.label, aside?.pairs, page.preview, page.report.choices.user.values])
  }

  function sync(next, {problem, confirmation, active} = {}) {
    if (writing || next.current === false) return
    const previous = stable.page
    const before = confirmation && editView(previous)
    const {items, selected} = previous.model
    report = next
    const page = render(items[selected]?.id, problem)
    if (active && active !== previous) {
      if (report.needsChoice) return redraw?.(active, page)
      return redraw?.(active, active)
    }
    // Keep the acknowledged controls live when only the disk stamp changed.
    if (confirmation && previous === page && before === editView(page)) return
    redraw?.(previous, page)
  }

  async function change(command, field, remap = false) {
    if (typeof command === 'string') command = {op:'choose', value:command}
    if (project && !remap && command.op === 'edit' && !report.temporaryOnly) {
      const id = ++revision
      const previous = report
      report = project(report, command)
      const page = render(field)
      writing = true
      pending = pending.then(() => access(command)).then(next => {
        if (id !== revision) return
        writing = false
        sync(next, {confirmation:true})
      }, () => {
        if (id !== revision) return
        writing = false
        sync(previous, {problem:'Could not save. Check the settings file.'})
      })
      return page
    }
    if (project) await pending
    try {
      const next = await access(command)
      if (next.current === false) return
      report = next
    }
    catch {
      if (remap && report.system) return showControls(field, 'Cannot apply this binding. Check for a key conflict.')
      const message = 'Could not apply this change. Review the bindings and settings files.'
      if (report.needsChoice) report = {...report, resetFailed:true}
      return render(field, message)
    }
    if (!remap || report.needsChoice) return render(field)
    return showControls(field, report.conflict ? 'Controls changed. Review the new keys and try again.' : undefined)
  }
  return render(selected, warning)
}
