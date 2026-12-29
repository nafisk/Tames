import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checksum} from '../../contracts/records.mjs'
import {archivePrivate, checkPrivateDirectory, finishStaged, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {emptyCatalogV1, encodeCatalogV1} from '../library/catalog-records.mjs'
import {peekCatalog, peekCatalogV2} from '../library/catalog.mjs'
import {inspectIndexes, inspectIndexesV2} from '../storage/index.mjs'
import {advanceIntent} from './journal.mjs'
import {protectedEntries, verifyGuards} from './guards.mjs'
import {inventoryTree, releasedProfiles} from './inventory.mjs'

const exists = path => !!fs.lstatSync(path,{throwIfNoEntry:false})
const conflict = () => { throw Error('Rollback evidence changed. Preserve both copies for inspection.') }
const fingerprint = entries => checksum(JSON.stringify(entries))
const empty = encodeCatalogV1({...emptyCatalogV1(),revision:1})

function directoryID(path) {
  checkPrivateDirectory(path)
  const stat = fs.lstatSync(path,{bigint:true})
  if ((stat.mode & 0o7777n) !== 0o700n) conflict()
  return String(stat.dev)+':'+stat.ino
}

function digest(entries) {
  return fingerprint(entries.map(({name,dir,mode,size,hash}) => [name,dir,mode,size,hash])
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))
}

// The live marker was checked against the locked home. For an archived
// marker, trust its sealed bytes only. Its anchors still name the old inodes.
function sealedMarker(root, live, version, parent) {
  const bytes = readPrivate(join(parent?.dir ?? root,'format.json'),16384)
  const marker = (parent?.entries ?? live).find(item => item.name === 'format.json')
  if (checksum(bytes) !== marker?.hash) conflict()
  const {checksum:hash,...body} = JSON.parse(bytes)
  if (body.version !== version || fingerprint(body) !== hash) conflict()
  return body
}

function priorSeal(root, live, version, parent) {
  const body = sealedMarker(root,live,version,parent)
  if (!body.snapshot) conflict()
  const prefix = version === 2 ? 'rollback/v1' : 'rollback/pre-m2-'+body.operation
  const entries = live.filter(item => item.name === prefix || item.name.startsWith(prefix+'/'))
    .map(item => ({...item,name:item.name.slice(prefix.length+1)}))
  if (!entries[0]?.dir || digest(entries) !== body.snapshot) conflict()
  return {dir:join(root,prefix),entries}
}

export function rollbackSource(root, live, version, originFormat = version-1) {
  if (![1,2].includes(originFormat) || originFormat >= version) conflict()
  const legacy = originFormat === 1
  const released = version === 3 ? priorSeal(root,live,3) : null
  const {dir,entries} = legacy ? priorSeal(root,live,2,released) : released
  const catalog = legacy ? peekCatalog(dir) : peekCatalogV2(dir,{registry:releasedProfiles})
  const stores = []
  for (const {name} of entries) {
    const match = /^games\/([^/]+)\/([a-f0-9]{64})$/.exec(name)
    if (match) stores.push({game:{system:match[1],digest:match[2]}})
  }
  // The v1 snapshot excludes ROMs. Prefer the independently sealed copy
  // even if a later player has relinked the game or removed its catalog row.
  const archivedRoms = new Map()
  if (legacy && released) for (const {name} of released.entries) {
    if (name.startsWith('roms/')) archivedRoms.set(name,join(released.dir,name))
  }
  return {dir,entries,catalog,stores,legacy,archivedRoms}
}

export function verifySealedHome(root, expected) {
  if (expected === null) return false
  const folder = join(root,'rollback/v1')
  if (digest(inventoryTree(folder)) !== expected) conflict()
  return true
}

// The current lease verifies the live anchors. The older marker belongs
// to the sealed image and still names the original inodes.
export function offlineSeals(root, {version,operation,snapshot}) {
  if (version !== 3 || !snapshot) conflict()
  const name = 'pre-m2-'+operation
  const folder = join(root,'rollback',name)
  const entries = inventoryTree(folder)
  if (digest(entries) !== snapshot) conflict()
  const prior = sealedMarker(folder,entries,2)
  return verifySealedHome(root,prior.snapshot) ? [name,'v1'] : [name]
}

export function verifyPreviousSeal(root) {
  const {snapshot} = JSON.parse(readPrivate(join(root,'format.json'),16384))
  if (snapshot === null) return
  const folder = exists(join(root,'rollback/v1')) ? 'v1' : 'config-v1'
  if (digest(inventoryTree(join(root,'rollback',folder))) !== snapshot) conflict()
}

// Derive the digest from the verified input, never from whatever happened
// to be present at the destination. A settings-only copy has no catalog.
function plan(intent) {
  const released = intent.version === 2
  if (!(released ? intent.snapshot === 'pre-m2-'+intent.operation : ['v1','config-v1'].includes(intent.snapshot)) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(intent.operation)) conflict()
  const entries = []
  for (const item of protectedEntries(intent)) {
    const {name,dir} = item
    if (released ? name === 'rollback' || name.startsWith('rollback/') :
        name === 'upgrade.lock' || name === 'roms' || name.startsWith('roms/')) continue
    if (name && intent.snapshot === 'config-v1' &&
        !['config.json','config.last-good.json'].includes(name)) continue
    if (name && name.split('/').some(part => !part || part === '.' || part === '..')) conflict()
    entries.push({...item,mode:dir ? 0o700 : 0o600})
  }
  if (intent.snapshot === 'v1' && !intent.revision) {
    if (intent.locks['catalog.lock'] === 'initialized') conflict()
    for (const name of ['library.json','library.backup.json'])
      entries.push({name,dir:false,mode:0o600,size:empty.length,hash:checksum(empty),synthetic:true})
  }
  return {entries,stage:'rollback/.stage-'+intent.operation,final:'rollback/'+intent.snapshot,
    digest:digest(entries)}
}

