import {renameSync, unlinkSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {assertPreparing} from './inventory.mjs'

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
