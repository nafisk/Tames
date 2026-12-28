import {crc32} from 'node:zlib'
import {fields, saveProfile} from '../../contracts/records.mjs'
import {sealSnapshot, verifySnapshot} from '../../contracts/snapshot.mjs'
import {verifyAv} from '../adapter.mjs'
import {candidateErrors} from './candidate.mjs'
import {gbBuild, verifyGbBuild} from './compat.mjs'
import {retroPad} from './mgba-input.mjs'

function failure(status) {
  const error = status === -14 ? {message: 'Unexpected Game Boy model or border.', code: 'EMODEL'}
    : candidateErrors[-status]
  return Object.assign(Error(error?.message ?? 'The GB bridge rejected this operation.'),
    {code: error?.code ?? 'EBRIDGE', status})
}

export function loadedGbBuild(core) {
  const bytes = Buffer.alloc(1024)
  const n = core.gb_build(bytes, bytes.length)
  if (!Number.isSafeInteger(n) || n < 1 || n >= bytes.length) throw Error('Invalid GB build report.')
  return verifyGbBuild(JSON.parse(bytes.toString('utf8', 0, n)))
}

export function openGb(bind, profile, rom) {
  const model = profile.id === 'gb' && profile.model === 'dmg' ? 0
    : profile.id === 'gbc' && profile.model === 'cgb' ? 0x80 : -1
  if (model < 0) throw failure(-14)
  const game = profile.identify(rom)
  // Do not offer a checkpoint that drops the cartridge's battery or clock.
  if (rom[0x147] !== 0 || rom[0x149] !== 0) throw failure(-12)
  const cartridge = Buffer.from(rom)
  const romCrc = crc32(cartridge)
  const {maxima} = saveProfile(game.system, gbBuild)
  const screen = Buffer.alloc(maxima.frame)
  const pixels = new Uint32Array(screen.buffer, screen.byteOffset, screen.length / 4)
  const {functions: core, lib} = bind()
  let acquired = false, closed = false, haveFrame = false

  function live() {
    if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
  }
  function close() {
    if (closed) return
    closed = true
    try { if (acquired) core.gb_close() }
    finally { lib.close() }
  }
  function av() {
    if (core.gb_model() !== model) throw failure(-14)
    return verifyAv(profile, {width: core.gb_width(), height: core.gb_height(),
      aspect: core.gb_aspect(), fps: core.gb_fps(), sampleRate: core.gb_sample_rate(), channels: 2})
  }
  function acquire() {
    const status = core.gb_open(cartridge, cartridge.length, model)
    if (status !== 1) throw failure(status)
    acquired = true
    haveFrame = false
    if (core.gb_state_size() !== maxima.state) throw Error('Unexpected GB state size.')
    av()
  }
  function checkState(state) {
    const data = Buffer.from(state.buffer, state.byteOffset, state.length)
    if (data.length !== maxima.state || data.readUInt32LE() !== 0x00400003 ||
        data.readUInt32LE(4) !== romCrc || data[8] !== model)
      throw Object.assign(Error('Wrong GB checkpoint version, game or model.'), {code: 'EIDENTITY'})
  }
  function picture(duplicate, samples) {
    const {width, height, aspect} = av()
    for (let i = 3; i < screen.length; i += 4)
      if (screen[i] !== 255) throw failure(-8)
    haveFrame = true
    return {pixels: pixels.slice(), width, height, aspect, duplicate, samples}
  }

  try {
    const build = loadedGbBuild(core)
    acquire()
    return {
      close,
      describe() {
        live()
        return {...av(), build, memory: 'none', clock: false, maxStateBytes: maxima.state}
      },
      step(buttons) {
        live()
        const mask = retroPad(buttons)
        const audio = Buffer.alloc(4096 * 4)
        try {
          const count = core.gb_step(mask, screen, screen.length, audio, audio.length)
          if (count < 0) throw failure(count)
          if (!Number.isSafeInteger(count) || count > audio.length / 4) throw failure(-10)
          const status = core.gb_frame_status()
          if (status === 0) throw failure(-11)
          if (status === 2 && !haveFrame) throw failure(-9)
          if (status !== 1 && status !== 2) throw failure(-8)
          return picture(status === 2, new Int16Array(audio.buffer, audio.byteOffset, count * 2))
        } catch (error) {
          close()
          throw error
        }
      },
      resetAudio() {
        live()
        if (core.gb_reset_audio() !== 1) throw failure(-7)
      },
      reset() {
        live()
        haveFrame = false
        screen.fill(0)
        if (core.gb_reset() !== 1) throw failure(-7)
        av()
      },
      capture() {
        live()
        if (!haveFrame || core.gb_frame_status() < 1) throw failure(-11)
        const {width, height} = av()
        const state = Buffer.alloc(maxima.state)
        if (core.gb_save(state, state.length) !== 1) throw Error('Could not capture GB state.')
        checkState(state)
        return sealSnapshot({game, build, width, height, format: 'xrgb8888-le',
          cartridge: 'none', clock: 'none', payloads: {state, frame: Buffer.from(screen)}})
      },
      restore(snapshot) {
        live()
        try {
          verifySnapshot(snapshot, game, this.describe())
          fields(snapshot.hashes, Object.keys(snapshot.payloads))
          const {state, frame} = snapshot.payloads
          checkState(state)
          for (let i = 3; i < frame.length; i += 4)
            if (frame[i] !== 255) throw failure(-8)
          core.gb_close()
          acquired = false
          acquire()
          if (core.gb_restore(Buffer.from(state), state.length, frame, frame.length) !== 1 ||
              core.gb_frame_status() !== 2) throw Error('Could not restore GB checkpoint.')
          screen.fill(0)
          if (core.gb_read_frame(screen, screen.length) !== 1 || !screen.equals(frame)) throw failure(-8)
          return picture(false, new Int16Array())
        } catch (error) {
          close()
          throw error
        }
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
