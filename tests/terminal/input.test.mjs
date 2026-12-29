import {memoryPaint, presentToMemory, terminalEnvironment} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import {PassThrough} from 'node:stream'
import {openMeasuredTerminal} from '../../src/terminal/session.mjs'
import assert from 'node:assert/strict'
import {terminalInput} from '../../src/terminal/input.mjs'
import {terminalProbes} from '../../src/terminal/probes.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {routeInput} from '../../src/app/controller.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {playSession} from '../../src/app/routes.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {keypadLog, keypadRom} from '../fixtures/keypad.mjs'

function decode(chunks, options) {
  const events = []
  const input = terminalInput(event => events.push(event), options)
  for (const chunk of chunks) input.push(Buffer.from(chunk))
  input.flushEscape()
  input.reset()
  return events
}

test('every byte split preserves UTF-8, paste, focus, keys and probe responses', () => {
  const paste = 'é🎮 D \x1b[O\x1b[120;1:1u\r\x1b[?2u'
  const bytes = Buffer.from('é\x1b[200~' + paste + '\x1b[201~\x1b[O\x1b[I' +
    '\x1b[?3u\x1b[?1004;1$y\x1b[4;800;1200t\x1b[120;1:1u\x1b[120;1:2u\x1b[120;1:3u' +
    '\x1b[A\x1bOP\x1b[1;1:3A\x1b[6;7R\x1b_Gi=123;OK\x1b\\\x1b]11;rgb:abc\x07\x1bP1+r44\x1b\\\x1b')
  const events = decode([bytes])
  assert.deepEqual(events.filter(e => e.type === 'paste'), [{type: 'paste', text: paste}])
  assert.deepEqual(events.filter(e => e.type === 'focus').map(e => e.focused), [false, true])
  assert.equal(events.filter(e => e.type === 'reply').length, 7)
  assert.deepEqual(events.filter(e => e.type === 'key').map(e => [e.key.name, e.key.eventType]),
    [['é', 'press'], ['x', 'press'], ['x', 'repeat'], ['x', 'release'], ['up', 'press'],
      ['f1', 'press'], ['up', 'release'], ['escape', 'press']])
  for (let i = 0; i <= bytes.length; ++i)
    assert.deepEqual(decode([bytes.subarray(0, i), bytes.subarray(i)]), events)
  assert.deepEqual(decode([...bytes].map(byte => [byte])), events)
})

test('oversized pastes and terminal replies discard through their terminator without shortcuts', () => {
  const data = '\x1b[200~D '.repeat(5) + '\x1b[201~\x1b_G' + 'd'.repeat(10000) +
    '\x1b\\\x1b[<' + '0;3;3M\x1b[Mx D\x1b[?1;2cX'
  const events = decode([data], {maxPaste: 4})
  assert.deepEqual(events.map(e => e.type), ['reply', 'key'])
  assert.equal(events[1].key.name, 'x')
  assert.deepEqual(decode(['\x1b[200~D \x1b[?3u']), [])
})

test('a lone Escape resolves once and reset cancels the outstanding key', t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const events = []
  const input = terminalInput(e => events.push(e))
  input.push(Buffer.from('\x1b'))
  t.mock.timers.tick(34)
  assert.equal(events.length, 0)
  t.mock.timers.tick(1)
  assert.equal(events[0].key.name, 'escape')
  input.push(Buffer.from('\x1b'))
  input.reset()
  t.mock.timers.tick(100)
  assert.equal(events.length, 1)
})

for (const mask of [0, 1, 2, 3, 11]) {
  test('keyboard mask ' + mask + ' uses only event bit 2 and one push per session', t => {
    terminalEnvironment(t)
    const probes = terminalProbes()
    const command = probes.begin(10).toString()
    assert.equal(command, '\x1b[>11u\x1b[?u\x1b[?1004$p\x1b[14t')
    assert.throws(() => probes.begin(20))
    assert.equal(probes.result(20).source, 'legacy')
    const bytes = Buffer.from('\x1b[?' + mask + 'u\x1b[?1004;1$y\x1b[4;720;1200t')
    for (const {type, raw} of decode([...bytes].map(byte => [byte]))) {
      assert.equal(type, 'reply')
      probes.observe(raw, 25)
    }
    const result = probes.result(40)
    assert.deepEqual(result.pixels, {width: 1200, height: 720})
    assert.equal(result.focus, 'supported')
    assert.equal(result.source, (mask & 2) ? 'kitty' : 'legacy')
    assert.equal(result.releases, (mask & 2) ? 'supported' : 'unsupported')
    assert.deepEqual(result.pending, [])
    assert.equal(probes.begin(80).toString().includes('>11u'), false)
    assert.equal(probes.result(81).source, 'legacy')
    assert.equal(probes.shutdown().toString(), '\x1b[<u')
    assert.equal(probes.shutdown().length, 0)
    assert.deepEqual(probes.result(82).pending, [])
  })
}

