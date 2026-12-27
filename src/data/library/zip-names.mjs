import {isUtf8} from 'node:buffer'
import {extname} from 'node:path'
import {crc32} from 'node:zlib'
import {checksum} from '../../contracts/records.mjs'
import {registry as defaultRegistry} from '../../systems/registry.mjs'
import {zipDirectory} from './zip-directory.mjs'

// CP437 agrees with ASCII below 0x80. Node's TextDecoder omits this legacy page.
const high = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'
const invalid = () => { throw Object.assign(Error('Unsafe or conflicting ZIP names.'), {code: 'EZIP'}) }

function decode(raw, strict) {
  if (isUtf8(raw)) return raw.toString('utf8')
  if (strict) invalid()
  return raw.toString('latin1').replace(/[\x80-\xff]/g, ch => high[ch.charCodeAt(0) - 128])
}

function normalize(text, directory) {
  if (text.includes('\0')) invalid()
  const path = text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '')
    .replaceAll('\\', '/').normalize('NFC')
  if (path.startsWith('/') || directory !== path.endsWith('/')) invalid()
  const parts = path.split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..') || /^[a-z]:/i.test(parts[0]) ||
      (!directory && (path.endsWith('/.') || /\.zip$/i.test(path)))) invalid()
  return parts.join('/')
}

function alternate(source, field, raw, directory) {
  if (!field) return
  const bytes = source.read(field.offset, field.length)
  if (bytes[0] !== 1) return
  if (bytes.length < 6) invalid()
  const name = normalize(decode(bytes.subarray(5), true), directory)
  if (bytes.readUInt32LE(1) === crc32(raw)) return name
}

function metadata(path) {
  const parts = path.split('/')
  return parts.includes('__MACOSX') || parts.at(-1).startsWith('._')
}

// The central index is the selection key. Do not retain an archive's worth
// of arbitrary metadata or backing strings just to draw the picker.
function label(path) {
  if (Buffer.byteLength(path) <= 512) return path
  // Preserve the extension and the end of the title. Never split a code
  // point at the catalog's 512-byte boundary.
  const bytes = Buffer.from(path)
  let start = bytes.length - 509
  while ((bytes[start] & 0xc0) === 0x80) start++
  return '…' + bytes.toString('utf8', start)
}

export function zipCandidates(source, {registry = defaultRegistry, system} = {}) {
  const selected = system === undefined ? undefined : registry.profile(system)
  const seen = new Set()
  const candidates = []
  for (const [index, entry] of zipDirectory(source).entries()) {
    const raw = source.read(entry.nameOffset, entry.nameLength)
    const original = normalize(decode(raw, entry.flags & 0x800), entry.directory)
    const central = alternate(source, entry.unicode, raw, entry.directory)
    const local = alternate(source, entry.localUnicode, raw, entry.directory)
    if (central && local && central !== local) invalid()
    const path = central ?? local ?? original
    for (const name of new Set([original, path])) {
      const fingerprint = checksum(name)
      if (seen.has(fingerprint)) invalid()
      seen.add(fingerprint)
    }
    if (entry.directory || metadata(original) || metadata(path)) continue
    const profile = registry.forExtension(extname(path))?.profile
    if (!profile || (selected && selected !== profile)) continue
    candidates.push({index, name: label(path), system: profile.id, entry})
  }
  return candidates
}
