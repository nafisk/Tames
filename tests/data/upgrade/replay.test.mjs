import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {game} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {initializeIndex, inspectIndexesV2} from '../../../src/data/storage/index.mjs'
import {libraryEntry, peekCatalogV2, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {inventoryTree} from '../../../src/data/upgrade/inventory.mjs'
import {finishStaged} from '../../../src/data/files.mjs'
import {publishConversion, beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {sealSnapshot} from '../../../src/data/upgrade/snapshot.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {abortUpgrade, openWriter, verifyFormat} from '../../../src/data/upgrade/replay.mjs'

const folders = ['games/gba','roms/gba']
const locks = ['catalog.lock','settings.lock','migration.lock','upgrade.lock']
const session = 'games/gba/'+game.digest
const stat = path => fs.lstatSync(path,{bigint:true})
const mode = path => Number(stat(path).mode & 0o7777n)

function home(t) {
  t.after(() => {
    for (const name of folders) if (fs.existsSync(path(name))) fs.chmodSync(path(name),0o700)
  })
  const fixture = storageFixture(t)
  const dir = fs.realpathSync(fixture.dir)
  fs.chmodSync(dir,0o700)
  const path = name => join(dir,name)
  return {...fixture,dir,path}
}

function seed(dir,identity = game) {
  const lock = lockGame(identity,dir)
  try { initializeIndex(lock) } finally { lock.close() }
}

function guard(dir) {
  const lease = preparationLease(dir)
  try { return guardWriters(beginUpgrade(lease)).intent }
  finally { lease.close() }
}

async function retry(dir) {
  const writer = await openWriter(dir)
  try {
    writer.claim({games:[game],locks:['migration','settings','catalog']})
    assert.equal(verifyFormat(dir),true)
    assert.equal(peekCatalogV2(dir).version,2)
    assert.equal(inspectIndexesV2(join(dir,session),game).current.version,2)
    assert.equal(fs.existsSync(join(dir,'upgrade.json')),false)
    for (const name of folders) assert.equal(mode(join(dir,name)),0o700)
    for (const name of locks) assert.equal(mode(join(dir,name)),name === 'upgrade.lock' ? 0o600 : 0o400)
  } finally { writer.close() }
}

// Instrument only the disposable writer. SIGKILL bypasses JS cleanup, so
// each restart sees exactly what was present at the selected boundary.
const crash = `
  import fs from 'node:fs'
  import {syncBuiltinESMExports} from 'node:module'
  let count = 0
  function stop(name) {
    if (++count !== Number(process.argv[1])) return
    fs.writeSync(1,name)
    process.kill(process.pid,'SIGKILL')
  }
  function wrap(name,call) {
    return (...args) => {
      stop('before '+name)
      const result = call(...args)
      stop('after '+name)
      return result
    }
  }
  for (const name of ['fsyncSync','renameSync','unlinkSync','fchmodSync','ftruncateSync'])
    fs[name] = wrap(name,fs[name])
  syncBuiltinESMExports()
  const get = process.getBuiltinModule
  process.getBuiltinModule = name => {
    const mod = get(name)
    if (name !== 'node:ffi') return mod
    return {dlopen(...args) {
      const lib = mod.dlopen(...args)
      return {functions:{renamex_np:wrap('renameExclusive',lib.functions.renamex_np)}}
    }}
  }
  const {openWriter,abortUpgrade} = await import('./src/data/upgrade/replay.mjs')
  if (process.argv[2] === 'abort') abortUpgrade(process.env.TAMES_HOME)
  else (await openWriter(process.env.TAMES_HOME)).close()
  fs.writeSync(1,String(count))
`

for (const action of ['upgrade','abort']) test('retry twice around every sync and rename during '+action,async t => {
  const seen = new Set()
  for (let cut=1; ; cut++) {
    assert.ok(cut <= 1024,'The writer never reached a complete run')
    const f = home(t)
    seed(f.dir)
    const before = snapshot(f.path(session))
    if (action === 'abort') guard(f.dir)
    const inode = stat(f.path(session+'/session.lock')).ino
    const result = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',crash,
      String(cut),action],{cwd:join(import.meta.dirname,'../../..'),env:f.env,encoding:'utf8',timeout:15000})
    if (result.status === 0) {
      assert.equal(Number(result.stdout),cut-1)
      for (const event of ['fsyncSync','renameSync',...(action === 'upgrade'?['renameExclusive']:['ftruncateSync'])])
        for (const side of ['before','after']) assert.ok(seen.has(side+' '+event))
      t.diagnostic(action+' survived '+(cut-1)+' interruption points')
      break
    }
    assert.equal(result.signal,'SIGKILL',result.stderr)
    seen.add(result.stdout)
    try {
      if (action === 'upgrade') {
        await retry(f.dir)
        const first = inventoryTree(f.dir)
        await retry(f.dir)
        assert.deepEqual(inventoryTree(f.dir),first)
        assert.deepEqual(snapshot(f.path('rollback/v1/'+session)),before)
      } else {
        abortUpgrade(f.dir)
        abortUpgrade(f.dir)
        assert.equal(stat(f.path('catalog.lock')).size,0n)
        for (const name of locks) assert.equal(mode(f.path(name)),0o600)
        for (const name of folders) assert.equal(mode(f.path(name)),0o700)
        assert.deepEqual(snapshot(f.path(session)),before)
        assert.equal(fs.existsSync(f.path('upgrade.json')),false)
      }
      assert.equal(stat(f.path(session+'/session.lock')).ino,inode)
    } catch (error) { throw Error(action+' cut '+cut+' '+result.stdout,{cause:error}) }
  }
})

