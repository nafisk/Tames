import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {loadCandidateAudio} from '../../src/systems/audio.mjs'
import {loadSound, mgba} from '../fixtures/mgba.mjs'
import {openDiagnosticGame} from '../../src/runtime/runner-entry.mjs'
import {openPlayerRunner as openRunner} from '../../src/app/controller.mjs'
import {presentToMemory} from '../fixtures/presentation.mjs'
import {capture, inspectCandidateAudio} from '../../src/app/probe.mjs'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync} from 'node:fs'
import {createTestRenderer} from '@opentui/core/testing'
import {parseKeypress} from '@opentui/core'
import {attach} from '../fixtures/v1-attach.mjs'
import {playback} from '../../src/runtime/playback.mjs'
import {showPreview} from '../fixtures/preview.mjs'

test('fast-forward sends the exact speed for each emulated interval, including raw timeout',()=>{
  let now=0
  const rates=[]
  const clock=playback({fps:60,now:()=>now,run:(count,mask,rate)=>rates.push([count,rate])})
  now=100
  clock.key({source:'raw',name:'space'},true)
  now=200
  clock.tick()
  now=300
  clock.tick()
  assert.deepEqual(rates,[[6,1],[24,4],[12,4],[3,1]])
})

test('game volume, focus, mute and Scale2x survive resize and resume without changing system volume',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'termgba-audio-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const v=await createTestRenderer({width:209,height:56,kittyKeyboard:true})
  t.after(()=>v.dispose())
  const {renderer}=v
  Object.defineProperty(renderer,'resolution',{get:()=>({width:1672,height:896})})
  Object.defineProperty(renderer,'capabilities',{get:()=>({kitty_graphics:true})})
  const app=attach('--test-rom',{dir})
  const levels=[]
  let failure=-1
  // Only the device is mocked. All ROM input and saves go to the real core.
  app.game.setVolume=level=>{levels.push(level);return failure}
  showPreview(renderer,app,true)
  const press=(char,event=1)=>renderer.keyInput.emit('keypress',
      parseKeypress('\x1b['+char.charCodeAt(0)+';1:'+event+'u',{useKittyKeyboard:true}))
  await v.renderOnce()
  assert.match(v.captureCharFrame(),/Audio off .* M Retry/)
  failure=0
  press('m')
  await v.renderOnce()
  assert.match(v.captureCharFrame(),/Vol 60%/)
  press('=')
  press('-')
  press('-')
  press('m')
  press('m',2)
  renderer.emit('blur')
  renderer.emit('focus')
  assert.deepEqual(levels,[60,60,70,60,50,0])
  press('m')
  renderer.emit('blur')
  renderer.emit('focus')
  v.resize(8,3)
  v.resize(209,56)
  assert.deepEqual(levels.slice(6),[50,0,50,0,50])
  press('p')
  press('p',2)
  press('m')
  await v.renderOnce()
  assert.match(v.captureCharFrame(),/Scale2x/)
  assert.match(v.captureCharFrame(),/Muted/)
  press('d')
  await renderer.closed
  const restored=attach('--test-rom',{dir})
  try{
    assert.equal(restored.ui.volume,50)
    assert.equal(restored.ui.muted,true)
    assert.equal(restored.ui.smooth,true)
    assert.throws(()=>restored.game.setVolume(101),/volume/)
    assert.throws(()=>restored.game.setVolume(-1),/volume/)
    assert.throws(()=>restored.game.setVolume(NaN),/volume/)
  }finally{restored.close()}
})

test('a paused restore waits through focus and resize and consumes the wake key',async t=>{
  const v=await createTestRenderer({width:121,height:43,kittyKeyboard:true})
  t.after(()=>v.dispose())
  let now=0
  const levels=[]
  const game={pixels:new Uint32Array(240*160),setVolume:value=>{levels.push(value);return 0}}
  const clock=playback({start:95,now:()=>now})
  const p={ui:{hideHud:true},game,clock}
  showPreview(v.renderer,p,true,true)
  now+=1000
  v.renderer.emit('blur')
  v.renderer.emit('focus')
  v.resize(140,51)
  v.renderer.keyInput.emit('keyrelease',{name:'space',source:'kitty'})
  await v.renderOnce()
  assert.match(v.captureCharFrame(),/Press any key/)
  assert.deepEqual(levels,[])
  assert.equal(clock.frames,95)
  v.mockInput.pressKey('space')
  assert.deepEqual(levels,[60])
  assert.equal(clock.speed(),1)
  assert.equal(clock.frames,95)
  v.mockInput.pressKey('d')
  await v.renderer.closed
})

