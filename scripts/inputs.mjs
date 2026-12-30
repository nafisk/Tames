import {audioFiles, audioOptions, expectedAudioBuild} from '../src/systems/audio-compat.mjs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {checksum, fingerprintId} from '../src/contracts/records.mjs'
import {checkWindowsRegistration, fileServiceInputs, gamepadInputs, imageReaderInputs, restrictionInputs, windowsBuild, windowsImages} from '../src/systems/registry.mjs'
import {layoutAt, recordedStep} from './verify-layout.mjs'
import {fileURLToPath} from 'node:url'
import {abi3Inputs, abi4Inputs, bridgeFlags, bridgeFrameworks, candidateBuild, candidateFlags, candidateFrameworks,
  coreSettings, expectedBuild, patchBattery, patchCandidateRestore, patchRestore, windowsGba} from '../src/systems/mgba/compat.mjs'

// The POSIX source archive deliberately omits Windows build scripts.
const windowsRecipe = process.platform === 'win32' ? await import('./windows/audio.mjs') : null
const gbaRecipe = process.platform === 'win32' ? await import('./windows/gba.mjs') : null
const nesRecipe = process.platform === 'win32' ? await import('./windows/nes.mjs') : null
const root = fileURLToPath(new URL('../', import.meta.url))

// Keys are stable compiler inputs. Values alone follow the source layout.
export const abi3Files = Object.freeze({
  'bridge.c': 'native/mgba/bridge.c', 'native/frame.h': 'native/mgba/frame.h',
  'sound.c': 'native/audio/sound.c', 'sound.h': 'native/audio/sound.h'
})

export const abi4Files = Object.freeze({
  'bridge-v4.c': 'native/mgba/bridge-v4.c',
  'frame.h': 'native/mgba/frame.h'
})

export function inputDigest(inputs) {
  const hash = createHash('sha256')
  const size = Buffer.alloc(4)
  for (const id of Object.keys(inputs).sort()) {
    for (const value of [id, inputs[id]]) {
      size.writeUInt32BE(Buffer.byteLength(value))
      hash.update(size).update(value)
    }
  }
  return hash.digest('hex')
}

function buildInfoHeader(build) {
  return '#define TAMES_BUILD_JSON ' + JSON.stringify(JSON.stringify(build)) + '\n' +
    '#define TAMES_STATE_VERSION ' + build.serialization + 'u\n'
}

function checked(files, candidate = false) {
  const options = candidate
    ? {bridgeFlags:candidateFlags, bridgeFrameworks:candidateFrameworks}
    : {bridgeFlags, bridgeFrameworks}
  const actual = inputDigest({...files,
    'core.options': JSON.stringify(coreSettings),
    'bridge.options': JSON.stringify(options),
    'battery.patch': patchBattery.toString(), 'restore.patch': patchRestore.toString(),
    ...(candidate && {'candidate.patch': patchCandidateRestore.toString()})
  })
  if (actual !== (candidate ? abi4Inputs : abi3Inputs))
    throw Error('Unexpected ' + (candidate ? 'ABI 4 candidate' : 'ABI 3') + ' source or patch fingerprint')
  return files
}

function readSource(path) {
  if (!lstatSync(path).isFile()) throw Error('Expected a regular native source file')
  return readFileSync(path)
}

// Only the explicit private host build needs a local copy of the approved API header.
export const hostFlags = Object.freeze(['-std=c11', '-target', 'arm64-apple-macosx13.0',
  '-dynamiclib', '-O2', '-Wall', '-Wextra', '-Werror', '-Wl,-install_name,@rpath/libretro-host.dylib'])

export function hostInputs(header, stage) {
  const files = {'host.c':readSource(stage ? join(stage,'host.c') : join(root,'native/libretro/host.c')),
    'libretro.h':readSource(stage ? join(stage,'libretro.h') : header)}
  if (inputDigest({...files,'host.options':JSON.stringify(hostFlags)}) !==
      '91f447d85f12f2f5ef77bfc27b20aa744bbcd207dd9baca803084316fb9db2c3') throw Error('Unexpected libretro host source, header or flags.')
  return files
}

export const gamepadFlags = Object.freeze(['-target', 'arm64-apple-macosx13.0', '-module-name', 'TamesGamepad',
  '-O', '-warnings-as-errors', '-framework', 'GameController'])

export function gamepadInput(stage) {
  const bytes = readSource(stage ? join(stage, 'main.swift') : join(root, 'native/gamepad/main.swift'))
  return checkGamepadInput(bytes)
}

