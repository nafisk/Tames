// Test-only system. The default adapter never serializes.
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {readPrivate, syncDirectory, writeNew} from '../../src/data/files.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {frameStream} from '../../src/runtime/frame.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {readCartridge} from '../../src/systems/identity.mjs'
import {createRegistry, gbaDescriptor as currentGba} from '../../src/systems/registry.mjs'
import {gbaDescriptor} from './mgba.mjs'
import {checksum} from '../../src/contracts/records.mjs'

const cartridge = Buffer.from('tames test console 1')
const memoryCartridge = Buffer.from('tames test console with SRAM')
const build = Object.freeze({adapter: 'simulated', revision: '1', abi: 1, serialization: 1,
  patch: checksum('test console'), options: checksum('default')})

export const simulated = systemProfile({
  id: 'simulated', name: 'Simulated console', extension: '.sim', firmware: 'none',
  width: 320, height: 240, aspect: 4 / 3, fps: 60, sampleRate: 30000, channels: 2,
  bindings: {jump: 'j', duck: 'k', dash: 'l'}, memory: ['none', 'sram'], clock: 'none',
  probe(path) {
    const rom = path === 'fixture.sim' ? cartridge : path === 'memory.sim' ? memoryCartridge : null
    if (!rom) throw Error('Unknown test cartridge')
    return {rom: Buffer.from(rom), identity: {system: 'simulated', digest: checksum(rom)}}
  }
})

export const testRegistry = createRegistry([gbaDescriptor, {
  profile: simulated, factory: simulated.id, bridge: null, builds: [build]
}])

const savingProfile = systemProfile({...simulated, memory:['sram'], modes:[simulated],
  minBytes:memoryCartridge.length, maxBytes:memoryCartridge.length,
  validate(rom) {
    if (!memoryCartridge.equals(rom)) throw Error('Invalid test cartridge')
  },
  probe(path, options) {
    return readCartridge(path, savingProfile, 'the test fixture', options)
  },
  save:{
    stateBase:1, stateBytes:() => 1, clockFormat:'none', maxima:{state:1,battery:1,clock:0},
    memorySizes:{sram:[1]}, portable:() => false, accepts:b => b.adapter === build.adapter,
    layout(kind, clock, size) {
      if (kind !== 'sram' || clock !== 'none' || size !== 1) throw Error('Bad cartridge.')
      return 1
    }
  }
})

export const savingRegistry = createRegistry([
  {profile:savingProfile, factory:simulated.id, bridge:null, builds:[build]}, currentGba
])

export function testConsole({save = false} = {}) {
  const profile = save ? savingProfile : simulated
  const stats = {opens: 0, closes: 0, steps: 0, serializationAttempts: 0, audioResets: 0}
  const {width, height, fps, sampleRate, channels} = simulated
  const stride = width + 5
  function unsupported() {
    stats.serializationAttempts++
    throw Error('Unexpected serialization of the simulated console')
  }
  function open(bytes) {
    const game = save && profile.identify(bytes)
    const memory = memoryCartridge.equals(bytes)
    if (!memory && !cartridge.equals(bytes)) throw Error('Invalid test cartridge')
    stats.opens++
    const frames = frameStream()
    const raw = new Uint32Array(stride * height)
    let n = 0, aspect = simulated.aspect, lastButtons = 0
    return {
      describe: () => ({width, height, aspect, fps, sampleRate, channels, build,
        memory: memory ? 'sram' : 'none', clock: false, maxStateBytes: save ? 1 : 0}),
      ...(memory && {
        readMemory() { return Buffer.of(save ? lastButtons : n) },
        async flushMemory({dir, assertHeld}) {
          await setImmediate()
          assertHeld()
          const path = join(dir, 'memory.srm'), bytes = this.readMemory()
          writeNew(path, bytes)
          syncDirectory(dir)
          return readPrivate(path, bytes.length).equals(bytes)
        }
      }),
      capture: save ? () => ({game, build, format:'xrgb8888-le', cartridge:'sram', clock:'none',
        payloads:{state:Buffer.of(n), battery:Buffer.of(lastButtons)}}) : unsupported,
      restore: save ? ({payloads}) => {
        n = payloads.state[0]
        lastButtons = payloads.battery[0]
      } : unsupported,
      step(buttons) {
        n = save ? (n + 1) & 255 : n + 1
        stats.steps++
        const bits = (buttons.has('jump') ? 1 : 0) | (buttons.has('duck') ? 2 : 0) |
          (buttons.has('dash') ? 4 : 0)
        const phase = (n - 1) % 6
        const repeat = !save && (phase === 0 || phase === 2 || phase === 3)
        aspect = save || phase < 3 ? 4 / 3 : 16 / 9
        lastButtons = bits
        if (!repeat) {
          // Encode the frame, input and row position in the visible colors.
          raw.fill(0xdeadbeef)
          for (let y = 0; y < height; ++y)
            for (let x = 0; x < width; ++x)
              raw[y * stride + x] = ((n & 255) << 16) | (((x + bits) & 255) << 8) | y
        }
        const frame = frames.push({width, height, aspect, pixels: repeat ? null : raw, stride})
        raw.fill(0xbad0bad0) // Reuse immediately, including after a duplicate.
        const samples = new Int16Array(sampleRate / fps * channels)
        for (let i = 0; i < samples.length / 2; ++i) {
          samples[2 * i] = (n & 255) * 100 + i
          samples[2 * i + 1] = -((bits + 1) * 1000 + i)
        }
        return {...frame, ...(save && {fps, sampleRate, channels}), samples, number: n, buttons: bits}
      },
      reset() { n = lastButtons = 0; aspect = simulated.aspect; frames.reset() },
      resetAudio() { stats.audioResets++ },
      close() { stats.closes++; frames.reset() }
    }
  }
  return {adapter: adapterFor(profile, {open}), stats}
}

if (import.meta.main) {
  const {isMainThread, parentPort, workerData, Worker} = await import('node:worker_threads')
  if (isMainThread) {
    const {runChild} = await import('../../src/runtime/child.mjs')
    const {adapter, stats} = testConsole({save:true})
    runChild(savingRegistry, () => ({...adapter, probeBuild:() => ({build})}), undefined, () => stats,
      workerData => new Worker(new URL(import.meta.url), {workerData}))
  } else {
    const {runStorageWorkerV2} = await import('../../src/data/storage/worker.mjs')
    const {openCurrentWriter:openWriter} = await import('../../src/data/upgrade/replay.mjs')
    const {prepareLaunchV2} = await import('../../src/data/launch.mjs')
    await runStorageWorkerV2(parentPort, workerData, savingRegistry, {openWriter, prepareLaunchV2})
  }
}
