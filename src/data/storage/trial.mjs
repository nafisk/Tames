import {randomUUID} from 'node:crypto'
import {checkBoundary, checkGame, checksum, fields, limits} from '../../contracts/records.mjs'
import {verifySnapshot} from '../../contracts/snapshot.mjs'
import {prepareBoundary} from '../../systems/registry.mjs'
import {adoptionPrompt} from '../../systems/cartridge.mjs'
import {ownedGame} from '../lock.mjs'
import {classifyIndexes, classifyIndexesV2} from './index.mjs'

function version(lock) {
  const state = classifyIndexes(lock)
  const {current,previous,journal} = state.usable || state.empty ? state : classifyIndexesV2(lock)
  const mark = item => item.bytes ? checksum(item.bytes) : item.status
  return {revision:current.index?.revision ?? previous.index?.revision ?? 0,
    stamp:[mark(current),mark(previous),journal].join('/')}
}

function stale() {
  throw Object.assign(Error('Trial did not match the locked save.'), {code:'ESTALE'})
}

// Only the owner can turn a completed trial into a change. Retain the
// expected inputs locally across both IPC boundaries and recheck the lock.
export function trialService(run, session = randomUUID(), branch = () => 0) {
  return async (lock, rom, kind, input) => {
    const game = ownedGame(lock)
    const {profile, descriptor, identity} = prepareBoundary({system:game.system,digest:game.digest,rom})
    const before = version(lock)
    const ticket = {session, branch:branch(), revision:before.revision, operation:randomUUID(), kind, identity}
    const reply = await run({ticket:{...ticket}, rom, input})
    lock.assertHeld()
    if (branch() !== ticket.branch || version(lock).stamp !== before.stamp) stale()
    fields(reply,['ticket','result'])
    fields(reply.ticket,Object.keys(ticket))
    for (const key of ['session','branch','revision','operation','kind'])
      if (reply.ticket[key] !== ticket[key]) stale()
    checkBoundary(reply.ticket.identity,identity)
    const result = reply.result
    if (kind === 'adopt' && result?.verified === false) {
      const reason = ['clock-required','memory-mismatch','wrong-game','busy'].includes(result.reason)
        ? result.reason : 'unverified-cartridge'
      return {verified:false,reason,actions:['copy','cancel']}
    }
    if (result?.verified !== true || !result.snapshot) throw Error('Missing trial readback.')
    const {snapshot} = result
    const adopt = kind === 'adopt'
    const expected = adopt ? input.manifest : input
    checkGame(expected.game,game)
    verifySnapshot(snapshot,game,{width:profile.width,height:profile.height,build:descriptor.defaultBuild,
      clock:expected.clock !== 'none',maxStateBytes:limits.state})
    if (snapshot.cartridge !== expected.cartridge || snapshot.clock !== expected.clock) stale()
    if (adopt) {
      fields(snapshot,['game','build','width','height','format','cartridge','clock','payloads','hashes'])
      if (!['sram','eeprom','flash'].includes(expected.cartridge) ||
          result.seeded !== checksum(input.battery) || result.seeded !== expected.payloads.battery.hash ||
          result.frames !== Math.ceil(profile.fps * 2) || result.capturedAt !== expected.capturedAt ||
          result.size !== input.battery.length || result.cartridge !== expected.cartridge ||
          result.clock !== 'none' || snapshot.payloads.battery?.length !== result.size) stale()
      checkGame(result.game,game)
      // Only the owner supplies text and actions for the confirmation screen.
      const {frames,seeded,size} = result
      return {verified:true,game,cartridge:expected.cartridge,capturedAt:expected.capturedAt,
        clock:'none',size,frames,snapshot,seeded,...adoptionPrompt()}
    }
    if (result.restored !== checksum(input.payloads.state)) stale()
    for (const key of ['frame','battery','clock']) {
      const a = input.payloads[key], b = snapshot.payloads[key]
      if (a ? !b || !Buffer.from(a).equals(b) : b) throw Error('Trial memory differs.')
    }
    return {verified:true,hashes:snapshot.hashes}
  }
}