test('replay never recreates a recorded guard or a lock-only session', async t => {
  for (const name of [...locks,session+'/session.lock']) {
    const f = home(t)
    lockGame(game,f.dir).close()
    guard(f.dir)
    fs.unlinkSync(f.path(name))
    const before = f.snapshot()
    for (let i = 0; i < 2; i++) {
      await assert.rejects(openWriter(f.dir))
      assert.deepEqual(f.snapshot(),before)
    }
  }
})

test('abort preserves absent, empty and initialized marker evidence on the original locks', async t => {
  for (const prior of ['absent','empty','initialized']) {
    const f = home(t)
    if (prior === 'empty') fs.writeFileSync(f.path('catalog.lock'),'',{mode:0o600})
    if (prior === 'initialized') await updateCatalog(f.dir,() => {})
    const intent = guard(f.dir)
    assert.equal(intent.locks['catalog.lock'],prior)
    abortUpgrade(f.dir)
    abortUpgrade(f.dir)
    for (const file of locks) {
      const entry = intent.entries.find(entry => entry.name === file)
      assert.equal(mode(f.path(file)),0o600)
      assert.equal(String(stat(f.path(file)).ino),entry.ino)
      assert.equal(fs.readFileSync(f.path(file),'utf8'),file === 'catalog.lock' && prior === 'initialized' ? '1' : '')
    }
  }
})

test('a changed guard or unknown staged journal blocks admission without cleanup', async t => {
  for (const file of ['catalog.lock','settings.lock','.upgrade-next','format.json']) {
    const f = home(t)
    const writer = await openWriter(f.dir)
    writer.close()
    if (file.endsWith('.lock')) {
      const path = f.path(file)
      fs.renameSync(path,path+'.original')
      fs.writeFileSync(path,fs.readFileSync(path+'.original'),{mode:0o400})
    } else fs.writeFileSync(f.path(file),'unknown',{mode:0o600})
    const before = f.snapshot()
    await assert.rejects(openWriter(f.dir))
    assert.deepEqual(f.snapshot(),before)
  }
})

test('a late v1 index stays isolated and never replaces the snapshot or newer play', async t => {
  const f = home(t)
  seed(f.dir)
  await retry(f.dir)
  const sealed = inventoryTree(f.path('rollback/v1'))
  const late = {...game,digest:'c'.repeat(64)}
  seed(f.dir,late)
  const before = f.snapshot()
  for (let i=0;i<2;i++) {
    const writer = await openWriter(f.dir)
    assert.throws(() => writer.claim({games:[late]}),{code:'ELATEV1'})
    await retry(f.dir)
  }
  assert.deepEqual(f.snapshot(),before)
  assert.deepEqual(inventoryTree(f.path('rollback/v1')),sealed)
})

test('a sealed copy cannot be aborted and interrupted external media cannot change catalog decisions', async t => {
  const f = home(t)
  const linked = join(f.root,'linked.gba')
  const retired = {system:'gba',digest:'cdcfdfdc9ebfa9df9e9a532741d0e5c2dce6c4b39e379cd25002d0fc8980f53c'}
  await updateCatalog(f.dir,data => { data.entries.push(libraryEntry(retired,linked,1)) })
  seed(f.dir)
  const lease = preparationLease(f.dir)
  const context = guardWriters(beginUpgrade(lease))
  sealSnapshot(context)
  const rename = fs.renameSync
  const hook = t.mock.method(fs,'renameSync',(from,to) => {
    rename(from,to)
    if (to === f.path('library.json')) throw Error('cut after first mirror')
  })
  try { assert.throws(() => publishConversion(context),/first mirror/) }
  finally { hook.mock.restore(); lease.close() }
  const expected = fs.readFileSync(f.path('library.json'))
  assert.throws(() => abortUpgrade(f.dir))
  fs.writeFileSync(linked,'different')
  await retry(f.dir)
  await retry(f.dir)
  assert.deepEqual(fs.readFileSync(f.path('library.backup.json')),expected)
  assert.equal(peekCatalogV2(f.dir).entries.length,0)
})