test('late or invalid measurements cannot promote unsupported keyboard or geometry', t => {
  terminalEnvironment(t)
  const probes = terminalProbes({keyboard: 10, focus: 20, pixels: 30})
  probes.begin(0)
  probes.observe('\x1b[?65539u', 2)
  probes.observe('\x1b[?3u', 10)
  assert.deepEqual(probes.result(10).pending, ['focus', 'pixels'])
  probes.observe('\x1b[?1004;2$y', 11)
  probes.observe('\x1b[?1004;1$y', 12)
  probes.observe('\x1b[4;1;0t', 24)
  assert.deepEqual(probes.result(25).pending, ['pixels'])
  probes.observe('\x1b[4;1;1t', 31)
  assert.deepEqual(probes.result(31), {pending: [], releases: 'untested', pixels: 'untested',
    source: 'legacy', focus: 'unsupported'})
  probes.begin(40)
  assert.deepEqual(probes.result(60).pending, ['pixels'])
  probes.observe('\x1b[4;20;80t', 61)
  assert.equal(probes.result(62).focus, 'untested')
  assert.equal(probes.result(62).pixels.width, 80)
  probes.shutdown()
})

test('truncated replies expire after inactivity without replay or swallowing detach and focus', t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const events = []
  const input = terminalInput(event => events.push(event))
  for (const prefix of ['\x1b]', '\x1bP', '\x1b_G', '\x1b[4;720;', '\x1bO', '\x1b[M']) {
    input.push(Buffer.from(prefix))
    t.mock.timers.tick(500)
    input.push(Buffer.from('q\x04\x1b[O\x1b'))
    t.mock.timers.tick(40)
    assert.deepEqual(events.map(e => e.key?.name ?? e.type), ['q', 'd', 'focus', 'escape'])
    assert.equal(events[1].key.ctrl, true)
    assert.equal(events[2].focused, false)
    events.length = 0
  }
  for (const part of ['\x1b]11;', 'rgb:', 'a/b/c', '\x07']) {
    input.push(Buffer.from(part))
    t.mock.timers.tick(200)
  }
  input.push(Buffer.from('\x1b[200~abc'))
  t.mock.timers.tick(4000)
  input.push(Buffer.from('D Q\x1b[201~'))
  assert.deepEqual(events, [{type: 'reply', raw: '\x1b]11;rgb:a/b/c\x07'}, {type: 'paste', text: 'abcD Q'}])
  input.reset()
})

const commands = {d: 'detach', escape: 'detach', q: 'detach', f1: 'menu', '?': 'menu',
  space: 'fastForward', x: 'a', return: 'start', m: 'mute', up: 'up'}
const key = (name, eventType = 'press') => ({type: 'key', key: {name, eventType}})
const size = (columns = 80, rows = 24) => ({type: 'resize', columns, rows})
function screen(options = {}) {
  const f = inputFocus({resolve: k => commands[k.name], source: 'kitty', ...options})
  const paint = () => f.presented(f.status().epoch)
  paint()
  let time = 0
  const send = (name, type, delay = 1) => f.route(key(name, type), time += delay)
  function tap(name) {
    const result = send(name)
    send(name, 'release')
    return result
  }
  return {...f, send, tap, paint}
}

