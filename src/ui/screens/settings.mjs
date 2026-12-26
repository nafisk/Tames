import {openSettings} from '../../data/settings.mjs'
import {viewport} from '../../terminal/geometry.mjs'
import {videoOptions} from '../../app/launch.mjs'
import {preflight} from '../../terminal/video.mjs'
import {bindings} from '../controls/bindings.mjs'
import {controls, controlMap} from '../controls/controls.mjs'
import {menu} from '../menu.mjs'

const fields = {
  layout: 'Screen size',
  video: 'Renderer',
  smooth: 'Edge smoothing',
  statusRow: 'Status bar',
  volume: 'Game volume',
  muted: 'Mute',
  speedMode: 'Fast-forward',
  muteFastForward: 'Mute at 4×'
}
const groupStarts = new Set(['volume', 'speedMode', 'controls'])
const options = {layout:['fit', 'fill', 'integer'], video:['sharp', 'fast', 'blocks'], speedMode:['hold', 'toggle']}
const capitalize = s => s[0].toUpperCase() + s.slice(1)
const scopeLabel = scope => scope === 'user' ? 'All games' : 'This game'

function volumeMeter(percent) {
  const filled = Math.round(percent / 10)
  return '█'.repeat(filled) + '░'.repeat(10 - filled)
}

function formatField(id, value) {
  if (id === 'volume') return {meter: volumeMeter(value), action: value + '%'}
  if (typeof value === 'boolean') return {action: value ? 'On' : 'Off'}
  return {action: '< ' + capitalize(String(value)) + ' >'}
}

function keyReference(report) {
  const keys = bindings(report)
  const first = action => keys.name(action).split(' / ')[0]
  return [
    ['A / B', first('a') + ' / ' + first('b')],
    ['L / R', first('l') + ' / ' + first('r')],
    ['Start / Select', first('start') + ' / ' + first('select')],
    ['Fast-forward', first('fastForward')],
    ['Pause', 'Esc'],
    ['Detach', first('detach')]
  ]
}

export function previewSettings(settings, pane = {}, frame = {width:240, height:160}) {
  const {video, layout, hideHud} = videoOptions(settings, pane)
  const {columns = 80, rows = 24, pixels, capacity} = pane.state ?? {}
  const boxFor = exact => viewport(Math.max(1, columns), Math.max(1, rows), pixels, layout, hideHud, frame, exact)
  const check = box => preflight({protocol:pane.protocol, video, columns, rows, capacity, reason:pane.reason,
    width:box.pixelWidth, height:box.pixelHeight, sourceWidth:frame.width, sourceHeight:frame.height})
  let box = boxFor(video === 'Sharp')
  let plan = check(box)
  if (box.layout === 'Integer' && plan.video !== 'Sharp') {
    box = boxFor(false)
    plan = check(box)
  }
  if (hideHud && plan.reason)
    return previewSettings({...settings, requested:{...settings.requested, statusRow:true}}, pane, frame)
  const actual = {...settings.actual, layout:box.layout.toLowerCase(), video:plan.video.toLowerCase()}
  const reasons = {...settings.reasons}
  if (box.reason) reasons.layout = box.reason
  if (plan.reason) reasons.video = plan.reason
  if (actual.smooth && (plan.video !== 'Sharp' || box.contentWidth <= frame.width || box.contentHeight <= frame.height)) {
    actual.smooth = false
    reasons.smooth = 'Smoothing needs enlarged Sharp output.'
  }
  if (pane.audio && pane.audio.status !== 'available') {
    actual.muted = true
    reasons.muted = 'Audio output unavailable. Retry audio.'
  }
  const size = plan.protocol === 'blocks' ? box.width + '×' + box.height + ' cells' : box.contentWidth + '×' + box.contentHeight
  return {box, plan, actual, reasons, size, caption:frame.width + '×' + frame.height + ' → ' + size + ' · ' + plan.video}
}

function resetDialog(report, scope, apply, back) {
  return Object.assign(menu('reset', {
    mode: 'form',
    title: 'Back up and reset',
    consequence: 'Copy the current settings for ' + scopeLabel(scope) + ', then remove these overrides. Keep all game saves.',
    items: [{id:'cancel', label:'Cancel'}, {id:'reset', label:'Back up and reset'}],
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back,
    select: item => item.id === 'cancel' ? {kind:back} : apply({op:'reset', scope, confirmed:true,
      stamp:report.choices[scope].stamp, game:report.game})
  }), {owner:'confirm'})
}

export function settingsChoice(report, {apply, back = 'home'} = {}) {
  const scope = report.errors[0].scope
  const items = [{id:'cancel', label:'Cancel'}]
  if (report.lastGood.includes(scope)) items.push({id:'last-good', label:'Use last good settings'})
  items.push({id:'defaults', label:'Use safe defaults'}, {id:'reset', label:'Back up and reset ' + scopeLabel(scope)})
  const message = report.errors.map(error => scopeLabel(error.scope) + ' · ' + error.field + ' ' + error.code).join(' · ')
  const request = apply ?? (choice => ({kind:'retry-settings', choice}))
  return menu('settings-choice', {
    mode: 'form',
    title: 'Check settings',
    items,
    requireDescription: true,
    warning: (report.resetFailed ? 'Reset failed. ' : '') + message + '. Changes will be temporary.',
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back,
    decorate: item => {
      const defaults = item.id === 'defaults' || !report.lastGood.includes(scope)
      const map = defaults ? {actual:{bindings:report.defaults}} : report
      return {description:(defaults ? 'Safe defaults · ' : 'Last good · ') + controlMap(map)}
    },
    select: item => {
      if (item.id === 'cancel') return {kind:back}
      if (item.id === 'reset') return resetDialog(report, scope, request, 'settings-choice')
      return request(item.id)
    }
  })
}

