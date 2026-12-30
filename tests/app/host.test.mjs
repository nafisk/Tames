import {test} from 'node:test'
import childProcess, {spawn} from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {PassThrough} from 'node:stream'
import {sessionBusy} from '../../src/data/lock.mjs'
import {EventEmitter, once} from 'node:events'
import {gamepadImage, localTerminal, openGamepad, supervise} from '../../src/app/supervisor.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {userInfo} from 'node:os'
import {pathToFileURL} from 'node:url'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {createHash} from 'node:crypto'
import {windowsPadFixture} from '../fixtures/focus.mjs'
import {keypadRom,keypadLog} from '../fixtures/keypad.mjs'
import {simulated,testRegistry} from '../fixtures/console.mjs'
import {testRunner} from '../fixtures/runner.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {saveFault, storageFixture} from '../fixtures/storage.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {systems,v2Registry} from '../../src/systems/registry.mjs'
import {receiveTrial,trialChannel} from '../../src/runtime/trial.mjs'
import {controllerTrials,runnerFactory,openPlayerRunner,openVerified,openView} from '../../src/app/controller.mjs'
import {runApplication,runApplicationV2} from '../../src/app/application.mjs'
import {playerServices} from '../../src/app/app.mjs'
import {switchGame} from '../../src/app/switch.mjs'
import {capability} from '../../src/systems/adapter.mjs'
import {peekCatalog,peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {inspectIndexesV2} from '../../src/data/storage/index.mjs'
import {recoveryFailure} from '../../src/data/storage/recovery.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {navigation,playSession} from '../../src/app/routes.mjs'
import {leaveDecision} from '../../src/ui/screens/pause.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'
import {checksum} from '../../src/contracts/records.mjs'

const key=(name,down=true)=>({type:'key',key:{name,eventType:down?'press':'release'}})
const bytes=data=>Buffer.from(data.buffer,data.byteOffset,data.byteLength)
const hash=values=>checksum(bytes(values))

test('trial requests stay with the issuing child, command and writer branch', async () => {
  const {identity} = v2Registry.prepareBoundary({system:'gba',rom:keypadRom()})
  const child = new EventEmitter(), replies = [], seen = []
  child.connected = true
  child.send = message => replies.push(message)
  const trial = controllerTrials(child,'game','runner',identity,async ({ticket},signal) => {
    seen.push(ticket.operation)
    if (ticket.operation === 'slow') await new Promise((_,reject) =>
      signal.addEventListener('abort',() => reject(Error('cancelled')),{once:true}))
    return {ticket,result:{verified:true}}
  })
  const op = {request:{sequence:2},kinds:[['migrate']]}
  const ticket = {session:'game',branch:0,revision:1,kind:'migrate',identity,operation:'first'}
  const request = {type:'trial-request',session:'game',branch:'runner',sequence:2,ticket}
  await trial.relay(new EventEmitter(),op,request,0)
  for (const change of [{session:'old'},{branch:'old'},{sequence:1},{ticket:{...ticket,session:'old'}}])
    await trial.relay(child,op,{...request,...change},0)
  assert.deepEqual(replies,[])
  for (const change of [{branch:1},{kind:'source'},{identity:{...identity,digest:'0'.repeat(64)}}])
    await trial.relay(child,op,{...request,ticket:{...ticket,...change}},0)
  assert.ok(replies.every(reply => !reply.result))
  await trial.relay(child,op,request,0)
  assert.equal(replies.at(-1).result.verified,true)
  await trial.relay(child,op,request,0)
  assert.equal(replies.at(-1).result,undefined)
  assert.deepEqual(seen,['first'])
  const next = {request:{sequence:3},kinds:[['source'],['load']]}
  const load = (operation,kind) => trial.relay(child,next,
    {...request,sequence:3,ticket:{...ticket,operation,kind,branch:1}},1)
  await load('source','source')
  await load('source','load')
  assert.equal(replies.at(-1).result,undefined)
  const slow = load('slow','load')
  assert.equal(trial.busy,true)
  child.emit('exit',1)
  await slow
  assert.equal(trial.busy,false)
  assert.deepEqual(seen,['first','source','slow'])
})

test('an unconfirmed trial retires a standalone recovery owner without replying',async () => {
  const {identity} = testRegistry.prepareBoundary({system:'simulated',rom:simulated.probe('fixture.sim').rom})
  const child = Object.assign(new EventEmitter(),{connected:true,send:assert.fail,
    disconnect() { this.connected = false; this.emit('disconnect') }})
  const trials = controllerTrials(child,'game','branch',identity,async () => {
    throw Object.assign(Error('Unconfirmed exit'),{unconfirmed:true})
  })
  const op = {...Promise.withResolvers(),request:{sequence:2,op:'restore'},kinds:[['recover']]}
  const ticket = {session:'game',branch:0,revision:1,kind:'recover',identity,operation:'restore'}
  await trials.relay(child,op,{session:'game',branch:'branch',sequence:2,ticket},0)
  await assert.rejects(op.promise,{unconfirmed:true})
  assert.equal(child.connected,false)
  await trials.close()
})

test('only advancing completions on the accepted position renew play, and Retry remains bounded',async t => {
  const system = 'simulated', {rom} = simulated.probe('fixture.sim')
  const {game,identity,descriptor} = testRegistry.prepareBoundary({system,rom})
  let clock = 100000, command, killed
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(process.hrtime,'bigint',() => BigInt(clock)*1000000n)
  function tick(ms) { clock += ms; t.mock.timers.tick(ms) }
  const child = Object.assign(new EventEmitter(),{connected:true,
    send(message) { command = message },
    disconnect() { this.connected = false; this.emit('disconnect') },
    kill(signal) { killed = signal }})
  const open = runnerFactory(testRegistry,() => child)
  const options = {system,rom,scripted:true}
  const opening = open(options)
  const {session,branch} = command
  function reply(frameNumber,reasons,extra) {
    child.emit('message',{...command,type:'result',position:1,...extra,
      status:{frameNumber,reasons,paused:!!reasons.length}})
  }
  tick(3000)
  reply(0,['present'],{type:'ready',game,identity,info:{system,build:descriptor.defaultBuild}})
  const runner = await opening
  const presented = runner.request('event',{type:'presented'})
  reply(20,[])
  await presented
  assert.equal(runner.deadline,110000)
  tick(2000)
  const progress = {session,branch,type:'progress',position:1,frameNumber:21,completedAt:104000}
  child.emit('message',progress)
  tick(2000)
  const pause = runner.request('event',{type:'menu'})
  for (const change of [{},{completedAt:clock},{frameNumber:22,completedAt:clock+1},
    {frameNumber:22,completedAt:clock,branch:'old'},{frameNumber:22,completedAt:103000}])
    child.emit('message',{...progress,...change})
  assert.equal(runner.deadline,114000)
  reply(21,['menu'])
  await pause
  tick(30000)
  assert.equal(runner.deadline,Infinity)
  const load = runner.request('slots',{action:'load'})
  const position = command.sequence
  reply(2,['menu'],{position,result:{status:'completed'}})
  await load
  const resume = runner.request('event',{type:'resume'})
  reply(2,[],{position})
  await resume
  tick(1000)
  child.emit('message',{...progress,position,frameNumber:3,completedAt:clock})
  const deadline = runner.deadline
  assert.equal(deadline,clock+10000)
  tick(1000)
  child.emit('message',{...progress,frameNumber:22,completedAt:clock})
  assert.equal(runner.deadline,deadline)
  child.emit('message',{session,branch,position,type:'save-failure',status:{paused:true,reasons:['storage']},
    saves:{session,failed:true}})
  assert.equal(runner.deadline,Infinity)
  const retry = assert.rejects(runner.request('recover',{action:'retry'}),{code:'ECHILD'})
  tick(8000)
  assert.equal(child.connected,false)
  tick(1000)
  assert.equal(killed,'SIGKILL')
  tick(1000)
  await retry
  assert.ok((await runner.closed).quarantined)
  await assert.rejects(open(options),{code:'EBUSY'})
  child.emit('exit',null,'SIGKILL')
})

test('a repeated result cannot complete a later trial on the same blocked command', async () => {
  const channel = trialChannel('game','runner',() => 7,{connected:true,send() {}})
  const request = operation => ({ticket:{session:'game',branch:2,kind:'adopt',operation}})
  const result = operation => ({type:'trial-result',session:'game',branch:'runner',sequence:7,
    ...request(operation),result:{verified:false,reason:operation}})
  const first = channel.run(request('first'))
  channel.receive(result('first'))
  assert.equal((await first).result.reason,'first')
  const second = channel.run(request('second'))
  channel.receive(result('first'))
  for (const change of [{session:'old'},{branch:'old'},{sequence:6},{ticket:{...request('second').ticket,branch:1}}])
    channel.receive({...result('second'),...change,result:undefined})
  channel.receive(result('second'))
  assert.equal((await second).result.reason,'second')
  const stopped = channel.run(request('third'))
  channel.close()
  await assert.rejects(stopped,{code:'ETRIAL'})
})

test('a trial requires one matching result and a clean exit', async () => {
  const ticket = {kind:'adopt',operation:'check'}
  const reply = {ticket,result:{verified:false,reason:'memory-mismatch'}}
  for (const [messages,code] of [[[],0],[[reply,reply],0],[[reply],1],
    [[{...reply,ticket:{...ticket,operation:'other'}}],0],[[{ticket,result:{verified:true}}],0],[[reply],0]]) {
    const child = new EventEmitter()
    child.send = () => {}
    const pending = receiveTrial(child,{ticket})
    for (const message of messages) child.emit('message',message)
    child.emit('close',code)
    if (messages.length === 1 && !code && messages[0] === reply) assert.deepEqual(await pending,reply)
    else await assert.rejects(pending,{code:'ETRIAL'})
  }
})

// Use one harmless descriptor for both simulated ends. The foreground
// check also requires the controlling TTY and a known local parent chain.
const tty = {isTTY:true, fd:0}
const interactive = {platform:'darwin', env:{}, input:tty, output:tty, local:() => true}

test('Windows gamepad requires console I/O, local ancestry, physical session and foreground together', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  // Missing console, rejected parent, remote session, background host,
  // foreground alone, connected alone, redirected and unknown evidence.
  for (const proof of [0,1,3,7,8,16,30,63]) {
    const f = windowsPadFixture(), hints = []
    f.proof = proof
    const stop = openGamepad(assert.fail,{...f.pad,paneFocus:true,guidance:text => hints.push(text),
      initialFocus:assert.fail,local:assert.fail})
    assert.match(hints[0],/keyboard/)
    f.proof = 31
    t.mock.timers.tick(1000)
    assert.equal(f.calls.length,1)
    stop()
    assert.equal(f.closed,1)
  }
  for (const denied of [{input:{}},{output:{}},{verifiedGamepad:undefined},{verifiedGamepad:() => { throw Error() }}]) {
    const f = windowsPadFixture(), hints = []
    const stop = openGamepad(assert.fail,{...f.pad,...denied,paneFocus:true,guidance:text => hints.push(text)})
    assert.match(hints[0],/keyboard/)
    assert.deepEqual(f.calls,[])
    stop?.()
  }
})