function inspectSource(context, omit = []) {
  const {lease,intent} = context
  verifyGuards(context)
  const entries = inventoryTree(lease.dir,new Set(['upgrade.json',...omit]))
  const prior = protectedEntries(intent)
  const created = !prior.some(item => item.name === 'rollback')
  if (created && entries.some(item => item.name === 'rollback' && !item.dir)) conflict()
  const actual = created ? entries.filter(item => item.name !== 'rollback') : entries
  if (!isDeepStrictEqual(actual,prior)) conflict()
}

function copy(root, target, entries) {
  const directories = []
  for (const entry of entries) {
    const path = join(target,entry.name)
    if (entry.dir) {
      if (!exists(path)) fs.mkdirSync(path,{mode:0o700})
      directoryID(path)
      directories.push(path)
    } else if (exists(path)) {
      if (fs.lstatSync(path).size < entry.size) {
        const source = entry.synthetic ? empty : readPrivate(join(root,entry.name),entry.size)
        if (checksum(source) !== entry.hash) conflict()
        finishStaged(path,source)
      }
      if (checksum(readPrivate(path,entry.size,{sync:true})) !== entry.hash) conflict()
    } else {
      if (entry.synthetic) writeNew(path,empty)
      else {
        const result = archivePrivate(join(root,entry.name),path,entry.size)
        if (result.hash !== entry.hash) conflict()
      }
    }
  }
  for (const path of directories.reverse()) syncDirectory(path)
}

function verifyCopy(dir, intent, expected) {
  const entries = inventoryTree(dir)
  if (digest(entries) !== expected.digest) conflict()
  if (intent.version === 2) {
    if (peekCatalogV2(dir).revision !== intent.revision) conflict()
    for (const {game,revision,previous} of intent.stores) {
      const pair = inspectIndexesV2(join(dir,'games',game.system,game.digest),game)
      if ((pair?.current.revision ?? null) !== revision || (pair?.previous?.revision ?? null) !== previous)
        conflict()
    }
  } else if (intent.snapshot === 'v1') {
    if (peekCatalog(dir).revision !== (intent.revision || 1)) conflict()
    for (const {game,revision} of intent.stores) {
      const state = inspectIndexes(join(dir,'games',game.system,game.digest),game)
      if (revision === null ? !state.empty : !state.paired || state.current.index.revision !== revision)
        conflict()
    }
  }
  return fingerprint(entries)
}

export function verifySnapshot(root, intent) {
  if (!intent.snapshot) {
    if (intent.version === 2 || intent.snapshot !== null || intent.seal) conflict()
    return null
  }
  const expected = plan(intent)
  const {seal} = intent
  if (!seal || seal.digest !== expected.digest || seal.final !== expected.final ||
      seal.stage !== expected.stage || directoryID(join(root,'rollback')) !== seal.parent ||
      exists(join(root,expected.stage))) conflict()
  const target = join(root,expected.final)
  if (directoryID(target) !== seal.id || verifyCopy(target,intent,expected) !== seal.identities) conflict()
  return seal.digest
}

export function sealSnapshot(context) {
  const {lease} = context
  const root = lease.dir
  verifyGuards(context)
  if (context.intent.phase === 'sealed') return verifySnapshot(root,context.intent)
  if (!['guarded','copying','publishing'].includes(context.intent.phase)) conflict()
  if (!context.intent.snapshot) {
    if (context.intent.version === 2 || context.intent.phase !== 'guarded') conflict()
    inspectSource(context)
    advanceIntent(context,{phase:'sealed',seal:null})
    return null
  }
  const expected = plan(context.intent)
  const parent = join(root,'rollback')
  const stage = join(root,expected.stage)
  const final = join(root,expected.final)
  if (context.intent.phase === 'guarded') {
    inspectSource(context)
    if (!exists(parent)) fs.mkdirSync(parent,{mode:0o700})
    const id = directoryID(parent)
    syncDirectory(root)
    if (exists(stage) || exists(final)) conflict()
    advanceIntent(context,{phase:'copying',seal:{parent:id,stage:expected.stage,
      final:expected.final,digest:expected.digest}})
  }
  const {seal} = context.intent
  if (seal.parent !== directoryID(parent) || seal.digest !== expected.digest ||
      seal.stage !== expected.stage || seal.final !== expected.final) conflict()
  if (context.intent.phase === 'copying') {
    inspectSource(context,[expected.stage,expected.final])
    if (exists(final)) conflict()
    if (!exists(stage)) fs.mkdirSync(stage,{mode:0o700})
    const id = directoryID(stage)
    if (!seal.id) {
      if (fs.readdirSync(stage).length) conflict()
      syncDirectory(parent)
      advanceIntent(context,{seal:{...seal,id}})
    } else if (seal.id !== id) conflict()
    copy(root,stage,expected.entries)
    const identities = verifyCopy(stage,context.intent,expected)
    inspectSource(context,[expected.stage,expected.final])
    syncDirectory(parent)
    advanceIntent(context,{phase:'publishing',seal:{...context.intent.seal,identities}})
  }
  inspectSource(context,[expected.stage,expected.final])
  const proof = context.intent.seal
  if (proof.parent !== directoryID(parent)) conflict()
  if (exists(stage)) {
    if (exists(final) || directoryID(stage) !== proof.id ||
        verifyCopy(stage,context.intent,expected) !== proof.identities) conflict()
    renameExclusive(stage,final)
  }
  syncDirectory(parent)
  const hash = verifySnapshot(root,context.intent)
  advanceIntent(context,{phase:'sealed'})
  return hash
}
