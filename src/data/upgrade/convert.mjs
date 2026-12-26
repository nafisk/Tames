import {lstatSync} from 'node:fs'
import {join} from 'node:path'
import {checksum} from '../../contracts/records.mjs'
import {readPrivate} from '../files.mjs'
import {peekCatalog} from '../library/catalog.mjs'
import {stageOffline as stage} from '../storage/offline.mjs'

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
