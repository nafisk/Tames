// Model just the v1 stale-marker race. The parent puts barriers between
// observing the stale file, unlinking it and claiming a replacement.
import {readFileSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const file = join(process.env.TAMES_HOME, 'fixture.json.pid')
process.on('message', action => {
  if (action === 'observe') return process.send(readFileSync(file, 'utf8'))
  if (action === 'unlink') unlinkSync(file)
  else if (action === 'claim') writeFileSync(file, String(process.pid), {flag: 'wx', mode: 0o600})
  else throw Error('Invalid test command')
  process.send(action)
})
process.send('ready')