const paths = [
  {abi:3, bind:loadSound, open:rom => mgba.open(rom)},
  {abi:4, bind:loadCandidateAudio, open:openDiagnosticGame}
]

for (const {abi,bind,open} of paths)
test('ABI ' + abi + ' routes stereo exactly once and keeps stepping after output disconnects', async () => {
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const {lib, functions: sink} = bind()
  const game = await open(audioRom())
  try {
    assert.equal(game.describe().build.abi, abi)
    const {sampleRate} = game.describe()
    assert.equal(sink.sound_configure(1, sampleRate, 100), 0)
    for (let i = 0; i < 3; i++) game.step()
    const {samples, pixels} = game.step()
    assert.ok(samples.some(sample => sample !== 0))
    assert.equal(sink.sound_depth(), 0)
    const bytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
    assert.equal(sink.sound_submit(bytes, bytes.length), 0)
    assert.equal(sink.sound_depth(), samples.length / 2)
    assert.equal(sink.sound_configure(0, sampleRate, 0), 0)
    for (let i = 0; i < 8; ++i) game.step()
    const fresh = game.step()
    assert.notDeepEqual(fresh.pixels, pixels)
    assert.ok(fresh.samples.length > 0)
    assert.equal(sink.sound_depth() + sink.sound_drops() + sink.sound_underruns(), 0)
  } finally { game.close(); lib.close() }
})

// mGBA serializer v11 stores the partially rendered block at 0x390.
// Force one old stereo pair into the first half of a 32,768 Hz block.
// A clean 2x converter repeats its first fresh pair before interpolating.
test('restore suppresses only the hardware prefix and resets converter history without changing game state', async () => {
  const {sealSnapshot} = await import('../../src/systems/mgba/compat.mjs')
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const {testRom} = await import('../../src/diagnostics/test-rom.mjs')
  for (const rom of [testRom(), audioRom()]) {
    const game = mgba.open(rom)
    try {
      game.step()
      game.step()
      const baseline = game.capture()
      const clean = baseline.payloads.state
      assert.equal(clean.readUInt16LE(0x488) >>> 14, 0)
      assert.equal(clean[0x1e4] & 15, 0)
      game.restore(baseline)
      const expected = game.step()
      const next = game.step()
      const state = Buffer.from(clean)
      state[0x1e4] |= 1
      state.writeInt16LE(27001, 0x390)
      state.writeInt16LE(-18003, 0x392)
      const marked = sealSnapshot({...baseline, payloads: {...baseline.payloads, state}})
      for (const resets of [0, 1, 2]) {
        game.restore(marked)
        const before = game.capture()
        assert.equal(before.payloads.state[0x1e4] & 15, 1)
        for (let i = 0; i < resets; ++i) game.resetAudio()
        assert.deepEqual(game.capture(), before)
        const fresh = game.step()
        const reference = expected.samples.slice(4)
        reference.set(reference.subarray(2, 4))
        assert.equal(fresh.samples.length, reference.length)
        assert.deepEqual(fresh.samples, reference)
        assert.deepEqual(fresh.pixels, expected.pixels)
        assert.deepEqual(game.step().samples, next.samples)
      }
    } finally { game.close() }
  }
})

test('a full hardware reset starts with the same stereo as cold boot', async () => {
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const game = mgba.open(audioRom())
  try {
    const cold = game.step().samples
    game.step()
    game.reset()
    assert.deepEqual(game.step().samples, cold)
  } finally { game.close() }
})

import {gameAudio, stereoBudget, stereoOutput} from '../../src/runtime/audio.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {openSettings} from '../../src/data/settings.mjs'
import {simulated} from '../fixtures/console.mjs'
import {readFileSync, writeFileSync} from 'node:fs'

