import assert from 'node:assert/strict'
import {execFileSync, fork, spawn} from 'node:child_process'
import {chmodSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync,
  unlinkSync, writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../scripts/history.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {inspectIndexesV2} from '../../src/data/storage/index.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {storageRoot} from '../../src/data/root.mjs'
import {preparationLease, writerLease} from '../../src/data/upgrade/lease.mjs'
import {lockCatalog, lockGame, lockSettings, lockUpgrade, protectPublication, sessionBusy} from '../../src/data/lock.mjs'

const game = {system: 'gba', digest: 'a'.repeat(64)}
const other = {...game, digest: 'b'.repeat(64)}

function contender(t, env) {
  const child = fork(new URL('../fixtures/lock-holder.mjs', import.meta.url), [], {
    env, timeout: 10000, killSignal: 'SIGKILL'
  })
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})))
  const receive = () => Promise.race([
    new Promise(resolve => child.once('message', resolve)),
    exit.then(result => { throw Error('Unexpected child exit ' + JSON.stringify(result)) })
  ])
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    return exit
  }
  t.after(stop)
  return {
    pid: child.pid, ready: receive(), stop,
    run(identity) {
      const reply = receive()
      child.send(identity)
      return reply
    }
  }
}

test('prefer explicit save homes and use the platform default', () => {
  assert.equal(storageRoot({TAMES_HOME: '/one', TERMGBA_HOME: '/two'}), '/one')
  assert.equal(storageRoot({TAMES_HOME: '', TERMGBA_HOME: '/two'}), '/two')
  if (process.platform === 'linux') {
    assert.equal(storageRoot({}), join(homedir(), '.local/share/tames'))
    assert.equal(storageRoot({HOME:'/local',XDG_DATA_HOME:'relative'}), '/local/.local/share/tames')
    assert.equal(storageRoot({XDG_DATA_HOME:'/custom'}), '/custom/tames')
    return
  }
  assert.equal(storageRoot({}), join(homedir(), 'Library', 'Application Support', 'termgba'))
  assert.equal(storageRoot({HOME: '/local'}), '/local/Library/Application Support/termgba')
})

