import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checksum, checkGame} from '../../contracts/records.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {assertPreparing, inventoryTree} from './inventory.mjs'

const limit = 128 << 20
const encode = intent => Buffer.from(JSON.stringify(intent))
const conflict = () => { throw Error('Unknown or changed upgrade intent. Preserve the files for inspection.') }
const phases = new Set(['setup','guarding','guarded','copying','publishing','sealed',
  'converting','converted','finishing','aborting'])

function decode(file, version, sync = false) {
  if (!fs.lstatSync(file,{throwIfNoEntry:false})) return null
  const bytes = readPrivate(file,limit,{sync})
  const record = JSON.parse(bytes)
  const {proof,...body} = record
  if (!bytes.equals(encode(record)) || proof !== checksum(encode(body)) || body.version !== version ||
      !phases.has(body.phase) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.operation) ||
      !Array.isArray(body.entries) || !Array.isArray(body.stores)) conflict()
  if (version === 2) {
    if (body.snapshot !== 'pre-m2-'+body.operation ||
        !['guarded','copying','publishing','sealed'].includes(body.phase)) conflict()
  } else if (version !== 1 || ![null,'v1','config-v1'].includes(body.snapshot)) conflict()
  const names = new Set()
  for (const {name} of body.entries) {
    if (typeof name !== 'string' || names.has(name) || name.includes('\0') ||
        name && name.split('/').some(part => !part || part === '.' || part === '..')) conflict()
    names.add(name)
  }
  if (version === 2 && !names.has('format.json')) conflict()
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
      !prior && candidate.phase !== (candidate.version === 2 ? 'guarded' : 'setup'))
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
  const candidate = decode(join(lease.dir,'.upgrade-next'),version,true)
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
