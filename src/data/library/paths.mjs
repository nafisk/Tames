import {extname, isAbsolute} from 'node:path'

const unsupported = Object.freeze({kind: 'error',
  message: 'Unsupported command. Use cd <folder>, ls, or enter a file path.'})
const missing = Object.freeze({kind: 'error', message: 'Path not found.'})

function escaped(text, index) {
  let start = index
  while (text[start - 1] === '\\') start--
  return (index - start) % 2 === 1
}

function trimPrompt(text) {
  let start = 0, end = text.length
  while (text[start] === ' ') start++
  while (end > start && text[end - 1] === ' ') end--
  // Only the first space in the final run can have a backslash before it.
  return text.slice(start, end < text.length && escaped(text, end) ? end + 1 : end)
}

const finderCharacter = /[ \\'"#&$;()|<>!?*\[\]{}~`^]/g
const finderEscape = new RegExp('\\\\(' + finderCharacter.source + ')', 'g')

function decode(text) {
  if (text[0] === '"' || text[0] === "'") {
    if (text.length < 2 || text.at(-1) !== text[0] || escaped(text, text.length - 1)) return
    text = text.slice(1, -1)
  }
  // One pass over Finder escapes. Keep other backslashes in the filename.
  return text.replace(finderEscape, '$1')
}

export function safeText(text) {
  return typeof text === 'string' && text.isWellFormed() &&
    !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text)
}

function prompt(input, directory, home) {
  if (!isAbsolute(directory) || !isAbsolute(home)) throw TypeError('Expected absolute browser paths.')
  if (!safeText(input)) return
  const line = trimPrompt(input)
  const cd = /^cd(?: |$)/.test(line)
  const operand = cd ? line.slice(2).replace(/^ +/, '') : line
  const name = decode(operand)
  if (name !== undefined) return {line, cd, operand, name}
}

// Keep trailing slashes and inner ".." for the filesystem. Resolving them
// lexically could skip a missing component or cross a link incorrectly.
function under(directory, name) {
  return directory.endsWith('/') ? directory + name : directory + '/' + name
}

function absolute(name, directory, home) {
  return name === '~' ? home : name.startsWith('~/') ? under(home, name.slice(2))
    : isAbsolute(name) ? name : under(directory, name)
}

async function lookup(read, path) {
  try {
    return await read(path)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && error?.code !== 'ENAMETOOLONG') throw error
  }
}

function localPath(name, directory, home) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) {
    // Decode local file links once, preserving '..' for filesystem lookup.
    const local = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(name)
    const invalid = {kind:'error', message:'Paste a local file path or file:/// link.'}
    if (!local || /%2f/i.test(name)) return invalid
    try { name = decodeURIComponent(local[1]) } catch { return invalid }
    if (!safeText(name)) return invalid
  }
  if (!name) return unsupported
  return {kind:'path', path:absolute(name, directory, home), name}
}

// Add accepts a literal filename only. Inspection checks the final component
// without following links or turning a directory into a listing.
export function parseFilePath(input, directory, home) {
  const invalid = {kind:'error',message:'Enter one file path with matching quotes.'}
  if (!safeText(input)) return invalid
  let text = trimPrompt(input)
  // A shell-quoted drop can close a single quote, escape an apostrophe
  // and reopen the quote. Decode only this literal form, never a command.
  if (text.startsWith("'")) text = text.replaceAll("'\\''","\\'")
  if (/^(['"]).*\1 +['"]/.test(text)) return invalid
  const name = decode(text)
  if (!name) return invalid
  return localPath(name, directory, home)
}

// The caller supplies absolute browser locations, accepted extensions and
// a metadata lookup. An intent never changes the browser or opens a game.
export async function parsePathPrompt(input, {directory, home, extensions, stat}) {
  const parsed = prompt(input, directory, home)
  if (!parsed) return unsupported
  const {line, cd} = parsed
  if (line === 'ls') return {kind: 'ls', path: directory}
  const resolved = localPath(line === 'cd' ? '~' : parsed.name, directory, home)
  if (resolved.kind === 'error') return resolved
  const {name, path} = resolved
  const info = await lookup(stat, path)
  if (info?.isDirectory()) return {kind: 'cd', path}
  if (cd) return missing
  if (info) return {kind: 'path', path}

  // A missing bare word is ambiguous. Ask the filesystem about its first
  // component only when neither the spelling nor the suffix settles it.
  const first = name.split('/', 1)[0]
  const suffix = extname(name).toLowerCase()
  if (isAbsolute(name) || first === '~' || first === '.' || first === '..' ||
      (suffix && extensions.some(ext => ext.toLowerCase() === suffix))) return missing
  if (first !== name && await lookup(stat, under(directory, first))) return missing
  return unsupported
}

const fold = text => text.normalize().toUpperCase()
const graphemes = new Intl.Segmenter('en', {granularity: 'grapheme'})

// Folded offsets need not be offsets in the original directory entry.
function commonPrefix(name, key) {
  if (key.startsWith(fold(name))) return name
  let prefix = ''
  for (const {segment} of graphemes.segment(name)) {
    if (!key.startsWith(fold(prefix + segment))) break
    prefix += segment
  }
  return prefix
}

export function encodePath(name, operand = '') {
  // A literal completion must survive Enter, including command-like names.
  const quote = /^['"]/.test(operand) ? operand[0] : ''
  if (!quote && operand.includes('\\')) return name.replace(finderCharacter, '\\$&')
  const literal = name.replaceAll('\\', '\\\\')
  if (quote) return quote + literal.replaceAll(quote, '\\' + quote) + quote
  return /^(?:cd(?: |$)|ls$|['" ])| $/.test(name) ? '"' + literal + '"' : literal
}

// Tab only lists the parent of the final component. The caller owns navigation.
export async function completePathPrompt(input, {directory, home, list}) {
  const parsed = prompt(input, directory, home)
  if (!parsed) return input
  const {line, cd, operand, name} = parsed
  if (line === 'ls' || (line === 'cd' && !input.endsWith(' '))) return input
  const command = cd ? 'cd ' : ''
  if (name === '~') return command + encodePath('~/', operand)

  const slash = name.lastIndexOf('/')
  const parent = slash < 0 ? directory : absolute(name.slice(0, slash) || '/', directory, home)
  const needle = fold(name.slice(slash + 1))
  const entries = await lookup(list, parent)
  let match
  for (const entry of entries ?? []) {
    const candidate = entry.name
    if ((cd && !entry.directory) || !safeText(candidate) || !candidate ||
        candidate.includes('/') || candidate === '.' || candidate === '..') continue
    const key = fold(candidate)
    if (!key.startsWith(needle)) continue
    if (match === undefined) match = candidate + (entry.directory ? '/' : '')
    else {
      match = commonPrefix(match, key)
      if (fold(match).length <= needle.length) return input
    }
  }
  if (match === undefined) return input
  const completed = name.slice(0, slash + 1) + match
  if (completed === name) return input
  const literal = completed === '~/' || completed === '~' ? './' + completed : completed
  return command + encodePath(literal, operand)
}