test('the first focus report confirms a live keyboard once without remeasuring on echoes', async t => {
  const input = Object.assign(new PassThrough(), {isTTY:true, setRawMode(raw) { this.isRaw = raw }})
  const exit = Promise.withResolvers(), commands = []
  const focus = screen({owner:'field'})
  const path = '"C:\\Games\\Forest Quest\\森.gba"'
  const owner = await openMeasuredTerminal({input,
    createView: ({deferred}) => ({closed:exit.promise, close() { exit.resolve({code:0}); return exit.promise },
      async request(type) {
        assert.equal(deferred, true)
        assert.equal(input.isRaw, true)
        assert.equal(input.listenerCount('data'), 1)
        if (type === 'start') input.write('\x1b[I\x1b[I')
        if (type === 'control') input.write('\x1b[?3u')
        if (type === 'info') return {columns:80, rows:24}
      }}),
    pane:{size:() => ({width:80,height:24}), waitMs:0},
    onInput(event) { commands.push(focus.route(event,0)) }
  })
  t.after(() => owner.close())
  const reading = await owner.measured
  input.write('\x1b[I\x1b[I\x1b[200~' + path + '\x1b[201~')
  assert.equal(reading.epoch, 1)
  assert.equal(reading.source, 'kitty')
  assert.equal(reading.protocol, 'blocks')
  assert.equal(owner.pane.current, reading)
  assert.deepEqual(commands, [{type:'event', data:{type:'focus'}}, {type:'paste',owner:'field',text:path}])
  assert.equal(focus.status().paneFocus, true)
  assert.equal(focus.status().visible, true)
})

function keyboardSample(source, speedMode) {
  const keys = bindings(resolveSettings({user:{bindings:{right:'d'}}}))
  const focus = screen({source,resolve:keys.resolve})
  const timeline = inputTimeline(gba, {speedMode})
  let speed = 1
  return (at, bytes = '') => {
    for (const event of decode([bytes])) {
      const command = focus.route(event, at)
      if (command) timeline.post({...command.data, at})
    }
    timeline.drain(at, value => { speed = value })
    return [timeline.sample(at), speed]
  }
}

test('remapped direction, arrow and Space stay held until independent releases', () => {
  const sample = keyboardSample('kitty', 'hold')
  assert.deepEqual(sample(0, '\x1b[1;1:1A\x1b[100;1:1u\x1b[32;1:1u'), [['up','right'],4])
  assert.deepEqual(sample(500, '\x1b[100;1:3u'), [['up'],4])
  assert.deepEqual(sample(600, '\x1b[32;1:3u'), [['up'],1])
  assert.deepEqual(sample(700, '\x1b[1;1:3A'), [[],1])
})

test('repeat-only input expires each hold 150 ms after its last repeat and Toggle stays on', () => {
  for (const mode of ['hold','toggle']) {
    const sample = keyboardSample('legacy', mode)
    assert.deepEqual(sample(0, '\x1b[Ad '), [['up','right'],4])
    assert.deepEqual(sample(90, 'd '), [['up','right'],4])
    assert.deepEqual(sample(150), [['right'],4])
    assert.deepEqual(sample(239), [['right'],4])
    assert.deepEqual(sample(240), [[],mode === 'hold' ? 1 : 4])
    if (mode === 'toggle') assert.deepEqual(sample(250, ' '), [[],1])
  }
})

test('repeat-only Esc pauses and a remapped D cannot swallow Ctrl+D', () => {
  const {resolve} = bindings(resolveSettings({user:{bindings:{right:'d'}}}))
  const focus = screen({source:'legacy',resolve})
  const [d, detach, esc] = decode(['d\x04\x1b'])
  assert.equal(screen({source:'legacy',resolve}).route(esc, 0).data.action, 'menu')
  assert.equal(focus.route(d, 0).data.action, 'right')
  assert.equal(focus.route(detach, 10).data.action, 'detach')
})

test('a live pad keeps releases through repaints but never through an interruption', () => {
  const f=screen()
  f.push('pad')
  f.beginPaint()
  assert.equal(f.tap('x'),undefined)
  f.paint()
  assert.equal(f.send('x').type,'pad')
  const old=f.beginPaint()
  assert.equal(f.send('up').down,true)
  f.beginPaint()
  assert.equal(f.presented(old),false)
  assert.equal(f.send('x','release').down,false)
  assert.equal(f.send('up','release').down,false)
  f.route(size(11,4),10)
  f.beginPaint()
  assert.equal(f.tap('x'),undefined)
  f.route(size(),20)
  f.beginPaint()
  assert.equal(f.tap('x'),undefined)
  f.paint()
  assert.equal(f.tap('escape').owner,'pad')
  f.beginPaint()
  assert.equal(f.tap('x'),undefined)
})

