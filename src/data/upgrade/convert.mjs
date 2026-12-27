import {fsyncSync, lstatSync, renameSync, unlinkSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {join} from 'node:path'
import {checksum} from '../../contracts/records.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {assertPreparing, claimInventory, inventoryHome, inventoryTree} from './inventory.mjs'
import {peekCatalog} from '../library/catalog.mjs'
import {convertCatalogV1ToV2, validateCatalogV2} from '../library/catalog-records.mjs'
import {retireStarters} from './starters.mjs'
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

export function convertLibrary(record, context) {
  const catalog = convertCatalogV1ToV2(record)
  if (!catalog.revision) catalog.revision = 1
  return validateCatalogV2(retireStarters(catalog,context))
}

const journalLimit = 128 << 20
const encode = intent => Buffer.from(JSON.stringify(intent))

// Publish a new intent exclusively or advance the exact record just observed.
// A failed sync leaves the visible record in place for inspection on restart.
export function writeIntent(lease, before, after) {
  assertPreparing(lease)
  const dest = join(lease.dir,'upgrade.json')
  const temp = join(lease.dir,'.upgrade-'+randomUUID())
  const bytes = encode(after)
  if (bytes.length > journalLimit) throw Error('Storage inventory is too large.')
  writeNew(temp,bytes)
  let installed = false
  try {
    if (!readPrivate(temp,journalLimit).equals(bytes)) throw Error('Incomplete upgrade intent.')
    lease.assertHeld()
    if (before) {
      if (after.operation !== before.operation || !readPrivate(dest,journalLimit).equals(encode(before)))
        throw Error('Upgrade intent changed.')
      renameSync(temp,dest)
    } else renameExclusive(temp,dest)
    installed = true
    syncDirectory(lease.dir)
    if (!readPrivate(dest,journalLimit).equals(bytes)) throw Error('Upgrade intent changed.')
    lease.assertHeld()
    return after
  } finally { if (!installed) unlinkSync(temp) }
}

export function advanceIntent(context, changes) {
  const {lease,intent} = context
  context.intent = writeIntent(lease,intent,{...intent,...changes})
}

export function beginUpgrade(lease) {
  const inventory = inventoryHome(lease)
  const {entries,sessions,guards} = claimInventory(lease,inventory)
  for (const lock of [...sessions.values(),...Object.values(guards)]) {
    fsyncSync(lock.descriptor())
    syncDirectory(lock.dir)
  }
  if (!isDeepStrictEqual(entries,inventoryTree(lease.dir))) throw Error('Storage changed before setup.')
  const prior = new Set(inventory.entries.map(item => item.name))
  const created = entries.filter(item => !prior.has(item.name)).map(item => item.name)
  const intent = writeIntent(lease,null,{version:1,operation:randomUUID(),phase:'setup',
    ...inventory,entries,created})
  return {lease,intent,sessions,guards}
}
