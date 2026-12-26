import fs from 'node:fs'
import {resolve} from 'node:path'
import {home} from '../../data/root.mjs'
import {pastedPath} from '../../data/library/import.mjs'
import {previewSelection} from '../../data/preview.mjs'
import {reviewAdd} from './import.mjs'
import {textField} from '../field.mjs'
import {menu} from '../menu.mjs'

const consoleNames = {gba:'Game Boy Advance', gbc:'Game Boy Color', gb:'Game Boy'}
const extensions = {gba:'.gba', gbc:'.gbc', gb:'.gb'}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
  return Math.max(1, Math.round(bytes / 1024)) + ' KiB'
}

function confirmSingle(preview, root, system, back) {
  const item = preview.items[0]
  let pending
  async function commit() {
    try {
      const result = await preview.confirm()
      if (result.status === 'changed') {
        if (result.preview.counts.new === 1 && result.preview.items.length === 1)
          return confirmSingle(result.preview, root, system, back)
        return reviewAdd(item.path, preview.input, root, {system})
      }
      if (result.status === 'added' && result.count > 0) {
        const notice = result.restored ? 'Added · Save restored'
          : result.upgraded ? 'Copied into Tames library'
          : 'Game added'
        return {kind:'library', system, selected:result.selected, notice}
      }
      if (result.duplicate) {
        return {kind:'library', system, selected:result.duplicate, notice:'Already in your library'}
      }
      return {kind:'add', system, value:preview.input, warning:'Nothing new to add.'}
    } catch {
      return {kind:'add', system, value:preview.input, warning:'Could not copy this game. Check permissions and disk space.'}
    }
  }
  async function edit() {
    await preview.cancel()
    return {kind:'add', system, value:preview.input}
  }
  const summary = [
    item.consoleName ?? consoleNames[system],
    formatSize(item.bytes),
    item.upgradeLinked ? 'Copies your linked game into Tames · Original stays untouched'
      : item.restored ? 'Copies into Tames · Restores verified saved progress'
      : 'Copies into Tames library · Original stays untouched'
  ].join(' · ')
  const page = menu('add-confirm', {
    mode: 'form',
    title: 'Copy ' + item.title + '?',
    description: summary,
    requireDescription: true,
    items: [
      {id:'confirm', label:item.upgradeLinked ? 'Copy into Tames' : 'Copy game'},
      {id:'edit', label:'Edit path'},
      {id:'cancel', label:'Cancel'}
    ],
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back,
    select: choice => pending ??= choice.id === 'confirm' ? commit()
      : choice.id === 'edit' ? edit()
      : preview.cancel().then(() => ({kind:back, system}))
  })
  const origHandle = page.handle
  page.handle = command => command?.type === 'cancel'
    ? (pending ??= preview.cancel().then(() => ({kind:back, system})))
    : origHandle(command)
  return page
}

export function addGameScreen({root = home, system = 'gba', cwd = process.cwd(), value = '',
  warning, back = 'library'} = {}) {
  const directory = resolve(cwd)
  const ext = extensions[system] ?? '.gba'
  const consoleName = consoleNames[system] ?? system.toUpperCase()
  const field = textField(value)
  let notice = warning
  let busy

  async function submit() {
    if (!field.value.trim()) {
      notice = 'Paste or type a path to a ' + ext + ' file.'
      return {kind:'paint'}
    }
    let resolved
    try { resolved = pastedPath(field.value, directory) }
    catch {
      notice = 'Enter a valid path with matching quotes.'
      return {kind:'paint'}
    }
    let stat
    try { stat = fs.lstatSync(resolved, {throwIfNoEntry:false, bigint:true}) }
    catch {
      notice = 'Cannot access this path. Check permissions and try again.'
      return {kind:'paint'}
    }
    if (!stat) {
      notice = 'File not found. Check the path and try again.'
      return {kind:'paint'}
    }
    try {
      const preview = previewSelection(resolved, field.value, root, {system, copy:true})
      if (stat.isDirectory()) return reviewAdd(resolved, field.value, root, {system})
      const item = preview.items[0]
      if (!item) {
        notice = 'Choose a ' + ext + ' file for ' + consoleName + '.'
        return {kind:'paint'}
      }
      if (item.status === 'duplicate' && item.existingKey) {
        await preview.cancel()
        return {kind:'library', system, selected:item.existingKey, notice:'Already in your library'}
      }
      if (item.status !== 'new') {
        await preview.cancel()
        notice = item.status === 'unsupported'
          ? 'Choose a ' + ext + ' file for ' + consoleName + '.'
          : 'Could not read a valid ' + ext + ' game from this file.'
        return {kind:'paint'}
      }
      return confirmSingle(preview, root, system, back)
    } catch {
      notice = 'Could not inspect this file. Choose a readable, uncompressed ' + ext + ' file.'
      return {kind:'paint'}
    }
  }

  function handle(command) {
    if (busy || !command) return
    if (command.type === 'cancel') return {kind:back, system}
    if (command.type === 'ui' && !command.key.ctrl && !command.key.meta &&
        command.key.name === 'return' && !command.repeated) {
      busy = submit().finally(() => { busy = undefined })
      return busy
    }
    const edited = field.handle(command)
    if (edited === undefined) return
    notice = edited ? undefined : 'Enter one path without control characters.'
    return {kind:'paint'}
  }

  return {
    screen: 'add',
    owner: 'field',
    handle,
    get value() { return field.value },
    get model() {
      return {
        mode: 'form',
        compactAction: true,
        title: 'Add game',
        description: 'Paste a path to a ' + ext + ' file. Tames keeps a copy for ' + consoleName + '. Your original stays where it is.',
        warning: notice,
        field: field.cursor,
        placeholder: '~/Games/Emerald' + ext,
        items: [{id:'submit', label:'Review path'}],
        selected: 0,
        footer: [
          {key:'Enter', label:'Review'},
          {key:'Ctrl+U', label:'Clear'},
          {key:'Esc', label:'Cancel'}
        ],
        shortFooter: [{key:'Enter', label:'Review'}, {key:'Esc', label:'Cancel'}],
        hint: 'Enter Review    Ctrl+U Clear    Esc Cancel',
        shortHint: 'Enter Review    Esc Cancel'
      }
    }
  }
}