test('Windows gamepad waits for a pane event and fresh neutral, with temporary keyboard guidance', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const f = windowsPadFixture(), done = Promise.withResolvers(), seen = [], handled = []
  let input, model
  const app = runApplication({kind:'home'}, {
    resolve:() => ({screen:'home'}), pad:f.pad, onGamepad:s => seen.push(s),
    pages:{openMenu:() => ({screen:'home',model:{items:[]},handle:command => { handled.push(command.key.name) }})},
    openSession({onInput,pane}) {
      input = onInput
      const measured = Promise.resolve().then(() =>
        pane.report({epoch:1,source:'kitty',focus:'supported',state:{columns:80,rows:24}}))
      return {measured,closed:done.promise,force:done.resolve,
        view:{request(_,message) { model = message.model; return memoryPaint(message) }}}
    },
    openPad(receive,options) {
      assert.equal(options.initialFocus,undefined)
      return openGamepad(receive,options)
    }
  })
  try {
    await nextTurn()
    f.buttons = 2
    t.mock.timers.tick(500)
    assert.deepEqual(f.calls,[])
    assert.match(model.warning,/keyboard.*switch away and back/)
    input(key('up'))
    await nextTurn()
    assert.deepEqual(handled,['up'])
    assert.equal(model.warning,undefined)
    input({type:'focus',focused:true})
    t.mock.timers.tick(8)
    assert.ok(f.calls[1] > f.calls[0])
    assert.deepEqual(seen,[])
    f.buttons = 0
    t.mock.timers.tick(8)
    f.buttons = 2
    t.mock.timers.tick(8)
    await nextTurn()
    assert.deepEqual(handled,['up','down'])
    assert.deepEqual(seen,[{device:1,sequence:1,held:[]},{device:1,sequence:2,held:['down']}])
    const old = f.calls.at(-1)
    input({type:'focus',focused:false})
    t.mock.timers.tick(500)
    assert.equal(f.calls.length,4)
    f.generation = old
    f.buttons = 0
    input({type:'focus',focused:true})
    f.buttons = 2
    t.mock.timers.tick(8)
    delete f.generation
    t.mock.timers.tick(8)
    assert.equal(seen.length,2)
    f.proof = 7
    t.mock.timers.tick(8)
    await nextTurn()
    assert.deepEqual(seen.at(-1),{device:1,sequence:3,held:null})
    assert.match(model.warning,/keyboard/)
    f.proof = 31
    t.mock.timers.tick(5000)
    await nextTurn()
    assert.equal(model.warning,undefined)
    assert.equal(seen.length,3)
    input({type:'focus',focused:true})
    t.mock.timers.tick(8)
    assert.equal(seen.length,3)
    f.buttons = 0
    t.mock.timers.tick(8)
    assert.deepEqual(seen.at(-1),{device:2,sequence:4,held:[]})
    f.failed = true
    t.mock.timers.tick(8)
    assert.deepEqual(seen.at(-1),{device:2,sequence:5,held:null})
  } finally {
    done.resolve({clean:true})
    await app
  }
  assert.equal(f.closed,1)
})