test('the Home pad suspends input during blur, resize and return to Controls', () => {
  const f=screen({owner:'menu'})
  f.show('pad')
  f.paint()
  for (const event of [{type:'focus',focused:false}, size(90,30)]) {
    f.route(event,1)
    if (event.type==='focus') f.route({type:'focus',focused:true},2)
    const token=f.beginPaint()
    assert.equal(f.tap('x'),undefined)
    f.presented(token,false)
    f.beginPaint()
    assert.equal(f.tap('x'),undefined)
    f.paint()
    assert.equal(f.tap('x').type,'pad')
  }
  assert.equal(f.tap('escape').owner,'pad')
  f.beginPaint()
  assert.equal(f.tap('x'),undefined)
  f.show('menu')
  f.paint()
  f.beginPaint()
  assert.equal(f.tap('return'),undefined)
})

test('recovering in Library preserves a fresh wake press through both Esc keys', () => {
  const f=screen()
  f.show('menu')
  f.failure(true)
  f.paint()
  assert.equal(f.tap('return').owner,'recovery')
  f.failure(false)
  f.show('menu')
  f.paint()
  assert.equal(f.tap('escape').owner,'menu')
  f.paint()
  assert.equal(f.tap('escape').data.type,'back')
  f.paint()
  assert.equal(f.send('j','repeat'),undefined)
  assert.equal(f.send('j').data.action,'wake')
  assert.equal(f.send('j','release'),undefined)
  assert.equal(f.tap('j'),undefined)
  assert.equal(f.tap('x').data.action,'a')
})

test('paste never invokes shortcuts and Esc restores one visible owner at a time', () => {
  const f = screen({wake: true})
  const paste = {type: 'paste', text: 'D \r?'}
  assert.equal(f.route(paste, 0), undefined)
  assert.equal(f.tap('?').data.action, 'menu')
  f.paint()
  for (const owner of ['menu', 'field']) { f.push(owner); f.paint() }
  assert.deepEqual(f.route(paste, 10), {type: 'paste', owner: 'field', text: paste.text})
  for (const name of ['?', 'd', 'space']) assert.equal(f.tap(name).owner, 'field')
  assert.deepEqual(f.tap('escape'), {type: 'cancel', owner: 'field'})
  assert.equal(f.tap('return'), undefined)
  f.paint()
  for (const owner of ['confirm', 'capture', 'pad']) {
    f.push(owner)
    f.paint()
    assert.equal(f.route(paste, 15), undefined)
    assert.equal(f.tap('d').owner, owner)
    assert.equal(f.tap('escape').owner, owner)
    assert.equal(f.status().owner, 'menu')
    f.paint()
  }
  assert.equal(f.tap('escape').owner, 'menu')
  f.paint()
  assert.deepEqual(f.tap('escape').data, {type: 'back'})
  assert.equal(f.status().wake, true)
  f.paint()
  assert.equal(f.tap('escape').data.action, 'detach')
})

for (const source of ['kitty', 'legacy']) {
  test(source + ' holds cannot accept newly painted confirmations or leak into gameplay', () => {
    const f = screen({source})
    f.tap('f1')
    f.paint()
    assert.equal(f.send('return').owner, 'pause')
    f.push('confirm')
    f.paint()
    assert.equal(f.route({type:'key',key:{name:'return',shift:true}}, 4), undefined)
    for (const type of ['press', 'repeat', 'press'])
      assert.equal(f.send('return', type, 100), undefined)
    if (source === 'kitty') f.send('return', 'release')
    assert.equal(f.send('return', 'press', 151).owner, 'confirm')
    assert.equal(f.send('return', 'repeat'), undefined)
    f.back()
    f.paint()
    assert.equal(f.send('up').repeated, false)
    assert.equal(f.send('up', 'repeat').repeated, true)
    assert.equal(f.resume().data.type, 'resume')
    f.paint()
    assert.equal(f.send('up', 'repeat'), undefined)
    assert.equal(f.send('return', 'repeat'), undefined)
    assert.equal(f.send('m').data.action, 'mute')
    assert.equal(f.send('m', 'repeat'), undefined)
    assert.equal(f.send('space').data.action, 'fastForward')
    assert.equal(f.send('space', 'repeat')?.data.repeated, source === 'kitty' ? undefined : true)
  })
}

