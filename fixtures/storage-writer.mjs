import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'

const {operation = 'renameSync', when = 'before', occurrence = 1, error, text = 'new', scenario, transition} =
  JSON.parse(process.argv[2])
const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
if (fs.realpathSync(HOME) !== process.cwd() || TAMES_HOME !== join(HOME, 'data') ||
    TERMGBA_HOME !== TAMES_HOME || fs.lstatSync(TAMES_HOME).isSymbolicLink())
  throw Error('Fixture needs isolated storage')

const {writeSync, readSync} = fs
const send = message => writeSync(1, JSON.stringify(message) + '\n')
const original = fs[operation]
let calls = 0
function stop() {
  if (error) throw Object.assign(Error('Injected ' + error), {code: error})
  send({operation, when, occurrence, HOME, TAMES_HOME, TERMGBA_HOME})
  // Wait inside the synchronous system call wrapper, including after rename
  // but before the writer can run any cleanup or acknowledge success.
  const permit = Buffer.alloc(1)
  if (readSync(0, permit) !== 1 || permit.toString() !== 'g') throw Error('Lost test parent')
}
fs[operation] = function (...args) {
  if (++calls !== occurrence) return original(...args)
  if (when === 'before') stop()
  const result = original(...args)
  if (when === 'after') stop()
  return result
}
syncBuiltinESMExports()
const {atomic, home} = await import('../session.mjs')
try {
  const game = {system: 'gba', digest: 'a'.repeat(64)}
  if (scenario === 'catalog') {
    const {libraryEntry, updateCatalog} = await import('../library/catalog.mjs')
    await updateCatalog(home, catalog => {
      if (text === 'create') {
        catalog.entries.push(libraryEntry(game, '/fixtures/a.gba', 1))
        return
      }
      const row = catalog.entries.find(entry => entry.game.digest[0] === text[0])
      if (text.endsWith('hide')) {
        row.hidden = true
        row.visibility = catalog.revision + 1
      } else row.favorite = true
    })
  } else if (scenario === 'transition') {
    const {lockGame} = await import('../storage/lock.mjs')
    const {commitTransition} = await import('../storage/transition.mjs')
    const lock = lockGame(game)
    try { commitTransition(lock, 'load', transition.base, transition.next, transition.id) }
    finally { lock.close({abandon: true}) }
  } else if (scenario === 'generation') {
    const {lockGame} = await import('../storage/lock.mjs')
    const {capture} = await import('./records.mjs')
    const {stageGeneration} = await import('../storage/generation.mjs')
    const lock = lockGame(game)
    try { stageGeneration(lock, capture()) }
    finally { lock.close() }
  } else if (scenario === 'offline') {
    const {stageOffline} = await import('../storage/offline.mjs')
    stageOffline(game, home, join(HOME, 'upgrade'))
  } else if (scenario === 'barrier') {
    const {beginMigration} = await import('../storage/legacy.mjs')
    const owner = beginMigration(home)
    try { owner.fence(game) }
    finally { owner.close() }
  } else atomic(join(home, 'checkpoint'), text)
  send({saved: true})
} catch (cause) {
  if (!error || cause.code !== error) throw cause
  send({saved: false, code: cause.code})
}
