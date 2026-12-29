import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'

const {operation = 'renameSync', when = 'before', occurrence = 1, error, text = 'new', scenario, transition, offline} =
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
let milestone
if (scenario !== 'worker') fs[operation] = function (...args) {
  if (scenario === 'convert') {
    const result = original(...args)
    if (milestone?.()) stop()
    return result
  }
  if (++calls !== occurrence) return original(...args)
  if (when === 'before') stop()
  const result = original(...args)
  if (when === 'after') stop()
  return result
}
syncBuiltinESMExports()
const {home} = await import('../../src/data/root.mjs')
try {
  const game = {system: 'gba', digest: 'a'.repeat(64)}
  if (scenario === 'worker') {
    const {runWorker} = await import('./crash-checkpoint.mjs')
    await runWorker(home,{text,occurrence,when})
  } else if (scenario === 'convert') {
    const {lockGame} = await import('../../src/data/lock.mjs')
    const {readGba} = await import('../../src/systems/identity.mjs')
    const {convertLegacy} = await import('../../src/data/upgrade/migrate.mjs')
    const file = readGba(join(HOME, 'fixture.gba'))
    const lock = lockGame(file.identity, offline ? join(HOME, 'upgrade') : home)
    milestone = () => {
      const has = name => fs.existsSync(join(lock.dir, name))
      if (text === 'initial') return has('game.json')
      if (text === 'rollback') return has('v1')
      if (text === 'generation') return has('generations') &&
        fs.readdirSync(join(lock.dir, 'generations')).some(name => !name.startsWith('.'))
      if (text === 'backup') return has('settings.last-good.json')
      if (text === 'settings') return has('settings.json')
      if (text === 'previous') return has('game.previous.json')
      return has('game.json') && fs.readFileSync(join(lock.dir, 'game.json'), 'utf8')
        .includes('"' + text + '"')
    }
    const {trialService} = await import('../../src/data/storage/trial.mjs')
    const {runTrial} = await import('../../src/app/controller.mjs')
    try { await convertLegacy(lock,file.rom,undefined,trialService(runTrial)) }
    finally { lock.close({abandon: true}) }
  } else if (scenario === 'catalog') {
    const {libraryEntry, updateCatalog} = await import('../../src/data/library/catalog.mjs')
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
    const {lockGame} = await import('../../src/data/lock.mjs')
    const {commitTransition} = await import('../../src/data/storage/transition.mjs')
    const lock = lockGame(game)
    try { commitTransition(lock, 'load', transition.base, transition.next, transition.id) }
    finally { lock.close({abandon: true}) }
  } else if (scenario === 'generation') {
    const {lockGame} = await import('../../src/data/lock.mjs')
    const {capture} = await import('./records.mjs')
    const {stageGeneration} = await import('../../src/data/storage/generation.mjs')
    const lock = lockGame(game)
    try { stageGeneration(lock, capture()) }
    finally { lock.close() }
  } else if (scenario === 'offline') {
    const {stageOffline} = await import('../../src/data/upgrade/convert.mjs')
    stageOffline(game, home, join(HOME, 'upgrade'))
  } else if (scenario === 'barrier') {
    const {beginMigration} = await import('../../src/data/upgrade/legacy.mjs')
    const owner = beginMigration(home)
    try { owner.fence(game) }
    finally { owner.close() }
  } else {
    const {atomic} = await import('../../src/diagnostics/session.mjs')
    atomic(join(home, 'checkpoint'), text)
  }
  send({saved: true})
} catch (cause) {
  if (!error || cause.code !== error) throw cause
  send({saved: false, code: cause.code})
}
