import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'

const {operation = 'renameSync', when = 'before', occurrence = 1, error, text = 'new'} =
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
  atomic(join(home, 'checkpoint'), text)
  send({saved: true})
} catch (cause) {
  if (!error || cause.code !== error) throw cause
  send({saved: false, code: cause.code})
}