test('Windows gamepad discards delayed neutral and press across Pause and a game switch', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const f = windowsPadFixture(), done = Promise.withResolvers(), seen = [], actions = []
  let input, active, label, count = 0
  const app = runApplication({kind:'open'}, {
    resolve:() => ({screen:'ready',settings:resolveSettings()}),
    pad:f.pad, onGamepad:s => seen.push(s), observe:({play}) => { active = play },
    pages:{pauseMenu:() => ({screen:'pause',owner:'pause',model:{items:[]},
      handle:command => command.key.name === 'return' && {kind:'play'}})},
    openSession({onInput,pane}) {
      input = onInput
      const measured = Promise.resolve().then(() =>
        pane.report({epoch:1,source:'kitty',state:{columns:80,rows:24}}))
      return {measured,closed:done.promise,force:done.resolve,setRunner() {},
        view:{request(_,message) { label = message.label; return memoryPaint(message) }}}
    },
    openRunner() {
      const session = String(++count), branch = 'live'
      let sequence = 0
      return {ready:{session,branch,info:{...gba,snapshots:true}},now:() => 0,closed:Promise.resolve(),
        activate() {},disconnect() {},async request(action,data) {
          if (action==='key') actions.push([session,data.action,data.down])
          const result = action==='picture' ? {pixels:new Uint32Array(1),width:1,height:1,aspect:1}
            : data?.action==='menu' ? 'menu' : undefined
          return {type:'result',session,branch,sequence:++sequence,action,result,geometry:data?.geometry,
            status:{frameNumber:1,reasons:[],speed:1},audio:{}}
        }}
    }
  })
  function sample(bits,generation) {
    f.buttons = bits
    f.generation = generation
    t.mock.timers.tick(8)
  }
  function barrier(old) {
    const before = seen.length
    sample(0,old)
    assert.ok(f.calls.at(-1) > old)
    sample(0x1000,old)
    sample(0x1000)
    assert.equal(seen.length,before)
    sample(0)
    assert.deepEqual(seen.at(-1),{device:1,sequence:before+1,held:[]})
  }
  try {
    await nextTurn()
    assert.match(label,/keyboard.*switch away and back/)
    input({type:'focus',focused:true})
    t.mock.timers.tick(40)
    await nextTurn()
    assert.doesNotMatch(label,/switch away/)
    assert.equal(seen.length,1)
    const play = f.calls.at(-1)
    input(key('escape'))
    await nextTurn()
    assert.equal(active.focus.status().paused,true)
    barrier(play)
    const pause = f.calls.at(-1)
    input(key('return'))
    await nextTurn()
    assert.equal(count,2)
    assert.equal(active.focus.status().owner,'play')
    barrier(pause)
    sample(0x1000)
    assert.deepEqual(actions,[['1','menu',true],['2','a',true]])
    input({type:'focus',focused:false})
    f.proof = 15
    sample(0)
    assert.deepEqual(seen.at(-1).held,['south'])
    input({type:'focus',focused:true})
    await nextTurn()
    assert.equal(active.focus.status().paused,true)
    assert.equal(seen.at(-1).held,null)
    f.proof = 31
    f.buttons = 0x1000
    t.mock.timers.tick(500)
    sample(0x1000)
    assert.equal(seen.at(-1).held,null)
    sample(0)
    assert.deepEqual(seen.at(-1).held,[])
    assert.equal(active.focus.status().paused,true)
    assert.equal(count,2)
  } finally {
    done.resolve({clean:true})
    await app
  }
})

test('gamepad admission needs a foreground local Mac terminal without remote or multiplexer hints', () => {
  let launches = 0
  const tryOpen = options => openGamepad(assert.fail, {...interactive, launch() { launches++ }, ...options})
  for (const name of ['SSH_TTY','SSH_CONNECTION','SSH_CLIENT','TMUX','STY','MOSH_CONNECTION'])
    tryOpen({env:{[name]:'', TERM_PROGRAM:'ghostty'}})
  for (const denied of [{platform:'linux'}, {input:{...tty,isTTY:false}}, {output:{...tty,isTTY:false}},
    {local:() => undefined}, {local:() => { throw Error() }}, {local:() => false,env:{TERM_PROGRAM:'ghostty'}}])
    tryOpen(denied)
  assert.equal(launches, 0)
  tryOpen({})
  assert.equal(launches, 1)
  tryOpen({launch() { throw Error('Missing helper') }})
})

test('gamepad locality follows login shells by running image and excludes detached Rex servers', () => {
  const ghostty = '/Applications/Ghostty.app/Contents/MacOS/ghostty'
  const rex = '/Applications/Rex.app/Contents/MacOS/Rex'
  const server = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'
  function local(gui, {state='S+', shell='/bin/zsh', name='-zsh', comm=gui, tty='ttys004', direct=false} = {}) {
    const rows = {
      [process.pid]: [direct ? 3 : 5,state,'ttys004','node'],
      5: [4,'S',tty,name,shell],
      4: [3,'Ss','ttys004','/usr/bin/login','/usr/bin/login'],
      3: [1,'S','??',comm,gui]
    }
    function run(file, args) {
      const [parent, status, terminal, command, image] = rows[args[1]]
      if (file === '/bin/ps') {
        const fields = [parent,status,terminal]
        if (args.at(-1).includes('comm=')) fields.push(command)
        return {status:0, stdout:fields.join(' ') + '\n'}
      }
      assert.equal(file, '/usr/bin/codesign')
      assert.equal(args[0], '-d')
      return {status:image ? 0 : 1, stderr:'Executable=' + image + '\n'}
    }
    return localTerminal(run, () => fs.fstatSync(0).rdev)
  }
  assert.ok(local(ghostty))
  assert.ok(local(ghostty, {direct:true}))
  assert.ok(local(rex, {name:'zsh'}))
  assert.ok(!local(ghostty, {state:'S'}))
  assert.ok(!local(ghostty, {tty:'ttys005'}))
  assert.ok(!local(ghostty, {shell:'/usr/local/bin/tmux'}))
  assert.ok(!local(undefined, {comm:ghostty}))
  assert.ok(!local('/usr/sbin/sshd', {comm:ghostty}))
  assert.ok(!local('/other/ghostty', {comm:ghostty}))
  assert.ok(!local(server, {comm:'rex'}))
  assert.ok(!local(server, {comm:rex}))
})

