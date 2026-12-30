import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../../scripts/history.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters, verifyGuards} from '../../../src/data/upgrade/guards.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'

const folders = ['games/gba','roms/gba']
const root = join(import.meta.dirname,'../../..')
const mode = path => fs.statSync(path).mode & 0o777
const ino = path => String(fs.statSync(path,{bigint:true}).ino)

function fixture(t) {
  // Restore traversal before the fixture's cleanup hook removes managed files.
  t.after(() => {
    for (const name of folders) if (fs.existsSync(path(name))) fs.chmodSync(path(name),0o700)
  })
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const path = name => join(f.dir,name)
  return {...f,path}
}

test('new home records parents and marker before protection, rejects changed guards', t => {
  const {dir,path} = fixture(t)
  const lease = preparationLease(dir)
  t.after(lease.close)
  const setup = beginUpgrade(lease)
  assert.equal(setup.intent.phase,'setup')
  assert.equal(setup.guards.catalog.initialized(),false)
  const guarded = guardWriters(setup)
  const journal = JSON.parse(fs.readFileSync(path('upgrade.json')))
  assert.equal(journal.phase,'guarded')
  assert.equal(journal.locks['catalog.lock'],'absent')
  assert.deepEqual(guarded.intent,journal)
  for (const name of folders) {
    assert.ok(journal.created.includes(name))
    const prior = journal.entries.find(item => item.name === name)
    assert.equal(prior.mode,0o700)
    assert.equal(ino(path(name)),prior.ino)
    assert.equal(mode(path(name)),0o500)
  }
  assert.equal(fs.readFileSync(path('catalog.lock'),'utf8'),'1')
  for (const name of ['catalog','settings','migration']) {
    assert.equal(mode(path(name+'.lock')),0o400)
    assert.throws(() => fs.openSync(path(name+'.lock'),'r+'),{code:'EACCES'})
  }
  fs.chmodSync(path('settings.lock'),0o600)
  assert.throws(() => verifyGuards(guarded),/writable/)
})

test('a substituted game parent prevents protection on its replacement', t => {
  const {dir,path} = fixture(t)
  fs.mkdirSync(path('games/gba'),{mode:0o700,recursive:true})
  const lease = preparationLease(dir)
  t.after(lease.close)
  const setup = beginUpgrade(lease)
  fs.renameSync(path('games/gba'),path('former'))
  fs.mkdirSync(path('games/gba'),{mode:0o700})
  assert.throws(() => guardWriters(setup),/changed/)
  for (const name of ['former','games/gba']) assert.equal(mode(path(name)),0o700)
  assert.equal(fs.statSync(path('catalog.lock')).size,0)
})

