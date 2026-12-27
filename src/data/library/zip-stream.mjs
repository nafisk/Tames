import {Writable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {setImmediate} from 'node:timers/promises'
import {crc32, createInflateRaw} from 'node:zlib'
import {registry as defaultRegistry} from '../../systems/registry.mjs'
import {zipCandidates} from './zip-names.mjs'

const blockSize = 64 * 1024
const damaged = () => Object.assign(Error('Damaged or oversized game in ZIP archive.'), {code: 'EZIP'})

async function* payload(source, entry, signal) {
  for (let at = entry.start; at < entry.end; at += blockSize) {
    signal?.throwIfAborted()
    yield source.read(at, Math.min(blockSize, entry.end - at))
    // Stored members can otherwise run to completion without yielding to input.
    if ((at - entry.start) % (16 * blockSize) === 0) await setImmediate()
  }
}

async function expand(source, entry, signal) {
  const rom = Buffer.alloc(entry.size)
  let offset = 0
  const sink = new Writable({
    write(bytes, encoding, done) {
      if (bytes.length > rom.length - offset) return done(damaged())
      offset += bytes.copy(rom, offset)
      done()
    }
  })
  const blocks = payload(source, entry, signal)
  if (entry.method === 8) {
    const inflate = createInflateRaw({rejectGarbageAfterEnd: true})
    try {
      await pipeline(blocks, inflate, sink, {signal})
    } catch (error) {
      if (['Z_BUF_ERROR', 'Z_DATA_ERROR', 'Z_NEED_DICT', 'ERR_TRAILING_JUNK_AFTER_STREAM_END'].includes(error.code))
        throw damaged()
      throw error
    }
    if (inflate.bytesWritten !== entry.compressed) throw damaged()
  } else {
    await pipeline(blocks, sink, {signal})
  }
  if (offset !== entry.size || crc32(rom) !== entry.crc) throw damaged()
  return rom
}

// Re-select on the verified descriptor. Never take offsets or limits from
// a picker row, a displayed name or a previous inspection.
export async function readZipGame(source, index, {registry = defaultRegistry, system, signal} = {}) {
  signal?.throwIfAborted()
  const match = zipCandidates(source, {registry, system}).find(item => item.index === index)
  if (!match) throw Object.assign(Error('Choose a game in the archive.'), {code: 'EZIP'})
  const profile = registry.profile(match.system)
  const {entry, name} = match
  if (entry.size < profile.minBytes || entry.size > profile.maxBytes) throw damaged()
  const rom = await expand(source, entry, signal)
  signal?.throwIfAborted()
  return {name, game: profile.identify(rom), rom}
}