export function checkGamepadInput(bytes) {
  if (inputDigest({'main.swift':bytes, 'gamepad.options':JSON.stringify(gamepadFlags)}) !==
      'fa4da5ebf0547e2a66b2166cdeef4b365d5cf1f1d8088dac52c4fc2a775ddc90')
    throw Error('Unexpected gamepad source or flags.')
  return bytes
}

export function audioInputs(stage) {
  const files = {}
  for (const [name, path] of Object.entries(audioFiles))
    files[name] = readSource(stage ? join(stage, name) : join(root, path))
  if (inputDigest({...files, 'audio.options': JSON.stringify(audioOptions)}) !== expectedAudioBuild.inputs)
    throw Error('Unexpected audio fingerprint.')
  return files
}

export function verifyNativeInputs(source = root, paths = abi3Files) {
  const inputs = {}
  for (const id of Object.keys(abi3Files)) inputs[id] = readSource(join(source, paths[id]))
  inputs['build-info.h'] = buildInfoHeader(expectedBuild)
  return checked(inputs)
}

// Use a private copy for quoted includes as well as translation units.
// This preserves the original bridge's literal "native/frame.h" include.
export function stageNativeInputs(stage) {
  const files = verifyNativeInputs()
  mkdirSync(join(stage, 'native'))
  for (const [id, bytes] of Object.entries(files)) writeFileSync(join(stage, id), bytes, {flag:'wx'})
}

export function verifyStagedInputs(stage) {
  const files = {}
  for (const id of [...Object.keys(abi3Files), 'build-info.h']) files[id] = readSource(join(stage, id))
  checked(files)
}

export function verifyCandidateInputs(source = root, paths = abi4Files) {
  const inputs = {}
  for (const id of Object.keys(abi4Files)) inputs[id] = readSource(join(source, paths[id]))
  inputs['build-info.h'] = buildInfoHeader(candidateBuild)
  return checked(inputs, true)
}

export function stageCandidateInputs(stage) {
  const files = verifyCandidateInputs()
  for (const [id, bytes] of Object.entries(files)) writeFileSync(join(stage, id), bytes, {flag:'wx'})
}

export function verifyStagedCandidateInputs(stage) {
  const files = {}
  for (const id of [...Object.keys(abi4Files), 'build-info.h']) files[id] = readSource(join(stage, id))
  checked(files, true)
}

function writeNew(path, bytes) {
  mkdirSync(dirname(path), {recursive:true})
  writeFileSync(path, bytes, {flag:'wx'})
}

const registryFile = 'src/systems/registry.mjs'

function boundRegistry(pin) {
  const code = readSource(join(root,registryFile)).toString()
  const marker = 'const windowsPin = null'
  if (code.split(marker).length !== 2) throw Error('Expected the unbound source registry.')
  return code.replace(marker,'const windowsPin = ' + JSON.stringify(pin))
}

// Compare the complete private tree against what the builder wrote. Neither
// the registry nor its digest can be included in its own input inventory.
export function verifyWindowsStage(stage, pin, launcher) {
  const bytes = readSource(join(stage,'registration.json'))
  if (readSource(join(stage,registryFile)).toString() !== boundRegistry(pin))
    throw Error('Changed Windows registration.')
  checkWindowsRegistration(bytes,pin,'win32-x64')
  const files = Object.create(null)
  function visit(dir, prefix) {
    if (!lstatSync(dir).isDirectory()) throw Error('Expected a Windows stage directory.')
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const name = prefix + entry.name
      const path = join(dir,entry.name)
      if (entry.isDirectory()) visit(path,name + '/')
      else if (!entry.isFile() || lstatSync(path).nlink !== 1) throw Error('Expected a private Windows file.')
      else if (name === 'tames.exe' && launcher) {
        if (checksum(readSource(path)) !== launcher) throw Error('Changed Windows launcher.')
        launcher = null
      } else if (name !== registryFile && name !== 'registration.json') files[name] = checksum(readSource(path))
    }
  }
  visit(stage,'')
  if (launcher || inputDigest(files) !== JSON.parse(bytes).inventory) throw Error('Changed or incomplete Windows stage.')
  return pin
}

