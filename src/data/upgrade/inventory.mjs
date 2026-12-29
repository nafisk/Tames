import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {gba} from '../../systems/profile.mjs'
import {gb, gbc} from '../../systems/gb-profile.mjs'
import {checkPrivateDirectory, hashPrivate, readPrivate} from '../files.mjs'
import {gameKey, peekCatalog, peekCatalogV2} from '../library/catalog.mjs'
import {verifyManagedOwnership} from '../library/managed.mjs'
import {inspectIndexes, ownedIndexesV2, verifyReferences} from '../storage/index.mjs'
import {verifyBarrier} from './legacy.mjs'

const pending = new Set(['catalog.pending.json','transition.json','import.json'])
const guards = ['migration.lock','settings.lock','catalog.lock']
const flatSave = /^[0-9a-f]{64}\.(json|srm|json\.pid)$/
const gameFolder = /^games\/gba\/([a-f0-9]{64})$/
const maximum = 64 << 20
const fail = message => { throw Object.assign(Error(message),{code:'ERECOVERY'}) }

export function assertPreparing(lease) {
  lease.assertHeld()
  if (!lease.exclusive) throw Error('Exclusive preparation required.')
}

// Store identities as decimal strings so that JSON never rounds an inode.
// Directory membership is part of the inventory, including empty folders.
export function inventoryTree(root, omit = new Set()) {
  const entries = []
  function visit(name, depth) {
    const path = join(root,name)
    const stat = fs.lstatSync(path,{bigint:true})
    const dir = stat.isDirectory()
    const mode = Number(stat.mode & 0o7777n)
    if (depth > 12 || entries.length >= 250000 || stat.uid !== BigInt(process.getuid()) ||
        (!dir && (!stat.isFile() || stat.nlink !== 1n)) ||
        (dir ? mode !== 0o700 && mode !== 0o500 : mode !== 0o600 && mode !== 0o400))
      fail('Unsafe storage entry. Check permissions, ownership and links.')
    const item = {name,dir,mode,uid:Number(stat.uid),dev:String(stat.dev),ino:String(stat.ino)}
    if (depth && item.dev !== entries[0].dev) fail('Keep all storage on one volume.')
    entries.push(item)
    if (dir) {
      checkPrivateDirectory(path)
      const children = fs.readdirSync(path).sort()
      for (const child of children) {
        const rel = join(name,child)
        if (!omit.has(rel)) visit(rel,depth+1)
      }
      if (!isDeepStrictEqual(children,fs.readdirSync(path).sort())) fail('Folder membership changed.')
    } else {
      item.size = Number(stat.size)
      item.hash = hashPrivate(path,maximum)
    }
    const after = fs.lstatSync(path,{bigint:true})
    if (after.ino !== stat.ino || after.dev !== stat.dev || after.ctimeNs !== stat.ctimeNs)
      fail('Storage changed during inspection.')
  }
  visit('',0)
  return entries
}

function inspectGame(root, files, game, listed) {
  const name = 'games/'+gameKey(game)
  const state = inspectIndexes(join(root,name),game)
  if (state.journal || (!state.empty && (!state.paired || !files.has(name+'/session.lock'))) ||
      state.current.index?.migration?.phase === 'staged')
    fail('Repair the interrupted or incomplete game before preparing storage.')
  return {game,listed,revision:state.current.index?.revision ?? null,
    previous:state.previous.index?.revision ?? null}
}

