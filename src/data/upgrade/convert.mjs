import fs, {fsyncSync, lstatSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {basename, dirname, join} from 'node:path'
import {verifyGuards, protectedEntries} from './guards.mjs'
import {verifyPreviousSeal, verifySnapshot} from './snapshot.mjs'
import {advanceIntent, writeIntent} from './journal.mjs'
export {writeIntent} from './journal.mjs'
import {freshRoot} from '../root.mjs'
import {decodePreferences, preferenceFiles} from '../preferences.mjs'
import {decodeSettingsV2, resolveSettingsV2, validateSettings} from '../settings.mjs'
import {upgradeIndexCopies} from '../storage/index.mjs'
import {checksum} from '../../contracts/records.mjs'
import {finishStaged, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {claimInventory, claimReleased, inventoryHome, inventoryTree} from './inventory.mjs'
import {gameKey, peekCatalog, upgradeCatalogCopies} from '../library/catalog.mjs'
import {convertCatalogV1ToV2, emptyCatalogV1, validateCatalogV2} from '../library/catalog-records.mjs'
import {retireStarters} from './starters.mjs'
import {pinOffline, stageOffline as stage} from '../storage/offline.mjs'

// A retried offline copy may already be registered. Admit only this game's
// catalog files and only while the recorded inputs still match the source.
function catalogFiles(dir, digest, inputs) {
  const lock = join(dir, 'catalog.lock')
  if (!lstatSync(lock, {throwIfNoEntry: false})) return []
  readPrivate(lock, 1)
  const catalog = peekCatalog(dir)
  if (!catalog.revision) return ['catalog.lock']
  const [row] = catalog.entries
  const hash = ext => inputs.has(digest + ext) ? checksum(inputs.get(digest + ext)) : null
  if (catalog.entries.length !== 1 || row.game.digest !== digest ||
      row.legacy?.checkpoint !== hash('.json') || row.legacy?.battery !== hash('.srm'))
    throw Error('Choose a new offline destination')
  return ['catalog.lock', 'library.json', 'library.backup.json']
}

export function stageOffline(game, root, destination) {
  return stage(game, root, destination, catalogFiles)
}

export function offlineSource(game, root, destination) {
  return pinOffline(game, root, destination, catalogFiles, true)
}

export function convertLibrary(record, context) {
  const catalog = convertCatalogV1ToV2(record)
  if (!catalog.revision) catalog.revision = 1
  return validateCatalogV2(retireStarters(catalog,context))
}

function releasedPreferences(root, stores) {
  function pair(dir, name, scope, user, system) {
    const {main,good} = preferenceFiles(dir,name)
    if (main.bytes === null && good.bytes === null) return {}
    const values = decodeSettingsV2(main.bytes,scope)
    const backup = decodeSettingsV2(good.bytes,scope,true)
    for (const settings of [values,backup]) {
      const result = resolveSettingsV2({user,[scope]:settings},{},system)
      if (result.inactiveErrors.length) changed()
    }
    return values
  }
  const user = pair(root,'config','user')
  for (const {game} of stores) pair(join(root,'games',gameKey(game)),'settings','game',user,game.system)
}

// Reuse the released marker verifier from the caller without importing replay.
export function beginUpgrade(lease, {version = 1, verify} = {}) {
  if (version === 2 && !freshRoot(lease.dir)) {
    const {sessions,guards,...inventory} = claimReleased(lease,verify)
    const operation = randomUUID()
    const intent = {version,operation,phase:'guarded',snapshot:'pre-m2-'+operation,...inventory}
    const context = {lease,sessions,guards,intent}
    verifyGuards(context)
    verifyPreviousSeal(lease.dir)
    releasedPreferences(lease.dir,intent.stores)
    context.intent = writeIntent(lease,null,intent)
    return context
  }
  if (version !== 1 && version !== 2) changed()
  const inventory = inventoryHome(lease)
  if (inventory.entries.some(item => item.name === '.format-next') ||
      version === 2 && inventory.entries.some(item => item.name && item.name !== 'upgrade.lock')) changed()
  const {entries,sessions,guards} = claimInventory(lease,inventory)
  for (const lock of [...sessions.values(),...Object.values(guards)]) {
    fsyncSync(lock.descriptor())
    syncDirectory(lock.dir)
  }
  if (!isDeepStrictEqual(entries,inventoryTree(lease.dir))) throw Error('Storage changed before setup.')
  const prior = new Set(inventory.entries.map(item => item.name))
  const created = entries.filter(item => !prior.has(item.name)).map(item => item.name)
  const recovery = preferenceRecovery(lease, entries, guards)
  const intent = writeIntent(lease,null,{version,operation:randomUUID(),phase:'setup',
    ...inventory,entries,created,preferenceRecovery:recovery})
  return {lease,intent,sessions,guards}
}

function changed() {
  throw Error('Conversion evidence changed. Keep the original files and rollback copy.')
}

const staging = (name,operation) => join(dirname(name),'.upgrade-'+operation+'-'+basename(name))
const exists = path => !!lstatSync(path,{throwIfNoEntry:false})

// Build every output from the sealed input, never from an in-between pair.
// Keep only hashes for per-game records until publication of that game.
function conversion(context) {
  const {lease,intent,sessions,guards} = context
  const rollback = join(lease.dir,'rollback/v1')
  const catalog = intent.revision ? peekCatalog(rollback) : emptyCatalogV1()
  if (catalog.revision !== intent.revision) changed()
  const starters = {}
  const next = convertLibrary(catalog,{...context,starters})
  const indexes = []
  for (const {game,revision} of intent.stores) {
    if (revision === null) continue
    const key = gameKey(game)
    const lock = sessions.get(key)
    const dir = join('games',key)
    if (!lock || lock.dir !== join(lease.dir,dir)) changed()
    indexes.push({dir,lock,pending:'transition.json',
      copies:() => upgradeIndexCopies(lock,join(rollback,dir))})
  }
  const library = {dir:'',lock:guards.catalog,pending:'catalog.pending.json',
    copies:() => upgradeCatalogCopies(guards.catalog,catalog,next)}
  const original = new Map(intent.entries.map(item => [item.name,item]))
  const pending = [], targets = []
  for (const group of [library,...indexes]) {
    const files = []
    for (const [file,bytes] of group.copies()) {
      const name = join(group.dir,file)
      const pair = {name,from:original.get(name)?.hash ?? null,to:checksum(bytes)}
      files.push(pair)
      targets.push(pair)
    }
    const name = join(group.dir,group.pending)
    const bytes = Buffer.from(JSON.stringify({kind:'storage-upgrade',operation:intent.operation,files}))
    pending.push({lock:group.lock,name,bytes})
  }
  return {pending,groups:[...indexes,library],targets,starters}
}

// Only exact originals, recorded successors and this operation's own
// intents are admissible. Rows without a store never gain a directory.
function checkConversionTree(context, plan, complete = false) {
  const {lease,intent} = context
  verifyGuards(context)
  const baseline = new Map(protectedEntries(intent).map(entry => [entry.name,entry]))
  const ignored = new Set(['upgrade.json'])
  if (intent.seal) ignored.add(intent.seal.final)
  const live = new Map(inventoryTree(lease.dir,ignored).map(entry => [entry.name,entry]))
  if (intent.seal && !baseline.has('rollback')) live.delete('rollback')
  const planned = new Map(plan.targets.map(item => [item.name,item.to]))
  for (const {name,bytes} of plan.pending) planned.set(name,checksum(bytes))
  for (const [name,hash] of planned) {
    const item = live.get(name)
    const temp = staging(name,intent.operation)
    const staged = live.get(temp)
    if (staged) {
      // stageCopy checks a short prefix against the verified successor
      // only after the entire live tree and original destination match.
      if (complete || staged.mode !== 0o600 || intent.phase !== 'converting' || item?.hash === hash) changed()
      live.delete(temp)
    }
    if (item?.hash === hash && item.mode === 0o600 && intent.phase !== 'sealed') {
      live.delete(name)
      baseline.delete(name)
    } else if (complete) changed()
  }
  if (!isDeepStrictEqual(live,baseline)) changed()
  lease.assertHeld()
}

function stageCopy(lease,lock,operation,name,bytes,original) {
  const path = join(lease.dir,name)
  const temp = join(lease.dir,staging(name,operation))
  const dir = dirname(path)
  const limit = Math.max(original?.size ?? 0,bytes.length)
  const same = path => readPrivate(path,limit,{sync:true}).equals(bytes)
  const check = () => {
    lease.assertHeld()
    lock.assertHeld()
    if (!exists(path)) {
      if (original) changed()
      return false
    }
    if (same(path)) return true
    const stat = lstatSync(path,{bigint:true})
    if (!original || String(stat.dev) !== original.dev || String(stat.ino) !== original.ino ||
        checksum(readPrivate(path,limit)) !== original.hash) changed()
    return false
  }
  const installed = check()
  if (!installed) {
    if (exists(temp)) finishStaged(temp,bytes)
    else writeNew(temp,bytes)
    if (!same(temp)) changed()
  }
  return () => {
    if (!installed) {
      if (!same(temp) || check()) changed()
      if (original) fs.renameSync(temp,path)
      else renameExclusive(temp,path)
    }
    syncDirectory(dir)
    if (!same(path)) changed()
    lock.assertHeld()
  }
}

// Identify damaged preferences before sealing. They are recovery inputs,
// never settings to apply. The settings owner still requires a choice.
function preferenceRecovery(lease, entries, guards, snapshot) {
  guards.settings.assertHeld()
  const recovery = []
  for (const {name,hash} of entries) {
    const user = /^config(\.last-good)?\.json$/.test(name)
    if (!user && !/^games\/gba\/[0-9a-f]{64}\/settings(\.last-good)?\.json$/.test(name)) continue
    const bytes = readPrivate(join(lease.dir,name),65536,{sync:!!snapshot})
    if (checksum(bytes) !== hash) changed()
    try {
      validateSettings(decodePreferences(bytes,name.endsWith('.last-good.json')),undefined,user?'user':'game')
    } catch {
      let version
      try { version = JSON.parse(bytes).version } catch {}
      if (version !== undefined && version !== 1) changed()
      if (snapshot && !readPrivate(join(lease.dir,'rollback',snapshot,name),65536).equals(bytes)) changed()
      recovery.push({name,hash})
    }
  }
  guards.settings.assertHeld()
  return recovery
}

function verifyPreferences({lease,intent,guards}) {
  const recovery = preferenceRecovery(lease,intent.entries,guards,intent.snapshot)
  if (!isDeepStrictEqual(recovery,intent.preferenceRecovery ?? []) || recovery.length && !intent.seal) changed()
}

export function publishConversion(context) {
  const {lease,intent} = context
  // A fresh v3 home needs the same empty catalog pair and has no source to seal.
  const fresh = intent.version === 2 && intent.snapshot === null && intent.kind === 'new'
  if ((!fresh && intent.version !== 1) || !['sealed','converting','converted'].includes(intent.phase)) changed()
  verifyGuards(context)
  if (!fresh) verifySnapshot(lease.dir,intent)
  const plan = conversion(context)
  const targets = plan.targets
  if (intent.phase !== 'sealed' && !isDeepStrictEqual(targets,intent.targets)) changed()
  checkConversionTree(context,plan,intent.phase === 'converted')
  verifyPreferences(context)
  if (intent.phase === 'converted') return
  if (intent.phase === 'sealed') advanceIntent(context,{phase:'converting',targets,starters:plan.starters})
  for (const {lock,name,bytes} of plan.pending)
    stageCopy(lease,lock,intent.operation,name,bytes,null)()
  const baseline = new Map(intent.entries.map(item => [item.name,item]))
  const expected = new Map(targets.map(item => [item.name,item.to]))
  for (const group of plan.groups) {
    const staged = []
    for (const [file,bytes] of group.copies()) {
      const name = join(group.dir,file)
      if (checksum(bytes) !== expected.get(name)) changed()
      staged.push(stageCopy(lease,group.lock,intent.operation,name,bytes,baseline.get(name)))
    }
    for (const publish of staged) publish()
  }
  verifyPreferences(context)
  checkConversionTree(context,plan,true)
  const pending = plan.pending.map(({name,bytes}) => ({name,hash:checksum(bytes)}))
  advanceIntent(context,{phase:'converted',pending})
}