test('Rex admission binds the signed local server, foreground block and sole Mac app', () => {
  const server = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'
  const app = '/Applications/Rex.app/Contents/MacOS/Rex'
  const block = 'block:01a2c2df-d686-7a3d-abac-213171e6020c'
  const {uid, homedir} = userInfo()
  const who = {pid:3,endpoint:'unix://'+pathToFileURL(join(homedir,'Library/Application Support/rex/server.sock')).pathname,
    tailscale:{state:'disabled',allow_tailnet_members:false}}
  const principal = {kind:'peer',transport:'unix',uid,pid:80777}
  const mac = {connection_state:'connected',principal,info:{kind:'app',platform:'macos'}}
  const cli = {...mac,principal:{...principal,pid:82083},info:{kind:'cli',platform:'macos'}}
  const lost = {...mac,principal:{...principal,pid:80776},connection_state:'lost'}
  const session = {active_window_id:'a',windows:[{window_id:'a',focused_block_id:block}],clients:[mac,cli]}
  const asn = 'ASN:0x0-0x1a67a66:'
  function check({ancestor=server, signature=0, id=block, image=app, identity=who, fg=process.pid,
    inspect=session, front=asn, pid=80777, malformed=false} = {}) {
    let verified = false
    function run(file, args, options) {
      assert.ok(options.timeout > 0 && options.timeout <= 700 && options.maxBuffer <= 256*1024)
      if (file === '/bin/ps') return {status:0, stdout:args[1] === String(process.pid) ? '3 S+ ttys004' : '1 S ??'}
      if (file === '/usr/bin/codesign') {
        if (args[0] === '-d') return {status:0,stderr:'Executable=' + (args[1] === '3' ? ancestor : image) + '\n'}
        assert.equal(ancestor,server)
        assert.equal(id,block)
        assert.deepEqual(args,['--verify','--strict',
          '-R=anchor apple generic and certificate leaf[subject.OU] = "AG92C3PT77" and identifier "com.superlogical.rex.server"',server])
        verified = signature === 0
        return {status:signature}
      }
      if (file === '/usr/bin/lsappinfo') {
        if (args[0] === 'front') return {status:0,stdout:front+'\n'}
        assert.deepEqual(args,['info','-only','pid',asn])
        return {status:0,stdout:'    pid = '+pid+' !cgsConnection !signalled\n'}
      }
      assert.equal(file,server)
      assert.ok(verified)
      assert.deepEqual(options.env,{HOME:homedir,LC_ALL:'C'})
      assert.deepEqual(args.slice(0,3),['--autostart=false','--timeout','400ms'])
      const data = {'whoami --json':identity,['block call -b '+block+' process']:{foreground:{pid:fg}},
        ['session inspect '+block+' --json']:inspect}
      const command = args.slice(3).join(' ')
      assert.ok(Object.hasOwn(data,command))
      return {status:0,stdout:malformed ? '{' : JSON.stringify(data[command])}
    }
    return localTerminal(run, () => fs.fstatSync(0).rdev, id)
  }
  const client = check()
  assert.equal(client.pid,principal.pid)
  assert.equal(client.front(),true)
  assert.equal(check({inspect:{...session,clients:[lost,mac,cli]}}).pid,principal.pid)
  assert.equal(check({pid:807770}).front(),false)
  assert.equal(check({front:'-all'}).front(),false)
  for (const denied of [{ancestor:'/tmp/rex'}, {signature:1}, {id:'--server'}, {id:block+'x'}, {image:'/tmp/Rex'},
    {malformed:true}, {identity:{...who,pid:4}}, {identity:{...who,endpoint:'tcp://localhost'}},
    {identity:{...who,tailscale:{state:'running'}}}, {fg:process.pid+1},
    {inspect:{...session,active_window_id:'b'}}, {inspect:{...session,windows:session.windows.concat(session.windows)}},
    {inspect:{...session,windows:[{window_id:'a',focused_block_id:'other'}]}}])
    assert.equal(check(denied),false)
  for (const clients of [[],[cli],[mac,mac],[lost,cli],[{...mac,connection_state:'detached'}],
    [mac,{...cli,connection_state:'lost'}],[mac,{...lost,principal:{...principal,transport:'tailscale'}}],
    [mac,{...lost,principal:{...principal,uid:uid+1}}],[mac,{...lost,info:{kind:'app',platform:'ios'}}],
    [mac,{...cli,principal:{...principal,transport:'tailscale'}}], [mac,{...cli,info:{kind:'unknown',platform:'macos'}}],
    [{...mac,principal:{...principal,uid:uid+1}}], [{...mac,principal:{...principal,kind:'other'}}],
    [{...mac,info:{kind:'app',platform:'ios'}}]])
    assert.equal(check({inspect:{...session,clients}}),false)
})

test('Rex seeds only unknown supported focus and drops the stream when the client exits', async t => {
  let alive = true
  t.mock.method(process,'kill',(pid, signal) => {
    assert.deepEqual([pid,signal],[80777,0])
    if (!alive) throw Error('Client exited')
    return true
  })
  for (const [focus,front,initial,allowed] of [['supported',true,undefined,true],['supported',false,undefined,false],
    ['untested',true,undefined,false],['supported',true,false,false],['supported',false,true,true]]) {
    const done = Promise.withResolvers(), handled = []
    const pipe = Object.assign(new EventEmitter(),{setEncoding() { return this },write(){},destroy(){ this.destroyed=true }})
    const child = Object.assign(new EventEmitter(),{stdio:[null,null,null,pipe]})
    let send, report, keyboard
    alive = true
    const run = runApplication({kind:'home'}, {
      resolve:() => ({screen:'home'}),
      pages:{openMenu:() => ({screen:'home',model:{items:[]},handle:command => { handled.push(command.key.name) }})},
      openSession({onInput,pane}) {
        keyboard = () => onInput(key('up'))
        send = focused => onInput({type:'focus',focused})
        report = () => pane.report({epoch:1,source:'kitty',focus,state:{columns:80,rows:24}})
        if (initial !== undefined) send(initial)
        return {measured:Promise.resolve().then(report),closed:done.promise,force:done.resolve,
          view:{request:(_,message) => memoryPaint(message)}}
      },
      openPad:(receive,options) => openGamepad(receive,{...interactive,...options,
        local:() => ({pid:80777,front:() => front}),launch:() => child})
    })
    try {
      await nextTurn()
      pipe.emit('data','ready\n1 1 \n1 2 down\n')
      await nextTurn()
      assert.deepEqual(handled,allowed ? ['down'] : [])
      if (!allowed && initial === undefined) {
        keyboard()
        await nextTurn()
        assert.equal(handled.pop(),'up')
      }
      send(false)
      report()
      pipe.emit('data','1 3 \n1 4 up\n')
      await nextTurn()
      assert.equal(handled.length,Number(allowed))
      send(true)
      report()
      await nextTurn()
      pipe.emit('data','1 5 \n1 6 down\n')
      await nextTurn()
      assert.equal(handled.length,Number(allowed)+1)
      alive = false
      pipe.emit('data','1 7 \n1 8 up\n')
      await nextTurn()
      assert.equal(pipe.destroyed,true)
      assert.equal(handled.length,Number(allowed)+1)
    } finally {
      done.resolve({clean:true})
      await run
    }
  }
})

