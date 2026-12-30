import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {readFileSync} from 'node:fs'
import {join,relative} from 'node:path'
import {test} from 'node:test'
import {receiveTrial} from '../../src/runtime/trial.mjs'
import {windowsChannel,windowsChild,windowsStamp} from '../../src/systems/windows-role.mjs'
import {adapterTrialSource} from '../fixtures/windows-adapter.mjs'

const root = join(import.meta.dirname,'../..')
const ipc = {send() {},channel:{},connected:true}
const permission = {has:() => false}

for (const system of ['gba','nes']) test('Windows '+system+' enforces exact core entries, channels and read lists',() => {
  const descriptor = {system,defaultBuildId:'a'.repeat(64)}
  const probe = {...windowsChild(descriptor,'probe'),permission,
    argv:[process.execPath,join(root,'src/app/probe.mjs'),system]}
  const trial = {...windowsChild(descriptor,'trial'),permission,...ipc,argv0:process.execPath,
    argv:[process.execPath,join(root,'src/runtime/trial.mjs'),system]}
  const runner = {...windowsChild(descriptor,'runner'),...ipc,argv0:process.execPath,
    argv:[process.execPath,join(root,'src/runtime/runner-entry.mjs'),'runner',randomUUID(),randomUUID()]}
  for (const [role,child] of Object.entries({probe,trial,runner})) {
    const check = (changes,operation=role) => windowsChannel(descriptor,operation,{...child,...changes})
    const reject = (changes,operation) => assert.throws(() => check(changes,operation),/channel/)
    assert.equal(check({}),role)
    reject({argv:[...child.argv,'extra']})
    reject({argv:[process.execPath,join(root,'tests/fixtures/windows-adapter.mjs'),...child.argv.slice(2)]})
    reject({execArgv:[...child.execArgv,'--allow-fs-write='+root]})
    reject({execArgv:[...child.execArgv,'--allow-fs-read='+root]})
    reject({env:{TAMES_CORE_STAMP:'wrong'}})
    reject({},role === 'trial' ? 'runner' : 'trial')
    if (role === 'runner') {
      assert.equal(check({},'probe'),'runner')
      reject({argv:[...child.argv.slice(0,4),'bad']})
      reject({permission})
    } else {
      const read = file => child.execArgv.includes('--allow-fs-read='+join(root,file))
      assert.ok(read('registration.json') && read('images/restrict.dll'))
      assert.equal(read('images/gamepad.dll'),false)
      assert.equal(read('images/bridge.dll'),system === 'gba')
      assert.equal(read('images/fceumm.dll'),system === 'nes')
      assert.equal(read('src/runtime/trial.mjs'),role === 'trial')
      assert.equal(read('src/app/probe.mjs'),role === 'probe')
      reject({argv:[...child.argv.slice(0,2),'other']})
      reject({permission:null})
      for (const key of ['fs.read','fs.write','child','worker','net'])
        reject({permission:{has:scope => scope === key}})
    }
    if (role === 'probe') {
      reject(ipc)
      reject({channel:{}})
      reject({argv0:process.execPath})
      reject({},'runner')
    } else {
      reject({channel:null})
      reject({connected:false})
      reject({send:undefined})
      reject({argv0:'tames-core-probe'})
    }
  }
  assert.throws(() => windowsChild(descriptor,'test'))
  let calls = 0
  assert.throws(() => windowsStamp(descriptor,'probe',{prepareWindowsCore() { calls++ }}),/channel/)
  assert.equal(calls,0)
})