test('only an exact staged prefix can be completed', t => {
  const f = home(t)
  const bytes = Buffer.alloc(135000,9)
  for (const size of [0,65536,bytes.length]) {
    const file = f.path('prefix-'+size)
    fs.writeFileSync(file,bytes.subarray(0,size),{mode:0o600})
    const ino = stat(file).ino
    finishStaged(file,bytes)
    assert.equal(stat(file).ino,ino)
    assert.deepEqual(fs.readFileSync(file),bytes)
  }
  const foreign = f.path('other')
  fs.writeFileSync(foreign,'unrelated',{mode:0o600})
  assert.throws(() => finishStaged(foreign,bytes))
  assert.equal(fs.readFileSync(foreign,'utf8'),'unrelated')
})

test('a foreign record or a newer index prevents cleanup after an interrupted conversion', async t => {
  for (const foreign of ['game.json','transition.json']) {
    const f = home(t)
    seed(f.dir)
    const lease = preparationLease(f.dir)
    try {
      const context = guardWriters(beginUpgrade(lease))
      sealSnapshot(context)
      publishConversion(context)
    } finally { lease.close() }
    fs.writeFileSync(f.path(session+'/'+foreign),'unexpected')
    const prior = f.snapshot()
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(openWriter(f.dir))
      assert.deepEqual(f.snapshot(),prior)
    }
  }
})

test('a partial snapshot is completed only from its original, on the same inode', async t => {
  const f = home(t)
  seed(f.dir)
  const lease = preparationLease(f.dir)
  const context = guardWriters(beginUpgrade(lease))
  const write = fs.writeFileSync
  const hook = t.mock.method(fs,'writeFileSync',(fd,bytes,...args) => {
    if (context.intent.phase === 'copying' && context.intent.seal.id && bytes.length > 32) {
      write(fd,bytes.subarray(0,32),...args)
      throw Object.assign(Error('No space in fixture'),{code:'ENOSPC'})
    }
    return write(fd,bytes,...args)
  })
  try { assert.throws(() => sealSnapshot(context),{code:'ENOSPC'}) }
  finally { hook.mock.restore(); lease.close() }
  const name = session+'/game.json'
  const part = f.path(context.intent.seal.stage+'/'+name)
  const before = stat(part)
  assert.equal(before.size,32n)
  await retry(f.dir)
  const final = f.path('rollback/v1/'+name)
  assert.equal(stat(final).ino,before.ino)
  assert.ok(stat(final).size > 32n)
  await retry(f.dir)
})

const v3 = {version:3}
const record = path => JSON.parse(fs.readFileSync(path))

test('v3 finishes a pending v1 operation before sealing the released home', async t => {
  const f = home(t)
  seed(f.dir)
  const original = snapshot(f.path(session))
  const prior = guard(f.dir)
  const writer = await openWriter(f.dir,v3)
  try {
    writer.claim({games:[game]})
    assert.equal(verifyFormat(f.dir,3),true)
    const marker = record(f.path('format.json'))
    const sealed = f.path('rollback/pre-m2-'+marker.operation)
    const released = record(join(sealed,'format.json'))
    assert.equal(released.version,2)
    assert.equal(released.operation,prior.operation)
    assert.notEqual(released.operation,marker.operation)
    assert.deepEqual(snapshot(f.path('rollback/v1/'+session)),original)
    assert.deepEqual(snapshot(join(sealed,session)),snapshot(f.path(session)))
    assert.equal(inspectIndexesV2(f.path(session),game).current.version,2)
    assert.equal(fs.existsSync(f.path('upgrade.json')),false)
  } finally { writer.close() }
})

async function refuse(f) {
  const before = inventoryTree(f.dir)
  await assert.rejects(openWriter(f.dir,v3),{code:'ERECOVERY'})
  assert.deepEqual(inventoryTree(f.dir),before)
}