// Only fixed output names are eligible. An unlinked plan has no artifact digests.
// Component recipes opt in after linking, never by discovering a DLL on disk.
export function registerWindowsStage(stage, {common,plans,files,verifier = null,fileService = null,
  restriction = null,audio = null,gamepad = null}, linked = []) {
  const cores = {}
  const pending = new Set(readdirSync(join(stage,'images')))
  if (!!verifier !== !!fileService || ((audio || restriction || gamepad) && !verifier)) throw Error('Incomplete Windows helpers.')
  const helpers = verifier ? [['images.dll',verifier],['files.dll',fileService]] : []
  if (restriction) helpers.push(['restrict.dll',restriction])
  if (audio) helpers.push(['audio.dll',audio])
  if (gamepad) helpers.push(['gamepad.dll',gamepad])
  for (const [name,record] of helpers) {
    const path = 'images/' + name
    if (!pending.delete(name) || checksum(readSource(join(stage,path))) !== record.digest)
      throw Error('Incomplete Windows helper: ' + name)
    files[path] = record.digest
  }
  for (const [system, {source,build}] of Object.entries(plans)) {
    const images = linked.includes(system) ? {} : null
    if (images) for (const name of windowsImages[system]) {
      const path = join(stage,'images',name)
      if (!pending.delete(name) || lstatSync(path).nlink !== 1) throw Error('Incomplete Windows images.')
      const bytes = readSource(path)
      if (!bytes.length) throw Error('Empty Windows image.')
      images[name] = checksum(bytes)
      if (system === 'nes' && images[name] !== plans.nes.images?.[name])
        throw Error('Changed Windows NES image: ' + name)
      files['images/' + name] = images[name]
    }
    cores[system] = {source,build,images}
  }
  if (pending.size || linked.some(system => !Object.hasOwn(cores,system))) throw Error('Unexpected Windows images.')
  const bytes = JSON.stringify({common,cores,verifier,...(fileService && {files:fileService}),
    ...(restriction && {restriction}),...(audio && {audio}),...(gamepad && {gamepad}),inventory:inputDigest(files)})
  const pin = checksum(bytes)
  checkWindowsRegistration(bytes,pin,'win32-x64')
  writeNew(join(stage,'registration.json'),bytes)
  writeNew(join(stage,registryFile),boundRegistry(pin))
  return verifyWindowsStage(stage,pin)
}

const imageFlags = ['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-ffreestanding',
  '-fno-stack-protector','-nostdlib','-shared','-Wl,--entry,0','-Wl,--no-insert-timestamp']

function compileWindows(stage, bin, flags) {
  const cwd = join(stage,'inputs'), {SystemRoot} = process.env
  execFileSync(join(bin,'gcc.exe'),flags,{
    cwd,windowsHide:true,timeout:30000,env:{SystemRoot,PATH:bin+';'+join(SystemRoot,'System32'),TEMP:cwd,TMP:cwd}
  })
}

function buildHelpers(stage, bin, common, put, keyboard) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !/^[a-z]:\\/i.test(bin) || bin.includes(';'))
    throw Error('Expected the verified Windows x64 compiler directory.')
  for (const name of ['gcc','ld','ar']) {
    if (checksum(readSource(join(bin,name+'.exe'))) !== common.tools[name].sha256)
      throw Error('Changed Windows build tool: ' + name)
  }
  function build(name, expected, libraries = []) {
    const file = name+'.c', output = 'images/'+name+'.dll'
    const sources = {[file]:readSource(join(root,'native/windows',file))}
    if (name === 'files') sources['locks.c'] = readSource(join(root,'native/windows/locks.c'))
    const inputs = inputDigest({...sources,[name+'.options']:JSON.stringify([...imageFlags,...libraries])})
    if (inputs !== expected) throw Error('Unexpected Windows helper source or flags: '+name)
    for (const [id,bytes] of Object.entries(sources)) put('inputs/'+id,bytes)
    compileWindows(stage,bin,[...imageFlags,file,'-o','../'+output,...libraries])
    const bytes = readSource(join(stage,output))
    if (!bytes.length) throw Error('Empty Windows helper: '+name)
    return {abi:1,inputs,digest:checksum(bytes)}
  }
  const libraries = ['-lkernel32','-ladvapi32','-lntdll']
  return {verifier:build('images',imageReaderInputs),
    fileService:build('files',fileServiceInputs,libraries),
    restriction:build('restrict',restrictionInputs,libraries),
    gamepad:keyboard ? null : build('gamepad',gamepadInputs,['-lkernel32','-ladvapi32','-luser32','-lwtsapi32','-lxinput1_4'])}
}

