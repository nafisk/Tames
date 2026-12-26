import {inflateRawSync} from 'node:zlib'
import {checksum} from '../src/data/storage/schema.mjs'
import {validateGba} from '../src/systems/identity.mjs'
import {starterData} from './bundle.mjs'

const cache = new Map()

function materialize(meta) {
  let rom = cache.get(meta.id)
  if (!rom) {
    rom = inflateRawSync(Buffer.from(meta.packed, 'base64'), {maxOutputLength: meta.bytes})
    if (rom.length !== meta.bytes || checksum(rom) !== meta.digest)
      throw Error('Starter game integrity mismatch: ' + meta.id)
    validateGba(rom)
    cache.set(meta.id, rom)
  }
  return rom
}

export const starters = Object.freeze(starterData.map(meta => Object.freeze({
  id: meta.id,
  system: 'gba',
  title: meta.title,
  subtitle: meta.subtitle,
  version: meta.version,
  code: meta.code,
  digest: meta.digest,
  coverArt: meta.coverArt,
  credits: meta.credits,
  game: Object.freeze({system: 'gba', digest: meta.digest}),
  key: 'gba/' + meta.digest,
  rom: () => Buffer.from(materialize(meta))
})))

const byDigest = new Map(starters.map(item => [item.system + '/' + item.digest, item]))
const byId = new Map(starters.map(item => [item.id, item]))

export function starterForGame(game) {
  return game ? byDigest.get(game.system + '/' + game.digest) ?? null : null
}

export function starterById(id) {
  return byId.get(id) ?? null
}

export function startersForSystem(system = 'gba') {
  return starters.filter(item => item.system === system)
}