const audioPlayer = {describe: () => simulated, resetAudio() {}}

test('current game output trims startup and live gain while keeping the displayed level', t => {
  const output = stereoOutput('offline', loadCandidateAudio)
  const audio = gameAudio(audioPlayer, {output, preferences:{volume:20}})
  t.after(() => audio.close())
  audio.pause(false)
  const block = Int16Array.from({length:1000}, (_, i) => i % 2 ? -10000 : 20000)
  for (let i = 0; i < 3; i++) audio.write(block)
  assert.equal(audio.status().effectiveVolume, 20)
  assert.deepEqual([...output.read(1).pcm], [72, -36])
  assert.equal(audio.action('louder').volume, 30)
  assert.deepEqual([...output.read(1).pcm], [162, -81])
  assert.equal(audio.action('quieter').volume, 20)
  assert.deepEqual([...output.read(1).pcm], [72, -36])
  assert.ok(output.gain(simulated.sampleRate, 1))
  assert.deepEqual([...output.read(1).pcm], [2, -1])
  assert.ok(output.gain(simulated.sampleRate, 0))
  assert.deepEqual([...output.read(1).pcm], [0, 0])
})

test('pause and optional 4× mute keep volume edits silent until 1× playback', t => {
  const output = stereoOutput('offline', loadCandidateAudio)
  const audio = gameAudio(audioPlayer, {output, preferences: {muteFastForward: true}})
  t.after(() => audio.close())
  const block = new Int16Array(1000)
  block.set([1000, -500])
  for (const name of ['start', 'gain', 'write'])
    t.mock.method(output, name, () => assert.fail('Unexpected output.' + name))

  assert.equal(audio.status().volume, 60)
  assert.equal(audio.action('louder').volume, 70)
  assert.ok(audio.canStep())
  audio.write(block)
  audio.speed(4)
  audio.pause(false)
  assert.equal(audio.action('quieter').volume, 60)
  assert.ok(audio.canStep())
  audio.write(block)
  assert.equal(audio.status().effectiveVolume, 0)

  t.mock.restoreAll()
  audio.speed(1)
  for (let i = 0; i < 3; ++i) audio.write(block)
  assert.deepEqual([...output.read(1).pcm], [28, -14])
})

test('M after unplug starts a fresh 4× stereo group at the selected volume', t => {
  const output = stereoOutput('offline', loadCandidateAudio)
  const start = output.start
  let changed = false, available = true, attempts = 0
  output.changed = () => changed
  output.start = (...args) => {
    ++attempts
    changed = false
    return available && start(...args)
  }
  const audio = gameAudio(audioPlayer, {output})
  t.after(() => audio.close())
  audio.speed(4)
  audio.pause(false)
  assert.equal(audio.action('quieter').effectiveVolume, 50)
  const old = Int16Array.from({length: 14}, (_, i) => i % 2 ? -9000 : 7000)
  audio.write(old)
  assert.equal(output.metrics().depth, 1)

  changed = true
  available = false
  assert.ok(audio.canStep())
  assert.equal(audio.status().message, 'Audio off · M Retry')
  assert.equal(output.metrics().depth, 0)
  available = true
  assert.ok(audio.canStep())
  audio.write(old)
  assert.equal(attempts, 2)
  assert.equal(audio.action('mute').effectiveVolume, 50)
  assert.equal(audio.status().message, null)

  audio.write(Int16Array.of(100, -200, 200, -400, 300, -600))
  assert.equal(output.metrics().depth, 0)
  audio.write(Int16Array.of(400, -800))
  const silence = new Int16Array(1000)
  for (let i = 0; i < 12; ++i) audio.write(silence)
  assert.deepEqual([...output.read(2).pcm], [5, -11, 0, 0])
})

test('a default-device change racing submit reopens once and discards the entire burst', t => {
  const output = stereoOutput('offline',loadCandidateAudio)
  const write = output.write, start = output.start
  let changed = false, starts = 0
  output.changed = () => changed
  output.start = (...args) => { changed = false; starts++; return start(...args) }
  output.write = samples => {
    if (starts !== 1) return write(samples)
    changed = true
    return false
  }
  const audio = gameAudio(audioPlayer,{output})
  t.after(()=>audio.close())
  audio.pause(false)
  audio.write(Int16Array.of(1700,-4000))
  assert.equal(starts,2)
  assert.ok(audio.status().running && !audio.status().failed)
  for (let i=0;i<3;i++) audio.write(new Int16Array(1000))
  assert.deepEqual([...output.read(1).pcm],[0,0])
})