test('one private gamepad stream preserves first holds and releases and drops late events', () => {
  const child = new EventEmitter(), pipe = new EventEmitter(), seen = []
  child.stdio = [null,null,null,pipe]
  pipe.setEncoding = () => pipe
  pipe.write = bytes => assert.deepEqual(bytes, Buffer.of(1))
  pipe.destroy = () => { pipe.destroyed = true }
  const close = openGamepad(event => seen.push(event), {...interactive, launch:() => child})
  pipe.emit('data', 'ready\n1 1 left,so')
  pipe.emit('data', 'uth\n1 1 east\n1 2 \n1 3 disconnected\n1 4 left\n2 5 menu\n1 6 east\n')
  child.emit('error', Error('Helper stopped'))
  close()
  assert.equal(pipe.destroyed, true)
  assert.deepEqual(seen, [
    {device:1,sequence:1,held:['left','south']}, {device:1,sequence:2,held:[]},
    {device:1,sequence:3,held:null}, {device:2,sequence:5,held:['menu']},
    {device:2,sequence:6,held:null}
  ])
})

if (process.platform === 'darwin') test('idle helper exits on pipe loss before monitoring hardware', async t => {
  const file = join(import.meta.dirname, '../../.native/gamepad')
  assert.equal(checksum(fs.readFileSync(file)), gamepadImage)
  const child = spawn(file, [], {env:{}, stdio:['ignore','ignore','ignore','pipe'], timeout:5000})
  t.after(() => child.kill())
  const pipe = child.stdio[3], closed = once(child, 'close')
  const [ready] = await Promise.race([once(pipe,'data'), closed])
  assert.equal(ready.toString(), 'ready\n')
  // An immediate exit after the greeting would also give a zero status.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(child.exitCode, null)
  assert.equal(pipe.destroyed, false)
  pipe.destroy()
  assert.deepEqual(await closed, [0,null])
})

// This reference is independent of the simulated adapter and its stride
// conversion. Frame two is the initial image, before controls are enabled.
function compareTiming({fps,sampleRate},steps,pairs,ms) {
  assert.equal(fps,60)
  assert.equal(sampleRate,30000)
  assert.equal(steps,Math.floor(ms*60/1000))
  assert.equal(pairs,steps*500)
}
async function simulation(game,play) {
  const {runner}=game
  const {info}=runner.ready
  assert.deepEqual(game.game,simulated.probe('fixture.sim').identity)
  assert.equal(game.first.status.frameNumber,2)
  const pcm=createHash('sha256')
  let bits=0,last=2,previous=0,pairs=0,at=0
  const pixels=new Uint32Array(320*240)
  for (let n=3;n<=308;n++) {
    const mask=[0,1,2,6,5,0][(n-1)%6]
    for(const [k,flag] of [['j',1],['k',2],['l',4]])
      if ((bits^mask)&flag) await play.input(key(k,!!(mask&flag)),at)
    bits=mask
    at=Math.ceil((n-2)*1000/60)
    const step=await runner.request('advance',{},at)
    const {frame,stats}=step.result
    assert.equal(step.status.frameNumber,n)
    assert.equal(stats.serializationAttempts,0)
    assert.equal(frame.buttons,mask)
    assert.deepEqual([frame.width,frame.height,frame.pixels.length],[320,240,76800])
    const phase=(n-1)%6
    assert.equal(frame.duplicate,[0,2,3].includes(phase))
    assert.equal(frame.aspect,phase<3?4/3:16/9)
    if (!frame.duplicate) { last=n; previous=mask }
    if (last===n || n===3) {
      for(let i=0;i<pixels.length;i++)
        pixels[i]=0xff000000 | ((last%256)<<16) | (((i%320+previous)%256)<<8) | Math.floor(i/320)
    }
    assert.equal(hash(frame.pixels),hash(pixels))
    const stereo=new Int16Array(1000)
    for(let i=0;i<500;i++) {
      stereo[i*2]=(n%256)*100+i
      stereo[i*2+1]=-1000*(1+mask)-i
    }
    assert.deepEqual(frame.samples,stereo)
    pcm.update(bytes(frame.samples))
    pairs+=frame.samples.length/2
    if(n<=7 || n===308) {
      const rendered=await play.draw()
      if (n===4) assert.equal(rendered.submitted,true,'aspect changed on a duplicate')
    }
  }
  compareTiming(info,306,pairs,at)
  assert.throws(()=>compareTiming(gba,306,pairs,at),assert.AssertionError)
  assert.throws(()=>compareTiming({...info,sampleRate:gba.sampleRate},306,pairs,at),assert.AssertionError)
  return {at,pcm:pcm.digest('hex'),pairs}
}

