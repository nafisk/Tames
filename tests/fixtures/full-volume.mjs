// Optional macOS acceptance check. Always make our own disposable volume.
// No path argument or environment setting can select an existing volume.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {randomBytes,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {launchWorker} from './legacy-runner.mjs'
import {mgba} from './mgba.mjs'
import {clockRom} from './cartridges.mjs'
import {checkpointService} from '../../src/runtime/checkpoints.mjs'

const folder=fs.mkdtempSync(join(tmpdir(),'tames-full-'))
const image=join(folder,'storage.dmg'),mount=join(folder,'volume')
const disk=(...args)=>execFileSync('/usr/bin/hdiutil',args,{stdio:'inherit'})
const MiB=1024*1024
function fill() {
  const stat=fs.statfsSync(mount)
  assert.notEqual(fs.statSync(mount).dev,fs.statSync(folder).dev)
  assert.ok(stat.blocks*stat.bsize<=64*MiB)
  const fd=fs.openSync(join(mount,'filler'),'wx',0o600)
  try {
    const block=randomBytes(MiB)
    let total=0
    for (const size of [MiB,4096]) {
      while (total<64*MiB) {
        try {
          const written=fs.writeSync(fd,block,0,size)
          assert.ok(written>0)
          total+=written
        } catch (error) {
          if (error.code!=='ENOSPC') throw error
          break
        }
      }
    }
    console.log('Filler bytes',total)
  } finally {fs.closeSync(fd)}
}

async function check() {
  const player=mgba.open(clockRom())
  try {
    for (let i=0;i<6;i++) player.step([])
    const {game}=player.capture()
    const open=()=>checkpointService(player,{launch:launchWorker,game,root:join(mount,'data'),session:randomUUID()})
    const service=await open()
    const timing={frameNumber:39,activeMs:650}
    let expected
    try {
      assert.equal((await service.save('manual',{frameNumber:6,activeMs:100})).outcome,'committed')
      for (let i=0;i<33;i++) player.step(['b','select'])
      expected=player.capture().hashes
      fill()
      await assert.rejects(service.save('manual',timing),{code:'ENOSPC'})
      assert.equal(service.status().failed,true)
      assert.equal(service.status().revision,1)
      fs.unlinkSync(join(mount,'filler'))
      assert.equal((await service.recover('retry',{...timing,paused:true})).outcome,'committed')
    } finally {await service.close({abandon:true})}
    for(let pass=0;pass<2;pass++) {
      const reopened=await open()
      try {
        const latest=reopened.takeResume()
        assert.equal(latest.frameNumber,39)
        assert.deepEqual(latest.snapshot.hashes,expected)
        player.restore(latest.snapshot)
      } finally {await reopened.close()}
    }
    console.log('ENOSPC on APFS · preserved revision, recovered frozen frame, reopened twice')
  } finally {player.close()}
}

try {
  disk('create','-quiet','-size','64m','-fs','APFS','-volname','TamesCheck',image)
  disk('attach','-quiet','-nobrowse','-noautoopen','-owners','on','-mountpoint',mount,image)
  try {await check()}
  finally {disk('detach','-quiet',mount)}
} finally {
  // Do not traverse a mount if detachment failed.
  if (fs.existsSync(mount)) fs.rmdirSync(mount)
  fs.rmSync(image,{force:true})
  fs.rmdirSync(folder)
}
