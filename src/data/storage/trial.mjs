import {randomUUID} from 'node:crypto'
import {checkBoundary, checkGame, checksum, fields, fingerprintId, limits, modeFields,
  withinTolerance} from '../../contracts/records.mjs'
import {generationSnapshot, timedCapture} from '../../systems/mgba/compat.mjs'
import {verifySnapshot} from '../../contracts/snapshot.mjs'
import {acceptsPresentation, isPackedPicture} from '../../contracts/receipt.mjs'
import {registry} from '../../systems/registry.mjs'
import {adoptionPrompt, canTravel} from '../../systems/cartridge.mjs'
import {verifyStateRom} from '../../systems/mgba/state.mjs'
import {ownedGame} from '../lock.mjs'
import {classifyIndexes, classifyIndexesV2, ownedIndexesV2} from './index.mjs'
import {positionReader} from './read.mjs'
import {saveWriterV2} from './writer.mjs'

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
export function trialService(run, session = randomUUID(), branch = () => 0, systems = registry) {
  return async (lock, rom, kind, input) => {
    const game = ownedGame(lock)
    const {profile, descriptor, identity} = systems.prepareBoundary({system:game.system,digest:game.digest,rom})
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
      clock:expected.clock !== 'none',maxStateBytes:limits.state},systems.saveProfile)
    if (snapshot.cartridge !== expected.cartridge || snapshot.clock !== expected.clock) stale()
    if (kind === 'reset') {
      const {modes} = profile.save
      fields(result,['verified','source','seeded','frames','picture','snapshot',...(modes ? ['bootFps'] : [])])
      const fps = modes ? result.bootFps : profile.fps
      if (modes && !modes.some(mode => withinTolerance(fps,mode.fps))) stale()
      fields(snapshot.hashes,Object.keys(snapshot.payloads))
      const parts = ['battery','clock'].filter(part => input.payloads[part])
      fields(result.seeded,parts)
      if (result.source !== input.hashes.state || result.source !== checksum(input.payloads.state) ||
          parts.some(part => result.seeded[part] !== input.hashes[part] ||
            result.seeded[part] !== checksum(input.payloads[part]) ||
            snapshot.payloads[part]?.length !== input.payloads[part].length) ||
          !Number.isSafeInteger(result.frames) || result.frames < 1 || result.frames > Math.floor(2 * fps) ||
          result.picture !== snapshot.hashes.frame) stale()
      return {snapshot,frames:result.frames}
    }
    if (adopt) {
      fields(snapshot,['game','build','width','height','format','cartridge','clock','payloads','hashes'])
      if (!canTravel(expected) ||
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
    if (result.restored !== checksum(input.payloads.state) ||
        (profile.save.modes && snapshot.hashes.state !== result.restored) ||
        ['width','height',...modeFields].some(key => snapshot[key] !== input[key])) stale()
    for (const key of ['frame','battery','clock']) {
      const a = input.payloads[key], b = snapshot.payloads[key]
      if (a ? !b || !Buffer.from(a).equals(b) : b) throw Error('Trial memory differs.')
    }
    if (kind === 'upgrade') return {snapshot, operation:ticket.operation, stamp:before.stamp}
    return {verified:true,hashes:snapshot.hashes}
  }
}

// The owner holds the game lock through the child exit and first picture.
// No save is staged until the terminal acknowledges this exact operation.
export async function upgradeAutomatic(lock, {systems, rom, run, present, session = randomUUID()}) {
  const game = ownedGame(lock)
  const {descriptor, profile} = systems.prepareBoundary({...game, rom})
  const positions = positionReader(descriptor.defaultBuild)
  const {current} = ownedIndexesV2(lock)
  const source = positions.read(lock.dir, current)
  if (!source || source.source === source.destination) return {outcome:'unchanged'}
  const input = generationSnapshot(source, source.ref)
  verifyStateRom(input.payloads.state,rom,game.system)
  const verify = trialService(run, session, () => 0, systems)
  const {snapshot, operation, stamp} = await verify(lock, rom, 'upgrade', input)
  if (fingerprintId(snapshot.build) !== source.destination) stale()
  const {frameNumber} = source.manifest
  const pixels = new Uint32Array(snapshot.width * snapshot.height)
  new Uint8Array(pixels.buffer).set(snapshot.payloads.frame)
  const frame = {width:snapshot.width, height:snapshot.height, aspect:profile.aspect, pixels}
  const {pending, receipt} = await present({session, branch:operation, frameNumber, frame})
  if (pending?.session !== session || pending.branch !== operation ||
      pending.kind !== 'first' || pending.frameNumber !== frameNumber ||
      !isPackedPicture(pending.frame) || pending.frame.width !== snapshot.width ||
      pending.frame.height !== snapshot.height || pending.frame.aspect !== profile.aspect ||
      checksum(pending.frame.pixels) !== input.hashes.frame || !acceptsPresentation(pending, receipt)) stale()
  lock.assertHeld()
  if (version(lock).stamp !== stamp) stale()
  const writer = saveWriterV2(lock, {positions, session, compress:true})
  return writer.submit({...writer.status(), sequence:1, kind:'manual',
    snapshot:timedCapture(snapshot, source.manifest)})
}