test('Windows adapter QA composes only a private trial entry',() => {
  const source = readFileSync(join(root,'src/runtime/trial.mjs'),'utf8')
  const entry = adapterTrialSource(source)
  assert.match(entry,/serveTrial\(async function exercise/)
  assert.doesNotMatch(entry,/serveTrial\(check\)/)
  assert.throws(() => adapterTrialSource(''))
  assert.throws(() => adapterTrialSource(source+source))
})

test('a trial rejects a handle attached to a valid IPC reply', async () => {
  const ticket = {kind:'adopt',operation:'check'}
  const child = new EventEmitter()
  child.send = () => {}
  const pending = receiveTrial(child,{ticket})
  child.emit('message',{ticket,result:{verified:false,reason:'memory-mismatch'}},{})
  child.emit('close',0)
  await assert.rejects(pending,{code:'ETRIAL'})
})

if (process.platform === 'win32') test('Windows launcher restricts Node probes and trials before core admission',async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {checksum} = await import('../../src/contracts/records.mjs')
  const {execFileSync} = await import('node:child_process')
  const {appendFileSync,copyFileSync,readdirSync,writeFileSync} = await import('node:fs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const canary = join(cwd,'medium.txt')
  writeFileSync(canary,'intact',{flag:'wx'})

  // Re-seal the three entries only. The production loader, role checks,
  // registration and DLLs are unchanged. Kernel32 is already mapped by Node.
  const diagnostic = String.raw`
    import assert from 'node:assert/strict'
    import {dlopen} from 'node:ffi'
    import {join} from 'node:path'
    const {functions:k} = dlopen('kernel32.dll',{
      GetModuleHandleW:{arguments:['buffer'],return:'pointer'},
      CreateFileW:{arguments:['buffer','uint32','uint32','pointer','uint32','uint32','pointer'],return:'pointer'},
      CloseHandle:{arguments:['pointer'],return:'uint32'}
    })
    const wide = value => Buffer.from(value+'\0','utf16le')
    const loaded = name => !!k.GetModuleHandleW(wide(name))
    const path = join(process.cwd(),'inputs','medium.txt')
    function access(mask) {
      const file = k.CreateFileW(wide(path),mask,7,0n,3,0,0n)
      if (file === 0xffffffffffffffffn) return false
      assert.ok(k.CloseHandle(file))
      return true
    }
    const noCore = () => {
      for (const name of ['bridge.dll','libretro-host.dll','fceumm.dll']) assert.ok(!loaded(name))
    }
  `
  const child = diagnostic+`
    import {once} from 'node:events'
    import {writeFileSync} from 'node:fs'
    import {windowsStamp} from '../systems/windows-role.mjs'
    const ticket = process.send && once(process,'message')
    const gate = await import('../systems/windows.mjs').catch(error => {
      if (!loaded('restrict.dll') || !/restrict|integrity/i.test(error.message)) throw error
      noCore()
      process.exit(17)
    })
    assert.ok(loaded('restrict.dll'))
    assert.throws(gate.verifiedGamepad,/gamepad role/)
    assert.ok(!loaded('gamepad.dll'))
    assert.throws(() => writeFileSync(path,'changed'),{code:'ERR_ACCESS_DENIED'})
    assert.ok(access(0x80000000))
    assert.ok(!access(0x40000000))
    const role = process.send ? 'trial' : 'probe'
    assert.throws(() => windowsStamp({system:'gba'},role,gate),/Unregistered Windows core/)
    noCore()
    if (ticket) {
      assert.equal((await ticket)[0],'check')
      process.send('restricted',error => {
        assert.ifError(error)
        process.disconnect()
      })
    } else process.stdout.write('restricted')
  `
  for (const file of ['src/app/probe.mjs','src/runtime/trial.mjs']) writeFileSync(join(stage,file),child)
  writeFileSync(join(stage,'terminal.mjs'),diagnostic+`
    import {fork,spawnSync} from 'node:child_process'
    import {once} from 'node:events'
    import {windowsChild} from './src/systems/windows-role.mjs'
    const {verifiedGamepad} = await import('./src/systems/windows.mjs')
    const pad = verifiedGamepad()
    assert.ok(loaded('gamepad.dll') && Object.isFrozen(pad))
    assert.equal(pad.tames_gamepad_abi(),1)
    // Both streams must be pipes. The console guard returns before XInput.
    assert.ok(!process.stdin.isTTY && !process.stdout.isTTY)
    const sample = Buffer.alloc(16,0xa5)
    assert.equal(pad.tames_gamepad_sample(1,sample),0)
    assert.deepEqual(sample,Buffer.alloc(16,0xa5))
    pad.tames_gamepad_close()
    assert.ok(access(0x40000000))
    const {execArgv,...options} = windowsChild({system:'gba'},'probe')
    function probe(stderr) {
      const result = spawnSync(process.execPath,[...execArgv,join(import.meta.dirname,'src/app/probe.mjs'),'gba'],
        {...options,stdio:['ignore','pipe',stderr],encoding:'utf8',maxBuffer:2048,timeout:5000})
      assert.ifError(result.error)
      assert.equal(result.signal,null)
      return [result.status,result.stdout]
    }
    assert.deepEqual(probe('ignore'),[0,'restricted'])
    // A piped stderr passes the JS entry checks but violates the native stdio contract.
    assert.deepEqual(probe('pipe'),[17,''])
    const trial = fork(new URL('./src/runtime/trial.mjs',import.meta.url),['gba'],{
      ...windowsChild({system:'gba'},'trial'),stdio:['ignore','ignore','ignore','ipc'],
      serialization:'advanced',timeout:5000
    })
    const replies = []
    trial.on('message',reply => replies.push(reply))
    const done = Promise.all([once(trial,'exit'),once(trial,'disconnect')])
    trial.send('check')
    assert.deepEqual((await done)[0],[0,null])
    assert.deepEqual(replies,['restricted'])
    noCore()
    assert.ok(!loaded('restrict.dll') && access(0x40000000))
    process.stdout.write('controller intact')
  `)

  const files = {}
  for (const entry of readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath,entry.name)
    const name = relative(stage,path).replaceAll('\\','/')
    if (name !== 'tames.exe' && !/^(inputs|images)\//.test(name)) files[name] = checksum(readFileSync(path))
  }
  assert.equal(files['registration.json'],pin)
  writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  copyFileSync(join(cwd,'tames.exe'),exe)
  const run = () => execFileSync(exe,[],{cwd,env,stdio:'pipe',encoding:'utf8',timeout:20000})
  assert.equal(run(),'controller intact')
  appendFileSync(join(stage,'images/gamepad.dll'),'changed')
  assert.throws(run,error => error.status !== 0 && /registered digest/.test(error.stderr))
  assert.equal(readFileSync(canary,'utf8'),'intact')
})