export async function settingsMenu({play, root, pane, frame, preferences, scope = play ? 'game' : 'user',
  selected, back = play ? 'pause' : 'home', warning} = {}) {
  const source = preferences ?? (!play && openSettings({root}))
  const access = play ? play.preferences : source.command
  let report = await access({op:'read'})
  if (!report.choices[scope]) scope = 'user'
  const legacy = pane?.source !== 'kitty'

  function render(field, problem) {
    if (!report.choices[scope]) scope = 'user'
    if (report.needsChoice) return settingsChoice(report, {back, apply:choice =>
      change(typeof choice === 'string' ? {op:'choose', value:choice} : choice)})
    const preview = previewSettings(report, pane, frame)
    const items = report.choices.game ? [{id:'scope', label:'Apply to', action:'< ' + scopeLabel(scope) + ' >'}] : []
    for (const [id, label] of Object.entries(fields)) {
      items.push({id, label, groupBreak:groupStarts.has(id), ...formatField(id, preview.actual[id])})
    }
    items.push({id:'controls', label:'Controls', groupBreak:true, action:'↵'})
    items.push({id:'setup', label:'Check setup', action:'↵'})
    items.push({id:'reload', label:'Reload settings'})
    for (const name of new Set(report.errors.map(error => error.scope)))
      items.push({id:'reset-' + name, label:'Back up and reset ' + scopeLabel(name)})
    const error = report.errors[0]
    const message = problem || (error && scopeLabel(error.scope) + ' · ' + error.field + ' ' + error.code + '. Temporary changes only.')

    const aside = frame
      ? {art:'frame', frame, label:preview.caption}
      : {pairs:keyReference(report), label:'Customize keys in Controls'}

    const page = menu('settings', {
      title: 'Settings',
      kickerRight: scopeLabel(scope),
      leftWidth: 46,
      fixedNote: true,
      items,
      selected: items.findIndex(item => item.id === field),
      warning: message,
      playing: !!play,
      aside,
      hint: '↑ ↓ Move    ← → Adjust    Backspace Reset    Esc Back',
      shortHint: '← → Adjust    Esc Back'
    }, {
      back,
      decorate: item => {
        const id = item?.id
        const isAction = !Object.hasOwn(fields, id) && id !== 'scope'
        const footer = isAction
          ? [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Open'}, {key:'Esc', label:'Back'}]
          : [{key:'↑ ↓', label:'Move'}, {key:'← →', label:'Adjust'}, {key:'⌫', label:'Reset'}, {key:'Esc', label:'Back'}]
        const shortFooter = isAction
          ? [{key:'Enter', label:'Open'}, {key:'Esc', label:'Back'}]
          : [{key:'← →', label:'Adjust'}, {key:'Esc', label:'Back'}]
        if (!Object.hasOwn(fields, id)) return {footer, shortFooter}
        const notes = [preview.reasons[id],
          id === 'speedMode' && legacy && 'Legacy terminal repeat active · Toggle available.'
        ].filter(Boolean)
        return {footer, shortFooter, description:notes.length ? notes.join(' · ') : undefined}
      },
      select: item => adjust(item.id, 1),
      shortcut(key) {
        const id = items[page.model.selected].id
        if (key.name === 'backspace' && Object.hasOwn(fields, id))
          return change({op:'edit', scope, field:id}, id)
        if (['left', 'right'].includes(key.name) && (id === 'scope' || Object.hasOwn(fields, id)))
          return adjust(id, key.name === 'left' ? -1 : 1)
      }
    })
    return Object.assign(page, {scope, report, preview, controls:showControls})
  }

  function showControls(selected) {
    return controls(report, {scope, legacy, selected, change:(command, id) => change(command, id, true)})
  }

  function adjust(field, direction) {
    if (field === 'scope') { scope = scope === 'user' ? 'game' : 'user'; return render(field) }
    if (field === 'controls') return showControls()
    if (field === 'setup') return {kind:'setup'}
    if (field === 'reload') return change({op:'reload'}, field)
    if (field.startsWith('reset-')) return resetDialog(report, field.slice(6), change, 'settings')
    const currentScope = report.choices[scope] ? scope : 'user'
    const before = report.choices[currentScope].values[field]
    const range = options[field]
    const value = range ? range[(range.indexOf(before) + direction + range.length) % range.length]
      : field === 'volume' ? Math.max(0, Math.min(100, before + 10 * direction)) : !before
    if (before !== value) return change({op:'edit', scope:currentScope, field, value}, field)
  }

  async function change(command, field, remap = false) {
    if (typeof command === 'string') command = {op:'choose', value:command}
    try { report = await access(command) }
    catch {
      const message = 'Could not apply this change. Review the bindings and settings files.'
      return report.needsChoice ? settingsChoice({...report, resetFailed:true}, {back, apply:change}) : render(field, message)
    }
    return remap ? showControls(field) : render(field)
  }
  return render(selected, warning)
}