test('v3 creates a fresh marker exclusively and preserves unknown admission evidence', async t => {
  const f = home(t)
  const rename = fs.renameSync
  const hook = t.mock.method(fs,'renameSync',(from,to) => {
    assert.notEqual(to,f.path('format.json'))
    rename(from,to)
  })
  try { (await openWriter(f.dir,v3)).close() } finally { hook.mock.restore() }
  assert.equal(verifyFormat(f.dir,3),true)
  assert.equal(peekCatalogV2(f.dir).version,2)
  assert.equal(fs.existsSync(f.path('rollback')),false)
  await assert.rejects(openWriter(f.dir),{code:'ERECOVERY'})
  fs.writeFileSync(f.path('.format-next'),'foreign',{mode:0o600})
  await refuse(f)
  fs.unlinkSync(f.path('.format-next'))
  fs.writeFileSync(f.path('format.json'),'unknown')
  await refuse(f)
})

async function interruptReplacement(t,f,after) {
  const rename = fs.renameSync
  const hook = t.mock.method(fs,'renameSync',(from,to) => {
    if (to !== f.path('format.json')) return rename(from,to)
    assert.equal(from,f.path('.format-next'))
    if (after) rename(from,to)
    throw Error('interrupted v3 replacement')
  })
  try { await assert.rejects(openWriter(f.dir,v3),/interrupted v3 replacement/) }
  finally { hook.mock.restore() }
  const intent = record(f.path('upgrade.json'))
  assert.equal(intent.version,2)
  assert.equal(intent.phase,'marking')
  assert.equal(intent.marker.ino,String(stat(f.path(after ? 'format.json' : '.format-next')).ino))
  return intent
}

test('v3 replays both sides of replacement only with the original or staged identity', async t => {
  const f = home(t)
  const writer = await openWriter(f.dir)
  const games = ['gb','gbc'].map(system => ({system,digest:game.digest}))
  try { writer.claim({games}) } finally { writer.close() }
  const dest = f.path('format.json')
  const stage = f.path('.format-next')
  const original = fs.readFileSync(dest)
  const intent = await interruptReplacement(t,f,false)
  assert.deepEqual(intent.stores.map(store => store.game),games)
  assert.deepEqual(fs.readFileSync(f.path(intent.seal.final+'/format.json')),original)
  const next = fs.readFileSync(stage)
  fs.writeFileSync(stage,'foreign')
  await refuse(f)
  fs.writeFileSync(stage,next)
  const aside = join(f.root,'aside')
  async function substitute(path) {
    fs.renameSync(path,aside)
    fs.copyFileSync(aside,path)
    await refuse(f)
    fs.renameSync(aside,path)
  }
  await substitute(dest)
  fs.writeFileSync(dest,'unknown')
  await refuse(f)
  fs.writeFileSync(dest,original)
  assert.deepEqual(await interruptReplacement(t,f,true),intent)
  await substitute(dest)
  const sealed = f.path(intent.seal.final+'/format.json')
  fs.renameSync(sealed,aside)
  await assert.rejects(openWriter(f.dir,v3),/Rollback evidence/)
  fs.renameSync(aside,sealed)
  ;(await openWriter(f.dir,v3)).close()
  assert.deepEqual(fs.readFileSync(dest),next)
  assert.equal(record(dest).snapshot,intent.seal.digest)
  assert.equal(fs.existsSync(f.path('upgrade.json')),false)
  const before = inventoryTree(f.dir)
  ;(await openWriter(f.dir,v3)).close()
  assert.deepEqual(inventoryTree(f.dir),before)
})

test('v3 replay excludes the archived v0.1.0 writer without changing the home',
  {skip:process.platform !== 'darwin' && 'The archived writer requires its Mac storage binding'}, async t => {
    const f = home(t)
    const cwd = join(f.root,'archive')
    fs.mkdirSync(cwd,{mode:0o700})
    const input = execFileSync('git',['archive','3f4094f2e31160a23d034f3746cfc1efcc037aff',
      'src/data','src/contracts','src/systems'],{cwd:join(import.meta.dirname,'../../..'),maxBuffer:32<<20,
      env:{...f.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
        GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file'}})
    execFileSync('tar',['-xf','-'],{cwd,input,env:f.env})
    const run = source => execFileSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
      import assert from 'node:assert/strict'
      import {openWriter,verifyFormat} from './src/data/upgrade/replay.mjs'
      import {realpathSync} from 'node:fs'
      const dir = realpathSync(process.env.TAMES_HOME)
      ${source}
    `],{cwd,env:f.env,timeout:10000})
    const writer = await openWriter(f.dir)
    writer.close()
    run('assert.equal(verifyFormat(dir),true)')
    await interruptReplacement(t,f,true)
    const upgraded = await openWriter(f.dir,v3)
    upgraded.close()
    const before = inventoryTree(f.dir)
    run(`
      assert.throws(() => verifyFormat(dir),{code:'ERECOVERY'})
      await assert.rejects(openWriter(dir),{code:'ERECOVERY'})
    `)
    assert.deepEqual(inventoryTree(f.dir),before)
  })
