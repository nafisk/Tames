import assert from 'node:assert/strict'
import {cpSync, mkdtempDisposableSync, realpathSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'
import {boundaryIdentity, checksum} from '../../src/contracts/records.mjs'
import {generationSnapshot} from '../../src/contracts/snapshot.mjs'
import {gameKey, peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {ownedIndexesV2} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {inspectRecoveryV2, readResumeV2} from '../../src/data/storage/recovery.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {checkpointService, slotCommandsV2} from '../../src/runtime/checkpoints.mjs'
import {resetTrial, restoreTrial, trialOwner} from '../../src/runtime/trial.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {candidateBuild as build} from '../../src/systems/mgba/compat.mjs'
import {openCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {clockRom} from './cartridges.mjs'
import {memoryPaint} from './presentation.mjs'

const names = ['Harbor', 'Bridge', 'Summit', 'Beacon']
const positions = positionReader(build)

async function play(root, path, game, rom) {
  let now = Date.UTC(2026, 10, 15, 12), frameNumber = 0, activeMs = 0
  const clock = {civilTime:() => now}
  const open = () => openCandidateAdapter(boundaryIdentity(game,build),rom,clock)
  const saves = await checkpointService(null,{root,game,build,session:'phase-0',route:{direct:true,path},
    launch:workerData => new Worker(new URL('../../src/data/player-worker.mjs',import.meta.url),{workerData}),
    trials:trialOwner(async request => request.ticket.kind === 'reset'
      ? resetTrial(openCandidateAdapter,request,clock)
      : restoreTrial(open(),request.ticket,request.input))})
  let player
  try {
    assert.equal(saves.takeResume(),undefined)
    player = open()
    saves.attach(player)
    const timing = () => ({paused:true,frameNumber,activeMs})
    const command = slotCommandsV2(saves,{rom,paused:() => ({player,timing:timing()}),
      park() { player.close() },
      reopen(position) {
        player = open()
        player.restore(position.snapshot)
        frameNumber = position.frameNumber
        activeMs = position.activeMs
        return player
      },
      present(picture) {
        const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:1,geometry:1,sequence:1,ticket:1}
        return {pending,receipt:memoryPaint(pending)}
      }})
    async function send(action,number,name) {
      const {stamp,revision} = await command({action:'read'})
      const result = await command({action,number,name,stamp,revision,confirmed:action})
      assert.equal(result.status,['load','reset'].includes(action) ? 'completed' : 'committed',action)
    }

    // The generated cartridge paints the seconds it reads from its RTC.
    // Record live pictures and devices before asking the worker to save.
    const expected = []
    function advance(count,keys = []) {
      now += 1000
      for (let i=0; i<count; i++) player.step(keys)
      frameNumber += count
      activeMs += count * 17
    }
    function mark(target,count = 8) {
      advance(count)
      const {frame,battery,clock} = player.capture().hashes
      assert.ok(battery && clock)
      expected.push({target,frameNumber,frame,battery,clock})
    }
    advance(8)
    advance(2,['a'])
    advance(22)
    assert.equal(player.readMemory()[1],0x3c)
    assert.equal((await saves.publish(timing())).status,'target')
    for (const [i,name] of names.entries()) {
      mark(i+1)
      await send('save',i+1,name)
    }
    await send('lock',2)
    mark('undo')
    await send('load',2)
    assert.equal(player.capture().hashes.frame,expected[1].frame)
    mark('preReset',32)
    await send('reset')
    mark('automatic',16)
    assert.equal(player.readMemory()[0],0xfc)
    assert.equal((await saves.detach(timing(),'detach')).outcome,'committed')
    assert.equal(new Set(expected.map(point => point.frame)).size,7)
    assert.equal(new Set(expected.map(point => point.frameNumber)).size,7)
    return expected
  } finally {
    player?.close()
    await saves.close({abandon:true})
  }
}

async function reopen(root, path, game, expected) {
  const {rom} = readGba(path)
  const writer = await openWriter(root)
  try {
    const catalog = peekCatalogV2(root)
    assert.equal(catalog.target.key,gameKey(game))
    assert.equal(catalog.entries[0].path,path)
    const lock = writer.claim({games:[game],existing:true}).sessions.get(gameKey(game))
    const {current} = ownedIndexesV2(lock)
    assert.deepEqual(current.slots.map(slot => slot.name),names)
    assert.equal(current.slots[1].locked,true)
    const resume = readResumeV2(lock,positions,inspectRecoveryV2(lock,positions))
    for (const point of expected) {
      const data = point.target === 'automatic' ? resume : positions.read(lock.dir,current,point.target)
      assert.equal(data.source,positions.destination)
      assert.equal(data.manifest.frameNumber,point.frameNumber)
      const player = openCandidateAdapter(boundaryIdentity(game,build),rom)
      try {
        const first = player.restore(generationSnapshot(data,data.ref))
        assert.equal(checksum(first.pixels),point.frame)
        const {battery,clock} = player.capture().hashes
        assert.equal(battery,point.battery)
        assert.equal(clock,point.clock)
      } finally { player.close() }
    }
    return current
  } finally { writer.close() }
}

// Both homes and their one generated cartridge live only for the callback.
export async function withPhase0(use) {
  using scratch = mkdtempDisposableSync(join(tmpdir(),'tames-phase-0-'))
  const root = realpathSync(scratch.path)
  const dir = join(root,'source'), copy = join(root,'copy'), path = join(root,'Clock.gba')
  writeFileSync(path,clockRom(),{flag:'wx',mode:0o600})
  const {rom,identity:game} = readGba(path)
  const expected = await play(dir,path,game,rom)
  const index = await reopen(dir,path,game,expected)

  // Format guards bind directory and lock inodes. Give the copy its own.
  const writer = await openWriter(copy)
  writer.close()
  for (const name of ['library.json','library.backup.json',join('games',gameKey(game))])
    cpSync(join(dir,name),join(copy,name),{recursive:true})
  assert.deepEqual(await reopen(copy,path,game,expected),index)
  return await use({dir,copy,path,game,index,expected,buildId:positions.destination})
}

if (import.meta.main) await withPhase0(({buildId,game,expected}) =>
  console.log(JSON.stringify({buildId,game,expected})))