export function inventoryHome(lease) {
  assertPreparing(lease)
  const dir = lease.dir
  const entries = inventoryTree(dir)
  const files = new Map(entries.map(item => [item.name,item]))
  const has = name => files.has(name)
  const games = []
  let flat = false
  for (const {name,mode,dir:isDir} of entries) {
    const parts = name.split('/')
    if (isDir && (guards.includes(name) || parts.at(-1) === 'session.lock' ||
        ['config.json','config.last-good.json'].includes(name))) fail('Expected a private file.')
    if (mode !== (isDir ? 0o700 : 0o600) || pending.has(parts.at(-1)) ||
        ['format.json','upgrade.json','rollback/v1','rollback/config-v1'].includes(name) ||
        /^(?:\.catalog-|\.initial-|\.import-|\.upgrade-)/.test(parts.at(-1)))
      fail('Finish the pending operation or inspect storage before upgrading.')
    if (flatSave.test(name)) flat = true
    if (parts[0] === 'games') {
      const match = gameFolder.exec(name)
      if (parts[1] && parts[1] !== 'gba' || parts.length === 3 && (!match || !isDir) ||
          parts.length < 3 && !isDir) fail('Unrecognized game folder.')
      if (match) games.push({system:'gba',digest:match[1]})
    }
    if (name.endsWith('.json.pid')) {
      if (!isDir) fail('Old PID found. Stop the old player and use offline migration.')
      verifyBarrier(dir,{system:'gba',digest:name.slice(0,-9)})
    }
  }
  const settings = has('config.json') || has('config.last-good.json')
  if (settings && !has('settings.lock')) fail('Missing settings lock. Inspect the original preferences.')
  if (entries.some(item => item.name.endsWith('.json.pid') || item.name.endsWith('/v1')) &&
      !has('migration.lock')) fail('Missing migration lock. Inspect the original saves.')
  const marker = files.get('catalog.lock')
  if (marker?.size && readPrivate(join(dir,'catalog.lock'),1).toString() !== '1')
    fail('Invalid library marker. Inspect both copies.')
  const catalog = peekCatalog(dir)
  const listed = new Set(catalog.entries.map(entry => gameKey(entry.game)))
  const stores = games.map(game => inspectGame(dir,files,game,listed.has(gameKey(game))))
  const snapshot = catalog.revision || games.length ? 'v1' : settings ? 'config-v1' : null
  const kind = catalog.revision ? 'catalog' : games.length ? 'unlisted' : flat ? 'flat' :
    settings ? 'settings' : 'new'
  const locks = Object.fromEntries(guards.map(name => [name,!has(name) ? 'absent' :
    files.get(name).size ? 'initialized' : 'empty']))
  const space = reserveSpace(dir,entries,snapshot)
  lease.assertHeld()
  return {kind,snapshot,flat,settings,locks,revision:catalog.revision,stores,entries,space}
}

function reserveSpace(dir, entries, snapshot) {
  // Reserve a second copy plus space for both catalog and index successors,
  // setup records and their atomic replacements. Only v1 omits ROMs.
  let required = (1 << 20) + 3 * Buffer.byteLength(JSON.stringify(entries))
  for (const item of entries) {
    if (item.name.startsWith(snapshot === 'pre-m2' ? 'rollback/' : 'roms/')) continue
    if (snapshot) required += (item.size ?? 0) + 4096
    if (/(^|\/)(game(\.previous)?|library(\.backup)?|config(\.last-good)?)\.json$/.test(item.name))
      required += 3 * (item.size + 4096)
  }
  const {bavail,bsize} = fs.statfsSync(dir,{bigint:true})
  const available = bavail*bsize
  if (!Number.isSafeInteger(required) || available < BigInt(required))
    throw Object.assign(Error('Free space before upgrading. Keep the original saves.'),{code:'ENOSPC'})
  return {required,available:String(available)}
}

// Only first-use empty lock files may appear between the two observations.
export function claimInventory(lease, original) {
  assertPreparing(lease)
  const games = original.stores.map(store => store.game)
  // Never treat a lock observed before admission as a first-use candidate.
  for (const item of original.entries) if (item.name.endsWith('.lock') || item.dir) {
    const stat = fs.lstatSync(join(lease.dir,item.name),{bigint:true})
    if (String(stat.dev) !== item.dev || String(stat.ino) !== item.ino || stat.mode & 0o077n)
      fail('Folder or lock changed before preparation.')
  }
  const held = lease.claim({games})
  const entries = inventoryTree(lease.dir)
  const expected = new Map(original.entries.map(item => [item.name,item]))
  const allowed = new Set([...guards,...games.map(game => 'games/'+gameKey(game)+'/session.lock')])
  for (const item of entries) {
    if (expected.has(item.name)) {
      if (!isDeepStrictEqual(item,expected.get(item.name))) fail('Storage changed before locking.')
      expected.delete(item.name)
    } else if (!allowed.has(item.name) || item.size !== 0 || item.mode !== 0o600)
      fail('Unexpected storage entry before locking.')
  }
  if (expected.size) fail('Missing storage entry before locking.')
  for (const {game} of original.stores) {
    const lock = held.sessions.get(gameKey(game))
    const {current,previous} = inspectIndexes(lock.dir,game)
    for (const copy of [current,previous]) if (copy.index) verifyReferences(lock,copy.index)
    lock.assertHeld()
  }
  for (const lock of Object.values(held.guards)) lock.assertHeld()
  return {...held,entries}
}

