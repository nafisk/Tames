import {realpathSync} from 'node:fs'
import {home} from '../root.mjs'
import {v2Registry} from '../../systems/registry.mjs'
import {editCatalogV2, gameKey, readCatalog, repairCatalog, updateCatalog, writeRecents} from './catalog.mjs'

// Repair only an existing visible row. Never infer a title or a new path
// from a checkpoint, or mint a play order to work around a missing receipt.
export async function repairPlayedGame(lease, game, verifiedActivity, {registry = v2Registry} = {}) {
  registry.resolve(game.system)
  const key = gameKey(game)
  let status = 'stale'
  await editCatalogV2(lease, data => {
    const entry = data.entries.find(row => gameKey(row.game) === key)
    if (!entry || entry.hidden) return false
    const played = verifiedActivity(entry.visibility)
    if (!played || played.order >= data.nextOrder || played.order <= (entry.activity?.order ?? 0) ||
        data.entries.some(row => row.activity?.order === played.order)) return false
    const {order, playedAt} = played
    entry.activity = {order, playedAt}
    status = 'recorded'
    if (order > data.cleared && order > (data.target?.order ?? 0) &&
        !data.entries.some(row => row.activity?.order > order)) {
      data.target = {key, order}
      data.lastPlayableSystem = game.system
      status = 'target'
    }
  }, {registry})
  return {status}
}

export async function libraryStatus(root = home) {
  try {
    const catalog = await readCatalog(root)
    return {status: 'ready', target: catalog.target, entries: catalog.entries.filter(row => !row.hidden)}
  } catch {
    return {status: 'repair', target: null, entries: [],
      explanation: 'Library unavailable. Open a verified file by path or repair the library.'}
  }
}

export async function rebuildRecents(activity, root = home) {
  let catalog = await readCatalog(root)
  root = realpathSync(root)
  const rows = []
  let highWater = catalog.nextOrder - 1
  for (const entry of catalog.entries) {
    const played = activity(root, entry.game)
    if (!played) continue
    highWater = Math.max(highWater, played.order)
    if (!entry.hidden && played.order === entry.activity?.order && played.playedAt === entry.activity.playedAt)
      rows.push({key: gameKey(entry.game), order: played.order})
  }
  if (highWater >= catalog.nextOrder) {
    catalog = await updateCatalog(root, data => { data.nextOrder = highWater + 1 },
      {expectedRevision: catalog.revision})
  }
  rows.sort((a, b) => b.order - a.order)
  return writeRecents(root, catalog.revision, rows)
}

export async function repairLibrary(activity, root = home) {
  await repairCatalog(root)
  await rebuildRecents(activity, root)
  return libraryStatus(root)
}
