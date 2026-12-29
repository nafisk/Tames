import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {writeFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

export function snapshot(root, prefix = '') {
  const entries = []
  for (const item of readdirSync(join(root, prefix), {withFileTypes: true})) {
    const name = join(prefix, item.name)
    const path = join(root, name)
    if (item.isDirectory()) entries.push([name + '/', null], ...snapshot(root, name))
    else if (item.isSymbolicLink()) entries.push([name, {link: readlinkSync(path)}])
    else if (item.isFile()) entries.push([name, readFileSync(path)])
    else throw Error('Unexpected fixture entry ' + name)
  }
  return entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}

export function storageFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tames-io-'))
  const dir = join(root, 'data')
  mkdirSync(dir, {mode: 0o700})
  const env = {PATH: process.env.PATH, HOME: root, TMPDIR: root,
    TAMES_HOME: dir, TERMGBA_HOME: dir}
  const active = new Set()
  t.after(async () => {
    for (const writer of active) await writer.kill()
    rmSync(root, {recursive: true, force: true})
  })

  // A child owns each hook. No application code or other test sees a patched fs.
  function writer(options = {}) {
    const script = fileURLToPath(new URL('./storage-writer.mjs', import.meta.url))
    const child = spawn(process.execPath, ['--experimental-ffi', script, JSON.stringify(options)], {
      cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000, killSignal: 'SIGKILL'
    })
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', data => { errors += data })
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
    const done = once(child, 'close').then(([code, signal]) => {
      active.delete(handle)
      if (code !== 0 && !signal) throw Error(errors || 'Fixture writer exited ' + code)
      return {code, signal}
    })
    const handle = {
      done,
      async next() {
        const line = await lines.next()
        if (line.done) throw Error('Missing writer event ' + JSON.stringify(await done))
        return JSON.parse(line.value)
      },
      resume() { child.stdin.end('g') },
      kill() { child.kill('SIGKILL'); return done }
    }
    active.add(handle)
    return handle
  }
  return {root, dir, env, writer, snapshot: () => snapshot(dir)}
}

export function saveFault(t, root) {
  const options = '--import=' + new URL('./save-fault.mjs', import.meta.url)
  for (const [name, value] of Object.entries({NODE_OPTIONS: options, TAMES_HOME: root})) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  return mode => writeFileSync(join(root,'test-save-fault'),mode,{flag:'wx'})
}
