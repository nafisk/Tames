import {menuAction} from '../controls/bindings.mjs'
import {reviewAdd} from './import.mjs'
import {pathPicker} from './picker.mjs'
import {menu} from '../menu.mjs'

const consoleNames = {gba:'Game Boy Advance', gbc:'Game Boy Color', gb:'Game Boy'}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
  return Math.max(1, Math.round(bytes / 1024)) + ' KiB'
}

function confirmSingle(preview, system, back) {
  const item = preview.items[0]
  let pending
  async function commit() {
    try {
      const result = await preview.confirm()
      if (result.status === 'changed') {
        if (result.preview.counts.new === 1 && result.preview.items.length === 1)
          return confirmSingle(result.preview, system, back)
        return reviewAdd(result.preview, system, true)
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
    } catch (error) {
      const warning = error.code === 'ESTALE' ? 'Selection changed. Check the path again.'
        : 'Could not copy this game. Check permissions and disk space.'
      return {kind:'add', system, value:preview.input, warning}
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
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')],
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

export function addGameScreen({system,extensions,consoleName,inspect,previewAt,back='library',...options}) {
  const problem = message => ({kind:'error',message})
  const ext = extensions[0]
  async function review({path,input,signal}) {
    let stat
    try { stat = inspect(path) }
    catch { return problem('Cannot access this path. Check permissions and try again.') }
    if (!stat) return problem('File not found. Check the path and try again.')
    if (stat === 'folder') return problem(options.browser.canReviewFolder
      ? 'Choose one game file. For folders, open Actions and select Review folder.'
      : 'Enter the path to one game file.')
    try {
      const preview = await previewAt(path,input,signal)
      const item = preview.items[0]
      if (item?.status === 'new') return confirmSingle(preview,system,back)
      await preview.cancel()
      if (item?.status === 'duplicate' && item.existingKey)
        return {kind:'library',system,selected:item.existingKey,notice:'Already in your library'}
      return problem(!item || item.status === 'unsupported'
        ? 'Choose a ' + ext + ' file for ' + consoleName + '.'
        : 'Could not read a valid ' + ext + ' game from this file.')
    } catch (error) {
      if (error.code === 'EAMBIGUOUS') return problem('Choose a ZIP containing one game.')
      return problem('Could not inspect this file. Choose a readable ' + extensions.join(' or ') + ' file.')
    }
  }
  return pathPicker({...options,system,extensions,consoleName,review,back})
}
