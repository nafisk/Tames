import {join} from 'node:path'
import {readGba} from '../../systems/identity.mjs'
import {gameKey, libraryEntryV2, nextOrdinal} from '../library/catalog-records.mjs'

const retired = new Map([
  ['cdcfdfdc9ebfa9df9e9a532741d0e5c2dce6c4b39e379cd25002d0fc8980f53c', 'Riverbend'],
  ['02f94fb82f0e8c8dcbefe3e1189272619a52a32b98dc86d25ce424aa28a1331a', 'Night Circuit']
])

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
  const title = system === 'gba' && retired.get(digest)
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