test('hidden controls cannot accept Enter through overlapping resizes, blur and a save failure', () => {
  const f = screen()
  f.push('confirm')
  f.paint()
  f.route(size(11), 1)
  assert.equal(f.paint(), false)
  assert.equal(f.tap('return'), undefined)
  f.route({type: 'focus', focused: false}, 2)
  const stale = f.failure(true)
  f.route(size(), 3)
  f.route({type: 'focus', focused: true}, 4)
  assert.equal(f.presented(stale), false)
  assert.equal(f.tap('return'), undefined)
  f.paint()
  assert.equal(f.tap('return').owner, 'recovery')
  assert.equal(f.tap('escape').owner, 'recovery')
  f.failure(false)
  assert.equal(f.send('return'), undefined)
  f.paint()
  assert.equal(f.send('return', 'repeat'), undefined)
  f.send('return', 'release')
  assert.equal(f.tap('return').owner, 'confirm')
  f.back()
  f.paint()
  assert.equal(f.send('space').data.action, 'wake')
  assert.equal(f.send('space', 'repeat'), undefined)
  f.send('space', 'release')
  assert.equal(f.tap('space').data.action, 'fastForward')
  f.route(size(80, 4), 20)
  assert.equal(f.tap('d'), undefined)
  assert.equal(f.route(decode(['\x04'])[0], 25).data.action, 'detach')
})

test('paused resume routes Menu and Back before consuming a single wake tap in the runner', async t => {
  const {dir} = storageFixture(t)
  const runner = await openRunner({root: dir, rom: keypadRom(), scripted: true, resumePaused: true})
  t.after(() => runner.disconnect())
  await presentToMemory(runner)
  const f = screen({wake: true})
  const deliver = (name, at, type) =>
    routeInput(f, key(name, type), at, {runner, ui: () => assert.fail('Leaked UI command')})
  assert.equal((await deliver('?', 1)).result, 'menu')
  f.paint()
  assert.deepEqual((await deliver('escape', 2)).status.reasons, ['wake'])
  f.paint()
  assert.equal((await deliver('x', 3)).result, 'consumed')
  assert.equal(deliver('x', 4, 'repeat'), undefined)
  assert.equal(deliver('x', 5, 'release'), undefined)
  assert.equal((await deliver('x', 6)).result, 'posted')
  assert.equal((await deliver('x', 7, 'release')).result, 'posted')
  assert.equal((await deliver('d', 8)).result, 'detach')
  await runner.close()
})

test('normal resize never adds wake and loss of keyboard support expires quarantined presses', () => {
  const f = screen()
  assert.equal(f.send('return').data.action, 'start')
  f.route(size(), 2)
  assert.equal(f.status().wake, false)
  f.keyboard('legacy', 5)
  f.paint()
  assert.equal(f.route(key('return'), 100), undefined)
  assert.equal(f.route(key('return'), 200), undefined)
  assert.equal(f.route(key('return'), 350).data.source, 'legacy')
  f.route({type: 'focus', focused: false}, 355)
  f.route({type: 'focus', focused: true}, 360)
  assert.equal(f.status().wake, true)
  f.paint()
  assert.equal(f.route(key('f1'), 361).data.action, 'menu')
  assert.equal(f.resume(), undefined)
  f.paint()
  assert.equal(f.resume().data.type, 'resume')
  assert.equal(f.status().wake, false)
})

test('a new measurement expires unanswered probes even if nobody polled the previous result', t => {
  terminalEnvironment(t)
  for (const reply of ['', '\x1b[?3u']) {
    const probes = terminalProbes({keyboard: 10, focus: 20, pixels: 30})
    probes.begin(0)
    if (reply) probes.observe(reply, 2)
    assert.throws(() => probes.begin(29))
    assert.equal(probes.begin(30).toString(), '\x1b[?u\x1b[?1004$p\x1b[14t')
    assert.equal(probes.result(31).source, 'legacy')
    assert.deepEqual(probes.result(31).pending, ['keyboard', 'focus', 'pixels'])
    assert.equal(probes.shutdown().toString(), '\x1b[<u')
  }
})

test('fresh Play detach survives the resize receipt gap without arming a confirmation',()=>{
  const f=screen()
  f.route(size(160,48),1)
  assert.equal(f.tap('return'),undefined)
  assert.equal(f.tap('d'),undefined)
  const [press, release]=decode(['\x1b[100;5:1u\x1b[100;5:3u'])
  assert.equal(f.route(press,5).data.action,'detach')
  assert.equal(f.route(release,6),undefined)
  assert.equal(f.route(press,7),undefined)
  f.route(release,8)
  f.cancelExit()
  f.show('confirm')
  f.route(size(),9)
  assert.equal(f.route(press,10),undefined)
  f.route(release,11)
  assert.equal(f.tap('d'),undefined)
  assert.equal(f.send('return'),undefined)
  f.paint()
  assert.equal(f.send('return','repeat'),undefined)
  f.send('return','release')
  assert.equal(f.tap('return').owner,'confirm')
})