test('both home overrides and the default share the original player’s exact lock inode', {skip:process.platform === 'linux' && 'The original writer only ran on Darwin'}, async t => {
  const {root, env} = storageFixture(t)
  const archive = join(root, 'original')
  mkdirSync(archive, {mode:0o700})
  const input = execFileSync('git', ['archive', writerHistory().threeSlot.revision, '--',
    'session.mjs', 'storage/lock.mjs'], {cwd:new URL('../../', import.meta.url),
    env:{...env, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
      GIT_ALLOW_PROTOCOL:'file', GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1'}})
  execFileSync('tar', ['-xf', '-'], {input, cwd:archive, env})
  const original = await import(pathToFileURL(join(archive, 'session.mjs')))
  const locks = await import(pathToFileURL(join(archive, 'storage/lock.mjs')))
  const custom = join(root, 'player data'), legacy = join(root, 'old data')
  for (const overrides of [
    {TAMES_HOME:custom, TERMGBA_HOME:legacy},
    {TAMES_HOME:'', TERMGBA_HOME:legacy},
    {TAMES_HOME:'', TERMGBA_HOME:''}
  ]) {
    const paths = {...env, ...overrides}
    const location = original.storageRoot(paths)
    assert.equal(storageRoot(paths), location)
    const former = locks.lockGame(game, location)
    const path = join(former.dir, 'session.lock')
    const inode = statSync(path, {bigint:true}).ino
    try {
      const blocked = contender(t, paths)
      await blocked.ready
      assert.deepEqual(await blocked.run(game), {busy:true, owner:process.pid})
      if (location === custom) assert.equal(existsSync(legacy), false)
    } finally { former.close() }
    const current = contender(t, paths)
    await current.ready
    try {
      assert.deepEqual(await current.run(game), {dir:former.dir})
      assert.equal(statSync(path, {bigint:true}).ino, inode)
      assert.throws(() => locks.lockGame(game, location), {code:'EBUSY', owner:current.pid})
    } finally { await current.stop() }
  }
})

test('resolving the player home and locks loads no diagnostic code and writes no files', t => {
  const {root, env, snapshot} = storageFixture(t)
  const lock = new URL('../../src/data/lock.mjs', import.meta.url)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import {registerHooks} from 'node:module'
    registerHooks({resolve(specifier, context, next) {
      const result = next(specifier, context)
      if (result.url.includes('/src/diagnostics/')) throw Error('Unexpected diagnostic dependency')
      return result
    }})
    await import(process.argv[1])
  `, lock.href], {cwd:root, env})
  assert.deepEqual(snapshot(), [])
})

test('an unsafe first choice never falls back to another home', t => {
  const {root, env, snapshot} = storageFixture(t)
  const link = join(root, 'redirect')
  symlinkSync(env.TERMGBA_HOME, link)
  const paths = {...env, TAMES_HOME:link}
  const before = snapshot()
  assert.throws(() => lockGame(game, storageRoot(paths)), /Unsafe/)
  assert.deepEqual(snapshot(), before)
})

test('two processes race for one game, a third opens another, and death permits reopen', async t => {
  const {env, dir} = storageFixture(t)
  const kids = [contender(t, env), contender(t, env), contender(t, env)]
  await Promise.all(kids.map(child => child.ready))
  const results = await Promise.all(kids.map((child, i) => child.run(i === 2 ? other : game)))
  const first = results.slice(0, 2)
  assert.equal(first.filter(result => result.busy).length, 1)
  const winner = first.findIndex(result => result.dir)
  const path = join(first[winner].dir, 'session.lock')
  const inode = statSync(path, {bigint: true}).ino
  assert.ok(results[2].dir)
  assert.notEqual(results[2].dir, first[winner].dir)
  assert.throws(() => lockGame(game, dir), {code: 'EBUSY', owner: kids[winner].pid})
  assert.equal((await kids[winner].stop()).signal, 'SIGKILL')
  const replacement = lockGame(game, dir)
  try {
    replacement.assertHeld()
    assert.equal(statSync(path, {bigint: true}).ino, inode)
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY', owner: process.pid})
    assert.throws(() => lockGame(other, dir), {code: 'EBUSY', owner: kids[2].pid})
  } finally { replacement.close() }
  await kids[2].stop()
})

test('a pending retry keeps its lease despite a misleading PID until owner exit', async t => {
  const {env,dir} = storageFixture(t)
  const owner = contender(t,env)
  await owner.ready
  const held = await owner.run({retry:game})
  const path = join(held.dir,'session.lock')
  writeFileSync(path,process.pid+'\n')
  const blocked = () => {
    const start = performance.now()
    assert.equal(sessionBusy(game,dir),true)
    assert.throws(() => lockGame(game,dir),{code:'EBUSY',owner:process.pid})
    assert.ok(performance.now()-start < 2000)
    assert.equal(readFileSync(path,'utf8'),process.pid+'\n')
  }
  blocked()
  assert.equal(await owner.run('retry'),'retried')
  blocked()
  await owner.stop()
  assert.equal(sessionBusy(game,dir),false)
  lockGame(game,dir).close()
})

test('shared upgrade readers exclude setup while catalog and settings exclude other writers', t => {
  const {dir} = storageFixture(t)
  const first = lockUpgrade(dir,false)
  const second = lockUpgrade(dir,false,true)
  try {
    assert.equal(first.identity(),second.identity())
    assert.throws(() => lockUpgrade(dir,true),{code:'EBUSY'})
    first.close()
    assert.throws(() => lockUpgrade(dir,true),{code:'EBUSY'})
    for (const open of [lockSettings,lockCatalog]) {
      const owner = open(dir)
      try { assert.throws(() => open(dir),{code:'EBUSY'}) }
      finally { owner.close() }
      open(dir).close()
    }
  } finally { second.close(); first.close() }
  lockUpgrade(dir,true,true).close()
})

test('populated games and catalogs never replace a missing stable lock', t => {
  const {dir,snapshot} = storageFixture(t)
  const owner = lockGame(game,dir)
  owner.close()
  unlinkSync(join(owner.dir,'session.lock'))
  writeFileSync(join(owner.dir,'save'),'keep')
  writeFileSync(join(dir,'library.json'),'keep')
  const before = snapshot()
  assert.throws(() => lockGame(game,dir),{code:'ERECOVERY'})
  assert.throws(() => lockCatalog(dir),{code:'ECATALOG'})
  assert.deepEqual(snapshot(),before)
})

if (process.platform === 'win32') test('Windows registered writer leases', async () => {
  const fs = await import('node:fs')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {checksum} = await import('../../src/contracts/records.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  // Re-seal the disposable launcher with the fixture as its only controller.
  const holder = 'tests/fixtures/lock-holder.mjs'
  mkdirSync(join(stage,'tests/fixtures'),{recursive:true})
  fs.copyFileSync(new URL('../fixtures/lock-holder.mjs',import.meta.url),join(stage,holder))
  writeFileSync(join(stage,'terminal.mjs'),
    "await import('./src/systems/windows.mjs')\nawait import('./"+holder+"')\n")
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && statSync(join(stage,name)).isFile())
      files[id] = checksum(readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  const output = execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:20000,stdio:'pipe'})
  assert.match(output,/Windows writer leases passed/)
})

test('private directories and stable lock survive failed contenders and stale owner metadata', t => {
  const {root} = storageFixture(t)
  const dir = join(root, 'new')
  const first = lockGame(game, dir)
  const path = join(first.dir, 'session.lock')
  for (const name of [dir, join(dir, 'games'), join(dir, 'games', 'gba'), first.dir])
    assert.equal(statSync(name).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  try {
    writeFileSync(path, 'invalid')
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY'})
    assert.equal(readFileSync(path, 'utf8'), 'invalid')
    first.assertHeld()
  } finally { first.close() }
  assert.throws(() => first.assertHeld(), /closed/)
  writeFileSync(path, process.pid + '\n')
  const next = lockGame(game, dir)
  try {
    first.close()
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY'})
  } finally { next.close() }
})

test('reject unsafe identities, links, loose permissions and replaced lock files', t => {
  const {dir, root} = storageFixture(t)
  for (const key of [{...game, system: '..'}, {...game, digest: '../save'}, {...game, system: undefined}])
    assert.throws(() => lockGame(key, dir), /identity/)
  const target = join(root, 'untouched')
  writeFileSync(target, 'original', {mode: 0o600})
  const lock = lockGame(game, dir)
  const path = join(lock.dir, 'session.lock')
  renameSync(path, path + '.old')
  try {
    symlinkSync(target, path)
    assert.throws(() => lock.assertHeld(), /replaced/)
  } finally { lock.close() }
  assert.throws(() => lockGame(game, dir))
  unlinkSync(path)
  linkSync(target, path)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  assert.equal(readFileSync(target, 'utf8'), 'original')
  unlinkSync(path)
  writeFileSync(path, 'unsafe')
  chmodSync(path, 0o644)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  assert.equal(readFileSync(path, 'utf8'), 'unsafe')
  chmodSync(lock.dir, 0o755)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  symlinkSync(dir, join(root, 'redirect'))
  assert.throws(() => lockGame(other, join(root, 'redirect')), /Unsafe/)
})

const verify = dir => readFileSync(join(dir,'format.json'),'utf8') === 'ready'
function prepare(lease) {
  const {guards} = lease.claim()
  guards.catalog.initialize()
  for (const name of Object.keys(guards)) chmodSync(join(lease.dir,name+'.lock'),0o400)
  writeFileSync(join(lease.dir,'format.json'),'ready',{mode:0o600})
}

test('v2 rechecks between exclusive setup and shared admission, including publishing', async t => {
  const {dir} = storageFixture(t)
  const first = await writerLease(dir,{verify, prepare(lease) {
    assert.equal(lease.exclusive,true)
    assert.throws(() => preparationLease(dir),{code:'EBUSY'})
    prepare(lease)
  }})
  const {sessions,guards} = first.claim({games:[game],locks:['catalog','migration','settings']})
  assert.deepEqual(Object.keys(guards),['migration','settings','catalog'])
  assert.throws(() => guards.catalog.initialize(), /read-only/)
  const second = await writerLease(dir,{verify,prepare:assert.fail})
  second.claim({games:[other]})
  const third = await writerLease(dir,{verify})
  assert.throws(() => third.claim({games:[game]}),{code:'EBUSY'})
  const session = sessions.get('gba/'+game.digest)
  const done = protectPublication(session)
  assert.throws(() => first.close(), /pending/)
  done()
  const pending = join(dir,'upgrade.json')
  writeFileSync(pending,'intent')
  assert.throws(() => session.assertHeld(), /preparation required/)
  await assert.rejects(writerLease(dir,{verify,prepare:assert.fail}),{code:'EBUSY'})
  unlinkSync(pending)
  first.close()
  assert.throws(() => preparationLease(dir),{code:'EBUSY'})
  second.close()
  const upgrade = preparationLease(dir)
  const ordered = upgrade.claim({games:[other,game]})
  assert.deepEqual([...ordered.sessions.keys()],['gba/'+game.digest,'gba/'+other.digest])
  assert.equal(ordered.guards.catalog.initialized(),true)
  await assert.rejects(writerLease(dir,{verify}),{code:'EBUSY'})
  upgrade.close()
})

test('v2 preparation unwinds a partial claim and keeps all stable lock bytes', t => {
  const {dir,snapshot} = storageFixture(t)
  lockGame(game,dir).close()
  const busy = lockGame(other,dir)
  const lease = preparationLease(dir)
  const before = snapshot()
  assert.throws(() => lease.claim({games:[other,game]}),{code:'EBUSY'})
  assert.deepEqual(snapshot(),before)
  busy.close()
  const retry = preparationLease(dir)
  const {sessions} = retry.claim({games:[game,other]})
  assert.equal(sessions.size,2)
  retry.close()
  for (const [file,data] of before) if (data) assert.deepEqual(readFileSync(join(dir,file)),data)
})

test('v2 surviving child keeps its own lease after its launcher exits', async t => {
  const {dir,env} = storageFixture(t)
  const lease = await writerLease(dir,{verify,prepare})
  const script = `
    import {writerLease} from ${JSON.stringify(new URL('../../src/data/upgrade/lease.mjs',import.meta.url))}
    const child = await writerLease(process.env.TAMES_HOME,{verify:() => true})
    child.claim({games:[${JSON.stringify(game)}]})
    process.stdin.resume().once('end', () => child.close())
    process.stdout.write('held')
  `
  const parent = spawn(process.execPath,['--input-type=module','-e',`
    import {spawn} from 'node:child_process'
    spawn(process.execPath,['--input-type=module','-e',process.argv[1]],{stdio:'inherit'}).unref()
  `,script],{env,stdio:['pipe','pipe','inherit']})
  t.after(() => parent.stdin.destroy())
  const exit = once(parent,'exit')
  const eof = once(parent.stdout,'end')
  const ready = await Promise.race([once(parent.stdout,'data'),eof])
  assert.equal(ready[0]?.toString(),'held')
  assert.deepEqual(await exit,[0,null])
  lease.close()
  assert.throws(() => preparationLease(dir),{code:'EBUSY'})
  parent.stdin.end()
  await eof
  preparationLease(dir).close()
})

test('a checkpoint worker can finish a save after its controller exits', {timeout:20000}, async t => {
  const {root,dir,env} = storageFixture(t)
  chmodSync(dir,0o700)
  const data = realpathSync(dir)
  const path = join(realpathSync(root),'game.gba')
  writeFileSync(path,testRom(),{mode:0o600})
  const {identity} = readGba(path)
  const moduleURL = name => JSON.stringify(new URL(name,import.meta.url))
  // Only the runner keeps the worker alive. The controlling process exits
  // when the first checkpoint commits, leaving stdin as the detach signal.
  const runner = `
    import {once} from 'node:events'
    import {Worker} from 'node:worker_threads'
    import {checkpointService} from ${moduleURL('../../src/runtime/checkpoints.mjs')}
    import {candidateBuild as build} from ${moduleURL('../../src/systems/mgba/compat.mjs')}
    import {savedMoment} from ${moduleURL('../fixtures/records.mjs')}
    const game = ${JSON.stringify(identity)}
    const end = once(process.stdin.resume(),'end')
    setTimeout(() => process.exit(1),15000).unref()
    const saves = await checkpointService(null,{game,root:process.env.TAMES_HOME,build,
      session:'survivor',route:{path:process.argv[1],direct:true},
      launch:workerData => new Worker(new URL(${moduleURL('../fixtures/slot-launch.mjs')}),
        {workerData,execArgv:['--experimental-ffi']})})
    let sequence = 0
    saves.attach({describe:() => ({snapshots:true,build}),
      capture:() => ({...savedMoment(build,++sequence),game})})
    await saves.publish({frameNumber:1,activeMs:16})
    process.send('ready')
    await end
    const result = await saves.detach({frameNumber:2,activeMs:32},'detach')
    await saves.close()
    process.stdout.write(result.outcome)
  `
  const owner = spawn(process.execPath,['--input-type=module','-e',`
    import {spawn} from 'node:child_process'
    import {once} from 'node:events'
    const child = spawn(process.execPath,['--experimental-ffi','--input-type=module','-e',
      ...process.argv.slice(1)],{stdio:['inherit','inherit','inherit','ipc']})
    const [message] = await Promise.race([once(child,'message'),once(child,'exit')])
    if (message !== 'ready') process.exit(1)
    child.disconnect()
    child.unref()
  `,runner,path],{env:{...env,TAMES_HOME:data,TERMGBA_HOME:data},
    stdio:['pipe','pipe','inherit']})
  let reply = ''
  owner.stdout.on('data',bytes => { reply += bytes })
  const closed = once(owner,'close')
  const current = () => inspectIndexesV2(join(data,'games/gba',identity.digest),identity).current
  try {
    assert.deepEqual(await once(owner,'exit'),[0,null])
    assert.equal(current().revision,1)
    assert.throws(() => preparationLease(data),{code:'EBUSY'})
    assert.throws(() => lockGame(identity,data),{code:'EBUSY'})
  } finally {
    owner.stdin.end()
    await closed
  }
  assert.equal(reply,'committed')
  assert.equal(current().revision,2)
  preparationLease(dir).close()
})

test('v2 descriptor exhaustion releases every partial lock in the same process', t => {
  const {dir,env} = storageFixture(t)
  const games = Array.from({length:70}, (_,i) => ({system:'gba',digest:i.toString(16).padStart(64,'0')}))
  for (const key of games) lockGame(key,dir).close()
  const script = `
    import assert from 'node:assert/strict'
    import {preparationLease} from ${JSON.stringify(new URL('../../src/data/upgrade/lease.mjs',import.meta.url))}
    const games = ${JSON.stringify(games)}
    const acquire = () => preparationLease(process.env.TAMES_HOME)
    assert.throws(() => acquire().claim({games}),{code:'EMFILE'})
    const retry = acquire()
    retry.claim({games:games.slice(0,4)})
    retry.close()
  `
  execFileSync('/bin/sh',['-c','ulimit -n 48 && exec "$@"','test',process.execPath,
    '--input-type=module','-e',script],{env,timeout:10000})
})

test('v2 stops on replaced, missing or unsafe upgrade locks without recreating them', async t => {
  const {dir} = storageFixture(t)
  const lease = await writerLease(dir,{verify,prepare})
  const file = join(dir,'upgrade.lock')
  renameSync(file,file+'.original')
  assert.throws(() => lease.assertHeld())
  await assert.rejects(writerLease(dir,{verify}),{code:'ERECOVERY'})
  assert.equal(existsSync(file),false)
  symlinkSync(file+'.original',file)
  await assert.rejects(writerLease(dir,{verify}))
  lease.close()
})
