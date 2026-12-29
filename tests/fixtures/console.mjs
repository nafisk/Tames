// An in-memory test system. It is never registered as a playable console.
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {readPrivate, syncDirectory, writeNew} from '../../src/data/files.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {frameStream} from '../../src/runtime/frame.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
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

export function testConsole() {
  const stats = {opens: 0, closes: 0, steps: 0, serializationAttempts: 0, audioResets: 0}
  const {width, height, fps, sampleRate, channels} = simulated
  const stride = width + 5
  function unsupported() {
    stats.serializationAttempts++
    throw Error('Unexpected serialization of the simulated console')
  }
  function open(bytes) {
    const memory = memoryCartridge.equals(bytes)
    if (!memory && !cartridge.equals(bytes)) throw Error('Invalid test cartridge')
    stats.opens++
    const frames = frameStream()
    const raw = new Uint32Array(stride * height)
    let n = 0, aspect = simulated.aspect
    return {
      describe: () => ({width, height, aspect, fps, sampleRate, channels, build,
        memory: memory ? 'sram' : 'none', clock: false, maxStateBytes: 0}),
      ...(memory && {
        readMemory() { return Buffer.from([n]) },
        async flushMemory({dir, assertHeld}) {
          await setImmediate()
          assertHeld()
          const path = join(dir, 'memory.srm'), bytes = this.readMemory()
          writeNew(path, bytes)
          syncDirectory(dir)
          return readPrivate(path, bytes.length).equals(bytes)
        }
      }),
      capture: unsupported, restore: unsupported,
      step(buttons) {
        ++n
        stats.steps++
        const bits = (buttons.has('jump') ? 1 : 0) | (buttons.has('duck') ? 2 : 0) |
          (buttons.has('dash') ? 4 : 0)
        const phase = (n - 1) % 6
        const repeat = phase === 0 || phase === 2 || phase === 3
        aspect = phase < 3 ? 4 / 3 : 16 / 9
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
        return {...frame, samples, number: n, buttons: bits}
      },
      reset() { n = 0; aspect = simulated.aspect; frames.reset() },
      resetAudio() { stats.audioResets++ },
      close() { stats.closes++; frames.reset() }
    }
  }
  return {adapter: adapterFor(simulated, {open}), stats}
}