// Exercise the actual previous writer without loading a core or a player UI.
function archive(f) {
  const {threeSlot} = writerHistory(root)
  const cwd = join(f.root,'archive')
  fs.mkdirSync(cwd,{mode:0o700})
  const input = execFileSync('git',['archive',threeSlot.revision],{cwd:root,maxBuffer:32<<20,
    env:{...f.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file'}})
  execFileSync('tar',['-xf','-'],{input,cwd,env:f.env})
  return name => import(pathToFileURL(join(cwd,name+'.mjs')))
}

test('after owner death archived imports, removal, launch and settings cannot write', async t => {
  const f = fixture(t)
  const load = archive(f)
  const {previewAdd} = await load('library/import')
  const {removeGame} = await load('library/activity')
  const old = await load('storage/lock')
  const {openSettings} = await load('settings')
  const {testRom} = await load('test-rom')
  const {copyManagedRom} = await load('library/managed')
  const {initializeIndex} = await load('storage/index')
  const file = join(f.root,'test.gba')
  const rom = testRom()
  fs.writeFileSync(file,rom)
  const options = {root:f.dir,system:'gba'}
  const added = await previewAdd(file,options)
  assert.equal((await added.confirm()).status,'added')
  const game = added.items[0].game
  const existing = old.lockGame(game,f.dir)
  try { initializeIndex(existing) } finally { existing.close() }
  rom[rom.length-1] ^= 1
  fs.writeFileSync(file,rom)
  const pending = await previewAdd(file,options)
  assert.equal(pending.counts.new,1)
  const next = pending.items[0].game
  const marker = ino(f.path('catalog.lock'))
  const killed = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import {preparationLease} from './src/data/upgrade/lease.mjs'
    import {beginUpgrade} from './src/data/upgrade/convert.mjs'
    import {guardWriters} from './src/data/upgrade/guards.mjs'
    guardWriters(beginUpgrade(preparationLease(process.env.TAMES_HOME)))
    process.kill(process.pid,'SIGKILL')
  `],{cwd:root,env:f.env,timeout:10000})
  assert.equal(killed.signal,'SIGKILL',killed.stderr.toString())
  const before = f.snapshot()
  const denied = {code:'EACCES'}
  await assert.rejects(pending.confirm(),denied)
  await assert.rejects((await previewAdd(file,options)).confirm(),denied)
  assert.throws(() => copyManagedRom(f.dir,next,rom),denied)
  assert.throws(() => old.lockGame(next,f.dir),denied)
  assert.throws(() => old.lockMigration(f.dir),denied)
  assert.throws(() => old.lockSettings(f.dir),denied)
  const settings = openSettings({root:f.dir}).edit('user','volume',20)
  assert.equal(settings.temporaryOnly,true)
  assert.deepEqual(settings.errors,[{scope:'user',field:'volume',code:'write-failed'}])
  assert.equal(fs.existsSync(f.path('config.json')),false)
  await assert.rejects(removeGame(f.dir,game),denied)
  assert.equal(ino(f.path('catalog.lock')),marker)
  assert.deepEqual(f.snapshot(),before)
  const lease = preparationLease(f.dir)
  try {
    const held = lease.claim({games:[game]})
    const intent = JSON.parse(fs.readFileSync(f.path('upgrade.json')))
    verifyGuards({lease,intent,...held})
    assert.throws(() => held.guards.catalog.initialize(),/read-only/)
    assert.deepEqual(f.snapshot(),before)
  } finally { lease.close() }
})

if (process.platform === 'win32') test('Windows registered root admission', async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../../scripts/inputs.mjs')
  const {checksum} = await import('../../../src/contracts/records.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot,KnownLocal} = process.env
  assert.ok(KnownLocal)
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  // Exit inside the disposable controller, once during the first write
  // and once after the first catalog publication. Neither runs JS cleanup.
  const service = join(stage,'src/data/files.mjs')
  const cut = 'stage.publish(destination)'
  const write = 'createPrivate(path, fd => writeBytes(fd, bytes))'
  fs.writeFileSync(service,fs.readFileSync(service,'utf8')
    .replace(write,"if (process.argv[2] === 'short' && path === join(import.meta.dirname,'../../inputs/short/.upgrade-next')) "+
      "createPrivate(path, fd => { writeBytes(fd,bytes.subarray(0,64)); process.exit(72) })\n  "+write)
    .replace(cut,cut+
      "\n    if (process.argv[2] === 'cut' && target === join(import.meta.dirname,'../../inputs/store/library.json')) process.exit(73)"))
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import child from 'node:child_process'
    import fs from 'node:fs'
    import {join} from 'node:path'
    import {home,storageRoot,freshRoot,preparedRoot} from './src/data/root.mjs'
    import {createPrivateDirectory,readWindowsRecord,writeNew} from './src/data/files.mjs'
    import {lockUpgrade,lockGuard} from './src/data/lock.mjs'
    import {decodeCatalogV2} from './src/data/library/catalog-records.mjs'
    import {openCurrentWriter,verifyCurrentFormat} from './src/data/upgrade/replay.mjs'
    import {writerLease} from './src/data/upgrade/lease.mjs'
    await import('./src/systems/windows.mjs')
    child.spawnSync = () => process.exit(74)
    assert.equal(home,join(${JSON.stringify(KnownLocal)},'Tames'))
    const base = join(import.meta.dirname,'inputs')
    const dir = storageRoot({TAMES_HOME:join(base,'store'),TERMGBA_HOME:home})
    assert.equal(dir,join(base,'store'))
    const path = name => join(dir,name)
    const record = name => readWindowsRecord(path(name),16384)
    const short = join(base,'short')
    if (process.argv[2] === 'short') {
      await openCurrentWriter(short)
      assert.fail('The short write did not fire')
    }
    if (process.argv[2] === 'cut') {
      assert.equal(freshRoot(dir),true)
      assert.equal(preparedRoot(dir,verifyCurrentFormat),false)
      assert.throws(() => verifyCurrentFormat(dir))
      await assert.rejects(writerLease(dir,{verify:verifyCurrentFormat}))
      assert.equal(fs.existsSync(dir),false)
      createPrivateDirectory(dir)
      await openCurrentWriter(dir)
      assert.fail('The interruption did not fire')
    }
    function snapshot(root) {
      return fs.readdirSync(root).sort().map(name => [name,readWindowsRecord(join(root,name),16384)])
    }
    async function refuse(root) {
      const before = snapshot(root)
      await assert.rejects(openCurrentWriter(root))
      assert.deepEqual(snapshot(root),before)
    }
    const stage = join(short,'.upgrade-next')
    const partial = readWindowsRecord(stage,64)
    assert.equal(partial.bytes.length,64)
    fs.appendFileSync(stage,Buffer.from([0]))
    await refuse(short)
    fs.truncateSync(stage,64)
    ;(await openCurrentWriter(short)).close()
    assert.equal(verifyCurrentFormat(short),true)
    assert.equal(readWindowsRecord(join(short,'format.json'),16384).info.ino,partial.info.ino)
    const upgrade = 'windows-upgrade.lock'
    for (let n = 0; n <= 3; ++n) {
      const root = join(base,'prefix'+n)
      createPrivateDirectory(root)
      const owner = lockUpgrade(root,n !== 0)
      if (!n) await assert.rejects(openCurrentWriter(root),{code:'EBUSY'})
      const held = ['migration','settings','catalog'].slice(0,n).map(name =>
        lockGuard({...owner,exclusive:true},name))
      for (const lock of held.reverse()) lock.close()
      owner.close()
      assert.ok(fs.existsSync(join(root,upgrade)))
      assert.equal(freshRoot(root),true)
      const before = snapshot(root)
      ;(await openCurrentWriter(root)).close()
      assert.equal(verifyCurrentFormat(root),true)
      for (const [name,{info}] of before) assert.equal(readWindowsRecord(join(root,name),1).info.ino,info.ino)
    }
    for (const [label,files] of Object.entries({
      unix:{'upgrade.lock':''},
      mixed:{[upgrade]:'','upgrade.lock':''},
      gap:{[upgrade]:'','settings.lock':''},
      foreign:{[upgrade]:'',other:''},
      marked:{[upgrade]:'','migration.lock':'1'},
      early:{[upgrade]:'','migration.lock':'','.upgrade-next':''}
    })) {
      const root = join(base,'invalid-'+label)
      createPrivateDirectory(root)
      for (const [name,bytes] of Object.entries(files)) writeNew(join(root,name),Buffer.from(bytes))
      await refuse(root)
    }
    const journal = record('upgrade.json'), first = record('library.json')
    assert.equal(JSON.parse(journal.bytes).platform,'win32')
    assert.equal(decodeCatalogV2(first.bytes).revision,1)
    assert.equal(fs.existsSync(path('library.backup.json')),false)
    assert.equal(preparedRoot(dir,verifyCurrentFormat),false)
    assert.equal(freshRoot(dir),true)
    writeNew(path('foreign'),Buffer.from('keep'))
    await refuse(dir)
    fs.unlinkSync(path('foreign'))
    writeNew(path('.format-next'),Buffer.from('invalid'))
    await refuse(dir)
    fs.unlinkSync(path('.format-next'))
    writeNew(path('.format-next'),first.bytes.subarray(0,12))
    const writer = await openCurrentWriter(dir)
    const {guards} = writer.claim({locks:['catalog','settings']})
    assert.equal(guards.catalog.initialized(),true)
    writer.close()
    assert.equal(verifyCurrentFormat(dir),true)
    assert.equal(record('format.json').info.ino,journal.info.ino)
    assert.deepEqual(record('library.json'),first)
    assert.deepEqual(record('library.backup.json').bytes,first.bytes)
    const ready = snapshot(dir)
    ;(await openCurrentWriter(dir)).close()
    assert.deepEqual(snapshot(dir),ready)
    writeNew(path('upgrade.json'),journal.bytes)
    assert.throws(() => verifyCurrentFormat(dir))
    await refuse(dir)
    fs.unlinkSync(path('upgrade.json'))
    fs.unlinkSync(path('settings.lock'))
    await refuse(dir)
    writeNew(path('settings.lock'),Buffer.alloc(0))
    await refuse(dir)
    const legacy = join(base,'legacy')
    createPrivateDirectory(legacy)
    writeNew(join(legacy,'format.json'),Buffer.from('{"version":2}'))
    await refuse(legacy)
    const target = join(base,'new'), link = join(base,'redirect')
    createPrivateDirectory(target)
    fs.symlinkSync(target,link,'junction')
    await assert.rejects(openCurrentWriter(storageRoot({TERMGBA_HOME:link})))
    assert.deepEqual(fs.readdirSync(target),[])
    fs.unlinkSync(link)
    const missing = join(base,'missing')
    ;(await openCurrentWriter(missing)).close()
    assert.equal(verifyCurrentFormat(missing),true)
    console.log('Windows root admission passed')
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(fs.readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  const run = mode => spawnSync(exe,[mode],{cwd,env:{...env,LOCALAPPDATA:cwd,TAMES_HOME:cwd},
    timeout:20000,encoding:'utf8',stdio:'pipe'})
  const partial = run('short')
  assert.equal(partial.status,72,partial.stderr)
  const interrupted = run('cut')
  assert.equal(interrupted.status,73,interrupted.stderr)
  const retried = run('retry')
  assert.equal(retried.status,0,retried.stderr)
  assert.match(retried.stdout,/Windows root admission passed/)
})