async function replay(t,terminal) {
  const {root,dir}=storageFixture(t)
  const path=join(root,'Input.gba'),output=join(root,'terminal')
  const rom=keypadRom()
  fs.writeFileSync(path,rom)
  let real
  if (terminal) {
    const fd=process.stdout.isTTY ? 1 : fs.openSync(output,'wx')
    try { real=await openView({fd,width:100,height:32}) }
    finally { if (fd!==1) fs.closeSync(fd) }
    t.after(()=>real.disconnect())
  }
  const frames=[]
  const view={async request(type,message) {
    if (type!=='screen') {
      assert.equal(type,'frame')
      const {frame}=message
      frames.push([frame.width,frame.height,frame.aspect,hash(frame.pixels)])
    }
    return real?real.request(type,message):memoryPaint(message)
  }}
  const pane={epoch:1,protocol:'blocks',source:'kitty',state:real?.ready ?? {columns:100,rows:32}}
  const opened=[]
  const opts={root:dir,pane,view,audioSink:'silent',scripted:true,openRunner:async options=>{
    const runner=await testRunner(options)
    opened.push(runner.ready.identity)
    return runner
  }}
  const request={kind:'open',path,flags:{video:'blocks'}}
  const track=result=>{
    if (result.runner) t.after(()=>result.runner.disconnect())
    assert.equal(result.screen,'game',result.message)
    return result
  }
  const first=track(await openVerified(request,opts))
  assert.deepEqual(first.game,{system:'gba',digest:checksum(rom)})
  const target=()=>peekCatalog(dir).target
  const original=target()
  async function sample(game,name,mask) {
    const {runner}=game
    const play=playSession(game,{pane})
    await play.input(key(name),0)
    await play.input(key(name,false),5)
    const tick=await runner.request('advance',{},60)
    const memory=(await runner.request('memory')).result
    assert.deepEqual(keypadLog(memory).samples.slice(-3),[mask,0,0])
    assert.ok((await play.draw()).submitted)
    return {id:game.game,frame:hash(tick.result.frame.pixels),audio:hash(tick.result.frame.samples),
      memory:checksum(memory),number:tick.status.frameNumber}
  }
  const a=await sample(first,'z',1)
  const destination={screen:'ready',root:dir,system:simulated.id,rom:simulated.probe('fixture.sim').rom,
    settings:resolveSettings({flags:{video:'blocks'}},{},simulated)}
  const other=track(await switchGame(first,{}, {...opts,resolve:async()=>destination}))
  assert.equal(other.switched,true)
  assert.deepEqual(target(),original)
  const play=playSession(other,{pane})
  const trace=await simulation(other,play)
  const {runner}=other
  await play.input({type:'focus',focused:false},trace.at)
  await play.input({type:'focus',focused:true},trace.at)
  await play.draw()
  const status=await runner.request('status')
  assert.ok(status.status.reasons.includes('wake'))
  assert.equal(status.saves,undefined)
  const menu=await play.input({type:'key',key:{name:'d',ctrl:true,eventType:'press'}},trace.at)
  assert.equal(menu.owner,'confirm')
  async function choose(page,name) {
    play.focus.show(page.owner)
    const result=await paintScreen(view,play.focus,page.model)
    assert.ok(result.visible && result.accepts)
    const press=play.focus.route(key(name),trace.at)
    play.focus.route(key(name,false),trace.at)
    return page.handle(press)
  }
  const paused=await choose(menu,'return')
  assert.match(paused.model.description,/checkpoints.*slots.*undo/)
  assert.ok(!paused.model.items.some(item=>['slots','detach'].includes(item.id)))
  assert.ok((await paintScreen(view,play.focus,paused.model)).visible)
  for(const action of ['autosave','slots','detach','save-slot','load-slot','undo','capture','restore',
    'switch-rollback','import-memory','export-memory','read-memory','seed-memory']) {
    const result=capability(play.info,action)
    assert.ok(!result.enabled && result.reason)
  }
  for(const action of ['read','save','load','undo','export','trial'])
    await assert.rejects(runner.request('slots',{action}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('key',{action:'detach',down:true}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('memory'),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.close(),{code:'EUNSUPPORTED'})
  const confirmLeave=async accept=>{
    const dialog=leaveDecision(()=>true,()=>false)
    if (accept) await choose(dialog,'down')
    return choose(dialog,'return')
  }
  const kept=await switchGame(other,request,{...opts,confirmLeave:()=>confirmLeave(false)})
  assert.equal(kept.cancelled,true)
  // Cancelling closes a reserved GBA runner. Confirmation opens a new one.
  assert.deepEqual(opened,[first.runner.ready.identity,other.runner.ready.identity,first.runner.ready.identity])
  const still=await runner.request('advance',{},trace.at+100)
  assert.equal(still.result.stats.serializationAttempts,0)
  assert.equal(still.status.frameNumber,308)
  assert.deepEqual(target(),original)
  const resumed=track(await switchGame(other,request,{...opts,confirmLeave:()=>confirmLeave(true)}))
  assert.ok(resumed.switched && resumed.runner.ready.resumed)
  assert.equal(resumed.first.status.frameNumber,a.number)
  assert.equal(checksum((await resumed.runner.request('memory')).result),a.memory)
  const b=await sample(resumed,'a',512)
  assert.deepEqual(a.id,b.id)
  assert.deepEqual(opened.map(({system})=>system),['gba','simulated','gba','gba'])
  assert.deepEqual(opened[3],resumed.runner.ready.identity)
  assert.deepEqual(opened[3],opened[0])
  assert.equal(target().key,original.key)
  assert.equal((await resumed.runner.close()).code,0)
  assert.ok(!fs.existsSync(join(dir,'games','simulated',other.game.digest,'game.json')))
  if(real) {
    assert.equal((await real.close()).code,0)
    if (!process.stdout.isTTY) {
      const text=fs.readFileSync(output,'utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')
      assert.match(text,/Leave without saving/)
      assert.match(text,/checkpoints/)
    }
  }
  return {frames,a,b,trace}
}

test('OpenTUI and memory replay the same GBA, snapshot-free console and resumed GBA',async t=>{
  assert.ok(!systems.includes(simulated))
  const headless=await replay(t,false)
  const terminal=await replay(t,true)
  assert.deepEqual(terminal,headless)
  t.diagnostic(JSON.stringify({pictures:terminal.frames.length,...terminal.trace}))
})

test('installed recovery confirms an earlier picture and reopens the selected library position', async t => {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir), path = join(f.root,'History.gba')
  fs.writeFileSync(path,keypadRom({animate:true}))
  const {pages,openRunner} = await playerServices()
  const flags = {video:'blocks'}, pictures = []
  const open = async request => {
    const game = await openVerified(request,{root,resolve:pages.resolve,openRunner,scripted:true,
      audioSink:'silent',pane:{epoch:1},view:{request:(_,message) => memoryPaint(message)}})
    if (game.runner) t.after(() => game.runner.disconnect())
    return game
  }
  const started = await open({kind:'open',path,flags})
  assert.equal(started.screen,'game')
  await started.runner.request('advance',{},180)
  assert.equal((await started.runner.close()).code,0)
  const [entry] = peekCatalogV2(root).entries
  const index = () => inspectIndexesV2(join(root,'games','gba',entry.game.digest),entry.game).current
  const before = index()
  const context = {presentPosition(picture) {
    pictures.push(picture.frameNumber)
    const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:1,geometry:1,sequence:1,ticket:1}
    return {pending,receipt:memoryPaint(pending)}
  }}
  const nav = navigation({root,pages,flags,open,context:() => context})
  t.after(() => nav.dispose())
  const press = (page,name) => page.handle({type:'ui',key:{name}})
  const initial = await nav.initial({kind:'auto',flags},{screen:'recovery',entry,report:recoveryFailure('conflict')})
  assert.equal(initial.model.items[1].id,'position-0')
  assert.equal((await press(initial,'return')).kind,'library')
  assert.deepEqual(index(),before)
  context.runner = {request:assert.fail}
  const inspect = await nav.route({kind:'recovery',entry})
  assert.deepEqual(inspect.model.items.map(item => item.id),['cancel','inspect','copy'])
  await inspect.handle({type:'cancel'})
  delete context.runner
  const page = await nav.route({kind:'recovery',entry})
  press(page,'down')
  const field = press(page,'return')
  const backup = join(f.root,'backup')
  await field.handle({type:'paste',text:backup})
  const confirm = await press(field,'return')
  assert.equal(confirm.model.items[confirm.model.selected].id,'cancel')
  assert.deepEqual(pictures,[])
  press(confirm,'down')
  const retry = await press(confirm,'return')
  assert.equal(retry.recovered,true)
  assert.deepEqual(retry.ref,before.histories[0].previous)
  assert.deepEqual(pictures,[started.first.status.frameNumber])
  assert.ok(fs.existsSync(join(backup,'game','game.json')))
  const resumed = await nav.route(retry)
  assert.equal(resumed.screen,'game')
  assert.equal(resumed.first.status.frameNumber,pictures[0])
  assert.deepEqual(index().automatic.ref,retry.ref)
  assert.equal((await resumed.runner.close()).code,0)
})