test('the separate audio preflight verifies its own library before querying the device', async () => {
  const seen = []
  const result = await inspectCandidateAudio({run(command,args) {
    if (args.length) return capture(command,args)
    seen.push(command)
    return {status:'ok',output:'no-output'}
  }})
  assert.equal(result.status,'no-output')
  assert.equal(seen.length,1)
  assert.match(seen[0],/\/\.native\/audio-probe$/)
  for (const [status,expected] of [['missing','missing'],['failed','failed'],['ok','incompatible']]) {
    const bad = await inspectCandidateAudio({run:async (_,args) => {
      assert.ok(args.length)
      return {status,output:'{}'}
    }})
    assert.equal(bad.status,expected)
  }
})

test('the endurance runner measures ABI 4 stereo at 1% and flushes on mute', async t => {
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const f = storageFixture(t)
  const runner = await openRunner({rom:audioRom({onsetOnly:true}), root:f.dir, scripted:true,
    measure:true, audioSink:'offline', preferences:{volume:1}})
  try {
    assert.deepEqual(runner.ready.info.build,candidateBuild)
    await presentToMemory(runner)
    await runner.request('advance',{},68)
    const {audio,result} = await runner.request('metrics')
    assert.equal(audio.effectiveVolume,1)
    assert.ok(result.game.stereoPairs>0)
    assert.equal(audio.metrics.depth,result.game.stereoPairs)
    const muted = await runner.request('key',{action:'mute',down:true})
    assert.equal(muted.audio.metrics.depth,0)
    assert.equal(muted.audio.effectiveVolume,0)
    assert.equal((await runner.close()).code,0)
    assert.ok(runner.receipt)
  } finally { await runner.disconnect() }
})

test('volume and played pairs belong to the audio output even after the emulator closes', async () => {
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const output = stereoOutput('offline',loadCandidateAudio)
  try {
    const game = await openDiagnosticGame(audioRom())
    try {
      assert.ok(output.start(game.describe().sampleRate,100,1))
      for (const level of [NaN,-1,101,0.5,2**32]) assert.throws(()=>output.gain(65536,level),/volume/)
      const samples = new Int16Array(8192).fill(10000)
      assert.ok(output.write(samples))
    } finally { game.close() }
    const before = output.metrics().played
    for (const [level, sample] of [[10,9],[25,49],[50,225],[100,841]]) {
      assert.ok(output.gain(65536,level))
      assert.deepEqual([...output.read(1).pcm],[sample,sample])
    }
    output.stop()
    assert.equal(output.metrics().played,before+4)
    assert.equal(output.metrics().depth,0)
  } finally { output.close() }
  output.close()
  for (const op of [output.start,output.gain,output.read,output.write,output.room,output.changed,
    output.metrics,output.stop]) assert.throws(op,{code:'ECLOSED'})
})

test('the loaded libraries, byte guards and offline recorders agree on stereo capacity', () => {
  const {functions,lib} = loadCandidateAudio()
  try {
    assert.equal(functions.sound_capacity(),16384)
    assert.equal(functions.sound_capacity_bytes(),65536)
  } finally { lib.close() }
  for (const [bind,capacity] of [[loadSound,8192],[loadCandidateAudio,16384]]) {
    const output = stereoOutput('offline',bind)
    try {
      assert.equal(output.capacity,capacity)
      assert.ok(output.start(65536,100,1))
      const full = new Int16Array(2*capacity+4)
      const slice = full.subarray(2,-2)
      slice[0] = 32767
      slice[slice.length-1] = -32768
      assert.throws(()=>output.write(full), /stereo/)
      assert.throws(()=>output.write(full.subarray(0,3)), /stereo/)
      assert.throws(()=>output.write(new Int16Array(new SharedArrayBuffer(4))), /stereo/)
      assert.throws(()=>output.read(capacity+1), /recorder/)
      assert.equal(output.metrics().depth,0)
      assert.ok(output.write(slice))
      assert.equal(output.room(),0)
      const expected = bind === loadSound ? slice : slice.map(sample => sample * 841 / 10000)
      assert.deepEqual(output.read(capacity),{frames:capacity,pcm:expected})
    } finally { output.close() }
  }
})

