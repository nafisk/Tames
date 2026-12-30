import {posix, win32} from 'node:path'
import {parseWindowsPath} from '../data/library/paths.mjs'
import {v2Registry} from '../systems/registry.mjs'

// Node 26 gives FFI no warning code. Filter only its default printer,
// keeping user warning listeners and all other diagnostics intact.
export function screenWarnings() {
  const print = process.rawListeners('warning').find(fn => fn.name === 'onWarning')
  if (print) {
    process.off('warning', print)
    process.prependListener('warning', warning => {
      if (warning.name === 'ExperimentalWarning' && warning.code === undefined &&
          warning.message === 'FFI is an experimental feature and might change at any time') return
      print(warning)
    })
  }
}

function usage(message) {
  throw Object.assign(Error(message + ' Run tames --help for usage.'), {code: 'EUSAGE'})
}

function commandPath(value, paths) {
  if (paths !== win32) return value
  const parsed = parseWindowsPath(value)
  if (parsed.kind === 'error') usage(parsed.message)
  return parsed.path
}

function gamePath(value, extensions, paths) {
  let path = commandPath(value, paths)
  if (paths !== win32 && (path.startsWith('"') || path.startsWith("'"))) {
    if (path.length < 2 || path.at(-1) !== path[0]) usage('Finish quoting the path.')
    path = path.slice(1, -1)
  }
  if (!extensions.length) usage('No consoles are enabled in this build.')
  const suffix = paths.extname(path).toLowerCase()
  if (!extensions.includes(suffix)) usage('Choose one game file (' + extensions.join(', ') + ').')
  return path
}

// Parse argv before importing the emulator, reading a file or using the TTY.
// The shell already split arguments. Never join, expand or evaluate them.
export function parseCommand(args, launcher = 'tames', platform = process.platform) {
  return parseCandidateCommand(args, launcher, v2Registry, platform)
}

function formats(registry, platform) {
  const extensions = [...new Set(registry.systems.flatMap(profile => profile.extensions))]
  // Windows copies existing saves without running the GBA core. Unix
  // recovery still requires a playable profile for flat-save migration.
  const recoverable = platform === 'win32'
    ? registry.authorize('gba','inspect').allowed && registry.authorize('gba','backup',{newDestination:true}).allowed
    : registry.has('gba')
  const recovery = recoverable ? registry.descriptors.find(d => d.system === 'gba')?.profile?.extensions ?? [] : []
  if (extensions.length) extensions.push('.zip')
  return {extensions,recovery}
}

export function parseCandidateCommand(args, launcher, registry, platform = process.platform) {
  const paths = platform === 'win32' ? win32 : posix
  const {extensions,recovery} = formats(registry,platform)
  if (!['tames', 'termgba', 'terminal.mjs'].includes(paths.basename(launcher)))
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
    if (!recovery.length) usage('Recovery is unavailable.')
    if (video || words.length !== 3) usage('Use recover with one game and a separate save folder.')
    return {kind:'recover', path:gamePath(second,recovery,paths), destination:commandPath(words[2],paths)}
  }
  if (!literal && first === 'resume') {
    if (words.length !== 2 || !/^[a-z][a-z0-9-]{0,31}:[a-f0-9]{8,64}$/.test(second))
      usage('Use resume with one ID from tames list.')
    return {kind: 'resume', id: second, paused: false, flags}
  }
  if (words.length > 1) usage('Choose one command or game path. Quote paths with spaces.')
  if (literal) return {kind: 'open', path: gamePath(first, extensions, paths), flags}
  switch (first) {
    case undefined: return {kind: 'auto', flags}
    case '-h': case '--help':
      if (video) usage('Run --help on its own.')
      return {kind: 'help'}
    case '--menu': return {kind: 'home', flags}
    case 'library': return {kind: 'library', flags}
    case '--resume': case '--resume-paused':
      return {kind: 'resume', paused: first === '--resume-paused', flags}
    case '--test-rom':
      if (!registry.has('gba')) usage('The diagnostic game is unavailable.')
      return {kind: 'demo', demo: 'stripe-v1', flags}
    case '--preview': return {kind: 'demo', demo: 'preview', flags}
    default:
      if (first.startsWith('-')) usage('Unknown option. Put -- before a path beginning with a dash.')
      return {kind: 'open', path: gamePath(first, extensions, paths), flags}
  }
}

export function commandHelp(registry = v2Registry, platform = process.platform) {
  const {extensions,recovery} = formats(registry,platform)
  const demo = registry.has('gba')
  const games = extensions.map(ext => 'game' + ext)
  const commands = [...games,'--menu','library','--resume','--resume-paused','resume <id>']
  return [
    'Tames · Games for your Terminal', '',
    'tames [' + commands.join(' | ') + ']',
    ...(recovery.length ? ['tames recover <' + recovery.map(ext => 'game' + ext).join(' | ') + '> <new save folder>'] : []),
    'tames [--video blocks] [' + (demo ? '--test-rom | ' : '') + '--preview]',
    'tames list [--json]   tames doctor [--json]   tames config show|check', '',
    ...(games.length ? ['Open game   tames "path/to/' + games[0] + '"'] : []),
    ...(demo ? ['Try demo    tames --test-rom'] : []),
    'Art preview tames --preview', '',
    ...(games.length ? ['Quote paths with spaces. Use tames -- -' + games[0] + ' for a leading dash.'] : []),
    'Arrows move. Z/X are A/B. A/S are L/R. Enter starts. Backspace selects.',
    'Hold Space for 4×. M mutes or retries sound. Minus and plus adjust game volume.',
    'Esc (or F1 / ?) opens Pause for saves, settings and Return home.',
    'Ctrl+D (or ⌘D where forwarded) saves and detaches.',
    ...(platform === 'win32' ? [] : ['Use termgba for the same commands and saves.'])
  ].join('\n')
}

export const help = commandHelp()