test('installed live save failure retries on the running game', {timeout:10000}, async t => {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir), path = join(f.root,'Input.gba')
  fs.writeFileSync(path,keypadRom())
  const fail = saveFault(t,root)
  const frozen = Promise.withResolvers()
  const {pages,openRunner} = await playerServices()
  const game = await openVerified({kind:'open',path,flags:{}}, {
    root,resolve:pages.resolve,openRunner,scripted:true,audioSink:'silent',
    onSaveFailure:frozen.resolve,pane:{epoch:1},view:{request:(_,msg) => memoryPaint(msg)}
  })
  assert.equal(game.screen,'game',game.message)
  const {runner} = game
  t.after(() => runner.disconnect())
  const step = await runner.request('advance',{},180)
  fail('stage')
  await runner.request('event',{type:'blur'})
  const {saves} = await frozen.promise
  assert.equal(saves.recovery.reason,'save-failed')
  const nav = navigation({pages,context:() => ({root,runner,play:{}}),open:assert.fail})
  t.after(() => nav.dispose())
  const page = await nav.recovery(undefined,saves.recovery,true)
  assert.equal(page.model.failed,true)
  assert.equal((await page.handle({type:'ui',key:{name:'return'}})).kind,'recovered')
  const retry = await runner.request('status')
  assert.equal(retry.saves.failed,false)
  assert.equal(retry.status.frameNumber,step.status.frameNumber)
  assert.equal((await runner.close()).code,0)
})

test('paused v2 slot changes require the live view and reopen the exact position before detach',
  {timeout:30000}, async t => {
  const {root,dir} = storageFixture(t)
  const rom = keypadRom({animate:true}), path = join(root,'Slot test.gba')
  fs.writeFileSync(path,rom)
  const fd = fs.openSync(join(root,'terminal'),'wx')
  let view, runner
  try { view = await openView({fd,width:80,height:24}) }
  finally { fs.closeSync(fd) }
  const live = Promise.withResolvers(), done = Promise.withResolvers(), pictures = []
  const flags = {video:'blocks'}
  const app = runApplicationV2({kind:'open',path,flags}, {
    root:dir, openRunner:openPlayerRunner, scripted:true, audioSink:'silent', observe:live.resolve,
    pages:{resolve:() => ({screen:'ready',system:'gba',rom,root:dir,route:{path,direct:true,flags}})},
    openSession({pane}) {
      const measured = Promise.resolve().then(() =>
        pane.report({epoch:1,source:'kitty',protocol:'blocks',state:view.ready}))
      return {measured,closed:done.promise,force:() => done.resolve({clean:false}),setRunner() {},
        view:{async request(type,pending) {
          const receipt = await view.request(type,pending)
          if (runner && pending.kind === 'first') {
            pictures.push([pending.frameNumber,hash(pending.frame.pixels),pending.video])
            if (pictures.length === 1) return {...receipt,branch:'stale'}
          }
          return receipt
        }}}
    }
  })
  t.after(async () => {
    done.resolve({clean:true})
    await runner?.disconnect()
    await view.disconnect()
    await app
  })
  const {game,play} = await Promise.race([live.promise,app.then(() => assert.fail('Launch failed.'))])
  runner = game.runner
  play.focus.show('pause')
  const read = () => play.slots({action:'read'})
  async function change(action, extra = {}, expected = 'completed') {
    const {stamp,revision} = await read()
    const result = await play.slots({action,confirmed:action,stamp,revision,...extra})
    assert.equal(result.status,expected,action)
    assert.deepEqual(play.status.reasons,['menu'])
    assert.equal(play.audio.volume,37)
    return play.status
  }
  async function pause(at) {
    const {status,result:{frame}} = await runner.request('advance',{},at)
    await runner.request('event',{type:'menu'})
    return [status.frameNumber,hash(frame.pixels),'Blocks']
  }
  const first = await pause(120)
  await play.preferences({op:'edit',scope:'game',field:'volume',value:37})
  await change('save',{number:4,name:'Fourth'},'committed')
  const saved = await read()
  assert.deepEqual(saved.game,game.game)
  assert.ok(saved.size && saved.bytes > saved.size && saved.slots[3].capturedAt > 0)
  await runner.request('event',{type:'resume'})
  const second = await pause(450)
  assert.notEqual(first[0],second[0])
  assert.equal((await change('load',{number:4},'unavailable')).frameNumber,second[0])
  assert.equal((await read()).undo,null)
  assert.equal((await change('load',{number:4})).frameNumber,first[0])
  assert.equal((await change('undo')).frameNumber,second[0])
  assert.equal((await change('reset')).activeMs,0)
  assert.equal((await read()).preReset.frameNumber,second[0])
  assert.equal((await change('restore')).frameNumber,second[0])
  assert.equal((await read()).preReset,null)
  assert.deepEqual(pictures.slice(0,3),[first,first,second])
  assert.equal(pictures.length,5)
  assert.deepEqual(pictures[4],second)
  assert.equal(hash((await runner.request('picture',{geometry:1})).result.pixels),second[1])
  assert.equal((await runner.close()).code,0)
  assert.equal(runner.receipt.outcome,'committed')
})

