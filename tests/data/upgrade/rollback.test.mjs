import assert from 'node:assert/strict'
import {fork, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes, reopenV1} from '../../fixtures/v1-homes.mjs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {mgba, nativeBuild} from '../../fixtures/mgba.mjs'
import {generationSnapshot} from '../../../src/contracts/snapshot.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {gameKey, peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {ownedIndexesV2} from '../../../src/data/storage/index.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {openWriter} from '../../../src/data/upgrade/replay.mjs'

const root = join(import.meta.dirname,'../../..')
const rom = home => fs.readFileSync(home.path)
const timing = n => ({frameNumber:n,activeMs:n*17,capturedAt:1760000000000+n*17})

async function save(writer,kind,capture) {
  const state = writer.status()
  const result = await writer.submit({...state,kind,sequence:state.sequence+1,snapshot:capture})
  assert.equal(result.outcome,'committed')
  assert.equal(result.revision,state.revision+1)
  return result
}

// Run a real writer after owner death. No exception handlers can undo the
// selected boundary, and the archived player has no modern lease to consult.
function interrupt(archive,home,phase) {
  const run = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import {preparationLease} from './src/data/upgrade/lease.mjs'
    import {guardWriters} from './src/data/upgrade/guards.mjs'
    import {beginUpgrade,publishConversion} from './src/data/upgrade/convert.mjs'
    import {sealSnapshot} from './src/data/upgrade/snapshot.mjs'
    const ctx = guardWriters(beginUpgrade(preparationLease(process.env.TAMES_HOME)))
    if (process.argv[1] !== 'guarded') sealSnapshot(ctx)
    if (process.argv[1] === 'converted') publishConversion(ctx)
    process.kill(process.pid,'SIGKILL')
  `,phase],{cwd:root,env:{...archive.env,TAMES_HOME:home.dir,TERMGBA_HOME:home.dir},timeout:30000})
  assert.equal(run.signal,'SIGKILL',run.stderr.toString())
  assert.equal(JSON.parse(fs.readFileSync(join(home.dir,'upgrade.json'))).phase,phase)
}

async function rejectOld(archive,home,others,add) {
  const before = snapshot(home.dir)
  for (const {game,path} of [home,...others]) {
    await assert.rejects(async () => {
      const lock = archive.locks.lockGame(game,home.dir)
      try { await archive.launch.prepareLaunch(lock,archive.build,{path,direct:true}) }
      finally { lock.close({abandon:true}) }
    },error => ['ERECOVERY','ECATALOG','EACCES','EPERM'].includes(error.code) ||
      error.message === 'Check migration ownership and originals.')
  }
  assert.equal(archive.settings.openSettings({root:home.dir}).edit('user','volume',18).temporaryOnly,true)
  const refused = error => ['EACCES','ECATALOG'].includes(error.code)
  await assert.rejects(add.confirm(),refused)
  await assert.rejects(archive.activity.removeGame(home.dir,home.game),refused)
  assert.deepEqual(snapshot(home.dir),before)
}

async function exerciseV2(home,count) {
  const lease = await openWriter(home.dir)
  const positions = positionReader(nativeBuild())
  const player = mgba.open(rom(home))
  try {
    const lock = lease.claim({games:[home.game]}).sessions.get(gameKey(home.game))
    const initial = ownedIndexesV2(lock).current
    const read = () => positions.read(lock.dir,ownedIndexesV2(lock).current)
    const start = read()
    assert.deepEqual(start.payloads,home.automatic.saved.payloads)
    player.restore(generationSnapshot(start,start.ref))
    const writer = saveWriterV2(lock,{positions})
    let latest
    for (let i=1;i<=count;i++) {
      player.step(i%2 ? ['a'] : [])
      latest = captureMoment(player,timing(start.manifest.frameNumber+i))
      const receipt = await save(writer,'autosave',latest)
      assert.equal(receipt.cleanup,'complete')
      if (i%100 === 0) process.stderr.write('Committed '+i+' autosaves\n')
    }
    assert.equal(ownedIndexesV2(lock).current.revision,initial.revision+count)
    assert.deepEqual(read().payloads,latest.payloads)
    assert.ok(fs.readdirSync(join(lock.dir,'generations')).length <= 7)
  } finally {
    player.close()
    lease.close({abandon:true})
  }
}

async function exerciseOld(archive,home) {
  assert.deepEqual(reopenV1(archive,home).generation.payloads,home.automatic.saved.payloads)
  const lock = archive.locks.lockGame(home.game,home.dir)
  const open = () => archive.mgba.open(rom(home))
  let player = open()
  try {
    const index = () => archive.index.initializeIndex(lock)
    const ref = index().histories[0].current
    player.restore(archive.snapshot.generationSnapshot(archive.generations.readGeneration(lock,ref),ref))
    const writer = archive.writer.saveWriter(lock)
    const capture = n => archive.snapshot.captureMoment(player,timing(n))
    for (const number of [1,2,3]) {
      const result = await archive.slots.loadSlot({lock,player,writer,open,timing:capture(60+number)},
        {number,revision:index().revision,confirmed:'load'})
      if (result.player) player = result.player
      assert.equal(result.status,'completed')
      const expected = home.slots[number-1].saved.payloads
      const actual = player.capture().payloads
      assert.deepEqual(actual.frame,expected.frame)
      assert.deepEqual(actual.battery,expected.battery)
    }
    player.step(['a'])
    await save(writer,'autosave',capture(70))
    player.step([])
    const last = capture(71)
    await save(writer,'detach',last)
    assert.equal(writer.status().closed,true)
    return last
  } finally {
    player.close()
    lock.close({abandon:true})
  }
}

test('sealed upgrade survives the archived writer and a writable rollback remains independent',async t => {
  const archive = await archivedPlayer(t)
  const {manual,clock,starter} = await createV1Homes(t,archive,{only:['manual','clock','starter']})
  const f = storageFixture(t)
  const file = join(f.root,'unplayed.gba')
  const unplayed = archive.cartridges.cartridgeRom('sram')
  fs.writeFileSync(file,unplayed,{mode:0o600})
  const options = {root:manual.dir,system:'gba',copy:false}
  const preview = await archive.imports.previewAdd(file,options)
  assert.equal((await preview.confirm()).status,'added')
  const others = [{game:preview.items[0].game,path:file},clock,starter]
  for (const phase of ['guarded','sealed','converted']) {
    const dir = join(f.root,phase)
    fs.cpSync(manual.dir,dir,{recursive:true})
    t.after(() => {
      for (const name of ['games/gba','roms/gba'])
        if (fs.existsSync(join(dir,name))) fs.chmodSync(join(dir,name),0o700)
    })
    const home = {...manual,dir}
    const add = await archive.imports.previewAdd(clock.path,{...options,root:dir,copy:true})
    assert.equal(add.counts.new,1)
    interrupt(archive,home,phase)
    await rejectOld(archive,home,others,add)
    const sealed = join(dir,'rollback/v1')
    const prior = phase === 'guarded' ? null : snapshot(sealed)
    for (let attempt=0;attempt<2;attempt++) {
      const lease = await openWriter(dir)
      lease.close()
      assert.equal(peekCatalogV2(dir).version,2)
      if (prior) assert.deepEqual(snapshot(sealed),prior)
    }
    if (phase !== 'sealed') continue
    const count = process.env.TAMES_ROLLBACK_STRESS === '1' ? 10000 : 5
    await exerciseV2(home,count)
    assert.deepEqual(snapshot(sealed),prior)
    const live = snapshot(dir)
    const duplicate = {...home,dir:join(f.root,'writable')}
    fs.cpSync(sealed,duplicate.dir,{recursive:true})
    const last = await exerciseOld(archive,duplicate)
    assert.deepEqual(reopenV1(archive,duplicate).generation.payloads,last.payloads)
    assert.deepEqual(snapshot(dir),live)
    t.diagnostic('Verified all three slots and detach after '+count+' v2 autosaves')
  }
})

// A transitional controller can be past the catalog read without holding
// catalog.lock. Suspend the real importer just before creating its copy.
test('a paused importer survives an in-place update without an upgrade touching its home',async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const script = join(f.root,'src/app/v1-entry.mjs')
  fs.mkdirSync(dirname(script),{recursive:true})
  const file = join(f.root,'preview.gba')
  const {testRom} = await import('../../../src/diagnostics/test-rom.mjs')
  fs.writeFileSync(file,testRom())
  const preview = pathToFileURL(join(root,'src/data/preview.mjs')).href
  fs.writeFileSync(script,`
    import fs from 'node:fs'
    import {previewAdd} from ${JSON.stringify(preview)}
    const pending = await previewAdd(process.argv[3],{root:process.env.TAMES_HOME,system:'gba'})
    const open = fs.openSync
    fs.openSync = function(path,...args) {
      if (typeof path === 'string' && path.includes('/roms/gba/.import-')) {
        fs.openSync = open
        fs.writeSync(1,'copy')
        if (fs.readSync(0,Buffer.alloc(1)) !== 1) throw Error('Expected resume.')
      }
      return open(path,...args)
    }
    const result = await pending.confirm()
    if (result.status !== 'added') throw Error('Import failed.')
  `)
  const child = fork(script,['controller',file],{env:f.env,execArgv:['--experimental-ffi'],
    stdio:['pipe','pipe','pipe','ipc'],timeout:20000})
  const exit = once(child,'exit')
  let errors = ''
  child.stderr.on('data',bytes => { errors += bytes })
  try {
    const [pause] = await Promise.race([once(child.stdout,'data'),exit])
    assert.equal(pause?.toString(),'copy',errors)
    const before = f.snapshot()
    for (const update of [false,true]) {
      if (update) {
        fs.renameSync(script,script+'.old')
        fs.writeFileSync(script,'// Updated checkout\n')
      }
      await assert.rejects(openWriter(f.dir),{code:'EBUSY',owner:child.pid})
      assert.deepEqual(f.snapshot(),before)
    }
  } finally { child.stdin.end('1') }
  assert.deepEqual(await exit,[0,null],errors)
  const {peekCatalog} = await import('../../../src/data/library/catalog.mjs')
  const [row] = peekCatalog(f.dir).entries
  assert.deepEqual(fs.readFileSync(row.path),fs.readFileSync(file))
  assert.equal(fs.existsSync(join(f.dir,'format.json')),false)
})
