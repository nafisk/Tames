import {realpathSync} from 'node:fs'
import {join} from 'node:path'
import {home} from '../root.mjs'
import {sessionParts} from '../session.mjs'
import {readPrivate} from '../files.mjs'
import {limits} from '../../contracts/records.mjs'
import {decodeRecord} from '../storage/schema.mjs'
import {gameKey, readCatalog, repairCatalog, updateCatalog, writeRecents} from './catalog.mjs'

export async function libraryStatus(root = home) {
  try {
    const catalog = await readCatalog(root)
    return {status: 'ready', target: catalog.target, entries: catalog.entries.filter(row => !row.hidden)}
  } catch {
    return {status: 'repair', target: null, entries: [],
      explanation: 'Library unavailable. Open a verified file by path or repair the library.'}
  }
}

// Inspect only identities already in a trusted catalog, outside its lock.
// A path from a game record is never used to find other files or titles.
function activity(root, game) {
  try {
    const file = join(root, ...sessionParts(game), 'game.json')
    return decodeRecord(readPrivate(file, limits.index), 'index', game).activity
  } catch { return null }
}

export async function rebuildRecents(root = home) {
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

export async function repairLibrary(root = home) {
  await repairCatalog(root)
  await rebuildRecents(root)
  return libraryStatus(root)
}