export const launcherFlags = Object.freeze(['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror',
  '-municode','-static-libgcc','-Wl,--no-insert-timestamp','launcher.c','-o','tames.exe','-ladvapi32'])

export function launcherSource() {
  const source = readSource(join(root,'native/windows/launcher.c'))
  if (inputDigest({'launcher.c':source,'launcher.options':JSON.stringify(launcherFlags)}) !==
      'b44d04bbd113b232420590df51a7e96aa1c04c1a759b7d00efe0c74ba7ff0754') throw Error('Unexpected Windows launcher source or flags.')
  return source
}

// Seal the complete module resolution tree, including package metadata.
// Input archives and component DLLs are checked separately by their owners.
export function bootstrapHeader(files) {
  const dirs = new Map([['',3]]) // inputs, images and the executable itself
  const rows = []
  const wide = name => 'L'+JSON.stringify(name && '\\'+name.replaceAll('/','\\'))
  for (const name of Object.keys(files).sort()) {
    if (name.startsWith('inputs/') || name.startsWith('images/')) continue
    if (!/^[a-zA-Z0-9_@.+/-]+$/.test(name) || !/^[0-9a-f]{64}$/.test(files[name]))
      throw Error('Unexpected Windows bootstrap input.')
    let parent = ''
    for (const item of name.split('/').slice(0,-1)) {
      const dir = parent ? parent+'/'+item : item
      if (!dirs.has(dir)) {
        dirs.set(parent,dirs.get(parent)+1)
        dirs.set(dir,0)
      }
      parent = dir
    }
    dirs.set(parent,dirs.get(parent)+1)
    rows.push('{'+wide(name)+',"'+files[name]+'",0},')
  }
  return [...Array.from(dirs,([name,count]) => '{'+wide(name)+',NULL,'+count+'},'),
    ...['inputs','images'].map(name => '{'+wide(name)+',NULL,MAXDWORD},'), ...rows].join('\n')+'\n'
}

function buildLauncher(stage, bin, files, pin) {
  const header = join(stage,'inputs/bootstrap.h'), output = join(stage,'inputs/tames.exe')
  writeNew(header,bootstrapHeader({...files,'registration.json':pin,[registryFile]:checksum(boundRegistry(pin))}))
  try {
    compileWindows(stage,bin,launcherFlags)
    const bytes = readSource(output)
    if (!bytes.length) throw Error('Empty Windows launcher.')
    writeNew(join(stage,'tames.exe'),bytes)
    unlinkSync(output)
    return checksum(bytes)
  } finally { unlinkSync(header) }
}

// Copy only the dependency tree verified from the locked Windows archives.
// The native package is already staged separately at its fixed input path.
function stageViewPackages(put) {
  const tree = Object.create(null)
  function visit(dir, prefix) {
    if (!lstatSync(dir).isDirectory()) throw Error('Expected a Windows package directory.')
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const name = prefix + entry.name, path = join(dir,entry.name)
      if (name === '.bin' || name === '.package-lock.json') continue
      if (entry.isDirectory()) visit(path,name + '/')
      else tree[name] = readSource(path)
    }
  }
  visit(join(root,'node_modules'),'')
  if (inputDigest(tree) !== 'f37eb0abd5e25aaf18180c86a438be5181842820fd1e3d79eea59d26065ff6fb')
    throw Error('Changed Windows view packages.')
  for (const [name,bytes] of Object.entries(tree))
    if (!name.startsWith('@opentui/core-win32-x64/')) put('node_modules/'+name,bytes)
}

// Full PE digests from the inspected private builds, including linker headers.
const playerImages = {
  'images.dll':'e0fdd303fa7530f0e82bc291ef772f437affbaf00934d62b8b407260a7554cd7',
  'files.dll':'2c247491d1f6c00b0d5b645b611d17dca2354a28a50b433e9cf00d1ac1aa2e47',
  'restrict.dll':'16e7c9e3f8d0d86cf86b73acb0f4a79a4951191b1cb8fd9315944ae65b76b9be',
  'bridge.dll':'6a40a5f59e9ebc62613a1563ef3870c311966ed0bc22859321d307a9ffee1e5b',
  'libretro-host.dll':'0f485da30c51bf2ee106694ae6652ca6cbb3c975003a463027d949f4cd194387',
  'fceumm.dll':'125ab0d18754d689509da857fa9df141cebbb142fd340a393f2ff4b455ab72e2',
  'gamepad.dll':'5c094845e2fedfc8035cfed860166c70423eb97964e4914a967983590457794e',
  'audio.dll':'c214ef10b6b7f950593e8d8f9c09953f4a309287ca33c318bda25f436489949d'
}

