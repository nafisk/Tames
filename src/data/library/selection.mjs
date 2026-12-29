import {basename, extname} from 'node:path'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {v2Registry as defaultRegistry} from '../../systems/registry.mjs'
import {cancelSource, chooseSource, confirmSource, inspectSource, withSource} from './source.mjs'
import {zipCandidates} from './zip-names.mjs'
import {fitsSize, readZipGame, readZipMatches} from './zip-stream.mjs'

const pending = new WeakMap()
const messages = {
  EAMBIGUOUS: 'Multiple matching games or consoles. Open it in an interactive terminal to choose one.',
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
    const formats = [...new Set((selected ? [selected] : registry.systems)
      .flatMap(profile => profile.extensions))].join(' or ')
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

function matchChoice(choices, archive, index, system) {
  if (system !== undefined && typeof system !== 'string')
    throw error('EINVAL', 'Choose a game from the list.')
  if (!archive) {
    if (index !== null) throw error('EINVAL', 'Choose a game from the list.')
    if (system === undefined) throw error('EAMBIGUOUS')
    const choice = choices.find(row => row.system === system)
    if (!choice) throw error('EINVAL', 'Choose a game from the list.')
    return choice
  }
  if (typeof index !== 'number' || !Number.isSafeInteger(index))
    throw error('EINVAL', 'Choose a game from the list.')
  const matched = choices.filter(row => row.index === index && (system === undefined || row.system === system))
  if (!matched.length) throw error('EINVAL', 'Choose a game from the list.')
  if (matched.length > 1) throw error('EAMBIGUOUS')
  return matched[0]
}

async function inspectMember(source, {index, name, system}, registry, signal, expectedGame) {
  const result = await readZipGame(source, index, {system, registry, signal})
  if (result.name !== name || result.game.system !== system) throw error('ESTALE')
  if (expectedGame) checkGame(result.game, expectedGame)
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
      const plain = await inspectSource(path, {system, registry, signal, interactive})
      const name = basename(plain.path).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '').normalize()
      if (plain.kind === 'choose') {
        const choices = plain.choices.map(({system: id, consoleName}) =>
          Object.freeze({name, index: null, system: id, consoleName}))
        return remember({kind: 'choose', path: plain.path, archive: false, choices: Object.freeze(choices)},
          {plain, registry, name, archive: false})
      }
      return remember({kind: 'ready', ...plain, name, archive: false}, {plain})
    }
    return await withSource(path, async source => {
      const matches = zipCandidates(source, {system, registry})
      if (!matches.length) throw error('EUNSUPPORTED')
      const sized = matches.filter(({entry, system: id}) => fitsSize(entry, registry.profile(id)))
      if (!sized.length) throw error('EZIP')
      if (sized.length === 1) return inspectMember(source, sized[0], registry, signal)
      const members = new Set(sized.map(item => item.index))
      if (members.size === 1) {
        const [{index, name}] = sized
        const {rom, games} = await readZipMatches(source, index, {system, registry, signal})
        if (games.length === 1) {
          const [{system: id, game}] = games
          const {stamp} = source
          return remember({kind: 'ready', path: stamp.path, game, bytes: rom.length,
            name, consoleName: registry.profile(id).name, archive: true}, {stamp, index, registry})
        }
        if (interactive !== true) throw error('EAMBIGUOUS')
        const choices = games.map(({system: id}) =>
          Object.freeze({name, index, system: id, consoleName: registry.profile(id).name}))
        const expectedGames = new Map(games.map(({system: id, game}) => [id, game]))
        const {stamp} = source
        return remember({kind: 'choose', path: stamp.path, archive: true, choices: Object.freeze(choices)},
          {stamp, registry, archive: true, games: expectedGames})
      }
      if (interactive !== true) throw error('EAMBIGUOUS')
      const choices = sized.map(({name, index, system: id}) =>
        Object.freeze({name, index, system: id, consoleName: registry.profile(id).name}))
      const {stamp} = source
      return remember({kind: 'choose', path: stamp.path, archive: true, choices: Object.freeze(choices)},
        {stamp, registry, archive: true})
    }, undefined, {signal})
  } catch (cause) { throw failure(cause, signal, registry, system) }
}

export async function chooseSelection(chooser, index, {signal, system} = {}) {
  const state = consume(chooser, 'choose')
  try {
    if (signal?.aborted) throw error('ABORT_ERR')
    const choice = matchChoice(chooser.choices, state.archive, index, system)
    if (!state.archive) {
      const plain = await chooseSource(state.plain, choice.system, {signal})
      return remember({kind: 'ready', ...plain, name: state.name, archive: false}, {plain})
    }
    const expected = state.games?.get(choice.system)
    return await withSource(state.stamp.path, source =>
      inspectMember(source, choice, state.registry, signal, expected), state.stamp, {signal})
  } catch (cause) {
    if (state.plain) cancelSource(state.plain)
    if (cause?.code === 'EINVAL' && cause.message === 'Choose a game from the list.') throw cause
    throw failure(cause, signal)
  }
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

export async function readArchive({path,index,stamp,system}, {registry = defaultRegistry,signal} = {}) {
  try {
    return await withSource(path, source => {
      if (archiveStamp(source.stamp) !== stamp) throw error('ESTALE')
      return readZipGame(source,index,{registry,system,signal})
    },undefined,{signal})
  } catch (cause) { throw failure(cause,signal) }
}
