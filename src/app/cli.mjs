import {basename, extname} from 'node:path'
import {v2Registry} from '../systems/registry.mjs'

function usage(message) {
  throw Object.assign(Error(message + ' Run tames --help for usage.'), {code: 'EUSAGE'})
}

function gamePath(value, extensions) {
  let path = value
  if (path.startsWith('"') || path.startsWith("'")) {
    if (path.length < 2 || path.at(-1) !== path[0]) usage('Finish quoting the path.')
    path = path.slice(1, -1)
  }
  const suffix = extname(path).toLowerCase()
  if (extensions ? !extensions.includes(suffix) : suffix !== '.gba')
    usage(extensions ? 'Choose one game file (' + extensions.join(', ') + ').' : 'Choose one uncompressed .gba file.')
  return path
}

// Parse argv before importing the emulator, reading a file or using the TTY.
// The shell already split arguments. Never join, expand or evaluate them.
export function parseCommand(args, launcher = 'tames') {
  return parseCandidateCommand(args, launcher, v2Registry)
}

export function parseCandidateCommand(args, launcher, registry) {
  return parse(args, launcher, [...registry.systems.map(profile => profile.extension), '.zip'])
}

function parse(args, launcher, extensions) {
  if (!['tames', 'termgba', 'terminal.mjs'].includes(basename(launcher)))
    usage('Use tames or termgba.')
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || !a ||
      !a.isWellFormed() || a.includes('\0'))) usage('Invalid command argument.')
  const words = []
  let json = false, video, literal = false
  for (let i = 0; i < args.length; ++i) {
    const word = args[i]
    if (word === '--') {
      if (words.length || args.length !== i + 2) usage('Put one game path after --.')
      literal = true
      words.push(args[++i])
    } else if (word === '--video') {
      if (video || !['sharp', 'fast', 'blocks'].includes(args[i + 1]))
        usage('Choose one video mode from sharp, fast or blocks.')
      video = args[++i]
    } else if (word === '--json') {
      if (json) usage('Use --json once.')
      json = true
    } else words.push(word)
  }

  const [first, second] = words
  if (!literal && (first === 'doctor' || first === 'list')) {
    if (video || words.length !== 1) usage('Use list or doctor with optional --json.')
    return {kind: first, json}
  }
  if (json) usage('Only list and doctor support --json.')
  if (!literal && first === 'config') {
    if (video || words.length !== 2 || !['show', 'check'].includes(second))
      usage('Use config show or config check.')
    return {kind: 'config', operation: second}
  }
  const flags = video ? {video} : {}
  if (!literal && first === 'recover') {
    if (video || words.length !== 3) usage('Use recover with one .gba file and a separate save folder.')
    return {kind:'recover', path:gamePath(second), destination:words[2]}
  }
  if (!literal && first === 'resume') {
    if (words.length !== 2 || !/^[a-z][a-z0-9-]{0,31}:[a-f0-9]{8,64}$/.test(second))
      usage('Use resume with one ID from tames list.')
    return {kind: 'resume', id: second, paused: false, flags}
  }
  if (words.length > 1) usage('Choose one command or game path. Quote paths with spaces.')
  if (literal) return {kind: 'open', path: gamePath(first, extensions), flags}
  switch (first) {
    case undefined: return {kind: 'auto', flags}
    case '-h': case '--help':
      if (video) usage('Run --help on its own.')
      return {kind: 'help'}
    case '--menu': return {kind: 'home', flags}
    case 'library': return {kind: 'library', flags}
    case '--resume': case '--resume-paused':
      return {kind: 'resume', paused: first === '--resume-paused', flags}
    case '--test-rom': return {kind: 'demo', demo: 'stripe-v1', flags}
    case '--preview': return {kind: 'demo', demo: 'preview', flags}
    default:
      if (first.startsWith('-')) usage('Unknown option. Put -- before a path beginning with a dash.')
      return {kind: 'open', path: gamePath(first, extensions), flags}
  }
}

export const help = `Tames · Games for your Terminal

tames [game.gba | game.zip | --menu | library | --resume | --resume-paused | resume <id>]
tames recover <game.gba> <new save folder>
tames [--video blocks] [--test-rom | --preview]
tames list [--json]   tames doctor [--json]   tames config show|check

Open game   tames "path/to/game.gba"
Try demo    tames --test-rom
Art preview tames --preview

Quote paths with spaces. Use tames -- -game.gba for a leading dash.
Arrows move. Z/X are A/B. A/S are L/R. Enter starts. Backspace selects.
Hold Space for 4×. M mutes or retries sound. Minus and plus adjust game volume.
Esc (or F1 / ?) opens Pause for saves, settings and Return home.
Ctrl+D (or ⌘D where forwarded) saves and detaches.
Use termgba for the same commands and saves.`
