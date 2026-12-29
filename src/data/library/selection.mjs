import {basename, extname} from 'node:path'
import {checkArchive, checkGame, checksum} from '../../contracts/records.mjs'
import {v2Registry as defaultRegistry} from '../../systems/registry.mjs'
import {cancelSource, chooseSource, confirmSource, inspectSource, withSource} from './source.mjs'
import {zipCandidates} from './zip-names.mjs'
import {explainZipHeader, fitsSize, readZipGame, readZipMatches} from './zip-stream.mjs'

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

// A hint for an unsuccessful Add check cannot create a selection token.
export async function importProblem(path, code, {registry = defaultRegistry, system, signal, index}) {
  if (!registry.has(system) || !['EUNSUPPORTED','EIO','ERANGE','EZIP'].includes(code)) return
  const profile = registry.profile(system)
  const suffix = extname(path).toLowerCase()
  function otherConsole(profiles) {
    const names = [...new Set(profiles.map(p => registry.resolve(p.id).label))]
    if (names.length) return 'Different console. Try '+names.join(' or ')+' or choose a '+profile.extension+' game.'
  }
  if (suffix !== '.zip' && code === 'EUNSUPPORTED') return otherConsole(registry.candidates(suffix))
  if (!profile.explainHeader && !(suffix === '.zip' && code === 'EUNSUPPORTED')) return
  try {
    return await withSource(path, async source => {
      if (suffix !== '.zip') {
        if (profile.extensions.includes(suffix) && source.size >= 16) return profile.explainHeader(source.read(0,16),source.size)
        return
      }
      const files = zipCandidates(source,{registry})
      const candidates = files.filter(file => file.system === system && (index == null || file.index === index))
      if (!candidates.length) return otherConsole(files.map(file => registry.profile(file.system)))
      if (profile.explainHeader && candidates.length === 1) return explainZipHeader(source,candidates[0].entry,profile,signal)
    },undefined,{signal})
  } catch { signal?.throwIfAborted() }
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
  if (system !== undefined && typeof system !== 'string') throw error('EINVAL')
  if (!archive) {
    if (index !== null) throw error('EINVAL')
    if (system === undefined) throw error('EAMBIGUOUS')
    const choice = choices.find(row => row.system === system)
    if (!choice) throw error('EINVAL')
    return choice
  }
  if (typeof index !== 'number' || !Number.isSafeInteger(index)) throw error('EINVAL')
  const matched = choices.filter(row => row.index === index && (system === undefined || row.system === system))
  if (!matched.length) throw error('EINVAL')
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
function archiveStamp({path,dev,ino,size,mtimeNs,ctimeNs}, index, {system,digest}) {
  return checksum(JSON.stringify([path,String(dev),String(ino),String(size),String(mtimeNs),String(ctimeNs),
    index,system,digest]))
}

export function takeArchive(ready) {
  const {stamp,index} = consume(ready,'ready')
  if (!stamp || !ready.archive) throw error('ESTALE')
  return Object.freeze({path:ready.path,index,...ready.game,stamp:archiveStamp(stamp,index,ready.game)})
}

export async function readArchive(archive, {registry = defaultRegistry,signal} = {}) {
  try {
    checkArchive(archive)
    const {path,index,stamp,system,digest} = archive
    registry.resolve(system)
    return await withSource(path, async source => {
      if (archiveStamp(source.stamp,index,{system,digest}) !== stamp) throw error('ESTALE')
      const file = await readZipGame(source,index,{system,registry,signal})
      checkGame(file.game,{system,digest})
      return file
    },undefined,{signal})
  } catch (cause) { throw failure(cause,signal) }
}