for (const both of [true,false]) test(both
  ? 'stalled runner and trial exit before cleanup and Home can launch another game'
  : 'stalled paused trial exits before cleanup and the source keeps its lock through retry',
  {timeout:18000}, async t => {
  const {root,dir} = storageFixture(t)
  const flags = {video:'blocks'}
  const games = [true,false].map(animate => {
    const path = join(root,String(animate)+'.gba'), rom = keypadRom({animate})
    fs.writeFileSync(path,rom)
    return {screen:'ready',system:'gba',rom,root:dir,route:{path,direct:true,flags}}
  })
  const children = [], {fork} = childProcess
  const now = () => Number(process.hrtime.bigint())/1e6
  let source, trial, armed = false
  // Observe only this fixture's private forks. Stop at the actual trial
  // send, before the disposable verifier can deliver its first result.
  const stub = t.mock.method(childProcess,'fork',(entry,args,options) => {
    const child = fork(entry,args,options)
    const stamp = options.env.TAMES_CORE_STAMP ?? args[0]
    const workspace = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp',
      'tames-core-'+stamp.split(':')[0])
    const record = {child,workspace,exit:once(child,'exit')}
    children.push(record)
    child.prependOnceListener('exit',() => {
      record.exited = now()
      record.present = fs.existsSync(workspace)
    })
    if (args[0] === 'runner') source ??= record
    else if (armed && String(entry).endsWith('/trial.mjs')) {
      const send = child.send.bind(child)
      child.send = (message,...rest) => {
        const sent = send(message,...rest)
        if (armed && message.ticket?.kind === 'source') {
          armed = false
          trial = record
          record.stopped = child.kill('SIGSTOP')
          if (both) source.stopped = source.child.kill('SIGSTOP')
        }
        return sent
      }
    }
    return child
  })
  syncBuiltinESMExports()
  const live = Promise.withResolvers(), next = Promise.withResolvers(), home = Promise.withResolvers()
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = raw => { input.isRaw = raw }
  let owner, press, app, first = true
  try {
    app = runApplicationV2({kind:'open',flags}, {
      root:dir,openRunner:openPlayerRunner,scripted:true,audioSink:'silent',
      observe(value) {
        if (first) live.resolve(value)
        else next.resolve(value)
        first = false
      },
      pages:{
        resolve:() => games[first ? 0 : 1],
        openMenu:() => ({screen:'home',model:{items:[]},painted:home.resolve,handle:() => ({kind:'play'})})
      },
      openSession({pane,onRunnerFailure,onInput}) {
        const done = Promise.withResolvers()
        const view = {closed:done.promise,close() { done.resolve({code:0}); return done.promise },
          async request(type,message) { return memoryPaint(message) }}
        owner = supervise({view,input,events:new EventEmitter(),onRunnerFailure,onBytes:assert.fail})
        press = onInput
        const measured = Promise.resolve().then(() =>
          pane.report({epoch:1,source:'kitty',protocol:'blocks',state:{columns:80,rows:24}}))
        return {...owner,view,measured}
      }
    })
    const wait = promise => Promise.race([promise,app.then(() => assert.fail('Terminal closed early.'))])
    const {game,play} = await wait(live.promise)
    const {runner} = game
    assert.equal(source.child.pid,runner.pid)
    play.focus.show('pause')
    async function pause(at) {
      await runner.request('advance',{},at)
      return (await runner.request('event',{type:'menu'})).status.frameNumber
    }
    const read = () => play.slots({action:'read'})
    const command = ({stamp,revision},action) => play.slots({stamp,revision,action,confirmed:action,number:1,name:'Saved'})
    const saved = await pause(120)
    assert.equal((await command(await read(),'save')).status,'committed')
    await runner.request('event',{type:'resume'})
    const frozen = await pause(450)
    assert.ok(frozen > saved)
    const slots = await read()
    armed = true
    const start = now()
    const load = command(slots,'load')
    const guard = AbortSignal.timeout(10500)
    const timeout = new Promise((_,reject) => guard.addEventListener('abort',() => reject(guard.reason)))
    const result = await Promise.race([timeout,wait(both
      ? Promise.all([assert.rejects(load,{code:'ECHILD'}),runner.closed,home.promise])
      : load)])
    const elapsed = now()-start
    assert.ok(elapsed < 10000, 'Recovery took '+elapsed+' ms')
    for (const record of both ? [trial,source] : [trial]) {
      assert.ok(record?.stopped)
      assert.ok(record.exited >= start+8000 && record.exited < start+10000)
      assert.ok(['SIGTERM','SIGKILL'].includes(record.child.signalCode))
      assert.equal(record.present,true)
      assert.equal(fs.existsSync(record.workspace),false)
    }
    assert.equal(input.isRaw,true)
    assert.equal(sessionBusy(game.game,dir),!both)
    t.diagnostic('Recovery completed in '+Math.round(elapsed)+' ms')
    if (both) {
      assert.ok(result[2].visible)
      press(key('return'))
      const other = await wait(next.promise)
      assert.notDeepEqual(other.game.game,game.game)
      assert.ok(other.game.first.presented)
    } else {
      assert.equal(result.status,'unavailable')
      assert.deepEqual(play.status.reasons,['menu'])
      assert.equal(play.status.frameNumber,frozen)
      assert.ok(fs.existsSync(source.workspace))
      assert.equal((await command(await read(),'load')).status,'completed')
      assert.equal(play.status.frameNumber,saved)
      assert.ok(sessionBusy(game.game,dir))
    }
    assert.ok((await owner.close()).saved)
    assert.equal((await app).clean,true)
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
    for (const {child} of children)
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await Promise.all(children.map(record => record.exit))
    await owner?.force('test')
    await app
  }
})

test('automatic startup stays on Home when another player saves during measurement', {timeout:10000}, async t => {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir), path = join(f.root, 'Other.gba')
  fs.writeFileSync(path, keypadRom())
  const {pages, openRunner} = await playerServices()
  const done = Promise.withResolvers()
  const result = await runApplicationV2({kind:'auto'}, {
    root, pages, openRunner, audioSink:'silent',
    openSession({pane}) {
      async function measure() {
        const other = await openVerified({kind:'open', path, flags:{}}, {
          root, resolve:pages.resolve, openRunner, scripted:true, audioSink:'silent',
          pane:{epoch:1}, view:{request:(_, message) => memoryPaint(message)}
        })
        assert.equal(other.screen, 'game')
        t.after(() => other.runner.disconnect())
        await other.runner.request('advance', {}, 180)
        assert.equal((await other.runner.close()).code, 0)
        pane.report({epoch:1, source:'kitty', protocol:'blocks', state:{columns:80,rows:24}})
      }
      return {measured:measure(), closed:done.promise, force:() => done.resolve({clean:false}),
        view:{async request(type, {model}) {
          done.resolve({clean:true, screen:model.mode})
          return {submitted:false}
        }}}
    }
  })
  assert.equal(result.screen, 'home')
  const resume = await pages.resolve({kind:'resume'}, {root})
  assert.equal(resume.screen, 'ready')
  assert.equal(resume.route.path, path)
})
