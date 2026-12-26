import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Use one directory for both launchers so existing checkpoints and locks stay visible.
export function storageRoot(env = process.env) {
  return env.TAMES_HOME || env.TERMGBA_HOME ||
    join(env.HOME || homedir(), 'Library', 'Application Support', 'termgba')
}
export const home = storageRoot()

// Never truncate a working checkpoint, including if the process stops mid-write.
export function atomic(path, bytes) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, bytes, {mode: 0o600, flag: 'wx', flush: true})
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, {force: true})
  }
}

export function demoDirectory(root, id) {
  if (id !== 'stripe-v1' && id !== 'preview') throw Error('Unknown demo')
  mkdirSync(root, {recursive: true, mode: 0o700})
  let dir = root
  for (const part of ['demos', id]) {
    dir = join(dir, part)
    try { mkdirSync(dir, {mode: 0o700}) }
    catch (error) {
      if (error.code !== 'EEXIST' || !lstatSync(dir).isDirectory()) throw error
    }
  }
  return dir
}

export function openSession(id, dir=home) {
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const file = join(dir, id + '.json')
  const lock = file + '.pid'
  if (existsSync(lock)) {
    const owner = Number(readFileSync(lock, 'utf8'))
    if (!Number.isSafeInteger(owner) || owner < 1) throw Error('Invalid session lock at ' + lock)
    let running = true
    try { process.kill(owner, 0) } catch (e) {
      if (e.code !== 'ESRCH') throw e
      running = false
    }
    if (running) throw Error('Session already open. Detach it with D first.')
    rmSync(lock)
  }
  writeFileSync(lock, String(process.pid), {flag:'wx', mode:0o600})
  let closed=false
  return {
    read() {
      if (!existsSync(file)) return null
      const data = JSON.parse(readFileSync(file,'utf8'))
      if (data?.version!==1 || data.id!==id || ![0,1,2,3].includes(data.style) ||
          ![0,1].includes(data.scene) || !Number.isSafeInteger(data.frames) || data.frames<0)
        throw new Error('Invalid saved session, leaving it intact at ' + file)
      return data
    },
    save(data) {
      if (closed) throw Error('Session is closed')
      // Older v1 readers require this field. Always write original colors.
      atomic(file, JSON.stringify({...data,id,version:1,style:0}))
    },
    close() {
      if (closed) return
      closed=true
      rmSync(lock,{force:true})
    }
  }
}