test('two corrected bursts fit above target and a blocked output releases gameplay on time', () => {
  const fps = 16777216 / 280896
  for (const [sampleRate,fill,target,burst,room,stallMs] of [
    [65536,3276,4914,1130,11467,250], [131072,6553,9829,2227,6553,150]
  ]) {
    const output = stereoOutput('offline',loadCandidateAudio)
    let time = 0, available = burst
    output.room = () => available
    const player = {describe:()=>({sampleRate,fps}),resetAudio(){}}
    const audio = gameAudio(player,{output,now:()=>time})
    try {
      assert.deepEqual(stereoBudget(sampleRate,fps,output.capacity),{fill,target,burst,room,stallMs})
      assert.ok(room >= 2*burst)
      audio.pause(false)
      assert.ok(audio.canStep())
      available--
      assert.equal(audio.canStep(),false)
      time = stallMs - 1
      assert.equal(audio.canStep(),false)
      time++
      assert.ok(audio.canStep() && audio.status().failed)
      assert.ok(audio.action('mute').running)
      audio.write(new Int16Array(2*burst))
      assert.equal(output.metrics().depth,burst)
      audio.write(new Int16Array(2*burst+2))
      assert.ok(audio.status().failed)
      assert.equal(output.metrics().depth,0)
    } finally { audio.close() }
  }
  assert.throws(()=>stereoBudget(131072,fps,8192), /two bursts/)
  assert.throws(()=>gameAudio({describe:()=>({sampleRate:131072,fps:30})},
    {output:{capacity:16384}}), /two bursts/)
})

for (const bind of [loadSound, loadCandidateAudio]) test(
  bind.name + ' applies volume and 4× to both channels and forgets stale groups', () => {
  const output = stereoOutput('offline', bind)
  const audio = gameAudio(audioPlayer, {output})
  const pairs = new Int16Array(3000)
  for (let i = 0; i < pairs.length; i += 2) { pairs[i] = 1000; pairs[i + 1] = -500 }
  function prefill() {
    // Three 500-frame submissions at 30 kHz and 60 fps.
    for (let i=0; i<pairs.length; i+=1000) audio.write(pairs.subarray(i,i+1000))
  }
  try {
    assert.equal(audio.status().volume, 60)
    audio.pause(false)
    prefill()
    assert.deepEqual([...output.read(1).pcm], bind === loadSound ? [600, -300] : [28, -14])
    assert.equal(audio.action('mute').muted, true)
    assert.equal(audio.status().metrics.depth, 0)
    assert.deepEqual([...output.read(1).pcm], [0, 0])
    assert.equal(audio.action('mute').effectiveVolume, 60)
    for (let i = 0; i < 6; ++i) audio.action('louder')
    assert.equal(audio.status().volume, 100)
    audio.speed(4)
    audio.write(Int16Array.of(4, -8, 12, -16))
    audio.write(Int16Array.of(20, -24, 28, -32))
    for (let i = 0; i < 4; ++i) prefill()
    assert.deepEqual([...output.read(1).pcm], bind === loadSound ? [16, -20] : [1, -1])
    audio.write(pairs.subarray(0, 6))
    audio.speed(1)
    audio.speed(4)
    audio.speed(1)
    assert.equal(audio.status().metrics.depth, 0)
    prefill()
    assert.deepEqual([...output.read(1).pcm], bind === loadSound ? [1000, -500] : [84, -42])
    for (let i = 0; i < 11; ++i) audio.action('quieter')
    assert.equal(audio.status().volume, 0)
    assert.equal(audio.action('mute').effectiveVolume, 10)
    audio.pause(true)
    prefill()
    assert.equal(audio.status().metrics.depth, 0)
    assert.equal(audio.status().metrics.underruns, 0)
  } finally { audio.close() }
})

