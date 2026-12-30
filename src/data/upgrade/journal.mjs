import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checksum, checkGame} from '../../contracts/records.mjs'
import {finishStaged, publishWindowsFile, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {emptyCatalogV2, encodeCatalogV2} from '../library/catalog-records.mjs'
import {assertPreparing, inventoryTree} from './inventory.mjs'

const limit = 128 << 20
const encode = intent => Buffer.from(JSON.stringify(intent))
const conflict = () => { throw Object.assign(Error('Unknown or changed upgrade intent. Preserve the files for inspection.'),
  {code:'ERECOVERY'}) }
const legacyPhases = new Set(['setup','guarding','guarded','copying','publishing','sealed',
  'converting','converted','finishing','aborting'])

const freshPhases = new Set(['setup','guarding','guarded','sealed','converting','converted','staging','marking','finishing'])
const releasedPhases = new Set(['guarded','copying','publishing','sealed','staging','marking','finishing'])
const freshPaths = new Set(['','games','games/gba','roms','roms/gba',
  'upgrade.lock','migration.lock','settings.lock','catalog.lock'])

export function windowsMarker(body) {
  return encode({...body,checksum:checksum(encode(body))})
}

// The immutable preparation record becomes format.json in one no-replace
// move. A restart can see only a prefix of the two first catalog copies.
export function prepareWindowsJournal(lease, catalog, names, {body,initialized}, fresh) {
  assertPreparing(lease)
  const path = name => join(lease.dir,name)
  const marker = windowsMarker(body)
  const initial = encodeCatalogV2({...emptyCatalogV2(),revision:1})
  const copies = ['library.json','library.backup.json']
  const journal = 'upgrade.json', stage = '.upgrade-next', temp = '.format-next'
  const allowed = new Set([...Object.keys(body.guards),journal,stage,temp,...copies])
  const installed = copies.filter(name => names.has(name))
  const pending = names.has(journal)
  if (!names.isSubsetOf(allowed)) conflict()
  if (fresh ? pending || names.has(stage) : pending === names.has(stage)) conflict()
  if (!pending && initialized) conflict()
  if (!initialized && (installed.length || names.has(temp))) conflict()
  if (installed[0] === copies[1] || names.has(temp) && installed.length === 2) conflict()
  function check(name, bytes) {
    if (!readPrivate(path(name),bytes.length,{sync:true}).equals(bytes)) conflict()
  }
  if (pending) check(journal,marker)
  else {
    if (names.has(stage)) finishStaged(path(stage),marker)
    else writeNew(path(stage),marker)
    publishWindowsFile(lease,path(stage),path(journal),marker,null)
  }
  for (const name of installed) check(name,initial)
  catalog.initialize()
  for (const name of copies.slice(installed.length)) {
    if (names.delete(temp)) finishStaged(path(temp),initial)
    else writeNew(path(temp),initial)
    publishWindowsFile(catalog,path(temp),path(name),initial,null)
  }
  for (const name of copies) check(name,initial)
  const complete = new Set([...Object.keys(body.guards),journal,...copies])
  if (!isDeepStrictEqual(new Set(fs.readdirSync(lease.dir)),complete)) conflict()
  catalog.assertHeld()
  publishWindowsFile(lease,path(journal),path('format.json'),marker,null)
}

function decode(file, expected, sync = false) {
  if (!fs.lstatSync(file,{throwIfNoEntry:false})) return null
  const bytes = readPrivate(file,limit,{sync})
  const record = JSON.parse(bytes)
  const {proof,...body} = record
  const {version} = body
  if (!bytes.equals(encode(record)) || proof !== checksum(encode(body)) ||
      expected !== 'either' && version !== expected || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.operation) ||
      !Array.isArray(body.entries) || !Array.isArray(body.stores)) conflict()
  const names = new Set()
  for (const {name} of body.entries) {
    if (typeof name !== 'string' || names.has(name) || name.includes('\0') ||
        name && name.split('/').some(part => !part || part === '.' || part === '..')) conflict()
    names.add(name)
  }
  if (names.has('.format-next')) conflict()
  if (version === 1) {
    if (names.has('format.json') || !legacyPhases.has(body.phase) || ![null,'v1','config-v1'].includes(body.snapshot)) conflict()
  } else if (version === 2 && body.snapshot === null) {
    if (!freshPhases.has(body.phase) || body.kind !== 'new' || body.seal || body.revision !== 0 ||
        body.stores.length || !names.isSubsetOf(freshPaths)) conflict()
  } else if (version !== 2 || !releasedPhases.has(body.phase) || !names.has('format.json') ||
      body.snapshot !== 'pre-m2-'+body.operation) conflict()
  if (version === 2 && ['marking','finishing'].includes(body.phase) &&
      (!/^[0-9]+$/.test(body.marker?.dev) || !/^[0-9]+$/.test(body.marker?.ino))) conflict()
  for (const {game} of body.stores) {
    checkGame(game)
    if (version === 1 && game.system !== 'gba' ||
        !names.has('games/'+game.system+'/'+game.digest+'/session.lock')) conflict()
  }
  return record
}

function publish(lease, prior, candidate) {
  const dest = join(lease.dir,'upgrade.json')
  const temp = join(lease.dir,'.upgrade-next')
  lease.assertHeld()
  if (candidate.parentProof !== (prior?.proof ?? null) ||
      prior && candidate.operation !== prior.operation ||
      !prior && candidate.phase !== (candidate.version === 2 && candidate.snapshot ? 'guarded' : 'setup'))
    conflict()
  if (!prior && !isDeepStrictEqual(inventoryTree(lease.dir,new Set(['.upgrade-next'])),candidate.entries))
    conflict()
  if (!isDeepStrictEqual(decode(dest,candidate.version),prior)) conflict()
  if (prior) fs.renameSync(temp,dest)
  else renameExclusive(temp,dest)
  syncDirectory(lease.dir)
  if (!isDeepStrictEqual(decode(dest,candidate.version),candidate)) conflict()
  lease.assertHeld()
  return candidate
}

// A cut after the file sync but before the rename leaves one identifiable
// successor. Never promote an unrelated candidate or discard unknown bytes.
// Legacy replay and abort must reject even a staged v2 journal before promotion.
export function readIntent(lease, version = 1) {
  assertPreparing(lease)
  const prior = decode(join(lease.dir,'upgrade.json'),version,true)
  const candidate = decode(join(lease.dir,'.upgrade-next'),prior?.version ?? version,true)
  if (candidate) return publish(lease,prior,candidate)
  if (prior) syncDirectory(lease.dir)
  return prior
}

export function writeIntent(lease, before, after) {
  assertPreparing(lease)
  const dest = join(lease.dir,'upgrade.json')
  const temp = join(lease.dir,'.upgrade-next')
  if (!isDeepStrictEqual(decode(dest,after.version),before) || before && before.operation !== after.operation) conflict()
  const {proof,...body} = after
  body.parentProof = before?.proof ?? null
  const candidate = {...body,proof:checksum(encode(body))}
  const bytes = encode(candidate)
  if (bytes.length > limit) throw Error('Storage inventory is too large.')
  writeNew(temp,bytes)
  if (!isDeepStrictEqual(decode(temp,candidate.version),candidate)) conflict()
  return publish(lease,before,candidate)
}

export function advanceIntent(context, changes) {
  const {lease,intent} = context
  context.intent = writeIntent(lease,intent,{...intent,...changes})
}
