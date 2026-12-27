import {lstatSync, readdirSync, realpathSync} from 'node:fs'
import {join} from 'node:path'
import {limits, number, recordCodec} from '../../contracts/records.mjs'
import {readPrivate} from '../files.mjs'
import {readGba} from '../../systems/identity.mjs'
import {gameKey, libraryEntry, libraryEntryV2, nextOrdinal} from '../library/catalog-records.mjs'

const retired = new Map([
  ['cdcfdfdc9ebfa9df9e9a532741d0e5c2dce6c4b39e379cd25002d0fc8980f53c', 'Riverbend'],
  ['02f94fb82f0e8c8dcbefe3e1189272619a52a32b98dc86d25ce424aa28a1331a', 'Night Circuit']
])

export const retiredTitle = game => game.system === 'gba' && retired.get(game.digest)
const exists = path => lstatSync(path,{throwIfNoEntry:false}) !== undefined
const revision = recordCodec('index',index => number(index.revision))

// The installed v1 player can encounter a private file or progress written
// before its first catalog update. Browsing must never publish that row.
function hasProgress(root,game) {
  const {digest} = game
  const dir = join(root,'games','gba',digest)
  if (['.json','.srm'].some(ext => exists(join(root,digest+ext)))) return true
  // An initialized index alone is not evidence of play. Keep a damaged
  // index visible for recovery, but never use it to claim a playable save.
  for (const name of ['game.json','game.previous.json']) {
    if (!exists(join(dir,name))) continue
    try {
      const path = join(realpathSync(root),'games','gba',digest,name)
      if (revision.decode(readPrivate(path,limits.index),game).revision > 0) return true
    } catch { return true }
  }
  const folder = join(dir,'generations')
  const stat = lstatSync(folder,{throwIfNoEntry:false})
  return stat?.isDirectory() && readdirSync(folder).length > 0
}

export function priorEntry(root,game,entry) {
  const title = retiredTitle(game)
  if (!title || !root || entry?.hidden) return entry
  const path = entry?.path ?? join(root,'roms','gba',game.digest+'.gba')
  try {
    if (!entry?.activity && !entry?.legacy && !entry?.favorite && !exists(path) &&
        !hasProgress(root,game)) return
  } catch {
    // An unreadable location cannot prove that a listed game is unused.
    if (!entry) return
  }
  return {...(entry ?? libraryEntry(game,path,0)),path,title:entry?.title ?? title}
}

export function checkedPriorEntry(root,game,stored,selected) {
  const row = priorEntry(root,game,stored)
  if (selected && (!row || row.hidden || row.visibility !== selected.visibility ||
      row.path !== selected.path || row.activity?.order !== selected.activity?.order ||
      gameKey(selected.game) !== gameKey(game)))
    throw Object.assign(Error('Library entry changed. Choose it again.'),{code:'ESTALE'})
  return row
}

export function priorEntries(root,catalog) {
  if (!root || catalog.version !== 1) return catalog.entries
  const entries = catalog.entries.slice()
  for (const digest of retired.keys()) {
    const game = {system:'gba',digest}
    const index = entries.findIndex(row => row.game.system === 'gba' && row.game.digest === digest)
    const row = priorEntry(root,game,entries[index])
    if (index < 0) {
      if (row) entries.push(row)
    } else if (row) entries[index] = row
    else entries.splice(index,1)
  }
  return entries
}

function inspectCopy(path, name, digest, {lease, intent}) {
  // The locked inventory already hashed the private copy. A linked file
  // has to be checked at its own location, even if a managed copy exists.
  if (path === join(lease.dir, name)) {
    const file = intent.entries.find(item => item.name === name)
    if (!file) return 'missing'
    return !file.dir && file.hash === digest ? 'verified' : 'changed'
  }
  try {
    const {identity} = readGba(path, {noFollow: true})
    return identity.digest === digest ? 'verified' : 'changed'
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unverified'
  }
}

// Classify one catalog entry after v1 decoding. Keep the decision out of
// the catalog envelope. A match never grants ownership of a legacy file.
export function classifyStarter(entry, upgrade) {
  const {system, digest} = entry.game
  const title = retiredTitle(entry.game)
  if (!title) return {kind: 'ordinary', entry}
  if (entry.hidden) return {kind: 'hidden', entry}

  const {lease, intent} = upgrade
  const name = 'roms/gba/' + digest + '.gba'
  const path = entry.path ?? join(lease.dir, name)
  // An external volume can disappear after the first mirror is published.
  // Reuse the recorded decision for both mirrors throughout this operation.
  const copy = intent.starters ? intent.starters[digest] : inspectCopy(path,name,digest,upgrade)
  if (!['verified','changed','missing','unverified'].includes(copy)) throw Error('Invalid starter evidence.')
  if (upgrade.starters) upgrade.starters[digest] = copy
  if (copy === 'missing' && !entry.activity && !entry.legacy && !entry.favorite) {
    const saved = intent.stores.some(store => store.game.system === system &&
      store.game.digest === digest && (store.revision > 0 || store.previous > 0))
    const generations = 'games/gba/' + digest + '/generations/'
    if (!saved && !intent.entries.some(file => file.name === digest + '.json' ||
        file.name === digest + '.srm' || file.name.startsWith(generations)))
      return {kind: 'omit', entry: null}
  }
  const {builtin, coverArt, subtitle, ...personal} = entry
  personal.title ??= title
  if (copy === 'verified') return {kind: 'personal', entry: {...personal,path}}
  return {kind: 'locate', entry: personal}
}

// A starter could be materialized before its first catalog write. Consider
// those exact identities too, without adding rows for untouched samples.
export function retireStarters(catalog, upgrade) {
  const present = new Set(catalog.entries.map(entry => gameKey(entry.game)))
  const candidates = [...catalog.entries]
  let ordinal = nextOrdinal(catalog)
  for (const digest of retired.keys()) {
    const game = {system:'gba',digest}
    if (present.has(gameKey(game))) continue
    const path = join(upgrade.lease.dir,'roms/gba',digest+'.gba')
    candidates.push(libraryEntryV2(game,path,catalog.revision,{ordinal:ordinal++}))
  }
  const rows = candidates.map(row => classifyStarter(row,upgrade).entry).filter(Boolean)
  const keys = new Set(rows.map(row => gameKey(row.game)))
  for (const view of Object.values(catalog.views)) {
    if (view.selectedKey && !keys.has(view.selectedKey)) {
      view.selectedKey = null
      view.scroll = 0
    }
  }
  catalog.entries = rows
  return catalog
}