test('device failure and stalled callbacks fall back to silence until a deliberate M retry', () => {
  let time = 0, online = false, room = 1000, attempts = 0
  const levels = []
  const output = {capacity:8192, start(rate, level, speed) {
    attempts++
    levels.push([rate, level, speed])
    return online
  }, stop() {}, metrics() {}, close() {}, room: () => room, write: () => online, gain: () => online}
  const audio = gameAudio(audioPlayer, {output, now: () => time})
  audio.pause(false)
  assert.equal(audio.canStep(), true)
  assert.match(audio.status().message, /Audio off .* M Retry/)
  online = true
  for (let i = 0; i < 100; ++i) assert.equal(audio.canStep(), true)
  assert.equal(attempts, 1)
  assert.equal(audio.action('mute').effectiveVolume, 60)
  room = 0
  assert.equal(audio.canStep(), false)
  time = 300
  assert.equal(audio.canStep(), true)
  assert.equal(audio.status().failed, true)
  room = 1000
  assert.equal(audio.action('mute').failed, false)
  online = false
  audio.write(new Int16Array(2))
  assert.equal(audio.status().failed, true)
  online = true
  assert.equal(audio.action('mute').effectiveVolume, 60)
  assert.deepEqual(levels, Array(4).fill([30000, 60, 1]))
  audio.close()
})

test('last-good recovery preserves stored gain and keeps edits temporary', t => {
  const {dir} = storageFixture(t)
  const saved = openSettings({root: dir})
  saved.edit('user', 'volume', 70)
  const path = join(dir, 'config.json')
  writeFileSync(path, '{broken')
  const settings = openSettings({root: dir})
  assert.throws(() => gameAudio(audioPlayer, {settings}), /fallback/)
  settings.choose('last-good')
  const audio = gameAudio(audioPlayer, {settings, scope: 'user'})
  assert.equal(audio.status().volume, 70)
  assert.equal(audio.action('quieter').volume, 60)
  assert.equal(audio.status().temporary, true)
  assert.equal(readFileSync(path, 'utf8'), '{broken')
  audio.close()
})

// This original ARM loop writes r1 to SOUNDBIAS every few cycles. Change
// that register in a v11 snapshot so the first write after restore changes
// rate before the next 1024-cycle block reaches the converter.
for (const [from, to, freshPairs] of [[0, 1, 1095], [3, 0, 1096]]) {
  test('a mid-block rate change retains only fresh stereo, resolution ' + from + ' to ' + to, async () => {
    const {testRom} = await import('../../src/diagnostics/test-rom.mjs')
    const {sealSnapshot} = await import('../../src/systems/mgba/compat.mjs')
    const rom = testRom()
    const loop = [0xe3a00301, 0xe59f1004, 0xe1c018b8, 0xeafffffd, 0x200 | (from << 14)]
    loop.forEach((word, i) => rom.writeUInt32LE(word, 0xc0 + i * 4))
    const game = mgba.open(rom)
    try {
      game.step()
      game.step()
      const snapshot = game.capture()
      const state = snapshot.payloads.state
      assert.equal(state.readUInt16LE(0x488) >>> 14, from)
      assert.equal(state[0x1e4] & 15, from === 3 ? 5 : 0)
      state.writeUInt32LE(0x200 | (to << 14), 0x24)
      for (let i = 0; i < 16; ++i) {
        state.writeInt16LE(22000 + i, 0x390 + i * 4)
        state.writeInt16LE(-17000 - i, 0x392 + i * 4)
      }
      game.restore(sealSnapshot(snapshot))
      const {samples} = game.step()
      assert.equal(game.capture().payloads.state.readUInt16LE(0x488) >>> 14, to)
      assert.equal(samples.some(value => value !== 0), false)
      assert.equal(samples.length, freshPairs * 2)
    } finally { game.close() }
  })
}

test('endurance fixture produces a short stereo marker followed by silence', async () => {
  const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
  const game = await openDiagnosticGame(audioRom({onsetOnly: true}))
  try {
    let distinct = false
    for (let n = 0; n < 125; ++n) {
      const {samples} = game.step()
      assert.ok(samples.length)
      for (let i = 0; i < samples.length; i += 2) {
        if (samples[i] > 100 && samples[i + 1] > 100 && samples[i] !== samples[i + 1]) distinct = true
      }
      if (n >= 30) assert.ok(samples.every(value => !value))
    }
    assert.ok(distinct)
  } finally { game.close() }
})

