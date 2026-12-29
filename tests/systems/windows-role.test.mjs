import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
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