// These are the v0.1.0 file formats, independent of which systems can play.
const profiles = Object.freeze({gba,gb,gbc})
export const releasedProfiles = Object.freeze({
  has: system => Object.hasOwn(profiles,system),
  profile: system => profiles[system]
})

function validReleasedCopy(dir, row) {
  if (row.managedCopy) return verifyManagedOwnership(dir,row,{registry:releasedProfiles}).verified
  // A legacy canonical path establishes content identity only. Never follow
  // external links or manufacture an ownership proof for a path.
  if (!row.path?.startsWith(join(dir,'roms')+'/')) return true
  const {system,digest} = row.game
  if (!releasedProfiles.has(system)) return false
  const profile = releasedProfiles.profile(system)
  const path = join(dir,'roms',system,digest+profile.extension)
  if (row.path !== path) return true
  try { return isDeepStrictEqual(profile.identify(readPrivate(path,profile.maxBytes)),row.game) }
  catch { return false }
}

// A released home already has permanent guards. Discover stores independently
// of the catalog so unlisted games and dual-mode cartridges keep their locks.
export function claimReleasedSource(lease, verify, missingRetired) {
  assertPreparing(lease)
  const {dir} = lease
  const entries = inventoryTree(dir)
  const games = []
  for (const {name,dir:isDir} of entries) {
    const parts = name.split('/')
    if (parts[0] === 'rollback') continue
    if (pending.has(parts.at(-1)) || ['upgrade.json','.format-next'].includes(name) ||
        /^\.(catalog|initial|import|upgrade|transition|settings|index|stage)-/.test(parts.at(-1)))
      fail('Finish the pending operation before upgrading.')
    if (parts[0] !== 'games' || parts.length > 3) continue
    const [,system,digest] = parts
    if (!isDir || system && !releasedProfiles.has(system) || digest && !/^[a-f0-9]{64}$/.test(digest))
      fail('Unrecognized game folder.')
    if (digest) games.push({system,digest})
  }
  const {sessions,guards} = lease.claim({games,existing:true})
  if (verify(dir) !== true) fail('Invalid storage marker.')
  const catalog = peekCatalogV2(dir,{registry:releasedProfiles})
  const listed = new Set()
  for (const row of catalog.entries) {
    listed.add(gameKey(row.game))
    if (validReleasedCopy(dir,row)) continue
    // Only the older-games export may retain a canonical reference without
    // its file. An existing file with a bad proof still blocks admission.
    const {system,digest} = row.game
    if (missingRetired && (system === 'gb' || system === 'gbc')) {
      const name = join('roms',system,digest+releasedProfiles.profile(system).extension)
      if (row.path === join(dir,name) && !fs.lstatSync(row.path,{throwIfNoEntry:false})) {
        missingRetired.add(name)
        continue
      }
    }
    fail('Cannot verify the managed game copy.')
  }
  const stores = games.map(game => {
    const key = gameKey(game)
    const lock = sessions.get(key)
    const {current,previous} = ownedIndexesV2(lock) ?? {}
    if (current) verifyReferences(lock,current)
    if (previous) verifyReferences(lock,previous)
    return {game,listed:listed.has(key),revision:current?.revision ?? null,previous:previous?.revision ?? null}
  })
  if (!isDeepStrictEqual(entries,inventoryTree(dir))) fail('Storage changed before locking.')
  return {entries,sessions,guards,stores,catalog}
}

export function claimReleased(lease, verify) {
  const {entries,sessions,guards,stores,catalog} = claimReleasedSource(lease,verify)
  const space = reserveSpace(lease.dir,entries,'pre-m2')
  return {entries,sessions,guards,stores,revision:catalog.revision,space}
}