// Seal the opt-in in the launcher's module inventory. An adapter stage can
// contain the very same DLLs without gaining permission to run a game.
function combinedGate(path) {
  const code = readSource(path).toString()
  const marker = 'const combinedPlayer = false'
  if (code.split(marker).length !== 2) throw Error('Expected the unbound Windows player gate.')
  return code.replace(marker,'const combinedPlayer = true')
}

// WIN02 emits one JSON line per successful check, common first. Bind the bytes
// we actually copy to those receipts before any component can use the stage.
export function stageWindows(stage, {Reports,Core,Recipe,Packages,MgbaTar,FceummTar,UcrtBin,Audio,Gba,Nes,
  KeyboardGba,KeyboardBoth,CombinedPlayer}, node) {
  if (!lstatSync(stage).isDirectory() || readdirSync(stage).length) throw Error('Expected an empty Windows stage.')
  if (CombinedPlayer !== undefined && (CombinedPlayer !== '1' || KeyboardGba !== undefined || KeyboardBoth !== undefined ||
      Core !== 'all' || Gba !== '1' || Nes !== '1' || Audio !== '1' || !MgbaTar || !FceummTar ||
      !UcrtBin || !Recipe || !Packages || !Reports))
    throw Error('Expected a complete private combined player build.')
  if (KeyboardGba !== undefined && (KeyboardGba !== '1' || Core !== 'gba' || Gba !== '1' ||
      Nes !== undefined || Audio !== undefined || FceummTar))
    throw Error('Expected only the private keyboard GBA build.')
  if (KeyboardBoth !== undefined && (KeyboardBoth !== '1' || KeyboardGba !== undefined || Audio !== undefined ||
      Core !== 'all' || Gba !== '1' || Nes !== '1' || !MgbaTar || !FceummTar))
    throw Error('Expected both private keyboard console builds.')
  const keyboard = KeyboardGba || KeyboardBoth
  const player = keyboard || CombinedPlayer
  if (Audio !== undefined && (Audio !== '1' || !windowsRecipe || !UcrtBin))
    throw Error('Expected a verified Windows audio build.')
  if (Gba !== undefined && (Gba !== '1' || !gbaRecipe || !UcrtBin || !['gba','all'].includes(Core)))
    throw Error('Expected a verified Windows GBA build.')
  if (Nes !== undefined && (Nes !== '1' || !nesRecipe || !UcrtBin || !['nes','all'].includes(Core)))
    throw Error('Expected a verified Windows NES build.')
  const [common,...sources] = Reports.split(/\r?\n/).map(line => JSON.parse(line))
  const systems = Core === 'all' ? ['gba','nes'] : Core === 'common' ? [] : [Core]
  if (common.common !== 'verified' || common.target !== 'win32-x64' || systems.length !== sources.length)
    throw Error('Incomplete Windows preflight or wrong target.')
  const plans = {}, files = {}
  function put(name, bytes) {
    files[name] = checksum(bytes)
    writeNew(join(stage,name),bytes)
  }
  function copy(name, path, digest) {
    const bytes = readSource(path)
    if (checksum(bytes) !== digest) throw Error('Changed Windows input: ' + name)
    put(name,bytes)
    return bytes
  }
  copy('node.exe',node,common.tools.node.sha256)
  copy('inputs/recipe.json',Recipe,common.recipe)
  copy('inputs/opentui.dll',join(root,'node_modules/@opentui/core-win32-x64/opentui.dll'),common.dll)
  const lock = copy('inputs/package-lock.json',join(root,'package-lock.json'),common.lock)
  for (const [key, pkg] of Object.entries(JSON.parse(lock).packages)) {
    if (!key || (pkg.os && !pkg.os.includes('win32')) || (pkg.cpu && !pkg.cpu.includes('x64'))) continue
    const file = basename(pkg.resolved)
    const bytes = readSource(join(Packages,file))
    if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== pkg.integrity)
      throw Error('Changed Windows package: ' + key)
    put('inputs/packages/' + file,bytes)
  }
  for (const [index,system] of systems.entries()) {
    const source = sources[index]
    const build = windowsBuild(common,system,source)
    if (CombinedPlayer && fingerprintId(build) !== (system === 'gba' ? windowsGba :
        '5eee9acf9219a201234a40d374656d4362a6a65dbf83463069fa197024964bf8'))
      throw Error('Unregistered Windows player build: '+system)
    plans[system] = {source,build}
    const dir = 'inputs/' + system + '/'
    copy(dir + 'source.tar',system === 'gba' ? MgbaTar : FceummTar,source.sha256)
    if (system === 'gba') {
      copy(dir + 'bridge-v4.c',join(root,abi4Files['bridge-v4.c']),source.bridge)
      copy(dir + 'frame.h',join(root,abi4Files['frame.h']),source.frame)
      put(dir + 'build-info.h',buildInfoHeader(build))
    } else copy(dir + 'host.c',join(root,'native/libretro/host.c'),source.host)
  }
  const {retained,added} = layoutAt(recordedStep)
  for (const file of [...retained,...added]) {
    // Linked adapter checks stay inert unless the private player was requested.
    if (!player && (Gba === '1' || Nes === '1') && file === 'terminal.mjs')
      put(file,"console.error('Private adapter check only.')\nprocess.exitCode = 1\n")
    else if (CombinedPlayer && file === 'src/systems/windows.mjs') put(file,combinedGate(join(root,file)))
    else if (file === 'terminal.mjs' || (file.startsWith('src/') && file !== registryFile))
      put(file,readSource(join(root,file)))
  }
  mkdirSync(join(stage,'images'))
  // Input-only stages have no verifier and cannot authorize a native load.
  if (UcrtBin !== undefined) {
    put('inputs/launcher.c',launcherSource())
    stageViewPackages(put)
  }
  const helpers = UcrtBin === undefined ? null : buildHelpers(stage,UcrtBin,common,put,keyboard)
  if (Audio === '1') helpers.audio = windowsRecipe.buildWindowsAudio(stage,UcrtBin,common,put,inputDigest)
  const linked = []
  if (Gba === '1') {
    gbaRecipe.buildWindowsGba(stage,UcrtBin,common,plans.gba)
    linked.push('gba')
  }
  if (Nes === '1') {
    plans.nes.images = nesRecipe.buildWindowsNes(stage,UcrtBin,common,plans.nes)
    linked.push('nes')
  }
  const pin = registerWindowsStage(stage,{common,plans,files,...helpers},linked)
  if (player) for (const name of CombinedPlayer ? Object.keys(playerImages) :
    ['images.dll','files.dll','restrict.dll',...linked.flatMap(id => windowsImages[id])]) {
    if (!playerImages[name] || files['images/'+name] !== playerImages[name])
      throw Error('Unverified private player image: '+name)
  }
  // The executable embeds registration and registry pins. Check its own
  // post-link digest outside that inventory to avoid a self-reference.
  if (helpers) verifyWindowsStage(stage,pin,buildLauncher(stage,UcrtBin,files,pin))
  return pin
}