test('Kitty modifier keys alone cannot wake play or finish a binding capture', () => {
  const f = screen({wake: true})
  const modifiers = []
  for (let code = 57441; code <= 57454; ++code)
    modifiers.push('\x1b[' + code + ';1:1u', '\x1b[' + code + ';1:3u')
  const events = decode(modifiers)
  assert.equal(events.length, 28)
  for (const event of events) assert.equal(f.route(event, 0), undefined, event.key.name)
  assert.equal(f.status().wake, true)
  f.push('capture')
  f.paint()
  for (const event of events) assert.equal(f.route(event, 1), undefined, event.key.name)
  assert.equal(f.route(decode(['\x1b[120;5:1u'])[0], 2).key.ctrl, true)
})

// Hold an ordinary Play receipt after the first frame has made input visible.
async function stalledPlay(t, rom, {source = 'kitty', speedMode = 'hold', bindings = {}, focus} = {}) {
  const {dir} = storageFixture(t)
  const runner = await openRunner({root: dir, rom, scripted: true, audioSink: 'silent', speedMode})
  t.after(() => runner.disconnect())
  const pane = {epoch: 1, source}
  const started = Promise.withResolvers(), gate = Promise.withResolvers()
  const delivery = frameDelivery({async request(type, message) {
    if (message.kind === 'ordinary') {
      started.resolve()
      await gate.promise
    }
    return memoryPaint(message)
  }})
  const first = await presentFirst(runner, delivery, {pane})
  const settings = resolveSettings({user: {speedMode, bindings}})
  const play = playSession({runner, delivery, first, settings}, {pane, focus})
  assert.equal(play.focus.status().owner, 'play')
  const draw = play.draw()
  await started.promise
  const send = (at, bytes) => Promise.all(decode([bytes]).map(event => play.input(event, at)))
  const advance = async at => (await runner.request('advance', {}, at)).status
  async function release() {
    assert.equal(delivery.depth, 1)
    gate.resolve()
    assert.ok((await draw).submitted)
  }
  return {runner, play, first, send, advance, release}
}

test('Enter stays suppressed across launch, switch and Home until released', async t => {
  const focus = screen({owner:'menu'})
  assert.equal(focus.status().paneFocus, undefined)
  assert.equal(focus.send('return').owner, 'menu')
  assert.equal(focus.route({type:'focus', focused:true}, 2).data.type, 'focus')
  assert.equal(focus.route({type:'focus', focused:true}, 3), undefined)
  for (const destination of ['launch', 'switch']) {
    const old = focus.status().epoch
    const {runner, play, send, advance, release} = await stalledPlay(t, keypadRom(), {focus})
    assert.ok(play.focus.status().epoch > old)
    assert.equal(play.focus.status().paneFocus, true)
    assert.equal(play.focus.status().wake, false)
    assert.deepEqual(play.status.reasons, [])
    assert.equal(play.focus.presented(old), false)
    await send(5, '\x1b[13;1:2u\x1b[13;1:1u')
    await advance(45)
    const buttons = async () => keypadLog((await runner.request('memory')).result).samples.at(-1)
    assert.equal(await buttons(), 0, destination)
    await send(50, '\x1b[13;1:3u\x1b[13;1:1u')
    await advance(90)
    assert.equal(await buttons(), 8)
    await release()
    if (destination === 'launch') {
      await send(91, '\x1b[27;1:1u')
      await send(92, '\x1b[O\x1b[I')
      assert.deepEqual(play.status.reasons, ['menu', 'wake'])
      assert.equal(focus.status().paused, true)
      assert.equal(focus.status().wake, true)
    }
    await runner.close()
  }
  focus.replace({owner:'menu'})
  focus.paint()
  assert.equal(focus.send('return'), undefined)
  focus.send('return','release')
  assert.equal(focus.send('return').owner, 'menu')
})

