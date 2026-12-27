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

function decode(text) {
  if (text[0] === '"' || text[0] === "'") {
    if (text.length < 2 || text.at(-1) !== text[0] || escaped(text, text.length - 1)) return
    text = text.slice(1, -1)
  }
  // One pass over Finder escapes. Keep other backslashes in the filename.
  return text.replace(/\\([ \\'"#&$;()|<>!?*\[\]{}~`^])/g, '$1')
}

// Keep trailing slashes and inner ".." for the filesystem. Resolving them
// lexically could skip a missing component or cross a link incorrectly.
function under(directory, name) {
  return directory.endsWith('/') ? directory + name : directory + '/' + name
}

async function lookup(stat, path) {
  try {
    return await stat(path)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && error?.code !== 'ENAMETOOLONG') throw error
  }
}

// The caller supplies absolute browser locations, accepted extensions and
// a metadata lookup. An intent never changes the browser or opens a game.
export async function parsePathPrompt(input, {directory, home, extensions, stat}) {
  if (!isAbsolute(directory) || !isAbsolute(home)) throw TypeError('Expected absolute browser paths.')
  if (typeof input !== 'string' || !input.isWellFormed() ||
      /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(input)) return unsupported

  const line = trimPrompt(input)
  if (line === 'ls') return {kind: 'ls', path: directory}
  const cd = /^cd(?: |$)/.test(line)
  const operand = cd ? line.slice(2).replace(/^ +/, '') : line
  const name = decode(line === 'cd' ? '~' : operand)
  if (!name) return unsupported

  const first = name.split('/', 1)[0]
  const path = name === '~' ? home : first === '~' ? under(home, name.slice(2))
    : isAbsolute(name) ? name : under(directory, name)
  const info = await lookup(stat, path)
  if (info?.isDirectory()) return {kind: 'cd', path}
  if (cd) return missing
  if (info) return {kind: 'path', path}

  // A missing bare word is ambiguous. Ask the filesystem about its first
  // component only when neither the spelling nor the suffix settles it.
  const suffix = extname(name).toLowerCase()
  if (isAbsolute(name) || first === '~' || first === '.' || first === '..' ||
      (suffix && extensions.some(ext => ext.toLowerCase() === suffix))) return missing
  if (first !== name && await lookup(stat, under(directory, first))) return missing
  return unsupported
}
