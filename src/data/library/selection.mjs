import {basename, extname} from 'node:path'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {v2Registry as defaultRegistry} from '../../systems/registry.mjs'
import {cancelSource, confirmSource, inspectSource, withSource} from './source.mjs'
import {zipCandidates} from './zip-names.mjs'
import {readZipGame} from './zip-stream.mjs'

const pending = new WeakMap()
const messages = {
  EAMBIGUOUS: 'Multiple games in this ZIP. Open it in an interactive terminal to choose one.',
  ENOENT: 'Path not found.',
  EACCES: 'Permission denied. Choose a readable file.',
  EPERM: 'Permission denied. Choose a readable file.',
  ELOOP: 'Choose the original file instead of a link.',
  EINVAL: 'Choose a regular file.',
  EFBIG: 'The file is too large.',
  ERANGE: 'Choose a game within the size limit for this console.',
  EZIP: 'Invalid ZIP or damaged game. Choose another archive.',
  ESTALE: 'The selection changed or expired. Choose the game again.',
  EIDENTITY: 'The game changed. Choose it again.',
  EIO: 'Could not read a valid game. Check the file and try again.'
}
const error = (code, message = messages[code]) => Object.assign(Error(message), {code})

// Filesystem errors may contain literal paths. Never display a thrown value or an abort reason.
function failure(cause, signal, registry, system) {
  if (signal?.aborted)
    return Object.assign(error('ABORT_ERR', 'Selection cancelled.'), {name: 'AbortError'})
  let code
  try { code = cause?.code } catch { /* An arbitrary thrown value may have a throwing getter. */ }
  if (code === 'EUNSUPPORTED' && registry) {
    const selected = registry.systems.find(profile => profile.id === system)
    const formats = (selected ? [selected] : registry.systems).map(profile => profile.extension).join(' or ')
    return error(code, 'No supported game found. Choose a ' + formats + ' file or a .zip containing one.')
  }
  return error(typeof code === 'string' && Object.hasOwn(messages, code) ? code : 'EIO')
}

function remember(token, state) {
  if (token.kind === 'ready') {
    checkGame(token.game)
    Object.freeze(token.game)
  }
  pending.set(token, state)
  return Object.freeze(token)
}

function consume(token, kind) {
  const state = pending.get(token)
  if (!pending.delete(token) || token.kind !== kind) throw error('ESTALE')
  return state
}

export function cancelSelection(token) {
  const state = pending.get(token)
  if (state?.plain) cancelSource(state.plain)
  return pending.delete(token)
}

async function inspectMember(source, {index, name, system}, registry, signal) {
  const result = await readZipGame(source, index, {system, registry, signal})
  if (result.name !== name || result.game.system !== system) throw error('ESTALE')
  const {stamp} = source
  return remember({kind: 'ready', path: stamp.path, game: result.game, bytes: result.rom.length,
    name, consoleName: registry.profile(system).name, archive: true}, {stamp, index, registry})
}

export async function inspectSelection(path,
  {system, registry = defaultRegistry, signal, interactive = false} = {}) {
  try {
    signal?.throwIfAborted()
    if (system !== undefined) registry.profile(system)
    if (typeof path !== 'string' || extname(path).toLowerCase() !== '.zip') {
      const plain = await inspectSource(path, {system, registry, signal})
      const name = basename(plain.path).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '').normalize()
      return remember({kind: 'ready', ...plain, name, archive: false}, {plain})
    }
    return await withSource(path, source => {
      const matches = zipCandidates(source, {system, registry})
      if (!matches.length) throw error('EUNSUPPORTED')
      if (matches.length === 1) return inspectMember(source, matches[0], registry, signal)
      if (interactive !== true) throw error('EAMBIGUOUS')
      const choices = matches.map(({name, index, system}) => Object.freeze({name, index, system}))
      const {stamp} = source
      return remember({kind: 'choose', path: stamp.path, choices: Object.freeze(choices)}, {stamp, registry})
    }, undefined, {signal})
  } catch (cause) { throw failure(cause, signal, registry, system) }
}

export async function chooseSelection(chooser, index, {signal} = {}) {
  const {stamp, registry} = consume(chooser, 'choose')
  const choice = chooser.choices.find(row => row.index === index)
  if (!choice) throw error('EINVAL', 'Choose a game from the list.')
  try {
    return await withSource(stamp.path, source => inspectMember(source, choice, registry, signal), stamp, {signal})
  } catch (cause) { throw failure(cause, signal) }
}

export async function confirmSelection(ready, {signal} = {}) {
  const {plain, stamp, index, registry} = consume(ready, 'ready')
  try {
    if (plain) return {...ready, rom: (await confirmSource(plain, {signal})).rom}
    const {name, game, rom} = await withSource(stamp.path, source =>
      readZipGame(source, index, {system: ready.game.system, registry, signal}), stamp, {signal})
    checkGame(game, ready.game)
    if (name !== ready.name) throw error('ESTALE')
    return {...ready, rom}
  } catch (cause) { throw failure(cause, signal) }
}

// A direct launch crosses process boundaries. Send the checked member index
// and file stamp, never an offset, trusted size, or extraction destination.
function archiveStamp({dev,ino,size,mtimeNs,ctimeNs}) {
  return checksum([dev,ino,size,mtimeNs,ctimeNs].join('/'))
}

export function takeArchive(ready) {
  const {stamp,index} = consume(ready,'ready')
  if (!stamp || !ready.archive) throw error('ESTALE')
  return Object.freeze({path:ready.path,index,stamp:archiveStamp(stamp)})
}

export async function readArchive({path,index,stamp}, {registry = defaultRegistry,signal} = {}) {
  try {
    return await withSource(path, source => {
      if (archiveStamp(source.stamp) !== stamp) throw error('ESTALE')
      return readZipGame(source,index,{registry,signal})
    },undefined,{signal})
  } catch (cause) { throw failure(cause,signal) }
}