test('blur during manual Pause keeps play frozen until Resume at normal speed', async t => {
  const {runner, play, send, advance, release} = await stalledPlay(t, testRom())
  await send(1, '\x1b[32;1:1u')
  assert.equal((await advance(20)).speed, 4)
  await release()
  await send(21, '\x1b[27;1:1u')
  await send(22, '\x1b[O\x1b[I')
  const {focus} = play
  focus.replace({owner:'play', resolve:() => 'a'})
  assert.equal(focus.status().wake, true)
  focus.presented(focus.status().epoch)
  assert.equal((await play.input(key('z'), 23)).owner, 'pause')
  assert.deepEqual((await advance(30)).reasons, ['menu', 'wake'])
  await play.resume()
  assert.deepEqual(play.status.reasons, [])
  assert.equal(play.status.speed, 1)
  await runner.close()
})

test('paired 5 ms taps keep their gap beside held buttons during a stalled draw', {timeout: 10000}, async t => {
  const {runner, send, advance, release} = await stalledPlay(t, keypadRom(), {bindings: {b: 'shift+z'}})
  const dt = 1000 / runner.ready.info.fps
  const expected = []
  for (let ms = 0; ms <= 16; ++ms) {
    const start = expected.length * dt, at = start + ms
    await send(start, '\x1b[1;1:1C\x1b[97;1:1u') // Right and L
    await send(at, '\x1b[122;2:1u') // Shift+Z maps to B.
    await send(at + 2, '\x1b[122;2:2u')
    await send(at + 5, '\x1b[122;1:3u') // Shift was released before Z.
    await send(at + 6, '\x1b[122;2:1u')
    await send(at + 11, '\x1b[122;2:3u')
    await send(start + 30, '\x1b[97;1:3u')
    await send(start + 52, '\x1b[1;1:3C')
    expected.push(0x212, 0x10, 0x12, 0)
    await advance(expected.length * dt)
  }
  const {samples} = keypadLog((await runner.request('memory')).result)
  assert.deepEqual(samples.slice(-expected.length), expected)
  await release()
  await runner.close()
})

test('100 Space cycles accelerate only held intervals before a draw completes', {timeout: 10000}, async t => {
  const {runner, first, send, advance, release} = await stalledPlay(t, testRom())
  let held = 0
  for (let i = 0; i < 100; ++i) {
    const at = 20 * i, duration = [0, 1, 5, 17][i % 4]
    await send(at, '\x1b[32;1:1u\x1b[32;1:2u')
    await send(at + duration, '\x1b[32;1:3u')
    held += duration
    const status = await advance(at + 20)
    const gameMs = at + 20 + 3 * held
    assert.equal(status.speed, 1)
    assert.ok(Math.abs(status.gameMs - gameMs) < 1e-7)
    assert.equal(status.frameNumber - first.status.frameNumber, Math.floor(gameMs * runner.ready.info.fps / 1000))
  }
  assert.equal((await runner.request('status')).audio.stream - first.audio.stream, 200)
  await release()
  await runner.close()
})

for (const speedMode of ['hold', 'toggle']) {
  test('legacy ' + speedMode + ' respects expiry and one wake after overlapping pauses', {timeout: 10000}, async t => {
    const {runner, play, send, advance, release} = await stalledPlay(t, testRom(), {source: 'legacy', speedMode})
    await send(0, ' ')
    await send(90, ' ')
    assert.equal((await advance(239)).speed, 4)
    assert.equal((await advance(240)).speed, speedMode === 'hold' ? 1 : 4)
    if (speedMode === 'hold') await send(241, ' ')
    const fast = await advance(250)
    assert.equal(fast.speed, 4)
    await send(251, '\x1b[O')
    await play.input(size(11), 252)
    await send(253, '\x1b[Iz')
    await play.input(size(), 254)
    await release()
    assert.equal(play.focus.status().visible, false)
    await play.draw()
    await send(255, 'z') // Still held from the tiny pane.
    const paused = await advance(260)
    assert.deepEqual(paused.reasons, ['wake'])
    assert.equal(paused.frameNumber, fast.frameNumber)
    await send(410, ' ') // A fresh Space and its repeat only wake the game.
    await send(420, ' ')
    const awake = await advance(430)
    assert.deepEqual(awake.reasons, [])
    assert.equal(awake.speed, 1)
    assert.ok(awake.frameNumber > paused.frameNumber)
    await send(570, ' ')
    assert.equal((await advance(571)).speed, 4)
    await runner.close()
  })
}
