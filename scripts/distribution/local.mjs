import fs from 'node:fs'
import {basename, join, resolve} from 'node:path'
import {homedir} from 'node:os'
import {bundle, checkPlayer} from './bundle.mjs'

const prefix = resolve(process.env.TAMES_PREFIX || join(homedir(), '.local'))
const base = join(prefix,'opt/tames')
const bin = join(prefix,'bin')
const launcher = join(bin,'tames')
const target = join(base,'current/tames')
const lock = join(base,'.installing')
const stat = file => fs.lstatSync(file,{throwIfNoEntry:false})
const link = file => stat(file)?.isSymbolicLink() && fs.readlinkSync(file)
function ownedAlias(file) {
  const dest = link(file)
  return dest && (dest === target || (resolve(bin,dest) === launcher && link(launcher) === target))
}

function release(slot) {
  const path = join(base,slot)
  if (!stat(path)) return
  const name = link(path)
  if (!name || !/^build-[a-zA-Z0-9]+$/.test(name) || !stat(join(base,name))?.isDirectory() ||
      !stat(join(base,name,'.tames-local'))?.isFile()) throw Error('Unmanaged installation at ' + path)
  return name
}

function point(slot, name) {
  const path = join(lock,slot)
  fs.symlinkSync(name,path)
  fs.renameSync(path,join(base,slot))
}

function change(action) {
  const current = release('current')
  const previous = release('previous')
  const alias = join(bin,'termgba')
  if (action === 'uninstall') {
    if (current && ownedAlias(alias)) fs.unlinkSync(alias)
    if (link(launcher) === target) fs.unlinkSync(launcher)
    for (const slot of ['current','previous']) {
      if (stat(join(base,slot))) fs.unlinkSync(join(base,slot))
    }
    for (const name of [current, previous]) if (name) fs.rmSync(join(base,name),{recursive:true})
    console.log('Removed local Tames builds. Player data preserved.')
    return
  }
  if (stat(launcher) && link(launcher) !== target) throw Error('Existing launcher at ' + launcher)
  if (action === 'rollback' && (!current || !previous)) throw Error('No previous installation.')
  const build = action === 'install' ? fs.mkdtempSync(join(base,'build-')) : join(base,previous)
  let linked = false
  try {
    if (action === 'install') {
      bundle(build,process.argv.includes('--fetch-runtime'))
      fs.writeFileSync(join(build,'.tames-local'),'1\n')
    } else checkPlayer(build)
    if (!stat(launcher)) {
      fs.symlinkSync(target,launcher)
      linked = true
    }
    if (current) point('previous',current)
    point('current',basename(build))
  } catch (error) {
    if (linked) fs.unlinkSync(launcher)
    if (action === 'install') fs.rmSync(build,{recursive:true,force:true})
    throw error
  }
  if (action === 'install' && previous && previous !== current)
    fs.rmSync(join(base,previous),{recursive:true})
  console.log('Ready at ' + launcher)
}

try {
  const action = process.argv[2]
  if (!['install','uninstall','rollback'].includes(action)) throw Error('Unknown action.')
  process.umask(0o077)
  if (action === 'install') {
    fs.mkdirSync(base,{recursive:true})
    fs.mkdirSync(bin,{recursive:true})
  }
  if (action === 'uninstall' && !stat(base)) process.exit(0)
  const dir = fs.lstatSync(base)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022))
    throw Error('Use a local Tames directory owned by this account.')
  fs.mkdirSync(lock)
  try { change(action) }
  finally { fs.rmSync(lock,{recursive:true,force:true}) }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