for (const {bind,open:openGame} of paths)
for (const change of ['speed', 'mute', 'pause', 'device', 'during step', 'retry', 'detach', 'restore']) {
  test(bind.name + ' ' + change + ' discards queued, partial and hardware markers on both channels', async () => {
    const {audioRom} = await import('../../tools/checks/audio-fixture.mjs')
    const {sealSnapshot} = await import('../../src/systems/mgba/compat.mjs')
    const game = await openGame(audioRom({onsetOnly: true}))
    let audio, output, changed = false, available = true, resets = 0
    function open() {
      output = stereoOutput('offline', bind)
      const start = output.start
      output.changed = () => changed
      output.start = (...args) => {
        changed = false
        return available && start(...args)
      }
      audio = gameAudio({describe: () => game.describe(), resetAudio() {
        ++resets
        game.resetAudio()
      }}, {output, preferences: {volume: 100}})
      audio.pause(false)
    }
    try {
      game.step()
      game.step()
      const clean = game.capture()
      game.restore(clean)
      const reference = game.step().samples.slice(4)
      reference.set(reference.subarray(2, 4))
      const state = Buffer.from(clean.payloads.state)
      assert.equal(state.readUInt16LE(0x488) >>> 14, 0) // 32,768 Hz
      assert.equal(state[0x1e4] & 15, 0)
      state[0x1e4] |= 1
      state.writeInt16LE(27001, 0x390)
      state.writeInt16LE(-18003, 0x392)
      const marked = sealSnapshot({...clean, payloads: {...clean.payloads, state}})
      game.restore(marked)
      open()
      audio.speed(4)
      // One queued pair and three quarters of the next group.
      const old = Int16Array.from({length: 14}, (_, i) => i % 2 ? -21400 : 14100)
      audio.write(old)
      assert.equal(audio.status().metrics.depth, 1)
      const before = game.capture()
      assert.equal(before.payloads.state[0x1e4] & 15, 1)
      const previous = resets
      switch (change) {
        case 'speed': audio.speed(1); break
        case 'mute': audio.action('mute'); audio.action('mute'); break
        case 'pause': audio.pause(true); audio.pause(false); break
        case 'device': changed = true; assert.ok(audio.canStep()); break
        case 'during step': changed = true; audio.write(old); break
        case 'retry':
          available = false
          changed = true
          assert.ok(audio.canStep())
          assert.match(audio.status().message, /M Retry/)
          assert.ok(audio.canStep())
          available = true
          assert.equal(audio.action('mute').effectiveVolume, 100)
          break
        case 'detach':
          audio.close()
          game.restore(before)
          open()
          break
        case 'restore':
          audio.pause(true)
          game.restore(before)
          audio.pause(false)
          break
      }
      assert.ok(resets > previous, 'transition must reset upstream before any fresh samples')
      assert.ok(audio.canStep())
      assert.equal(audio.status().metrics.depth, 0)
      assert.deepEqual([...output.read(1).pcm], [0, 0])
      assert.deepEqual(game.capture(), before)
      const fresh = game.step().samples
      assert.deepEqual(fresh, reference)
      // The first complete output pair must be exact, even at 4x.
      const factor = audio.status().speed
      const marker = new Int16Array(2 * factor)
      for (let i = 0; i < marker.length; i += 2) marker.set([-1568, 3724], i)
      audio.write(marker)
      for (let i = 0; i < factor * 3; ++i) audio.write(new Int16Array(2 * 1092))
      const {frames, pcm} = output.read(3277)
      assert.equal(frames, 3277)
      assert.deepEqual([...pcm.subarray(0, 2)], bind === loadSound ? [-1568, 3724] : [-131, 313])
      assert.ok(pcm.subarray(2).every(n => n === 0))
      assert.equal(audio.status().metrics.underruns + audio.status().metrics.drops, 0)
    } finally { audio?.close(); game.close() }
  })
}