export function verifyInputs(root) {
  const read=path=>readFileSync(join(root,path),'utf8')
  const node=read('.node-version').trim()
  const pkg=JSON.parse(read('package.json'))
  const {packages}=JSON.parse(read('package-lock.json'))
  const host = process.platform + '-' + process.arch
  if (!['darwin-arm64','linux-x64'].includes(host))
    throw Error('Use arm64 macOS or x64 Linux with matching Node.')
  if (process.versions.node!==node || pkg.engines.node!==node || packages[''].engines.node!==node)
    throw Error('Use the pinned Node version '+node+'.')
  const version=pkg.dependencies['@opentui/core']
  for (const name of ['@opentui/core','@opentui/core-'+host]) {
    const dir='node_modules/'+name
    const installed=JSON.parse(read(dir+'/package.json'))
    if (!/^\d+\.\d+\.\d+$/.test(version) || packages[''].dependencies['@opentui/core']!==version ||
        packages[dir]?.version!==version || !packages[dir]?.integrity || installed.version!==version ||
        installed.name!==name) throw Error('Run npm ci --ignore-scripts in a fresh source folder.')
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--legacy' && process.argv.length === 3) {
    verifyNativeInputs()
  } else if (process.argv.length === 2) {
    audioInputs()
    verifyCandidateInputs()
    if (process.platform === 'darwin') gamepadInput()
  } else throw Error('Unexpected inputs check argument.')
  verifyInputs(root)
  // Exercise the actual platform library before replacing a working bridge.
  const {measureEditText}=await import('@opentui/core')
  if (measureEditText('Tames',{widthMethod:'unicode'})!==5) throw Error('OpenTUI failed its startup check.')
}
