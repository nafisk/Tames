import {test} from 'node:test'
import assert from 'node:assert/strict'
import {menuDevice, menuStream, menuTiming, warmMenuAudio} from '../../src/app/menu-audio.mjs'
import {loadCandidateAudio} from '../../src/systems/audio.mjs'

function fixture(t) {
  const events = []
  const handle = loadCandidateAudio()
  const stream = menuStream(handle,{offline:true, trace:event=>events.push(event)})
  t.after(() => stream.close())
  function pull(frames = 2880) {
    const pcm = Buffer.alloc(frames*4,0xff)
    const count = handle.functions.sound_read(pcm,frames)
    assert.ok(pcm.subarray(count*4).every(n=>n===0))
    assert.equal(handle.functions.sound_underruns(),0)
    return {count,pcm}
  }
  return {stream,pull,events}
}

test('the staged stream plays four short cues from idle with no game or prefill', t => {
  const {stream,pull,events} = fixture(t)
  const waveforms = new Set()
  for (const [cue,ms] of [['move',18],['accept',35],['back',24],['error',44]]) {
    assert.equal(pull().count,0)
    assert.ok(stream.play(cue))
    const {count,pcm} = pull()
    assert.equal(count,ms*48)
    assert.notEqual(pcm.readInt16LE(),0)
    waveforms.add(pcm.subarray(0,96).toString('hex'))
    stream.finish()
    const event = events.at(-1)
    assert.equal(event.cue,cue)
    assert.equal(event.outcome,'played')
    assert.ok(event.last > event.first && event.last - event.first < ms)
  }
  assert.equal(waveforms.size,4)
  assert.equal(events.length,4)
  assert.equal(menuTiming(events).eligible,4)
})

test('several callbacks preserve the first and last nonzero sample times after idle', t => {
  const {stream,pull,events} = fixture(t)
  for (let i=0;i<12;i++) assert.equal(pull(512).count,0)
  const accepted = performance.now()
  stream.play('accept',100,accepted)
  const buffers = []
  for (let i=0;i<4;i++) buffers.push(pull(512).pcm)
  const pairs = Buffer.concat(buffers)
  let last = pairs.length/4 - 1
  while (last >= 0 && !pairs.readInt16LE(last*4)) last--
  assert.notEqual(pairs.readInt16LE(),0)
  assert.ok(last > 3*512 && last < 35*48)
  stream.finish()
  assert.equal(events[0].outcome,'played')
  assert.equal(events[0].accepted,accepted)
  assert.ok(Math.abs(events[0].last - events[0].first - last/48) < .000002)
})

test('replacements and cancellations discard the entire old tail and retain sequence evidence', t => {
  const {stream,pull,events} = fixture(t)
  stream.play('move',80)
  const expected = pull().pcm
  stream.play('accept')
  assert.equal(pull(64).count,64)
  stream.play('move',80)
  assert.deepEqual(pull().pcm,expected)
  stream.play('error')
  assert.equal(pull(2).count,2)
  stream.cancel()
  assert.equal(pull().count,0)
  assert.equal(stream.play('move',0),false)
  assert.equal(stream.play('unknown'),false)
  stream.play('back')
  stream.finish()
  assert.deepEqual(events.map(e=>e.outcome),['played','replaced','played','cancelled','missing'])
  assert.throws(()=>menuTiming(events), /Missing complete menu cue/)
  const report = menuTiming(events.slice(0,-1))
  assert.deepEqual([report.eligible,report.replaced,report.cancelled],[2,1,1])
  assert.equal(new Set(events.map(e=>e.sequence)).size,events.length)
  stream.close()
  assert.equal(stream.play('move'),false)
})

test('nearest-rank onset includes every eligible cue and duration is strictly below 60 ms', () => {
  const events = Array.from({length:20}, (_,i) => {
    const first = i === 0 ? 120 : i === 1 ? 50 : i
    return {sequence:i+1, cue:'move', accepted:0, first, last:first+59.5, outcome:'played'}
  })
  assert.deepEqual(menuTiming(events),{eligible:20,replaced:0,cancelled:0,p95Ms:50,maxDurationMs:59.5})
  assert.throws(()=>menuTiming(events.slice(0,19)), /onset/)
  assert.throws(()=>menuTiming([...events, events[0]]), /repeated/)
  const event = events[1]
  assert.throws(()=>menuTiming([{...event,last:110}]), /duration/)
  for (const values of [{accepted:-1},{first:NaN},{first:0,accepted:1},{last:49},{last:null},
    {outcome:'missing'},{outcome:'cancelled',first:undefined},{outcome:'dropped'},{sequence:0}])
    assert.throws(()=>menuTiming([{...event,...values}]))
  assert.throws(()=>menuTiming([{...event,outcome:'replaced'}]), /No eligible/)
})

test('an unavailable output is released immediately', () => {
  const actions = []
  const result = menuStream({functions:{
    sound_menu_start:()=>1, sound_close:()=>actions.push('stop')
  },lib:{close:()=>actions.push('release')}})
  assert.equal(result,null)
  assert.deepEqual(actions,['stop','release'])
})

test('a missing menu output recovers without playing commands from an old device', t => {
  const reports = [], events = []
  let available = false, changed = false, native
  const device = menuDevice(() => {
    const {functions,lib} = loadCandidateAudio()
    native = functions
    changed = false
    return {lib,functions:{...functions, sound_device_changed:()=>changed,
      sound_menu_start:kind => available ? functions.sound_menu_start(kind) : -1}}
  },{offline:true, report:state=>reports.push(state), trace:event=>events.push(event)})
  t.after(()=>device.close())
  device.refresh()
  assert.equal(reports.at(-1).ready,false)
  available = true
  device.refresh()
  const old = reports.at(-1)
  assert.equal(old.ready,true)
  const play = generation => device.handle({generation,action:'play',cue:'error',volume:60})
  play(old.generation)
  const block = Buffer.alloc(64)
  assert.equal(native.sound_read(block,16),16)
  assert.ok(block.some(value=>value))
  changed = true
  available = false
  play(old.generation)
  assert.equal(reports.at(-1).ready,false)
  assert.deepEqual(events.map(e=>e.outcome),['cancelled'])
  available = true
  device.refresh()
  const current = reports.at(-1)
  assert.ok(current.ready && current.generation > old.generation)
  play(old.generation)
  assert.equal(native.sound_read(block,16),0)
  assert.ok(block.every(value=>!value))
  play(current.generation)
  device.handle({action:'cancel',generation:old.generation})
  assert.equal(native.sound_read(block,16),16)
  device.handle({action:'cancel',generation:current.generation})
  assert.equal(native.sound_read(block,16),0)
  assert.ok(events[1].sequence > events[0].sequence)
})

test('the controller warms off the input path and closes even during startup', {timeout:5000}, async () => {
  const first = warmMenuAudio({offline:true})
  assert.equal(first.play('accept'),false)
  await first.close()
  assert.equal(await first.ready,false)
  const events = []
  const owner = warmMenuAudio({offline:true,trace:event=>events.push(event)})
  try {
    assert.equal(await owner.ready,true)
    assert.ok(owner.play('move'))
    owner.cancel()
  } finally { await owner.close() }
  assert.deepEqual(events.map(e=>e.outcome),['cancelled'])
  assert.equal(owner.play('accept'),false)
})
